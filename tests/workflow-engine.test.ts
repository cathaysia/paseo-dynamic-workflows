import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import vm from "node:vm";
import { WorkflowCache } from "../server/engine/cache.ts";
import {
  WorkflowRunner,
  toTimelineData,
  transpileWorkflowScript,
} from "../server/engine/runner.ts";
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

function createRunnerFixture(t: TestContext) {
  const workDir = mkdtempSync(join(tmpdir(), "paseo-wf-test-"));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const cache = new WorkflowCache(join(workDir, "cache.sqlite"));
  t.after(() => cache.close());

  const runner = new WorkflowRunner(cache);
  return { workDir, cache, runner };
}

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
    let releaseFinish: (() => void) | null = null;
    let startedRunId = "";

    const paseo = {
      agents: {
        async create() {
          return {
            async send() {},
            async waitForFinish() {
              await new Promise<void>((r) => {
                releaseFinish = r;
              });
              return { status: "idle", lastMessage: "done" };
            },
            async archive() {
              archived++;
              releaseFinish?.();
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

    while (!releaseFinish) await Promise.resolve();
    const cancelRes = await runner.cancel(startedRunId);
    assert.deepEqual(cancelRes, { success: true });

    const finalStatus = await runPromise;
    assert.equal(archived, 1);
    assert.equal(finalStatus.status, "cancelled");
    assert.equal(cache.getRun(startedRunId)?.status, "cancelled");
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
