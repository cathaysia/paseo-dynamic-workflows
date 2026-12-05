import type { PaseoAgent } from "@getpaseo/client";
import type { PluginSubscriptionContext } from "@getpaseo/plugin/server";
import type { WorkflowTimelineData } from "../shared/timeline.ts";
import { toTimelineData } from "./engine/timeline-sync.ts";
import { unrefTimer } from "./timers.ts";
import {
  sortWorkflowRunsForDisplay,
  summarizeAgentWorkflows,
} from "../shared/pill-summary.ts";
import type {
  AgentWorkflowSummary,
  AgentWorkflowsEvent,
  WorkflowSummariesEvent,
} from "../shared/types.ts";
import type {
  ParentAgentRunSummaryRow,
  WorkflowCache,
} from "./engine/cache.ts";

const COALESCE_DEBOUNCE_MS = 50;
const AGENT_WATCH_LIMIT = 20;

function trackActiveAgent(
  activeAgents: Map<string, string>,
  agent: Pick<PaseoAgent, "id" | "workspaceId" | "archivedAt">
): void {
  if (agent.archivedAt || !agent.workspaceId) {
    activeAgents.delete(agent.id);
    return;
  }
  activeAgents.set(agent.id, agent.workspaceId);
}

function buildSummaries(
  cache: WorkflowCache,
  activeAgents: ReadonlyMap<string, string>
): AgentWorkflowSummary[] {
  if (activeAgents.size === 0) return [];
  const agentIds = [...activeAgents.keys()];
  const rows = cache.listRunSummariesByParentAgent(agentIds);
  if (rows.length === 0) return [];

  const grouped = new Map<string, ParentAgentRunSummaryRow[]>();
  for (const row of rows) {
    const list = grouped.get(row.parentAgentId);
    if (list) list.push(row);
    else grouped.set(row.parentAgentId, [row]);
  }

  const summaries: AgentWorkflowSummary[] = [];
  for (const [agentId, runs] of grouped) {
    const workspaceId = activeAgents.get(agentId);
    if (!workspaceId || runs.length === 0) continue;
    summaries.push(summarizeAgentWorkflows(agentId, workspaceId, runs));
  }

  summaries.sort((a, b) => a.agentId.localeCompare(b.agentId));
  return summaries;
}

export function createWorkflowSummariesSubscriptionHandler(
  cache: WorkflowCache
) {
  return async (
    _input: Record<string, never>,
    context: PluginSubscriptionContext<WorkflowSummariesEvent>
  ): Promise<void> => {
    const activeAgents = new Map<string, string>();
    let lastFingerprint = "";
    let inFlight = false;
    let dirty = false;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;

    const flush = async () => {
      if (context.signal.aborted) return;
      if (inFlight) {
        dirty = true;
        return;
      }
      inFlight = true;
      dirty = false;
      try {
        const summaries = buildSummaries(cache, activeAgents);
        const fingerprint = JSON.stringify(summaries);
        if (fingerprint !== lastFingerprint && !context.signal.aborted) {
          await context.push({ agents: summaries });
          lastFingerprint = fingerprint;
        }
      } catch (err) {
        if (!context.signal.aborted) {
          console.error("[paseo-dynamic-workflows] summary push failed:", err);
        }
      } finally {
        inFlight = false;
        if (dirty && !context.signal.aborted) {
          void flush();
        }
      }
    };

    const scheduleFlush = () => {
      if (context.signal.aborted || debounceTimer) return;
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        void flush();
      }, COALESCE_DEBOUNCE_MS);
      unrefTimer(debounceTimer);
    };

    const listResult = await context.paseo.agents.list({
      scope: "active",
      page: { limit: 200 },
      subscribe: {},
    });
    if (context.signal.aborted) {
      void listResult.subscription.release().catch(() => undefined);
      return;
    }

    for (const entry of listResult.entries) {
      trackActiveAgent(activeAgents, entry.agent);
    }
    let nextCursor = listResult.pageInfo.nextCursor;
    while (nextCursor && !context.signal.aborted) {
      const nextPage = await context.paseo.agents.list({
        scope: "active",
        page: { limit: 200, cursor: nextCursor },
      });
      for (const entry of nextPage.entries) {
        trackActiveAgent(activeAgents, entry.agent);
      }
      nextCursor = nextPage.pageInfo.nextCursor;
    }

    const unsubscribeAgents = context.paseo.agents.subscribe((update) => {
      if (update.kind === "remove") {
        activeAgents.delete(update.agentId);
      } else {
        trackActiveAgent(activeAgents, update.agent);
      }
      scheduleFlush();
    });

    const unsubscribeCache = cache.subscribe((change) => {
      if (change.parentAgentId && !activeAgents.has(change.parentAgentId)) {
        return;
      }
      scheduleFlush();
    });

    const cleanup = () => {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      unsubscribeCache();
      unsubscribeAgents();
      void listResult.subscription.release().catch(() => undefined);
    };

    if (context.signal.aborted) {
      cleanup();
      return;
    }
    context.signal.addEventListener("abort", cleanup, { once: true });

    await flush();
    await new Promise<void>((resolve) => {
      if (context.signal.aborted) return resolve();
      context.signal.addEventListener("abort", () => resolve(), { once: true });
    });
  };
}

export function createAgentWorkflowsSubscriptionHandler(cache: WorkflowCache) {
  return async (
    input: { agentId: string },
    context: PluginSubscriptionContext<AgentWorkflowsEvent>
  ): Promise<void> => {
    let lastFingerprint = "";
    let inFlight = false;
    let dirty = false;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;

    const flush = async () => {
      if (context.signal.aborted) return;
      if (inFlight) {
        dirty = true;
        return;
      }
      inFlight = true;
      dirty = false;
      try {
        const runs = sortWorkflowRunsForDisplay(
          cache.listRunsByParentAgent(input.agentId, AGENT_WATCH_LIMIT)
        );
        const fingerprint = JSON.stringify(runs);
        if (fingerprint !== lastFingerprint && !context.signal.aborted) {
          await context.push({ agentId: input.agentId, runs });
          lastFingerprint = fingerprint;
        }
      } catch (err) {
        if (!context.signal.aborted) {
          console.error("[paseo-dynamic-workflows] agent watch push failed:", err);
        }
      } finally {
        inFlight = false;
        if (dirty && !context.signal.aborted) {
          void flush();
        }
      }
    };

    const scheduleFlush = () => {
      if (context.signal.aborted || debounceTimer) return;
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        void flush();
      }, COALESCE_DEBOUNCE_MS);
      unrefTimer(debounceTimer);
    };

    const unsubscribeCache = cache.subscribe((change) => {
      if (change.parentAgentId && change.parentAgentId !== input.agentId) {
        return;
      }
      scheduleFlush();
    });

    const cleanup = () => {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      unsubscribeCache();
    };

    if (context.signal.aborted) {
      cleanup();
      return;
    }
    context.signal.addEventListener("abort", cleanup, { once: true });

    await flush();
    await new Promise<void>((resolve) => {
      if (context.signal.aborted) return resolve();
      context.signal.addEventListener("abort", () => resolve(), { once: true });
    });
  };
}

export function createWorkflowCardSubscriptionHandler(cache: WorkflowCache) {
  return async (
    input: { runId: string; agentId: string },
    { signal, push }: PluginSubscriptionContext<WorkflowTimelineData | null>
  ): Promise<void> => {
    if (signal.aborted) return;

    let dirty = true;
    let wake: (() => void) | undefined;
    const onAbort = () => wake?.();
    const unsubscribe = cache.subscribe((change) => {
      if (change.runId === input.runId) {
        dirty = true;
        wake?.();
      }
    });
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      while (!signal.aborted) {
        if (!dirty) {
          await new Promise<void>((resolve) => { wake = resolve; });
          wake = undefined;
          continue;
        }

        dirty = false;
        const run = cache.getRun(input.runId);
        await push(run?.parentAgentId === input.agentId ? toTimelineData(run) : null);
      }
    } finally {
      unsubscribe();
      signal.removeEventListener("abort", onAbort);
    }
  };
}
