import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { createWorkflowAgentTools } from "../server/agent-tools.ts";
import { WorkflowCache } from "../server/engine/cache.ts";
import {
  ModelValidationError,
  WorkflowModelResolver,
  combineProviderAndModel,
  isLikelyModelError,
} from "../server/engine/model-resolver.ts";
import { WorkflowRunner } from "../server/engine/runner.ts";
import { DEFAULT_WORKFLOW_SETTINGS } from "../shared/settings.ts";

function createFixture(t: TestContext) {
  const workDir = mkdtempSync(join(tmpdir(), "paseo-wf-model-test-"));
  let cache: WorkflowCache | undefined;
  t.after(() => {
    try {
      cache?.close();
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
  cache = new WorkflowCache(join(workDir, "cache.sqlite"));
  const runner = new WorkflowRunner(cache);
  return { workDir, cache, runner };
}

function makeToolAgent(cwd: string, provider = "codex", id = "parent-1") {
  return {
    id,
    workspaceId: "ws-1",
    parentAgentId: null,
    provider,
    cwd,
    title: "Main",
    background: false,
    metadata: {},
  };
}

function createCatalogPaseo(options?: {
  parentSnapshot?: { provider: string; model: string | null };
  entries?: Array<Record<string, any>>;
  listModelsMap?: Record<string, Array<Record<string, any>>>;
  failWaitForReady?: boolean;
  createHook?: (
    createOpts: Record<string, any>,
    callNumber: number
  ) => string | undefined;
  waitHook?: (
    createOpts: Record<string, any>,
    callNumber: number
  ) => Record<string, any> | undefined;
}) {
  const createdAgents: Array<Record<string, any>> = [];
  let waitForReadyCalls = 0;
  let snapshotCalls = 0;
  let archivedCount = 0;
  const listModelsCalls: string[] = [];

  const defaultEntries = options?.entries ?? [
    {
      provider: "claude",
      status: "unavailable",
      enabled: true,
      models: [],
    },
    {
      provider: "broken",
      status: "error",
      enabled: true,
      error: "auth expired",
      models: [],
    },
    {
      provider: "pi",
      status: "ready",
      enabled: false,
      models: [{ provider: "pi", id: "pi-model", label: "Pi", isDefault: true }],
    },
    {
      provider: "codex",
      status: "ready",
      enabled: true,
      models: [
        {
          provider: "codex",
          id: "gpt-6.2-sol",
          aliases: ["sol-latest"],
          label: "GPT-6.2-Sol",
          isDefault: true,
        },
        {
          provider: "codex",
          id: "gpt-6.1-sol",
          label: "GPT-6.1-Sol",
          isDefault: false,
        },
        {
          provider: "codex",
          id: "zhipu/glm-5.3-flash",
          label: "GLM 5.3 Flash",
          isDefault: false,
        },
        {
          provider: "codex",
          id: "claude-sonnet-5-5",
          label: "Claude Sonnet 5.5 via Codex",
          isDefault: false,
        },
        {
          provider: "codex",
          id: "hidden-internal",
          label: "Hidden",
          isSelectable: false,
        },
      ],
    },
    {
      provider: "antigravity",
      status: "ready",
      enabled: true,
      models: [
        {
          provider: "antigravity",
          id: "gemini-4-neon",
          label: "Gemini 4 Neon",
          isDefault: true,
        },
        {
          provider: "antigravity",
          id: "claude-sonnet-5-5",
          label: "Claude Sonnet 5.5",
          isDefault: false,
        },
      ],
    },
  ];

  const paseo = {
    providers: {
      async waitForReady() {
        waitForReadyCalls++;
        if (options?.failWaitForReady) {
          throw new Error("waitForReady timed out");
        }
        return { entries: defaultEntries };
      },
      async snapshot() {
        snapshotCalls++;
        return { entries: defaultEntries };
      },
      async listModels(provider: string) {
        listModelsCalls.push(provider);
        const models = options?.listModelsMap?.[provider];
        if (models) return { provider, models };
        const entry = defaultEntries.find((e) => e.provider === provider);
        return { provider, models: entry?.models ?? [] };
      },
    },
    agents: {
      ref(id: string) {
        return {
          timeline: {
            async append() {
              return { seq: 1, epoch: "e1" };
            },
          },
          async refresh() {
            const snap = options?.parentSnapshot ?? {
              provider: "codex",
              model: "gpt-6.1-sol",
            };
            return {
              agent: {
                id,
                status: "idle",
                archivedAt: null,
                provider: snap.provider,
                model: snap.model,
              },
            };
          },
          async send() {},
        };
      },
      async create(createOpts: Record<string, any>) {
        createdAgents.push(createOpts);
        const callNumber = createdAgents.length;
        const customReply = options?.createHook?.(createOpts, callNumber);
        let turnCount = 0;
        return {
          async send() {},
          async waitForFinish() {
            turnCount++;
            const customWait = options?.waitHook?.(createOpts, turnCount);
            if (customWait) return customWait;
            return {
              status: "idle",
              lastMessage:
                customReply ??
                JSON.stringify({
                  title: createOpts.title,
                  provider: createOpts.config.provider,
                  turn: turnCount,
                }),
            };
          },
          async archive() {
            archivedCount++;
            return {};
          },
        };
      },
    },
  } as any;

  return {
    paseo,
    createdAgents,
    getWaitForReadyCalls: () => waitForReadyCalls,
    getSnapshotCalls: () => snapshotCalls,
    getArchivedCount: () => archivedCount,
    listModelsCalls,
  };
}

describe("WorkflowModelResolver pre-flight validation and auto-resolution", () => {
  it("combines provider/model fields and distinguishes model errors from transient failures", () => {
    assert.equal(combineProviderAndModel("codex", "gpt-6.2-sol"), "codex/gpt-6.2-sol");
    assert.equal(combineProviderAndModel("  codex ", " gpt-6.2-sol "), "codex/gpt-6.2-sol");
    assert.equal(combineProviderAndModel("codex", "codex/gpt-6.2-sol"), "codex/gpt-6.2-sol");
    assert.equal(
      combineProviderAndModel("codex", "zhipu/glm-5.3-flash"),
      "codex/zhipu/glm-5.3-flash"
    );
    assert.equal(
      combineProviderAndModel("codex", "codex-pro/m"),
      "codex/codex-pro/m"
    );
    assert.equal(
      combineProviderAndModel("codex/zhipu/glm-5.3-flash", "ignored"),
      "codex/zhipu/glm-5.3-flash"
    );
    assert.equal(combineProviderAndModel("codex", undefined), "codex");
    assert.equal(combineProviderAndModel(undefined, "gpt-6.2-sol"), "gpt-6.2-sol");
    assert.equal(combineProviderAndModel("  ", "  "), undefined);

    assert.equal(
      isLikelyModelError(new Error('Expected config.provider in "provider/model" format')),
      true
    );
    assert.equal(isLikelyModelError(new Error("Unsupported model foo for account")), true);
    assert.equal(isLikelyModelError(new Error("Model xyz not found")), true);
    assert.equal(isLikelyModelError(new Error("Provider claude is disabled")), true);
    assert.equal(isLikelyModelError(new Error("ECONNRESET: daemon socket closed")), false);
    assert.equal(isLikelyModelError(new Error("Rate limit 429 exceeded")), false);
  });

  it("auto-resolves omitted/bare providers, prefixed parent snapshots, multi-slash IDs, aliases, and rejects invalid/ambiguous/disabled models", async () => {
    const { paseo, getWaitForReadyCalls } = createCatalogPaseo({
      parentSnapshot: { provider: "codex", model: "codex/gpt-6.1-sol" },
    });
    const resolver = new WorkflowModelResolver(paseo, "/tmp", "dwf-test-1");

    // Already-prefixed parent snapshot model must NOT double-prefix ("codex/codex/...").
    assert.equal(
      await resolver.resolveModelSpec(undefined, { parentAgentId: "parent-1" }),
      "codex/gpt-6.1-sol"
    );
    assert.equal(
      await resolver.resolveModelSpec("codex", { parentAgentId: "parent-1" }),
      "codex/gpt-6.1-sol"
    );

    // Omitted without parentAgentId picks the first available provider's default model.
    assert.equal(await resolver.resolveModelSpec(undefined), "codex/gpt-6.2-sol");

    // Different bare provider resolves to that provider's default model.
    assert.equal(
      await resolver.resolveModelSpec("antigravity", { parentAgentId: "parent-1" }),
      "antigravity/gemini-4-neon"
    );

    // Multi-slash model ID works both prefixed and unprefixed when unique.
    assert.equal(
      await resolver.resolveModelSpec("codex/zhipu/glm-5.3-flash"),
      "codex/zhipu/glm-5.3-flash"
    );
    assert.equal(
      await resolver.resolveModelSpec("zhipu/glm-5.3-flash"),
      "codex/zhipu/glm-5.3-flash"
    );

    // Alias canonicalizes both with provider prefix and bare.
    assert.equal(await resolver.resolveModelSpec("codex/sol-latest"), "codex/gpt-6.2-sol");
    assert.equal(await resolver.resolveModelSpec("sol-latest"), "codex/gpt-6.2-sol");

    // Unambiguous bare model ID resolves to its provider.
    assert.equal(
      await resolver.resolveModelSpec("gemini-4-neon"),
      "antigravity/gemini-4-neon"
    );

    // Catalog is fetched once and cached for the run.
    assert.equal(getWaitForReadyCalls(), 1);

    // Non-selectable model throws ModelValidationError with clean availableModels exclusion.
    await assert.rejects(
      () => resolver.resolveModelSpec("codex/hidden-internal"),
      (err: unknown) => {
        assert.ok(err instanceof ModelValidationError);
        assert.equal(err.requestedModel, "codex/hidden-internal");
        assert.equal(err.agentName, undefined);
        assert.ok(err.availableModels.includes("codex/gpt-6.2-sol"));
        assert.ok(!err.availableModels.includes("codex/hidden-internal"));
        assert.ok(!err.availableModels.includes("pi/pi-model"));
        assert.ok(!err.availableModels.some((m) => m.startsWith("claude/")));
        assert.match(err.message, /does not exist for provider 'codex'/i);
        return true;
      }
    );

    // Ambiguous bare model ID is rejected with both full candidates.
    await assert.rejects(
      () => resolver.resolveModelSpec("claude-sonnet-5-5"),
      (err: unknown) => {
        assert.ok(err instanceof ModelValidationError);
        assert.equal(err.requestedModel, "claude-sonnet-5-5");
        assert.match(
          err.message,
          /Ambiguous model 'claude-sonnet-5-5'.*codex\/claude-sonnet-5-5.*antigravity\/claude-sonnet-5-5/i
        );
        return true;
      }
    );

    // Disabled, unavailable, error-status, unknown, and malformed specs all throw ModelValidationError.
    await assert.rejects(
      () => resolver.resolveModelSpec("pi/pi-model"),
      (err: unknown) => {
        assert.ok(err instanceof ModelValidationError);
        assert.equal(err.requestedModel, "pi/pi-model");
        assert.match(
          err.message,
          /Provider 'pi'.*disabled.*retry_dynamic_workflow_agent\(\{ runId: "dwf-test-1", subagentModel:/i
        );
        return true;
      }
    );
    await assert.rejects(
      () => resolver.resolveModelSpec("claude/opus-5", { agentName: "reviewer" }),
      (err: unknown) => {
        assert.ok(err instanceof ModelValidationError);
        assert.equal(err.requestedModel, "claude/opus-5");
        assert.equal(err.agentName, "reviewer");
        assert.match(
          err.message,
          /Provider 'claude'.*unavailable.*retry_dynamic_workflow_agent\(\{ runId: "dwf-test-1", agentName: "reviewer", subagentModel:/i
        );
        return true;
      }
    );
    await assert.rejects(
      () => resolver.resolveModelSpec("broken/any"),
      (err: unknown) => {
        assert.ok(err instanceof ModelValidationError);
        assert.match(err.message, /Provider 'broken'.*error: auth expired/i);
        return true;
      }
    );
    await assert.rejects(
      () => resolver.resolveModelSpec("unknown/m1"),
      (err: unknown) => {
        assert.ok(err instanceof ModelValidationError);
        assert.match(err.message, /Unknown provider 'unknown'/i);
        return true;
      }
    );
    await assert.rejects(
      () => resolver.resolveModelSpec("codex/"),
      (err: unknown) => {
        assert.ok(err instanceof ModelValidationError);
        assert.match(err.message, /Invalid model 'codex\/'/i);
        return true;
      }
    );
  });

  it("handles frozen catalog entries, concurrent listModels deduplication, waitForReady fallback, zero-selectable catalogs, and ranking/truncation", async () => {
    const frozenEntry = Object.freeze({
      provider: "codex",
      status: "ready",
      enabled: true,
    });
    const { paseo, listModelsCalls, getSnapshotCalls } = createCatalogPaseo({
      failWaitForReady: true,
      entries: [frozenEntry],
      listModelsMap: {
        codex: [
          { provider: "codex", id: "zhipu/glm-5.3-flash", label: "GLM" },
          { provider: "codex", id: "gpt-6.1-sol", label: "Sol 6.1" },
          { provider: "codex", id: "gpt-6.2-sol", label: "Sol 6.2", isDefault: true },
        ],
      },
    });
    const resolver = new WorkflowModelResolver(paseo, "/tmp", "dwf-lazy");

    // Concurrent calls exercise fetchedProviderModels deduplication without mutating frozen entries.
    const [r1, r2] = await Promise.all([
      resolver.resolveModelSpec("codex/gpt-6.2-sol"),
      resolver.resolveModelSpec("codex/gpt-6.1-sol"),
    ]);
    assert.equal(r1, "codex/gpt-6.2-sol");
    assert.equal(r2, "codex/gpt-6.1-sol");
    assert.equal(getSnapshotCalls(), 1);
    assert.deepEqual(listModelsCalls, ["codex"]);
    assert.equal("models" in frozenEntry, false);

    // Ranking puts default first, then direct IDs before multi-slash IDs, and reports truncation.
    const ranked = await resolver.listAvailableModelSamples({
      preferredProvider: "codex",
      maxPerProvider: 2,
      maxTotal: 2,
    });
    assert.equal(ranked.totalCount, 3);
    assert.deepEqual(ranked.samples, ["codex/gpt-6.2-sol", "codex/gpt-6.1-sol"]);

    // Provider with only non-selectable models must reject, NOT pass through.
    const { paseo: hiddenOnlyPaseo } = createCatalogPaseo({
      entries: [
        {
          provider: "codex",
          status: "ready",
          enabled: true,
          models: [{ provider: "codex", id: "internal-only", label: "Hidden", isSelectable: false }],
        },
      ],
    });
    const hiddenResolver = new WorkflowModelResolver(hiddenOnlyPaseo, "/tmp", "dwf-hidden");
    await assert.rejects(
      () => hiddenResolver.resolveModelSpec("codex/internal-only"),
      (err: unknown) => err instanceof ModelValidationError && /does not exist for provider 'codex'/i.test(err.message)
    );

    // Catalog with zero available providers throws instead of silently falling back to hardcoded model.
    const { paseo: emptyAvailPaseo } = createCatalogPaseo({
      entries: [{ provider: "claude", status: "unavailable", enabled: true, models: [] }],
    });
    const emptyResolver = new WorkflowModelResolver(emptyAvailPaseo, "/tmp", "dwf-none");
    await assert.rejects(
      () => emptyResolver.resolveModelSpec(undefined),
      (err: unknown) => err instanceof ModelValidationError && /No available provider models found/i.test(err.message)
    );
  });
});

describe("WorkflowRunner & agent tools pre-flight validation and in-place retry model override", () => {
  it("fails pre-flight before running script on invalid subagentModel and succeeds in-place via retry_dynamic_workflow_agent", async (t) => {
    const { workDir, cache, runner } = createFixture(t);
    const { paseo, createdAgents } = createCatalogPaseo();
    const tools = createWorkflowAgentTools(
      runner,
      cache,
      () => DEFAULT_WORKFLOW_SETTINGS
    );
    const runTool = tools.find((tool) => tool.name === "run_dynamic_workflow")!;
    const retryTool = tools.find((tool) => tool.name === "retry_dynamic_workflow_agent")!;
    const toolAgent = makeToolAgent(workDir);

    const parsedRunInput = runTool.input.parse({
      title: "Model Preflight Test",
      subagentModel: "codex/nonexistent-model",
      waitMs: 5_000,
      script: `
        report({ sideEffectRan: true });
        return await agent("worker").ask("Check repo");
      `,
    });
    const firstRes = await runTool.execute(parsedRunInput, {
      agent: toolAgent,
      paseo,
      signal: new AbortController().signal,
    });

    assert.equal(firstRes.isError, true);
    const firstStatus = firstRes.structuredContent as Record<string, any>;
    assert.equal(firstStatus.status, "failed");
    assert.equal(firstStatus.reports.length, 0);
    assert.equal(createdAgents.length, 0);
    assert.match(firstRes.text ?? "", /does not exist for provider 'codex'/i);
    assert.match(firstRes.text ?? "", /codex\/gpt-6\.2-sol/);
    assert.ok(
      (firstRes.text ?? "").includes(
        `retry_dynamic_workflow_agent({ runId: "${firstStatus.runId}", subagentModel: "<provider/model>" })`
      )
    );

    // Retry the SAME runId with a valid model through Zod-validated tool input.
    const parsedRetryInput = retryTool.input.parse({
      runId: firstStatus.runId,
      subagentModel: "codex/gpt-6.2-sol",
      waitMs: 5_000,
    });
    const retryRes = await retryTool.execute(parsedRetryInput, {
      agent: toolAgent,
      paseo,
      signal: new AbortController().signal,
    });

    assert.equal(retryRes.isError, false);
    const retryStatus = retryRes.structuredContent as Record<string, any>;
    assert.equal(retryStatus.runId, firstStatus.runId);
    assert.equal(retryStatus.status, "completed");
    assert.deepEqual(retryStatus.reports[0]?.payload, { sideEffectRan: true });
    assert.deepEqual(retryStatus.result, {
      title: "[WF] worker",
      provider: "codex/gpt-6.2-sol",
      turn: 1,
    });
    assert.equal(cache.listRuns().length, 1);
    assert.equal(createdAgents.length, 1);
    assert.equal(createdAgents[0].config.provider, "codex/gpt-6.2-sol");
    assert.equal(cache.getRunInput(firstStatus.runId)?.subagentModel, "codex/gpt-6.2-sol");
  });

  it("overrides a hardcoded bad per-agent model on retry without hijacking inherited run default or losing cached steps", async (t) => {
    const { workDir, cache, runner } = createFixture(t);
    const { paseo, createdAgents } = createCatalogPaseo({
      parentSnapshot: { provider: "codex", model: "gpt-6.1-sol" },
    });
    const tools = createWorkflowAgentTools(
      runner,
      cache,
      () => DEFAULT_WORKFLOW_SETTINGS
    );
    const runTool = tools.find((tool) => tool.name === "run_dynamic_workflow")!;
    const retryTool = tools.find((tool) => tool.name === "retry_dynamic_workflow_agent")!;
    const toolAgent = makeToolAgent(workDir, "codex");

    // No explicit subagentModel -> inherits parent's codex/gpt-6.1-sol; step3 after
    // reviewer also relies on the inherited default and must NOT be hijacked.
    const script = `
      const s1 = await agent("step1").ask("Step 1 work");
      const s2 = await agent("reviewer", { provider: "claude/opus-5" }).ask("Review", { retries: 2 });
      const s3 = await agent("step3").ask("Step 3 work");
      return { s1, s2, s3 };
    `;

    const firstRes = await runTool.execute(
      { title: "Inherited Default + Per-Agent Failure", waitMs: 5_000, script },
      { agent: toolAgent, paseo, signal: new AbortController().signal }
    );

    assert.equal(firstRes.isError, true);
    const firstStatus = firstRes.structuredContent as Record<string, any>;
    assert.equal(firstStatus.status, "failed");
    assert.equal(createdAgents.length, 1);
    assert.equal(createdAgents[0].title, "[WF] step1");
    assert.equal(createdAgents[0].config.provider, "codex/gpt-6.1-sol");
    const reviewerWorker = firstStatus.phases[0].workers.find(
      (w: any) => w.name === "reviewer"
    );
    assert.equal(reviewerWorker.status, "failed");
    assert.ok(
      (firstRes.text ?? "").includes(
        `retry_dynamic_workflow_agent({ runId: "${firstStatus.runId}", agentName: "reviewer", subagentModel: "<provider/model>" })`
      )
    );

    // Retry ONLY reviewer with antigravity/gemini-4-neon:
    // - step1 replays from cache at 0 tokens
    // - reviewer runs on antigravity/gemini-4-neon (overriding hardcoded claude/opus-5)
    // - step3 stays on inherited codex/gpt-6.1-sol (not hijacked!)
    const retryRes = await retryTool.execute(
      {
        runId: firstStatus.runId,
        agentName: "reviewer",
        subagentModel: "antigravity/gemini-4-neon",
        waitMs: 5_000,
      },
      { agent: toolAgent, paseo, signal: new AbortController().signal }
    );

    assert.equal(retryRes.isError, false);
    const retryStatus = retryRes.structuredContent as Record<string, any>;
    assert.equal(retryStatus.runId, firstStatus.runId);
    assert.equal(retryStatus.status, "completed");
    assert.equal(retryStatus.cachedStepsCount, 1);
    assert.equal(retryStatus.liveStepsCount, 2);
    assert.equal(createdAgents.length, 3);
    assert.equal(retryStatus.result.s1.provider, "codex/gpt-6.1-sol");
    assert.equal(retryStatus.result.s2.provider, "antigravity/gemini-4-neon");
    assert.equal(retryStatus.result.s3.provider, "codex/gpt-6.1-sol");
    assert.equal(cache.getRunInput(firstStatus.runId)?.subagentModel, undefined);
  });

  it("preserves cached steps and input_json when a retry pre-flight fails on a typo, then succeeds via agentModels tool override", async (t) => {
    const { workDir, cache, runner } = createFixture(t);
    const { paseo, createdAgents } = createCatalogPaseo({
      parentSnapshot: { provider: "claude", model: null },
    });
    const tools = createWorkflowAgentTools(
      runner,
      cache,
      () => DEFAULT_WORKFLOW_SETTINGS
    );
    const retryTool = tools.find((tool) => tool.name === "retry_dynamic_workflow_agent")!;
    const toolAgent = makeToolAgent(workDir, "claude");

    // Explicit per-agent { provider, model } succeeds even when defaultProvider ("claude") is unavailable.
    // Also verify multi-turn reused agent keeps its canonical resolved model on turn 2.
    const run1 = await runner.run(
      {
        cwd: workDir,
        defaultProvider: "claude",
        parentAgentId: "parent-claude",
        script: `
          const a = agent("a", { provider: "codex", model: "sol-latest" });
          const a1 = await a.ask("Task A1");
          const a2 = await a.ask("Task A2");
          const b = await agent("b", { provider: "antigravity/gemini-4-neon" }).ask("Task B");
          return { a1, a2, b };
        `,
      },
      paseo
    );
    assert.equal(run1.status, "completed");
    assert.equal(createdAgents.length, 2);
    assert.equal(createdAgents[0].config.provider, "codex/gpt-6.2-sol");
    assert.equal(createdAgents[1].config.provider, "antigravity/gemini-4-neon");
    assert.equal(run1.phases[0].workers?.[0].model, "codex/gpt-6.2-sol");

    // Failed retry with a typo must NOT wipe cached step "b" or poison input_json!
    const badRetryInput = retryTool.input.parse({
      runId: run1.runId,
      agentModels: { b: "codex/nonexistent-typo" },
      waitMs: 5_000,
    });
    const badRetryRes = await retryTool.execute(badRetryInput, {
      agent: toolAgent,
      paseo,
      signal: new AbortController().signal,
    });
    assert.equal(badRetryRes.isError, true);
    assert.match(badRetryRes.text ?? "", /does not exist for provider 'codex'/i);
    assert.notEqual(
      cache.getCachedStep("b", "Task B"),
      null,
      "failed pre-flight must not irreversibly invalidate cached step 'b'"
    );
    assert.equal(
      cache.getRunInput(run1.runId)?.agentModels?.b,
      undefined,
      "failed pre-flight must not persist invalid agentModels into input_json"
    );

    // Subsequent valid retry via tool agentModels succeeds and replays A1+A2 from cache at 0 tokens!
    const goodRetryInput = retryTool.input.parse({
      runId: run1.runId,
      agentModels: { b: "codex/gpt-6.1-sol" },
      waitMs: 5_000,
    });
    const goodRetryRes = await retryTool.execute(goodRetryInput, {
      agent: toolAgent,
      paseo,
      signal: new AbortController().signal,
    });
    assert.equal(goodRetryRes.isError, false);
    const goodRetryStatus = goodRetryRes.structuredContent as Record<string, any>;
    assert.equal(goodRetryStatus.status, "completed");
    assert.equal(goodRetryStatus.cachedStepsCount, 2);
    assert.equal(goodRetryStatus.liveStepsCount, 1);
    assert.equal(createdAgents.length, 3);
    assert.equal(createdAgents[2].title, "[WF] b");
    assert.equal(createdAgents[2].config.provider, "codex/gpt-6.1-sol");
    assert.equal(goodRetryStatus.result.a1.provider, "codex/gpt-6.2-sol");
    assert.equal(goodRetryStatus.result.b.provider, "codex/gpt-6.1-sol");

    // Deferred defaultProvider error fails BEFORE agents.create and recovers on retry.
    const run2 = await runner.run(
      {
        cwd: workDir,
        defaultProvider: "claude",
        parentAgentId: "parent-claude",
        script: `return await agent("uses-default").ask("Task");`,
      },
      paseo
    );
    assert.equal(run2.status, "failed");
    assert.equal(createdAgents.length, 3, "deferred default error must fail before agents.create");
    assert.match(run2.error ?? "", /Provider 'claude'.*unavailable/i);
    assert.ok(
      (run2.error ?? "").includes(
        `retry_dynamic_workflow_agent({ runId: "${run2.runId}", subagentModel: "<provider/model>" })`
      )
    );
    assert.equal(cache.getRun(run2.runId)?.phases[0].workers?.[0].status, "failed");

    const run2Recovered = await runner.retryAgent(run2.runId, "", paseo, {
      subagentModel: "codex/gpt-6.2-sol",
    });
    assert.equal(run2Recovered.status, "completed");
    assert.equal(run2Recovered.result.provider, "codex/gpt-6.2-sol");
  });

  it("enriches runtime model errors without retrying, archives error-status model failures, and still retries transient create errors", async (t) => {
    const { workDir, runner } = createFixture(t);

    // 1. Negative control: transient non-model error MUST still retry and recover.
    let transientAttempts = 0;
    const { paseo: transientPaseo } = createCatalogPaseo({
      createHook() {
        transientAttempts++;
        if (transientAttempts < 3) {
          throw new Error("ECONNRESET: daemon socket closed");
        }
        return JSON.stringify({ recoveredOnAttempt: transientAttempts });
      },
    });
    const transientOk = await runner.run(
      {
        cwd: workDir,
        subagentModel: "codex/gpt-6.2-sol",
        script: `return await agent("transient-coder").ask("Build transient", { retries: 3 });`,
      },
      transientPaseo
    );
    assert.equal(transientOk.status, "completed");
    assert.equal(transientAttempts, 3);
    assert.deepEqual(transientOk.result, { recoveredOnAttempt: 3 });

    // 2. Run-level runtime model rejection during agents.create stops retries and omits agentName from hint.
    let defaultRejectAttempts = 0;
    const { paseo: defaultRejectPaseo } = createCatalogPaseo({
      createHook(createOpts) {
        defaultRejectAttempts++;
        if (createOpts.config.provider === "codex/gpt-6.1-sol") {
          throw new Error("Unsupported model codex/gpt-6.1-sol for this account");
        }
        return JSON.stringify({ ok: true, model: createOpts.config.provider });
      },
    });
    const defaultFailed = await runner.run(
      {
        cwd: workDir,
        subagentModel: "codex/gpt-6.1-sol",
        script: `return await agent("coder").ask("Build", { retries: 3 });`,
      },
      defaultRejectPaseo
    );
    assert.equal(defaultFailed.status, "failed");
    assert.equal(defaultRejectAttempts, 1);
    assert.match(defaultFailed.error ?? "", /Unsupported model codex\/gpt-6\.1-sol/i);
    assert.match(defaultFailed.error ?? "", /Available models:.*codex\/gpt-6\.2-sol/);
    assert.ok(
      (defaultFailed.error ?? "").includes(
        `retry_dynamic_workflow_agent({ runId: "${defaultFailed.runId}", subagentModel: "<provider/model>" })`
      )
    );

    const defaultRecovered = await runner.retryAgent(
      defaultFailed.runId,
      "",
      defaultRejectPaseo,
      { subagentModel: "codex/gpt-6.2-sol" }
    );
    assert.equal(defaultRecovered.status, "completed");
    assert.deepEqual(defaultRecovered.result, { ok: true, model: "codex/gpt-6.2-sol" });
    assert.equal(defaultRejectAttempts, 2);

    // 3. Per-agent model rejection during turnResult.status === "error" archives handle,
    // stops retries, and targets agentName in retry hint.
    let turnRejectCalls = 0;
    const { paseo: turnRejectPaseo, getArchivedCount } = createCatalogPaseo({
      waitHook(createOpts) {
        turnRejectCalls++;
        if (createOpts.config.provider === "codex/gpt-6.1-sol") {
          return { status: "error", error: "Model not available for tier", lastMessage: null };
        }
        return undefined;
      },
    });
    const perAgentFailed = await runner.run(
      {
        cwd: workDir,
        subagentModel: "codex/gpt-6.2-sol",
        script: `return await agent("reviewer", { provider: "codex/gpt-6.1-sol" }).ask("Review", { retries: 2 });`,
      },
      turnRejectPaseo
    );
    assert.equal(perAgentFailed.status, "failed");
    assert.equal(turnRejectCalls, 1);
    assert.equal(getArchivedCount(), 1);
    assert.ok(
      (perAgentFailed.error ?? "").includes(
        `retry_dynamic_workflow_agent({ runId: "${perAgentFailed.runId}", agentName: "reviewer", subagentModel: "<provider/model>" })`
      )
    );
  });
});
