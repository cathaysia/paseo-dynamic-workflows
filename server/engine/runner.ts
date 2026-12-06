import type { PaseoAgentHandle, PaseoApi } from "@getpaseo/client";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import * as nodeModule from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import vm from "node:vm";
import { unrefTimer } from "../timers.ts";
import type {
  WorkflowPhase,
  WorkflowRunInput,
  WorkflowRunStatus,
  WorkflowWorkerItem,
} from "../../shared/types.ts";
import {
  SUBAGENT_NO_RECURSION_PROMPT,
  WORKFLOW_ROLE_LABEL,
  WORKFLOW_SUBAGENT_ROLE,
} from "../prompt.ts";
import { WorkflowCache } from "./cache.ts";
import {
  CheckpointCoordinator,
  WorkflowSupersededError,
  formatInjectOutcomePrompt,
  mergeCheckpointState,
  type RespondCheckpointInput,
  type WorkflowCheckpointEvent,
} from "./checkpoint.ts";
import { assertWorldRunAllowed } from "./guardrails.ts";
import {
  EXTERNALLY_RESOLVED_ANSWER,
  PermissionResolutionError,
  buildPermissionPrompt,
  isAlreadyResolvedError,
  isExternallyResolvedAnswer,
  parsePermissionDecision,
  readPendingPermissions,
  watchExternalPermissionResolution,
} from "./permission.ts";
import { ConcurrencyLimiter } from "./limiter.ts";
import {
  ModelValidationError,
  WorkflowModelResolver,
  combineProviderAndModel,
  isLikelyModelError,
} from "./model-resolver.ts";
import { WorkflowTimelineSync, toTimelineData } from "./timeline-sync.ts";

export { toTimelineData };
export type {
  RespondCheckpointInput,
  WorkflowCheckpointEvent,
} from "./checkpoint.ts";
import type {
  AgentConfig,
  AgentInstance,
  ArtifactContext,
  AskOptions,
  CheckpointSnapshot,
  FilesContext,
  ParentAskOptions,
  ParentContext,
  PhaseScopeContext,
  WorldContext,
  WorldRunOptions,
  WorldRunResult,
  ZxRunner,
} from "./types.ts";
import {
  createCancellableFetch,
  createCancellableSleep,
  createZxRunner,
} from "./zx-scope.ts";

const execFileAsync = promisify(execFile);
const WORLD_RUN_MAX_BUFFER = 10 * 1024 * 1024;

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    if (process.platform !== "win32") {
      process.kill(-child.pid, signal);
      return;
    }
  } catch {
    // Fall back to direct child kill when process group already exited.
  }
  try {
    child.kill(signal);
  } catch {
    // Ignore already-exited child.
  }
}

/**
 * Default `agent.ask` timeout: effectively disabled. The host client falls back
 * to a 10-minute wait when none is given, so pass the largest delay that
 * `setTimeout` accepts (~24.8 days). Explicit `timeoutMs` values still apply.
 */
const NO_AGENT_TIMEOUT_MS = 2_147_483_647;
/** How long a subagent permission checkpoint waits for the initiator before failing the step. */
const PERMISSION_CHECKPOINT_TIMEOUT_MS = 30 * 60 * 1000;

async function execCommandWithOptions(
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    input?: string;
    signal: AbortSignal;
  }
): Promise<WorldRunResult & { aborted: boolean }> {
  if (options.signal.aborted) {
    return {
      exitCode: 130,
      stdout: "",
      stderr: "Workflow cancelled by user",
      aborted: true,
    };
  }

  return await new Promise((resolveRun) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let overflowed = false;
    let aborted = false;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

    const terminate = () => {
      killProcessGroup(child, "SIGTERM");
      if (!forceKillTimer) {
        forceKillTimer = setTimeout(() => {
          killProcessGroup(child, "SIGKILL");
        }, 1_500);
        unrefTimer(forceKillTimer);
      }
    };

    const finish = (exitCode: number, extraError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      options.signal.removeEventListener("abort", onAbort);

      const outText = Buffer.concat(stdoutChunks).toString("utf-8");
      const rawErrText = Buffer.concat(stderrChunks).toString("utf-8");
      const errText = rawErrText || extraError || "";
      resolveRun({ exitCode, stdout: outText, stderr: errText, aborted });
    };

    const onAbort = () => {
      aborted = true;
      terminate();
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, options.timeoutMs);
    unrefTimer(timeoutTimer);

    options.signal.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (overflowed) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > WORLD_RUN_MAX_BUFFER) {
        overflowed = true;
        terminate();
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (overflowed) return;
      stderrBytes += chunk.length;
      if (stderrBytes > WORLD_RUN_MAX_BUFFER) {
        overflowed = true;
        terminate();
        return;
      }
      stderrChunks.push(chunk);
    });

    child.stdin?.on("error", () => {
      // Ignore EPIPE when child exits before consuming stdin.
    });
    if (options.input !== undefined) {
      child.stdin?.end(options.input);
    } else {
      child.stdin?.end();
    }

    child.on("error", (err) => {
      finish(1, err.message || String(err));
    });

    child.on("close", (code) => {
      if (aborted) {
        finish(130, "Workflow cancelled by user");
        return;
      }
      if (overflowed) {
        finish(1, `Command output exceeded maxBuffer (${WORLD_RUN_MAX_BUFFER} bytes).`);
        return;
      }
      if (timedOut) {
        finish(
          124,
          `Command '${command}' timed out after ${formatDuration(options.timeoutMs)}.`
        );
        return;
      }
      finish(typeof code === "number" ? code : 1);
    });
  });
}

export function transpileWorkflowScript(source: string): string {
  const wrapped = `(async () => {\n${source}\n})()`;
  const stripFn = (
    nodeModule as unknown as {
      stripTypeScriptTypes?: (code: string, options?: { mode?: string }) => string;
    }
  ).stripTypeScriptTypes;
  if (typeof stripFn === "function") {
    return stripFn(wrapped, { mode: "transform" });
  }
  return wrapped;
}

function compileWorkflowScript(source: string): vm.Script {
  return new vm.Script(transpileWorkflowScript(source));
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return `${mins}m ${secs}s`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function normalizeVmValue<T>(value: T): T {
  if (value === undefined || value === null || typeof value !== "object") {
    return value;
  }
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    return value;
  }
}

function summarizeSnippet(value: unknown, maxLen = 140): string {
  if (value === undefined || value === null) return "";
  const raw =
    typeof value === "string"
      ? value
      : (() => {
          try {
            return JSON.stringify(value);
          } catch {
            return String(value);
          }
        })();
  const compact = raw.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, maxLen - 1)}…`;
}

function tailOutput(text: string, maxLen = 1200): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  if (trimmed.length <= maxLen) return trimmed;
  return trimmed.slice(trimmed.length - maxLen);
}

function deriveTitle(input: WorkflowRunInput): string | undefined {
  if (input.title?.trim()) return input.title.trim();
  if (input.path?.trim()) {
    const file = basename(input.path.trim()).replace(/\.[^.]+$/, "");
    if (file) return file;
  }
  return undefined;
}

function sanitizeBranchSegment(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "worker"
  );
}

function mergeDependsOn(
  a?: readonly string[],
  b?: readonly string[]
): string[] | undefined {
  const merged = [...(a ?? []), ...(b ?? [])]
    .map((dep) => dep.trim())
    .filter(Boolean);
  if (merged.length === 0) return undefined;
  return [...new Set(merged)];
}

async function cleanupAgentHandle(handle: PaseoAgentHandle): Promise<void> {
  try {
    if (typeof (handle as any).kill === "function") {
      await (handle as any).kill();
    } else if (typeof handle.archive === "function") {
      await handle.archive();
    } else if (typeof handle.detach === "function") {
      await handle.detach();
    }
  } catch {
    // Best-effort cleanup of child agents.
  }
}

function cloneStatus(status: WorkflowRunStatus): WorkflowRunStatus {
  return JSON.parse(JSON.stringify(status)) as WorkflowRunStatus;
}

export interface WorkflowStartHandle {
  runId: string;
  status: WorkflowRunStatus;
  promise: Promise<WorkflowRunStatus>;
  subscribeCheckpoints: (
    listener: (event: WorkflowCheckpointEvent) => void
  ) => () => void;
  getPendingCheckpointEvent: () => WorkflowCheckpointEvent | null;
}

export interface RetryWorkflowOptions {
  subagentModel?: string;
  agentModels?: Record<string, string>;
}

interface ActiveRunState {
  agentHandles: Map<string, PaseoAgentHandle>;
  abortController: AbortController;
  execAbortController: AbortController;
  cancelled: boolean;
  cancelReason?: string;
  status: WorkflowRunStatus;
  checkpoints: CheckpointCoordinator;
  currentToken: number;
  promise: Promise<WorkflowRunStatus>;
  createStartHandle: () => WorkflowStartHandle;
}

export class WorkflowRunner {
  private cache: WorkflowCache;
  private timelineSync: WorkflowTimelineSync;
  private activeRuns = new Map<string, ActiveRunState>();

  constructor(cache?: WorkflowCache) {
    this.cache = cache || new WorkflowCache();
    this.cache.recoverInterruptedRuns();
    this.timelineSync = new WorkflowTimelineSync(
      this.cache,
      (runId) => this.activeRuns.get(runId)?.status
    );
  }

  public isRunning(runId: string): boolean {
    return this.activeRuns.has(runId);
  }

  public isCheckpointPending(runId: string, checkpointId?: string): boolean {
    const active = this.activeRuns.get(runId);
    if (!active || active.cancelled) return false;
    return active.checkpoints.isPending(checkpointId);
  }

  public getActiveHandle(runId: string): WorkflowStartHandle | null {
    return this.activeRuns.get(runId)?.createStartHandle() ?? null;
  }

  public async respondCheckpoint(
    input: RespondCheckpointInput
  ): Promise<WorkflowStartHandle> {
    const active = this.activeRuns.get(input.runId);
    if (!active) {
      throw new Error(
        `Workflow run '${input.runId}' is not active or is not waiting at a checkpoint.`
      );
    }

    const { resolution } = active.checkpoints.respond(
      input,
      compileWorkflowScript
    );

    if (resolution.action === "abort") {
      for (const handle of active.agentHandles.values()) {
        await cleanupAgentHandle(handle);
      }
      await active.promise.catch(() => {});
    }

    return active.createStartHandle();
  }

  public promoteFoldedTimelineCards(
    agentId: string,
    paseo: PaseoApi,
    options?: { turnId?: string | null }
  ): Promise<number> {
    return this.timelineSync.promoteFoldedCardsAfterTurn(
      agentId,
      paseo,
      options
    );
  }

  public forgetRun(runId: string): void {
    this.timelineSync.forgetRun(runId);
  }

  public async cancel(runId: string): Promise<{ success: boolean }> {
    const active = this.activeRuns.get(runId);
    if (active) {
      const reason = "Workflow cancelled by user";
      active.cancelled = true;
      active.cancelReason = reason;
      active.abortController.abort(new Error(reason));
      active.checkpoints.cancelAll(new Error(reason));
      active.status.pendingCheckpoint = undefined;
      active.status.status = "cancelled";
      active.status.error = reason;
      active.status.completedAt = Date.now();
      for (const handle of active.agentHandles.values()) {
        await cleanupAgentHandle(handle);
      }
      this.activeRuns.delete(runId);
    }
    const current = this.cache.getRun(runId);
    if (current) {
      current.status = "cancelled";
      current.pendingCheckpoint = undefined;
      current.error = current.error || "Workflow cancelled by user";
      current.completedAt = current.completedAt ?? Date.now();
      this.cache.saveRun(current);
    }
    return { success: true };
  }

  public startRetryAgent(
    runId: string,
    agentName: string,
    paseo: PaseoApi,
    options?: RetryWorkflowOptions
  ): WorkflowStartHandle {
    if (this.activeRuns.has(runId)) {
      throw new Error(`Cannot retry: workflow run '${runId}' is already running.`);
    }
    const existingInput = this.cache.getRunInput(runId);
    if (!existingInput) {
      throw new Error(
        `Cannot retry: original input for run '${runId}' not found.`
      );
    }

    const nextInput: WorkflowRunInput = { ...existingInput };
    const nextAgentModels: Record<string, string> = {
      ...(existingInput.agentModels ?? {}),
    };
    const agentsToInvalidate = new Set<string>();

    const trimmedAgent = agentName.trim();
    if (trimmedAgent) {
      agentsToInvalidate.add(trimmedAgent);
    }

    const overrideModel = options?.subagentModel?.trim();
    if (overrideModel) {
      if (trimmedAgent) {
        nextAgentModels[trimmedAgent] = overrideModel;
      } else {
        nextInput.subagentModel = overrideModel;
      }
    }

    if (options?.agentModels) {
      for (const [name, model] of Object.entries(options.agentModels)) {
        const cleanName = name.trim();
        const cleanModel = model.trim();
        if (!cleanName || !cleanModel) continue;
        nextAgentModels[cleanName] = cleanModel;
        agentsToInvalidate.add(cleanName);
      }
    }

    if (Object.keys(nextAgentModels).length > 0) {
      nextInput.agentModels = nextAgentModels;
    }

    return this.startInternal(nextInput, paseo, runId, undefined, {
      previousInput: existingInput,
      agentsToInvalidate: [...agentsToInvalidate],
    });
  }

  public async retryAgent(
    runId: string,
    agentName: string,
    paseo: PaseoApi,
    options?: RetryWorkflowOptions
  ): Promise<WorkflowRunStatus> {
    return await this.startRetryAgent(runId, agentName, paseo, options).promise;
  }

  public async run(
    input: WorkflowRunInput,
    paseo: PaseoApi,
    existingRunId?: string,
    onStart?: (runId: string) => void
  ): Promise<WorkflowRunStatus> {
    return await this.start(input, paseo, existingRunId, onStart).promise;
  }

  public start(
    input: WorkflowRunInput,
    paseo: PaseoApi,
    existingRunId?: string,
    onStart?: (runId: string) => void
  ): WorkflowStartHandle {
    return this.startInternal(input, paseo, existingRunId, onStart);
  }

  private startInternal(
    input: WorkflowRunInput,
    paseo: PaseoApi,
    existingRunId?: string,
    onStart?: (runId: string) => void,
    retryCommit?: {
      previousInput: WorkflowRunInput;
      agentsToInvalidate: readonly string[];
    }
  ): WorkflowStartHandle {
    const runId =
      existingRunId ||
      `dwf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    onStart?.(runId);

    const limiter = new ConcurrencyLimiter(input.maxConcurrency || 4);
    const agentHandles = new Map<string, PaseoAgentHandle>();
    const agentLocks = new Map<string, Promise<void>>();
    // Per-agent ask counter so every ask() gets its own worker row instead of
    // overwriting earlier calls made by the same (reused) agent.
    const askSeqByAgent = new Map<string, number>();
    const resolvedModelByAgent = new Map<string, string>();
    // Defer overwriting persisted input_json and invalidating cached steps until
    // pre-flight model validation succeeds, so a typo on retry never corrupts state.
    let persistedInput: WorkflowRunInput = retryCommit
      ? retryCommit.previousInput
      : input;

    const phaseStorage = new AsyncLocalStorage<WorkflowPhase | undefined>();
    const scopedInFlight = new Map<WorkflowPhase, number>();
    const waitingPhases = new Set<WorkflowPhase>();
    const closedByAdvance = new Set<WorkflowPhase>();
    const failedPhases = new Set<WorkflowPhase>();
    const checkpoints = new CheckpointCoordinator();

    const status: WorkflowRunStatus = {
      runId,
      title: deriveTitle(input),
      scriptPath: input.path?.trim() || undefined,
      workspaceId: input.workspaceId?.trim() || undefined,
      parentAgentId: input.parentAgentId?.trim() || undefined,
      status: "running",
      phases: [],
      reports: [],
      artifacts: [],
      cachedStepsCount: 0,
      liveStepsCount: 0,
      startedAt: Date.now(),
    };

    const runAbortController = new AbortController();
    let runSettled = false;
    interface PendingReplacement {
      token: number;
      compiledScript: vm.Script;
      checkpoint: CheckpointSnapshot;
    }
    let pendingReplacement: PendingReplacement | null = null;
    const takePendingReplacement = (): PendingReplacement | null => {
      const next = pendingReplacement;
      pendingReplacement = null;
      return next;
    };
    let runPromise!: Promise<WorkflowRunStatus>;

    const createStartHandle = (): WorkflowStartHandle => ({
      runId,
      status: cloneStatus(status),
      promise: runPromise,
      subscribeCheckpoints: (listener) => checkpoints.subscribe(listener),
      getPendingCheckpointEvent: () => checkpoints.getCurrentEvent(),
    });

    const activeRunState: ActiveRunState = {
      agentHandles,
      abortController: runAbortController,
      execAbortController: new AbortController(),
      cancelled: false,
      status,
      checkpoints,
      currentToken: 1,
      promise: Promise.resolve(status),
      createStartHandle,
    };
    this.activeRuns.set(runId, activeRunState);

    const runWithAgentLock = async <T>(
      agentName: string,
      fn: () => Promise<T>
    ): Promise<T> => {
      const prev = agentLocks.get(agentName) ?? Promise.resolve();
      let release!: () => void;
      const current = new Promise<void>((resolve) => {
        release = resolve;
      });
      const chained = prev.catch(() => {}).then(() => current);
      agentLocks.set(agentName, chained);
      await prev.catch(() => {});
      try {
        return await fn();
      } finally {
        release();
        if (agentLocks.get(agentName) === chained) {
          agentLocks.delete(agentName);
        }
      }
    };

    const createExecAbortController = (): {
      controller: AbortController;
      detach: () => void;
    } => {
      const controller = new AbortController();
      if (runAbortController.signal.aborted) {
        controller.abort(runAbortController.signal.reason);
        return { controller, detach: () => {} };
      }
      const onRunAbort = () => controller.abort(runAbortController.signal.reason);
      runAbortController.signal.addEventListener("abort", onRunAbort, {
        once: true,
      });
      return {
        controller,
        detach: () =>
          runAbortController.signal.removeEventListener("abort", onRunAbort),
      };
    };

    const cancelReasonText = () =>
      activeRunState.cancelReason || "Workflow cancelled by user";

    const syncTimeline = () =>
      this.timelineSync.syncRun(runId, input.parentAgentId, status, paseo);

    const persistAndSync = () => {
      if (activeRunState.cancelled) {
        status.status = "cancelled";
        status.pendingCheckpoint = undefined;
        if (!status.error) {
          status.error = cancelReasonText();
        }
      }
      this.cache.saveRun(status, persistedInput);
      void syncTimeline();
    };

    const phaseHasActiveWork = (target: WorkflowPhase): boolean => {
      if (waitingPhases.has(target)) return true;
      if ((scopedInFlight.get(target) ?? 0) > 0) return true;
      if (target.workers?.some((w) => w.status === "running")) return true;
      if (target.gate?.status === "running") return true;
      return false;
    };

    const phaseHasFailure = (target: WorkflowPhase): boolean => {
      if (failedPhases.has(target)) return true;
      if (target.workers?.some((w) => w.status === "failed")) return true;
      if (target.gate?.status === "failed") return true;
      return false;
    };

    const refreshPhaseStatus = (target: WorkflowPhase, forceSettle = false) => {
      if (waitingPhases.has(target)) {
        target.status = "waiting";
        return;
      }
      if (phaseHasActiveWork(target)) {
        target.status = "running";
        return;
      }
      if (phaseHasFailure(target)) {
        target.status = "failed";
        return;
      }
      if (
        forceSettle ||
        closedByAdvance.has(target) ||
        scopedInFlight.has(target)
      ) {
        target.status = "completed";
      } else if (target.status === "waiting") {
        target.status = "running";
      }
    };

    const updateCurrentPhaseLabel = () => {
      const activePhases = status.phases.filter(
        (p) => p.status === "running" || p.status === "waiting"
      );
      if (activePhases.length === 1) {
        status.currentPhase = activePhases[0].title;
      } else if (activePhases.length > 1) {
        status.currentPhase = activePhases.map((p) => p.title).join(" + ");
      } else if (status.phases.length > 0) {
        status.currentPhase = status.phases[status.phases.length - 1].title;
      }
    };

    const settleIdlePhases = (excludePhase?: WorkflowPhase) => {
      for (const p of status.phases) {
        if (
          p !== excludePhase &&
          p.status === "running" &&
          !phaseHasActiveWork(p)
        ) {
          refreshPhaseStatus(p, true);
        }
      }
    };

    persistAndSync();

    const getOrCreatePhase = (
      title: string,
      reuseExisting: boolean
    ): WorkflowPhase => {
      if (reuseExisting) {
        const existing = status.phases.find((p) => p.title === title);
        if (existing) {
          if (!existing.workers) existing.workers = [];
          if (existing.status === "completed" || existing.status === "failed") {
            existing.rounds = (existing.rounds ?? 1) + 1;
            failedPhases.delete(existing);
          }
          existing.status = "running";
          return existing;
        }
      }
      const created: WorkflowPhase = {
        title,
        timestamp: Date.now(),
        status: "running",
        workers: [],
      };
      status.phases.push(created);
      return created;
    };

    const ensureActivePhase = (
      fallbackTitle = "Workflow Execution"
    ): WorkflowPhase => {
      const scoped = phaseStorage.getStore();
      if (scoped) {
        if (!scoped.workers) scoped.workers = [];
        return scoped;
      }
      if (status.phases.length === 0) {
        const created = getOrCreatePhase(fallbackTitle, false);
        updateCurrentPhaseLabel();
        return created;
      }
      const current = status.phases[status.phases.length - 1];
      if (!current.workers) current.workers = [];
      return current;
    };

    const upsertWorker = (
      targetPhase: WorkflowPhase,
      patch: WorkflowWorkerItem
    ) => {
      if (!targetPhase.workers) targetPhase.workers = [];
      const key = patch.id ?? patch.name;
      const existingIdx = targetPhase.workers.findIndex(
        (w) => (w.id ?? w.name) === key
      );
      if (existingIdx >= 0) {
        targetPhase.workers[existingIdx] = {
          ...targetPhase.workers[existingIdx],
          ...patch,
        };
      } else {
        targetPhase.workers.push(patch);
      }
      refreshPhaseStatus(targetPhase);
      updateCurrentPhaseLabel();
      persistAndSync();
    };

    const parseResponse = <T>(text: string): T => {
      const trimmed = text.trim();
      const jsonMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
      const jsonCandidate = jsonMatch ? jsonMatch[1].trim() : trimmed;

      try {
        return JSON.parse(jsonCandidate) as T;
      } catch {
        return trimmed as unknown as T;
      }
    };

    const modelResolver = new WorkflowModelResolver(paseo, input.cwd, runId);
    let resolvedDefaultProvider =
      input.subagentModel?.trim() ||
      input.defaultProvider?.trim() ||
      "";
    let resolvedAgentModels: Record<string, string> = {
      ...(input.agentModels ?? {}),
    };
    let inheritedDefaultError: ModelValidationError | null = null;

    const isTokenActive = (token: number) =>
      !activeRunState.cancelled && token === activeRunState.currentToken;

    const assertTokenActive = (token: number) => {
      if (activeRunState.cancelled) {
        throw new Error(cancelReasonText());
      }
      if (token !== activeRunState.currentToken) {
        throw new WorkflowSupersededError();
      }
    };

    const createAgentInPhase = (
      token: number,
      execSignal: AbortSignal,
      boundPhase?: WorkflowPhase
    ) => (
      name?: string,
      configOrSystem?: string | AgentConfig
    ): AgentInstance => {
      const agentName =
        name || `agent-${Math.random().toString(36).slice(2, 7)}`;
      const config: AgentConfig =
        typeof configOrSystem === "string"
          ? { system: configOrSystem }
          : configOrSystem || {};

      const configuredSpec = combineProviderAndModel(
        config.provider,
        config.model
      );
      const branchName =
        config.isolation === "worktree"
          ? `wf-${sanitizeBranchSegment(runId)}-${sanitizeBranchSegment(agentName)}`
          : undefined;
      const workflowCache = this.cache;

      return {
        name: agentName,
        ask: async <T = string>(
          prompt: string,
          options?: AskOptions
        ): Promise<T> => {
          assertTokenActive(token);

          const currentPhase = boundPhase ?? ensureActivePhase();
          const dependsOn = mergeDependsOn(config.dependsOn, options?.dependsOn);
          const askSeq = (askSeqByAgent.get(agentName) ?? 0) + 1;
          askSeqByAgent.set(agentName, askSeq);
          // First ask keeps the bare agent name (stable for dependsOn and
          // retry); later asks are suffixed so loop iterations stay visible.
          const workerId = askSeq === 1 ? agentName : `${agentName}#${askSeq}`;
          const useCache = (options?.cache ?? config.cache) !== false;

          const overrideFromRetry = resolvedAgentModels[agentName];
          let provider =
            resolvedModelByAgent.get(agentName) ||
            overrideFromRetry ||
            configuredSpec ||
            resolvedDefaultProvider;

          if (useCache) {
            const cached = workflowCache.getCachedStep(agentName, prompt);
            if (cached !== null) {
              status.cachedStepsCount++;
              upsertWorker(currentPhase, {
                id: workerId,
                name: agentName,
                model: provider,
                status: "cached",
                duration: "0t (cached)",
                dependsOn,
                worktree: branchName,
                outputSnippet: summarizeSnippet(cached.value),
              });
              return cached.value as T;
            }
          }

          status.liveStepsCount++;
          upsertWorker(currentPhase, {
            id: workerId,
            name: agentName,
            model: provider,
            status: "running",
            duration: "running",
            dependsOn,
            worktree: branchName,
            outputSnippet: summarizeSnippet(prompt, 90),
          });

          const startedMs = Date.now();
          const timeoutMs =
            typeof options?.timeoutMs === "number" &&
            Number.isFinite(options.timeoutMs) &&
            options.timeoutMs > 0
              ? options.timeoutMs
              : NO_AGENT_TIMEOUT_MS;
          const retries =
            typeof options?.retries === "number" &&
            Number.isInteger(options.retries) &&
            options.retries > 0
              ? options.retries
              : 0;

          return await runWithAgentLock(agentName, () =>
            limiter.run(async () => {
              const failWorker = (err: unknown) => {
                if (token !== activeRunState.currentToken) return;
                upsertWorker(currentPhase, {
                  id: workerId,
                  name: agentName,
                  model: provider,
                  status: "failed",
                  duration: formatDuration(Date.now() - startedMs),
                  dependsOn,
                  worktree: branchName,
                  outputSnippet: summarizeSnippet(
                    err instanceof Error ? err.message : String(err)
                  ),
                });
              };

              if (activeRunState.cancelled) {
                const cancelErr = new Error(cancelReasonText());
                failWorker(cancelErr);
                throw cancelErr;
              }
              if (token !== activeRunState.currentToken) {
                throw new WorkflowSupersededError();
              }

              let lastErr: unknown = null;

              for (let attempt = 0; attempt <= retries; attempt++) {
                if (activeRunState.cancelled) {
                  const cancelErr = new Error(cancelReasonText());
                  failWorker(cancelErr);
                  throw cancelErr;
                }
                if (token !== activeRunState.currentToken) {
                  throw new WorkflowSupersededError();
                }

                let retryable = true;
                try {
                  let handle = agentHandles.get(agentName);

                  if (!handle) {
                    if (overrideFromRetry) {
                      provider = overrideFromRetry;
                    } else if (configuredSpec) {
                      provider = await modelResolver.resolveModelSpec(
                        configuredSpec,
                        {
                          agentName,
                          parentAgentId: input.parentAgentId,
                          strict: true,
                        }
                      );
                    } else if (inheritedDefaultError) {
                      throw inheritedDefaultError;
                    } else {
                      provider = resolvedDefaultProvider;
                    }

                    const systemPrompt = [
                      config.system,
                      SUBAGENT_NO_RECURSION_PROMPT,
                    ]
                      .filter(Boolean)
                      .join("\n\n");
                    let created: PaseoAgentHandle;
                    try {
                      created = await paseo.agents.create({
                        config: {
                          provider,
                          systemPrompt,
                        },
                        cwd: input.cwd,
                        parent: input.parentAgentId,
                        title: `[WF] ${agentName}`,
                        prompt,
                        labels: {
                          [WORKFLOW_ROLE_LABEL]: WORKFLOW_SUBAGENT_ROLE,
                          "paseo-dynamic-workflows/run-id": runId,
                        },
                        metadata: {
                          "paseo-dynamic-workflows": {
                            isSubagent: true,
                            runId,
                            agentName,
                          },
                        },
                        worktree: branchName
                          ? { mode: "branch-off", newBranch: branchName }
                          : undefined,
                      });
                    } catch (createErr: unknown) {
                      if (isLikelyModelError(createErr)) {
                        retryable = false;
                        const rawMsg =
                          createErr instanceof Error
                            ? createErr.message
                            : String(createErr);
                        const retryTargetAgent =
                          overrideFromRetry || configuredSpec
                            ? agentName
                            : undefined;
                        throw await modelResolver.formatModelErrorWithSuggestions(
                          `Failed to create subagent '${agentName}' with model '${provider}': ${rawMsg}.`,
                          {
                            requestedModel: provider,
                            agentName: retryTargetAgent,
                            preferredProvider: provider.includes("/")
                              ? provider.slice(0, provider.indexOf("/"))
                              : provider,
                          }
                        );
                      }
                      throw createErr;
                    }
                    if (activeRunState.cancelled) {
                      await cleanupAgentHandle(created);
                      retryable = false;
                      throw new Error(cancelReasonText());
                    }
                    handle = created;
                    agentHandles.set(agentName, handle);
                    resolvedModelByAgent.set(agentName, provider);
                  } else {
                    provider = resolvedModelByAgent.get(agentName) ?? provider;
                    await handle.send(prompt);
                  }

                  if (activeRunState.cancelled) {
                    retryable = false;
                    throw new Error(cancelReasonText());
                  }
                  if (token !== activeRunState.currentToken) {
                    throw new WorkflowSupersededError();
                  }

                  let turnResult = await handle.waitForFinish(timeoutMs);

                  // With an initiator to ask, a permission request pauses at a
                  // checkpoint instead of failing: the subagent keeps its
                  // session and resumes with the initiator's decision.
                  while (
                    turnResult.status === "permission" &&
                    input.parentAgentId
                  ) {
                    const pending = readPendingPermissions(
                      turnResult.final?.pendingPermissions
                    );
                    if (pending.length === 0) break;
                    // A decision may also be made outside the workflow (e.g. in
                    // the Paseo UI). Close our checkpoint when that happens
                    // instead of waiting for an answer nobody needs any more.
                    const externallyResolved = new Set<string>();
                    const closeCheckpointFor = (requestId: string) => {
                      const ev = checkpoints.getCurrentEvent();
                      const state = ev?.checkpoint.state as
                        | { agent?: string; request?: { id?: string } }
                        | undefined;
                      if (
                        !ev ||
                        state?.agent !== agentName ||
                        state.request?.id !== requestId
                      ) {
                        return;
                      }
                      try {
                        checkpoints.respond(
                          {
                            runId,
                            checkpointId: ev.checkpoint.id,
                            action: "resume",
                            response: EXTERNALLY_RESOLVED_ANSWER,
                          },
                          compileWorkflowScript
                        );
                      } catch {
                        // Already answered by the initiator; nothing to close.
                      }
                    };
                    const unwatchAgent = watchExternalPermissionResolution({
                      agent: handle,
                      requestIds: pending.map((request) => request.id),
                      onResolved: (requestId) => {
                        externallyResolved.add(requestId);
                        closeCheckpointFor(requestId);
                      },
                    });
                    // The checkpoint may only enter its slot after the
                    // external resolution was already observed.
                    const unwatchCheckpoints = checkpoints.subscribe((ev) => {
                      const requestId = (
                        ev.checkpoint.state as
                          | { request?: { id?: string } }
                          | undefined
                      )?.request?.id;
                      if (requestId && externallyResolved.has(requestId)) {
                        closeCheckpointFor(requestId);
                      }
                    });
                    try {
                      for (const request of pending) {
                        if (externallyResolved.has(request.id)) continue;
                        const answer = await createParentInPhase(
                          token,
                          execSignal,
                          currentPhase
                        ).ask<unknown>(
                          buildPermissionPrompt(agentName, request),
                          {
                            title: `Permission: ${agentName}`,
                            state: { agent: agentName, request },
                            timeoutMs: PERMISSION_CHECKPOINT_TIMEOUT_MS,
                          }
                        );
                        if (
                          isExternallyResolvedAnswer(answer) ||
                          externallyResolved.has(request.id)
                        ) {
                          continue;
                        }
                        try {
                          await handle.respondToPermission({
                            requestId: request.id,
                            response: parsePermissionDecision(answer),
                          });
                        } catch (respondErr: unknown) {
                          if (!isAlreadyResolvedError(respondErr)) {
                            throw respondErr;
                          }
                        }
                      }
                    } catch (permErr: unknown) {
                      if (
                        permErr instanceof WorkflowSupersededError ||
                        activeRunState.cancelled
                      ) {
                        throw permErr;
                      }
                      agentHandles.delete(agentName);
                      resolvedModelByAgent.delete(agentName);
                      await cleanupAgentHandle(handle);
                      retryable = false;
                      throw new PermissionResolutionError(agentName, permErr);
                    } finally {
                      unwatchAgent();
                      unwatchCheckpoints();
                    }
                    turnResult = await handle.waitForFinish(timeoutMs);
                  }

                  if (activeRunState.cancelled) {
                    retryable = false;
                    throw new Error(cancelReasonText());
                  }
                  if (token !== activeRunState.currentToken) {
                    throw new WorkflowSupersededError();
                  }

                  if (turnResult.status === "error") {
                    const errText = turnResult.error || "Unknown error";
                    if (isLikelyModelError(errText)) {
                      agentHandles.delete(agentName);
                      resolvedModelByAgent.delete(agentName);
                      await cleanupAgentHandle(handle);
                      retryable = false;
                      const retryTargetAgent =
                        overrideFromRetry || configuredSpec
                          ? agentName
                          : undefined;
                      throw await modelResolver.formatModelErrorWithSuggestions(
                        `Subagent '${agentName}' failed with model '${provider}': ${errText}.`,
                        {
                          requestedModel: provider,
                          agentName: retryTargetAgent,
                          preferredProvider: provider.includes("/")
                            ? provider.slice(0, provider.indexOf("/"))
                            : provider,
                        }
                      );
                    }
                    throw new Error(
                      `Subagent '${agentName}' failed: ${errText}`
                    );
                  }

                  if (turnResult.status === "timeout") {
                    agentHandles.delete(agentName);
                    resolvedModelByAgent.delete(agentName);
                    await cleanupAgentHandle(handle);
                    throw new Error(
                      `Subagent '${agentName}' timed out after ${formatDuration(timeoutMs)}`
                    );
                  }

                  if (turnResult.status === "permission") {
                    agentHandles.delete(agentName);
                    resolvedModelByAgent.delete(agentName);
                    await cleanupAgentHandle(handle);
                    retryable = false;
                    const pendingCount =
                      turnResult.final?.pendingPermissions?.length ?? 0;
                    const detail =
                      pendingCount > 0
                        ? ` (${pendingCount} pending permission request${pendingCount === 1 ? "" : "s"})`
                        : "";
                    throw new Error(
                      `Subagent '${agentName}' stopped waiting for permission approval${detail}`
                    );
                  }

                  if (turnResult.status !== "idle") {
                    agentHandles.delete(agentName);
                    resolvedModelByAgent.delete(agentName);
                    await cleanupAgentHandle(handle);
                    throw new Error(
                      `Subagent '${agentName}' ended with unexpected status '${String(turnResult.status)}'`
                    );
                  }

                  const lastMessage = turnResult.lastMessage ?? "";
                  const parsed = parseResponse<T>(lastMessage);

                  if (useCache && lastMessage.trim().length > 0) {
                    workflowCache.saveStep(
                      runId,
                      agentName,
                      prompt,
                      parsed,
                      provider
                    );
                  }
                  upsertWorker(currentPhase, {
                    id: workerId,
                    name: agentName,
                    model: provider,
                    status: "completed",
                    duration: formatDuration(Date.now() - startedMs),
                    dependsOn,
                    worktree: branchName,
                    outputSnippet: summarizeSnippet(parsed),
                  });
                  return parsed;
                } catch (err: unknown) {
                  if (err instanceof WorkflowSupersededError) {
                    throw err;
                  }
                  lastErr = err;
                  if (err instanceof ModelValidationError) {
                    retryable = false;
                  }
                  if (
                    !retryable ||
                    activeRunState.cancelled ||
                    attempt === retries
                  ) {
                    failWorker(err);
                    throw err;
                  }
                }
              }

              throw lastErr;
            })
          );
        },
      };
    };

    const recordGateStart = (
      token: number,
      targetPhase: WorkflowPhase,
      displayCommand: string
    ) => {
      if (runSettled || activeRunState.cancelled || token !== activeRunState.currentToken) {
        return;
      }
      targetPhase.gate = {
        command: displayCommand,
        exitCode: 0,
        status: "running",
      };
      refreshPhaseStatus(targetPhase);
      updateCurrentPhaseLabel();
      persistAndSync();
    };

    const recordGateFinish = (
      token: number,
      targetPhase: WorkflowPhase,
      displayCommand: string,
      exitCode: number,
      output: string
    ) => {
      if (runSettled || token !== activeRunState.currentToken) return;
      targetPhase.gate = {
        command: displayCommand,
        exitCode,
        status: exitCode === 0 ? "passed" : "failed",
        output: tailOutput(output),
      };
      refreshPhaseStatus(targetPhase);
      updateCurrentPhaseLabel();
      persistAndSync();
    };

    const createWorldInPhase = (
      token: number,
      execSignal: AbortSignal,
      boundPhase?: WorkflowPhase
    ): WorldContext => ({
      async run(
        command: string,
        args: string[] = [],
        options: WorldRunOptions = {}
      ): Promise<WorldRunResult> {
        assertTokenActive(token);
        const currentPhase = boundPhase ?? ensureActivePhase("Deterministic Gate");
        const displayCommand = [command, ...args].join(" ").trim();

        try {
          assertWorldRunAllowed(command, args);
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          recordGateFinish(
            token,
            currentPhase,
            displayCommand || command,
            126,
            message
          );
          throw err;
        }

        recordGateStart(token, currentPhase, displayCommand);

        const cwd = options.cwd ? resolve(input.cwd, options.cwd) : input.cwd;
        const timeoutMs =
          typeof options.timeoutMs === "number" &&
          Number.isFinite(options.timeoutMs) &&
          options.timeoutMs > 0
            ? options.timeoutMs
            : 120_000;

        const execResult = await execCommandWithOptions(command, args, {
          cwd,
          env: { ...process.env, ...options.env },
          timeoutMs,
          input: options.input,
          signal: execSignal,
        });

        if (token !== activeRunState.currentToken) {
          throw new WorkflowSupersededError();
        }

        if (execResult.aborted || activeRunState.cancelled) {
          const reason = cancelReasonText();
          recordGateFinish(
            token,
            currentPhase,
            displayCommand,
            execResult.exitCode,
            execResult.stderr || reason
          );
          throw new Error(reason);
        }

        recordGateFinish(
          token,
          currentPhase,
          displayCommand,
          execResult.exitCode,
          execResult.exitCode === 0
            ? execResult.stdout || execResult.stderr
            : execResult.stderr || execResult.stdout
        );

        return {
          exitCode: execResult.exitCode,
          stdout: execResult.stdout,
          stderr: execResult.stderr,
        };
      },
    });

    const createZxInPhase = (
      token: number,
      execSignal: AbortSignal,
      boundPhase?: WorkflowPhase
    ): ZxRunner =>
      createZxRunner({
        baseCwd: input.cwd,
        signal: execSignal,
        isCancelled: () =>
          activeRunState.cancelled || token !== activeRunState.currentToken,
        recordGateStart: (displayCommand) => {
          const currentPhase =
            boundPhase ?? ensureActivePhase("Deterministic Gate");
          recordGateStart(token, currentPhase, displayCommand);
        },
        recordGateFinish: (displayCommand, exitCode, output) => {
          const currentPhase =
            boundPhase ?? ensureActivePhase("Deterministic Gate");
          recordGateFinish(token, currentPhase, displayCommand, exitCode, output);
        },
      });

    let createSandboxContext!: (
      token: number,
      execSignal: AbortSignal,
      checkpointSnapshot?: CheckpointSnapshot
    ) => vm.Context;

    const createParentInPhase = (
      token: number,
      execSignal: AbortSignal,
      boundPhase?: WorkflowPhase
    ): ParentContext => ({
      async ask<T = unknown>(
        prompt: string,
        options?: ParentAskOptions
      ): Promise<T> {
        assertTokenActive(token);
        const currentPhase = boundPhase ?? ensureActivePhase("Initiator Check");
        const baseState = normalizeVmValue(options?.state);
        let currentPrompt = prompt;
        let currentState = baseState;

        while (true) {
          assertTokenActive(token);
          const { checkpoint, resolution } = await checkpoints.pause({
            runId,
            phase: currentPhase.title,
            title: options?.title,
            prompt: currentPrompt,
            state: currentState,
            timeoutMs: options?.timeoutMs,
            signal: execSignal,
            isActive: () => isTokenActive(token),
            onEnter: (cp) => {
              waitingPhases.add(currentPhase);
              status.pendingCheckpoint = cp;
              status.status = "waiting";
              refreshPhaseStatus(currentPhase);
              updateCurrentPhaseLabel();
              persistAndSync();
              return cloneStatus(status);
            },
            onBeforeResolve: (cp, res) => {
              waitingPhases.delete(currentPhase);
              status.pendingCheckpoint = undefined;
              if (res.action === "abort") {
                activeRunState.cancelled = true;
                activeRunState.cancelReason = res.reason;
                status.status = "cancelled";
                status.error = res.reason;
                status.completedAt = Date.now();
                runAbortController.abort(new Error(res.reason));
                refreshPhaseStatus(currentPhase);
                updateCurrentPhaseLabel();
                persistAndSync();
                return;
              }
              if (res.action === "replace") {
                persistedInput = {
                  ...persistedInput,
                  path: undefined,
                  script: `// Replaced at checkpoint ${cp.id}\n${res.source}`,
                };
                activeRunState.currentToken += 1;
                pendingReplacement = {
                  token: activeRunState.currentToken,
                  compiledScript: res.compiledScript,
                  checkpoint: res.checkpoint,
                };
                status.status = "running";
                refreshPhaseStatus(currentPhase, true);
                settleIdlePhases();
                updateCurrentPhaseLabel();
                persistAndSync();
                activeRunState.execAbortController.abort(
                  new WorkflowSupersededError()
                );
                return;
              }
              status.status = "running";
              refreshPhaseStatus(currentPhase);
              updateCurrentPhaseLabel();
              persistAndSync();
            },
            onAbortOrTimeout: (_cp, err) => {
              waitingPhases.delete(currentPhase);
              status.pendingCheckpoint = undefined;
              if (activeRunState.cancelled) {
                status.status = "cancelled";
              } else if (!(err instanceof WorkflowSupersededError)) {
                status.status = "running";
              }
              refreshPhaseStatus(currentPhase);
              updateCurrentPhaseLabel();
              persistAndSync();
            },
          });

          if (resolution.action === "resume") {
            return normalizeVmValue(resolution.response) as T;
          }
          if (resolution.action === "replace") {
            throw new WorkflowSupersededError();
          }
          if (resolution.action === "abort") {
            throw new Error(resolution.reason);
          }

          const injectCheckpoint: CheckpointSnapshot = {
            id: checkpoint.id,
            title: checkpoint.title,
            phase: checkpoint.phase,
            prompt: checkpoint.prompt,
            state: checkpoint.state,
            createdAt: checkpoint.createdAt,
          };
          const injectContext = createSandboxContext(
            token,
            execSignal,
            injectCheckpoint
          );
          try {
            const rawInjectResult = await phaseStorage.run(
              undefined,
              async () =>
                await resolution.compiledScript.runInContext(injectContext, {
                  timeout: 3_600_000,
                })
            );
            assertTokenActive(token);
            settleIdlePhases(currentPhase);
            const injectResult = normalizeVmValue(rawInjectResult);
            if (!resolution.recheck) {
              return (
                resolution.response !== undefined
                  ? normalizeVmValue(resolution.response)
                  : injectResult
              ) as T;
            }
            currentPrompt = formatInjectOutcomePrompt(prompt, {
              ok: true,
              result: injectResult,
            });
            currentState = mergeCheckpointState(baseState, {
              lastInjectResult: injectResult,
            });
          } catch (injectErr: unknown) {
            if (
              injectErr instanceof WorkflowSupersededError ||
              !isTokenActive(token)
            ) {
              throw injectErr;
            }
            settleIdlePhases(currentPhase);
            if (!resolution.recheck) {
              throw injectErr;
            }
            const errMsg =
              injectErr instanceof Error ? injectErr.message : String(injectErr);
            currentPrompt = formatInjectOutcomePrompt(prompt, {
              ok: false,
              error: errMsg,
            });
            currentState = mergeCheckpointState(baseState, {
              lastInjectError: errMsg,
            });
          }
        }
      },
    });

    const createPhaseFn = (token: number, execSignal: AbortSignal) => {
      function phase(title: string): void;
      function phase<T>(
        title: string,
        fn: (ctx: PhaseScopeContext) => Promise<T> | T
      ): Promise<T>;
      function phase<T>(
        title: string,
        fn?: (ctx: PhaseScopeContext) => Promise<T> | T
      ): void | Promise<T> {
        assertTokenActive(token);

        if (typeof fn === "function") {
          const targetPhase = getOrCreatePhase(title, true);
          scopedInFlight.set(
            targetPhase,
            (scopedInFlight.get(targetPhase) ?? 0) + 1
          );
          targetPhase.status = "running";
          updateCurrentPhaseLabel();
          persistAndSync();

          const stageCtx: PhaseScopeContext = {
            agent: createAgentInPhase(token, execSignal, targetPhase),
            world: createWorldInPhase(token, execSignal, targetPhase),
            zx: createZxInPhase(token, execSignal, targetPhase),
            parent: createParentInPhase(token, execSignal, targetPhase),
          };

          return phaseStorage.run(targetPhase, async () => {
            try {
              return await fn(stageCtx);
            } catch (err) {
              if (!(err instanceof WorkflowSupersededError)) {
                failedPhases.add(targetPhase);
                targetPhase.status = "failed";
              }
              throw err;
            } finally {
              const remaining = Math.max(
                0,
                (scopedInFlight.get(targetPhase) ?? 1) - 1
              );
              scopedInFlight.set(targetPhase, remaining);
              refreshPhaseStatus(targetPhase);
              updateCurrentPhaseLabel();
              persistAndSync();
            }
          });
        }

        const prev = status.phases[status.phases.length - 1];
        if (prev && prev.status === "running") {
          closedByAdvance.add(prev);
          refreshPhaseStatus(prev);
        }
        getOrCreatePhase(title, false);
        updateCurrentPhaseLabel();
        persistAndSync();
      }

      return phase;
    };

    const createReportFn = (token: number) => (payload: unknown) => {
      assertTokenActive(token);
      status.reports.push({
        payload: normalizeVmValue(payload),
        timestamp: Date.now(),
      });
      persistAndSync();
    };

    const log = (msg: string) => {
      console.log(`[workflow:${runId}] ${msg}`);
    };

    const files: FilesContext = {
      async glob(pattern: string, options = {}): Promise<string[]> {
        const root = options.cwd ? resolve(input.cwd, options.cwd) : input.cwd;
        const results: string[] = [];

        function walk(dir: string) {
          const entries = readdirSync(dir, { withFileTypes: true });
          for (const entry of entries) {
            const fullPath = join(dir, entry.name);
            const relPath = fullPath.replace(`${root}/`, "");
            if (entry.name.startsWith(".") || entry.name === "node_modules") {
              continue;
            }

            if (entry.isDirectory()) {
              walk(fullPath);
            } else if (entry.isFile()) {
              if (matchesPattern(relPath, pattern)) {
                results.push(relPath);
              }
            }
          }
        }

        walk(root);
        return results;
      },

      async grep(pattern: string, filePattern?: string, options = {}) {
        const root = options.cwd ? resolve(input.cwd, options.cwd) : input.cwd;
        try {
          const grepArgs = ["-rnI", pattern];
          if (filePattern) {
            grepArgs.push("--include", filePattern);
          }
          grepArgs.push(".");
          const { stdout } = await execFileAsync("grep", grepArgs, {
            cwd: root,
            maxBuffer: 10 * 1024 * 1024,
          });

          const hits: Array<{ path: string; line: number; match: string }> = [];
          for (const line of stdout.toString().split("\n")) {
            if (!line) continue;
            const parts = line.split(":");
            if (parts.length >= 3) {
              const path = parts[0].replace(/^\.\//, "");
              const lineNum = parseInt(parts[1], 10);
              const match = parts.slice(2).join(":");
              hits.push({ path, line: lineNum, match });
            }
          }
          return hits;
        } catch {
          return [];
        }
      },

      async read(filePath: string, options = {}): Promise<string> {
        const root = options.cwd ? resolve(input.cwd, options.cwd) : input.cwd;
        const target = resolve(root, filePath);
        return readFileSync(target, "utf-8");
      },

      async write(
        filePath: string,
        content: string,
        options = {}
      ): Promise<string> {
        const root = options.cwd ? resolve(input.cwd, options.cwd) : input.cwd;
        const target = resolve(root, filePath);
        const parentDir = dirname(target);
        if (!existsSync(parentDir)) {
          mkdirSync(parentDir, { recursive: true });
        }
        writeFileSync(target, content, "utf-8");
        return target;
      },
    };

    const createArtifactContext = (token: number): ArtifactContext => ({
      async markdown(name: string, content: string, options = {}) {
        assertTokenActive(token);
        const outDir = join(input.cwd, ".paseo", "artifacts");
        if (!existsSync(outDir)) {
          mkdirSync(outDir, { recursive: true });
        }
        const fileName = name.endsWith(".md") ? name : `${name}.md`;
        const filePath = join(outDir, `${runId}-${fileName}`);
        const header = options.title ? `# ${options.title}\n\n` : "";
        const fullContent = header + content;
        writeFileSync(filePath, fullContent, "utf-8");

        if (!status.artifacts) status.artifacts = [];
        status.artifacts.push({
          id: `${runId}-${name}`,
          title: fileName,
          kind: "markdown",
          size: formatBytes(Buffer.byteLength(fullContent, "utf-8")),
          path: filePath,
        });
        persistAndSync();
        return filePath;
      },
    });

    createSandboxContext = (
      token: number,
      execSignal: AbortSignal,
      checkpointSnapshot?: CheckpointSnapshot
    ): vm.Context => {
      const sleep = createCancellableSleep(execSignal);
      const scopedFetch = createCancellableFetch(
        execSignal,
        () => activeRunState.cancelled || token !== activeRunState.currentToken
      );

      const sandbox = {
        agent: createAgentInPhase(token, execSignal),
        world: createWorldInPhase(token, execSignal),
        zx: createZxInPhase(token, execSignal),
        parent: createParentInPhase(token, execSignal),
        checkpoint: checkpointSnapshot,
        files,
        artifact: createArtifactContext(token),
        phase: createPhaseFn(token, execSignal),
        log,
        report: createReportFn(token),
        sleep,
        fetch: scopedFetch,
        Headers,
        Request,
        Response,
        URL,
        URLSearchParams,
        AbortController,
        AbortSignal,
        TextEncoder,
        TextDecoder,
        structuredClone,
        Promise,
        JSON,
        Math,
        Date,
        Array,
        Object,
        Map,
        Set,
        RegExp,
        Error,
        console,
        Buffer,
        setTimeout,
        clearTimeout,
      };

      return vm.createContext(sandbox);
    };

    let compiledScript: vm.Script;
    try {
      let scriptSource = input.script || "";
      if (input.path) {
        const scriptFile = resolve(input.cwd, input.path);
        scriptSource = readFileSync(scriptFile, "utf-8");
      }

      if (!scriptSource.trim()) {
        throw new Error("No workflow script or valid path provided.");
      }

      compiledScript = compileWorkflowScript(scriptSource);
    } catch (err: unknown) {
      status.status = activeRunState.cancelled ? "cancelled" : "failed";
      status.error = err instanceof Error ? err.message : String(err);
      status.completedAt = Date.now();
      persistAndSync();
      this.activeRuns.delete(runId);
      const snapshot = cloneStatus(status);
      return {
        runId,
        status: snapshot,
        promise: this.timelineSync.flushRun(runId).then(() => cloneStatus(status)),
        subscribeCheckpoints: () => () => {},
        getPendingCheckpointEvent: () => null,
      };
    }

    const initialSnapshot = cloneStatus(status);

    runPromise = (async (): Promise<WorkflowRunStatus> => {
      try {
        const preflight = await modelResolver.preflightRunModels(input);
        if (activeRunState.cancelled) {
          throw new Error(cancelReasonText());
        }
        resolvedDefaultProvider = preflight.defaultModel;
        resolvedAgentModels = preflight.agentModels;
        inheritedDefaultError = preflight.inheritedDefaultError;

        if (retryCommit) {
          for (const target of retryCommit.agentsToInvalidate) {
            this.cache.invalidateStep(target);
          }
          persistedInput = input;
          persistAndSync();
        }

        let currentExec: {
          token: number;
          script: vm.Script;
          checkpoint?: CheckpointSnapshot;
        } = {
          token: 1,
          script: compiledScript,
        };
        let result: unknown;

        while (true) {
          const { controller: execAbortController, detach } =
            createExecAbortController();
          activeRunState.execAbortController = execAbortController;
          const context = createSandboxContext(
            currentExec.token,
            execAbortController.signal,
            currentExec.checkpoint
          );

          try {
            result = await currentExec.script.runInContext(context, {
              timeout: 3_600_000,
            });
          } catch (execErr: unknown) {
            const next = activeRunState.cancelled
              ? null
              : takePendingReplacement();
            detach();
            if (next) {
              currentExec = {
                token: next.token,
                script: next.compiledScript,
                checkpoint: next.checkpoint,
              };
              continue;
            }
            throw execErr;
          }

          detach();
          const next = activeRunState.cancelled
            ? null
            : takePendingReplacement();
          if (next) {
            currentExec = {
              token: next.token,
              script: next.compiledScript,
              checkpoint: next.checkpoint,
            };
            continue;
          }
          break;
        }

        for (const p of status.phases) {
          if (p.status === "running" || p.status === "waiting") {
            refreshPhaseStatus(p, true);
          }
        }

        status.pendingCheckpoint = undefined;
        if (activeRunState.cancelled) {
          status.status = "cancelled";
          status.error = cancelReasonText();
        } else {
          status.status = "completed";
          status.result = normalizeVmValue(result);
        }
        status.completedAt = Date.now();
        runSettled = true;
        persistAndSync();
        await this.timelineSync.flushRun(runId);
        return status;
      } catch (err: unknown) {
        status.pendingCheckpoint = undefined;
        for (const p of status.phases) {
          if (p.status === "running" || p.status === "waiting") {
            p.status = "failed";
          }
        }
        status.status = activeRunState.cancelled ? "cancelled" : "failed";
        status.error = activeRunState.cancelled
          ? cancelReasonText()
          : err instanceof Error
            ? err.message
            : String(err);
        status.completedAt = Date.now();
        runSettled = true;
        persistAndSync();
        await this.timelineSync.flushRun(runId);
        return status;
      } finally {
        runSettled = true;
        this.activeRuns.delete(runId);
      }
    })();

    activeRunState.promise = runPromise;

    return {
      runId,
      status: initialSnapshot,
      promise: runPromise,
      subscribeCheckpoints: (listener) => checkpoints.subscribe(listener),
      getPendingCheckpointEvent: () => checkpoints.getCurrentEvent(),
    };
  }
}

function matchesPattern(path: string, globPattern: string): boolean {
  if (globPattern === "*" || globPattern === "**/*") return true;
  const regexStr = globPattern
    .replace(/\./g, "\\.")
    .replace(/\*\*/g, ".*")
    .replace(/(?<!\.)\*/g, "[^/]*");
  return new RegExp(`^${regexStr}$`).test(path);
}
