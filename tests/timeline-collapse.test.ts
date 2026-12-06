import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { WorkflowCache } from "../server/engine/cache.ts";
import { createWorkflowCardSubscriptionHandler } from "../server/watchers.ts";
import { WorkflowRunner } from "../server/engine/runner.ts";
import { withDefaultSubagentModel } from "./helpers/default-model.ts";
import {
  WORKFLOW_TIMELINE_KIND,
  WorkflowTimelineSync,
  defaultTimelineCardId,
  findFoldedWorkflowCards,
  nextPromotedTimelineCardId,
  toSupersededTimelineData,
  type ProjectedTimelineEntryLike,
} from "../server/engine/timeline-sync.ts";
import {
  WorkflowTimelineDataSchema,
  shouldRenderWorkflowTimelineCard,
  type WorkflowTimelineData,
} from "../shared/timeline.ts";

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface SimulatedTimelineRow {
  seqStart: number;
  seqEnd: number;
  turnId?: string;
  item: Record<string, unknown>;
}

/**
 * Simulates Paseo's projected timeline store (identity merge preserves seqStart)
 * plus an independent oracle of Paseo's client-side `collapseTurns()` visibility
 * rules (never calling the SUT's `findFoldedWorkflowCards`).
 */
class SimulatedPaseoTimeline {
  public readonly rows: SimulatedTimelineRow[] = [];
  public refetchCalls = 0;
  public refetchOptions: Array<Record<string, unknown> | undefined> = [];
  public appendCalls: Array<Record<string, unknown>> = [];
  public failNextAppendForId: string | null = null;
  private nextSeq = 1;

  public pushItem(item: Record<string, unknown>, turnId?: string): number {
    const seq = this.nextSeq++;
    if (item.type === "plugin" && typeof item.id === "string") {
      const existing = this.rows.find(
        (r) => r.item.type === "plugin" && r.item.id === item.id
      );
      if (existing) {
        // Paseo's mergeIdentityEntries preserves seqStart and updates payload in place.
        existing.item = structuredClone(item);
        existing.seqEnd = seq;
        return seq;
      }
    }
    this.rows.push({
      seqStart: seq,
      seqEnd: seq,
      ...(turnId ? { turnId } : {}),
      item: structuredClone(item),
    });
    return seq;
  }

  public appendPluginItem(item: Record<string, unknown>): { seq: number; epoch: string } {
    this.appendCalls.push(structuredClone(item));
    if (this.failNextAppendForId && item.id === this.failNextAppendForId) {
      this.failNextAppendForId = null;
      throw new Error(`Simulated append failure for ${item.id}`);
    }
    const seq = this.pushItem({ ...item, pluginId: "paseo-dynamic-workflows" });
    return { seq, epoch: "e1" };
  }

  public refetch(options?: Record<string, unknown>) {
    this.refetchCalls += 1;
    this.refetchOptions.push(options ? structuredClone(options) : undefined);
    return {
      entries: this.rows.map((row) => ({
        item: structuredClone(row.item),
        ...(row.turnId ? { turnId: row.turnId } : {}),
        seqStart: row.seqStart,
        seqEnd: row.seqEnd,
      })),
      error: null,
    };
  }

  /**
   * Independent model of Paseo's client-side `collapseTurns()` + client renderer
   * guard (`shouldRenderWorkflowTimelineCard`).
   */
  public visibleRowsWhenTurnsCollapsed(): SimulatedTimelineRow[] {
    const triggers = new Set([
      "heartbeat",
      "agent_message",
      "agent_finished",
      "agent_errored",
      "agent_needs_permission",
      "agent_closed",
    ]);
    const isTrigger = (item: Record<string, unknown>) =>
      item.type === "user_message" ||
      item.type === "provider_switch" ||
      (item.type === "tool_call" &&
        typeof item.name === "string" &&
        triggers.has(item.name));

    const boundaryIndices: number[] = [];
    for (let i = 0; i < this.rows.length; i++) {
      const prev = this.rows[i - 1];
      const curr = this.rows[i];
      const starts =
        (i === 0 && isTrigger(curr.item)) ||
        (prev !== undefined &&
          (prev.turnId !== undefined && curr.turnId !== undefined
            ? prev.turnId !== curr.turnId
            : isTrigger(curr.item)));
      if (starts) boundaryIndices.push(i);
    }

    const hiddenIndices = new Set<number>();
    for (let s = 0; s < boundaryIndices.length; s++) {
      const hostIdx = boundaryIndices[s];
      const host = this.rows[hostIdx].item;
      if (host.type !== "user_message" && host.type !== "tool_call") continue;
      const end =
        s + 1 < boundaryIndices.length ? boundaryIndices[s + 1] : this.rows.length;
      let lastReply = -1;
      for (let i = end - 1; i > hostIdx; i--) {
        if (this.rows[i].item.type === "assistant_message") {
          lastReply = i;
          break;
        }
      }
      if (lastReply <= hostIdx + 1) continue;
      const hasWork = this.rows
        .slice(hostIdx + 1, lastReply)
        .some(
          (r) =>
            r.item.type === "assistant_message" ||
            (r.item.type === "tool_call" && !isTrigger(r.item))
        );
      if (!hasWork) continue;
      for (let i = hostIdx + 1; i < lastReply; i++) {
        if (!isTrigger(this.rows[i].item) && this.rows[i].item.type !== "compaction") {
          hiddenIndices.add(i);
        }
      }
    }

    return this.rows.filter((row, idx) => {
      if (hiddenIndices.has(idx)) return false;
      if (row.item.type === "plugin" && row.item.kind === WORKFLOW_TIMELINE_KIND) {
        return shouldRenderWorkflowTimelineCard(
          row.item.data as Pick<WorkflowTimelineData, "superseded">
        );
      }
      return true;
    });
  }
}

function makeWorkflowPluginEntry(
  runId: string,
  cardId = defaultTimelineCardId(runId),
  superseded?: boolean
): ProjectedTimelineEntryLike {
  return {
    item: {
      type: "plugin",
      id: cardId,
      pluginId: "paseo-dynamic-workflows",
      kind: WORKFLOW_TIMELINE_KIND,
      version: 1,
      data: {
        runId,
        status: "running",
        phases: [],
        reports: [],
        cachedStepsCount: 0,
        liveStepsCount: 0,
        ...(superseded ? { superseded: true } : {}),
      },
    },
  };
}

function makeMockPaseo(
  timeline: SimulatedPaseoTimeline,
  options?: {
    expectedAgentId?: string;
    onRefetch?: (opts?: Record<string, unknown>) => Promise<unknown> | unknown;
    onAppend?: (item: Record<string, unknown>) => Promise<{ seq: number; epoch: string }> | { seq: number; epoch: string };
    createSubagent?: () => Record<string, unknown>;
  }
) {
  return {
    agents: {
      ref(agentId: string) {
        if (options?.expectedAgentId) {
          assert.equal(agentId, options.expectedAgentId);
        }
        return {
          timeline: {
            async append(item: Record<string, unknown>) {
              if (options?.onAppend) return await options.onAppend(item);
              return timeline.appendPluginItem(item);
            },
            async refetch(opts?: Record<string, unknown>) {
              if (options?.onRefetch) return await options.onRefetch(opts);
              return timeline.refetch(opts);
            },
          },
        };
      },
      async create() {
        if (options?.createSubagent) return options.createSubagent();
        return {
          async send() {},
          async waitForFinish() {
            return { status: "idle", lastMessage: "ok" };
          },
          async archive() {},
        };
      },
    },
  } as any;
}

describe("turn-collapse fold detection, card ID progression, and render guard", () => {
  it("increments promoted card IDs, normalizes malformed IDs, and caps at max generations", () => {
    assert.equal(defaultTimelineCardId("dwf-1"), "wf-card-dwf-1");
    assert.equal(
      nextPromotedTimelineCardId("dwf-1", "wf-card-dwf-1"),
      "wf-card-dwf-1-p1"
    );
    assert.equal(
      nextPromotedTimelineCardId("dwf-1", "wf-card-dwf-1-p1"),
      "wf-card-dwf-1-p2"
    );
    assert.equal(
      nextPromotedTimelineCardId("dwf-1", "wf-card-dwf-1-p4"),
      "wf-card-dwf-1-p5"
    );
    assert.equal(
      nextPromotedTimelineCardId("dwf-1", "wf-card-dwf-1-p5"),
      null
    );
    assert.equal(
      nextPromotedTimelineCardId("dwf-1", "foreign-card-id"),
      "wf-card-dwf-1-p1"
    );
    assert.equal(
      nextPromotedTimelineCardId("dwf-1", "wf-card-dwf-1-p0"),
      "wf-card-dwf-1-p1"
    );
    assert.equal(
      nextPromotedTimelineCardId("dwf-1", "wf-card-dwf-1-pNaN"),
      "wf-card-dwf-1-p1"
    );
    assert.equal(
      nextPromotedTimelineCardId("dwf-1", "wf-card-dwf-1-p2abc"),
      "wf-card-dwf-1-p1"
    );
  });

  it("controls client card visibility via shouldRenderWorkflowTimelineCard", () => {
    assert.equal(shouldRenderWorkflowTimelineCard({}), true);
    assert.equal(shouldRenderWorkflowTimelineCard({ superseded: false }), true);
    assert.equal(shouldRenderWorkflowTimelineCard({ superseded: true }), false);
  });

  it("identifies workflow cards sitting before the final assistant reply and ignores post-reply, superseded, or non-workflow cards", () => {
    const entries: ProjectedTimelineEntryLike[] = [
      { item: { type: "user_message", text: "Audit repo" }, turnId: "t1" },
      { item: { type: "reasoning", text: "Planning" }, turnId: "t1" },
      { item: { type: "tool_call", name: "run_dynamic_workflow" }, turnId: "t1" },
      makeWorkflowPluginEntry("dwf-folded"),
      makeWorkflowPluginEntry("dwf-superseded", "wf-card-dwf-superseded", true),
      {
        item: {
          type: "plugin",
          id: "other-card",
          kind: "other-plugin-kind",
          version: 1,
          data: { runId: "dwf-other" },
        },
      },
      { item: { type: "assistant_message", text: "Intermediate note" }, turnId: "t1" },
      { item: { type: "tool_call", name: "get_dynamic_workflow_status" }, turnId: "t1" },
      makeWorkflowPluginEntry("dwf-second"),
      { item: { type: "assistant_message", text: "All done!" }, turnId: "t1" },
      makeWorkflowPluginEntry("dwf-already-after", "wf-card-dwf-already-after-p1"),
    ];

    const found = findFoldedWorkflowCards(entries, { turnId: "t1" });
    assert.deepEqual(found, [
      { runId: "dwf-folded", cardId: "wf-card-dwf-folded" },
      { runId: "dwf-second", cardId: "wf-card-dwf-second" },
    ]);
  });

  it("handles empty entries, turns without replies or work, provider_switch boundaries, and intermediate-reply turns", () => {
    assert.deepEqual(findFoldedWorkflowCards([], { turnId: "t1" }), []);

    const noReply: ProjectedTimelineEntryLike[] = [
      { item: { type: "user_message", text: "Start" }, turnId: "t1" },
      { item: { type: "tool_call", name: "run_dynamic_workflow" }, turnId: "t1" },
      makeWorkflowPluginEntry("dwf-1"),
    ];
    assert.deepEqual(findFoldedWorkflowCards(noReply, { turnId: "t1" }), []);

    const noWork: ProjectedTimelineEntryLike[] = [
      { item: { type: "user_message", text: "Hello" }, turnId: "t1" },
      { item: { type: "reasoning", text: "Thinking" }, turnId: "t1" },
      makeWorkflowPluginEntry("dwf-2"),
      { item: { type: "assistant_message", text: "Hi!" }, turnId: "t1" },
    ];
    assert.deepEqual(findFoldedWorkflowCards(noWork, { turnId: "t1" }), []);

    // provider_switch is a turn trigger (starts a segment) but NOT a collapsible host.
    const afterProviderSwitch: ProjectedTimelineEntryLike[] = [
      { item: { type: "provider_switch", fromProvider: "claude", toProvider: "codex" } },
      { item: { type: "tool_call", name: "run_dynamic_workflow" } },
      makeWorkflowPluginEntry("dwf-switch"),
      { item: { type: "assistant_message", text: "Switched" } },
    ];
    assert.deepEqual(findFoldedWorkflowCards(afterProviderSwitch, { turnId: null }), []);

    // Intermediate assistant reply makes a turn collapsible even without tool calls.
    const intermediateReplyOnly: ProjectedTimelineEntryLike[] = [
      { item: { type: "user_message", text: "Go" }, turnId: "t1" },
      { item: { type: "assistant_message", text: "Starting..." }, turnId: "t1" },
      makeWorkflowPluginEntry("dwf-mid-reply"),
      { item: { type: "assistant_message", text: "Finished!" }, turnId: "t1" },
    ];
    assert.deepEqual(findFoldedWorkflowCards(intermediateReplyOnly, { turnId: "t1" }), [
      { runId: "dwf-mid-reply", cardId: "wf-card-dwf-mid-reply" },
    ]);
  });

  it("detects folded cards in heartbeat and mid-timeline agent_message turns without turnIds", () => {
    const timelineWithoutTurnIds: ProjectedTimelineEntryLike[] = [
      { item: { type: "tool_call", name: "heartbeat" } },
      { item: { type: "assistant_message", text: "Quiet" } },
      { item: { type: "tool_call", name: "agent_message" } },
      { item: { type: "tool_call", name: "run_dynamic_workflow" } },
      makeWorkflowPluginEntry("dwf-agent-msg"),
      { item: { type: "assistant_message", text: "Handled delegated request." } },
    ];
    assert.deepEqual(
      findFoldedWorkflowCards(timelineWithoutTurnIds, { turnId: null }),
      [{ runId: "dwf-agent-msg", cardId: "wf-card-dwf-agent-msg" }]
    );
  });

  it("does not touch ancient folded turns or fall back when requested turnId is absent from turnId-tagged history", () => {
    const multiTurn: ProjectedTimelineEntryLike[] = [
      { item: { type: "user_message", text: "Old turn" }, turnId: "t1" },
      { item: { type: "tool_call", name: "run_dynamic_workflow" }, turnId: "t1" },
      makeWorkflowPluginEntry("dwf-old"),
      { item: { type: "assistant_message", text: "Old reply" }, turnId: "t1" },
      { item: { type: "user_message", text: "New chat" }, turnId: "t2" },
      { item: { type: "assistant_message", text: "New reply" }, turnId: "t2" },
    ];

    assert.deepEqual(findFoldedWorkflowCards(multiTurn, { turnId: "t2" }), []);
    assert.deepEqual(findFoldedWorkflowCards(multiTurn, { turnId: "t-stale" }), []);
    assert.deepEqual(
      findFoldedWorkflowCards(multiTurn, {
        turnId: "t2",
        trackedRunIds: new Set(["dwf-old"]),
      }),
      [{ runId: "dwf-old", cardId: "wf-card-dwf-old" }]
    );
  });
});

describe("WorkflowRunner & WorkflowTimelineSync post-turn promotion", () => {
  it("shows a persisted failure after the promoted card's timeline connection closes", { timeout: 5_000 }, async (t) => {
    const workDir = mkdtempSync(join(tmpdir(), "dwf-timeline-closed-"));
    const dbPath = join(workDir, "cache.sqlite");
    const cache = new WorkflowCache(dbPath);
    const runner = withDefaultSubagentModel(new WorkflowRunner(cache));
    const timeline = new SimulatedPaseoTimeline();
    const workerStarted = createDeferred<void>();
    const workerFinished = createDeferred<void>();
    let clientClosed = false;
    const rejectedAppends: Record<string, unknown>[] = [];

    const paseo = makeMockPaseo(timeline, {
      onAppend(item) {
        if (clientClosed) {
          rejectedAppends.push(item);
          throw new Error("Daemon client closed");
        }
        return timeline.appendPluginItem(item);
      },
      createSubagent: () => ({
        async send() {},
        async waitForFinish() {
          workerStarted.resolve();
          await workerFinished.promise;
          if (clientClosed) throw new Error("Daemon client closed");
          return { status: "idle", lastMessage: "ok" };
        },
        async archive() {},
      }),
    });

    timeline.pushItem({ type: "user_message", text: "Go" }, "t1");
    timeline.pushItem({ type: "tool_call", name: "run_dynamic_workflow" }, "t1");
    const started = runner.start({
      script: 'phase("Build"); return await agent("worker").ask("Work");',
      cwd: workDir,
      parentAgentId: "parent-closed",
      subagentModel: "claude/sonnet",
    }, paseo);
    const settled = started.promise;
    t.after(async () => {
      workerFinished.resolve();
      await settled.catch(() => {});
      cache.close();
      rmSync(workDir, { recursive: true, force: true });
    });

    await workerStarted.promise;
    timeline.pushItem({ type: "assistant_message", text: "Started" }, "t1");
    assert.equal(await runner.promoteFoldedTimelineCards("parent-closed", paseo, {
      turnId: "t1",
    }), 1);

    clientClosed = true;
    workerFinished.resolve();
    assert.equal((await settled).status, "failed");

    const cardId = `wf-card-${started.runId}-p1`;
    assert.ok(rejectedAppends.some((item) => {
      const data = WorkflowTimelineDataSchema.parse(item.data);
      return item.id === cardId && data.runId === started.runId && data.status === "failed";
    }));
    assert.equal(cache.getTimelineCardId(started.runId), cardId);
    const row = timeline.rows.find((row) => row.item.id === cardId);
    const snapshot = WorkflowTimelineDataSchema.parse(row?.item.data);
    assert.equal(snapshot.status, "running");
    const baseRow = timeline.rows.find((row) => row.item.id === `wf-card-${started.runId}`);
    assert.equal(WorkflowTimelineDataSchema.parse(baseRow?.item.data).superseded, true);

    const reopened = new WorkflowCache(dbPath);
    t.after(() => reopened.close());
    const controller = new AbortController();
    const first = createDeferred<WorkflowTimelineData | null>();
    const retry = createDeferred<WorkflowTimelineData | null>();
    const deleted = createDeferred<null>();
    let initial = true;
    const subscription = createWorkflowCardSubscriptionHandler(reopened)(
      { runId: started.runId, agentId: "parent-closed" },
      {
        paseo,
        signal: AbortSignal.any([controller.signal, t.signal]),
        async push(event) {
          if (initial) first.resolve(event);
          else if (event === null) deleted.resolve(event);
          else retry.resolve(event);
          initial = false;
        },
      }
    );
    try {
      const persisted = await Promise.race([first.promise, subscription]);
      assert.ok(persisted);
      assert.equal(persisted.status, "failed");
      assert.equal(persisted.error, "Daemon client closed");
      assert.equal(persisted.runId, snapshot.runId);
      assert.equal(typeof persisted.completedAt, "number");

      const retryWorkerStarted = createDeferred<void>();
      const retryWorkerFinished = createDeferred<void>();
      const retryPaseo = makeMockPaseo(timeline, {
        onAppend() { throw new Error("Daemon client closed"); },
        createSubagent: () => ({
          async send() {},
          async waitForFinish() {
            retryWorkerStarted.resolve();
            await retryWorkerFinished.promise;
            return { status: "idle", lastMessage: "retry succeeded" };
          },
          async archive() {},
        }),
      });
      const restarted = new WorkflowRunner(reopened).startRetryAgent(
        started.runId, "worker", retryPaseo
      );
      try {
        const waiting = await Promise.race([
          retryWorkerStarted.promise.then(() => true),
          restarted.promise,
          subscription,
        ]);
        assert.equal(waiting, true, "retried worker should reach waitForFinish");
        const retried = await Promise.race([retry.promise, subscription]);
        assert.ok(retried);
        assert.equal(retried.status, "running");
        assert.equal(retried.error, undefined);
        assert.equal(retried.runId, started.runId);
        assert.equal(reopened.getTimelineCardId(started.runId), cardId);
      } finally {
        retryWorkerFinished.resolve();
        await restarted.promise;
      }

      reopened.deleteRun(started.runId);
      assert.equal(await Promise.race([deleted.promise, subscription]), null);
    } finally {
      controller.abort();
      await subscription;
    }
  });

  it("promotes a synchronously completed workflow card past the assistant reply and keeps subsequent turns idempotent", async (t) => {
    const workDir = mkdtempSync(join(tmpdir(), "dwf-collapse-sync-"));
    const cache = new WorkflowCache(join(workDir, "cache.sqlite"));
    const runner = withDefaultSubagentModel(new WorkflowRunner(cache));
    const timeline = new SimulatedPaseoTimeline();
    t.after(() => {
      cache.close();
      rmSync(workDir, { recursive: true, force: true });
    });

    const paseo = makeMockPaseo(timeline, { expectedAgentId: "parent-1" });

    timeline.pushItem({ type: "user_message", text: "Run audit" }, "turn-1");
    timeline.pushItem({ type: "tool_call", name: "run_dynamic_workflow" }, "turn-1");

    const run = await runner.run(
      {
        title: "Sync Audit",
        script: `
          phase("Audit");
          return await agent("auditor").ask("Check repo");
        `,
        cwd: workDir,
        parentAgentId: "parent-1",
        subagentModel: "claude/sonnet",
      },
      paseo
    );
    assert.equal(run.status, "completed");

    timeline.pushItem({ type: "assistant_message", text: "Audit complete!" }, "turn-1");

    // Independent Paseo collapseTurns oracle confirms the card is hidden before promotion.
    assert.equal(
      timeline.visibleRowsWhenTurnsCollapsed().filter((r) => r.item.type === "plugin").length,
      0
    );

    const promoted = await runner.promoteFoldedTimelineCards("parent-1", paseo, {
      turnId: "turn-1",
    });
    assert.equal(promoted, 1);
    assert.deepEqual(timeline.refetchOptions.at(-1), {
      direction: "tail",
      limit: 20,
      wholeTurns: true,
    });

    const pluginRows = timeline.rows.filter((r) => r.item.type === "plugin");
    assert.equal(pluginRows.length, 2);

    const oldRow = pluginRows[0];
    const newRow = pluginRows[1];
    const replyRow = timeline.rows.find((r) => r.item.type === "assistant_message")!;

    assert.equal(oldRow.item.id, `wf-card-${run.runId}`);
    assert.equal((oldRow.item.data as any).superseded, true);
    WorkflowTimelineDataSchema.parse(oldRow.item.data);

    assert.equal(newRow.item.id, `wf-card-${run.runId}-p1`);
    assert.equal((newRow.item.data as any).superseded, undefined);
    assert.equal((newRow.item.data as any).status, "completed");
    assert.equal((newRow.item.data as any).title, "Sync Audit");
    WorkflowTimelineDataSchema.parse(newRow.item.data);

    assert.ok(oldRow.seqStart < replyRow.seqStart);
    assert.ok(newRow.seqStart > replyRow.seqStart);

    // Independent collapseTurns oracle confirms only the promoted card remains visible.
    const visiblePluginRows = timeline
      .visibleRowsWhenTurnsCollapsed()
      .filter((r) => r.item.type === "plugin");
    assert.equal(visiblePluginRows.length, 1);
    assert.equal(visiblePluginRows[0].item.id, `wf-card-${run.runId}-p1`);

    // A follow-up turn must NOT re-promote the already-visible card.
    timeline.pushItem({ type: "user_message", text: "Thanks!" }, "turn-2");
    timeline.pushItem({ type: "assistant_message", text: "You're welcome." }, "turn-2");
    const promotedAgain = await runner.promoteFoldedTimelineCards("parent-1", paseo, {
      turnId: "turn-2",
    });
    assert.equal(promotedAgain, 0);
    assert.equal(timeline.rows.filter((r) => r.item.type === "plugin").length, 2);
  });

  it("routes live updates of a detached background workflow and post-restart retries to the promoted card", async (t) => {
    const workDir = mkdtempSync(join(tmpdir(), "dwf-collapse-detached-"));
    const cache = new WorkflowCache(join(workDir, "cache.sqlite"));
    const runner = withDefaultSubagentModel(new WorkflowRunner(cache));
    const timeline = new SimulatedPaseoTimeline();
    const workerGate = createDeferred<string>();
    const workerStarted = createDeferred<void>();
    let started: ReturnType<WorkflowRunner["start"]> | undefined;

    t.after(async () => {
      workerGate.resolve("cleanup");
      if (started) {
        await runner.cancel(started.runId).catch(() => {});
        await started.promise.catch(() => {});
      }
      cache.close();
      rmSync(workDir, { recursive: true, force: true });
    });

    const paseo = makeMockPaseo(timeline, {
      createSubagent: () => ({
        async send() {},
        async waitForFinish() {
          workerStarted.resolve();
          const reply = await workerGate.promise;
          return { status: "idle", lastMessage: reply };
        },
        async archive() {},
      }),
    });

    timeline.pushItem({ type: "user_message", text: "Run long job" }, "turn-1");
    timeline.pushItem({ type: "tool_call", name: "run_dynamic_workflow" }, "turn-1");

    started = runner.start(
      {
        title: "Long Background Job",
        script: `
          phase("Build");
          const out = await agent("builder").ask("Build project");
          phase("Done");
          return out;
        `,
        cwd: workDir,
        parentAgentId: "parent-bg",
        subagentModel: "claude/sonnet",
      },
      paseo
    );

    await workerStarted.promise;
    assert.ok(
      timeline.rows.some((r) => r.item.id === `wf-card-${started.runId}`),
      "initial workflow card must exist before assistant reply"
    );

    timeline.pushItem(
      { type: "assistant_message", text: "Running in background..." },
      "turn-1"
    );

    const promoted = await runner.promoteFoldedTimelineCards("parent-bg", paseo, {
      turnId: "turn-1",
    });
    assert.equal(promoted, 1);

    let promotedRow = timeline.rows.find(
      (r) => r.item.id === `wf-card-${started.runId}-p1`
    )!;
    assert.equal((promotedRow.item.data as any).status, "running");

    const liveCountBefore = timeline.appendCalls.length;
    workerGate.resolve("build-succeeded");
    const finalStatus = await started.promise;
    assert.equal(finalStatus.status, "completed");

    // Every live update after promotion must target -p1 only, never the superseded base card.
    const liveAppends = timeline.appendCalls.slice(liveCountBefore);
    assert.ok(liveAppends.length > 0);
    for (const call of liveAppends) {
      assert.equal(call.id, `wf-card-${started.runId}-p1`);
    }

    const oldRow = timeline.rows.find((r) => r.item.id === `wf-card-${started.runId}`)!;
    promotedRow = timeline.rows.find(
      (r) => r.item.id === `wf-card-${started.runId}-p1`
    )!;
    assert.equal((oldRow.item.data as any).superseded, true);
    assert.equal((promotedRow.item.data as any).superseded, undefined);
    assert.equal((promotedRow.item.data as any).status, "completed");
    assert.equal((promotedRow.item.data as any).result, "build-succeeded");
    assert.deepEqual(
      ((promotedRow.item.data as any).phases ?? []).map((p: any) => p.title),
      ["Build", "Done"]
    );

    // Simulate a fresh WorkflowRunner after plugin reload / daemon restart and retry in place.
    const reloadedRunner = withDefaultSubagentModel(new WorkflowRunner(cache));
    const retryCountBefore = timeline.appendCalls.length;
    const retried = await reloadedRunner.retryAgent(started.runId, "", paseo);
    assert.equal(retried.status, "completed");
    assert.equal(retried.cachedStepsCount, 1);

    const retryAppends = timeline.appendCalls.slice(retryCountBefore);
    assert.ok(retryAppends.length > 0);
    for (const call of retryAppends) {
      assert.equal(call.id, `wf-card-${started.runId}-p1`);
    }
    assert.equal((oldRow.item.data as any).superseded, true);
    assert.equal(timeline.rows.filter((r) => r.item.type === "plugin").length, 2);
  });

  it("preserves original card on -p1 append failure, recovers on a later turn, strips tombstone bloat, and skips unrelated agents", async (t) => {
    const workDir = mkdtempSync(join(tmpdir(), "dwf-collapse-safe-"));
    const cache = new WorkflowCache(join(workDir, "cache.sqlite"));
    const runner = withDefaultSubagentModel(new WorkflowRunner(cache));
    const timeline = new SimulatedPaseoTimeline();
    t.after(() => {
      cache.close();
      rmSync(workDir, { recursive: true, force: true });
    });

    const paseo = makeMockPaseo(timeline);

    // Fast path: unrelated agent or empty agentId triggers zero refetch calls.
    assert.equal(
      await runner.promoteFoldedTimelineCards("no-workflows-agent", paseo, { turnId: "t0" }),
      0
    );
    assert.equal(
      await runner.promoteFoldedTimelineCards("   ", paseo, { turnId: "t0" }),
      0
    );
    assert.equal(timeline.refetchCalls, 0);

    timeline.pushItem({ type: "user_message", text: "Run" }, "t1");
    timeline.pushItem({ type: "tool_call", name: "run_dynamic_workflow" }, "t1");
    const run = await runner.run(
      {
        title: "Failure Safety",
        script: `return "done";`,
        cwd: workDir,
        parentAgentId: "parent-safe",
      },
      paseo
    );
    timeline.pushItem({ type: "assistant_message", text: "Done" }, "t1");

    const appendsBefore = timeline.appendCalls.length;
    timeline.failNextAppendForId = `wf-card-${run.runId}-p1`;
    const failedPromote = await runner.promoteFoldedTimelineCards("parent-safe", paseo, {
      turnId: "t1",
    });
    assert.equal(failedPromote, 0);
    assert.equal(
      timeline.failNextAppendForId,
      null,
      "expected simulated -p1 append failure to fire"
    );

    // Must NOT attempt tombstone write after -p1 append throws.
    const attempted = timeline.appendCalls.slice(appendsBefore);
    assert.deepEqual(
      attempted.map((c) => c.id),
      [`wf-card-${run.runId}-p1`]
    );
    assert.equal(timeline.rows.filter((r) => r.item.type === "plugin").length, 1);

    const originalRow = timeline.rows.find((r) => r.item.id === `wf-card-${run.runId}`)!;
    assert.equal((originalRow.item.data as any).superseded, undefined);
    assert.equal(cache.getTimelineCardId(run.runId), undefined);

    // Failed run remains tracked, so even a subsequent turn recovers and promotes it.
    timeline.pushItem({ type: "user_message", text: "Follow up" }, "t2");
    timeline.pushItem({ type: "assistant_message", text: "Noted" }, "t2");
    const recovered = await runner.promoteFoldedTimelineCards("parent-safe", paseo, {
      turnId: "t2",
    });
    assert.equal(recovered, 1);
    assert.equal(cache.getTimelineCardId(run.runId), `wf-card-${run.runId}-p1`);

    // Tombstone must strip heavy payload fields while remaining schema-valid.
    const tombstone = toSupersededTimelineData({
      ...run,
      currentPhase: "Audit",
      scriptPath: "audit.ts",
      phases: [{ title: "Audit", timestamp: 1, status: "failed", workers: [] }],
      reports: [{ timestamp: 1, payload: { findings: 3 } }],
      artifacts: [{ id: "a1", title: "out.md", kind: "markdown" }],
      result: { big: "payload" },
      error: "boom",
    });
    assert.deepEqual(tombstone, {
      runId: run.runId,
      title: run.title,
      status: run.status,
      phases: [],
      reports: [],
      cachedStepsCount: run.cachedStepsCount,
      liveStepsCount: run.liveStepsCount,
      startedAt: run.startedAt,
      completedAt: run.completedAt,
      superseded: true,
    });
    WorkflowTimelineDataSchema.parse(tombstone);
  });

  it("serializes concurrent turn.after hooks via per-agent queue and routes overlapping syncRun updates to -p1", async (t) => {
    const workDir = mkdtempSync(join(tmpdir(), "dwf-collapse-race-"));
    const cache = new WorkflowCache(join(workDir, "cache.sqlite"));
    const timeline = new SimulatedPaseoTimeline();
    let liveStatus = {
      runId: "dwf-race-1",
      title: "Race Test",
      parentAgentId: "agent-race",
      status: "running" as "running" | "completed",
      phases: [],
      reports: [],
      cachedStepsCount: 0,
      liveStepsCount: 1,
      startedAt: Date.now(),
    };
    const sync = new WorkflowTimelineSync(cache, (id) =>
      id === liveStatus.runId ? liveStatus : undefined
    );
    t.after(() => {
      cache.close();
      rmSync(workDir, { recursive: true, force: true });
    });

    cache.saveRun(liveStatus);

    const firstRefetchEntered = createDeferred<void>();
    const releaseFirstRefetch = createDeferred<void>();
    const p1AppendEntered = createDeferred<void>();
    const releaseP1Append = createDeferred<void>();
    let refetchCount = 0;

    const paseo = makeMockPaseo(timeline, {
      async onRefetch(opts) {
        refetchCount += 1;
        if (refetchCount === 1) {
          firstRefetchEntered.resolve();
          await releaseFirstRefetch.promise;
        }
        return timeline.refetch(opts);
      },
      async onAppend(item) {
        if (item.id === "wf-card-dwf-race-1-p1") {
          p1AppendEntered.resolve();
          await releaseP1Append.promise;
        }
        return timeline.appendPluginItem(item);
      },
    });

    timeline.pushItem({ type: "user_message", text: "Go" }, "t1");
    timeline.pushItem({ type: "tool_call", name: "run_dynamic_workflow" }, "t1");
    await sync.syncRun(liveStatus.runId, liveStatus.parentAgentId, liveStatus, paseo);
    timeline.pushItem({ type: "assistant_message", text: "Running..." }, "t1");

    // Start first hook and pause inside its refetch.
    const p1 = sync.promoteFoldedCardsAfterTurn("agent-race", paseo, { turnId: "t1" });
    await firstRefetchEntered.promise;

    // Second hook must wait behind the per-agent queue instead of calling refetch concurrently.
    const p2 = sync.promoteFoldedCardsAfterTurn("agent-race", paseo, { turnId: "t1" });
    await Promise.resolve();
    assert.equal(refetchCount, 1, "second hook must queue behind first promotion");

    // Release refetch so promotion enters -p1 append, then queue an overlapping syncRun update.
    releaseFirstRefetch.resolve();
    await p1AppendEntered.promise;

    liveStatus = { ...liveStatus, status: "completed", liveStepsCount: 2 };
    const overlappingSync = sync.syncRun(
      liveStatus.runId,
      liveStatus.parentAgentId,
      liveStatus,
      paseo
    );

    releaseP1Append.resolve();
    const [a, b] = await Promise.all([p1, p2]);
    await overlappingSync;

    assert.deepEqual([a, b], [1, 0]);
    assert.equal(cache.getTimelineCardId(liveStatus.runId), "wf-card-dwf-race-1-p1");
    assert.equal(timeline.rows.filter((r) => r.item.type === "plugin").length, 2);

    const oldRow = timeline.rows.find((r) => r.item.id === "wf-card-dwf-race-1")!;
    const newRow = timeline.rows.find((r) => r.item.id === "wf-card-dwf-race-1-p1")!;
    assert.equal((oldRow.item.data as any).superseded, true);
    assert.equal((newRow.item.data as any).status, "completed");
    assert.equal((newRow.item.data as any).liveStepsCount, 2);
  });

  it("keeps -p1 active without double-promoting when tombstone append fails, and enforces ownership, restart, refetch error, and forgetRun", async (t) => {
    const workDir = mkdtempSync(join(tmpdir(), "dwf-collapse-edge-"));
    const cache = new WorkflowCache(join(workDir, "cache.sqlite"));
    const timeline = new SimulatedPaseoTimeline();
    t.after(() => {
      cache.close();
      rmSync(workDir, { recursive: true, force: true });
    });

    const ownRun = {
      runId: "dwf-own-1",
      parentAgentId: "agent-a",
      status: "completed" as const,
      phases: [],
      reports: [],
      cachedStepsCount: 0,
      liveStepsCount: 1,
      startedAt: 1_700_000_000_000,
    };
    const foreignRun = {
      runId: "dwf-foreign-1",
      parentAgentId: "agent-b",
      status: "completed" as const,
      phases: [],
      reports: [],
      cachedStepsCount: 0,
      liveStepsCount: 1,
      startedAt: 1_700_000_000_000,
    };
    cache.saveRun(ownRun);
    cache.saveRun(foreignRun);

    // Fresh instance simulates post-restart recovery with empty in-memory maps.
    const syncAfterRestart = new WorkflowTimelineSync(cache, () => undefined);
    const paseo = makeMockPaseo(timeline);

    timeline.pushItem({ type: "user_message", text: "Go" }, "t1");
    timeline.pushItem({ type: "tool_call", name: "run_dynamic_workflow" }, "t1");
    timeline.appendPluginItem({
      type: "plugin",
      id: "wf-card-dwf-own-1",
      kind: WORKFLOW_TIMELINE_KIND,
      version: 1,
      data: {
        runId: "dwf-own-1",
        status: "completed",
        phases: [],
        reports: [],
        cachedStepsCount: 0,
        liveStepsCount: 1,
      },
    });
    timeline.appendPluginItem({
      type: "plugin",
      id: "wf-card-dwf-foreign-1",
      kind: WORKFLOW_TIMELINE_KIND,
      version: 1,
      data: {
        runId: "dwf-foreign-1",
        status: "completed",
        phases: [],
        reports: [],
        cachedStepsCount: 0,
        liveStepsCount: 1,
      },
    });
    timeline.pushItem({ type: "assistant_message", text: "Done" }, "t1");

    // Partial failure: -p1 succeeds, tombstone write on base card fails.
    timeline.failNextAppendForId = "wf-card-dwf-own-1";
    const promoted = await syncAfterRestart.promoteFoldedCardsAfterTurn(
      "agent-a",
      paseo,
      { turnId: "t1" }
    );
    assert.equal(promoted, 1);
    assert.equal(timeline.failNextAppendForId, null);
    assert.equal(cache.getTimelineCardId("dwf-own-1"), "wf-card-dwf-own-1-p1");
    assert.equal(
      cache.getTimelineCardId("dwf-foreign-1"),
      undefined,
      "foreign agent run must never be promoted"
    );

    // Un-superseded base card remains in timeline, but cardId mismatch prevents double promotion.
    const promotedAgain = await syncAfterRestart.promoteFoldedCardsAfterTurn(
      "agent-a",
      paseo,
      { turnId: "t1" }
    );
    assert.equal(promotedAgain, 0);
    assert.equal(cache.getTimelineCardId("dwf-own-1"), "wf-card-dwf-own-1-p1");

    // Refetch error payload and rejection must return 0 cleanly without throwing.
    const failingPaseo = makeMockPaseo(timeline, {
      onRefetch: () => ({ entries: [], error: "daemon offline" }),
    });
    assert.equal(
      await syncAfterRestart.promoteFoldedCardsAfterTurn("agent-a", failingPaseo, {
        turnId: "t1",
      }),
      0
    );
    const rejectingPaseo = makeMockPaseo(timeline, {
      onRefetch: () => Promise.reject(new Error("connection lost")),
    });
    assert.equal(
      await syncAfterRestart.promoteFoldedCardsAfterTurn("agent-a", rejectingPaseo, {
        turnId: "t1",
      }),
      0
    );

    // Deleting and forgetting the run restores zero-RPC fast path.
    cache.deleteRun("dwf-own-1");
    syncAfterRestart.forgetRun("dwf-own-1");
    const callsBefore = timeline.refetchCalls;
    assert.equal(
      await syncAfterRestart.promoteFoldedCardsAfterTurn("agent-a", paseo, {
        turnId: "t1",
      }),
      0
    );
    assert.equal(timeline.refetchCalls, callsBefore);
  });
});
