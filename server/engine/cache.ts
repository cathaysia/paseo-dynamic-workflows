import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { WorkflowRunSummaryInput } from "../../shared/pill-summary.ts";
import type { WorkflowRunInput, WorkflowRunStatus } from "../../shared/types.ts";

export interface WorkflowCacheChange {
  kind: "save" | "delete";
  runId: string;
  parentAgentId?: string;
}

export interface ParentAgentRunSummaryRow extends WorkflowRunSummaryInput {
  parentAgentId: string;
  workspaceId?: string;
}

type WorkflowCacheListener = (change: WorkflowCacheChange) => void;

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export class WorkflowCache {
  private db: DatabaseSync;
  private listeners = new Set<WorkflowCacheListener>();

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
        workspace_id TEXT,
        parent_agent_id TEXT,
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
      "ALTER TABLE workflow_runs ADD COLUMN workspace_id TEXT;",
      "ALTER TABLE workflow_runs ADD COLUMN parent_agent_id TEXT;",
      "ALTER TABLE workflow_runs ADD COLUMN timeline_card_id TEXT;",
      "ALTER TABLE workflow_runs ADD COLUMN owner_pid INTEGER;",
      "ALTER TABLE workflow_runs ADD COLUMN checkpoint_json TEXT;",
    ];
    for (const sql of migrations) {
      try {
        this.db.exec(sql);
      } catch {
        // Column already exists.
      }
    }

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_workflow_runs_parent_agent
      ON workflow_runs(parent_agent_id, started_at DESC);
    `);

    this.backfillLegacyAgentLinks();
  }

  private backfillLegacyAgentLinks() {
    const legacyRows = this.db
      .prepare(
        "SELECT id, input_json FROM workflow_runs WHERE (parent_agent_id IS NULL OR workspace_id IS NULL) AND input_json IS NOT NULL"
      )
      .all() as Array<{ id: string; input_json: string }>;

    if (legacyRows.length === 0) return;

    const updateStmt = this.db.prepare(
      "UPDATE workflow_runs SET workspace_id = COALESCE(workspace_id, ?), parent_agent_id = COALESCE(parent_agent_id, ?) WHERE id = ?"
    );
    for (const row of legacyRows) {
      try {
        const parsed = JSON.parse(row.input_json) as Partial<WorkflowRunInput>;
        const workspaceId = nonEmptyString(parsed.workspaceId) ?? null;
        const parentAgentId = nonEmptyString(parsed.parentAgentId) ?? null;
        if (workspaceId || parentAgentId) {
          updateStmt.run(workspaceId, parentAgentId, row.id);
        }
      } catch {
        // Ignore malformed legacy input_json.
      }
    }
  }

  public subscribe(listener: WorkflowCacheListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitChange(change: WorkflowCacheChange) {
    for (const listener of this.listeners) {
      try {
        listener(change);
      } catch {
        // Isolate subscriber errors from cache persistence.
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
      const value: unknown = JSON.parse(row.result_json);
      // Ignore empty-string entries (including legacy rows poisoned by silent timeouts).
      if (typeof value === "string" && value.trim().length === 0) {
        return null;
      }
      return { hit: true, value };
    } catch {
      // Backwards compatibility for pre-existing rows stored as raw strings.
      if (row.result_json.trim().length === 0) {
        return null;
      }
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
    if (typeof result === "string" && result.trim().length === 0) {
      return;
    }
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
    const workspaceId =
      nonEmptyString(status.workspaceId) ?? nonEmptyString(input?.workspaceId) ?? null;
    const parentAgentId =
      nonEmptyString(status.parentAgentId) ??
      nonEmptyString(input?.parentAgentId) ??
      null;

    const stmt = this.db.prepare(`
      INSERT INTO workflow_runs (
        id, title, script_path, workspace_id, parent_agent_id, status, current_phase,
        phases_json, reports_json, artifacts_json, result_json, error,
        cached_steps, live_steps, started_at, completed_at, input_json, owner_pid, checkpoint_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = COALESCE(excluded.title, workflow_runs.title),
        script_path = COALESCE(excluded.script_path, workflow_runs.script_path),
        workspace_id = COALESCE(excluded.workspace_id, workflow_runs.workspace_id),
        parent_agent_id = COALESCE(excluded.parent_agent_id, workflow_runs.parent_agent_id),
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
        input_json = COALESCE(excluded.input_json, workflow_runs.input_json),
        owner_pid = excluded.owner_pid,
        checkpoint_json = excluded.checkpoint_json
    `);

    const isActive = status.status === "running" || status.status === "waiting";
    stmt.run(
      status.runId,
      status.title ?? null,
      status.scriptPath ?? null,
      workspaceId,
      parentAgentId,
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
      inputJson,
      isActive ? process.pid : null,
      status.pendingCheckpoint ? JSON.stringify(status.pendingCheckpoint) : null
    );

    this.emitChange({
      kind: "save",
      runId: status.runId,
      parentAgentId: parentAgentId ?? undefined,
    });
  }

  public recoverInterruptedRuns(): void {
    // The cache can be shared by plugin processes. Only a known, exited owner
    // establishes interruption, so legacy rows without ownership stay intact.
    const rows = this.db.prepare(
      "SELECT id, status, owner_pid, phases_json FROM workflow_runs WHERE status IN ('running', 'waiting') AND owner_pid > 0"
    ).all() as Array<{
      id: string;
      status: string;
      owner_pid: number;
      phases_json: string;
    }>;
    const update = this.db.prepare(`
      UPDATE workflow_runs
      SET status = 'failed', completed_at = ?, error = ?, phases_json = ?, owner_pid = NULL, checkpoint_json = NULL
      WHERE id = ? AND status IN ('running', 'waiting') AND owner_pid = ?
    `);
    for (const row of rows) {
      try {
        process.kill(row.owner_pid, 0);
        continue;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
      }

      const phases: WorkflowRunStatus["phases"] = JSON.parse(row.phases_json);
      for (const phase of phases) {
        if (phase.status === "running" || phase.status === "waiting") {
          phase.status = "failed";
        }
        for (const worker of phase.workers ?? []) {
          if (worker.status === "running") worker.status = "failed";
        }
        if (phase.gate?.status === "running") {
          phase.gate.status = "interrupted";
        }
      }
      const errorMessage =
        row.status === "waiting"
          ? "Workflow interrupted while waiting for initiator checkpoint"
          : "Workflow interrupted before completion";
      const result = update.run(
        Date.now(),
        errorMessage,
        JSON.stringify(phases),
        row.id,
        row.owner_pid
      );
      if (result.changes) this.emitChange({ kind: "save", runId: row.id });
    }
  }

  public getTimelineCardId(runId: string): string | undefined {
    const row = this.db
      .prepare("SELECT timeline_card_id FROM workflow_runs WHERE id = ?")
      .get(runId) as { timeline_card_id: string | null } | undefined;
    return nonEmptyString(row?.timeline_card_id);
  }

  public setTimelineCardId(runId: string, cardId: string): void {
    const normalized = nonEmptyString(cardId);
    if (!normalized) return;
    this.db
      .prepare("UPDATE workflow_runs SET timeline_card_id = ? WHERE id = ?")
      .run(normalized, runId);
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
    const existing = this.db
      .prepare("SELECT parent_agent_id FROM workflow_runs WHERE id = ?")
      .get(runId) as { parent_agent_id: string | null } | undefined;
    this.db.prepare("DELETE FROM workflow_runs WHERE id = ?").run(runId);
    this.db.prepare("DELETE FROM workflow_steps WHERE run_id = ?").run(runId);
    if (!existing) return;
    this.emitChange({
      kind: "delete",
      runId,
      parentAgentId: nonEmptyString(existing.parent_agent_id),
    });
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

  public listRunsByParentAgent(
    parentAgentId: string,
    limit = 20
  ): WorkflowRunStatus[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM workflow_runs WHERE parent_agent_id = ? ORDER BY started_at DESC LIMIT ?"
      )
      .all(parentAgentId, limit) as Record<string, any>[];
    return rows.map((row) => this.rowToStatus(row));
  }

  public listRunSummariesByParentAgent(
    parentAgentIds?: readonly string[]
  ): ParentAgentRunSummaryRow[] {
    let rows: Record<string, any>[];
    if (parentAgentIds !== undefined) {
      if (parentAgentIds.length === 0) return [];
      const placeholders = parentAgentIds.map(() => "?").join(", ");
      rows = this.db
        .prepare(
          `SELECT id, title, script_path, workspace_id, parent_agent_id, status, current_phase, started_at
           FROM workflow_runs
           WHERE parent_agent_id IN (${placeholders})
           ORDER BY started_at DESC`
        )
        .all(...parentAgentIds) as Record<string, any>[];
    } else {
      rows = this.db
        .prepare(
          `SELECT id, title, script_path, workspace_id, parent_agent_id, status, current_phase, started_at
           FROM workflow_runs
           WHERE parent_agent_id IS NOT NULL
           ORDER BY started_at DESC`
        )
        .all() as Record<string, any>[];
    }

    return rows
      .filter((row) => Boolean(nonEmptyString(row.parent_agent_id)))
      .map((row) => ({
        runId: row.id,
        title: row.title || undefined,
        scriptPath: row.script_path || undefined,
        workspaceId: nonEmptyString(row.workspace_id),
        parentAgentId: String(row.parent_agent_id),
        status: row.status,
        currentPhase: row.current_phase || undefined,
        startedAt: row.started_at,
      }));
  }

  private rowToStatus(row: Record<string, any>): WorkflowRunStatus {
    let workspaceId = nonEmptyString(row.workspace_id);
    let parentAgentId = nonEmptyString(row.parent_agent_id);
    if ((!workspaceId || !parentAgentId) && typeof row.input_json === "string") {
      try {
        const parsed = JSON.parse(row.input_json) as Partial<WorkflowRunInput>;
        workspaceId = workspaceId ?? nonEmptyString(parsed.workspaceId);
        parentAgentId = parentAgentId ?? nonEmptyString(parsed.parentAgentId);
      } catch {
        // Ignore malformed input_json.
      }
    }

    return {
      runId: row.id,
      title: row.title || undefined,
      scriptPath: row.script_path || undefined,
      workspaceId,
      parentAgentId,
      status: row.status,
      currentPhase: row.current_phase || undefined,
      phases: JSON.parse(row.phases_json),
      reports: JSON.parse(row.reports_json),
      artifacts: row.artifacts_json ? JSON.parse(row.artifacts_json) : undefined,
      pendingCheckpoint: row.checkpoint_json
        ? JSON.parse(row.checkpoint_json)
        : undefined,
      result: row.result_json ? JSON.parse(row.result_json) : undefined,
      error: row.error || undefined,
      cachedStepsCount: row.cached_steps,
      liveStepsCount: row.live_steps,
      startedAt: row.started_at,
      completedAt: row.completed_at || undefined,
    };
  }
}
