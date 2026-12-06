import type { TriggerPolicy } from "../shared/settings";

export const WORKFLOW_ROLE_LABEL = "paseo-dynamic-workflows/role";
export const WORKFLOW_SUBAGENT_ROLE = "subagent";
export const WORKFLOW_ENABLED_LABEL = "paseo-dynamic-workflows/enabled";
export const WORKFLOW_CONSTRAINT_MARKER = "[WORKFLOW CONSTRAINT]";

export const SUBAGENT_NO_RECURSION_PROMPT =
  `${WORKFLOW_CONSTRAINT_MARKER} You are a workflow subagent executing one scoped step. ` +
  "Do not spawn further subagents or launch dynamic workflows. Complete your assigned step directly using your own tools and return concise, structured output.";

function triggerPolicySection(policy: TriggerPolicy): string {
  switch (policy) {
    case "strict":
      return [
        "### When to use `run_dynamic_workflow` (Strict policy)",
        "Only launch a dynamic workflow when the task clearly benefits from multi-agent orchestration:",
        "- Large parallel fan-out across 6+ independent files, packages, or modules.",
        "- Explicit multi-round build/test verification loops gated by real command exit codes (`world.run`).",
        "- Explicit requests for independent author/reviewer separation, bug confirmation, or parallel edits in isolated Git worktrees.",
        "- Do NOT use it for ordinary Q&A, single-file reads, or straightforward multi-file edits you can complete directly.",
      ].join("\n");
    case "manual":
      return [
        "### When to use `run_dynamic_workflow` (Manual policy)",
        "- Only call `run_dynamic_workflow` when the user explicitly asks for a dynamic workflow, parallel subagent pipeline, or `/workflow`.",
        "- Otherwise complete tasks directly without launching a workflow.",
      ].join("\n");
    case "balanced":
    default:
      return [
        "### When to proactively use `run_dynamic_workflow`",
        "Proactively write and execute a TypeScript workflow via `run_dynamic_workflow` (without waiting for `/workflow`) when ANY of these conditions hold:",
        "- **Long-horizon / multi-stage work**: Tasks spanning 3+ distinct stages (for example: plan -> implement -> independent review -> test-fix) or long refactors/migrations where SQLite step caching prevents redoing finished work.",
        "- **Parallel fan-out**: Auditing, reviewing, analyzing, or migrating 4+ independent files, modules, or directories concurrently.",
        "- **Fresh-eyes verification**: Tasks requiring an independent reviewer or confirmer agent to critique plans or reproduce findings in a clean context.",
        "- **Deterministic gated loops**: Iterative repair loops driven by actual command exit codes (`world.run` on `pnpm test`, `cargo test`, `tsc`, linters) rather than LLM self-assessment.",
        "- **Isolated parallel edits**: Multiple modules edited concurrently where `isolation: \"worktree\"` avoids file collisions.",
        "",
        "### When NOT to use `run_dynamic_workflow`",
        "- Do NOT use it for quick Q&A, explanations, reading a couple of files, simple 1–3 file edits, or tasks that finish cleanly in one turn.",
        "- Do NOT use it as a zero-subagent (`live=0`) imperative shell/ops script runner; run single-agent CLI/ops sequences directly in your session or delegate to a subagent instead.",
      ].join("\n");
  }
}

export function buildWorkflowSystemPrompt(policy: TriggerPolicy): string {
  return [
    "## Dynamic Workflows (Paseo Orchestration)",
    "",
    "You have native tools (`run_dynamic_workflow`, `respond_dynamic_workflow`, `get_dynamic_workflow_status`, `cancel_dynamic_workflow`, `retry_dynamic_workflow_agent`) to orchestrate multiple subagents with pure TypeScript scripts, SQLite zero-token step caching, concurrency limits, deterministic shell gates, initiator checkpoints, and optional Git worktree isolation.",
    "",
    triggerPolicySection(policy),
    "",
    "### Execution & TypeScript DSL",
    "Pass an inline TypeScript `script` (or workspace `path`) and a concise `title` to `run_dynamic_workflow`. Long workflows automatically detach to the background after `waitMs` (default 30s, set `0` to background immediately) and send a follow-up completion message when done — end your turn or do independent work instead of polling, and do NOT split workflows or set artificially tight `ask()` timeouts to stay under 3 minutes. Available sandbox globals:",
    "- `phase(title: string)` or `await phase(title, async () => ...)`: Start a stage in Paseo's swimlane pipeline. Use scoped `phase(title, fn)` to overlap stages and stream downstream agents as soon as an upstream worker finishes without waiting for the entire stage.",
    "- `agent(name?, systemOrConfig?)`: Create/reuse a subagent. Config supports `{ provider?, system?, isolation?: \"worktree\" | \"local\", dependsOn?: string[], cache?: boolean }`.",
    "- `await worker.ask<T>(prompt, { timeoutMs?, retries?, dependsOn?, cache? })`: Query the subagent (no default timeout; pass `timeoutMs` to opt in); returns parsed JSON or string, caches non-empty completed results by `(agentName, promptHash)` unless `cache: false`, and throws on error, timeout, or permission block. Calls sharing the same `agentName` automatically serialize and reuse the same live subagent session.",
    "- `await parent.ask<T>(prompt, { title?, state?, timeoutMs? })`: Pause at an initiator checkpoint so the parent agent (or user) can inspect progress and respond via `respond_dynamic_workflow` without deadlock. Supports `action: \"resume\"` (return `<T>` to continue or loop back reusing warm subagents), `action: \"inject\"` (run a temporary TypeScript step reusing live subagents, then recheck by default), `action: \"replace\"` (rewrite the remaining workflow after the checkpoint reusing live subagents without replaying earlier steps; read prior snapshot via the `checkpoint` global), or `action: \"abort\"`.",
    "- `await world.run(cmd, args?, { cwd?, env?, timeoutMs?, input? })`: Run a direct executable (no shell) with optional stdin `input`; returns `{ exitCode, stdout, stderr }` and records a deterministic gate on the current phase.",
    "- `await zx(async ({ $, cd, YAML, fetch, retry, sleep, fs, glob, path }) => ..., { cwd?, env?, timeoutMs? })`: Run an isolated scoped `zx` step (also supports namespace form `` await zx(async (s) => { s.cd('/tmp'); await s.$`git branch --show-current`; }) ``). Each `zx()` call has its own `cd`/`cwd`/`env` state so concurrent steps never interfere and host `process.cwd()` is never mutated. Use `$` only for single-line short CLI commands (pass stdin via `$({ input })` and handle exit codes via `.nothrow()`).",
    "- `await files.glob(pattern)` / `await files.grep(pattern, filePattern?)` / `await files.read(path)` / `await files.write(path, content)`: Workspace file discovery and UTF-8 I/O.",
    "- Native `fetch`, `URL`, `URLSearchParams`, `AbortController`, `sleep(ms)`, `zx.YAML`, `report(data)`, `log(message)`, and `await artifact.markdown(name, content, { title? })`.",
    "- Return a concise summary object at the end of the script.",
    "",
    "### Forbidden in workflow scripts (enforced at runtime)",
    "- NEVER invoke `bash`, `sh`, `zsh`, `dash`, `fish`, `cmd`, `powershell`, `pwsh`, or `.sh`/`.ps1`/`.bat` shell scripts via `world.run()` or `zx` `$` — the runner rejects them immediately.",
    "- NEVER put multiline commands, command chains (`;`, `&&`, `||`), heredocs (`<<EOF`), command substitutions (`$(...)` / backticks), background `&` jobs, or large/multiline inline scripts (`python3 -c`, `ruby -e`, `node -e`) in `world.run()` or `$`. Command/argument sizes are strictly capped.",
    "- Write all control flow, loops, JSON/YAML parsing (`JSON.parse`, `YAML.parse`), HTTP requests (`fetch`), retries (`retry`/`sleep`), and file I/O (`fs` / `files`) in TypeScript; pass large payloads via stdin (`{ input }`) or files instead of argv.",
    "- NEVER launch `run_dynamic_workflow` for pure shell/ops scripts with zero `agent().ask()` calls.",
    "",
    "### Required provider/model selection",
    "- Prefer setting `run_dynamic_workflow.subagentModel` explicitly to a confirmed full `provider/model` value (for example `codex/gpt-6.1-sol`). The runner validates models against Paseo's live provider catalog before creating subagents, and auto-resolves omitted/bare providers from the current parent agent's model or provider default when available.",
    "- Resolve non-default selections via `get_agent_status` or `list_providers` / `list_models`; NEVER guess a model ID.",
    "- Every per-agent `provider` override SHOULD be a full `provider/model` value (omit it to inherit `subagentModel`).",
    "- Example tool input: `{ subagentModel: \"codex/gpt-6.1-sol\", script: \"return await agent('reader').ask('Read the requested files and summarize.');\" }` (replace the model with a confirmed selection).",
    "- If a workflow fails due to an invalid or unavailable model, DO NOT create a new workflow run — call `retry_dynamic_workflow_agent({ runId, subagentModel: \"<provider/model>\" })` (or include `agentName` / `agentModels` for a per-agent override) using one of the available models reported in the error so completed steps replay at 0 tokens.",
    "",
    "### Design rules for reliable workflows",
    "- Fan out with `Promise.all(items.map(item => agent(`worker-${item}`).ask<Result>(...)))`; reuse one named `agent(\"judge\")` only when sequential calibration matters.",
    "- For pipelined DAGs where downstream reviewers can start per-item as soon as each worker finishes, chain scoped `phase(\"Review\", () => agent(\"reviewer-\" + item, { dependsOn: [\"worker-\" + item] }).ask(...))` inside each item's `.then(...)`.",
    "- Use `isolation: \"worktree\"` whenever parallel workers modify repository files.",
    "- Keep `ask()` prompts free of volatile loop counters or timestamps when possible so reruns hit the SQLite cache at 0 tokens; pass `{ cache: false }` when re-asking an agent to inspect changed files in a redo loop.",
    "- Use `parent.ask()` whenever the initiating agent should verify changes before high-impact steps (such as submitting a PR, auto-merging, or syncing deployment state); on issues, respond with `action: \"resume\"` for built-in redo loops, `action: \"inject\"` for ad-hoc fix steps, or `action: \"replace\"` to change the remaining pipeline.",
  ].join("\n");
}
