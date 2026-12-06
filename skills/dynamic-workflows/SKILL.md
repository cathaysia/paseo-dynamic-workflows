---
name: dynamic-workflows
description: "Orchestrate multi-agent TypeScript workflows in Paseo with native agent tools (run_dynamic_workflow), parallel subagent fan-out, SQLite zero-token step caching, deterministic world.run() command gates, fresh-eyes review loops, and Git worktree isolation."
when_to_use: "Proactively invoke run_dynamic_workflow for long-horizon multi-stage tasks (3+ phases), parallel fan-out across 4+ files/modules, independent author-vs-reviewer verification, iterative build/test-gated repair loops, or concurrent multi-module edits requiring worktree isolation. Skip for quick Q&A or small 1-3 file edits."
---

# Dynamic Workflows in Paseo

Dynamic Workflows let you orchestrate multiple Paseo coding agents using pure TypeScript scripts executed through the native `run_dynamic_workflow` tool (or `/workflow <path>` from the composer).

## When to Proactively Use `run_dynamic_workflow`

Invoke `run_dynamic_workflow` automatically when ANY of these conditions hold:
- **Long-horizon / multi-stage tasks (3+ phases)**: Feature planning -> implementation -> independent review -> test/build verification, or large migrations where SQLite step caching prevents redoing finished work.
- **Parallel fan-out (4+ files/modules)**: Auditing, reviewing, analyzing, or migrating independent files concurrently.
- **Fresh-eyes review & confirmation**: Separating author/planner from reviewer/confirmer so findings are reproduced in a clean context.
- **Deterministic command-gated repair loops**: Driving fix iterations with real `world.run()` exit codes (`pnpm test`, `cargo test`, `tsc --noEmit`) rather than LLM self-assessment.
- **Parallel edits with Git worktree isolation**: Editing multiple modules simultaneously via `isolation: "worktree"`.

### When NOT to Use
- Simple questions, explanations, reading 1-2 files, or small 1-3 file edits that complete cleanly in a single turn.
- Pure imperative ops / CLI scripts with zero `agent().ask()` calls (`live=0`). Run those directly in your session or delegate to a subagent instead of stuffing a long runbook into `run_dynamic_workflow`.

## Available Agent Tools

- `run_dynamic_workflow({ title?, script?, path?, maxConcurrency?, subagentModel?, waitMs?, notifyOnFinish? })`: Run an inline TypeScript workflow script or a `.ts` file in the workspace. Waits up to `waitMs` (default 30s, max 120s, `0` for immediate background) and then detaches cleanly without cancelling; when `notifyOnFinish` is true (default), Paseo sends a follow-up message on checkpoints or once the background run finishes. End your turn or work on independent tasks instead of polling.
- `respond_dynamic_workflow({ runId, checkpointId?, action?, response?, script?, recheck?, reason?, waitMs?, notifyOnFinish? })`: Respond to a workflow paused at `parent.ask()`. Supports `action: "resume"` (return decision/feedback), `action: "inject"` (run a hotfix/extra TypeScript step reusing live subagents, then recheck by default), `action: "replace"` (rewrite the remaining workflow after the checkpoint reusing live subagents without replaying earlier steps), or `action: "abort"`.
- `get_dynamic_workflow_status({ runId?, limit? })`: Inspect one run or list recent runs.
- `retry_dynamic_workflow_agent({ runId, agentName?, subagentModel?, agentModels?, waitMs?, notifyOnFinish? })`: Retry an existing workflow run in place, replaying all other completed asks at 0 tokens. Accepts `subagentModel` and/or `agentModels` to override invalid or unavailable models without creating a new workflow (also detaches cleanly to the background after `waitMs`).
- `cancel_dynamic_workflow({ runId })`: Cancel a running workflow.

## Required Provider/Model Selection

- Prefer explicitly setting `run_dynamic_workflow.subagentModel` to a confirmed full `provider/model` value (e.g. `codex/gpt-6.1-sol`). Before creating subagents, the runner checks Paseo's live provider catalog to verify the provider is available and the model exists; if omitted or bare, it resolves from the parent agent's confirmed model or the provider's default model.
- Use `get_agent_status` or `list_providers` / `list_models` when selecting a non-default model. NEVER guess a model ID.
- Per-agent `provider` overrides should also use `provider/model` format (omit per-agent overrides to inherit `subagentModel`).
- If a run fails due to an invalid or unavailable model, **do NOT recreate the workflow** — call `retry_dynamic_workflow_agent({ runId, subagentModel: "<provider/model>" })` (or pass `agentName` + `subagentModel`, or `agentModels: { [name]: "<provider/model>" }`) using one of the available models reported in the error. Already completed steps replay from SQLite cache at 0 tokens.

Example tool input, when the current agent is confirmed to use `codex/gpt-6.1-sol`:

```json
{
  "subagentModel": "codex/gpt-6.1-sol",
  "script": "return await agent('reader').ask('Read the requested files and summarize.');"
}
```

The scripts below assume this explicit tool-level default. When running a script through `/workflow`, set a confirmed full provider/model in each agent's `provider` configuration, or configure the plugin's default subagent model first.

## TypeScript Sandbox Primitives

- `phase(title)` or `await phase(title, async ({ agent, world, zx, parent }) => ...)`: Marks a stage in Paseo's swimlane pipeline. Scoped `phase(title, fn)` lets stages overlap and stream per-item downstream work without waiting for the entire upstream stage to finish.
- `agent(name?, systemOrConfig?)`: Creates or reuses a subagent (`{ provider?, system?, isolation?: "worktree" | "local", dependsOn?: string[], cache?: boolean }`). Calls using the same `agentName` automatically serialize and keep the same live subagent conversation.
- `agent.ask<T>(prompt, { timeoutMs?, retries?, dependsOn?, cache? })`: Queries a subagent (no default timeout; pass `timeoutMs` to opt in), parses JSON or text into `<T>`, caches non-empty completed results by `(agentName, promptHash)` unless `cache: false`, and fails explicitly on error, timeout, or permission wait.
- `parent.ask<T>(prompt, { title?, state?, timeoutMs? })`: Suspends the workflow at a checkpoint and hands control to the initiating parent agent (immediately if still within `waitMs`, or via a wake-up notification once detached and idle). Responded to with `respond_dynamic_workflow` (`resume`, `inject`, `replace`, or `abort`). Inside `inject`/`replace` scripts, the `checkpoint` global exposes `{ id, title, phase, prompt, state, createdAt }`.
- `world.run(command, args, { cwd?, env?, timeoutMs?, input? })`: Runs a direct executable without a shell (optional stdin via `input`), returns `{ exitCode, stdout, stderr }`, and attaches a deterministic gate badge to the active phase.
- `zx(async ({ $, cd, YAML, fetch, retry, sleep, fs, glob, path }) => ..., { cwd?, env?, timeoutMs? })`: Runs an isolated scoped `zx` block (also supports namespace style `` zx(async (s) => { s.cd('/tmp'); await s.$`git branch --show-current`; }) ``). Each `zx()` call owns an independent `cwd`/`env` scope without mutating host `process.cwd()` or interfering with parallel steps.
- `files.glob(pattern)` / `files.grep(pattern, filePattern?)` / `files.read(path)` / `files.write(path, content)`: Discovers workspace files and reads/writes UTF-8 files.
- Native `fetch`, `URL`, `URLSearchParams`, `AbortController`, `sleep(ms)`, and `zx.YAML`: Built directly into the sandbox — no `curl` or `python3 -c` needed.
- `report(data)` / `log(message)`: Emits structured telemetry entries.
- `artifact.markdown(name, content, { title? })`: Writes a markdown deliverable under `.paseo/artifacts/`.

---

## Forbidden in Workflow Scripts: No Bash, No Shell Scripts, No Escaping Hell

The workflow runtime enforces strict guardrails to eliminate multi-layer quote escaping (`JSON -> TS -> bash -c -> kubectl/jq/python`):

- **NEVER** call `bash`, `sh`, `zsh`, `dash`, `fish`, `cmd`, `powershell`, `pwsh`, or `.sh`/`.ps1`/`.bat` scripts in `world.run()` or `zx` `$`. They are rejected immediately at runtime.
- **NEVER** put multiline scripts, command chaining (`;`, `&&`, `||`), heredocs (`<<EOF`), command substitutions (`$(...)` / backticks), background `&` jobs, or multiline/oversized inline scripts (`python3 -c`, `ruby -e`, `node -e`) in `world.run()` or `$`. Command and argument lengths are capped.
- **Scope note**: These restrictions apply to the **workflow orchestration script itself** — workflow subagents still use their normal coding and terminal tools to complete their assigned steps.
- **Use TypeScript + scoped `zx()` instead**:
  - Replace `bash -c "cd /tmp && git ..."` with `` zx(async ({ $, cd }) => { cd('/tmp'); const b = await $`git branch --show-current`; return b.stdout.trim(); }) ``.
  - Replace `kubectl ... -o jsonpath='...'` / `jq` with `` const pods = JSON.parse((await $`kubectl -n ${ns} get pods -o json`).stdout) ``.
  - Replace `python3 -c 'import yaml ...'` with `YAML.parse(await fs.readFile('deploy.yaml', 'utf-8'))`.
  - Replace `curl` + retry loops with `await retry(5, '1s', () => fetch(url, { headers }))`.
  - Replace `cat <<EOF | kubectl apply -f -` with `` await $({ input: manifest })`kubectl apply --server-side -f -` `` or `await world.run("kubectl", ["apply", "--server-side", "-f", "-"], { input: manifest })`.

---

## 1. Subagent Topology

- **Independent contexts (`agent("auditor-" + file)`)**: Run in parallel with `Promise.all()`. Each subagent sees only its own scope.
- **Shared context (`agent("judge")`)**: Sequential calls share history to keep ratings or decisions calibrated.
- **Worktree isolation**: Pass `{ isolation: "worktree" }` whenever parallel subagents write files so their Git trees never collide.

```ts
interface Finding {
  path: string;
  issue: string;
  severity: "low" | "medium" | "high";
}

phase("Discover source files");
const targets = await files.glob("src/**/*.ts");

phase("Parallel security audit");
const audits = await Promise.all(
  targets.map((file) =>
    agent(`auditor-${file}`).ask<Finding[]>(
      `Audit ${file} for security flaws. Return a JSON array of Finding objects.`
    )
  )
);

return { totalFiles: targets.length, findings: audits.flat() };
```

---

## 2. Deterministic Gates & Fresh-Eyes Loops

Never let an LLM claim a build or test passes without checking real exit codes:

```ts
const coder = agent("coder", "Fix reported compiler and test failures cleanly.");

for (let attempt = 1; attempt <= 4; attempt++) {
  phase(`Verify with test suite (round ${attempt})`);
  const check = await world.run("pnpm", ["test"]);
  if (check.exitCode === 0) {
    report({ status: "passed", attempt });
    return { passed: true, attempt };
  }
  await coder.ask(`Tests failed (exit ${check.exitCode}):\n${check.stderr}\nFix the failures.`);
}

throw new Error("Deterministic gate rejected after 4 rounds.");
```

---

## 3. Incremental Caching & Zero-Token Resumption

Every `ask()` result is cached in SQLite by `(agentName, promptHash)`:
- Keep prompts free of volatile loop counters or timestamps so re-runs hit the cache at **0 tokens**.
- Use `retry_dynamic_workflow_agent` (or the per-worker retry button in Paseo's timeline card) to invalidate only one worker while replaying the rest from cache.
