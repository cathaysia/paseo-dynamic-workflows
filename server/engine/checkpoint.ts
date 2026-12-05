import type vm from "node:vm";
import type {
  WorkflowCheckpoint,
  WorkflowCheckpointAction,
  WorkflowRunStatus,
} from "../../shared/types.ts";
import { unrefTimer } from "../timers.ts";
import type { CheckpointSnapshot } from "./types.ts";

export class WorkflowSupersededError extends Error {
  constructor() {
    super("Workflow execution superseded by replacement script");
    this.name = "WorkflowSupersededError";
  }
}

export interface WorkflowCheckpointEvent {
  runId: string;
  checkpoint: WorkflowCheckpoint;
  status: WorkflowRunStatus;
  markDelivered: () => void;
  isDelivered: () => boolean;
}

export interface RespondCheckpointInput {
  runId: string;
  checkpointId?: string;
  action?: WorkflowCheckpointAction;
  response?: unknown;
  script?: string;
  recheck?: boolean;
  reason?: string;
}

export type CheckpointResolution =
  | {
      action: "resume";
      response: unknown;
    }
  | {
      action: "inject";
      compiledScript: vm.Script;
      source: string;
      recheck: boolean;
      response: unknown;
    }
  | {
      action: "replace";
      compiledScript: vm.Script;
      source: string;
      checkpoint: CheckpointSnapshot;
    }
  | {
      action: "abort";
      reason: string;
    };

interface PendingCheckpointSlot {
  checkpoint: WorkflowCheckpoint;
  event: WorkflowCheckpointEvent;
  resolve: (resolution: CheckpointResolution) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
  onBeforeResolve: (
    checkpoint: WorkflowCheckpoint,
    resolution: CheckpointResolution
  ) => void;
}

export interface PauseCheckpointParams {
  runId: string;
  phase?: string;
  title?: string;
  prompt: string;
  state?: unknown;
  timeoutMs?: number;
  signal: AbortSignal;
  isActive: () => boolean;
  onEnter: (checkpoint: WorkflowCheckpoint) => WorkflowRunStatus;
  onBeforeResolve: (
    checkpoint: WorkflowCheckpoint,
    resolution: CheckpointResolution
  ) => void;
  onAbortOrTimeout: (checkpoint: WorkflowCheckpoint, err: Error) => void;
}

function formatDurationMs(ms: number): string {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return `${mins}m ${secs}s`;
}

export function mergeCheckpointState(
  baseState: unknown,
  patch: Record<string, unknown>
): Record<string, unknown> {
  if (baseState && typeof baseState === "object" && !Array.isArray(baseState)) {
    return { ...(baseState as Record<string, unknown>), ...patch };
  }
  if (baseState === undefined) {
    return { ...patch };
  }
  return { previousState: baseState, ...patch };
}

export function formatInjectOutcomePrompt(
  originalPrompt: string,
  outcome: { ok: true; result: unknown } | { ok: false; error: string }
): string {
  if (outcome.ok) {
    let rendered: string;
    if (outcome.result === undefined) {
      rendered = "(no return value)";
    } else if (typeof outcome.result === "string") {
      rendered = outcome.result;
    } else {
      try {
        rendered = JSON.stringify(outcome.result, null, 2);
      } catch {
        rendered = String(outcome.result);
      }
    }
    const clipped =
      rendered.length > 3000 ? `${rendered.slice(0, 3000)}…` : rendered;
    return [
      originalPrompt,
      "",
      "[Injected step completed]",
      `Result: ${clipped}`,
      "Review the updated state and respond with resume, inject, replace, or abort.",
    ].join("\n");
  }

  return [
    originalPrompt,
    "",
    "[Injected step failed]",
    `Error: ${outcome.error}`,
    "The workflow remains paused at this checkpoint. Fix and inject again, replace the remaining workflow, resume, or abort.",
  ].join("\n");
}

export class CheckpointCoordinator {
  private nextSeq = 0;
  private slotLocked = false;
  private current: PendingCheckpointSlot | null = null;
  private slotWaiters: Array<() => void> = [];
  private listeners = new Set<(event: WorkflowCheckpointEvent) => void>();

  public subscribe(
    listener: (event: WorkflowCheckpointEvent) => void
  ): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public getCurrentEvent(): WorkflowCheckpointEvent | null {
    return this.current?.event ?? null;
  }

  public isPending(checkpointId?: string): boolean {
    if (!this.current) return false;
    if (!checkpointId) return true;
    return this.current.checkpoint.id === checkpointId;
  }

  private releaseSlot(): void {
    this.slotLocked = false;
    const next = this.slotWaiters.shift();
    if (next) next();
  }

  private async waitForSlot(
    signal: AbortSignal,
    isActive: () => boolean
  ): Promise<boolean> {
    while (this.slotLocked) {
      if (signal.aborted || !isActive()) {
        return false;
      }
      await new Promise<void>((resolve) => {
        const onWake = () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = () => {
          const idx = this.slotWaiters.indexOf(onWake);
          if (idx >= 0) this.slotWaiters.splice(idx, 1);
          resolve();
        };
        this.slotWaiters.push(onWake);
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }
    if (signal.aborted || !isActive()) {
      return false;
    }
    this.slotLocked = true;
    return true;
  }

  public async pause(
    params: PauseCheckpointParams
  ): Promise<{ checkpoint: WorkflowCheckpoint; resolution: CheckpointResolution }> {
    let ownsSlot = false;
    if (!this.slotLocked) {
      this.slotLocked = true;
      ownsSlot = true;
    } else {
      ownsSlot = await this.waitForSlot(params.signal, params.isActive);
    }

    if (!params.isActive()) {
      if (ownsSlot) this.releaseSlot();
      throw new WorkflowSupersededError();
    }
    if (params.signal.aborted) {
      if (ownsSlot) this.releaseSlot();
      const reason =
        params.signal.reason instanceof Error
          ? params.signal.reason
          : new Error("Workflow cancelled by user");
      throw reason;
    }

    const checkpoint: WorkflowCheckpoint = {
      id: `cp-${++this.nextSeq}`,
      phase: params.phase,
      title: params.title?.trim() || params.phase,
      prompt: params.prompt,
      state: params.state,
      createdAt: Date.now(),
    };

    let statusSnapshot: WorkflowRunStatus;
    try {
      statusSnapshot = params.onEnter(checkpoint);
    } catch (err) {
      this.releaseSlot();
      throw err;
    }

    let delivered = false;
    const event: WorkflowCheckpointEvent = {
      runId: params.runId,
      checkpoint,
      status: statusSnapshot,
      markDelivered: () => {
        delivered = true;
      },
      isDelivered: () => delivered,
    };

    const resolution = await new Promise<CheckpointResolution>(
      (resolve, reject) => {
        let settled = false;
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

        const cleanup = () => {
          if (timeoutTimer) {
            clearTimeout(timeoutTimer);
            timeoutTimer = undefined;
          }
          params.signal.removeEventListener("abort", onAbort);
        };

        const finishReject = (err: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (this.current?.checkpoint.id === checkpoint.id) {
            this.current = null;
          }
          params.onAbortOrTimeout(checkpoint, err);
          this.releaseSlot();
          reject(err);
        };

        const finishResolve = (res: CheckpointResolution) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(res);
        };

        const onAbort = () => {
          const err = !params.isActive()
            ? new WorkflowSupersededError()
            : params.signal.reason instanceof Error
              ? params.signal.reason
              : new Error("Workflow cancelled by user");
          finishReject(err);
        };

        if (
          typeof params.timeoutMs === "number" &&
          Number.isFinite(params.timeoutMs) &&
          params.timeoutMs > 0
        ) {
          timeoutTimer = setTimeout(() => {
            finishReject(
              new Error(
                `Checkpoint '${checkpoint.id}' timed out after ${formatDurationMs(params.timeoutMs!)}`
              )
            );
          }, params.timeoutMs);
          unrefTimer(timeoutTimer);
        }

        params.signal.addEventListener("abort", onAbort, { once: true });

        this.current = {
          checkpoint,
          event,
          resolve: finishResolve,
          reject: finishReject,
          cleanup,
          onBeforeResolve: params.onBeforeResolve,
        };

        for (const listener of [...this.listeners]) {
          try {
            listener(event);
          } catch {
            // Isolate listener errors from workflow execution.
          }
        }
      }
    );

    return { checkpoint, resolution };
  }

  private buildResolution(
    slot: PendingCheckpointSlot,
    input: RespondCheckpointInput,
    compileScript: (source: string) => vm.Script
  ): CheckpointResolution {
    const action: WorkflowCheckpointAction = input.action ?? "resume";
    switch (action) {
      case "resume":
        return { action: "resume", response: input.response };
      case "inject": {
        const source = input.script?.trim() ?? "";
        if (!source) {
          throw new Error(
            "Checkpoint action 'inject' requires a non-empty TypeScript 'script'."
          );
        }
        return {
          action: "inject",
          compiledScript: compileScript(source),
          source,
          recheck: input.recheck ?? true,
          response: input.response,
        };
      }
      case "replace": {
        const source = input.script?.trim() ?? "";
        if (!source) {
          throw new Error(
            "Checkpoint action 'replace' requires a non-empty TypeScript 'script'."
          );
        }
        return {
          action: "replace",
          compiledScript: compileScript(source),
          source,
          checkpoint: {
            id: slot.checkpoint.id,
            title: slot.checkpoint.title,
            phase: slot.checkpoint.phase,
            prompt: slot.checkpoint.prompt,
            state: slot.checkpoint.state,
            createdAt: slot.checkpoint.createdAt,
          },
        };
      }
      case "abort":
        return {
          action: "abort",
          reason: input.reason?.trim() || "Workflow aborted at checkpoint",
        };
    }
  }

  public respond(
    input: RespondCheckpointInput,
    compileScript: (source: string) => vm.Script
  ): { checkpoint: WorkflowCheckpoint; resolution: CheckpointResolution } {
    const slot = this.current;
    if (!slot) {
      throw new Error(
        `Workflow run '${input.runId}' is not waiting at a checkpoint.`
      );
    }

    const requestedId = input.checkpointId?.trim();
    if (requestedId && requestedId !== slot.checkpoint.id) {
      throw new Error(
        `Checkpoint '${requestedId}' does not match active checkpoint '${slot.checkpoint.id}' on run '${input.runId}'.`
      );
    }

    const resolution = this.buildResolution(slot, input, compileScript);

    // Clear the slot synchronously before onBeforeResolve so concurrent responses cannot double-resolve
    // and replacement aborts do not re-enter this slot's abort listener.
    this.current = null;
    slot.cleanup();
    slot.onBeforeResolve(slot.checkpoint, resolution);
    this.releaseSlot();
    slot.resolve(resolution);

    return {
      checkpoint: slot.checkpoint,
      resolution,
    };
  }

  public cancelAll(err: Error): void {
    const slot = this.current;
    this.current = null;
    this.slotLocked = false;
    if (slot) {
      slot.reject(err);
    }
    const waiters = this.slotWaiters.splice(0, this.slotWaiters.length);
    for (const wake of waiters) {
      wake();
    }
  }
}
