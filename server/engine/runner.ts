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
import type { WorkflowTimelineData } from "../../shared/timeline.ts";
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
import { assertWorldRunAllowed } from "./guardrails.ts";
import { ConcurrencyLimiter } from "./limiter.ts";
import {
  ModelValidationError,
  WorkflowModelResolver,
  combineProviderAndModel,
  isLikelyModelError,
} from "./model-resolver.ts";
import type {
  AgentConfig,
  AgentInstance,
  ArtifactContext,
  AskOptions,
  FilesContext,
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
  return JSON.parse(JSON.stringify(payload)) as WorkflowTimelineData;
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
}

export interface RetryWorkflowOptions {
  subagentModel?: string;
  agentModels?: Record<string, string>;
}

export class WorkflowRunner {
  private cache: WorkflowCache;
  private activeRuns = new Map<
    string,
    {
      agentHandles: Map<string, PaseoAgentHandle>;
      abortController: AbortController;
      cancelled: boolean;
      status: WorkflowRunStatus;
    }
  >();

  constructor(cache?: WorkflowCache) {
    this.cache = cache || new WorkflowCache();
  }

  public isRunning(runId: string): boolean {
    return this.activeRuns.has(runId);
  }

  public async cancel(runId: string): Promise<{ success: boolean }> {
    const active = this.activeRuns.get(runId);
    if (active) {
      active.cancelled = true;
      active.abortController.abort(new Error("Workflow cancelled by user"));
      active.status.status = "cancelled";
      active.status.error = "Workflow cancelled by user";
      active.status.completedAt = Date.now();
      for (const handle of active.agentHandles.values()) {
        await cleanupAgentHandle(handle);
      }
      this.activeRuns.delete(runId);
    }
    const current = this.cache.getRun(runId);
    if (current) {
      current.status = "cancelled";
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
    const resolvedModelByAgent = new Map<string, string>();
    // Defer overwriting persisted input_json and invalidating cached steps until
    // pre-flight model validation succeeds, so a typo on retry never corrupts state.
    let persistedInput: WorkflowRunInput = retryCommit
      ? retryCommit.previousInput
      : input;

    const phaseStorage = new AsyncLocalStorage<WorkflowPhase>();
    const scopedInFlight = new Map<WorkflowPhase, number>();
    const closedByAdvance = new Set<WorkflowPhase>();
    const failedPhases = new Set<WorkflowPhase>();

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
    const activeRunState = {
      agentHandles,
      abortController: runAbortController,
      cancelled: false,
      status,
    };
    this.activeRuns.set(runId, activeRunState);

    let timelineChain: Promise<void> = Promise.resolve();
    const syncTimeline = () => {
      if (!input.parentAgentId) return timelineChain;
      const snapshot = toTimelineData(status);
      timelineChain = timelineChain
        .then(async () => {
          await paseo.agents.ref(input.parentAgentId!).timeline.append({
            type: "plugin",
            id: `wf-card-${status.runId}`,
            kind: "workflow-card",
            version: 1,
            data: snapshot as any,
          });
        })
        .catch(() => {});
      return timelineChain;
    };

    const persistAndSync = () => {
      if (activeRunState.cancelled) {
        status.status = "cancelled";
        if (!status.error) {
          status.error = "Workflow cancelled by user";
        }
      }
      this.cache.saveRun(status, persistedInput);
      void syncTimeline();
    };

    const phaseHasActiveWork = (target: WorkflowPhase): boolean => {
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
      }
    };

    const updateCurrentPhaseLabel = () => {
      const runningPhases = status.phases.filter((p) => p.status === "running");
      if (runningPhases.length === 1) {
        status.currentPhase = runningPhases[0].title;
      } else if (runningPhases.length > 1) {
        status.currentPhase = runningPhases.map((p) => p.title).join(" + ");
      } else if (status.phases.length > 0) {
        status.currentPhase = status.phases[status.phases.length - 1].title;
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
      "codex/gpt-5.4";
    let resolvedAgentModels: Record<string, string> = {
      ...(input.agentModels ?? {}),
    };
    let inheritedDefaultError: ModelValidationError | null = null;

    const createAgentInPhase = (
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
          if (activeRunState.cancelled) {
            throw new Error("Workflow cancelled by user");
          }

          const currentPhase = boundPhase ?? ensureActivePhase();
          const dependsOn = mergeDependsOn(config.dependsOn, options?.dependsOn);
          const workerId = agentName;

          const overrideFromRetry = resolvedAgentModels[agentName];
          let provider =
            resolvedModelByAgent.get(agentName) ||
            overrideFromRetry ||
            configuredSpec ||
            resolvedDefaultProvider;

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
              : 600_000;
          const retries =
            typeof options?.retries === "number" &&
            Number.isInteger(options.retries) &&
            options.retries > 0
              ? options.retries
              : 0;

          return await limiter.run(async () => {
            const failWorker = (err: unknown) => {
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
              const cancelErr = new Error("Workflow cancelled by user");
              failWorker(cancelErr);
              throw cancelErr;
            }

            let lastErr: unknown = null;

            for (let attempt = 0; attempt <= retries; attempt++) {
              if (activeRunState.cancelled) {
                const cancelErr = new Error("Workflow cancelled by user");
                failWorker(cancelErr);
                throw cancelErr;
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
                    throw new Error("Workflow cancelled by user");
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
                  throw new Error("Workflow cancelled by user");
                }

                const turnResult = await handle.waitForFinish(timeoutMs);

                if (activeRunState.cancelled) {
                  retryable = false;
                  throw new Error("Workflow cancelled by user");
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

                if (lastMessage.trim().length > 0) {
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
          });
        },
      };
    };

    const recordGateStart = (
      targetPhase: WorkflowPhase,
      displayCommand: string
    ) => {
      if (runSettled || activeRunState.cancelled) return;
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
      targetPhase: WorkflowPhase,
      displayCommand: string,
      exitCode: number,
      output: string
    ) => {
      if (runSettled) return;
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

    const createWorldInPhase = (boundPhase?: WorkflowPhase): WorldContext => ({
      async run(
        command: string,
        args: string[] = [],
        options: WorldRunOptions = {}
      ): Promise<WorldRunResult> {
        if (activeRunState.cancelled) {
          throw new Error("Workflow cancelled by user");
        }
        const currentPhase = boundPhase ?? ensureActivePhase("Deterministic Gate");
        const displayCommand = [command, ...args].join(" ").trim();

        try {
          assertWorldRunAllowed(command, args);
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          recordGateFinish(currentPhase, displayCommand || command, 126, message);
          throw err;
        }

        recordGateStart(currentPhase, displayCommand);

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
          signal: runAbortController.signal,
        });

        if (execResult.aborted || activeRunState.cancelled) {
          recordGateFinish(
            currentPhase,
            displayCommand,
            execResult.exitCode,
            execResult.stderr || "Workflow cancelled by user"
          );
          throw new Error("Workflow cancelled by user");
        }

        recordGateFinish(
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

    const createZxInPhase = (boundPhase?: WorkflowPhase): ZxRunner =>
      createZxRunner({
        baseCwd: input.cwd,
        signal: runAbortController.signal,
        isCancelled: () => activeRunState.cancelled,
        recordGateStart: (displayCommand) => {
          const currentPhase =
            boundPhase ?? ensureActivePhase("Deterministic Gate");
          recordGateStart(currentPhase, displayCommand);
        },
        recordGateFinish: (displayCommand, exitCode, output) => {
          const currentPhase =
            boundPhase ?? ensureActivePhase("Deterministic Gate");
          recordGateFinish(currentPhase, displayCommand, exitCode, output);
        },
      });

    const agent = createAgentInPhase();
    const world = createWorldInPhase();
    const zx = createZxInPhase();

    function phase(title: string): void;
    function phase<T>(
      title: string,
      fn: (ctx: PhaseScopeContext) => Promise<T> | T
    ): Promise<T>;
    function phase<T>(
      title: string,
      fn?: (ctx: PhaseScopeContext) => Promise<T> | T
    ): void | Promise<T> {
      if (activeRunState.cancelled) {
        throw new Error("Workflow cancelled by user");
      }

      if (typeof fn === "function") {
        const targetPhase = getOrCreatePhase(title, true);
        scopedInFlight.set(targetPhase, (scopedInFlight.get(targetPhase) ?? 0) + 1);
        targetPhase.status = "running";
        updateCurrentPhaseLabel();
        persistAndSync();

        const stageCtx: PhaseScopeContext = {
          agent: createAgentInPhase(targetPhase),
          world: createWorldInPhase(targetPhase),
          zx: createZxInPhase(targetPhase),
        };

        return phaseStorage.run(targetPhase, async () => {
          try {
            return await fn(stageCtx);
          } catch (err) {
            failedPhases.add(targetPhase);
            targetPhase.status = "failed";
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

    const report = (payload: unknown) => {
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

    const artifact: ArtifactContext = {
      async markdown(name: string, content: string, options = {}) {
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

      const runnableCode = transpileWorkflowScript(scriptSource);
      compiledScript = new vm.Script(runnableCode);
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
        promise: timelineChain.then(() => cloneStatus(status)),
      };
    }

    const sleep = createCancellableSleep(runAbortController.signal);
    const scopedFetch = createCancellableFetch(
      runAbortController.signal,
      () => activeRunState.cancelled
    );

    const sandbox = {
      agent,
      world,
      zx,
      files,
      artifact,
      phase,
      log,
      report,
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

    const context = vm.createContext(sandbox);
    const initialSnapshot = cloneStatus(status);

    const promise = (async (): Promise<WorkflowRunStatus> => {
      try {
        const preflight = await modelResolver.preflightRunModels(input);
        if (activeRunState.cancelled) {
          throw new Error("Workflow cancelled by user");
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

        const result = await compiledScript.runInContext(context, {
          timeout: 3_600_000,
        });

        for (const p of status.phases) {
          if (p.status === "running") {
            refreshPhaseStatus(p, true);
          }
        }

        if (activeRunState.cancelled) {
          status.status = "cancelled";
          status.error = "Workflow cancelled by user";
        } else {
          status.status = "completed";
          status.result = normalizeVmValue(result);
        }
        status.completedAt = Date.now();
        runSettled = true;
        persistAndSync();
        await timelineChain;
        return status;
      } catch (err: unknown) {
        for (const p of status.phases) {
          if (p.status === "running") {
            p.status = "failed";
          }
        }
        status.status = activeRunState.cancelled ? "cancelled" : "failed";
        status.error = activeRunState.cancelled
          ? "Workflow cancelled by user"
          : err instanceof Error
            ? err.message
            : String(err);
        status.completedAt = Date.now();
        runSettled = true;
        persistAndSync();
        await timelineChain;
        return status;
      } finally {
        runSettled = true;
        this.activeRuns.delete(runId);
      }
    })();

    return {
      runId,
      status: initialSnapshot,
      promise,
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
