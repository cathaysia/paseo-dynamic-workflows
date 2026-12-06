import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, type TestContext } from "node:test";
import vm from "node:vm";
import { createWorkflowAgentTools } from "../server/agent-tools.ts";
import { WorkflowCache } from "../server/engine/cache.ts";
import {
  WorkflowRunner,
  toTimelineData,
  transpileWorkflowScript,
} from "../server/engine/runner.ts";
import { withDefaultSubagentModel } from "./helpers/default-model.ts";
import {
  WORKFLOW_CONSTRAINT_MARKER,
  WORKFLOW_ENABLED_LABEL,
  WORKFLOW_ROLE_LABEL,
  WORKFLOW_SUBAGENT_ROLE,
  buildWorkflowSystemPrompt,
} from "../server/prompt.ts";
import {
  applyWorkflowSessionOpen,
  type SessionOpenHookInput,
} from "../server/session-hook.ts";
import { DEFAULT_WORKFLOW_SETTINGS } from "../shared/settings.ts";
import { WorkflowTimelineDataSchema } from "../shared/timeline.ts";

function makeBaseSessionRequest(
  overrides: Partial<SessionOpenHookInput> = {}
): SessionOpenHookInput {
  return {
    agentId: "agent-main",
    workspaceId: "ws-1",
    provider: "claude",
    cwd: "/tmp/repo",
    reason: "create",
    purpose: "interactive",
    title: "Main coding session",
    background: false,
    labels: {},
    metadata: {},
    tools: [],
    env: {},
    mcpServers: {},
    ...overrides,
  };
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function createRunnerFixture(t: TestContext) {
  const workDir = mkdtempSync(join(tmpdir(), "paseo-wf-test-"));
  const cache = new WorkflowCache(join(workDir, "cache.sqlite"));
  t.after(() => {
    try {
      cache.close();
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  const runner = withDefaultSubagentModel(new WorkflowRunner(cache));
  return { workDir, cache, runner };
}

it("recovers persisted work owned by an exited process while preserving live and terminal runs", (t) => {
  const { workDir, cache } = createRunnerFixture(t);
  const dbPath = join(workDir, "cache.sqlite");
  const run = {
    runId: "interrupted",
    parentAgentId: "agent-main",
    status: "running" as const,
    startedAt: 100,
    phases: [{
      title: "Build",
      timestamp: 100,
      status: "running" as const,
      workers: [
        { name: "finished", status: "completed" as const },
        { name: "building", status: "running" as const },
      ],
      gate: { command: "verify", exitCode: 0, status: "running" as const },
    }],
    reports: [],
    cachedStepsCount: 0,
    liveStepsCount: 1,
  };
  const input = { cwd: workDir, script: 'phase("Build");' };
  const cardId = "wf-card-interrupted-p1";
  const cacheModule = new URL("../server/engine/cache.ts", import.meta.url).href;
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { WorkflowCache } from ${JSON.stringify(cacheModule)};
    const [dbPath, run, input, cardId] = process.argv.slice(1);
    const cache = new WorkflowCache(dbPath);
    cache.saveRun(JSON.parse(run), JSON.parse(input));
    cache.setTimelineCardId("interrupted", cardId);
    process.exit(0);
  `, dbPath, JSON.stringify(run), JSON.stringify(input), cardId]);

  const live = { ...run, runId: "live" };
  const terminal = { ...run, runId: "terminal", status: "failed" as const, error: "original error" };
  cache.saveRun(live);
  cache.saveRun(terminal);
  cache.saveRun({ ...run, runId: "legacy" });
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("UPDATE workflow_runs SET owner_pid = NULL WHERE id = ?").run("legacy");
  } finally {
    db.close();
  }
  const restartedCache = new WorkflowCache(dbPath);
  t.after(() => restartedCache.close());
  const restartedRunner = withDefaultSubagentModel(new WorkflowRunner(restartedCache));

  const recovered = restartedCache.getRun(run.runId);
  assert.equal(restartedRunner.isRunning(run.runId), false);
  assert.equal(recovered?.status, "failed");
  assert.equal(recovered.error, "Workflow interrupted before completion");
  assert.equal(typeof recovered.completedAt, "number");
  assert.equal(recovered.phases[0].status, "failed");
  assert.deepEqual(recovered.phases[0].workers?.map((worker) => worker.status), ["completed", "failed"]);
  assert.equal(recovered.phases[0].gate?.status, "interrupted");
  assert.equal(recovered.phases[0].gate?.exitCode, run.phases[0].gate.exitCode);
  assert.deepEqual(restartedCache.getRunInput(run.runId), input);
  assert.equal(restartedCache.getTimelineCardId(run.runId), cardId);
  assert.equal(restartedCache.getRun(live.runId)?.status, "running");
  assert.equal(restartedCache.getRun("legacy")?.status, "running");
  assert.equal(restartedCache.getRun(terminal.runId)?.error, "original error");
});

function createMockPaseo(
  responder?: (options: Record<string, any>, callIndex: number) => string
) {
  const timelineEvents: Array<{
    parentAgentId: string;
    item: Record<string, any>;
  }> = [];
  const createdAgents: Array<Record<string, any>> = [];
  const sentPrompts: Array<{ title: string; prompt: string }> = [];
  let callIndex = 0;

  const paseo = {
    agents: {
      ref(parentAgentId: string) {
        return {
          timeline: {
            async append(item: Record<string, any>) {
              timelineEvents.push({ parentAgentId, item });
              return { seq: timelineEvents.length, epoch: "e1" };
            },
          },
        };
      },
      async create(options: Record<string, any>) {
        const myCall = ++callIndex;
        createdAgents.push(options);
        return {
          async send(prompt: string) {
            sentPrompts.push({ title: options.title, prompt });
          },
          async waitForFinish() {
            const lastMessage = responder
              ? responder(options, myCall)
              : JSON.stringify({
                  agent: options.title,
                  call: myCall,
                  verified: true,
                });
            return { status: "idle", lastMessage };
          },
          async archive() {
            return { archivedAt: "2026-01-01T00:00:00.000Z" };
          },
        };
      },
    },
  } as any;

  return { paseo, timelineEvents, createdAgents, sentPrompts };
}

describe("session-hook prompt and tool injection", () => {
  const fakeTools = [
    {
      name: "run_dynamic_workflow",
      description: "Run workflow",
      input: {} as any,
      execute: async () => ({ text: "ok" }),
    },
  ];

  it("wires triggerPolicy through applyWorkflowSessionOpen and preserves existing prompt entries", () => {
    for (const policy of ["balanced", "strict", "manual"] as const) {
      const req = makeBaseSessionRequest({
        appendSystemPrompt: ["existing-prompt"],
      });
      const res = applyWorkflowSessionOpen(
        req,
        { ...DEFAULT_WORKFLOW_SETTINGS, triggerPolicy: policy },
        fakeTools
      );
      assert.ok(res);
      assert.equal(res.agentId, req.agentId);
      assert.deepEqual(
        res.tools.map((t) => t.name),
        ["run_dynamic_workflow"]
      );
      assert.deepEqual(res.appendSystemPrompt, [
        "existing-prompt",
        buildWorkflowSystemPrompt(policy),
      ]);
    }

    const balanced = buildWorkflowSystemPrompt("balanced");
    const strict = buildWorkflowSystemPrompt("strict");
    const manual = buildWorkflowSystemPrompt("manual");
    assert.notEqual(balanced, strict);
    assert.notEqual(strict, manual);
    assert.notEqual(balanced, manual);
    for (const prompt of [balanced, strict, manual]) {
      assert.match(prompt, /run_dynamic_workflow/);
    }
    assert.match(manual, /explicitly asks/i);
  });

  it("skips history opens, background agents, workflow subagents, and opt-out labels", () => {
    const blockedCases: Array<Partial<SessionOpenHookInput>> = [
      { purpose: "history" },
      { background: true },
      { labels: { [WORKFLOW_ROLE_LABEL]: WORKFLOW_SUBAGENT_ROLE } },
      { metadata: { "paseo-dynamic-workflows": { isSubagent: true } } },
      { title: "[WF] auditor-auth.ts" },
      { labels: { [WORKFLOW_ENABLED_LABEL]: "false" } },
      { labels: { "plugin-tools/enabled": "false" } },
    ];

    for (const overrides of blockedCases) {
      assert.equal(
        applyWorkflowSessionOpen(
          makeBaseSessionRequest(overrides),
          DEFAULT_WORKFLOW_SETTINGS,
          fakeTools
        ),
        undefined
      );
    }
  });

  it("respects settings toggles, deduplicates existing tools, and avoids false subagent matches", () => {
    const toolsOnly = applyWorkflowSessionOpen(
      makeBaseSessionRequest(),
      { ...DEFAULT_WORKFLOW_SETTINGS, injectSystemPrompt: false },
      fakeTools
    );
    assert.ok(toolsOnly);
    assert.equal(toolsOnly.tools.length, 1);
    assert.equal(toolsOnly.appendSystemPrompt, undefined);

    assert.equal(
      applyWorkflowSessionOpen(
        makeBaseSessionRequest(),
        { ...DEFAULT_WORKFLOW_SETTINGS, enableAgentTools: false },
        fakeTools
      ),
      undefined
    );

    assert.equal(
      applyWorkflowSessionOpen(
        makeBaseSessionRequest(),
        DEFAULT_WORKFLOW_SETTINGS,
        []
      ),
      undefined
    );

    const existingTool = { ...fakeTools[0], description: "preexisting" };
    const extraTool = { ...fakeTools[0], name: "cancel_dynamic_workflow" };
    const req = makeBaseSessionRequest({
      title: "Fix [WF] parsing bug",
      metadata: { "paseo-dynamic-workflows": { isSubagent: false } },
      tools: [existingTool],
    });
    const res = applyWorkflowSessionOpen(req, DEFAULT_WORKFLOW_SETTINGS, [
      fakeTools[0],
      extraTool,
    ]);
    assert.ok(res);
    assert.deepEqual(
      res.tools.map((t) => t.name),
      ["run_dynamic_workflow", "cancel_dynamic_workflow"]
    );
    assert.equal(res.tools[0].description, "preexisting");
    assert.equal(req.tools.length, 1);
  });
});

describe("WorkflowRunner TypeScript execution, telemetry, caching, and concurrency", () => {
  it("transpiles TypeScript interfaces, annotations, and generics into executable JS", async () => {
    const tsScript = `
      interface Finding { path: string; ok: boolean; }
      type Label = "ok" | "fail";
      const item: Finding = { path: "src/index.ts", ok: true };
      const status: Label = item.ok ? "ok" : "fail";
      const res = await agent("a").ask<Finding>("Check");
      return { item, status, res };
    `;
    const js = transpileWorkflowScript(tsScript);
    assert.doesNotMatch(js, /\binterface\s+Finding\b|:\s*Finding\b|<Finding>/);

    const output = await vm.runInNewContext(js, {
      agent: (name: string) => ({
        ask: async (prompt: string) => ({ path: `${name}:${prompt}`, ok: true }),
      }),
    });
    assert.deepEqual(JSON.parse(JSON.stringify(output)), {
      item: { path: "src/index.ts", ok: true },
      status: "ok",
      res: { path: "a:Check", ok: true },
    });
  });

  it("executes a TypeScript workflow with worktrees, gates, artifacts, and valid live timeline envelopes", async (t) => {
    const { workDir, runner } = createRunnerFixture(t);
    const { paseo, timelineEvents, createdAgents } = createMockPaseo();

    const tsWorkflow = `
      interface AuditOut { agent: string; call: number; verified: boolean; }
      phase("Parallel Audit");
      const [a, b] = await Promise.all([
        agent("auditor-a", { isolation: "worktree" }).ask<AuditOut>("Audit module A"),
        agent("auditor-b").ask<AuditOut>("Audit module B"),
      ]);

      phase("Deterministic Gate");
      const gate = await world.run(${JSON.stringify(process.execPath)}, [
        "-e",
        "console.log('gate-ok')",
      ]);
      if (gate.exitCode !== 0) throw new Error("Gate failed");

      await artifact.markdown("summary", "All checks passed");
      report({ audited: 2, exitCode: gate.exitCode });
      return { a, b, exitCode: gate.exitCode };
    `;

    const run = await runner.run(
      {
        title: "TS Security Scan",
        script: tsWorkflow,
        cwd: workDir,
        parentAgentId: "parent-1",
        defaultProvider: "claude",
        maxConcurrency: 2,
      },
      paseo
    );

    assert.equal(run.status, "completed");
    assert.equal(run.liveStepsCount, 2);
    assert.equal(run.cachedStepsCount, 0);
    assert.deepEqual(
      run.phases.map((p) => ({ title: p.title, status: p.status })),
      [
        { title: "Parallel Audit", status: "completed" },
        { title: "Deterministic Gate", status: "completed" },
      ]
    );
    assert.deepEqual(
      run.phases[0].workers?.map((w) => w.status),
      ["completed", "completed"]
    );
    assert.equal(run.phases[1].gate?.status, "passed");
    assert.equal(run.phases[1].gate?.exitCode, 0);
    assert.match(run.phases[1].gate?.output ?? "", /gate-ok/);
    assert.equal(run.reports.length, 1);
    assert.deepEqual(run.reports[0].payload, { audited: 2, exitCode: 0 });
    assert.equal(run.result.exitCode, 0);
    assert.equal(run.result.a.agent, "[WF] auditor-a");
    assert.equal(run.result.b.agent, "[WF] auditor-b");

    assert.equal(run.artifacts?.length, 1);
    assert.equal(run.artifacts![0].title, "summary.md");
    assert.equal(run.artifacts![0].kind, "markdown");
    assert.equal(
      readFileSync(run.artifacts![0].path!, "utf-8"),
      "All checks passed"
    );

    assert.equal(createdAgents.length, 2);
    const reqA = createdAgents.find((r) => r.title === "[WF] auditor-a");
    const reqB = createdAgents.find((r) => r.title === "[WF] auditor-b");
    assert.ok(reqA && reqB);
    for (const req of [reqA, reqB]) {
      assert.equal(req.cwd, workDir);
      assert.equal(req.parent, "parent-1");
      assert.equal(req.config.provider, "claude");
      assert.equal(req.labels[WORKFLOW_ROLE_LABEL], WORKFLOW_SUBAGENT_ROLE);
      assert.equal(req.labels["paseo-dynamic-workflows/run-id"], run.runId);
      assert.equal(req.metadata["paseo-dynamic-workflows"].isSubagent, true);
      assert.ok(req.config.systemPrompt.includes(WORKFLOW_CONSTRAINT_MARKER));
    }
    assert.equal(reqA.worktree?.mode, "branch-off");
    assert.match(reqA.worktree?.newBranch ?? "", /^wf-.*-auditor-a$/);
    assert.equal(reqB.worktree, undefined);

    assert.ok(timelineEvents.length >= 2);
    for (const ev of timelineEvents) {
      assert.equal(ev.parentAgentId, "parent-1");
      assert.equal(ev.item.type, "plugin");
      assert.equal(ev.item.id, `wf-card-${run.runId}`);
      assert.equal(ev.item.kind, "workflow-card");
      assert.equal(ev.item.version, 1);
      WorkflowTimelineDataSchema.parse(ev.item.data);
    }
    assert.equal(timelineEvents[0].item.data.status, "running");
    assert.equal(timelineEvents.at(-1)!.item.data.status, "completed");
    WorkflowTimelineDataSchema.parse(toTimelineData(run));
  });

  it("replays cached subagent steps at zero live calls with identical parsed results", async (t) => {
    const { workDir, runner } = createRunnerFixture(t);
    const { paseo, createdAgents } = createMockPaseo();
    const script = `
      const a = await agent("auditor-a").ask("Audit A");
      const b = await agent("auditor-b").ask("Audit B");
      return { a, b };
    `;

    const first = await runner.run({ script, cwd: workDir }, paseo);
    assert.equal(createdAgents.length, 2);

    const second = await runner.run({ script, cwd: workDir }, paseo);
    assert.equal(second.status, "completed");
    assert.equal(second.cachedStepsCount, 2);
    assert.equal(second.liveStepsCount, 0);
    assert.equal(createdAgents.length, 2);
    assert.deepEqual(second.result, first.result);
    assert.deepEqual(
      second.phases[0].workers?.map((w) => w.status),
      ["cached", "cached"]
    );
  });

  it("gives every ask() of a reused agent its own worker row", async (t) => {
    const { workDir, runner } = createRunnerFixture(t);
    const { paseo } = createMockPaseo();
    const run = await runner.run(
      {
        script: `
          phase("Loop");
          const judge = agent("judge");
          const rounds = [];
          for (let i = 1; i <= 3; i++) {
            rounds.push(await judge.ask("round " + i));
          }
          return rounds.length;
        `,
        cwd: workDir,
      },
      paseo
    );

    assert.equal(run.status, "completed");
    const workers = run.phases[0].workers ?? [];
    assert.deepEqual(
      workers.map((w) => w.id),
      ["judge", "judge#2", "judge#3"]
    );
    assert.ok(workers.every((w) => w.name === "judge"));
    assert.ok(workers.every((w) => w.status === "completed"));
  });

  it("fails with a clear error instead of guessing a provider when no default model is known", async (t) => {
    const { workDir, cache } = createRunnerFixture(t);
    const { paseo, createdAgents } = createMockPaseo();
    const bareRunner = new WorkflowRunner(cache);

    const run = await bareRunner.run(
      { script: `return await agent("solo").ask("hi");`, cwd: workDir },
      paseo
    );

    assert.equal(run.status, "failed");
    assert.match(run.error ?? "", /No default subagent model could be determined/);
    assert.equal(createdAgents.length, 0);
  });

  it("retryAgent invalidates only the target agent and preserves cached siblings", async (t) => {
    const { workDir, runner } = createRunnerFixture(t);
    const { paseo, createdAgents } = createMockPaseo((opts, n) =>
      JSON.stringify({ agent: opts.title, attempt: n })
    );
    const script = `
      const [a, b] = await Promise.all([
        agent("auditor-a").ask("Audit A"),
        agent("auditor-b").ask("Audit B"),
      ]);
      return { a, b };
    `;

    const initial = await runner.run({ script, cwd: workDir }, paseo);
    const retried = await runner.retryAgent(initial.runId, "auditor-a", paseo);

    assert.equal(retried.runId, initial.runId);
    assert.equal(retried.status, "completed");
    assert.equal(retried.liveStepsCount, 1);
    assert.equal(retried.cachedStepsCount, 1);
    assert.equal(createdAgents.length, 3);
    assert.equal(createdAgents.at(-1)!.title, "[WF] auditor-a");
    assert.notEqual(retried.result.a.attempt, initial.result.a.attempt);
    assert.deepEqual(retried.result.b, initial.result.b);
  });

  it("enforces maxConcurrency cap across queued subagents", async (t) => {
    const { workDir, runner } = createRunnerFixture(t);
    let inFlight = 0;
    let peakInFlight = 0;
    const gates: Array<() => void> = [];

    const paseo = {
      agents: {
        async create(options: Record<string, any>) {
          inFlight++;
          peakInFlight = Math.max(peakInFlight, inFlight);
          return {
            async send() {},
            async waitForFinish() {
              await new Promise<void>((resolve) => gates.push(resolve));
              inFlight--;
              return {
                status: "idle",
                lastMessage: JSON.stringify(options.title),
              };
            },
            async archive() {
              return {};
            },
          };
        },
      },
    } as any;

    const runPromise = runner.run(
      {
        cwd: workDir,
        maxConcurrency: 2,
        script: `
          return await Promise.all([
            agent("w1").ask("1"),
            agent("w2").ask("2"),
            agent("w3").ask("3"),
            agent("w4").ask("4"),
          ]);
        `,
      },
      paseo
    );

    while (gates.length < 2) await Promise.resolve();
    assert.equal(inFlight, 2);
    gates.shift()!();
    gates.shift()!();

    while (gates.length < 2) await Promise.resolve();
    assert.equal(inFlight, 2);
    gates.shift()!();
    gates.shift()!();

    const status = await runPromise;
    assert.equal(status.status, "completed");
    assert.equal(peakInFlight, 2);
  });

  it("supports overlapping scoped phases, mid-run settlement, phase reuse, and dependsOn merging", async (t) => {
    const { workDir, runner } = createRunnerFixture(t);
    const releases = new Map<string, () => void>();
    const waiters = new Map<string, Array<() => void>>();
    const timelineSnapshots: Array<Record<string, any>> = [];
    const snapshotWaiters: Array<() => void> = [];
    const seenPrompts: Array<{ title: string; prompt: string }> = [];

    const waitForWorker = (title: string, runPromise: Promise<any>) => {
      if (releases.has(title)) return Promise.resolve();
      const arrived = new Promise<void>((resolve) => {
        const list = waiters.get(title) ?? [];
        list.push(resolve);
        waiters.set(title, list);
      });
      return Promise.race([
        arrived,
        runPromise.then((res) => {
          throw new Error(
            `Workflow ended (${res.status}) before '${title}' started: ${res.error ?? "no error"}`
          );
        }),
      ]);
    };

    const waitForSnapshot = (
      predicate: (snap: Record<string, any>) => boolean,
      runPromise: Promise<any>
    ) => {
      if (timelineSnapshots.some(predicate)) return Promise.resolve();
      const matched = new Promise<void>((resolve) => {
        const check = () => {
          if (timelineSnapshots.some(predicate)) {
            resolve();
          } else {
            snapshotWaiters.push(check);
          }
        };
        snapshotWaiters.push(check);
      });
      return Promise.race([
        matched,
        runPromise.then((res) => {
          if (timelineSnapshots.some(predicate)) return;
          throw new Error(
            `Workflow ended (${res.status}) without matching timeline snapshot.`
          );
        }),
      ]);
    };

    const paseo = {
      agents: {
        ref() {
          return {
            timeline: {
              async append(item: Record<string, any>) {
                timelineSnapshots.push(item.data);
                const pending = snapshotWaiters.splice(0, snapshotWaiters.length);
                for (const fn of pending) fn();
                return { seq: timelineSnapshots.length, epoch: "e1" };
              },
            },
          };
        },
        async create(options: Record<string, any>) {
          seenPrompts.push({ title: options.title, prompt: options.prompt });
          return {
            async send() {},
            async waitForFinish() {
              await new Promise<void>((resolve) => {
                releases.set(options.title, resolve);
                waiters.get(options.title)?.forEach((fn) => fn());
                waiters.delete(options.title);
              });
              return {
                status: "idle",
                lastMessage: JSON.stringify({ worker: options.title }),
              };
            },
            async archive() {
              return {};
            },
          };
        },
      },
    } as any;

    const runPromise = runner.run(
      {
        cwd: workDir,
        parentAgentId: "parent-pipe",
        maxConcurrency: 4,
        script: `
          const streamA = phase("Audit", async (ctx) => {
            return await ctx.agent("auditor-a").ask("Audit A");
          }).then((res) =>
            phase("Review", async () => {
              return await agent("reviewer-a", { dependsOn: [" auditor-a "] }).ask(
                "Review " + res.worker,
                { dependsOn: ["auditor-a", " ", "shared-plan"] }
              );
            })
          );

          const streamB = phase("Audit", async () => {
            return await agent("auditor-b").ask("Audit B");
          }).then((res) =>
            phase("Review", async (ctx) => {
              const out = await ctx.agent("reviewer-b", { dependsOn: ["auditor-b"] }).ask("Review " + res.worker);
              await ctx.world.run(${JSON.stringify(process.execPath)}, ["-e", "console.log('review-gate')"]);
              return out;
            })
          );

          return await Promise.all([streamA, streamB]);
        `,
      },
      paseo
    );

    await Promise.all([
      waitForWorker("[WF] auditor-a", runPromise),
      waitForWorker("[WF] auditor-b", runPromise),
    ]);

    // Finish auditor-a while auditor-b is STILL running -> Audit & Review overlap!
    releases.get("[WF] auditor-a")!();
    await waitForWorker("[WF] reviewer-a", runPromise);
    await waitForSnapshot(
      (s) =>
        s.currentPhase === "Audit + Review" &&
        s.phases.some((p: any) => p.title === "Audit" && p.status === "running") &&
        s.phases.some((p: any) => p.title === "Review" && p.status === "running"),
      runPromise
    );

    // Finish auditor-b while reviewers are STILL running -> Audit settles mid-run!
    releases.get("[WF] auditor-b")!();
    await waitForWorker("[WF] reviewer-b", runPromise);
    await waitForSnapshot(
      (s) =>
        s.currentPhase === "Review" &&
        s.phases.some((p: any) => p.title === "Audit" && p.status === "completed") &&
        s.phases.some((p: any) => p.title === "Review" && p.status === "running"),
      runPromise
    );

    releases.get("[WF] reviewer-a")!();
    releases.get("[WF] reviewer-b")!();

    const finalRun = await runPromise;
    assert.equal(finalRun.status, "completed");
    assert.deepEqual(finalRun.result, [
      { worker: "[WF] reviewer-a" },
      { worker: "[WF] reviewer-b" },
    ]);
    assert.ok(
      seenPrompts.some(
        (p) =>
          p.title === "[WF] reviewer-a" &&
          p.prompt === "Review [WF] auditor-a"
      )
    );
    assert.deepEqual(
      finalRun.phases.map((p) => ({
        title: p.title,
        status: p.status,
        gateStatus: p.gate?.status,
        workers: p.workers?.map((w) => ({
          name: w.name,
          dependsOn: w.dependsOn,
          status: w.status,
        })),
      })),
      [
        {
          title: "Audit",
          status: "completed",
          gateStatus: undefined,
          workers: [
            { name: "auditor-a", dependsOn: undefined, status: "completed" },
            { name: "auditor-b", dependsOn: undefined, status: "completed" },
          ],
        },
        {
          title: "Review",
          status: "completed",
          gateStatus: "passed",
          workers: [
            {
              name: "reviewer-a",
              dependsOn: ["auditor-a", "shared-plan"],
              status: "completed",
            },
            {
              name: "reviewer-b",
              dependsOn: ["auditor-b"],
              status: "completed",
            },
          ],
        },
      ]
    );

    assert.ok(timelineSnapshots.length >= 4);
    for (const snap of timelineSnapshots) {
      WorkflowTimelineDataSchema.parse(snap);
    }
  });

  it("keeps sequential previous phase running until its unawaited workers finish mid-run", async (t) => {
    const { workDir, runner } = createRunnerFixture(t);
    const releases = new Map<string, () => void>();
    const waiters = new Map<string, Array<() => void>>();
    const snapshots: Array<Record<string, any>> = [];
    const snapWaiters: Array<() => void> = [];

    const waitForWorker = (title: string, runPromise: Promise<any>) => {
      if (releases.has(title)) return Promise.resolve();
      const arrived = new Promise<void>((resolve) => {
        const list = waiters.get(title) ?? [];
        list.push(resolve);
        waiters.set(title, list);
      });
      return Promise.race([
        arrived,
        runPromise.then((res) => {
          throw new Error(`Workflow ended (${res.status}) before '${title}' started`);
        }),
      ]);
    };

    const waitForSnapshot = (
      predicate: (snap: Record<string, any>) => boolean,
      runPromise: Promise<any>
    ) => {
      if (snapshots.some(predicate)) return Promise.resolve();
      const matched = new Promise<void>((resolve) => {
        const check = () => {
          if (snapshots.some(predicate)) resolve();
          else snapWaiters.push(check);
        };
        snapWaiters.push(check);
      });
      return Promise.race([
        matched,
        runPromise.then((res) => {
          if (snapshots.some(predicate)) return;
          throw new Error(`Workflow ended (${res.status}) without matching snapshot.`);
        }),
      ]);
    };

    const paseo = {
      agents: {
        ref() {
          return {
            timeline: {
              async append(item: Record<string, any>) {
                snapshots.push(item.data);
                for (const fn of snapWaiters.splice(0, snapWaiters.length)) fn();
                return { seq: snapshots.length, epoch: "e1" };
              },
            },
          };
        },
        async create(options: Record<string, any>) {
          return {
            async send() {},
            async waitForFinish() {
              await new Promise<void>((r) => {
                releases.set(options.title, r);
                waiters.get(options.title)?.forEach((fn) => fn());
                waiters.delete(options.title);
              });
              return { status: "idle", lastMessage: "ok" };
            },
            async archive() {
              return {};
            },
          };
        },
      },
    } as any;

    const runPromise = runner.run(
      {
        cwd: workDir,
        parentAgentId: "parent-seq",
        script: `
          phase("Stage A");
          const pA = agent("worker-a").ask("Work A");
          phase("Stage B");
          const pB = agent("worker-b").ask("Work B");
          await Promise.all([pA, pB]);
        `,
      },
      paseo
    );

    await Promise.all([
      waitForWorker("[WF] worker-a", runPromise),
      waitForWorker("[WF] worker-b", runPromise),
    ]);

    await waitForSnapshot(
      (s) =>
        s.currentPhase === "Stage A + Stage B" &&
        s.phases.some((p: any) => p.title === "Stage A" && p.status === "running") &&
        s.phases.some((p: any) => p.title === "Stage B" && p.status === "running"),
      runPromise
    );

    // Release worker-a first while worker-b stays blocked: Stage A must settle mid-run!
    releases.get("[WF] worker-a")!();
    await waitForSnapshot(
      (s) =>
        s.currentPhase === "Stage B" &&
        s.phases.some((p: any) => p.title === "Stage A" && p.status === "completed") &&
        s.phases.some((p: any) => p.title === "Stage B" && p.status === "running"),
      runPromise
    );

    releases.get("[WF] worker-b")!();

    const res = await runPromise;
    assert.equal(res.status, "completed");
    assert.deepEqual(
      res.phases.map((p) => ({
        title: p.title,
        status: p.status,
        workers: p.workers?.map((w) => w.name),
      })),
      [
        { title: "Stage A", status: "completed", workers: ["worker-a"] },
        { title: "Stage B", status: "completed", workers: ["worker-b"] },
      ]
    );
    for (const snap of snapshots) {
      WorkflowTimelineDataSchema.parse(snap);
    }
  });

  it("preserves failed status on a scoped phase when a sibling branch completes after another throws", async (t) => {
    const { workDir, runner } = createRunnerFixture(t);
    const releases = new Map<string, () => void>();
    const waiters = new Map<string, Array<() => void>>();

    const waitForWorker = (title: string, runPromise: Promise<any>) => {
      if (releases.has(title)) return Promise.resolve();
      const arrived = new Promise<void>((resolve) => {
        const list = waiters.get(title) ?? [];
        list.push(resolve);
        waiters.set(title, list);
      });
      return Promise.race([
        arrived,
        runPromise.then((res) => {
          throw new Error(`Workflow ended (${res.status}) before '${title}' started`);
        }),
      ]);
    };

    const paseo = {
      agents: {
        async create(options: Record<string, any>) {
          return {
            async send() {},
            async waitForFinish() {
              await new Promise<void>((r) => {
                releases.set(options.title, r);
                waiters.get(options.title)?.forEach((fn) => fn());
                waiters.delete(options.title);
              });
              return { status: "idle", lastMessage: "ok" };
            },
            async archive() {
              return {};
            },
          };
        },
      },
    } as any;

    const runPromise = runner.run(
      {
        cwd: workDir,
        script: `
          const s1 = phase("Audit", async (ctx) => {
            await ctx.agent("a1").ask("A1");
            throw new Error("audit assertion failed");
          });
          const s2 = phase("Audit", async (ctx) => {
            return await ctx.agent("a2").ask("A2");
          });
          const settled = await Promise.allSettled([s1, s2]);
          return settled.map((r) => r.status);
        `,
      },
      paseo
    );

    await Promise.all([
      waitForWorker("[WF] a1", runPromise),
      waitForWorker("[WF] a2", runPromise),
    ]);

    releases.get("[WF] a1")!();
    await new Promise((r) => setImmediate(r));
    releases.get("[WF] a2")!();

    const run = await runPromise;
    assert.deepEqual(run.result, ["rejected", "fulfilled"]);
    assert.equal(run.phases[0].status, "failed");
  });
});

describe("WorkflowRunner error handling, retries, cancellation, and cache safety", () => {
  it("records failed status for empty scripts, missing script paths, and non-zero command gates", async (t) => {
    const { workDir, cache, runner } = createRunnerFixture(t);
    const { paseo } = createMockPaseo();

    const emptyRes = await runner.run({ script: "   ", cwd: workDir }, paseo);
    assert.equal(emptyRes.status, "failed");
    assert.match(emptyRes.error ?? "", /No workflow script or valid path provided/);
    assert.ok(typeof emptyRes.completedAt === "number");

    const missingPath = await runner.run(
      { path: ".paseo/does-not-exist.ts", cwd: workDir },
      paseo
    );
    assert.equal(missingPath.status, "failed");
    assert.match(missingPath.error ?? "", /ENOENT/);
    assert.equal(cache.getRun(missingPath.runId)?.status, "failed");

    const failGate = await runner.run(
      {
        cwd: workDir,
        script: `
          phase("Gate");
          const g = await world.run(${JSON.stringify(process.execPath)}, [
            "-e",
            "console.error('boom'); process.exit(3);"
          ]);
          if (g.exitCode !== 0) throw new Error("Gate exited " + g.exitCode);
        `,
      },
      paseo
    );
    assert.equal(failGate.status, "failed");
    assert.equal(failGate.error, "Gate exited 3");
    assert.equal(failGate.phases[0].status, "failed");
    assert.equal(failGate.phases[0].gate?.status, "failed");
    assert.equal(failGate.phases[0].gate?.exitCode, 3);
    assert.match(failGate.phases[0].gate?.output ?? "", /boom/);
  });

  it("retries transient subagent errors and parses fenced JSON responses", async (t) => {
    const { workDir, cache, runner } = createRunnerFixture(t);
    let attempts = 0;
    const sent: string[] = [];

    const paseo = {
      agents: {
        async create() {
          return {
            async send(prompt: string) {
              sent.push(prompt);
            },
            async waitForFinish() {
              attempts++;
              if (attempts === 1) {
                return { status: "error", error: "transient 503" };
              }
              return {
                status: "idle",
                lastMessage: '```json\n{"ok":true}\n```',
              };
            },
            async archive() {
              return {};
            },
          };
        },
      },
    } as any;

    const recovered = await runner.run(
      {
        cwd: workDir,
        script: `return await agent("flaky").ask("Check", { retries: 1 });`,
      },
      paseo
    );
    assert.equal(recovered.status, "completed");
    assert.deepEqual(recovered.result, { ok: true });
    assert.deepEqual(sent, ["Check"]);
    assert.deepEqual(cache.getCachedStep("flaky", "Check"), {
      hit: true,
      value: { ok: true },
    });
  });

  it("rejects retryAgent on unknown runId without wiping unrelated cached steps", async (t) => {
    const { cache, runner } = createRunnerFixture(t);
    const { paseo } = createMockPaseo();

    cache.saveStep("run-1", "auditor-a", "Audit A", { ok: true }, "claude");
    await assert.rejects(
      () => runner.retryAgent("missing-run", "auditor-a", paseo),
      /original input for run 'missing-run' not found/
    );
    assert.deepEqual(cache.getCachedStep("auditor-a", "Audit A"), {
      hit: true,
      value: { ok: true },
    });
  });

  it("cancels an in-flight workflow and archives spawned child agents", async (t) => {
    const { workDir, cache, runner } = createRunnerFixture(t);
    let archived = 0;
    const workerStarted = createDeferred();
    const workerFinish = createDeferred();
    let startedRunId = "";
    t.after(() => workerFinish.resolve());

    const paseo = {
      agents: {
        async create() {
          return {
            async send() {},
            async waitForFinish() {
              workerStarted.resolve();
              await workerFinish.promise;
              return { status: "idle", lastMessage: "done" };
            },
            async archive() {
              archived++;
              workerFinish.resolve();
              return {};
            },
          };
        },
      },
    } as any;

    const runPromise = runner.run(
      {
        cwd: workDir,
        script: `
          await agent("worker-1").ask("Long task");
          phase("Should Not Run");
        `,
      },
      paseo,
      undefined,
      (id) => {
        startedRunId = id;
      }
    );

    await Promise.race([
      workerStarted.promise,
      runPromise.then((res) => {
        throw new Error(
          `Workflow exited (${res.status}) before worker started: ${res.error ?? ""}`
        );
      }),
    ]);

    const cancelRes = await runner.cancel(startedRunId);
    assert.deepEqual(cancelRes, { success: true });

    const finalStatus = await runPromise;
    assert.equal(archived, 1);
    assert.equal(runner.isRunning(startedRunId), false);
    assert.equal(finalStatus.status, "cancelled");
    assert.equal(cache.getRun(startedRunId)?.status, "cancelled");
    assert.equal(cache.getCachedStep("worker-1", "Long task"), null);
    assert.equal(finalStatus.phases.length, 1);
    assert.ok(!finalStatus.phases.some((p) => p.title === "Should Not Run"));
    assert.equal(finalStatus.phases[0].workers?.[0].status, "failed");
  });

  it("cleans up a newly created handle when cancellation arrives during agents.create()", async (t) => {
    const { workDir, runner } = createRunnerFixture(t);
    const createEntered = createDeferred();
    const releaseCreate = createDeferred();
    let archived = 0;
    let startedRunId = "";
    t.after(() => releaseCreate.resolve());

    const paseo = {
      agents: {
        async create() {
          createEntered.resolve();
          await releaseCreate.promise;
          return {
            async send() {},
            async waitForFinish() {
              return { status: "idle", lastMessage: "should never run" };
            },
            async archive() {
              archived++;
              return {};
            },
          };
        },
      },
    } as any;

    const runPromise = runner.run(
      {
        cwd: workDir,
        script: `return await agent("mid-create").ask("Task");`,
      },
      paseo,
      undefined,
      (id) => {
        startedRunId = id;
      }
    );

    await createEntered.promise;
    await runner.cancel(startedRunId);
    releaseCreate.resolve();

    const finalStatus = await runPromise;
    assert.equal(finalStatus.status, "cancelled");
    assert.equal(archived, 1);
    assert.equal(runner.isRunning(startedRunId), false);
  });

  it("fails and archives subagents on waitForFinish timeout without caching empty output", async (t) => {
    const { workDir, cache, runner } = createRunnerFixture(t);
    let archived = 0;
    const receivedTimeouts: Array<number | undefined> = [];

    const paseo = {
      agents: {
        async create() {
          return {
            async send() {},
            async waitForFinish(ms?: number) {
              receivedTimeouts.push(ms);
              return { status: "timeout", final: null, error: null, lastMessage: null };
            },
            async archive() {
              archived++;
              return { archivedAt: "2026-01-01T00:00:00.000Z" };
            },
          };
        },
      },
    } as any;

    const run = await runner.run(
      {
        cwd: workDir,
        script: `return await agent("slow-worker").ask("Heavy task", { timeoutMs: 5000 });`,
      },
      paseo
    );

    assert.equal(run.status, "failed");
    assert.match(run.error ?? "", /timed out after 5\.0s/i);
    assert.deepEqual(receivedTimeouts, [5000]);
    assert.equal(archived, 1);
    assert.equal(run.phases[0].status, "failed");
    assert.equal(run.phases[0].workers?.[0].status, "failed");
    assert.equal(cache.getCachedStep("slow-worker", "Heavy task"), null);
  });

  it("recreates a fresh subagent handle when retrying after waitForFinish timeout", async (t) => {
    const { workDir, cache, runner } = createRunnerFixture(t);
    let createCalls = 0;
    const archivedIds: number[] = [];
    const receivedTimeouts: Array<number | undefined> = [];
    let sendCalls = 0;

    const paseo = {
      agents: {
        async create() {
          const id = ++createCalls;
          return {
            async send() {
              sendCalls++;
            },
            async waitForFinish(ms?: number) {
              receivedTimeouts.push(ms);
              if (id === 1) {
                return { status: "timeout", final: null, error: null, lastMessage: null };
              }
              return { status: "idle", final: null, error: null, lastMessage: '{"recovered":true}' };
            },
            async archive() {
              archivedIds.push(id);
              return { archivedAt: "2026-01-01T00:00:00.000Z" };
            },
          };
        },
      },
    } as any;

    const run = await runner.run(
      {
        cwd: workDir,
        script: `return await agent("timeout-retry").ask("Retry me", { timeoutMs: 2000, retries: 1 });`,
      },
      paseo
    );

    assert.equal(run.status, "completed");
    assert.deepEqual(run.result, { recovered: true });
    assert.equal(run.liveStepsCount, 1);
    assert.equal(run.phases[0].workers?.[0].status, "completed");
    assert.equal(createCalls, 2);
    assert.deepEqual(archivedIds, [1]);
    assert.deepEqual(receivedTimeouts, [2000, 2000]);
    assert.equal(sendCalls, 0);
    assert.deepEqual(cache.getCachedStep("timeout-retry", "Retry me"), {
      hit: true,
      value: { recovered: true },
    });
  });

  it("fails immediately without retrying when waitForFinish returns permission status", async (t) => {
    const { workDir, cache, runner } = createRunnerFixture(t);
    let createCalls = 0;
    let sendCalls = 0;
    let waitCalls = 0;
    let archived = 0;

    const paseo = {
      agents: {
        async create() {
          createCalls++;
          return {
            async send() {
              sendCalls++;
            },
            async waitForFinish() {
              waitCalls++;
              return {
                status: "permission",
                final: { pendingPermissions: [{ id: "perm-1" }] },
                error: null,
                lastMessage: null,
              };
            },
            async archive() {
              archived++;
              return { archivedAt: "2026-01-01T00:00:00.000Z" };
            },
          };
        },
      },
    } as any;

    const run = await runner.run(
      {
        cwd: workDir,
        script: `return await agent("blocked-worker").ask("Needs perm", { retries: 2 });`,
      },
      paseo
    );

    assert.equal(run.status, "failed");
    assert.match(run.error ?? "", /permission approval \(1 pending permission request\)/i);
    assert.equal(createCalls, 1);
    assert.equal(sendCalls, 0);
    assert.equal(waitCalls, 1);
    assert.equal(archived, 1);
    assert.equal(run.phases[0].status, "failed");
    assert.equal(run.phases[0].workers?.[0].status, "failed");
    assert.equal(cache.getCachedStep("blocked-worker", "Needs perm"), null);
  });

  it("handles unexpected waitForFinish status and skips caching empty idle messages", async (t) => {
    const { workDir, cache, runner } = createRunnerFixture(t);
    let archived = 0;

    const unexpectedPaseo = {
      agents: {
        async create() {
          return {
            async send() {},
            async waitForFinish() {
              return { status: "aborted", final: null, error: null, lastMessage: null };
            },
            async archive() {
              archived++;
              return {};
            },
          };
        },
      },
    } as any;

    const failedRun = await runner.run(
      {
        cwd: workDir,
        script: `return await agent("weird-worker").ask("Check");`,
      },
      unexpectedPaseo
    );
    assert.equal(failedRun.status, "failed");
    assert.match(failedRun.error ?? "", /unexpected status 'aborted'/i);
    assert.equal(archived, 1);
    assert.equal(cache.getCachedStep("weird-worker", "Check"), null);

    const emptyIdlePaseo = {
      agents: {
        async create() {
          return {
            async send() {},
            async waitForFinish() {
              return { status: "idle", final: null, error: null, lastMessage: "" };
            },
            async archive() {
              return {};
            },
          };
        },
      },
    } as any;

    const emptyIdleRun = await runner.run(
      {
        cwd: workDir,
        script: `return await agent("quiet-worker").ask("Silent edit");`,
      },
      emptyIdlePaseo
    );
    assert.equal(emptyIdleRun.status, "completed");
    assert.equal(emptyIdleRun.result, "");
    assert.equal(cache.getCachedStep("quiet-worker", "Silent edit"), null);
  });

  it("marks worker failed instead of running when subagent creation throws", async (t) => {
    const { workDir, runner } = createRunnerFixture(t);
    const paseo = {
      agents: {
        async create() {
          throw new Error('Expected config.provider in "provider/model" format');
        },
      },
    } as any;

    const run = await runner.run(
      {
        cwd: workDir,
        defaultProvider: "codex",
        script: `return await agent("bad-provider").ask("Check");`,
      },
      paseo
    );

    assert.equal(run.status, "failed");
    assert.match(run.error ?? "", /provider\/model/);
    assert.equal(run.phases[0].workers?.[0].status, "failed");
    assert.match(run.phases[0].workers?.[0].outputSnippet ?? "", /provider\/model/);
  });

  it("refuses to persist empty-string steps, ignores legacy poisoned rows, and preserves falsy JSON values", (t) => {
    const { workDir, cache } = createRunnerFixture(t);
    const externalDb = new DatabaseSync(join(workDir, "cache.sqlite"));
    t.after(() => externalDb.close());

    cache.saveStep("r1", "a1", "prompt-empty", "");
    cache.saveStep("r1", "a1", "prompt-ws", "   \n  ");
    const countRow = externalDb
      .prepare("SELECT COUNT(*) AS cnt FROM workflow_steps")
      .get() as { cnt: number };
    assert.equal(countRow.cnt, 0);

    // Empty write must NOT overwrite an existing valid cached step.
    cache.saveStep("r1", "a1", "prompt-valid", { ok: true });
    cache.saveStep("r2", "a1", "prompt-valid", "   ");
    assert.deepEqual(cache.getCachedStep("a1", "prompt-valid"), {
      hit: true,
      value: { ok: true },
    });

    // Falsy JSON values (0, false, null, {}) must still round-trip as valid hits.
    cache.saveStep("r1", "a1", "p-zero", 0);
    cache.saveStep("r1", "a1", "p-false", false);
    cache.saveStep("r1", "a1", "p-null", null);
    cache.saveStep("r1", "a1", "p-obj", {});
    assert.deepEqual(cache.getCachedStep("a1", "p-zero"), { hit: true, value: 0 });
    assert.deepEqual(cache.getCachedStep("a1", "p-false"), { hit: true, value: false });
    assert.deepEqual(cache.getCachedStep("a1", "p-null"), { hit: true, value: null });
    assert.deepEqual(cache.getCachedStep("a1", "p-obj"), { hit: true, value: {} });

    // Legacy poisoned rows (JSON empty string and raw whitespace) vs valid legacy raw text.
    const insert = externalDb.prepare(
      "INSERT INTO workflow_steps (run_id, agent_name, prompt_hash, prompt_text, result_json, model, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    );
    insert.run("r-old", "legacy-agent", cache.hash("legacy-agent", "p-json-empty"), "p-json-empty", '""', "test/m", 1000);
    insert.run("r-old", "legacy-agent", cache.hash("legacy-agent", "p-raw-ws"), "p-raw-ws", "   ", "test/m", 1000);
    insert.run("r-old", "legacy-agent", cache.hash("legacy-agent", "p-raw-text"), "p-raw-text", "plain legacy text", "test/m", 1000);

    assert.equal(cache.getCachedStep("legacy-agent", "p-json-empty"), null);
    assert.equal(cache.getCachedStep("legacy-agent", "p-raw-ws"), null);
    assert.deepEqual(cache.getCachedStep("legacy-agent", "p-raw-text"), {
      hit: true,
      value: "plain legacy text",
    });
  });

  it("preserves string-typed JSON-like values in WorkflowCache and isolates deleteRun", (t) => {
    const { cache } = createRunnerFixture(t);
    const base = {
      status: "completed" as const,
      phases: [],
      reports: [],
      cachedStepsCount: 0,
      liveStepsCount: 1,
    };
    cache.saveRun({ ...base, runId: "r1", startedAt: 1000 });
    cache.saveRun({ ...base, runId: "r2", startedAt: 2000 });
    cache.saveStep("r1", "a1", "p-num-str", "42");
    cache.saveStep("r1", "a1", "p-null-str", "null");
    cache.saveStep("r2", "a2", "p2", { v: 2 });

    assert.deepEqual(cache.getCachedStep("a1", "p-num-str"), {
      hit: true,
      value: "42",
    });
    assert.deepEqual(cache.getCachedStep("a1", "p-null-str"), {
      hit: true,
      value: "null",
    });

    cache.deleteRun("r1");
    assert.equal(cache.getRun("r1"), null);
    assert.equal(cache.getCachedStep("a1", "p-num-str"), null);
    assert.equal(cache.getRun("r2")?.runId, "r2");
    assert.deepEqual(cache.getCachedStep("a2", "p2"), {
      hit: true,
      value: { v: 2 },
    });
    assert.deepEqual(
      cache.listRuns(10).map((r) => r.runId),
      ["r2"]
    );
  });
});

describe("Agent tools async detach, abort immunity, and parent notification", () => {
  function makeToolAgent(id: string, cwd: string) {
    return {
      id,
      workspaceId: "ws-1",
      parentAgentId: null,
      provider: "codex",
      cwd,
      title: "Main",
      background: false,
      metadata: {},
    };
  }

  it("waits the full waitMs before detaching without cancelling and notifies parent once idle", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.after(() => t.mock.timers.reset());

    const { workDir, cache, runner } = createRunnerFixture(t);
    const workerStarted = createDeferred();
    const workerFinish = createDeferred();
    const parentWaitStarted = createDeferred();
    const parentTurnFinish = createDeferred();
    const notifySent = createDeferred();
    let parentStatus: "running" | "idle" = "running";
    const observedRefIds: string[] = [];
    const parentWaitTimeouts: Array<number | undefined> = [];
    const parentMessages: string[] = [];
    t.after(() => {
      workerFinish.resolve();
      parentTurnFinish.resolve();
    });

    const paseo = {
      agents: {
        ref(id: string) {
          observedRefIds.push(id);
          return {
            timeline: {
              async append() {
                return { seq: 1, epoch: "e1" };
              },
            },
            async refresh() {
              return { agent: { id, status: parentStatus, archivedAt: null } };
            },
            async waitForFinish(ms?: number) {
              parentWaitTimeouts.push(ms);
              parentWaitStarted.resolve();
              await parentTurnFinish.promise;
              parentStatus = "idle";
              return { status: "idle", final: { id, status: "idle", archivedAt: null } };
            },
            async send(text: string) {
              parentMessages.push(text);
              notifySent.resolve();
            },
          };
        },
        async create() {
          return {
            async send() {},
            async waitForFinish() {
              workerStarted.resolve();
              await workerFinish.promise;
              return { status: "idle", lastMessage: JSON.stringify({ done: true }) };
            },
            async archive() {
              return {};
            },
          };
        },
      },
    } as any;

    const tools = createWorkflowAgentTools(
      runner,
      cache,
      () => DEFAULT_WORKFLOW_SETTINGS
    );
    const runTool = tools.find((tool) => tool.name === "run_dynamic_workflow")!;
    const ac = new AbortController();

    let resolved = false;
    const toolPromise = Promise.resolve(
      runTool.execute(
        {
          title: "Long Async Pipeline",
          subagentModel: "codex/gpt-6.1-sol",
          waitMs: 25,
          script: `return await agent("w1").ask("Do long work");`,
        },
        {
          agent: makeToolAgent("parent-async", workDir),
          paseo,
          signal: ac.signal,
        }
      )
    ).then((res) => {
      resolved = true;
      return res;
    });

    await workerStarted.promise;
    t.mock.timers.tick(24);
    await Promise.resolve();
    assert.equal(resolved, false);

    t.mock.timers.tick(1);
    const toolRes = await toolPromise;

    assert.equal(toolRes.isError, false);
    assert.match(toolRes.text ?? "", /RUNNING IN BACKGROUND/);
    const structured = toolRes.structuredContent as Record<string, any>;
    assert.equal(structured.background, true);
    assert.equal(structured.notifyOnFinish, true);
    assert.equal(structured.status, "running");
    assert.equal(runner.isRunning(structured.runId), true);

    // Finish subagent while parent is still running its own turn.
    workerFinish.resolve();

    // Wait until notifier observes parent is busy and enters waitForFinish.
    await parentWaitStarted.promise;
    assert.equal(parentMessages.length, 0);

    // Parent finishes its turn -> notification delivers without interrupting.
    parentTurnFinish.resolve();
    await notifySent.promise;

    assert.ok(observedRefIds.length > 0);
    assert.ok(observedRefIds.every((id) => id === "parent-async"));
    assert.deepEqual(parentWaitTimeouts, [60_000]);
    assert.equal(parentMessages.length, 1);
    assert.match(parentMessages[0], /\[Dynamic Workflow Completed\] "Long Async Pipeline"/);
    assert.ok(parentMessages[0].includes(structured.runId));
    assert.match(parentMessages[0], /"done": true/);
    assert.equal(runner.isRunning(structured.runId), false);
    assert.equal(cache.getRun(structured.runId)?.status, "completed");
  });

  it("does not cancel a started workflow when tool AbortSignal fires during waitMs", async (t) => {
    const { workDir, cache, runner } = createRunnerFixture(t);
    const workerStarted = createDeferred();
    const workerFinish = createDeferred();
    const runCompleted = createDeferred();
    let archived = 0;
    let sendCalls = 0;
    t.after(() => workerFinish.resolve());

    const paseo = {
      agents: {
        ref() {
          return {
            timeline: {
              async append(item: Record<string, any>) {
                if (item.data?.status === "completed") {
                  runCompleted.resolve();
                }
                return { seq: 1, epoch: "e1" };
              },
            },
            async refresh() { return { agent: { status: "idle", archivedAt: null } }; },
            async send() {
              sendCalls++;
            },
          };
        },
        async create() {
          return {
            async send() {},
            async waitForFinish() {
              workerStarted.resolve();
              await workerFinish.promise;
              return { status: "idle", lastMessage: '"ok"' };
            },
            async archive() {
              archived++;
              return {};
            },
          };
        },
      },
    } as any;

    const tools = createWorkflowAgentTools(
      runner,
      cache,
      () => DEFAULT_WORKFLOW_SETTINGS
    );
    const runTool = tools.find((tool) => tool.name === "run_dynamic_workflow")!;
    const ac = new AbortController();

    const execPromise = runTool.execute(
      {
        title: "Abort Resilient Run",
        subagentModel: "codex/gpt-6.1-sol",
        waitMs: 10_000,
        notifyOnFinish: false,
        script: `return await agent("w1").ask("Keep going");`,
      },
      {
        agent: makeToolAgent("parent-abort", workDir),
        paseo,
        signal: ac.signal,
      }
    );

    await workerStarted.promise;
    ac.abort();

    const toolRes = await execPromise;
    assert.equal(toolRes.isError, false);
    const structured = toolRes.structuredContent as Record<string, any>;
    assert.equal(structured.background, true);
    assert.equal(structured.notifyOnFinish, false);
    assert.equal(archived, 0);
    assert.equal(runner.isRunning(structured.runId), true);

    // Workflow still finishes cleanly in background without notifying parent.
    workerFinish.resolve();
    await runCompleted.promise;
    await new Promise<void>((r) => setImmediate(r));

    assert.equal(runner.isRunning(structured.runId), false);
    assert.equal(archived, 0);
    assert.equal(sendCalls, 0);
    assert.equal(cache.getRun(structured.runId)?.status, "completed");
    assert.equal(cache.getRun(structured.runId)?.result, "ok");
  });

  it("notifies parent on detached failure, suppresses notification on cancel, and skips archived parents", async (t) => {
    const { workDir, cache, runner } = createRunnerFixture(t);
    const failMessages: string[] = [];
    const failNotified = createDeferred();
    const cancelWorkerStarted = createDeferred();
    const cancelWorkerFinish = createDeferred();
    let cancelSendCalls = 0;
    let archivedSendCalls = 0;
    const archivedDone = createDeferred();
    t.after(() => cancelWorkerFinish.resolve());

    const tools = createWorkflowAgentTools(
      runner,
      cache,
      () => DEFAULT_WORKFLOW_SETTINGS
    );
    const runTool = tools.find((tool) => tool.name === "run_dynamic_workflow")!;
    const cancelTool = tools.find((tool) => tool.name === "cancel_dynamic_workflow")!;

    // 1. Detached failure notifies parent with [Dynamic Workflow Failed].
    const failWorkerFinish = createDeferred();
    t.after(() => failWorkerFinish.resolve());
    const failPaseo = {
      agents: {
        ref() {
          return {
            timeline: { async append() { return { seq: 1, epoch: "e1" }; } },
            async refresh() { return { agent: { status: "idle", archivedAt: null } }; },
            async send(msg: string) {
              failMessages.push(msg);
              failNotified.resolve();
            },
          };
        },
        async create() {
          return {
            async send() {},
            async waitForFinish() {
              await failWorkerFinish.promise;
              return { status: "timeout", final: null, error: null, lastMessage: null };
            },
            async archive() { return {}; },
          };
        },
      },
    } as any;

    const failLaunch = await runTool.execute(
      {
        title: "Failing Background Run",
        subagentModel: "codex/gpt-6.1-sol",
        waitMs: 0,
        script: `return await agent("f1").ask("Fail", { timeoutMs: 3000 });`,
      },
      { agent: makeToolAgent("parent-fail", workDir), paseo: failPaseo, signal: new AbortController().signal }
    );
    assert.equal(failLaunch.isError, false);
    failWorkerFinish.resolve();
    await failNotified.promise;
    assert.equal(failMessages.length, 1);
    assert.match(failMessages[0], /\[Dynamic Workflow Failed\] "Failing Background Run"/);
    assert.match(failMessages[0], /timed out after 3\.0s/i);

    // 2. Detached run cancelled by user must NOT send a completion notification.
    const cancelPaseo = {
      agents: {
        ref() {
          return {
            timeline: { async append() { return { seq: 1, epoch: "e1" }; } },
            async refresh() { return { agent: { status: "idle", archivedAt: null } }; },
            async send() { cancelSendCalls++; },
          };
        },
        async create() {
          return {
            async send() {},
            async waitForFinish() {
              cancelWorkerStarted.resolve();
              await cancelWorkerFinish.promise;
              return { status: "idle", lastMessage: "late" };
            },
            async archive() {
              cancelWorkerFinish.resolve();
              return {};
            },
          };
        },
      },
    } as any;

    const cancelLaunch = await runTool.execute(
      {
        title: "Cancelled Background Run",
        subagentModel: "codex/gpt-6.1-sol",
        waitMs: 0,
        script: `return await agent("c1").ask("Cancel me");`,
      },
      { agent: makeToolAgent("parent-cancel", workDir), paseo: cancelPaseo, signal: new AbortController().signal }
    );
    const cancelRunId = (cancelLaunch.structuredContent as Record<string, any>).runId;
    await cancelWorkerStarted.promise;
    await cancelTool.execute(
      { runId: cancelRunId },
      { agent: makeToolAgent("parent-cancel", workDir), paseo: cancelPaseo, signal: new AbortController().signal }
    );
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(cancelSendCalls, 0);

    // 3. Archived parent must NOT receive send().
    const archivedWorkerFinish = createDeferred();
    t.after(() => archivedWorkerFinish.resolve());
    const archivedPaseo = {
      agents: {
        ref() {
          return {
            timeline: { async append() { return { seq: 1, epoch: "e1" }; } },
            async refresh() {
              archivedDone.resolve();
              return { agent: { status: "idle", archivedAt: "2026-12-05T00:00:00Z" } };
            },
            async send() { archivedSendCalls++; },
          };
        },
        async create() {
          return {
            async send() {},
            async waitForFinish() {
              await archivedWorkerFinish.promise;
              return { status: "idle", lastMessage: '"done"' };
            },
            async archive() { return {}; },
          };
        },
      },
    } as any;

    await runTool.execute(
      {
        title: "Archived Parent Run",
        subagentModel: "codex/gpt-6.1-sol",
        waitMs: 0,
        script: `return await agent("a1").ask("Done");`,
      },
      { agent: makeToolAgent("parent-archived", workDir), paseo: archivedPaseo, signal: new AbortController().signal }
    );
    archivedWorkerFinish.resolve();
    await archivedDone.promise;
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(archivedSendCalls, 0);
  });

  it("handles pre-aborted signals, inline fast/syntax outcomes, and retry active-run conflict cleanly", async (t) => {
    const { workDir, cache, runner } = createRunnerFixture(t);
    const sentNotifications: string[] = [];
    const { paseo: basePaseo, createdAgents } = createMockPaseo();
    const paseo = {
      agents: {
        ...basePaseo.agents,
        ref(id: string) {
          return {
            ...basePaseo.agents.ref(id),
            async refresh() {
              return { agent: { id, status: "idle", archivedAt: null } };
            },
            async send(msg: string) {
              sentNotifications.push(msg);
            },
          };
        },
      },
    } as any;

    const tools = createWorkflowAgentTools(
      runner,
      cache,
      () => DEFAULT_WORKFLOW_SETTINGS
    );
    const runTool = tools.find((tool) => tool.name === "run_dynamic_workflow")!;
    const retryTool = tools.find((tool) => tool.name === "retry_dynamic_workflow_agent")!;
    const toolAgent = makeToolAgent("parent-fast", workDir);

    // Pre-aborted signals must fail before launching anything.
    const preAborted = new AbortController();
    preAborted.abort();
    const preRunRes = await runTool.execute(
      { subagentModel: "codex/gpt-6.1-sol", script: `return 1;` },
      { agent: toolAgent, paseo, signal: preAborted.signal }
    );
    assert.equal(preRunRes.isError, true);
    assert.match(preRunRes.text ?? "", /cancelled before start/i);
    assert.equal(cache.listRuns(10).length, 0);

    const preRetryRes = await retryTool.execute(
      { runId: "dwf-any" },
      { agent: toolAgent, paseo, signal: preAborted.signal }
    );
    assert.equal(preRetryRes.isError, true);
    assert.match(preRetryRes.text ?? "", /cancelled before start/i);

    // Fast workflow completes inline with zero duplicate notifications.
    const fastRes = await runTool.execute(
      {
        title: "Fast Check",
        subagentModel: "codex/gpt-6.1-sol",
        waitMs: 5_000,
        script: `return await agent("fast").ask("Quick");`,
      },
      { agent: toolAgent, paseo, signal: new AbortController().signal }
    );
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(fastRes.isError, false);
    assert.match(fastRes.text ?? "", /COMPLETED/);
    const fastStructured = fastRes.structuredContent as Record<string, any>;
    assert.equal(fastStructured.status, "completed");
    assert.equal(fastStructured.background, undefined);
    assert.equal(fastStructured.result?.agent, "[WF] fast");
    assert.equal(createdAgents[0]?.config?.provider, "codex/gpt-6.1-sol");
    assert.equal(sentNotifications.length, 0);

    // Syntax error returns synchronously even when waitMs === 0!
    const syntaxRes = await runTool.execute(
      {
        title: "Broken Syntax",
        subagentModel: "codex/gpt-6.1-sol",
        waitMs: 0,
        script: "const bad = \\`oops;",
      },
      { agent: toolAgent, paseo, signal: new AbortController().signal }
    );
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(syntaxRes.isError, true);
    assert.match(syntaxRes.text ?? "", /FAILED/);
    const syntaxStructured = syntaxRes.structuredContent as Record<string, any>;
    assert.equal(syntaxStructured.status, "failed");
    assert.equal(syntaxStructured.background, undefined);
    assert.match(
      syntaxStructured.error ?? "",
      /unterminated|unexpected|invalid|syntax/i
    );
    assert.equal(runner.isRunning(syntaxStructured.runId), false);
    assert.equal(sentNotifications.length, 0);

    // Unknown runId on retry returns error result cleanly.
    const missingRetry = await retryTool.execute(
      { runId: "dwf-does-not-exist" },
      { agent: toolAgent, paseo, signal: new AbortController().signal }
    );
    assert.equal(missingRetry.isError, true);
    assert.match(
      missingRetry.text ?? "",
      /original input for run 'dwf-does-not-exist' not found/i
    );

    // Retrying an active run rejects without invalidating cached steps.
    const activeWorkerStarted = createDeferred();
    const activeWorkerFinish = createDeferred();
    const activeDone = createDeferred();
    t.after(() => activeWorkerFinish.resolve());
    const slowPaseo = {
      agents: {
        ref() {
          return {
            timeline: {
              async append(item: Record<string, any>) {
                if (item.data?.status === "completed") activeDone.resolve();
                return { seq: 1, epoch: "e1" };
              },
            },
          };
        },
        async create() {
          return {
            async send() {},
            async waitForFinish() {
              activeWorkerStarted.resolve();
              await activeWorkerFinish.promise;
              return { status: "idle", lastMessage: '"done"' };
            },
            async archive() { return {}; },
          };
        },
      },
    } as any;

    const activeLaunch = await runTool.execute(
      {
        title: "Active Run",
        subagentModel: "codex/gpt-6.1-sol",
        waitMs: 0,
        notifyOnFinish: false,
        script: `return await agent("busy").ask("Work");`,
      },
      { agent: toolAgent, paseo: slowPaseo, signal: new AbortController().signal }
    );
    const activeRunId = (activeLaunch.structuredContent as Record<string, any>).runId;
    await activeWorkerStarted.promise;

    const conflictRetry = await retryTool.execute(
      { runId: activeRunId, agentName: "fast" },
      { agent: toolAgent, paseo: slowPaseo, signal: new AbortController().signal }
    );
    assert.equal(conflictRetry.isError, true);
    assert.match(conflictRetry.text ?? "", /already running/i);
    assert.notEqual(cache.getCachedStep("fast", "Quick"), null);

    activeWorkerFinish.resolve();
    await activeDone.promise;
    await new Promise<void>((r) => setImmediate(r));
  });
});
