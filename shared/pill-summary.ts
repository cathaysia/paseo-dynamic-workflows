import type { AgentWorkflowSummary, WorkflowRunStatus } from "./types.ts";

export interface WorkflowRunSummaryInput {
  runId: string;
  title?: string;
  scriptPath?: string;
  status: WorkflowRunStatus["status"];
  currentPhase?: string;
  startedAt: number;
}

function extractScriptName(scriptPath: string): string {
  const normalized = scriptPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const lastSlash = normalized.lastIndexOf("/");
  const base = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
  return base.replace(/\.[^.]+$/, "") || base;
}

export function resolveWorkflowDisplayTitle(
  run: Pick<WorkflowRunSummaryInput, "runId" | "title" | "scriptPath">
): string {
  const trimmedTitle = run.title?.trim();
  if (trimmedTitle) return trimmedTitle;
  const trimmedPath = run.scriptPath?.trim();
  if (trimmedPath) {
    const derived = extractScriptName(trimmedPath);
    if (derived) return derived;
  }
  return run.runId;
}

/**
 * Orders runs for display with actively running workflows first,
 * followed by most recently started runs.
 */
export function sortWorkflowRunsForDisplay<
  T extends Pick<WorkflowRunSummaryInput, "status" | "startedAt" | "runId">,
>(runs: readonly T[]): T[] {
  return [...runs].sort((a, b) => {
    const aRunning = a.status === "running" ? 1 : 0;
    const bRunning = b.status === "running" ? 1 : 0;
    if (aRunning !== bRunning) return bRunning - aRunning;
    if (a.startedAt !== b.startedAt) return b.startedAt - a.startedAt;
    return b.runId.localeCompare(a.runId);
  });
}

export function summarizeAgentWorkflows(
  agentId: string,
  workspaceId: string,
  runs: readonly WorkflowRunSummaryInput[]
): AgentWorkflowSummary {
  const sorted = sortWorkflowRunsForDisplay(runs);
  let runningRuns = 0;
  let completedRuns = 0;
  let failedRuns = 0;

  for (const run of sorted) {
    if (run.status === "running") runningRuns += 1;
    else if (run.status === "completed") completedRuns += 1;
    else if (run.status === "failed") failedRuns += 1;
  }

  const activeRun = sorted.find((run) => run.status === "running") ?? null;
  const latestRun = sorted[0] ?? null;

  return {
    agentId,
    workspaceId,
    totalRuns: sorted.length,
    runningRuns,
    completedRuns,
    failedRuns,
    activeRunId: activeRun ? activeRun.runId : null,
    activeRunTitle: activeRun ? resolveWorkflowDisplayTitle(activeRun) : null,
    activePhase: activeRun?.currentPhase?.trim() || null,
    latestRunStatus: latestRun ? latestRun.status : null,
  };
}

export function formatWorkflowPillLabel(
  summary: Pick<
    AgentWorkflowSummary,
    "runningRuns" | "totalRuns" | "failedRuns" | "latestRunStatus"
  >
): string {
  if (summary.runningRuns > 0) {
    if (summary.totalRuns > summary.runningRuns) {
      return `${summary.runningRuns}/${summary.totalRuns} workflows`;
    }
    return summary.runningRuns === 1
      ? "1 workflow running"
      : `${summary.runningRuns} workflows running`;
  }
  if (summary.totalRuns === 1 && summary.latestRunStatus === "failed") {
    return "1 workflow failed";
  }
  return summary.totalRuns === 1
    ? "1 workflow"
    : `${summary.totalRuns} workflows`;
}

export function formatWorkflowPillTitle(
  summary: Pick<
    AgentWorkflowSummary,
    | "runningRuns"
    | "totalRuns"
    | "failedRuns"
    | "activeRunTitle"
    | "activePhase"
  >
): string {
  if (summary.runningRuns > 0 && summary.activeRunTitle) {
    return summary.activePhase
      ? `${summary.activeRunTitle} · Phase: ${summary.activePhase}`
      : `Running: ${summary.activeRunTitle}`;
  }
  if (summary.runningRuns > 0) {
    return `Dynamic Workflows (${summary.runningRuns} running / ${summary.totalRuns} total)`;
  }
  if (summary.failedRuns > 0) {
    return `Dynamic Workflows (${summary.totalRuns} recorded, ${summary.failedRuns} failed)`;
  }
  return `Dynamic Workflows (${summary.totalRuns} recorded)`;
}
