import type { PaseoApi } from "@getpaseo/client";
import type { WorkflowRunInput } from "../../shared/types.ts";

interface CatalogModel {
  id: string;
  aliases?: readonly string[];
  isSelectable?: boolean;
  isDefault?: boolean;
}

interface CatalogProviderEntry {
  provider: string;
  status: string;
  enabled?: boolean;
  error?: string;
  models?: readonly CatalogModel[];
}

export class ModelValidationError extends Error {
  public readonly requestedModel: string;
  public readonly agentName?: string;
  public readonly availableModels: readonly string[];

  constructor(
    message: string,
    options: {
      requestedModel: string;
      agentName?: string;
      availableModels?: readonly string[];
    }
  ) {
    super(message);
    this.name = "ModelValidationError";
    this.requestedModel = options.requestedModel;
    this.agentName = options.agentName;
    this.availableModels = options.availableModels ?? [];
  }
}

export function combineProviderAndModel(
  provider?: string,
  model?: string
): string | undefined {
  const cleanProvider = provider?.trim() || "";
  const cleanModel = model?.trim() || "";
  if (cleanProvider && cleanProvider.includes("/")) {
    return cleanProvider;
  }
  if (cleanProvider && cleanModel) {
    if (cleanModel.startsWith(`${cleanProvider}/`)) {
      return cleanModel;
    }
    return `${cleanProvider}/${cleanModel}`;
  }
  return cleanProvider || cleanModel || undefined;
}

export function isLikelyModelError(err: unknown): boolean {
  if (err instanceof ModelValidationError) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return (
    /provider\/model/i.test(msg) ||
    /\b(?:unknown|invalid|unsupported|unavailable)\s+(?:provider|model)\b/i.test(msg) ||
    /\bmodel\b[^\n]{0,60}\b(?:not found|not available|unavailable|not supported|does not exist)\b/i.test(msg) ||
    /\bprovider\b[^\n]{0,60}\b(?:not found|not available|unavailable|disabled)\b/i.test(msg)
  );
}

function splitFirstSlash(spec: string): {
  providerId: string;
  modelId: string;
} | null {
  const idx = spec.indexOf("/");
  if (idx <= 0 || idx === spec.length - 1) return null;
  const providerId = spec.slice(0, idx).trim();
  const modelId = spec.slice(idx + 1).trim();
  if (!providerId || !modelId) return null;
  return { providerId, modelId };
}

function selectableModels(
  models: readonly CatalogModel[] | undefined
): CatalogModel[] {
  if (!Array.isArray(models)) return [];
  return models.filter(
    (m) =>
      m &&
      typeof m.id === "string" &&
      m.id.trim().length > 0 &&
      m.isSelectable !== false
  );
}

function rankModelsForDisplay(models: readonly CatalogModel[]): CatalogModel[] {
  return [...models].sort((a, b) => {
    const aDef = a.isDefault ? 0 : 1;
    const bDef = b.isDefault ? 0 : 1;
    if (aDef !== bDef) return aDef - bDef;
    const aDirect = a.id.includes("/") ? 1 : 0;
    const bDirect = b.id.includes("/") ? 1 : 0;
    if (aDirect !== bDirect) return aDirect - bDirect;
    return 0;
  });
}

function matchModel(
  models: readonly CatalogModel[],
  candidateId: string
): CatalogModel | undefined {
  return models.find(
    (m) =>
      m.id === candidateId ||
      (Array.isArray(m.aliases) && m.aliases.includes(candidateId))
  );
}

function isProviderUnavailable(entry: CatalogProviderEntry): boolean {
  return (
    entry.enabled === false ||
    entry.status === "unavailable" ||
    entry.status === "error"
  );
}

function buildRetryHint(runId: string, agentName?: string): string {
  if (agentName) {
    return `Retry this run without recreating the workflow: retry_dynamic_workflow_agent({ runId: "${runId}", agentName: "${agentName}", subagentModel: "<provider/model>" }).`;
  }
  return `Retry this run without recreating the workflow: retry_dynamic_workflow_agent({ runId: "${runId}", subagentModel: "<provider/model>" }).`;
}

export class WorkflowModelResolver {
  private readonly paseo: PaseoApi;
  private readonly cwd: string;
  private readonly runId: string;
  private catalogPromise: Promise<Map<string, CatalogProviderEntry> | null> | null =
    null;
  private fetchedProviderModels = new Map<string, Promise<CatalogModel[] | null>>();
  private parentModelCache = new Map<
    string,
    Promise<{ provider?: string; model?: string } | null>
  >();

  constructor(paseo: PaseoApi, cwd: string, runId: string) {
    this.paseo = paseo;
    this.cwd = cwd;
    this.runId = runId;
  }

  private async getCatalog(): Promise<Map<string, CatalogProviderEntry> | null> {
    if (this.catalogPromise) {
      return await this.catalogPromise;
    }

    this.catalogPromise = (async () => {
      const providersApi = (this.paseo as any)?.providers;
      if (!providersApi) return null;

      let snapshot: { entries?: readonly CatalogProviderEntry[] } | null = null;
      try {
        if (typeof providersApi.waitForReady === "function") {
          snapshot = await providersApi.waitForReady({
            cwd: this.cwd,
            timeoutMs: 5_000,
          });
        } else if (typeof providersApi.snapshot === "function") {
          snapshot = await providersApi.snapshot({ cwd: this.cwd });
        }
      } catch {
        if (typeof providersApi.snapshot === "function") {
          snapshot = await providersApi
            .snapshot({ cwd: this.cwd })
            .catch(() => null);
        }
      }

      if (
        !snapshot ||
        !Array.isArray(snapshot.entries) ||
        snapshot.entries.length === 0
      ) {
        return null;
      }

      const map = new Map<string, CatalogProviderEntry>();
      for (const entry of snapshot.entries) {
        if (entry && typeof entry.provider === "string" && entry.provider.trim()) {
          map.set(entry.provider.trim(), { ...entry });
        }
      }
      return map.size > 0 ? map : null;
    })();

    return await this.catalogPromise;
  }

  /**
   * Returns selectable models for a provider:
   * - `CatalogModel[]` (possibly empty) when the provider reported a model catalog
   * - `null` when no model catalog could be fetched (e.g. loading/unsupported)
   */
  private async getModelsForProvider(
    entry: CatalogProviderEntry
  ): Promise<CatalogModel[] | null> {
    if (Array.isArray(entry.models) && entry.models.length > 0) {
      return selectableModels(entry.models);
    }

    const cachedFetch = this.fetchedProviderModels.get(entry.provider);
    if (cachedFetch) {
      return await cachedFetch;
    }

    const providersApi = (this.paseo as any)?.providers;
    if (!providersApi || typeof providersApi.listModels !== "function") {
      return null;
    }

    const fetchPromise = (async () => {
      try {
        const res = await providersApi.listModels(entry.provider, {
          cwd: this.cwd,
        });
        if (res?.error) return null;
        if (!Array.isArray(res?.models) || res.models.length === 0) {
          return null;
        }
        return selectableModels(res.models);
      } catch {
        return null;
      }
    })();

    this.fetchedProviderModels.set(entry.provider, fetchPromise);
    return await fetchPromise;
  }

  private async getParentAgentModel(
    parentAgentId?: string
  ): Promise<{ provider?: string; model?: string } | null> {
    const key = parentAgentId?.trim();
    if (!key) return null;
    const cached = this.parentModelCache.get(key);
    if (cached) {
      return await cached;
    }

    const lookup = (async () => {
      try {
        const handle = this.paseo.agents?.ref?.(key);
        if (!handle || typeof handle.refresh !== "function") return null;
        const refetched = await handle.refresh();
        const snap = refetched?.agent;
        if (!snap) return null;
        return {
          provider:
            typeof snap.provider === "string" && snap.provider.trim()
              ? snap.provider.trim()
              : undefined,
          model:
            typeof snap.model === "string" && snap.model.trim()
              ? snap.model.trim()
              : undefined,
        };
      } catch {
        return null;
      }
    })();

    this.parentModelCache.set(key, lookup);
    return await lookup;
  }

  public async listAvailableModelSamples(options?: {
    preferredProvider?: string;
    maxPerProvider?: number;
    maxTotal?: number;
  }): Promise<{ samples: string[]; totalCount: number }> {
    const catalog = await this.getCatalog();
    if (!catalog) return { samples: [], totalCount: 0 };

    const maxPerProvider = options?.maxPerProvider ?? 6;
    const maxTotal = options?.maxTotal ?? 12;
    const samples: string[] = [];
    let totalCount = 0;

    const entries = [...catalog.values()].filter((e) => !isProviderUnavailable(e));
    if (options?.preferredProvider) {
      entries.sort((a, b) => {
        if (a.provider === options.preferredProvider) return -1;
        if (b.provider === options.preferredProvider) return 1;
        return 0;
      });
    }

    for (const entry of entries) {
      const models = await this.getModelsForProvider(entry);
      if (!models || models.length === 0) continue;
      totalCount += models.length;
      const ranked = rankModelsForDisplay(models);
      const limit =
        options?.preferredProvider === entry.provider
          ? Math.max(maxPerProvider, 10)
          : maxPerProvider;
      for (const m of ranked.slice(0, limit)) {
        if (samples.length >= maxTotal) break;
        samples.push(`${entry.provider}/${m.id}`);
      }
    }

    return { samples, totalCount };
  }

  public async formatModelErrorWithSuggestions(
    baseMessage: string,
    options: {
      requestedModel: string;
      agentName?: string;
      preferredProvider?: string;
    }
  ): Promise<ModelValidationError> {
    const { samples, totalCount } = await this.listAvailableModelSamples({
      preferredProvider: options.preferredProvider,
    });
    const parts = [baseMessage];
    if (samples.length > 0) {
      const suffix =
        totalCount > samples.length
          ? ` (+${totalCount - samples.length} more; call list_models for full list)`
          : "";
      parts.push(`Available models: ${samples.join(", ")}${suffix}.`);
    }
    parts.push(buildRetryHint(this.runId, options.agentName));

    return new ModelValidationError(parts.join(" "), {
      requestedModel: options.requestedModel,
      agentName: options.agentName,
      availableModels: samples,
    });
  }

  public async resolveModelSpec(
    rawSpec: string | undefined,
    options: {
      agentName?: string;
      parentAgentId?: string;
      fallbackProvider?: string;
      strict?: boolean;
    } = {}
  ): Promise<string> {
    let candidate = rawSpec?.trim() || "";

    // If no model was given or only a bare provider matching the parent agent
    // was supplied, inherit the parent agent's confirmed provider/model first.
    if ((!candidate || !candidate.includes("/")) && options.parentAgentId) {
      const parent = await this.getParentAgentModel(options.parentAgentId);
      if (parent?.provider && parent.model) {
        if (!candidate || candidate === parent.provider) {
          candidate =
            combineProviderAndModel(parent.provider, parent.model) ?? candidate;
        }
      }
    }

    const catalog = await this.getCatalog();

    if (!candidate) {
      if (catalog) {
        const picked = await this.pickFirstDefaultModel(catalog);
        if (picked) return picked;
        throw await this.formatModelErrorWithSuggestions(
          `No available provider models found in Paseo${options.agentName ? ` for agent '${options.agentName}'` : ""}.`,
          { requestedModel: "", agentName: options.agentName }
        );
      }
      if (options.fallbackProvider) return options.fallbackProvider;
      // Never guess a provider the user may not have installed; fail with a
      // clear instruction instead of a late, confusing "unknown provider".
      throw await this.formatModelErrorWithSuggestions(
        `No default subagent model could be determined${options.agentName ? ` for agent '${options.agentName}'` : ""}: the parent agent's model is unknown and the Paseo model catalog is unavailable. Pass an explicit subagentModel or per-agent provider/model.`,
        { requestedModel: "", agentName: options.agentName }
      );
    }

    if (!catalog) {
      return candidate;
    }

    const split = splitFirstSlash(candidate);
    if (split) {
      const entry = catalog.get(split.providerId);
      if (!entry) {
        // Model IDs themselves can contain slashes (e.g. "auto/gpt-6.1-sol" or
        // "zhipu/glm-5.3-flash" under codex). Try matching the full string
        // against available providers before rejecting.
        const matchedFull = await this.findUniqueModelAcrossCatalog(
          catalog,
          candidate
        );
        if (matchedFull.kind === "unique") {
          return matchedFull.resolved;
        }
        if (matchedFull.kind === "ambiguous") {
          throw await this.formatModelErrorWithSuggestions(
            `Ambiguous model '${candidate}'${options.agentName ? ` for agent '${options.agentName}'` : ""}: matches ${matchedFull.matches.join(", ")}. Specify the full provider/model.`,
            { requestedModel: candidate, agentName: options.agentName }
          );
        }
        throw await this.formatModelErrorWithSuggestions(
          `Unknown provider '${split.providerId}' in model '${candidate}'${options.agentName ? ` for agent '${options.agentName}'` : ""}.`,
          { requestedModel: candidate, agentName: options.agentName }
        );
      }

      if (isProviderUnavailable(entry)) {
        const reason =
          entry.enabled === false
            ? "disabled"
            : `${entry.status}${entry.error ? `: ${entry.error}` : ""}`;
        throw await this.formatModelErrorWithSuggestions(
          `Provider '${split.providerId}' in model '${candidate}'${options.agentName ? ` for agent '${options.agentName}'` : ""} is ${reason}.`,
          { requestedModel: candidate, agentName: options.agentName }
        );
      }

      const models = await this.getModelsForProvider(entry);
      if (models !== null) {
        const matched = matchModel(models, split.modelId);
        if (!matched) {
          throw await this.formatModelErrorWithSuggestions(
            `Model '${split.modelId}' does not exist for provider '${split.providerId}'${options.agentName ? ` (agent '${options.agentName}')` : ""}.`,
            {
              requestedModel: candidate,
              agentName: options.agentName,
              preferredProvider: split.providerId,
            }
          );
        }
        return `${entry.provider}/${matched.id}`;
      }

      // Provider did not expose a model list (e.g. still loading); pass through.
      return candidate;
    }

    // Bare string without '/': could be a provider ID (e.g. "codex") or a bare model ID.
    const providerEntry = catalog.get(candidate);
    if (providerEntry) {
      if (isProviderUnavailable(providerEntry)) {
        const reason =
          providerEntry.enabled === false
            ? "disabled"
            : `${providerEntry.status}${providerEntry.error ? `: ${providerEntry.error}` : ""}`;
        throw await this.formatModelErrorWithSuggestions(
          `Provider '${candidate}'${options.agentName ? ` for agent '${options.agentName}'` : ""} is ${reason}.`,
          { requestedModel: candidate, agentName: options.agentName }
        );
      }
      const models = await this.getModelsForProvider(providerEntry);
      if (models && models.length > 0) {
        const preferred = models.find((m) => m.isDefault) ?? models[0];
        return `${providerEntry.provider}/${preferred.id}`;
      }
      if (options.strict || models !== null) {
        throw await this.formatModelErrorWithSuggestions(
          `Provider '${candidate}'${options.agentName ? ` for agent '${options.agentName}'` : ""} has no selectable models available.`,
          { requestedModel: candidate, agentName: options.agentName }
        );
      }
      return candidate;
    }

    const matchedBare = await this.findUniqueModelAcrossCatalog(
      catalog,
      candidate
    );
    if (matchedBare.kind === "unique") {
      return matchedBare.resolved;
    }
    if (matchedBare.kind === "ambiguous") {
      throw await this.formatModelErrorWithSuggestions(
        `Ambiguous model '${candidate}'${options.agentName ? ` for agent '${options.agentName}'` : ""}: matches ${matchedBare.matches.join(", ")}. Specify the full provider/model.`,
        { requestedModel: candidate, agentName: options.agentName }
      );
    }

    throw await this.formatModelErrorWithSuggestions(
      `Invalid model '${candidate}'${options.agentName ? ` for agent '${options.agentName}'` : ""}: expected a valid "provider/model".`,
      { requestedModel: candidate, agentName: options.agentName }
    );
  }

  public async preflightRunModels(input: WorkflowRunInput): Promise<{
    defaultModel: string;
    agentModels: Record<string, string>;
    inheritedDefaultError: ModelValidationError | null;
  }> {
    const resolvedAgentModels: Record<string, string> = {};
    if (input.agentModels) {
      for (const [agentName, modelSpec] of Object.entries(input.agentModels)) {
        const trimmedName = agentName.trim();
        const trimmedModel = modelSpec.trim();
        if (!trimmedName || !trimmedModel) continue;
        resolvedAgentModels[trimmedName] = await this.resolveModelSpec(
          trimmedModel,
          {
            agentName: trimmedName,
            parentAgentId: input.parentAgentId,
            strict: true,
          }
        );
      }
    }

    const explicitDefault = input.subagentModel?.trim();
    if (explicitDefault) {
      const defaultModel = await this.resolveModelSpec(explicitDefault, {
        parentAgentId: input.parentAgentId,
        strict: true,
      });
      return {
        defaultModel,
        agentModels: resolvedAgentModels,
        inheritedDefaultError: null,
      };
    }

    const inheritedDefault = input.defaultProvider?.trim();
    try {
      const defaultModel = await this.resolveModelSpec(inheritedDefault, {
        parentAgentId: input.parentAgentId,
        strict: false,
      });
      return {
        defaultModel,
        agentModels: resolvedAgentModels,
        inheritedDefaultError: null,
      };
    } catch (err: unknown) {
      if (err instanceof ModelValidationError) {
        return {
          defaultModel: inheritedDefault || "",
          agentModels: resolvedAgentModels,
          inheritedDefaultError: err,
        };
      }
      throw err;
    }
  }

  private async pickFirstDefaultModel(
    catalog: Map<string, CatalogProviderEntry>
  ): Promise<string | null> {
    for (const entry of catalog.values()) {
      if (isProviderUnavailable(entry)) continue;
      const models = await this.getModelsForProvider(entry);
      if (models && models.length > 0) {
        const preferred = models.find((m) => m.isDefault) ?? models[0];
        return `${entry.provider}/${preferred.id}`;
      }
    }
    return null;
  }

  private async findUniqueModelAcrossCatalog(
    catalog: Map<string, CatalogProviderEntry>,
    modelId: string
  ): Promise<
    | { kind: "none" }
    | { kind: "unique"; resolved: string }
    | { kind: "ambiguous"; matches: string[] }
  > {
    const matches: string[] = [];
    for (const entry of catalog.values()) {
      if (isProviderUnavailable(entry)) continue;
      const models = await this.getModelsForProvider(entry);
      if (!models || models.length === 0) continue;
      const hit = matchModel(models, modelId);
      if (hit) {
        matches.push(`${entry.provider}/${hit.id}`);
      }
    }
    if (matches.length === 0) return { kind: "none" };
    if (matches.length === 1) return { kind: "unique", resolved: matches[0] };
    return { kind: "ambiguous", matches };
  }
}
