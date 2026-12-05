import type { PaseoApi } from "@getpaseo/client";
import type { WorkflowTimelineData } from "../../shared/timeline.ts";
import type { WorkflowRunStatus } from "../../shared/types.ts";
import type { WorkflowCache } from "./cache.ts";

export const WORKFLOW_TIMELINE_KIND = "workflow-card";
export const WORKFLOW_TIMELINE_VERSION = 1;
const MAX_CARD_PROMOTIONS = 5;
const TIMELINE_REFETCH_LIMIT = 20;

// Mirrors @getpaseo/protocol/timeline-turn DELIVERED_PROMPT_TOOL_NAMES.
const DELIVERED_PROMPT_TOOL_NAMES = new Set([
  "heartbeat",
  "agent_message",
  "agent_finished",
  "agent_errored",
  "agent_needs_permission",
  "agent_closed",
]);

export interface ProjectedTimelineEntryLike {
  item: Record<string, unknown>;
  turnId?: string;
}

export interface FoldedWorkflowCardCandidate {
  runId: string;
  cardId: string;
}

export function defaultTimelineCardId(runId: string): string {
  return `wf-card-${runId}`;
}

export function nextPromotedTimelineCardId(
  runId: string,
  currentCardId: string
): string | null {
  const base = defaultTimelineCardId(runId);
  const prefix = `${base}-p`;
  if (!currentCardId.startsWith(prefix)) {
    return `${base}-p1`;
  }
  const suffix = currentCardId.slice(prefix.length);
  if (!/^\d+$/.test(suffix)) {
    return `${base}-p1`;
  }
  const gen = Number.parseInt(suffix, 10);
  if (gen < 1) {
    return `${base}-p1`;
  }
  const next = gen + 1;
  if (next > MAX_CARD_PROMOTIONS) {
    return null;
  }
  return `${base}-p${next}`;
}

export function toTimelineData(status: WorkflowRunStatus): WorkflowTimelineData {
  const payload: WorkflowTimelineData = {
    runId: status.runId,
    status: status.status,
    phases: status.phases,
    reports: status.reports,
    cachedStepsCount: status.cachedStepsCount,
    liveStepsCount: status.liveStepsCount,
    startedAt: status.startedAt,
  };
  if (status.title) payload.title = status.title;
  if (status.scriptPath) payload.scriptPath = status.scriptPath;
  if (status.currentPhase) payload.currentPhase = status.currentPhase;
  if (status.completedAt !== undefined) payload.completedAt = status.completedAt;
  if (status.result !== undefined) payload.result = status.result;
  if (status.error) payload.error = status.error;
  if (status.artifacts && status.artifacts.length > 0) {
    payload.artifacts = status.artifacts;
  }
  if (status.pendingCheckpoint) {
    payload.pendingCheckpoint = status.pendingCheckpoint;
  }
  return JSON.parse(JSON.stringify(payload)) as WorkflowTimelineData;
}

export function toSupersededTimelineData(
  status: WorkflowRunStatus
): WorkflowTimelineData {
  const payload: WorkflowTimelineData = {
    runId: status.runId,
    status: status.status,
    phases: [],
    reports: [],
    cachedStepsCount: status.cachedStepsCount,
    liveStepsCount: status.liveStepsCount,
    startedAt: status.startedAt,
    superseded: true,
  };
  if (status.title) payload.title = status.title;
  if (status.completedAt !== undefined) payload.completedAt = status.completedAt;
  return payload;
}

function isTurnTriggerItem(item: Record<string, unknown>): boolean {
  if (item.type === "user_message" || item.type === "provider_switch") {
    return true;
  }
  return (
    item.type === "tool_call" &&
    typeof item.name === "string" &&
    DELIVERED_PROMPT_TOOL_NAMES.has(item.name)
  );
}

function isTurnBoundaryEntry(
  previous: ProjectedTimelineEntryLike | undefined,
  next: ProjectedTimelineEntryLike | undefined
): boolean {
  if (!previous || !next) return false;
  if (previous.turnId !== undefined && next.turnId !== undefined) {
    return previous.turnId !== next.turnId;
  }
  return isTurnTriggerItem(next.item);
}

function isHostItem(item: Record<string, unknown> | undefined): boolean {
  if (!item) return false;
  return item.type === "user_message" || item.type === "tool_call";
}

function readActiveWorkflowCard(
  item: Record<string, unknown>
): FoldedWorkflowCardCandidate | null {
  if (
    item.type !== "plugin" ||
    item.kind !== WORKFLOW_TIMELINE_KIND ||
    typeof item.id !== "string" ||
    item.id.length === 0
  ) {
    return null;
  }
  const data = item.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return null;
  }
  const record = data as Record<string, unknown>;
  if (record.superseded === true) {
    return null;
  }
  if (typeof record.runId !== "string" || record.runId.length === 0) {
    return null;
  }
  return { runId: record.runId, cardId: item.id };
}

interface TurnSegment {
  host: ProjectedTimelineEntryLike | undefined;
  start: number;
  end: number;
}

function segmentContainsTurnId(
  entries: readonly ProjectedTimelineEntryLike[],
  segment: TurnSegment,
  turnId: string
): boolean {
  if (segment.host?.turnId === turnId) return true;
  for (let i = segment.start; i < segment.end; i++) {
    if (entries[i].turnId === turnId) return true;
  }
  return false;
}

function findLastAssistantIndex(
  entries: readonly ProjectedTimelineEntryLike[],
  start: number,
  end: number
): number {
  for (let i = end - 1; i >= start; i--) {
    if (entries[i].item.type === "assistant_message") {
      return i;
    }
  }
  return -1;
}

/**
 * Mirrors Paseo's `collapseTurns()` (`packages/app/src/agent-stream/turn-collapse/model.ts`)
 * to identify active `workflow-card` plugin rows that sit before their turn's final
 * `assistant_message` and would therefore be folded behind a turn summary row.
 */
export function findFoldedWorkflowCards(
  entries: readonly ProjectedTimelineEntryLike[],
  options?: {
    turnId?: string | null;
    trackedRunIds?: ReadonlySet<string>;
  }
): FoldedWorkflowCardCandidate[] {
  if (entries.length === 0) return [];

  const segments: TurnSegment[] = [];
  let runStart = 0;
  for (let index = 0; index < entries.length; index++) {
    const startsTurn =
      (index === 0 && isTurnTriggerItem(entries[index].item)) ||
      isTurnBoundaryEntry(entries[index - 1], entries[index]);
    if (!startsTurn) continue;
    segments.push({
      host: entries[runStart - 1],
      start: runStart,
      end: index,
    });
    runStart = index + 1;
  }
  segments.push({
    host: entries[runStart - 1],
    start: runStart,
    end: entries.length,
  });

  let targetSegment: TurnSegment | undefined;
  const requestedTurnId = options?.turnId?.trim() || undefined;
  if (requestedTurnId) {
    for (let i = segments.length - 1; i >= 0; i--) {
      if (segmentContainsTurnId(entries, segments[i], requestedTurnId)) {
        targetSegment = segments[i];
        break;
      }
    }
  }
  if (!targetSegment && (!requestedTurnId || !entries.some((entry) => entry.turnId !== undefined))) {
    for (let i = segments.length - 1; i >= 0; i--) {
      if (findLastAssistantIndex(entries, segments[i].start, segments[i].end) >= 0) {
        targetSegment = segments[i];
        break;
      }
    }
  }

  const trackedRunIds = options?.trackedRunIds;
  const results: FoldedWorkflowCardCandidate[] = [];
  const seen = new Set<string>();

  for (const segment of segments) {
    if (!isHostItem(segment.host?.item)) continue;
    const replyIndex = findLastAssistantIndex(entries, segment.start, segment.end);
    if (replyIndex <= segment.start) continue;

    // Paseo only folds a turn when there is at least one non-trigger tool call
    // or an earlier assistant reply before the final reply.
    let hasCollapsibleWork = false;
    for (let i = segment.start; i < replyIndex; i++) {
      const item = entries[i].item;
      if (
        item.type === "assistant_message" ||
        (item.type === "tool_call" && !isTurnTriggerItem(item))
      ) {
        hasCollapsibleWork = true;
        break;
      }
    }
    if (!hasCollapsibleWork) continue;

    const isTargetTurn = segment === targetSegment;
    for (let i = segment.start; i < replyIndex; i++) {
      const card = readActiveWorkflowCard(entries[i].item);
      if (!card) continue;
      if (!isTargetTurn && !trackedRunIds?.has(card.runId)) continue;
      const dedupeKey = `${card.runId}\0${card.cardId}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      results.push(card);
    }
  }

  return results;
}

export class WorkflowTimelineSync {
  private readonly cache: WorkflowCache;
  private readonly getLiveStatus: (runId: string) => WorkflowRunStatus | undefined;
  private readonly activeCardIds = new Map<string, string>();
  private readonly runChains = new Map<string, Promise<void>>();
  private readonly runAgentIds = new Map<string, string>();
  private readonly touchedRunsByAgent = new Map<string, Set<string>>();
  private readonly agentPromotionChains = new Map<string, Promise<number>>();

  constructor(
    cache: WorkflowCache,
    getLiveStatus: (runId: string) => WorkflowRunStatus | undefined
  ) {
    this.cache = cache;
    this.getLiveStatus = getLiveStatus;
  }

  public getCardId(runId: string): string {
    const cached = this.activeCardIds.get(runId);
    if (cached) return cached;
    const persisted = this.cache.getTimelineCardId(runId);
    const resolved = persisted || defaultTimelineCardId(runId);
    this.activeCardIds.set(runId, resolved);
    return resolved;
  }

  public forgetRun(runId: string): void {
    this.activeCardIds.delete(runId);
    const agentId = this.runAgentIds.get(runId);
    if (agentId) {
      this.touchedRunsByAgent.get(agentId)?.delete(runId);
      if (this.touchedRunsByAgent.get(agentId)?.size === 0) {
        this.touchedRunsByAgent.delete(agentId);
      }
      this.runAgentIds.delete(runId);
    }
  }

  private enqueueForRun(
    runId: string,
    agentId: string,
    task: () => Promise<void>
  ): Promise<void> {
    this.runAgentIds.set(runId, agentId);
    let touched = this.touchedRunsByAgent.get(agentId);
    if (!touched) {
      touched = new Set();
      this.touchedRunsByAgent.set(agentId, touched);
    }
    touched.add(runId);

    const prev = this.runChains.get(runId) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(task)
      .catch(() => {})
      .finally(() => {
        if (this.runChains.get(runId) === next) {
          this.runChains.delete(runId);
        }
      });
    this.runChains.set(runId, next);
    return next;
  }

  public syncRun(
    runId: string,
    parentAgentId: string | undefined,
    status: WorkflowRunStatus,
    paseo: PaseoApi
  ): Promise<void> {
    const trimmedAgentId = parentAgentId?.trim();
    if (!trimmedAgentId) return Promise.resolve();
    const snapshot = toTimelineData(status);
    return this.enqueueForRun(runId, trimmedAgentId, async () => {
      const cardId = this.getCardId(runId);
      await paseo.agents.ref(trimmedAgentId).timeline.append({
        type: "plugin",
        id: cardId,
        kind: WORKFLOW_TIMELINE_KIND,
        version: WORKFLOW_TIMELINE_VERSION,
        data: snapshot as any,
      });
    });
  }

  public async flushRun(runId: string): Promise<void> {
    const pending = this.runChains.get(runId);
    if (pending) {
      await pending;
    }
  }

  private async flushAgent(agentId: string): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const [runId, chain] of this.runChains) {
      if (this.runAgentIds.get(runId) === agentId) {
        pending.push(chain);
      }
    }
    if (pending.length > 0) {
      await Promise.all(pending);
    }
  }

  public promoteFoldedCardsAfterTurn(
    agentId: string,
    paseo: PaseoApi,
    options?: { turnId?: string | null }
  ): Promise<number> {
    const trimmedAgentId = agentId.trim();
    if (!trimmedAgentId) return Promise.resolve(0);

    const prev = this.agentPromotionChains.get(trimmedAgentId) ?? Promise.resolve(0);
    const next = prev
      .catch(() => 0)
      .then(() =>
        this.promoteFoldedCardsAfterTurnUnlocked(trimmedAgentId, paseo, options)
      )
      .catch(() => 0)
      .finally(() => {
        if (this.agentPromotionChains.get(trimmedAgentId) === next) {
          this.agentPromotionChains.delete(trimmedAgentId);
        }
      });
    this.agentPromotionChains.set(trimmedAgentId, next);
    return next;
  }

  private async promoteFoldedCardsAfterTurnUnlocked(
    agentId: string,
    paseo: PaseoApi,
    options?: { turnId?: string | null }
  ): Promise<number> {
    const tracked = this.touchedRunsByAgent.get(agentId);
    const hasTracked = Boolean(tracked && tracked.size > 0);
    if (!hasTracked && this.cache.listRunsByParentAgent(agentId, 1).length === 0) {
      return 0;
    }

    await this.flushAgent(agentId);

    const agentHandle = paseo.agents.ref(agentId);
    const timeline = agentHandle?.timeline;
    if (!timeline || typeof timeline.refetch !== "function") {
      return 0;
    }

    const fetched = await timeline
      .refetch({
        direction: "tail",
        limit: TIMELINE_REFETCH_LIMIT,
        wholeTurns: true,
      })
      .catch(() => null);
    if (!fetched || fetched.error || !Array.isArray(fetched.entries)) {
      return 0;
    }

    const candidates = findFoldedWorkflowCards(
      fetched.entries as unknown as ProjectedTimelineEntryLike[],
      {
        turnId: options?.turnId,
        trackedRunIds: tracked,
      }
    );

    let promotedCount = 0;
    const retryableFailures = new Set<string>();
    for (const candidate of candidates) {
      const outcome = await this.promoteCandidate(agentId, candidate, timeline);
      if (outcome === "promoted") {
        promotedCount += 1;
      } else if (outcome === "failed") {
        retryableFailures.add(candidate.runId);
      }
    }

    this.pruneSettledTrackedRuns(agentId, retryableFailures);
    return promotedCount;
  }

  private async promoteCandidate(
    agentId: string,
    candidate: FoldedWorkflowCardCandidate,
    timeline: NonNullable<ReturnType<PaseoApi["agents"]["ref"]>["timeline"]>
  ): Promise<"promoted" | "skipped" | "failed"> {
    const ownedStatus =
      this.getLiveStatus(candidate.runId) ?? this.cache.getRun(candidate.runId);
    if (!ownedStatus || ownedStatus.parentAgentId !== agentId) {
      return "skipped";
    }
    if (this.getCardId(candidate.runId) !== candidate.cardId) {
      return "skipped";
    }

    let outcome: "promoted" | "skipped" | "failed" = "skipped";
    await this.enqueueForRun(candidate.runId, agentId, async () => {
      const currentCardId = this.getCardId(candidate.runId);
      if (currentCardId !== candidate.cardId) return;

      const nextCardId = nextPromotedTimelineCardId(
        candidate.runId,
        currentCardId
      );
      if (!nextCardId) return;

      const latestStatus =
        this.getLiveStatus(candidate.runId) ??
        this.cache.getRun(candidate.runId);
      if (!latestStatus || latestStatus.parentAgentId !== agentId) {
        return;
      }

      // Write the new post-reply card before superseding the old row so a
      // transient append error never hides the only visible card.
      try {
        await timeline.append({
          type: "plugin",
          id: nextCardId,
          kind: WORKFLOW_TIMELINE_KIND,
          version: WORKFLOW_TIMELINE_VERSION,
          data: toTimelineData(latestStatus) as any,
        });
      } catch {
        outcome = "failed";
        return;
      }

      this.activeCardIds.set(candidate.runId, nextCardId);
      this.cache.setTimelineCardId(candidate.runId, nextCardId);
      outcome = "promoted";

      await timeline
        .append({
          type: "plugin",
          id: currentCardId,
          kind: WORKFLOW_TIMELINE_KIND,
          version: WORKFLOW_TIMELINE_VERSION,
          data: toSupersededTimelineData(latestStatus) as any,
        })
        .catch(() => {});
    });

    return outcome;
  }

  private pruneSettledTrackedRuns(
    agentId: string,
    keepRunIds: ReadonlySet<string>
  ): void {
    const currentTracked = this.touchedRunsByAgent.get(agentId);
    if (!currentTracked) return;
    for (const runId of [...currentTracked]) {
      if (keepRunIds.has(runId)) continue;
      const live = this.getLiveStatus(runId);
      if (!live || (live.status !== "running" && live.status !== "waiting")) {
        currentTracked.delete(runId);
        if (!this.runChains.has(runId)) {
          this.runAgentIds.delete(runId);
          this.activeCardIds.delete(runId);
        }
      }
    }
    if (currentTracked.size === 0) {
      this.touchedRunsByAgent.delete(agentId);
    }
  }
}
