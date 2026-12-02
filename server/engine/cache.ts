import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { WorkflowRunInput, WorkflowRunStatus } from "../../shared/types";

export class WorkflowCache {
  private db: DatabaseSync;

  constructor(dbPath?: string) {
    const finalPath =
      dbPath || join(homedir(), ".paseo", "workflows", "cache.sqlite");
    const dir = dirname(finalPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }

    this.db = new DatabaseSync(finalPath);
    this.init();
  }

  private init() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS workflow_runs (
        id TEXT PRIMARY KEY,
        title TEXT,
        script_path TEXT,
        status TEXT NOT NULL,
        current_phase TEXT,
        phases_json TEXT NOT NULL,
        reports_json TEXT NOT NULL,
        artifacts_json TEXT,
        result_json TEXT,
        error TEXT,
        cached_steps INTEGER NOT NULL DEFAULT 0,
        live_steps INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER NOT NULL,
        completed_at INTEGER,
        input_json TEXT
      );

      CREATE TABLE IF NOT EXISTS workflow_steps (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        agent_name TEXT NOT NULL,
        prompt_hash TEXT NOT NULL,
        prompt_text TEXT NOT NULL,
        result_json TEXT NOT NULL,
        model TEXT,
        created_at INTEGER NOT NULL,
        UNIQUE(agent_name, prompt_hash)
      );

      CREATE INDEX IF NOT EXISTS idx_workflow_steps_lookup
      ON workflow_steps(agent_name, prompt_hash);
    `);

    const migrations = [
      "ALTER TABLE workflow_runs ADD COLUMN input_json TEXT;",
      "ALTER TABLE workflow_runs ADD COLUMN title TEXT;",
      "ALTER TABLE workflow_runs ADD COLUMN script_path TEXT;",
      "ALTER TABLE workflow_runs ADD COLUMN artifacts_json TEXT;",
    ];
    for (const sql of migrations) {
      try {
        this.db.exec(sql);
      } catch {
        // Column already exists.
      }
    }
  }

  public close() {
    this.db.close();
  }

  public hash(agentName: string, prompt: string): string {
    return createHash("sha256")
      .update(`${agentName}::${prompt.trim()}`)
      .digest("hex");
  }

  public getCachedStep(
    agentName: string,
    prompt: string
  ): { hit: true; value: unknown } | null {
    const promptHash = this.hash(agentName, prompt);
    const stmt = this.db.prepare(
      "SELECT result_json FROM workflow_steps WHERE agent_name = ? AND prompt_hash = ?"
    );
    const row = stmt.get(agentName, promptHash) as
      | { result_json: string }
      | undefined;
    if (!row) return null;
    try {
      return { hit: true, value: JSON.parse(row.result_json) };
    } catch {
      // Backwards compatibility for pre-existing rows stored as raw strings.
      return { hit: true, value: row.result_json };
    }
  }

  public saveStep(
    runId: string,
    agentName: string,
    prompt: string,
    result: unknown,
    model?: string
  ) {
    const promptHash = this.hash(agentName, prompt);
    const resultJson = JSON.stringify(result === undefined ? null : result);
    const stmt = this.db.prepare(`
      INSERT INTO workflow_steps (run_id, agent_name, prompt_hash, prompt_text, result_json, model, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(agent_name, prompt_hash) DO UPDATE SET
        run_id = excluded.run_id,
        result_json = excluded.result_json,
        model = excluded.model,
        created_at = excluded.created_at
    `);
    stmt.run(
      runId,
      agentName,
      promptHash,
      prompt,
      resultJson,
      model || "default",
      Date.now()
    );
  }

  public invalidateStep(agentName: string) {
    const stmt = this.db.prepare(
      "DELETE FROM workflow_steps WHERE agent_name = ?"
    );
    stmt.run(agentName);
  }

  public saveRun(status: WorkflowRunStatus, input?: WorkflowRunInput) {
    const inputJson = input ? JSON.stringify(input) : null;
    const stmt = this.db.prepare(`
      INSERT INTO workflow_runs (
        id, title, script_path, status, current_phase, phases_json, reports_json,
        artifacts_json, result_json, error, cached_steps, live_steps, started_at, completed_at, input_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = COALESCE(excluded.title, workflow_runs.title),
        script_path = COALESCE(excluded.script_path, workflow_runs.script_path),
        status = excluded.status,
        current_phase = excluded.current_phase,
        phases_json = excluded.phases_json,
        reports_json = excluded.reports_json,
        artifacts_json = excluded.artifacts_json,
        result_json = excluded.result_json,
        error = excluded.error,
        cached_steps = excluded.cached_steps,
        live_steps = excluded.live_steps,
        completed_at = excluded.completed_at,
        input_json = COALESCE(excluded.input_json, workflow_runs.input_json)
    `);

    stmt.run(
      status.runId,
      status.title ?? null,
      status.scriptPath ?? null,
      status.status,
      status.currentPhase ?? null,
      JSON.stringify(status.phases),
      JSON.stringify(status.reports),
      status.artifacts ? JSON.stringify(status.artifacts) : null,
      status.result !== undefined ? JSON.stringify(status.result) : null,
      status.error ?? null,
      status.cachedStepsCount,
      status.liveStepsCount,
      status.startedAt,
      status.completedAt ?? null,
      inputJson
    );
  }

  public getRunInput(runId: string): WorkflowRunInput | null {
    const stmt = this.db.prepare(
      "SELECT input_json FROM workflow_runs WHERE id = ?"
    );
    const row = stmt.get(runId) as { input_json: string | null } | undefined;
    if (!row || !row.input_json) return null;
    try {
      return JSON.parse(row.input_json);
    } catch {
      return null;
    }
  }

  public deleteRun(runId: string) {
    this.db.prepare("DELETE FROM workflow_runs WHERE id = ?").run(runId);
    this.db.prepare("DELETE FROM workflow_steps WHERE run_id = ?").run(runId);
  }

  public getRun(runId: string): WorkflowRunStatus | null {
    const row = this.db
      .prepare("SELECT * FROM workflow_runs WHERE id = ?")
      .get(runId) as Record<string, any> | undefined;
    if (!row) return null;
    return this.rowToStatus(row);
  }

  public listRuns(limit = 20): WorkflowRunStatus[] {
    const rows = this.db
      .prepare("SELECT * FROM workflow_runs ORDER BY started_at DESC LIMIT ?")
      .all(limit) as Record<string, any>[];
    return rows.map((row) => this.rowToStatus(row));
  }

  private rowToStatus(row: Record<string, any>): WorkflowRunStatus {
    return {
      runId: row.id,
      title: row.title || undefined,
      scriptPath: row.script_path || undefined,
      status: row.status,
      currentPhase: row.current_phase || undefined,
      phases: JSON.parse(row.phases_json),
      reports: JSON.parse(row.reports_json),
      artifacts: row.artifacts_json ? JSON.parse(row.artifacts_json) : undefined,
      result: row.result_json ? JSON.parse(row.result_json) : undefined,
      error: row.error || undefined,
      cachedStepsCount: row.cached_steps,
      liveStepsCount: row.live_steps,
      startedAt: row.started_at,
      completedAt: row.completed_at || undefined,
    };
  }
}
