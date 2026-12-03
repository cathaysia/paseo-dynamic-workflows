import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, type TestContext } from "node:test";
import {
  WorkflowCache,
  type WorkflowCacheChange,
} from "../server/engine/cache.ts";
import {
  createAgentWorkflowsSubscriptionHandler,
  createWorkflowSummariesSubscriptionHandler,
} from "../server/watchers.ts";
import {
  formatWorkflowPillLabel,
  formatWorkflowPillTitle,
  resolveWorkflowDisplayTitle,
  sortWorkflowRunsForDisplay,
  summarizeAgentWorkflows,
} from "../shared/pill-summary.ts";
import type {
  AgentWorkflowsEvent,
  WorkflowRunStatus,
  WorkflowSummariesEvent,
} from "../shared/types.ts";

function makeRun(
  overrides: Partial<WorkflowRunStatus> & { runId: string }
): WorkflowRunStatus {
  return {
    status: "completed",
    phases: [],
    reports: [],
    cachedStepsCount: 0,
    liveStepsCount: 1,
    startedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function createTempCache(t: TestContext): {
  dbPath: string;
  cache: WorkflowCache;
} {
  const dir = mkdtempSync(join(tmpdir(), "paseo-wf-pill-test-"));
  const dbPath = join(dir, "cache.sqlite");
  let cache: WorkflowCache | undefined;
  t.after(() => {
    try {
      cache?.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  cache = new WorkflowCache(dbPath);
  return { dbPath, cache };
}

function createEventQueue<T>() {
  const buffered: T[] = [];
  const waiters: Array<(value: T) => void> = [];
  return {
    push(event: T) {
      const waiter = waiters.shift();
      if (waiter) waiter(event);
      else buffered.push(event);
    },
    async next(label: string, timeoutMs = 1500): Promise<T> {
      if (buffered.length > 0) return buffered.shift()!;
      return await new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(onEvent);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for event: ${label}`));
        }, timeoutMs);
        const onEvent = (value: T) => {
          clearTimeout(timer);
          resolve(value);
        };
        waiters.push(onEvent);
      });
    },
    pendingCount() {
      return buffered.length;
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

describe("pill summary formatting and ordering", () => {
  it("resolves display titles from title, scriptPath basename, or runId", () => {
    assert.equal(
      resolveWorkflowDisplayTitle({
        runId: "dwf-1",
        title: "  Deploy Audit  ",
        scriptPath: ".paseo/audit.ts",
      }),
      "Deploy Audit"
    );
    assert.equal(
      resolveWorkflowDisplayTitle({
        runId: "dwf-2",
        title: "   ",
        scriptPath: "workflows\\nested\\security-review.ts\\",
      }),
      "security-review"
    );
    assert.equal(
      resolveWorkflowDisplayTitle({
        runId: "dwf-3",
        scriptPath: ".env",
      }),
      ".env"
    );
    assert.equal(resolveWorkflowDisplayTitle({ runId: "dwf-4" }), "dwf-4");
  });

  it("sorts running workflows first, newest first, breaks ties by runId, and does not mutate input", () => {
    const runs = [
      makeRun({ runId: "done-old", status: "completed", startedAt: 100 }),
      makeRun({ runId: "run-a", status: "running", startedAt: 200 }),
      makeRun({ runId: "done-new", status: "failed", startedAt: 500 }),
      makeRun({ runId: "run-b", status: "running", startedAt: 200 }),
    ];
    const originalOrder = runs.map((r) => r.runId);
    const sorted = sortWorkflowRunsForDisplay(runs);

    assert.deepEqual(
      sorted.map((r) => r.runId),
      ["run-b", "run-a", "done-new", "done-old"]
    );
    assert.deepEqual(
      runs.map((r) => r.runId),
      originalOrder
    );
  });

  it("summarizes full AgentWorkflowSummary structs, labels, and tooltips across boundary states", () => {
    const empty = summarizeAgentWorkflows("a0", "ws0", []);
    assert.deepEqual(empty, {
      agentId: "a0",
      workspaceId: "ws0",
      totalRuns: 0,
      runningRuns: 0,
      completedRuns: 0,
      failedRuns: 0,
      activeRunId: null,
      activeRunTitle: null,
      activePhase: null,
      latestRunStatus: null,
    });
    assert.equal(formatWorkflowPillLabel(empty), "0 workflows");

    const runningSingle = summarizeAgentWorkflows("a1", "ws1", [
      makeRun({
        runId: "dwf-run",
        title: "Parallel audit",
        status: "running",
        currentPhase: "Review",
        startedAt: 200,
      }),
    ]);
    assert.deepEqual(runningSingle, {
      agentId: "a1",
      workspaceId: "ws1",
      totalRuns: 1,
      runningRuns: 1,
      completedRuns: 0,
      failedRuns: 0,
      activeRunId: "dwf-run",
      activeRunTitle: "Parallel audit",
      activePhase: "Review",
      latestRunStatus: "running",
    });
    assert.equal(formatWorkflowPillLabel(runningSingle), "1 workflow running");
    assert.equal(
      formatWorkflowPillTitle(runningSingle),
      "Parallel audit · Phase: Review"
    );

    const runningPlural = summarizeAgentWorkflows("a1", "ws1", [
      makeRun({
        runId: "dwf-r1",
        status: "running",
        currentPhase: "   ",
        startedAt: 100,
      }),
      makeRun({ runId: "dwf-r2", status: "running", startedAt: 200 }),
    ]);
    assert.equal(runningPlural.activeRunId, "dwf-r2");
    assert.equal(runningPlural.activePhase, null);
    assert.equal(formatWorkflowPillLabel(runningPlural), "2 workflows running");
    assert.equal(
      formatWorkflowPillTitle({
        ...runningPlural,
        activeRunTitle: null,
      }),
      "Dynamic Workflows (2 running / 2 total)"
    );

    const runningSubset = summarizeAgentWorkflows("a1", "ws1", [
      makeRun({ runId: "dwf-1", status: "running", startedAt: 300 }),
      makeRun({ runId: "dwf-2", status: "completed", startedAt: 200 }),
      makeRun({ runId: "dwf-3", status: "failed", startedAt: 100 }),
    ]);
    assert.deepEqual(runningSubset, {
      agentId: "a1",
      workspaceId: "ws1",
      totalRuns: 3,
      runningRuns: 1,
      completedRuns: 1,
      failedRuns: 1,
      activeRunId: "dwf-1",
      activeRunTitle: "dwf-1",
      activePhase: null,
      latestRunStatus: "running",
    });
    assert.equal(formatWorkflowPillLabel(runningSubset), "1/3 workflows");
    assert.equal(formatWorkflowPillTitle(runningSubset), "Running: dwf-1");

    const singleCompleted = summarizeAgentWorkflows("a1", "ws1", [
      makeRun({ runId: "dwf-ok", status: "completed", startedAt: 100 }),
    ]);
    assert.equal(formatWorkflowPillLabel(singleCompleted), "1 workflow");
    assert.equal(
      formatWorkflowPillTitle(singleCompleted),
      "Dynamic Workflows (1 recorded)"
    );

    const singleCancelled = summarizeAgentWorkflows("a1", "ws1", [
      makeRun({ runId: "dwf-can", status: "cancelled", startedAt: 100 }),
    ]);
    assert.equal(singleCancelled.latestRunStatus, "cancelled");
    assert.equal(singleCancelled.failedRuns, 0);
    assert.equal(formatWorkflowPillLabel(singleCancelled), "1 workflow");

    const singleFailed = summarizeAgentWorkflows("a1", "ws1", [
      makeRun({ runId: "dwf-fail", status: "failed", startedAt: 100 }),
    ]);
    assert.equal(formatWorkflowPillLabel(singleFailed), "1 workflow failed");
    assert.equal(
      formatWorkflowPillTitle(singleFailed),
      "Dynamic Workflows (1 recorded, 1 failed)"
    );
  });
});

describe("WorkflowCache parent-agent indexing, backfill, and change notifications", () => {
  it("backfills legacy rows while tolerating malformed input_json and preserves links across ON CONFLICT", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "paseo-wf-legacy-"));
    const dbPath = join(dir, "cache.sqlite");
    let cache: WorkflowCache | undefined;
    t.after(() => {
      try {
        cache?.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    const legacyDb = new DatabaseSync(dbPath);
    try {
      legacyDb.exec(`
        CREATE TABLE workflow_runs (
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
      `);
      const insertLegacy = legacyDb.prepare(
        `INSERT INTO workflow_runs (
          id, title, status, phases_json, reports_json, cached_steps, live_steps, started_at, input_json
        ) VALUES (?, ?, ?, '[]', '[]', 0, 1, ?, ?)`
      );
      insertLegacy.run("dwf-corrupt", "Corrupt Row", "failed", 900, "{not-json");
      insertLegacy.run(
        "dwf-legacy",
        "Legacy Run",
        "failed",
        1000,
        JSON.stringify({
          cwd: "/tmp/repo",
          workspaceId: "ws-legacy",
          parentAgentId: "agent-legacy",
        })
      );
    } finally {
      legacyDb.close();
    }

    cache = new WorkflowCache(dbPath);

    const byAgent = cache.listRunsByParentAgent("agent-legacy");
    assert.equal(byAgent.length, 1);
    assert.equal(byAgent[0].runId, "dwf-legacy");
    assert.equal(byAgent[0].workspaceId, "ws-legacy");
    assert.equal(byAgent[0].parentAgentId, "agent-legacy");

    assert.deepEqual(cache.listRunSummariesByParentAgent([]), []);

    // All parent-agent summaries exclude rows with NULL parent_agent_id (like dwf-corrupt).
    const allParentSummaries = cache.listRunSummariesByParentAgent();
    assert.deepEqual(
      allParentSummaries.map((r) => r.runId),
      ["dwf-legacy"]
    );

    // saveRun derives links from input and preserves them on subsequent updates omitting input/ids.
    cache.saveRun(
      makeRun({ runId: "dwf-link", status: "running", startedAt: 2000 }),
      {
        cwd: "/tmp/repo",
        workspaceId: "ws-2",
        parentAgentId: "agent-2",
      }
    );
    cache.saveRun(
      makeRun({ runId: "dwf-link", status: "completed", startedAt: 2000 })
    );
    const persisted = cache.getRun("dwf-link");
    assert.equal(persisted?.status, "completed");
    assert.equal(persisted?.workspaceId, "ws-2");
    assert.equal(persisted?.parentAgentId, "agent-2");
  });

  it("emits save/delete events, isolates subscriber errors, stops after unsubscribe, and cascades step deletion", (t) => {
    const { cache } = createTempCache(t);
    const changes: WorkflowCacheChange[] = [];
    let badCalls = 0;

    const unsubBad = cache.subscribe(() => {
      badCalls += 1;
      throw new Error("subscriber failure should not break persistence");
    });
    const unsubGood = cache.subscribe((change) => changes.push(change));

    cache.saveRun(
      makeRun({
        runId: "dwf-n1",
        workspaceId: "ws-1",
        parentAgentId: "agent-1",
        status: "running",
      })
    );
    cache.saveStep("dwf-n1", "worker-a", "prompt-1", { ok: true });

    assert.equal(badCalls, 1);
    assert.equal(cache.getRun("dwf-n1")?.status, "running");
    assert.deepEqual(cache.getCachedStep("worker-a", "prompt-1"), {
      hit: true,
      value: { ok: true },
    });

    cache.deleteRun("dwf-n1");
    assert.equal(badCalls, 2);
    assert.equal(cache.getRun("dwf-n1"), null);
    assert.equal(cache.getCachedStep("worker-a", "prompt-1"), null);

    // Deleting a non-existent run is a no-op and emits no notification.
    cache.deleteRun("dwf-missing");
    assert.equal(badCalls, 2);

    unsubBad();
    unsubGood();

    cache.saveRun(
      makeRun({
        runId: "dwf-n2",
        workspaceId: "ws-1",
        parentAgentId: "agent-1",
        status: "completed",
      })
    );
    assert.equal(badCalls, 2);
    assert.deepEqual(changes, [
      { kind: "save", runId: "dwf-n1", parentAgentId: "agent-1" },
      { kind: "delete", runId: "dwf-n1", parentAgentId: "agent-1" },
    ]);
  });
});

describe("server workflow subscription watchers", () => {
  it("streams paginated summary updates, filters archived/no-workspace agents, handles remove, and cleans up on abort", async (t) => {
    const { cache } = createTempCache(t);
    cache.saveRun(
      makeRun({
        runId: "dwf-a1",
        title: "Initial Pipeline",
        workspaceId: "ws-1",
        parentAgentId: "agent-a",
        status: "completed",
        startedAt: 100,
      })
    );
    cache.saveRun(
      makeRun({
        runId: "dwf-b1",
        title: "Second Agent Flow",
        workspaceId: "ws-2",
        parentAgentId: "agent-b",
        status: "failed",
        startedAt: 120,
      })
    );
    cache.saveRun(
      makeRun({
        runId: "dwf-archived-run",
        workspaceId: "ws-1",
        parentAgentId: "agent-archived",
        status: "running",
        startedAt: 150,
      })
    );
    cache.saveRun(
      makeRun({
        runId: "dwf-no-ws-run",
        workspaceId: "ws-1",
        parentAgentId: "agent-no-ws",
        status: "running",
        startedAt: 160,
      })
    );

    type AgentUpdate =
      | { kind: "remove"; agentId: string }
      | {
          kind: "upsert";
          agent: {
            id: string;
            workspaceId: string | null;
            archivedAt: string | null;
          };
        };

    const listeners = new Set<(update: AgentUpdate) => void>();
    let releasedListSub = false;

    const mockPaseo = {
      agents: {
        async list(options?: { page?: { cursor?: string } }) {
          if (options?.page?.cursor === "page-2") {
            return {
              entries: [
                {
                  agent: {
                    id: "agent-a",
                    workspaceId: "ws-1",
                    archivedAt: null,
                  },
                },
                {
                  agent: {
                    id: "agent-no-ws",
                    workspaceId: null,
                    archivedAt: null,
                  },
                },
              ],
              pageInfo: { nextCursor: null },
            };
          }
          return {
            entries: [
              {
                agent: {
                  id: "agent-b",
                  workspaceId: "ws-2",
                  archivedAt: null,
                },
              },
              {
                agent: {
                  id: "agent-empty",
                  workspaceId: "ws-1",
                  archivedAt: null,
                },
              },
              {
                agent: {
                  id: "agent-archived",
                  workspaceId: "ws-1",
                  archivedAt: "2026-01-01",
                },
              },
            ],
            pageInfo: { nextCursor: "page-2" },
            subscription: {
              async release() {
                releasedListSub = true;
              },
            },
          };
        },
        subscribe(fn: (update: AgentUpdate) => void) {
          listeners.add(fn);
          return () => {
            listeners.delete(fn);
          };
        },
      },
    } as any;

    const queue = createEventQueue<WorkflowSummariesEvent>();
    const controller = new AbortController();
    const handler = createWorkflowSummariesSubscriptionHandler(cache);

    const runningPromise = handler(
      {},
      {
        paseo: mockPaseo,
        signal: controller.signal,
        async push(event) {
          queue.push(event);
        },
      }
    );

    try {
      const initial = await queue.next("initial summaries");
      assert.deepEqual(initial, {
        agents: [
          {
            agentId: "agent-a",
            workspaceId: "ws-1",
            totalRuns: 1,
            runningRuns: 0,
            completedRuns: 1,
            failedRuns: 0,
            activeRunId: null,
            activeRunTitle: null,
            activePhase: null,
            latestRunStatus: "completed",
          },
          {
            agentId: "agent-b",
            workspaceId: "ws-2",
            totalRuns: 1,
            runningRuns: 0,
            completedRuns: 0,
            failedRuns: 1,
            activeRunId: null,
            activeRunTitle: null,
            activePhase: null,
            latestRunStatus: "failed",
          },
        ],
      });

      // Start a running workflow on agent-a.
      cache.saveRun(
        makeRun({
          runId: "dwf-live",
          title: "Live Refactor",
          workspaceId: "ws-1",
          parentAgentId: "agent-a",
          status: "running",
          currentPhase: "Fan-out",
          startedAt: 200,
        })
      );

      const afterLive = await queue.next("live run on agent-a");
      assert.deepEqual(afterLive.agents[0], {
        agentId: "agent-a",
        workspaceId: "ws-1",
        totalRuns: 2,
        runningRuns: 1,
        completedRuns: 1,
        failedRuns: 0,
        activeRunId: "dwf-live",
        activeRunTitle: "Live Refactor",
        activePhase: "Fan-out",
        latestRunStatus: "running",
      });
      assert.equal(afterLive.agents.length, 2);

      // Archive agent-a and remove agent-b -> summaries empty.
      for (const fn of listeners) {
        fn({
          kind: "upsert",
          agent: {
            id: "agent-a",
            workspaceId: "ws-1",
            archivedAt: "2026-12-03",
          },
        });
        fn({ kind: "remove", agentId: "agent-b" });
      }

      const afterRemoval = await queue.next("after archival and removal");
      assert.deepEqual(afterRemoval, { agents: [] });
      assert.equal(queue.pendingCount(), 0);
    } finally {
      controller.abort();
      await runningPromise;
    }

    assert.equal(releasedListSub, true);
    assert.equal(listeners.size, 0);
  });

  it("handles pre-aborted summary signal without pushing events or leaking subscriptions", async (t) => {
    const { cache } = createTempCache(t);
    let released = false;
    let subscribed = false;

    const mockPaseo = {
      agents: {
        async list() {
          return {
            entries: [],
            pageInfo: { nextCursor: null },
            subscription: {
              async release() {
                released = true;
                throw new Error("release failure is tolerated");
              },
            },
          };
        },
        subscribe() {
          subscribed = true;
          return () => {};
        },
      },
    } as any;

    const pushed: WorkflowSummariesEvent[] = [];
    const controller = new AbortController();
    controller.abort();

    const handler = createWorkflowSummariesSubscriptionHandler(cache);
    await handler(
      {},
      {
        paseo: mockPaseo,
        signal: controller.signal,
        async push(event) {
          pushed.push(event);
        },
      }
    );

    assert.equal(released, true);
    assert.equal(subscribed, false);
    assert.deepEqual(pushed, []);
  });

  it("ignores unrelated agents without querying SQLite and re-flushes dirty updates arriving during slow push", async (t) => {
    const { cache } = createTempCache(t);
    cache.saveRun(
      makeRun({
        runId: "dwf-old",
        parentAgentId: "agent-target",
        workspaceId: "ws-1",
        status: "completed",
        startedAt: 100,
      })
    );

    t.mock.timers.enable({ apis: ["setTimeout"] });
    const listSpy = t.mock.method(cache, "listRunsByParentAgent");

    const events: AgentWorkflowsEvent[] = [];
    const slowPush: { release: (() => void) | null } = { release: null };
    let blockNextPush = false;

    const controller = new AbortController();
    const handler = createAgentWorkflowsSubscriptionHandler(cache);

    const runningPromise = handler(
      { agentId: "agent-target" },
      {
        paseo: {} as any,
        signal: controller.signal,
        async push(event) {
          events.push(event);
          if (blockNextPush) {
            blockNextPush = false;
            await new Promise<void>((resolve) => {
              slowPush.release = resolve;
            });
          }
        },
      }
    );

    try {
      await flushMicrotasks();
      assert.equal(listSpy.mock.callCount(), 1);
      assert.equal(events.length, 1);
      assert.equal(events[0].agentId, "agent-target");
      assert.deepEqual(
        events[0].runs.map((r) => r.runId),
        ["dwf-old"]
      );

      // Unrelated agent write must neither query SQLite nor push after debounce window.
      cache.saveRun(
        makeRun({
          runId: "dwf-other",
          parentAgentId: "agent-other",
          workspaceId: "ws-1",
          status: "running",
          startedAt: 150,
        })
      );
      t.mock.timers.tick(100);
      await flushMicrotasks();
      assert.equal(listSpy.mock.callCount(), 1);
      assert.equal(events.length, 1);

      // Target agent starts a running run while push pauses in flight; a concurrent
      // status transition must trigger a dirty re-flush once the slow push resolves.
      blockNextPush = true;
      cache.saveRun(
        makeRun({
          runId: "dwf-running",
          parentAgentId: "agent-target",
          workspaceId: "ws-1",
          status: "running",
          startedAt: 50,
        })
      );
      t.mock.timers.tick(50);
      await flushMicrotasks();
      assert.equal(events.length, 2);
      assert.deepEqual(
        events[1].runs.map((r) => r.runId),
        ["dwf-running", "dwf-old"]
      );

      // Mutate target run while the second push is still awaiting completion.
      cache.saveRun(
        makeRun({
          runId: "dwf-running",
          parentAgentId: "agent-target",
          workspaceId: "ws-1",
          status: "completed",
          startedAt: 50,
        })
      );
      t.mock.timers.tick(50);
      await flushMicrotasks();
      assert.equal(events.length, 2);

      // Finish the in-flight push -> dirty flag should immediately trigger push #3.
      slowPush.release?.();
      await flushMicrotasks();
      assert.equal(events.length, 3);
      assert.equal(events[2].agentId, "agent-target");
      assert.deepEqual(
        events[2].runs.map((r) => `${r.runId}:${r.status}`),
        ["dwf-old:completed", "dwf-running:completed"]
      );

      // Delete both runs -> coalesces into a single empty push.
      cache.deleteRun("dwf-running");
      cache.deleteRun("dwf-old");
      t.mock.timers.tick(50);
      await flushMicrotasks();
      assert.equal(events.length, 4);
      assert.deepEqual(events[3], { agentId: "agent-target", runs: [] });
    } finally {
      slowPush.release?.();
      controller.abort();
      await runningPromise;
    }
  });
});
