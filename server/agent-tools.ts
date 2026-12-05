import type { PaseoApi } from "@getpaseo/client";
import { unrefTimer } from "./timers.ts";
import {
  defineAgentTool,
  type AgentToolDefinition,
  type AgentToolResult,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import type { WorkflowSettings } from "../shared/settings";
import {
  WorkflowCheckpointActionSchema,
  type WorkflowCheckpoint,
  type WorkflowRunStatus,
} from "../shared/types.ts";
import type { WorkflowCache } from "./engine/cache";
import type {
  WorkflowCheckpointEvent,
  WorkflowRunner,
  WorkflowStartHandle,
} from "./engine/runner";

export const DEFAULT_TOOL_WAIT_MS = 30_000;
export const MAX_TOOL_WAIT_MS = 120_000;
const MAX_NOTIFY_WAIT_ROUNDS = 10;
const NOTIFY_WAIT_ROUND_MS = 60_000;
const PERMISSION_POLL_DELAY_MS = 5_000;

function sleepUnref(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    unrefTimer(timer);
  });
}

function formatElapsedSeconds(startedAt: number): string {
  const secs = Math.max(0, (Date.now() - startedAt) / 1000);
  return `${secs.toFixed(1)}s`;
}

function formatCheckpointDetails(
  runId: string,
  checkpoint: WorkflowCheckpoint
): string[] {
  const lines = [
    `Checkpoint ID: ${checkpoint.id}`,
    `Phase: ${checkpoint.phase ?? checkpoint.title ?? "Initiator Check"}`,
    `Prompt:\n${checkpoint.prompt}`,
  ];
  if (checkpoint.state !== undefined) {
    const serialized =
      typeof checkpoint.state === "string"
        ? checkpoint.state
        : JSON.stringify(checkpoint.state, null, 2);
    lines.push(`State:\n${serialized.slice(0, 4000)}`);
  }
  lines.push(
    `Respond with respond_dynamic_workflow({ runId: "${runId}", checkpointId: "${checkpoint.id}", action: "resume" | "inject" | "replace" | "abort", ... }):`,
    `- action: "resume" with response (JSON/value) to continue the current workflow or loop back`,
    `- action: "inject" with script (and optional recheck: true/false) to run a hotfix/extra step reusing live subagents`,
    `- action: "replace" with script to rewrite the remaining workflow after this checkpoint reusing live subagents`,
    `- action: "abort" with optional reason to stop the workflow cleanly`
  );
  return lines;
}

function summarizeRun(status: WorkflowRunStatus): string {
  const totalSteps = status.cachedStepsCount + status.liveStepsCount;
  const phaseSummary = status.phases
    .map((p, idx) => {
      const workerCount = p.workers?.length ?? 0;
      const gate = p.gate;
      const gateResult = gate?.status === "passed" || gate?.status === "failed"
        ? `exit ${gate.exitCode}`
        : gate?.status;
      const gateText = gate ? ` | gate(${gate.command}): ${gateResult}` : "";
      const roundsText = p.rounds && p.rounds > 1 ? ` · round ${p.rounds}` : "";
      return `  ${idx + 1}. ${p.title} [${p.status ?? "completed"}]${roundsText} (${workerCount} worker${workerCount === 1 ? "" : "s"}${gateText})`;
    })
    .join("\n");

  const lines = [
    `Workflow ${status.title ? `"${status.title}" ` : ""}(${status.runId}): ${status.status.toUpperCase()}`,
    `Steps: ${status.liveStepsCount} live, ${status.cachedStepsCount} cached (${totalSteps} total)`,
  ];
  if (phaseSummary) {
    lines.push("Phases:", phaseSummary);
  }
  if (status.artifacts && status.artifacts.length > 0) {
    lines.push(
      `Artifacts: ${status.artifacts.map((a) => a.path ?? a.title).join(", ")}`
    );
  }
  if (status.status === "waiting" && status.pendingCheckpoint) {
    lines.push(
      "",
      ...formatCheckpointDetails(status.runId, status.pendingCheckpoint)
    );
  }
  if (status.error) {
    lines.push(`Error: ${status.error}`);
  }
  if (status.result !== undefined) {
    const serialized =
      typeof status.result === "string"
        ? status.result
        : JSON.stringify(status.result, null, 2);
    lines.push(`Result:\n${serialized.slice(0, 6000)}`);
  }
  return lines.join("\n");
}

function summarizeCheckpointPause(
  status: WorkflowRunStatus,
  checkpoint: WorkflowCheckpoint
): string {
  const lines = [
    `Workflow ${status.title ? `"${status.title}" ` : ""}(${status.runId}): WAITING FOR INITIATOR CHECKPOINT (${formatElapsedSeconds(status.startedAt)} elapsed)`,
    `Steps so far: ${status.liveStepsCount} live, ${status.cachedStepsCount} cached`,
    "",
    ...formatCheckpointDetails(status.runId, checkpoint),
  ];
  return lines.join("\n");
}

function summarizeDetachedRun(
  status: WorkflowRunStatus,
  notifyOnFinish: boolean
): string {
  const lines = [
    `Workflow ${status.title ? `"${status.title}" ` : ""}(${status.runId}): RUNNING IN BACKGROUND (${formatElapsedSeconds(status.startedAt)} elapsed)`,
    `Steps so far: ${status.liveStepsCount} live, ${status.cachedStepsCount} cached`,
  ];
  if (status.currentPhase) {
    lines.push(`Current phase: ${status.currentPhase}`);
  }
  lines.push(
    "Execution continues asynchronously in Paseo and will NOT be cancelled when this tool returns."
  );
  if (notifyOnFinish) {
    lines.push(
      "You will automatically receive a follow-up message if the workflow pauses at a parent.ask() checkpoint or once it finishes. End your turn or work on independent tasks instead of polling in a loop."
    );
  }
  lines.push(
    `Use get_dynamic_workflow_status({ runId: "${status.runId}" }) to inspect progress or cancel_dynamic_workflow({ runId: "${status.runId}" }) to stop it.`
  );
  return lines.join("\n");
}

interface ParentNotificationParams {
  paseo: PaseoApi;
  parentAgentId: string;
  runId: string;
  message: string;
  shouldSend?: () => boolean;
}

async function deliverParentNotification(
  params: Omit<ParentNotificationParams, "runId">
): Promise<void> {
  const { paseo, parentAgentId, message, shouldSend } = params;
  if (shouldSend && !shouldSend()) {
    return;
  }
  const parentHandle = paseo.agents.ref(parentAgentId);
  if (!parentHandle || typeof parentHandle.send !== "function") {
    return;
  }

  // Calling send() without sourceAgentId defaults to human-style interrupt, so
  // wait until the parent agent is idle before delivering the update.
  if (typeof parentHandle.refresh === "function") {
    for (let round = 0; round < MAX_NOTIFY_WAIT_ROUNDS; round++) {
      if (shouldSend && !shouldSend()) {
        return;
      }
      const refetched = await parentHandle.refresh().catch(() => null);
      const snap = refetched?.agent;
      if (!snap) break;
      if (snap.archivedAt || snap.status === "closed") {
        return;
      }
      const hasPendingPermissions =
        Array.isArray(snap.pendingPermissions) &&
        snap.pendingPermissions.length > 0;
      const isRunning = snap.status === "running";
      if (!isRunning && !hasPendingPermissions) {
        break;
      }
      if (round === MAX_NOTIFY_WAIT_ROUNDS - 1) {
        return;
      }
      if (!isRunning && hasPendingPermissions) {
        await sleepUnref(PERMISSION_POLL_DELAY_MS);
        continue;
      }
      if (typeof parentHandle.waitForFinish !== "function") {
        return;
      }
      const waited = await parentHandle
        .waitForFinish(NOTIFY_WAIT_ROUND_MS)
        .catch(() => null);
      if (!waited) {
        return;
      }
      if (waited.final?.archivedAt || waited.final?.status === "closed") {
        return;
      }
      if (waited.status === "idle" || waited.status === "error") {
        break;
      }
      if (waited.status === "permission") {
        await sleepUnref(PERMISSION_POLL_DELAY_MS);
      }
    }
  }

  if (shouldSend && !shouldSend()) {
    return;
  }
  await parentHandle.send(message);
}

interface InlineRunWaiter {
  onCheckpoint: (event: WorkflowCheckpointEvent) => void;
  onSettled: (status: WorkflowRunStatus) => void;
}

type ToolWaitOutcome =
  | { kind: "settled"; status: WorkflowRunStatus }
  | {
      kind: "checkpoint";
      status: WorkflowRunStatus;
      checkpoint: WorkflowCheckpoint;
    }
  | { kind: "detached" };

function isTerminalStatus(status: WorkflowRunStatus["status"]): boolean {
  return (
    status === "completed" || status === "failed" || status === "cancelled"
  );
}

async function waitBrieflyOrDetach(params: {
  started: WorkflowStartHandle;
  waitMs: number;
  signal: AbortSignal;
  inlineWaiters: Map<string, InlineRunWaiter>;
  onRegisterWatcher: () => void;
}): Promise<ToolWaitOutcome> {
  const { started, waitMs, signal, inlineWaiters, onRegisterWatcher } = params;
  if (isTerminalStatus(started.status.status)) {
    return { kind: "settled", status: await started.promise };
  }

  const existingCp = started.getPendingCheckpointEvent();
  if (existingCp && !existingCp.isDelivered()) {
    existingCp.markDelivered();
    onRegisterWatcher();
    return {
      kind: "checkpoint",
      status: existingCp.status,
      checkpoint: existingCp.checkpoint,
    };
  }

  if (waitMs <= 0 || signal.aborted) {
    onRegisterWatcher();
    return { kind: "detached" };
  }

  return await new Promise<ToolWaitOutcome>((resolve) => {
    let done = false;
    let unsubLocal: (() => void) | undefined;

    const finish = (result: ToolWaitOutcome) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (inlineWaiters.get(started.runId) === waiter) {
        inlineWaiters.delete(started.runId);
      }
      unsubLocal?.();
      resolve(result);
    };

    const onAbort = () => {
      // Do NOT cancel the workflow on tool-call abort/timeout; detach cleanly.
      finish({ kind: "detached" });
    };

    const waiter: InlineRunWaiter = {
      onCheckpoint: (ev) => {
        ev.markDelivered();
        finish({
          kind: "checkpoint",
          status: ev.status,
          checkpoint: ev.checkpoint,
        });
      },
      onSettled: (finalStatus) => {
        finish({ kind: "settled", status: finalStatus });
      },
    };

    inlineWaiters.set(started.runId, waiter);
    onRegisterWatcher();

    unsubLocal = started.subscribeCheckpoints((ev) => {
      if (ev.isDelivered()) return;
      waiter.onCheckpoint(ev);
    });

    const timer = setTimeout(() => {
      finish({ kind: "detached" });
    }, waitMs);
    unrefTimer(timer);

    signal.addEventListener("abort", onAbort, { once: true });

    void started.promise.then((finalStatus) => {
      waiter.onSettled(finalStatus);
    });
  });
}

export function createWorkflowAgentTools(
  runner: WorkflowRunner,
  cache: WorkflowCache,
  getSettings: () => WorkflowSettings
): AgentToolDefinition[] {
  const notificationQueues = new Map<string, Promise<void>>();
  const watchedRuns = new Set<string>();
  const inlineWaiters = new Map<string, InlineRunWaiter>();

  const enqueueNotification = (params: ParentNotificationParams) => {
    const { paseo, parentAgentId, runId, message, shouldSend } = params;
    const prev = notificationQueues.get(parentAgentId) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() =>
        deliverParentNotification({ paseo, parentAgentId, message, shouldSend })
      )
      .catch((err) => {
        console.error(
          `[paseo-dynamic-workflows] failed to notify parent agent '${parentAgentId}' for run '${runId}':`,
          err
        );
      })
      .finally(() => {
        if (notificationQueues.get(parentAgentId) === next) {
          notificationQueues.delete(parentAgentId);
        }
      });
    notificationQueues.set(parentAgentId, next);
  };

  const ensureRunWatcher = (params: {
    started: WorkflowStartHandle;
    notifyOnFinish: boolean;
    parentAgentId: string;
    paseo: PaseoApi;
  }) => {
    const { started, notifyOnFinish, parentAgentId, paseo } = params;
    if (!notifyOnFinish || !parentAgentId) {
      void started.promise.catch(() => {});
      return;
    }
    if (watchedRuns.has(started.runId)) {
      return;
    }
    watchedRuns.add(started.runId);

    const unsubCheckpoint = started.subscribeCheckpoints((ev) => {
      const waiter = inlineWaiters.get(started.runId);
      if (waiter) {
        waiter.onCheckpoint(ev);
        return;
      }
      if (ev.isDelivered()) return;
      ev.markDelivered();
      const heading = `[Dynamic Workflow Checkpoint] ${ev.status.title ? `"${ev.status.title}" ` : ""}(${started.runId})`;
      const message = `${heading}\n\n${summarizeCheckpointPause(ev.status, ev.checkpoint)}`;
      enqueueNotification({
        paseo,
        parentAgentId,
        runId: started.runId,
        message,
        shouldSend: () =>
          runner.isCheckpointPending(started.runId, ev.checkpoint.id),
      });
    });

    void started.promise
      .then((finalStatus) => {
        unsubCheckpoint();
        watchedRuns.delete(started.runId);
        const waiter = inlineWaiters.get(started.runId);
        if (waiter) {
          waiter.onSettled(finalStatus);
          return;
        }
        if (finalStatus.status === "cancelled") return;
        const label =
          finalStatus.status === "completed"
            ? "[Dynamic Workflow Completed]"
            : "[Dynamic Workflow Failed]";
        const heading = `${label} ${finalStatus.title ? `"${finalStatus.title}" ` : ""}(${finalStatus.runId})`;
        enqueueNotification({
          paseo,
          parentAgentId,
          runId: finalStatus.runId,
          message: `${heading}\n\n${summarizeRun(finalStatus)}`,
        });
      })
      .catch(() => {
        unsubCheckpoint();
        watchedRuns.delete(started.runId);
      });
  };

  const resolveToolRun = async (params: {
    started: WorkflowStartHandle;
    waitMs: number;
    notifyOnFinish: boolean;
    parentAgentId: string;
    paseo: PaseoApi;
    signal: AbortSignal;
  }): Promise<AgentToolResult> => {
    const { started, waitMs, notifyOnFinish, parentAgentId, paseo, signal } =
      params;
    const outcome = await waitBrieflyOrDetach({
      started,
      waitMs,
      signal,
      inlineWaiters,
      onRegisterWatcher: () =>
        ensureRunWatcher({
          started,
          notifyOnFinish,
          parentAgentId,
          paseo,
        }),
    });

    if (outcome.kind === "settled") {
      return {
        text: summarizeRun(outcome.status),
        structuredContent: outcome.status,
        isError: outcome.status.status === "failed",
      };
    }

    if (outcome.kind === "checkpoint") {
      return {
        text: summarizeCheckpointPause(outcome.status, outcome.checkpoint),
        structuredContent: {
          ...outcome.status,
          pausedAtCheckpoint: outcome.checkpoint,
          notifyOnFinish,
        },
        isError: false,
      };
    }

    const latest = cache.getRun(started.runId) ?? started.status;
    if (isTerminalStatus(latest.status)) {
      const finalStatus = await started.promise;
      return {
        text: summarizeRun(finalStatus),
        structuredContent: finalStatus,
        isError: finalStatus.status === "failed",
      };
    }

    if (latest.status === "waiting" && latest.pendingCheckpoint) {
      const pendingEv = started.getPendingCheckpointEvent();
      if (pendingEv && !pendingEv.isDelivered()) {
        pendingEv.markDelivered();
      }
      return {
        text: summarizeCheckpointPause(latest, latest.pendingCheckpoint),
        structuredContent: {
          ...latest,
          pausedAtCheckpoint: latest.pendingCheckpoint,
          notifyOnFinish,
        },
        isError: false,
      };
    }

    return {
      text: summarizeDetachedRun(latest, notifyOnFinish),
      structuredContent: {
        ...latest,
        background: true,
        notifyOnFinish,
      },
      isError: false,
    };
  };

  const runWorkflowTool = defineAgentTool({
    name: "run_dynamic_workflow",
    title: "Run Dynamic Workflow",
    description:
      "Execute a TypeScript multi-agent dynamic workflow in Paseo with parallel subagents, SQLite zero-token step caching, deterministic world.run() / scoped zx() command gates, and optional Git worktree isolation. Waits up to waitMs (default 30s) for quick runs; longer workflows automatically continue in the background without timing out and notify this agent upon completion. Use proactively for long-horizon multi-stage tasks (3+ phases), parallel fan-out across 4+ files/modules, independent author-vs-reviewer verification, or iterative build/test-gated repair loops. Do NOT use for quick questions, small 1-3 file edits, or zero-subagent shell/ops scripts; bash and shell scripts are disabled inside workflows.",
    input: z
      .object({
        title: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .optional()
          .describe("Short human-readable title shown on the Paseo timeline card."),
        script: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Inline TypeScript workflow body using phase(), agent().ask<T>(), parent.ask<T>(), world.run(), scoped zx(async ({ $, cd, YAML, fetch, retry, sleep, fs }) => ...), files.glob/grep/read/write(), fetch(), report(), artifact.markdown(), and return. Bash and shell scripts are forbidden."
          ),
        path: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Workspace-relative path to a TypeScript workflow file (e.g. .paseo/audit.ts)."),
        maxConcurrency: z
          .number()
          .int()
          .min(1)
          .max(16)
          .optional()
          .describe("Maximum concurrent subagent asks (defaults to plugin setting, usually 4)."),
        subagentModel: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe(
            "Default provider/model for subagents (e.g. codex/gpt-6.1-sol). Validated against Paseo's live provider catalog before running; if omitted or bare, resolves from the parent agent's model or the provider's default model. If invalid, retry the same runId via retry_dynamic_workflow_agent with a corrected subagentModel."
          ),
        waitMs: z
          .number()
          .int()
          .min(0)
          .max(MAX_TOOL_WAIT_MS)
          .optional()
          .describe(
            "Milliseconds to wait inline before detaching to the background (0-120000, default 30000). Set 0 to launch in the background immediately."
          ),
        notifyOnFinish: z
          .boolean()
          .optional()
          .describe(
            "When detached to the background, send a completion summary message back to this agent once the workflow finishes (default true)."
          ),
      })
      .strict()
      .refine((v) => Boolean(v.script?.trim() || v.path?.trim()), {
        message: "Provide either an inline `script` or a file `path`.",
      }),
    async execute(input, { agent, paseo, signal }) {
      if (signal.aborted) {
        return { isError: true, text: "Workflow launch cancelled before start." };
      }

      const settings = getSettings();
      const maxConcurrency = input.maxConcurrency ?? settings.defaultMaxConcurrency;
      const subagentModel =
        input.subagentModel ||
        (settings.defaultSubagentModel.trim() || undefined);
      const waitMs = input.waitMs ?? DEFAULT_TOOL_WAIT_MS;
      const notifyOnFinish = input.notifyOnFinish ?? true;

      const started = runner.start(
        {
          title: input.title,
          script: input.script,
          path: input.path,
          cwd: agent.cwd,
          workspaceId: agent.workspaceId ?? undefined,
          parentAgentId: agent.id,
          defaultProvider: agent.provider,
          maxConcurrency,
          subagentModel,
        },
        paseo
      );

      return await resolveToolRun({
        started,
        waitMs,
        notifyOnFinish,
        parentAgentId: agent.id,
        paseo,
        signal,
      });
    },
  });

  const getStatusTool = defineAgentTool({
    name: "get_dynamic_workflow_status",
    title: "Get Dynamic Workflow Status",
    description:
      "Read the status, phases, workers, gate results, and cache metrics for a specific dynamic workflow runId, or list recent runs if runId is omitted.",
    input: z
      .object({
        runId: z.string().trim().min(1).optional().describe("Workflow run ID to inspect."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Maximum recent runs to list when runId is omitted (default 10)."),
      })
      .strict(),
    execute(input) {
      if (input.runId) {
        const run = cache.getRun(input.runId);
        if (!run) {
          return {
            isError: true,
            text: `Workflow run '${input.runId}' was not found.`,
          };
        }
        return {
          text: summarizeRun(run),
          structuredContent: run,
        };
      }

      const runs = cache.listRuns(input.limit ?? 10);
      if (runs.length === 0) {
        return {
          text: "No dynamic workflow runs recorded yet.",
          structuredContent: { runs: [] },
        };
      }
      const lines = runs.map(
        (r) =>
          `- ${r.runId} [${r.status}] ${r.title ?? r.currentPhase ?? "Workflow"} (${r.cachedStepsCount} cached / ${r.liveStepsCount} live)`
      );
      return {
        text: lines.join("\n"),
        structuredContent: { runs },
      };
    },
  });

  const cancelWorkflowTool = defineAgentTool({
    name: "cancel_dynamic_workflow",
    title: "Cancel Dynamic Workflow",
    description: "Cancel a currently running dynamic workflow by its runId.",
    input: z
      .object({
        runId: z.string().trim().min(1).describe("Workflow run ID to cancel."),
      })
      .strict(),
    async execute({ runId }) {
      const result = await runner.cancel(runId);
      return {
        text: result.success
          ? `Cancelled workflow run '${runId}'.`
          : `Could not cancel workflow run '${runId}'.`,
        structuredContent: result,
      };
    },
  });

  const retryWorkflowAgentTool = defineAgentTool({
    name: "retry_dynamic_workflow_agent",
    title: "Retry Dynamic Workflow Agent",
    description:
      "Retry an existing workflow run in place (preserving its script and replaying cached completed steps at 0 tokens). Supports overriding subagentModel (for the run default, or for agentName when agentName is set) and/or agentModels (per-agent provider/model overrides) so model failures can be fixed without creating a new workflow. Detaches to the background after waitMs (default 30s) and notifies this agent upon completion.",
    input: z
      .object({
        runId: z.string().trim().min(1).describe("Workflow run ID to retry."),
        agentName: z
          .string()
          .trim()
          .optional()
          .describe("Specific subagent name whose cache should be invalidated before re-running."),
        subagentModel: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe(
            "New provider/model to use on retry (validated against Paseo's live catalog). When agentName is omitted, updates the run's default subagentModel; when agentName is set, overrides that agent's model (even if hardcoded in the script)."
          ),
        agentModels: z
          .record(z.string().trim().min(1), z.string().trim().min(1))
          .optional()
          .describe(
            "Per-agent provider/model overrides (e.g. { reviewer: 'codex/gpt-6.2-sol' }). Invalidates cached steps for those agents and overrides any hardcoded model in the script."
          ),
        waitMs: z
          .number()
          .int()
          .min(0)
          .max(MAX_TOOL_WAIT_MS)
          .optional()
          .describe(
            "Milliseconds to wait inline before detaching to the background (0-120000, default 30000)."
          ),
        notifyOnFinish: z
          .boolean()
          .optional()
          .describe(
            "When detached to the background, send a completion summary message back to this agent once the retry finishes (default true)."
          ),
      })
      .strict(),
    async execute(
      { runId, agentName, subagentModel, agentModels, waitMs, notifyOnFinish },
      { agent, paseo, signal }
    ) {
      if (signal.aborted) {
        return { isError: true, text: "Retry cancelled before start." };
      }
      let started: WorkflowStartHandle;
      try {
        started = runner.startRetryAgent(runId, agentName ?? "", paseo, {
          subagentModel,
          agentModels,
        });
      } catch (err: unknown) {
        return {
          isError: true,
          text: err instanceof Error ? err.message : String(err),
        };
      }
      return await resolveToolRun({
        started,
        waitMs: waitMs ?? DEFAULT_TOOL_WAIT_MS,
        notifyOnFinish: notifyOnFinish ?? true,
        parentAgentId: agent.id,
        paseo,
        signal,
      });
    },
  });

  const respondWorkflowTool = defineAgentTool({
    name: "respond_dynamic_workflow",
    title: "Respond to Dynamic Workflow Checkpoint",
    description:
      "Respond to a dynamic workflow paused at parent.ask(). Supports action: 'resume' (return structured response to continue or trigger redo loop), 'inject' (execute a temporary TypeScript step reusing live subagents, then optionally recheck at the checkpoint), 'replace' (rewrite the remaining workflow after this checkpoint reusing live subagents without replaying earlier side effects), or 'abort' (stop cleanly). Waits up to waitMs (default 30s) before detaching to the background.",
    input: z
      .object({
        runId: z
          .string()
          .trim()
          .min(1)
          .describe("Workflow run ID waiting at a checkpoint."),
        checkpointId: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe(
            "Active checkpoint ID (e.g. cp-1). Optional when replying to the run's current checkpoint; validated when provided."
          ),
        action: WorkflowCheckpointActionSchema.optional()
          .default("resume")
          .describe(
            "Checkpoint action: 'resume' (default), 'inject', 'replace', or 'abort'."
          ),
        response: z
          .unknown()
          .optional()
          .describe(
            "JSON-serializable decision/feedback value returned by parent.ask() for 'resume' (or for 'inject' when recheck is false)."
          ),
        script: z
          .string()
          .min(1)
          .optional()
          .describe(
            "TypeScript snippet to run for action 'inject' (temporary step before re-checking) or 'replace' (new remaining workflow body). Access checkpoint data via the `checkpoint` global and reuse live subagents via `agent(name)`."
          ),
        recheck: z
          .boolean()
          .optional()
          .describe(
            "For action 'inject' only: whether to pause again at this checkpoint after the injected script finishes (default true). Set false to immediately continue the original script."
          ),
        reason: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Optional cancellation reason for action 'abort'."),
        waitMs: z
          .number()
          .int()
          .min(0)
          .max(MAX_TOOL_WAIT_MS)
          .optional()
          .describe(
            "Milliseconds to wait inline before detaching to the background (0-120000, default 30000)."
          ),
        notifyOnFinish: z
          .boolean()
          .optional()
          .describe(
            "When detached to the background, notify this agent on the next checkpoint or upon completion (default true)."
          ),
      })
      .strict()
      .refine(
        (v) =>
          (v.action !== "inject" && v.action !== "replace") ||
          Boolean(v.script?.trim()),
        {
          message:
            "Provide a non-empty `script` when `action` is 'inject' or 'replace'.",
        }
      ),
    async execute(
      {
        runId,
        checkpointId,
        action,
        response,
        script,
        recheck,
        reason,
        waitMs,
        notifyOnFinish,
      },
      { agent, paseo, signal }
    ) {
      if (signal.aborted) {
        return { isError: true, text: "Checkpoint response cancelled before delivery." };
      }

      let resumed: WorkflowStartHandle;
      try {
        resumed = await runner.respondCheckpoint({
          runId,
          checkpointId,
          action,
          response,
          script,
          recheck,
          reason,
        });
      } catch (err: unknown) {
        return {
          isError: true,
          text: err instanceof Error ? err.message : String(err),
        };
      }

      return await resolveToolRun({
        started: resumed,
        waitMs: waitMs ?? DEFAULT_TOOL_WAIT_MS,
        notifyOnFinish: notifyOnFinish ?? true,
        parentAgentId: agent.id,
        paseo,
        signal,
      });
    },
  });

  return [
    runWorkflowTool,
    getStatusTool,
    cancelWorkflowTool,
    retryWorkflowAgentTool,
    respondWorkflowTool,
  ];
}
