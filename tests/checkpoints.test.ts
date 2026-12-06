import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, type TestContext } from "node:test";
import { createWorkflowAgentTools } from "../server/agent-tools.ts";
import { WorkflowCache } from "../server/engine/cache.ts";
import {
  formatInjectOutcomePrompt,
  mergeCheckpointState,
} from "../server/engine/checkpoint.ts";
import {
  WorkflowRunner,
  toTimelineData,
  type WorkflowCheckpointEvent,
  type WorkflowStartHandle,
} from "../server/engine/runner.ts";
import { withDefaultSubagentModel } from "./helpers/default-model.ts";
import { buildWorkflowSystemPrompt } from "../server/prompt.ts";
import { readWorkflowSource } from "../server/source.ts";
import {
  formatWorkflowPillLabel,
  formatWorkflowPillTitle,
  sortWorkflowRunsForDisplay,
  summarizeAgentWorkflows,
} from "../shared/pill-summary.ts";
import { DEFAULT_WORKFLOW_SETTINGS } from "../shared/settings.ts";
import type { WorkflowRunStatus } from "../shared/types.ts";

function toolText(result: { text?: string }): string {
  assert.equal(typeof result.text, "string");
  return result.text!;
}

function createDeferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string
): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`));
    }, timeoutMs);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function waitForCheckpoint(
  handle: WorkflowStartHandle,
  checkpointId?: string,
  timeoutMs = 2_000
): Promise<WorkflowCheckpointEvent> {
  const existing = handle.getPendingCheckpointEvent();
  if (existing && (!checkpointId || existing.checkpoint.id === checkpointId)) {
    return existing;
  }
  return await new Promise<WorkflowCheckpointEvent>((resolve, reject) => {
    const timer = setTimeout(() => {
      unsub();
      reject(
        new Error(
          `Timed out waiting for checkpoint ${checkpointId ?? "(any)"} on run ${handle.runId}`
        )
      );
    }, timeoutMs);
    const unsub = handle.subscribeCheckpoints((ev) => {
      if (!checkpointId || ev.checkpoint.id === checkpointId) {
        clearTimeout(timer);
        unsub();
        resolve(ev);
      }
    });
  });
}

function createFixture(t: TestContext) {
  const workDir = mkdtempSync(join(tmpdir(), "paseo-wf-cp-test-"));
  const dbPath = join(workDir, "cache.sqlite");
  const cache = new WorkflowCache(dbPath);
  const runner = withDefaultSubagentModel(new WorkflowRunner(cache));
  const activeHandles = new Map<string, WorkflowStartHandle>();

  const origStart = runner.start.bind(runner);
  runner.start = (...args: Parameters<WorkflowRunner["start"]>) => {
    const handle = origStart(...args);
    activeHandles.set(handle.runId, handle);
    void handle.promise.finally(() => activeHandles.delete(handle.runId));
    return handle;
  };

  const tools = createWorkflowAgentTools(
    runner,
    cache,
    () => DEFAULT_WORKFLOW_SETTINGS
  );

  const getTool = (name: string) => {
    const tool = tools.find((item) => item.name === name);
    assert.ok(tool, `Expected tool '${name}'`);
    return tool;
  };

  const callTool = async (
    name: string,
    rawInput: Record<string, unknown>,
    ctx: any
  ) => {
    const tool = getTool(name);
    const parsed = tool.input.parse(rawInput);
    return await tool.execute(parsed, ctx);
  };

  t.after(async () => {
    for (const [runId, handle] of [...activeHandles]) {
      await runner.cancel(runId).catch(() => {});
      await handle.promise.catch(() => {});
    }
    cache.close();
    rmSync(workDir, { recursive: true, force: true });
  });

  return { workDir, dbPath, cache, runner, getTool, callTool };
}

interface ParentWaitGate {
  onEnter?: () => void;
  promise: Promise<{ status: "idle" | "error" | "permission" | "timeout"; final?: Record<string, unknown> }>;
}

function createSubagentMockPaseo(options: {
  onTurn: (
    agentName: string,
    prompt: string,
    turnIndex: number
  ) => Promise<string> | string;
  parentSnapshot?: () => {
    status: "idle" | "running" | "closed";
    archivedAt?: string;
    pendingPermissions?: unknown[];
  };
  parentWaitGates?: ParentWaitGate[];
  onParentSend?: (msg: string) => void;
}) {
  const createCount = new Map<string, number>();
  const sendPrompts = new Map<string, string[]>();
  const parentMessages: string[] = [];
  let archivedCount = 0;

  const paseo = {
    agents: {
      ref(id: string) {
        return {
          id,
          async refresh() {
            const snap = options.parentSnapshot?.() ?? { status: "idle" as const };
            return {
              agent: {
                id,
                status: snap.status,
                archivedAt: snap.archivedAt,
                pendingPermissions: snap.pendingPermissions ?? [],
              },
            };
          },
          async waitForFinish() {
            const nextGate = options.parentWaitGates?.shift();
            if (nextGate) {
              nextGate.onEnter?.();
              return await nextGate.promise;
            }
            return { status: "idle" as const };
          },
          async send(msg: string) {
            parentMessages.push(msg);
            options.onParentSend?.(msg);
          },
          timeline: {
            async append() {
              return { seq: 1, epoch: "e1" };
            },
          },
        };
      },
      async create(createOpts: Record<string, any>) {
        const agentName: string =
          createOpts.metadata?.["paseo-dynamic-workflows"]?.agentName ??
          String(createOpts.title);
        createCount.set(agentName, (createCount.get(agentName) ?? 0) + 1);
        let pendingPrompt: string = createOpts.prompt;
        let turnIndex = 0;

        return {
          id: `sub-${agentName}-${createCount.get(agentName)}`,
          async send(nextPrompt: string) {
            const list = sendPrompts.get(agentName) ?? [];
            list.push(nextPrompt);
            sendPrompts.set(agentName, list);
            pendingPrompt = nextPrompt;
          },
          async waitForFinish() {
            turnIndex += 1;
            const reply = await options.onTurn(
              agentName,
              pendingPrompt,
              turnIndex
            );
            return { status: "idle" as const, lastMessage: reply };
          },
          async archive() {
            archivedCount += 1;
            return { archivedAt: new Date().toISOString() };
          },
        };
      },
    },
  } as any;

  return {
    paseo,
    createCount,
    sendPrompts,
    parentMessages,
    getArchivedCount: () => archivedCount,
  };
}

describe("Initiator checkpoints (parent.ask) and hot workflow modification", () => {
  function createPermissionPaseo(options: {
    permissionRounds: number;
    respondError?: Error;
  }) {
    const updateHandlers = new Set<(update: unknown) => void>();
    const responses: Array<{ requestId: string; response: unknown }> = [];
    let waitCalls = 0;
    let createCalls = 0;
    let archived = 0;
    const paseo = {
      agents: {
        ref() {
          return {
            timeline: {
              async append() {
                return { seq: 1, epoch: "e1" };
              },
            },
          };
        },
        async create() {
          createCalls += 1;
          return {
            id: "sub-worker",
            subscribe(handler: (update: unknown) => void) {
              updateHandlers.add(handler);
              return () => {
                updateHandlers.delete(handler);
              };
            },
            async send() {},
            async waitForFinish() {
              waitCalls += 1;
              if (waitCalls <= options.permissionRounds) {
                return {
                  status: "permission",
                  final: {
                    pendingPermissions: [
                      {
                        id: `perm-${waitCalls}`,
                        name: "Bash",
                        title: "Run rm -rf build",
                        input: { command: "rm -rf build" },
                      },
                    ],
                  },
                  error: null,
                  lastMessage: null,
                };
              }
              return { status: "idle", lastMessage: JSON.stringify({ done: true }) };
            },
            async respondToPermission(req: { requestId: string; response: unknown }) {
              if (options.respondError) throw options.respondError;
              responses.push(req);
            },
            async archive() {
              archived += 1;
              return { archivedAt: "2026-01-01T00:00:00.000Z" };
            },
          };
        },
      },
    } as any;
    return {
      paseo,
      responses,
      emitAgentUpdate: (pendingIds: string[]) => {
        for (const handler of [...updateHandlers]) {
          handler({
            kind: "upsert",
            agent: {
              id: "sub-worker",
              pendingPermissions: pendingIds.map((id) => ({ id })),
            },
          });
        }
      },
      watcherCount: () => updateHandlers.size,
      stats: () => ({ waitCalls, createCalls, archived }),
    };
  }

  it("pauses a blocked subagent at a checkpoint and resumes it with the initiator's decision", async (t) => {
    const { workDir, runner } = createFixture(t);
    const mock = createPermissionPaseo({ permissionRounds: 2 });

    const handle = runner.start(
      {
        cwd: workDir,
        parentAgentId: "parent-1",
        script: `return await agent("worker").ask("clean the build dir");`,
      },
      mock.paseo
    );

    const cp1 = await waitForCheckpoint(handle, "cp-1");
    assert.match(cp1.checkpoint.prompt, /Subagent 'worker' is blocked/);
    assert.match(cp1.checkpoint.prompt, /rm -rf build/);
    await runner.respondCheckpoint({
      runId: handle.runId,
      checkpointId: "cp-1",
      action: "resume",
      response: { behavior: "allow" },
    });

    await waitForCheckpoint(handle, "cp-2");
    await runner.respondCheckpoint({
      runId: handle.runId,
      checkpointId: "cp-2",
      action: "resume",
      response: "definitely not",
    });

    const run = await withTimeout(handle.promise, 2_000, "run completion");
    assert.equal(run.status, "completed");
    assert.deepEqual(run.result, { done: true });
    assert.deepEqual(mock.responses, [
      { requestId: "perm-1", response: { behavior: "allow" } },
      {
        requestId: "perm-2",
        response: { behavior: "deny", message: "definitely not" },
      },
    ]);
    // Same session throughout: one agent, resumed rather than recreated.
    assert.equal(mock.stats().createCalls, 1);
    assert.equal(mock.stats().waitCalls, 3);
  });

  it("closes the checkpoint and resumes when the permission is resolved outside the workflow", async (t) => {
    const { workDir, runner } = createFixture(t);
    const mock = createPermissionPaseo({ permissionRounds: 1 });

    const handle = runner.start(
      {
        cwd: workDir,
        parentAgentId: "parent-1",
        script: `return await agent("worker").ask("clean the build dir");`,
      },
      mock.paseo
    );

    await waitForCheckpoint(handle, "cp-1");
    // An unrelated update that still lists the request must not close it.
    mock.emitAgentUpdate(["perm-1"]);
    assert.equal(runner.isCheckpointPending(handle.runId, "cp-1"), true);

    // Someone approved it in the Paseo UI: the request leaves pendingPermissions.
    mock.emitAgentUpdate([]);

    const run = await withTimeout(handle.promise, 2_000, "run completion");
    assert.equal(run.status, "completed");
    assert.deepEqual(run.result, { done: true });
    assert.equal(runner.isCheckpointPending(handle.runId), false);
    assert.equal(mock.responses.length, 0);
    assert.equal(mock.stats().createCalls, 1);
    assert.equal(mock.watcherCount(), 0);
  });

  it("tolerates a respondToPermission that fails because the request was already answered", async (t) => {
    const { workDir, runner } = createFixture(t);
    const mock = createPermissionPaseo({
      permissionRounds: 1,
      respondError: new Error("Permission request perm-1 was already resolved"),
    });

    const handle = runner.start(
      {
        cwd: workDir,
        parentAgentId: "parent-1",
        script: `return await agent("worker").ask("clean the build dir");`,
      },
      mock.paseo
    );

    await waitForCheckpoint(handle, "cp-1");
    await runner.respondCheckpoint({
      runId: handle.runId,
      checkpointId: "cp-1",
      action: "resume",
      response: { behavior: "allow" },
    });

    const run = await withTimeout(handle.promise, 2_000, "run completion");
    assert.equal(run.status, "completed");
    assert.deepEqual(run.result, { done: true });
  });

  it("cancels the run without answering the subagent when the permission checkpoint is aborted", async (t) => {
    const { workDir, runner } = createFixture(t);
    const mock = createPermissionPaseo({ permissionRounds: 1 });

    const handle = runner.start(
      {
        cwd: workDir,
        parentAgentId: "parent-1",
        script: `return await agent("worker").ask("clean the build dir");`,
      },
      mock.paseo
    );

    await waitForCheckpoint(handle, "cp-1");
    await runner.respondCheckpoint({
      runId: handle.runId,
      checkpointId: "cp-1",
      action: "abort",
      reason: "no thanks",
    });

    const run = await withTimeout(handle.promise, 2_000, "run settle");
    assert.equal(run.status, "cancelled");
    assert.equal(mock.responses.length, 0);
  });

  it("validates respond_dynamic_workflow input schema constraints", (t) => {
    const { getTool } = createFixture(t);
    const respondSchema = getTool("respond_dynamic_workflow").input;

    const defaultAction = respondSchema.safeParse({ runId: "  dwf-1  " });
    assert.equal(defaultAction.success, true);
    const defaultData = defaultAction.data as Record<string, unknown>;
    assert.equal(defaultData.runId, "dwf-1");
    assert.equal(defaultData.action, "resume");

    assert.equal(
      respondSchema.safeParse({ runId: "dwf-1", action: "inject" }).success,
      false
    );
    assert.equal(
      respondSchema.safeParse({
        runId: "dwf-1",
        action: "inject",
        script: "   ",
      }).success,
      false
    );
    assert.equal(
      respondSchema.safeParse({ runId: "dwf-1", action: "replace" }).success,
      false
    );
    assert.equal(
      respondSchema.safeParse({
        runId: "dwf-1",
        action: "resume",
        unknownKey: true,
      }).success,
      false
    );
    assert.equal(
      respondSchema.safeParse({
        runId: "dwf-1",
        action: "resume",
        waitMs: 120_001,
      }).success,
      false
    );
  });

  it("supports inline checkpoint pause without deadlock, redo loop reusing warm coder, live re-review via cache:false, and completion", async (t) => {
    const { workDir, cache, callTool } = createFixture(t);

    let reviewCalls = 0;
    const mock = createSubagentMockPaseo({
      onTurn(agentName, prompt, turnIndex) {
        if (agentName === "coder") {
          return JSON.stringify({ codedTurn: turnIndex, prompt });
        }
        if (agentName === "reviewer") {
          reviewCalls += 1;
          return JSON.stringify({
            ok: true,
            reviewRound: reviewCalls,
            summary: `Review round ${reviewCalls} passed`,
          });
        }
        return JSON.stringify({ agentName, prompt });
      },
    });

    const ctx = {
      agent: {
        id: "parent-main",
        cwd: workDir,
        workspaceId: "ws-1",
        provider: "codex/gpt-5.4",
      },
      paseo: mock.paseo,
      signal: new AbortController().signal,
    } as any;

    const firstResult = await callTool(
      "run_dynamic_workflow",
      {
        title: "Release Pipeline",
        waitMs: 5_000,
        script: `
          const coder = agent("coder");
          const reviewer = agent("reviewer");
          let feedback = "";
          let lastReview = null;

          while (true) {
            await phase("Coding", () =>
              coder.ask(feedback ? "Fix: " + feedback : "Implement feature X")
            );
            lastReview = await phase("Review", () =>
              reviewer.ask("Review current git diff", { cache: false })
            );
            const decision = await phase("Initiator Check", ({ parent }) =>
              parent.ask("Check changes after " + lastReview.summary, {
                title: "Verify before PR",
                state: { review: lastReview },
              })
            );
            if (decision.action === "approve") break;
            feedback = decision.feedback;
          }

          await phase("Submit PR & Sync ArgoCD", async () => {
            report({ released: true, reviewRound: lastReview.reviewRound });
          });

          return { released: true, reviewRound: lastReview.reviewRound };
        `,
      },
      ctx
    );

    assert.equal(firstResult.isError, false);
    assert.match(toolText(firstResult), /WAITING FOR INITIATOR CHECKPOINT/);
    assert.match(toolText(firstResult), /Checkpoint ID: cp-1/);
    assert.equal(
      mock.parentMessages.length,
      0,
      "inline checkpoint must not duplicate-send parent notification"
    );

    const firstStructured = firstResult.structuredContent as any;
    const runId = firstStructured.runId as string;
    assert.equal(firstStructured.pausedAtCheckpoint.id, "cp-1");
    assert.equal(firstStructured.pausedAtCheckpoint.title, "Verify before PR");
    assert.equal(firstStructured.pausedAtCheckpoint.phase, "Initiator Check");
    assert.deepEqual(firstStructured.pausedAtCheckpoint.state, {
      review: {
        ok: true,
        reviewRound: 1,
        summary: "Review round 1 passed",
      },
    });

    const statusInspect = await callTool(
      "get_dynamic_workflow_status",
      { runId },
      ctx
    );
    assert.match(toolText(statusInspect), /WAITING/);
    assert.match(toolText(statusInspect), /Checkpoint ID: cp-1/);
    assert.equal(cache.getRun(runId)?.status, "waiting");
    assert.equal(cache.getRun(runId)?.pendingCheckpoint?.title, "Verify before PR");

    // Round 1 rejected by initiator -> redo loop reuses warm coder and live-reruns reviewer.
    const secondResult = await callTool(
      "respond_dynamic_workflow",
      {
        runId,
        checkpointId: "cp-1",
        response: { action: "revise", feedback: "Handle empty input" },
        waitMs: 5_000,
      },
      ctx
    );

    assert.equal(secondResult.isError, false);
    assert.match(toolText(secondResult), /WAITING FOR INITIATOR CHECKPOINT/);
    assert.match(toolText(secondResult), /Checkpoint ID: cp-2/);
    assert.match(toolText(secondResult), /Review round 2 passed/);
    assert.equal(mock.createCount.get("coder"), 1, "coder must be reused without recreate");
    assert.deepEqual(mock.sendPrompts.get("coder"), ["Fix: Handle empty input"]);
    assert.equal(reviewCalls, 2, "reviewer with cache:false must run live on round 2");

    const midRun = cache.getRun(runId)!;
    assert.equal(midRun.phases.find((p) => p.title === "Coding")?.rounds, 2);
    assert.equal(midRun.phases.find((p) => p.title === "Review")?.rounds, 2);

    // Round 2 approved -> completes PR & ArgoCD stage inline with zero duplicate notifications.
    const finalResult = await callTool(
      "respond_dynamic_workflow",
      {
        runId,
        checkpointId: "cp-2",
        action: "resume",
        response: { action: "approve" },
        waitMs: 5_000,
      },
      ctx
    );

    assert.equal(finalResult.isError, false);
    assert.match(toolText(finalResult), /COMPLETED/);
    const finalStatus = finalResult.structuredContent as WorkflowRunStatus;
    assert.deepEqual(finalStatus.result, { released: true, reviewRound: 2 });
    assert.equal(finalStatus.reports.length, 1);
    assert.deepEqual(finalStatus.reports[0].payload, {
      released: true,
      reviewRound: 2,
    });
    assert.equal(
      finalStatus.phases.find((p) => p.title === "Submit PR & Sync ArgoCD")
        ?.status,
      "completed"
    );
    assert.equal(cache.getRun(runId)?.pendingCheckpoint, undefined);
    assert.equal(mock.parentMessages.length, 0);
  });

  it("notifies idle parent when detached workflow pauses at checkpoint and suppresses stale notification resolved mid-wait", async (t) => {
    const { workDir, runner, callTool } = createFixture(t);

    const wait1Entered = createDeferred<void>();
    const parentGate1 = createDeferred<{ status: "idle" }>();
    const wait2Entered = createDeferred<void>();
    const parentGate2 = createDeferred<{ status: "idle" }>();
    const checkpoint1Notified = createDeferred<string>();
    const completionNotified = createDeferred<string>();
    let parentRunning = true;

    const mock = createSubagentMockPaseo({
      onTurn: () => "coded",
      parentSnapshot: () => ({ status: parentRunning ? "running" : "idle" }),
      parentWaitGates: [
        { onEnter: () => wait1Entered.resolve(), promise: parentGate1.promise },
        { onEnter: () => wait2Entered.resolve(), promise: parentGate2.promise },
      ],
      onParentSend(msg) {
        if (msg.includes("Checkpoint ID: cp-1")) {
          checkpoint1Notified.resolve(msg);
        } else if (msg.includes("[Dynamic Workflow Completed]")) {
          completionNotified.resolve(msg);
        }
      },
    });

    const ctx = {
      agent: {
        id: "parent-bg",
        cwd: workDir,
        workspaceId: "ws-bg",
        provider: "codex/gpt-5.4",
      },
      paseo: mock.paseo,
      signal: new AbortController().signal,
    } as any;

    const detached = await callTool(
      "run_dynamic_workflow",
      {
        title: "Detached Checkpoint Run",
        waitMs: 0,
        script: `
          await phase("Code", () => agent("coder").ask("Write patch"));
          const d1 = await phase("Check 1", ({ parent }) => parent.ask("First check"));
          const d2 = await phase("Check 2", ({ parent }) => parent.ask("Second check"));
          return { d1, d2 };
        `,
      },
      ctx
    );
    assert.equal(detached.isError, false);
    assert.match(toolText(detached), /RUNNING IN BACKGROUND/);
    const runId = (detached.structuredContent as any).runId as string;
    const activeHandle = runner.getActiveHandle(runId)!;

    await waitForCheckpoint(activeHandle, "cp-1");
    await withTimeout(wait1Entered.promise, 2_000, "cp-1 waitForFinish entry");
    assert.equal(mock.parentMessages.length, 0);

    parentRunning = false;
    parentGate1.resolve({ status: "idle" });
    const cpMsg = await withTimeout(
      checkpoint1Notified.promise,
      2_000,
      "cp-1 checkpoint notification"
    );
    assert.match(cpMsg, /\[Dynamic Workflow Checkpoint\]/);
    assert.match(cpMsg, /Checkpoint ID: cp-1/);
    assert.match(cpMsg, /First check/);

    // Mark parent busy again, resume cp-1 detached, and verify cp-2 notification
    // enters waitForFinish() before being suppressed by an external RPC response.
    parentRunning = true;
    const resumeCp1 = await callTool(
      "respond_dynamic_workflow",
      {
        runId,
        checkpointId: "cp-1",
        action: "resume",
        response: "ok-1",
        waitMs: 0,
      },
      ctx
    );
    assert.equal(resumeCp1.isError, false);
    assert.match(toolText(resumeCp1), /RUNNING IN BACKGROUND/);

    await waitForCheckpoint(activeHandle, "cp-2");
    await withTimeout(wait2Entered.promise, 2_000, "cp-2 waitForFinish entry");

    // Human resolves cp-2 via RPC while deliverParentNotification is blocked in waitForFinish().
    await runner.respondCheckpoint({
      runId,
      checkpointId: "cp-2",
      action: "resume",
      response: "human-approved-2",
    });

    parentRunning = false;
    parentGate2.resolve({ status: "idle" });
    const doneMsg = await withTimeout(
      completionNotified.promise,
      2_000,
      "completion notification"
    );
    assert.match(doneMsg, /\[Dynamic Workflow Completed\]/);
    assert.match(doneMsg, /human-approved-2/);
    assert.equal(
      mock.parentMessages.filter((m) => m.includes("Checkpoint ID: cp-2"))
        .length,
      0,
      "already-resolved cp-2 must be suppressed after waitForFinish returns"
    );
  });

  it("supports action: 'inject' with syntax resilience, runtime error recovery, warm subagent reuse, recheck, and direct continue", async (t) => {
    const { workDir, cache, callTool } = createFixture(t);

    const mock = createSubagentMockPaseo({
      onTurn(agentName, prompt, turnIndex) {
        return JSON.stringify({ agentName, prompt, turnIndex });
      },
    });

    const ctx = {
      agent: {
        id: "parent-inject",
        cwd: workDir,
        workspaceId: "ws-inject",
        provider: "codex/gpt-5.4",
      },
      paseo: mock.paseo,
      signal: new AbortController().signal,
    } as any;

    const startRes = await callTool(
      "run_dynamic_workflow",
      {
        title: "Inject Flow",
        waitMs: 5_000,
        script: `
          await phase("Coding", () => agent("coder").ask("Initial impl"));
          const decision = await phase("Check", ({ parent }) =>
            parent.ask("Inspect diff", { state: { branch: "feat/inject" } })
          );
          return { finalDecision: decision };
        `,
      },
      ctx
    );
    assert.equal(startRes.isError, false);
    assert.match(toolText(startRes), /Checkpoint ID: cp-1/);
    const runId = (startRes.structuredContent as any).runId as string;

    // 1) Syntax error in injected script keeps cp-1 open and leaves persisted source untouched.
    const sourceBefore = await readWorkflowSource(cache.getRunInput(runId));
    const badSyntax = await callTool(
      "respond_dynamic_workflow",
      {
        runId,
        checkpointId: "cp-1",
        action: "inject",
        script: "const x = ;;;",
      },
      ctx
    );
    assert.equal(badSyntax.isError, true);
    assert.match(
      toolText(badSyntax),
      /unexpected token|syntax|expression expected/i
    );
    assert.equal(cache.getRun(runId)?.status, "waiting");
    assert.equal(cache.getRun(runId)?.pendingCheckpoint?.id, "cp-1");
    assert.deepEqual(
      await readWorkflowSource(cache.getRunInput(runId)),
      sourceBefore
    );

    // 2) Runtime error in injected script with default recheck (true) re-pauses safely at cp-2.
    const runtimeFail = await callTool(
      "respond_dynamic_workflow",
      {
        runId,
        checkpointId: "cp-1",
        action: "inject",
        script: `throw new Error("migration dry-run failed");`,
        waitMs: 5_000,
      },
      ctx
    );
    assert.equal(runtimeFail.isError, false);
    assert.match(toolText(runtimeFail), /Checkpoint ID: cp-2/);
    assert.match(toolText(runtimeFail), /migration dry-run failed/);
    assert.equal(
      cache.getRun(runId)?.pendingCheckpoint?.state?.lastInjectError,
      "migration dry-run failed"
    );

    // 3) Valid injected hotfix reuses warm coder, clears lastInjectError, and settles imperative phase.
    const hotfix = await callTool(
      "respond_dynamic_workflow",
      {
        runId,
        checkpointId: "cp-2",
        action: "inject",
        script: `
          phase("Hotfix");
          const out = await agent("coder").ask("Fix branch " + checkpoint.state.branch);
          return { fixed: true, out };
        `,
        recheck: true,
        waitMs: 5_000,
      },
      ctx
    );
    assert.equal(hotfix.isError, false);
    assert.match(toolText(hotfix), /Checkpoint ID: cp-3/);
    assert.match(toolText(hotfix), /\[Injected step completed\]/);
    assert.equal(mock.createCount.get("coder"), 1);
    assert.deepEqual(mock.sendPrompts.get("coder"), [
      "Fix branch feat/inject",
    ]);
    assert.equal(
      cache.getRun(runId)?.phases.find((p) => p.title === "Hotfix")?.status,
      "completed"
    );
    const cp3State = cache.getRun(runId)?.pendingCheckpoint?.state as Record<
      string,
      any
    >;
    assert.equal(cp3State.branch, "feat/inject");
    assert.equal(cp3State.lastInjectError, undefined);
    assert.equal(cp3State.lastInjectResult?.fixed, true);

    // 4) Inject with recheck:false executes script before resuming original workflow with response.
    const finishRes = await callTool(
      "respond_dynamic_workflow",
      {
        runId,
        checkpointId: "cp-3",
        action: "inject",
        script: `return await agent("coder").ask("Add final test");`,
        recheck: false,
        response: { approved: true, note: "shipped after hotfix" },
        waitMs: 5_000,
      },
      ctx
    );
    assert.equal(finishRes.isError, false);
    assert.match(toolText(finishRes), /COMPLETED/);
    assert.equal(mock.createCount.get("coder"), 1);
    assert.deepEqual(mock.sendPrompts.get("coder"), [
      "Fix branch feat/inject",
      "Add final test",
    ]);
    assert.deepEqual(
      (finishRes.structuredContent as WorkflowRunStatus).result,
      { finalDecision: { approved: true, note: "shipped after hotfix" } }
    );
    // Inject must keep original workflow script intact for future retries.
    assert.deepEqual(
      await readWorkflowSource(cache.getRunInput(runId)),
      sourceBefore
    );
  });

  it("supports action: 'replace' to rewrite remaining workflow, blocks every superseded primitive and clean return, aborts stale siblings, and updates file-backed source", async (t) => {
    const { workDir, cache, callTool } = createFixture(t);

    let staleAgentCalled = false;
    const mock = createSubagentMockPaseo({
      onTurn(agentName, prompt, turnIndex) {
        if (agentName === "should-never-run") {
          staleAgentCalled = true;
        }
        return JSON.stringify({ agentName, prompt, turnIndex });
      },
    });

    const initialSource = `
      await phase("Coding", () => agent("coder").ask("Build payment flow"));
      const staleSleep = sleep(60_000).catch(() => "stale-aborted");
      try {
        await phase("Initiator Check", ({ parent }) =>
          parent.ask("Ready to auto-merge to prod?", {
            state: { branch: "feat/payments", risk: "high" },
          })
        );
      } catch {
        // Wrap each primitive independently so every supersession guard is actually exercised.
        try { report({ staleFallbackRan: true }); } catch {}
        try { await agent("should-never-run").ask("must not execute"); } catch {}
        try { await phase("Auto Merge Prod", () => agent("should-never-run").ask("prod merge")); } catch {}
        try { await artifact.markdown("stale-artifact", "must not write"); } catch {}
      }
      await staleSleep;
      // Normal return after swallowing errors exercises replacement takeover on clean exit.
      return { path: "old" };
    `;
    writeFileSync(join(workDir, "release.ts"), initialSource, "utf-8");

    const ctx = {
      agent: {
        id: "parent-replace",
        cwd: workDir,
        workspaceId: "ws-replace",
        provider: "codex/gpt-5.4",
      },
      paseo: mock.paseo,
      signal: new AbortController().signal,
    } as any;

    const startRes = await callTool(
      "run_dynamic_workflow",
      {
        title: "Replaceable Release",
        path: "release.ts",
        waitMs: 5_000,
      },
      ctx
    );
    assert.equal(startRes.isError, false);
    assert.match(toolText(startRes), /Checkpoint ID: cp-1/);
    const runId = (startRes.structuredContent as any).runId as string;

    // Syntax error on replace keeps cp-1 open and preserves original file path source.
    const sourceBefore = await readWorkflowSource(cache.getRunInput(runId));
    const badReplace = await callTool(
      "respond_dynamic_workflow",
      {
        runId,
        checkpointId: "cp-1",
        action: "replace",
        script: "if ( {",
      },
      ctx
    );
    assert.equal(badReplace.isError, true);
    assert.match(
      toolText(badReplace),
      /unexpected token|syntax|expression expected|parenthesized expression/i
    );
    assert.equal(cache.getRun(runId)?.status, "waiting");
    assert.equal(cache.getRun(runId)?.pendingCheckpoint?.id, "cp-1");
    assert.deepEqual(
      await readWorkflowSource(cache.getRunInput(runId)),
      sourceBefore
    );

    // Replace remaining pipeline with a staging-only flow that reuses warm coder and adds a second checkpoint.
    const replaced = await callTool(
      "respond_dynamic_workflow",
      {
        runId,
        checkpointId: "cp-1",
        action: "replace",
        waitMs: 5_000,
        script: `
          const note = await phase("Draft PR Prep", () =>
            agent("coder").ask("Prepare draft PR notes for " + checkpoint.state.branch)
          );
          const ok = await phase("Staging Gate", ({ parent }) =>
            parent.ask("Approve staging deploy?", { state: { risk: checkpoint.state.risk } })
          );
          return { path: "staging-only", branch: checkpoint.state.branch, ok, note };
        `,
      },
      ctx
    );

    assert.equal(replaced.isError, false);
    assert.match(toolText(replaced), /Checkpoint ID: cp-2/);
    assert.match(toolText(replaced), /Approve staging deploy\?/);
    assert.equal(staleAgentCalled, false, "old script must not execute after replacement");
    assert.equal(mock.createCount.get("coder"), 1, "replacement script must reuse warm coder");
    assert.deepEqual(mock.sendPrompts.get("coder"), [
      "Prepare draft PR notes for feat/payments",
    ]);

    const runMid = cache.getRun(runId)!;
    assert.equal(
      runMid.phases.find((p) => p.title === "Initiator Check")?.status,
      "completed"
    );
    assert.ok(!runMid.phases.some((p) => p.title === "Auto Merge Prod"));
    assert.equal(
      runMid.reports.some((r) => r.payload?.staleFallbackRan),
      false
    );
    assert.equal(runMid.artifacts?.length ?? 0, 0);

    const finalRes = await callTool(
      "respond_dynamic_workflow",
      {
        runId,
        checkpointId: "cp-2",
        action: "resume",
        response: { stagingApproved: true },
        waitMs: 5_000,
      },
      ctx
    );
    assert.equal(finalRes.isError, false);
    assert.match(toolText(finalRes), /COMPLETED/);
    const finalStatus = finalRes.structuredContent as WorkflowRunStatus;
    assert.equal(finalStatus.result.path, "staging-only");
    assert.equal(finalStatus.result.branch, "feat/payments");
    assert.deepEqual(finalStatus.result.ok, { stagingApproved: true });

    const updatedSource = await readWorkflowSource(cache.getRunInput(runId));
    assert.equal(updatedSource?.path, undefined);
    assert.ok(updatedSource?.source.includes("Replaced at checkpoint cp-1"));
    assert.ok(updatedSource?.source.includes("Staging Gate"));
  });

  it("handles abort inside try/catch, cancel while waiting/queued, checkpoint timeout, mismatch validation, and concurrent parent.ask serialization", async (t) => {
    const { workDir, cache, runner, callTool } = createFixture(t);

    const mock = createSubagentMockPaseo({
      onTurn: () => "ok",
    });
    const ctx = {
      agent: {
        id: "parent-edge",
        cwd: workDir,
        workspaceId: "ws-edge",
        provider: "codex/gpt-5.4",
      },
      paseo: mock.paseo,
      signal: new AbortController().signal,
    } as any;

    // 1) Mismatch validation + abort (even if workflow wraps parent.ask in try/catch).
    const abortStart = await callTool(
      "run_dynamic_workflow",
      {
        title: "Abortable",
        waitMs: 5_000,
        script: `
          await agent("coder").ask("Draft");
          try {
            await parent.ask("Proceed?");
          } catch {}
          return "should-stay-cancelled";
        `,
      },
      ctx
    );
    assert.equal(abortStart.isError, false);
    const abortRunId = (abortStart.structuredContent as any).runId as string;

    const mismatch = await callTool(
      "respond_dynamic_workflow",
      { runId: abortRunId, checkpointId: "cp-999", action: "resume" },
      ctx
    );
    assert.equal(mismatch.isError, true);
    assert.match(toolText(mismatch), /does not match active checkpoint/i);

    const aborted = await callTool(
      "respond_dynamic_workflow",
      {
        runId: abortRunId,
        checkpointId: "cp-1",
        action: "abort",
        reason: "Too risky to ship today",
      },
      ctx
    );
    assert.equal(aborted.isError, false);
    assert.match(toolText(aborted), /CANCELLED/);
    assert.match(toolText(aborted), /Too risky to ship today/);
    assert.equal(mock.getArchivedCount(), 1);
    assert.equal(cache.getRun(abortRunId)?.pendingCheckpoint, undefined);
    assert.equal(mock.parentMessages.length, 0);

    // 2) Cancel while paused with a second parent.ask queued in slotWaiters.
    const cancelHandle = runner.start(
      {
        cwd: workDir,
        script: `
          await agent("worker-cancel").ask("Prep");
          await Promise.all([
            parent.ask("Queued 1"),
            parent.ask("Queued 2"),
          ]);
        `,
      },
      mock.paseo
    );
    await waitForCheckpoint(cancelHandle, "cp-1");
    await runner.cancel(cancelHandle.runId);
    const cancelFinal = await withTimeout(
      cancelHandle.promise,
      2_000,
      "cancelled waiting run"
    );
    assert.equal(cancelFinal.status, "cancelled");
    assert.equal(cancelFinal.pendingCheckpoint, undefined);
    assert.equal(mock.getArchivedCount(), 2);

    // 3) Checkpoint timeoutMs produces checkpoint-specific error and marks phase failed.
    const timeoutStatus = await runner.run(
      {
        cwd: workDir,
        script: `return await parent.ask("Too slow", { timeoutMs: 30 });`,
      },
      mock.paseo
    );
    assert.equal(timeoutStatus.status, "failed");
    assert.match(
      timeoutStatus.error ?? "",
      /Checkpoint 'cp-1' timed out after \d+ms/
    );
    assert.equal(timeoutStatus.pendingCheckpoint, undefined);
    assert.equal(timeoutStatus.phases[0]?.status, "failed");

    // 4) Concurrent parent.ask calls serialize strictly FIFO without clobbering.
    const serialHandle = runner.start(
      {
        cwd: workDir,
        script: `
          const [a, b] = await Promise.all([
            parent.ask("First question"),
            parent.ask("Second question"),
          ]);
          return { a, b };
        `,
      },
      mock.paseo
    );
    const cp1 = await waitForCheckpoint(serialHandle, "cp-1");
    assert.equal(cp1.checkpoint.prompt, "First question");
    await runner.respondCheckpoint({
      runId: serialHandle.runId,
      checkpointId: "cp-1",
      action: "resume",
      response: "A1",
    });

    const cp2 = await waitForCheckpoint(serialHandle, "cp-2");
    assert.equal(cp2.checkpoint.prompt, "Second question");
    await runner.respondCheckpoint({
      runId: serialHandle.runId,
      checkpointId: "cp-2",
      action: "resume",
      response: "B2",
    });
    const serialFinal = await withTimeout(
      serialHandle.promise,
      2_000,
      "serialized parent.ask run"
    );
    assert.equal(serialFinal.status, "completed");
    assert.deepEqual(serialFinal.result, { a: "A1", b: "B2" });
  });

  it("handles inject(recheck:false) return fallback, error propagation, double-respond race, tool abort detach, notifyOnFinish:false, and archived parent suppression", async (t) => {
    const { workDir, runner, callTool } = createFixture(t);

    let archivedParent = false;
    const mock = createSubagentMockPaseo({
      onTurn: (_name, prompt) => `ok:${prompt}`,
      parentSnapshot: () => ({
        status: "idle",
        archivedAt: archivedParent ? "2026-01-01T00:00:00Z" : undefined,
      }),
    });
    const makeCtx = (signal?: AbortSignal) =>
      ({
        agent: {
          id: "parent-bounds",
          cwd: workDir,
          workspaceId: "ws-b",
          provider: "codex/gpt-5.4",
        },
        paseo: mock.paseo,
        signal: signal ?? new AbortController().signal,
      }) as any;

    // 1) inject(recheck:false) without explicit response returns injectResult + concurrent double-respond rejects second caller.
    const start1 = await callTool(
      "run_dynamic_workflow",
      { waitMs: 5_000, script: `return { got: await parent.ask("Gate?") };` },
      makeCtx()
    );
    const runId1 = (start1.structuredContent as any).runId as string;

    const [r1, r2] = await Promise.all([
      callTool(
        "respond_dynamic_workflow",
        {
          runId: runId1,
          action: "inject",
          script: `return { fromInject: 42 };`,
          recheck: false,
          waitMs: 5_000,
        },
        makeCtx()
      ),
      callTool(
        "respond_dynamic_workflow",
        { runId: runId1, action: "resume", response: "late" },
        makeCtx()
      ),
    ]);
    assert.equal(r1.isError, false);
    assert.deepEqual((r1.structuredContent as WorkflowRunStatus).result, {
      got: { fromInject: 42 },
    });
    assert.equal(r2.isError, true);
    assert.match(toolText(r2), /not waiting at a checkpoint|not active/i);

    // 2) inject(recheck:false) runtime failure propagates and fails the workflow.
    const start2 = await callTool(
      "run_dynamic_workflow",
      { waitMs: 5_000, script: `return await parent.ask("Gate 2?");` },
      makeCtx()
    );
    const runId2 = (start2.structuredContent as any).runId as string;
    const failInject = await callTool(
      "respond_dynamic_workflow",
      {
        runId: runId2,
        action: "inject",
        script: `throw new Error("fatal hotfix failure");`,
        recheck: false,
        waitMs: 5_000,
      },
      makeCtx()
    );
    assert.equal(failInject.isError, true);
    assert.match(toolText(failInject), /fatal hotfix failure/);
    assert.equal(
      (failInject.structuredContent as WorkflowRunStatus).status,
      "failed"
    );

    // 3) Pre-aborted signal on respond_dynamic_workflow returns error without touching run.
    const preAborted = new AbortController();
    preAborted.abort();
    const abortedResp = await callTool(
      "respond_dynamic_workflow",
      { runId: runId2, action: "resume" },
      makeCtx(preAborted.signal)
    );
    assert.equal(abortedResp.isError, true);
    assert.match(toolText(abortedResp), /cancelled before delivery/i);

    // 4) notifyOnFinish:false suppresses detached checkpoint & completion notifications;
    //    archived parent suppresses detached failure notifications.
    const silentStart = await callTool(
      "run_dynamic_workflow",
      {
        waitMs: 0,
        notifyOnFinish: false,
        script: `return await parent.ask("Silent gate");`,
      },
      makeCtx()
    );
    const silentRunId = (silentStart.structuredContent as any).runId as string;
    const silentHandle = runner.getActiveHandle(silentRunId)!;
    await waitForCheckpoint(silentHandle, "cp-1");
    await runner.respondCheckpoint({
      runId: silentRunId,
      checkpointId: "cp-1",
      action: "resume",
      response: "silent-ok",
    });
    const silentDone = await withTimeout(
      silentHandle.promise,
      2_000,
      "silent run finish"
    );
    assert.equal(silentDone.status, "completed");
    assert.equal(mock.parentMessages.length, 0);

    archivedParent = true;
    const failNotifiedStart = await callTool(
      "run_dynamic_workflow",
      {
        waitMs: 0,
        notifyOnFinish: true,
        script: `await parent.ask("Archived gate"); throw new Error("boom");`,
      },
      makeCtx()
    );
    const archivedRunId = (failNotifiedStart.structuredContent as any)
      .runId as string;
    const archivedHandle = runner.getActiveHandle(archivedRunId)!;
    await waitForCheckpoint(archivedHandle, "cp-1");
    await runner.respondCheckpoint({
      runId: archivedRunId,
      checkpointId: "cp-1",
      action: "resume",
    });
    const archivedDone = await withTimeout(
      archivedHandle.promise,
      2_000,
      "archived parent failed run"
    );
    assert.equal(archivedDone.status, "failed");
    assert.equal(mock.parentMessages.length, 0);
  });

  it("serializes same-name asks via deterministic barriers, runs distinct agents concurrently, and releases lock on failure", async (t) => {
    const { workDir, runner } = createFixture(t);
    const shared1Started = createDeferred<void>();
    const releaseShared1 = createDeferred<void>();
    const siblingStarted = createDeferred<void>();
    let sharedInFlight = 0;
    let peakSharedInFlight = 0;
    let totalInFlight = 0;
    let peakTotalInFlight = 0;
    let failFirstFlaky = true;

    const mock = createSubagentMockPaseo({
      async onTurn(agentName, prompt, turnIndex) {
        totalInFlight += 1;
        peakTotalInFlight = Math.max(peakTotalInFlight, totalInFlight);
        try {
          if (agentName === "shared-coder") {
            sharedInFlight += 1;
            peakSharedInFlight = Math.max(peakSharedInFlight, sharedInFlight);
            try {
              if (turnIndex === 1) {
                shared1Started.resolve();
                await releaseShared1.promise;
              }
            } finally {
              sharedInFlight -= 1;
            }
          } else if (agentName === "distinct-sibling") {
            siblingStarted.resolve();
            await releaseShared1.promise;
          } else if (agentName === "flaky" && prompt === "boom" && failFirstFlaky) {
            failFirstFlaky = false;
            throw new Error("transient failure");
          }
          return `done:${prompt}`;
        } finally {
          totalInFlight -= 1;
        }
      },
    });

    const handle = runner.start(
      {
        cwd: workDir,
        maxConcurrency: 4,
        script: `
          const coder = agent("shared-coder");
          const sibling = agent("distinct-sibling");
          const [r1, r2, sib] = await Promise.all([
            coder.ask("task-1"),
            coder.ask("task-2"),
            sibling.ask("side-task"),
          ]);
          const flaky = agent("flaky");
          const settled = await Promise.allSettled([
            flaky.ask("boom"),
            flaky.ask("recover"),
          ]);
          return {
            r1,
            r2,
            sib,
            flakyResults: settled.map((s) =>
              s.status === "fulfilled" ? s.value : s.reason.message
            ),
          };
        `,
      },
      mock.paseo
    );

    await withTimeout(shared1Started.promise, 2_000, "shared-coder task-1");
    await withTimeout(siblingStarted.promise, 2_000, "distinct-sibling concurrent start");
    assert.equal(sharedInFlight, 1, "task-2 must wait while task-1 holds same-agent lock");
    assert.equal(peakTotalInFlight, 2, "distinct agents must run concurrently");
    assert.equal(mock.createCount.get("shared-coder"), 1);
    assert.equal(mock.sendPrompts.get("shared-coder"), undefined);

    releaseShared1.resolve();
    const result = await withTimeout(handle.promise, 2_000, "lock test completion");
    assert.equal(result.status, "completed");
    assert.equal(peakSharedInFlight, 1);
    assert.deepEqual(mock.sendPrompts.get("shared-coder"), ["task-2"]);
    assert.equal(result.result.r1, "done:task-1");
    assert.equal(result.result.r2, "done:task-2");
    assert.equal(result.result.sib, "done:side-task");
    assert.match(result.result.flakyResults[0], /transient failure/);
    assert.equal(result.result.flakyResults[1], "done:recover");
  });

  it("formats checkpoint merge states and inject outcome prompts across edge-case shapes", () => {
    assert.deepEqual(mergeCheckpointState(undefined, { a: 1 }), { a: 1 });
    assert.deepEqual(mergeCheckpointState("raw", { a: 1 }), {
      previousState: "raw",
      a: 1,
    });
    assert.deepEqual(mergeCheckpointState([1, 2], { a: 1 }), {
      previousState: [1, 2],
      a: 1,
    });
    assert.deepEqual(mergeCheckpointState({ branch: "main" }, { a: 1 }), {
      branch: "main",
      a: 1,
    });

    assert.match(
      formatInjectOutcomePrompt("Check", { ok: true, result: undefined }),
      /\(no return value\)/
    );
    assert.match(
      formatInjectOutcomePrompt("Check", { ok: true, result: "plain text" }),
      /Result: plain text/
    );
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    assert.match(
      formatInjectOutcomePrompt("Check", { ok: true, result: circular }),
      /\[object Object\]/
    );
    const huge = "x".repeat(3_200);
    const clippedPrompt = formatInjectOutcomePrompt("Check", {
      ok: true,
      result: huge,
    });
    assert.ok(clippedPrompt.includes("…"));
    assert.ok(clippedPrompt.length < 3_250);
  });

  it("recovers dead-PID waiting runs while preserving live-PID and ownerless waiting runs", (t) => {
    const workDir = mkdtempSync(join(tmpdir(), "paseo-wf-recover-test-"));
    const dbPath = join(workDir, "cache.sqlite");
    let cache: WorkflowCache | undefined;
    t.after(() => {
      cache?.close();
      rmSync(workDir, { recursive: true, force: true });
    });

    const initCache = new WorkflowCache(dbPath);
    initCache.close();

    const deadPid = 424242;
    const livePid = process.pid;
    t.mock.method(process, "kill", (pid: number) => {
      if (pid === deadPid) {
        const err = new Error("No such process") as NodeJS.ErrnoException;
        err.code = "ESRCH";
        throw err;
      }
      return true;
    });

    const rawDb = new DatabaseSync(dbPath);
    try {
      const insert = rawDb.prepare(
        `INSERT INTO workflow_runs (
          id, title, workspace_id, parent_agent_id, status, current_phase,
          phases_json, reports_json, cached_steps, live_steps, started_at, owner_pid, checkpoint_json
        ) VALUES (?, ?, ?, ?, 'waiting', 'Initiator Check', ?, '[]', 0, 1, ?, ?, ?)`
      );
      const phases = JSON.stringify([
        {
          title: "Initiator Check",
          timestamp: 1,
          status: "waiting",
          workers: [{ name: "coder", status: "running" }],
          gate: { command: "pnpm test", exitCode: 0, status: "running" },
        },
      ]);
      const cp = JSON.stringify({
        id: "cp-1",
        phase: "Initiator Check",
        prompt: "Approve?",
        createdAt: 1,
      });
      insert.run("dwf-dead", "Dead", "ws-1", "parent-1", phases, 1, deadPid, cp);
      insert.run("dwf-live", "Live", "ws-1", "parent-1", phases, 2, livePid, cp);
      insert.run("dwf-legacy", "Legacy", "ws-1", "parent-1", phases, 3, null, cp);
    } finally {
      rawDb.close();
    }

    cache = new WorkflowCache(dbPath);
    cache.recoverInterruptedRuns();

    const dead = cache.getRun("dwf-dead")!;
    assert.equal(dead.status, "failed");
    assert.match(dead.error ?? "", /waiting for initiator checkpoint/i);
    assert.equal(dead.pendingCheckpoint, undefined);
    assert.equal(dead.phases[0].status, "failed");
    assert.equal(dead.phases[0].workers?.[0].status, "failed");
    assert.equal(dead.phases[0].gate?.status, "interrupted");

    assert.equal(cache.getRun("dwf-live")?.status, "waiting");
    assert.equal(cache.getRun("dwf-live")?.pendingCheckpoint?.id, "cp-1");
    assert.equal(cache.getRun("dwf-legacy")?.status, "waiting");
  });

  it("prioritizes waiting runs in pill summaries, deep-clones pendingCheckpoint in toTimelineData, and documents all checkpoint actions", () => {
    const waitingRun: WorkflowRunStatus = {
      runId: "dwf-wait-1",
      title: "Release Pipeline",
      status: "waiting",
      currentPhase: "Initiator Check",
      phases: [{ title: "Initiator Check", timestamp: 10, status: "waiting", workers: [] }],
      reports: [],
      cachedStepsCount: 0,
      liveStepsCount: 1,
      startedAt: 100,
      pendingCheckpoint: {
        id: "cp-1",
        phase: "Initiator Check",
        title: "Verify PR",
        prompt: "Review diff",
        state: { risk: "high" },
        createdAt: 110,
      },
    };
    const runningRun: WorkflowRunStatus = {
      ...waitingRun,
      runId: "dwf-run-2",
      status: "running",
      startedAt: 200,
      pendingCheckpoint: undefined,
    };

    const sorted = sortWorkflowRunsForDisplay([runningRun, waitingRun]);
    assert.equal(sorted[0].runId, "dwf-wait-1", "waiting runs sort ahead of running runs");

    const summary = summarizeAgentWorkflows("a1", "ws1", [waitingRun]);
    assert.equal(summary.runningRuns, 1);
    assert.equal(summary.latestRunStatus, "waiting");
    assert.equal(formatWorkflowPillLabel(summary), "1 workflow waiting");
    assert.equal(
      formatWorkflowPillTitle(summary),
      "Release Pipeline · Waiting: Initiator Check"
    );

    const timelineData = toTimelineData(waitingRun);
    assert.deepEqual(timelineData.pendingCheckpoint, waitingRun.pendingCheckpoint);
    (waitingRun.pendingCheckpoint!.state as Record<string, string>).risk = "mutated";
    assert.equal(
      (timelineData.pendingCheckpoint?.state as Record<string, string>).risk,
      "high"
    );

    const withoutCheckpoint = toTimelineData(runningRun);
    assert.equal("pendingCheckpoint" in withoutCheckpoint, false);

    for (const policy of ["balanced", "strict", "manual"] as const) {
      const prompt = buildWorkflowSystemPrompt(policy);
      assert.match(prompt, /parent\.ask/);
      assert.match(prompt, /respond_dynamic_workflow/);
      for (const action of ["resume", "inject", "replace", "abort"]) {
        assert.match(prompt, new RegExp(`action:\\s*"${action}"`));
      }
    }
  });
});
