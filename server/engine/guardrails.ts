import { basename } from "node:path";

export const MAX_WORLD_RUN_TOTAL_ARGS_LENGTH = 2048;
export const MAX_WORLD_RUN_SINGLE_ARG_LENGTH = 1024;
export const MAX_INLINE_INTERPRETER_CODE_LENGTH = 256;
export const MAX_ZX_STATIC_COMMAND_LENGTH = 512;
export const MAX_ZX_TOTAL_COMMAND_LENGTH = 1024;

const BANNED_SHELL_BINARIES = new Set([
  "bash",
  "sh",
  "zsh",
  "dash",
  "fish",
  "ksh",
  "csh",
  "tcsh",
  "ash",
  "mksh",
  "rbash",
  "cmd",
  "powershell",
  "pwsh",
]);

const BANNED_SHELL_SCRIPT_EXTENSIONS = [
  ".sh",
  ".bash",
  ".zsh",
  ".ksh",
  ".csh",
  ".tcsh",
  ".fish",
  ".bat",
  ".cmd",
  ".ps1",
];

const BANNED_SHELL_KEYWORDS = new Set([
  "if",
  "for",
  "while",
  "until",
  "case",
  "function",
  "eval",
  "source",
  ".",
]);

const INLINE_CODE_INTERPRETERS = new Set([
  "python",
  "python2",
  "python3",
  "ruby",
  "perl",
  "php",
  "node",
  "nodejs",
  "deno",
  "bun",
  "osascript",
  "lua",
]);

const INLINE_CODE_FLAGS = new Set(["-c", "-e", "--eval", "-p", "--print"]);

interface WrapperSpec {
  flagsWithValue: ReadonlySet<string>;
  skipEnvAssignments?: boolean;
  skipPositionalCount?: number;
}

const WRAPPER_SPECS: Record<string, WrapperSpec> = {
  env: {
    flagsWithValue: new Set(["-u", "-C", "-S"]),
    skipEnvAssignments: true,
  },
  sudo: {
    flagsWithValue: new Set(["-u", "-g", "-h", "-p", "-C"]),
  },
  timeout: {
    flagsWithValue: new Set(["-k", "-s", "--signal", "--kill-after"]),
    skipPositionalCount: 1,
  },
  nice: {
    flagsWithValue: new Set(["-n"]),
  },
  nohup: { flagsWithValue: new Set() },
  command: { flagsWithValue: new Set() },
  exec: { flagsWithValue: new Set() },
  time: { flagsWithValue: new Set() },
};

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

function normalizeBinaryName(rawCommand: string): string {
  const cleaned = rawCommand.trim().replace(/^['"]|['"]$/g, "");
  const base = basename(cleaned).toLowerCase();
  return base.replace(/\.exe$/i, "");
}

function isShellScriptPath(rawCommand: string): boolean {
  const cleaned = rawCommand.trim().replace(/^['"]|['"]$/g, "").toLowerCase();
  return BANNED_SHELL_SCRIPT_EXTENSIONS.some((ext) => cleaned.endsWith(ext));
}

function skipWrapperPrefix(args: readonly string[], spec: WrapperSpec): number {
  let idx = 0;
  while (idx < args.length) {
    const token = args[idx];
    if (token === "--") {
      idx++;
      break;
    }
    if (spec.flagsWithValue.has(token)) {
      idx += 2;
      continue;
    }
    if (token.startsWith("-")) {
      idx++;
      continue;
    }
    if (spec.skipEnvAssignments && ENV_ASSIGNMENT_RE.test(token)) {
      idx++;
      continue;
    }
    break;
  }
  if (spec.skipPositionalCount) {
    idx += spec.skipPositionalCount;
  }
  return idx;
}

function unwrapCommandInvocation(
  command: string,
  args: readonly string[]
): { command: string; args: string[] } {
  let currentCmd = command.trim();
  let currentArgs = [...args];

  for (let depth = 0; depth < 8; depth++) {
    if (ENV_ASSIGNMENT_RE.test(currentCmd) && currentArgs.length > 0) {
      currentCmd = currentArgs[0];
      currentArgs = currentArgs.slice(1);
      continue;
    }

    const spec = WRAPPER_SPECS[normalizeBinaryName(currentCmd)];
    if (!spec || currentArgs.length === 0) {
      break;
    }

    const nextIdx = skipWrapperPrefix(currentArgs, spec);
    if (nextIdx >= currentArgs.length) {
      break;
    }
    currentCmd = currentArgs[nextIdx];
    currentArgs = currentArgs.slice(nextIdx + 1);
  }

  return { command: currentCmd, args: currentArgs };
}

function assertExecutableAndInlineArgs(
  rawCommand: string,
  rawArgs: readonly string[],
  surface: "world.run" | "zx $"
): void {
  const trimmed = rawCommand.trim();
  if (!trimmed) {
    throw new Error(`${surface}: command must not be empty.`);
  }

  const { command, args } = unwrapCommandInvocation(trimmed, rawArgs);
  const bin = normalizeBinaryName(command);

  if (BANNED_SHELL_KEYWORDS.has(bin)) {
    throw new Error(
      `${surface}: shell keyword '${bin}' is forbidden in workflow commands. Write control flow and parsing directly in TypeScript.`
    );
  }

  if (BANNED_SHELL_BINARIES.has(bin)) {
    throw new Error(
      `${surface}: shell interpreter '${bin}' is disabled in workflows. Call CLI executables directly via world.run(cmd, args) or single-line zx(async ({ $, cd, YAML, fetch, retry, sleep, fs }) => ...), and write control flow/parsing in TypeScript.`
    );
  }

  if (isShellScriptPath(command)) {
    throw new Error(
      `${surface}: shell script '${command}' is disabled in workflows. Implement verification and orchestration logic in TypeScript using zx(...) and direct CLI calls.`
    );
  }

  if (INLINE_CODE_INTERPRETERS.has(bin)) {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      let flag: string | null = null;
      let payload: string | null = null;

      if (INLINE_CODE_FLAGS.has(arg)) {
        flag = arg;
        payload = args[i + 1] ?? "";
      } else {
        for (const f of INLINE_CODE_FLAGS) {
          if (arg.startsWith(`${f}=`)) {
            flag = f;
            payload = arg.slice(f.length + 1);
            break;
          }
        }
      }

      if (flag !== null && payload !== null) {
        if (/[\r\n]/.test(payload) || payload.length > MAX_INLINE_INTERPRETER_CODE_LENGTH) {
          throw new Error(
            `${surface}: multiline or oversized inline script (${payload.length} chars) passed to '${bin} ${flag}' is disabled (limit ${MAX_INLINE_INTERPRETER_CODE_LENGTH} chars). Parse JSON/YAML, make HTTP calls, and process files directly in TypeScript.`
          );
        }
      }
    }
  }
}

export function assertWorldRunAllowed(
  command: string,
  args: readonly string[] = []
): void {
  if (!command || !command.trim()) {
    throw new Error("world.run: command must not be empty.");
  }

  assertExecutableAndInlineArgs(command, args, "world.run");

  let totalArgsLength = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = String(args[i] ?? "");
    if (arg.length > MAX_WORLD_RUN_SINGLE_ARG_LENGTH) {
      throw new Error(
        `world.run('${command}'): argument[${i}] length (${arg.length} chars) exceeds the ${MAX_WORLD_RUN_SINGLE_ARG_LENGTH}-char limit. Pass large payloads via options.input (stdin) or files instead of stuffing scripts into argv.`
      );
    }
    totalArgsLength += arg.length;
  }

  if (totalArgsLength > MAX_WORLD_RUN_TOTAL_ARGS_LENGTH) {
    throw new Error(
      `world.run('${command}'): total arguments length (${totalArgsLength} chars) exceeds the ${MAX_WORLD_RUN_TOTAL_ARGS_LENGTH}-char limit. Pass large payloads via options.input (stdin) or files instead of stuffing scripts into argv.`
    );
  }
}

function stringifyZxArg(arg: unknown): string {
  if (Array.isArray(arg)) {
    return arg.map((item) => stringifyZxArg(item)).join(" ");
  }
  if (arg === null || arg === undefined) return "";
  return String(arg);
}

interface ScannedTemplate {
  segments: string[][];
}

function scanZxTemplate(
  pieces: readonly string[],
  args: readonly unknown[]
): ScannedTemplate {
  const segments: string[][] = [];
  let currentSegment: string[] = [];
  let currentToken = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  const flushToken = () => {
    if (currentToken.length > 0) {
      currentSegment.push(currentToken);
      currentToken = "";
    }
  };

  const flushSegment = () => {
    flushToken();
    if (currentSegment.length > 0) {
      segments.push(currentSegment);
      currentSegment = [];
    }
  };

  for (let pIdx = 0; pIdx < pieces.length; pIdx++) {
    const rawPiece = pieces[pIdx];
    const piece =
      pIdx === 0 && pieces.length === 1
        ? rawPiece.trim()
        : pIdx === 0
          ? rawPiece.trimStart()
          : pIdx === pieces.length - 1
            ? rawPiece.trimEnd()
            : rawPiece;

    for (let i = 0; i < piece.length; i++) {
      const ch = piece[i];
      const next = piece[i + 1];

      if (escaped) {
        currentToken += ch;
        escaped = false;
        continue;
      }

      if (inSingle) {
        if (ch === "'") {
          inSingle = false;
        } else {
          currentToken += ch;
        }
        continue;
      }

      if (ch === "\\") {
        escaped = true;
        continue;
      }

      if (inDouble) {
        if (ch === '"') {
          inDouble = false;
          continue;
        }
        if ((ch === "$" && next === "(") || ch === "`") {
          throw new Error(
            "zx $: shell command substitution ('$(...)' / backticks) is disabled. Run separate await $`...` calls and combine values in TypeScript."
          );
        }
        currentToken += ch;
        continue;
      }

      if (ch === "'") {
        inSingle = true;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        continue;
      }
      if ((ch === "$" && next === "(") || ch === "`") {
        throw new Error(
          "zx $: shell command substitution ('$(...)' / backticks) is disabled. Run separate await $`...` calls and combine values in TypeScript."
        );
      }
      if (ch === "<" && next === "<") {
        throw new Error(
          "zx $: shell heredocs ('<<') are disabled. Pass stdin payloads cleanly via $({ input: payload })`...` or world.run(cmd, args, { input })."
        );
      }
      if (ch === ";") {
        throw new Error(
          "zx $: command chaining with ';' is disabled. Execute each command as its own await $`...` statement in TypeScript."
        );
      }
      if (ch === "&" && next === "&") {
        throw new Error(
          "zx $: command chaining with '&&' is disabled. Use cd(...) and separate await $`...` statements in TypeScript."
        );
      }
      if (ch === "|" && next === "|") {
        throw new Error(
          "zx $: command chaining with '||' is disabled. Handle errors with try/catch or .nothrow() in TypeScript."
        );
      }
      if (ch === "&") {
        const prev = piece[i - 1];
        const isRedirection = prev === ">" || prev === "<" || next === ">";
        if (!isRedirection) {
          throw new Error(
            "zx $: background shell jobs ('&') are disabled in workflows to prevent unmanaged orphan processes."
          );
        }
        currentToken += ch;
        continue;
      }
      if (ch === "|") {
        flushSegment();
        continue;
      }
      if (/\s/.test(ch)) {
        flushToken();
        continue;
      }

      currentToken += ch;
    }

    if (pIdx < args.length) {
      const arg = args[pIdx];
      if (!inSingle && !inDouble && Array.isArray(arg)) {
        flushToken();
        for (const item of arg) {
          const itemStr = stringifyZxArg(item);
          if (itemStr.length > 0) {
            currentSegment.push(itemStr);
          }
        }
      } else {
        currentToken += stringifyZxArg(arg);
      }
    }
  }

  flushSegment();
  return { segments };
}

export function assertZxCommandAllowed(
  pieces: readonly string[],
  args: readonly unknown[]
): void {
  if (!pieces || pieces.length === 0) {
    throw new Error("zx $: command must not be empty.");
  }

  const normalizedPieces = pieces.map((piece, idx) => {
    let out = piece;
    if (idx === 0) out = out.trimStart();
    if (idx === pieces.length - 1) out = out.trimEnd();
    return out;
  });

  if (normalizedPieces.some((p) => /[\r\n]/.test(p))) {
    throw new Error(
      "zx $: multiline commands are disabled. Run single-line CLI commands with $ and write loops, conditionals, and data processing in TypeScript."
    );
  }

  const staticText = normalizedPieces.join(" ").trim();
  if (!staticText && args.length === 0) {
    throw new Error("zx $: command must not be empty.");
  }
  if (staticText.length > MAX_ZX_STATIC_COMMAND_LENGTH) {
    throw new Error(
      `zx $: command template (${staticText.length} chars) exceeds the ${MAX_ZX_STATIC_COMMAND_LENGTH}-char limit. Keep each $ call to one short CLI command and orchestrate in TypeScript.`
    );
  }

  let totalLength = staticText.length;
  for (const arg of args) {
    totalLength += stringifyZxArg(arg).length;
  }
  if (totalLength > MAX_ZX_TOTAL_COMMAND_LENGTH) {
    throw new Error(
      `zx $: rendered command (${totalLength} chars) exceeds the ${MAX_ZX_TOTAL_COMMAND_LENGTH}-char limit. Pass large data via $({ input }) or files instead of command arguments.`
    );
  }

  const { segments } = scanZxTemplate(normalizedPieces, args);
  if (segments.length === 0) {
    throw new Error("zx $: command must not be empty.");
  }

  for (const segment of segments) {
    const [cmd, ...cmdArgs] = segment;
    if (!cmd) continue;
    assertExecutableAndInlineArgs(cmd, cmdArgs, "zx $");
  }
}
