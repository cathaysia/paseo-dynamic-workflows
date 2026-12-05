import type {
  Duration,
  ProcessOutput,
  ProcessPromise,
  YAML,
  expBackoff,
  fs,
  glob,
  path,
  quote,
  which,
} from "zx";

export interface AgentConfig {
  provider?: string;
  model?: string;
  system?: string;
  isolation?: "worktree" | "local";
  dependsOn?: string[];
  cache?: boolean;
}

export interface AskOptions {
  timeoutMs?: number;
  retries?: number;
  dependsOn?: string[];
  cache?: boolean;
}

export interface AgentInstance {
  readonly name: string;
  ask<T = string>(prompt: string, options?: AskOptions): Promise<T>;
}

export interface WorldRunOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  input?: string;
}

export interface WorldRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface WorldContext {
  run(
    command: string,
    args?: string[],
    options?: WorldRunOptions
  ): Promise<WorldRunResult>;
}

export interface FilesContext {
  glob(pattern: string, options?: { cwd?: string }): Promise<string[]>;
  grep(
    pattern: string,
    filePattern?: string,
    options?: { cwd?: string }
  ): Promise<Array<{ path: string; line: number; match: string }>>;
  read(filePath: string, options?: { cwd?: string }): Promise<string>;
  write(
    filePath: string,
    content: string,
    options?: { cwd?: string }
  ): Promise<string>;
}

export interface ArtifactOptions {
  title?: string;
}

export interface ArtifactContext {
  markdown(
    name: string,
    content: string,
    options?: ArtifactOptions
  ): Promise<string>;
}

export interface ZxCommandOptions {
  cwd?: string;
  env?: Record<string, string>;
  input?: string | Buffer | ProcessOutput | ProcessPromise;
  nothrow?: boolean;
  quiet?: boolean;
  timeoutMs?: number;
  timeout?: Duration;
  delimiter?: string | RegExp;
}

export interface ZxShell {
  (pieces: TemplateStringsArray, ...args: unknown[]): ProcessPromise;
  (options: ZxCommandOptions): (
    pieces: TemplateStringsArray,
    ...args: unknown[]
  ) => ProcessPromise;
}

export interface ZxScopeOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}

export interface ZxRetryFn {
  <T>(count: number, callback: () => Promise<T> | T): Promise<T>;
  <T>(
    count: number,
    duration: Duration | Generator<number>,
    callback: () => Promise<T> | T
  ): Promise<T>;
}

export interface ZxNamespace {
  readonly $: ZxShell;
  cd(dir: string | ProcessOutput): string;
  cwd(): string;
  readonly env: Record<string, string | undefined>;
  readonly fs: typeof fs;
  readonly YAML: typeof YAML;
  readonly fetch: typeof globalThis.fetch;
  readonly retry: ZxRetryFn;
  readonly expBackoff: typeof expBackoff;
  sleep(duration: Duration): Promise<void>;
  readonly glob: typeof glob;
  readonly path: typeof path;
  readonly quote: typeof quote;
  readonly which: typeof which;
}

export interface ZxRunner {
  <T>(
    fn: (ctx: ZxNamespace) => Promise<T> | T,
    options?: ZxScopeOptions
  ): Promise<T>;
  readonly YAML: typeof YAML;
  readonly expBackoff: typeof expBackoff;
  readonly path: typeof path;
  readonly quote: typeof quote;
  readonly which: typeof which;
}

export interface ParentAskOptions {
  title?: string;
  state?: unknown;
  timeoutMs?: number;
}

export interface CheckpointSnapshot {
  readonly id: string;
  readonly title?: string;
  readonly phase?: string;
  readonly prompt: string;
  readonly state?: unknown;
  readonly createdAt: number;
}

export interface ParentContext {
  ask<T = unknown>(prompt: string, options?: ParentAskOptions): Promise<T>;
}

export interface PhaseScopeContext {
  agent: (name?: string, configOrSystem?: string | AgentConfig) => AgentInstance;
  world: WorldContext;
  zx: ZxRunner;
  parent: ParentContext;
}

export interface PhaseFn {
  (title: string): void;
  <T>(title: string, fn: (ctx: PhaseScopeContext) => Promise<T> | T): Promise<T>;
}
