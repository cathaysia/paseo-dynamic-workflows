import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { unrefTimer } from "../timers.ts";
import {
  $ as zxDollar,
  YAML,
  expBackoff,
  fs as zxFs,
  glob as zxGlob,
  path as zxPath,
  quote,
  which,
  type Duration,
  type ProcessOutput,
  type ProcessPromise,
} from "zx";
import { assertZxCommandAllowed } from "./guardrails.ts";
import type {
  ZxCommandOptions,
  ZxNamespace,
  ZxRetryFn,
  ZxRunner,
  ZxScopeOptions,
  ZxShell,
} from "./types.ts";

export interface ZxRunnerDeps {
  baseCwd: string;
  signal: AbortSignal;
  isCancelled: () => boolean;
  recordGateStart: (command: string) => void;
  recordGateFinish: (command: string, exitCode: number, output: string) => void;
  defaultTimeoutMs?: number;
}

const SINGLE_PATH_FS_METHODS = new Set([
  "access",
  "accessSync",
  "appendFile",
  "appendFileSync",
  "chmod",
  "chmodSync",
  "chown",
  "chownSync",
  "createFile",
  "createFileSync",
  "createReadStream",
  "createWriteStream",
  "emptyDir",
  "emptyDirSync",
  "ensureDir",
  "ensureDirSync",
  "ensureFile",
  "ensureFileSync",
  "existsSync",
  "lstat",
  "lstatSync",
  "mkdir",
  "mkdirSync",
  "mkdirp",
  "mkdirpSync",
  "mkdirs",
  "mkdirsSync",
  "open",
  "openSync",
  "outputFile",
  "outputFileSync",
  "outputJson",
  "outputJsonSync",
  "pathExists",
  "pathExistsSync",
  "readFile",
  "readFileSync",
  "readJson",
  "readJsonSync",
  "readdir",
  "readdirSync",
  "readlink",
  "readlinkSync",
  "realpath",
  "realpathSync",
  "remove",
  "removeSync",
  "rm",
  "rmSync",
  "rmdir",
  "rmdirSync",
  "stat",
  "statSync",
  "truncate",
  "truncateSync",
  "unlink",
  "unlinkSync",
  "writeFile",
  "writeFileSync",
  "writeJson",
  "writeJsonSync",
]);

const DUAL_PATH_FS_METHODS = new Set([
  "copy",
  "copySync",
  "copyFile",
  "copyFileSync",
  "ensureLink",
  "ensureLinkSync",
  "ensureSymlink",
  "ensureSymlinkSync",
  "link",
  "linkSync",
  "move",
  "moveSync",
  "rename",
  "renameSync",
  "symlink",
  "symlinkSync",
]);

function wrapFsObject<T extends object>(target: T, getCwd: () => string): T {
  return new Proxy(target, {
    get(obj, prop, receiver) {
      if (prop === "promises") {
        const promisesObj = Reflect.get(obj, prop, receiver);
        if (promisesObj && typeof promisesObj === "object") {
          return wrapFsObject(promisesObj, getCwd);
        }
        return promisesObj;
      }

      const value = Reflect.get(obj, prop, receiver);
      if (typeof value !== "function" || typeof prop !== "string") {
        return value;
      }

      if (SINGLE_PATH_FS_METHODS.has(prop)) {
        return (...args: unknown[]) => {
          const nextArgs = [...args];
          if (typeof nextArgs[0] === "string") {
            nextArgs[0] = resolve(getCwd(), nextArgs[0]);
          }
          return value.apply(obj, nextArgs);
        };
      }

      if (DUAL_PATH_FS_METHODS.has(prop)) {
        return (...args: unknown[]) => {
          const nextArgs = [...args];
          if (typeof nextArgs[0] === "string") {
            nextArgs[0] = resolve(getCwd(), nextArgs[0]);
          }
          if (typeof nextArgs[1] === "string") {
            nextArgs[1] = resolve(getCwd(), nextArgs[1]);
          }
          return value.apply(obj, nextArgs);
        };
      }

      return value;
    },
  });
}

export function parseDurationMs(duration: Duration): number {
  if (typeof duration === "number") {
    if (!Number.isFinite(duration) || duration < 0) {
      throw new Error(`Invalid sleep/retry duration: ${duration}`);
    }
    return duration;
  }
  const match = String(duration).trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m)?$/i);
  if (!match) {
    throw new Error(`Invalid duration string: '${duration}'`);
  }
  const value = Number(match[1]);
  const unit = (match[2] ?? "ms").toLowerCase();
  if (unit === "m") return Math.round(value * 60_000);
  if (unit === "s") return Math.round(value * 1_000);
  return Math.round(value);
}

export function createCancellableSleep(
  signal: AbortSignal
): (duration: Duration) => Promise<void> {
  return (duration: Duration): Promise<void> => {
    const ms = parseDurationMs(duration);
    if (signal.aborted) {
      return Promise.reject(new Error("Workflow cancelled by user"));
    }
    if (ms === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolvePromise, rejectPromise) => {
      const onAbort = () => {
        clearTimeout(timer);
        rejectPromise(new Error("Workflow cancelled by user"));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolvePromise();
      }, ms);
      unrefTimer(timer);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  };
}

export function createCancellableFetch(
  signal: AbortSignal,
  isCancelled: () => boolean
): typeof globalThis.fetch {
  const nativeFetch = globalThis.fetch as (
    input: unknown,
    init?: Record<string, unknown>
  ) => Promise<Response>;

  return ((input: unknown, init?: Record<string, unknown>) => {
    if (isCancelled() || signal.aborted) {
      return Promise.reject(new Error("Workflow cancelled by user"));
    }
    const callerSignal = init?.signal as AbortSignal | undefined;
    const combinedSignal = callerSignal
      ? AbortSignal.any([signal, callerSignal] as unknown as AbortSignal[])
      : signal;
    return nativeFetch(input, { ...init, signal: combinedSignal });
  }) as typeof globalThis.fetch;
}

function isTemplateLiteralCall(value: unknown): value is TemplateStringsArray {
  return (
    Array.isArray(value) &&
    Array.isArray((value as unknown as { raw?: unknown }).raw)
  );
}

function toHostTemplateStringsArray(
  pieces: TemplateStringsArray
): TemplateStringsArray {
  return Object.assign([...pieces], {
    raw: [...pieces.raw],
  }) as unknown as TemplateStringsArray;
}

function formatCommandPreview(
  pieces: readonly string[],
  args: readonly unknown[]
): string {
  let preview = "";
  for (let i = 0; i < pieces.length; i++) {
    preview += pieces[i];
    if (i < args.length) {
      const arg = args[i];
      if (Array.isArray(arg)) {
        preview += arg.map((item) => String(item ?? "")).join(" ");
      } else {
        preview += String(arg ?? "");
      }
    }
  }
  return preview.replace(/\s+/g, " ").trim();
}

function extractProcessOutputText(out: ProcessOutput): string {
  return (out.stdout || out.stderr || "").toString();
}

function extractErrorOutputText(err: unknown): { exitCode: number; output: string } {
  if (err && typeof err === "object") {
    const record = err as {
      exitCode?: unknown;
      stderr?: unknown;
      stdout?: unknown;
      message?: unknown;
    };
    const exitCode =
      typeof record.exitCode === "number" && Number.isFinite(record.exitCode)
        ? record.exitCode
        : 1;
    const output = String(
      record.stderr || record.stdout || record.message || err
    );
    return { exitCode, output };
  }
  return { exitCode: 1, output: String(err) };
}

function guardProcessPipe(
  proc: ProcessPromise,
  effectiveCwd: string,
  buildHaltedStage: (
    pieces: TemplateStringsArray,
    args: unknown[]
  ) => ProcessPromise,
  abortUpstream: () => void
): ProcessPromise {
  const originalPipe = proc.pipe;
  if (typeof originalPipe !== "function") {
    return proc;
  }

  const abortChain = () => {
    try {
      proc.abort("Piped command rejected by workflow guardrail");
    } catch {
      // Best-effort abort of piped command.
    }
    abortUpstream();
  };

  const wrapPipeFn = (pipeFn: Function): Function =>
    new Proxy(pipeFn, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (
          typeof value === "function" &&
          (prop === "stdout" || prop === "stderr" || prop === "stdall")
        ) {
          return wrapPipeFn(value.bind(target));
        }
        return value;
      },
      apply(target, thisArg, argList: unknown[]) {
        const [first, ...rest] = argList;
        if (isTemplateLiteralCall(first)) {
          let halted: ProcessPromise;
          try {
            halted = buildHaltedStage(first, rest);
          } catch (err) {
            abortChain();
            throw err;
          }
          const piped = Reflect.apply(target, thisArg, [halted]);
          if (piped && typeof piped === "object" && "pipe" in piped) {
            return guardProcessPipe(
              piped as ProcessPromise,
              effectiveCwd,
              buildHaltedStage,
              abortChain
            );
          }
          return piped;
        }
        const resolvedArgs =
          typeof first === "string"
            ? [resolve(effectiveCwd, first), ...rest]
            : argList;
        const piped = Reflect.apply(target, thisArg, resolvedArgs);
        if (piped && typeof piped === "object" && "pipe" in piped) {
          return guardProcessPipe(
            piped as ProcessPromise,
            effectiveCwd,
            buildHaltedStage,
            abortChain
          );
        }
        return piped;
      },
    });

  Object.defineProperty(proc, "pipe", {
    value: wrapPipeFn(originalPipe),
    configurable: true,
    enumerable: false,
    writable: true,
  });
  return proc;
}

export function createZxRunner(deps: ZxRunnerDeps): ZxRunner {
  const cancellableSleep = createCancellableSleep(deps.signal);
  const scopedFetch = createCancellableFetch(deps.signal, deps.isCancelled);

  const scopedRetry = (async <T>(
    count: number,
    durationOrCallback: Duration | Generator<number> | (() => Promise<T> | T),
    maybeCallback?: () => Promise<T> | T
  ): Promise<T> => {
    const hasDuration = typeof maybeCallback === "function";
    const callback = hasDuration
      ? maybeCallback
      : (durationOrCallback as () => Promise<T> | T);
    const delaySource = hasDuration
      ? (durationOrCallback as Duration | Generator<number>)
      : 0;

    if (typeof callback !== "function") {
      throw new Error("zx.retry: callback function is required.");
    }
    const maxAttempts = Math.max(1, Math.floor(count));
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (deps.isCancelled() || deps.signal.aborted) {
        throw new Error("Workflow cancelled by user");
      }
      try {
        return await callback();
      } catch (err) {
        lastError = err;
        if (deps.isCancelled() || deps.signal.aborted || attempt === maxAttempts) {
          throw err;
        }
        let delayMs = 0;
        if (
          delaySource &&
          typeof delaySource === "object" &&
          typeof (delaySource as Generator<number>).next === "function"
        ) {
          const next = (delaySource as Generator<number>).next();
          delayMs = typeof next.value === "number" ? next.value : 0;
        } else if (delaySource !== 0) {
          delayMs = parseDurationMs(delaySource as Duration);
        }
        if (delayMs > 0) {
          await cancellableSleep(delayMs);
        }
      }
    }

    throw lastError;
  }) as ZxRetryFn;

  async function runScopedZx<T>(
    fn: (ctx: ZxNamespace) => Promise<T> | T,
    options: ZxScopeOptions = {}
  ): Promise<T> {
    if (deps.isCancelled() || deps.signal.aborted) {
      throw new Error("Workflow cancelled by user");
    }
    if (typeof fn !== "function") {
      throw new Error(
        "zx(fn): expected a callback function, e.g. await zx(async ({ $, cd, YAML, fetch }) => { ... })."
      );
    }

    let currentCwd = options.cwd ? resolve(deps.baseCwd, options.cwd) : deps.baseCwd;
    const scopeEnv: Record<string, string | undefined> = {
      ...process.env,
      ...options.env,
    };
    const defaultTimeoutMs = options.timeoutMs ?? deps.defaultTimeoutMs ?? 120_000;

    const cd = (dir: string | ProcessOutput): string => {
      const rawDir =
        typeof dir === "string" ? dir : String(dir?.stdout ?? dir ?? "").trim();
      if (!rawDir) {
        throw new Error("zx.cd: directory path must not be empty.");
      }
      const nextDir = resolve(currentCwd, rawDir);
      if (!existsSync(nextDir)) {
        throw new Error(`zx.cd: directory does not exist: ${nextDir}`);
      }
      if (!statSync(nextDir).isDirectory()) {
        throw new Error(`zx.cd: path is not a directory: ${nextDir}`);
      }
      currentCwd = nextDir;
      return currentCwd;
    };

    const runTemplate = (
      pieces: TemplateStringsArray,
      args: unknown[],
      overrideOpts?: ZxCommandOptions
    ): ProcessPromise => {
      if (deps.isCancelled() || deps.signal.aborted) {
        throw new Error("Workflow cancelled by user");
      }

      const hostPieces = toHostTemplateStringsArray(pieces);
      const displayCommand = formatCommandPreview(hostPieces, args);

      try {
        assertZxCommandAllowed(hostPieces, args);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        deps.recordGateFinish(displayCommand || "zx $", 126, error.message);
        throw error;
      }

      const effectiveCwd = overrideOpts?.cwd
        ? resolve(currentCwd, overrideOpts.cwd)
        : currentCwd;
      const effectiveEnv = overrideOpts?.env
        ? { ...scopeEnv, ...overrideOpts.env }
        : { ...scopeEnv };
      const effectiveTimeout: Duration =
        overrideOpts?.timeout ?? overrideOpts?.timeoutMs ?? defaultTimeoutMs;

      deps.recordGateStart(displayCommand);

      const cmdAbort = new AbortController();
      const onRunAbort = () => {
        cmdAbort.abort(deps.signal.reason ?? new Error("Workflow cancelled by user"));
      };
      if (deps.signal.aborted) {
        onRunAbort();
      } else {
        deps.signal.addEventListener("abort", onRunAbort, { once: true });
      }
      const detachAbortListener = () => {
        deps.signal.removeEventListener("abort", onRunAbort);
      };

      const proc = zxDollar({
        cwd: effectiveCwd,
        env: effectiveEnv,
        signal: cmdAbort.signal,
        input: overrideOpts?.input,
        nothrow: overrideOpts?.nothrow ?? false,
        quiet: overrideOpts?.quiet ?? true,
        verbose: false,
        timeout: effectiveTimeout,
        detached: process.platform !== "win32",
        delimiter: overrideOpts?.delimiter,
      })(hostPieces, ...args);

      let rejectedByPipeGuardrail = false;

      guardProcessPipe(
        proc,
        effectiveCwd,
        (pipePieces, pipeArgs) => {
          const hostPipePieces = toHostTemplateStringsArray(pipePieces);
          const pipedPreview = formatCommandPreview(hostPipePieces, pipeArgs);
          try {
            assertZxCommandAllowed(hostPipePieces, pipeArgs);
          } catch (err) {
            rejectedByPipeGuardrail = true;
            const error = err instanceof Error ? err : new Error(String(err));
            deps.recordGateFinish(pipedPreview || displayCommand, 126, error.message);
            throw error;
          }
          return zxDollar({
            halt: true,
            cwd: effectiveCwd,
            env: effectiveEnv,
            signal: cmdAbort.signal,
            quiet: overrideOpts?.quiet ?? true,
            verbose: false,
            timeout: effectiveTimeout,
            detached: process.platform !== "win32",
            delimiter: overrideOpts?.delimiter,
          })(hostPipePieces, ...pipeArgs);
        },
        () => {
          rejectedByPipeGuardrail = true;
          cmdAbort.abort(new Error("Piped command rejected by workflow guardrail"));
        }
      );

      void Promise.prototype.then.call(
        proc,
        (out: ProcessOutput) => {
          detachAbortListener();
          if (rejectedByPipeGuardrail) return;
          const code = out?.exitCode ?? 0;
          deps.recordGateFinish(displayCommand, code, extractProcessOutputText(out));
        },
        (err: unknown) => {
          detachAbortListener();
          if (rejectedByPipeGuardrail) return;
          const { exitCode, output } = extractErrorOutputText(err);
          deps.recordGateFinish(displayCommand, exitCode, output);
        }
      );

      return proc;
    };

    const scopedDollar = ((
      first: TemplateStringsArray | ZxCommandOptions,
      ...rest: unknown[]
    ) => {
      if (isTemplateLiteralCall(first)) {
        return runTemplate(first, rest);
      }
      const overrideOpts = (first ?? {}) as ZxCommandOptions;
      return (pieces: TemplateStringsArray, ...args: unknown[]) =>
        runTemplate(pieces, args, overrideOpts);
    }) as ZxShell;

    const scopedFs = wrapFsObject(zxFs, () => currentCwd);
    const scopedGlob = ((patterns: Parameters<typeof zxGlob>[0], globOpts?: Parameters<typeof zxGlob>[1]) =>
      zxGlob(patterns, { cwd: currentCwd, ...globOpts })) as typeof zxGlob;

    const ctx: ZxNamespace = {
      $: scopedDollar,
      cd,
      cwd: () => currentCwd,
      env: scopeEnv,
      fs: scopedFs,
      YAML,
      fetch: scopedFetch,
      retry: scopedRetry,
      expBackoff,
      sleep: cancellableSleep,
      glob: scopedGlob,
      path: zxPath,
      quote,
      which,
    };

    return await fn(ctx);
  }

  return Object.assign(runScopedZx, {
    YAML,
    expBackoff,
    path: zxPath,
    quote,
    which,
  });
}
