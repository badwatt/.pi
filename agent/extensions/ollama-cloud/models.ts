import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { MODEL_MAX_OUTPUT_TOKENS } from "./limits.generated.js";
import { GENERATED_MODELS } from "./models.generated.js";
import { MODEL_PRICING, type ModelPrice } from "./pricing.generated.js";
import { resolve as resolveThinkingLevelMap } from "./thinking-levels.js";
import { concurrentMap, fetchJsonWithTimeout, getContextLength } from "./utils.js";

export type ChatModelConfig =
  Extract<ProviderModelConfig, { type?: "chat" }> extends never
    ? ProviderModelConfig
    : Extract<ProviderModelConfig, { type?: "chat" }>;

// --- Pricing ---
// Per-1M-token prices are generated from the ollama.com/pricing model table by
// scripts/generate-pricing.ts (see pricing.generated.ts, do not edit by hand).
// Ollama Cloud is subscription-billed; these are equivalent pay-as-you-go
// rates so /cost shows comparable usage, not actual charges.

/** Resolve the price for an Ollama Cloud model ID. Exact match only;
 *  unmapped models return zero. */
function resolvePrice(id: string): ModelPrice {
  return MODEL_PRICING[id] ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

// --- Max output tokens ---
// Per-model limits are probed against the live API by scripts/generate-limits.ts
// (see limits.generated.ts, do not edit by hand). /api/show does not expose the
// limit, so models without a probed value fall back to 32768.

/** Resolve the max output tokens for an Ollama Cloud model ID. Exact match only;
 *  unmapped models fall back to 32768. */
function resolveMaxTokens(id: string): number {
  return MODEL_MAX_OUTPUT_TOKENS[id] ?? 32768;
}

// --- Constants ---
const FETCH_TIMEOUT_MS = 10000;
// How long a stored catalog is considered fresh before the next network refresh
// (mirrors pi-mono's REMOTE_CATALOG_REFRESH_INTERVAL_MS in remote-catalog-provider.ts).
const REFRESH_COOLDOWN_MS = 4 * 60 * 60 * 1000;
/** `/api/show` answers are stable within a session; cached to avoid refetching every model on discovery. */
const SHOW_CACHE_TTL_MS = 5 * 60 * 1000;

/** API id served by this extension's provider-level `classifiers` map. */
export const DECISION_API = "ollama-system-one";
/** Ollama Cloud accepts up to this many images per decision request. */
export const DECISION_MAX_IMAGES = 4;

// The cloud extension always targets ollama.com; local Ollama daemons (typically
// pointed at via OLLAMA_API_BASE for the local CLI) are a different product and
// must not silently redirect cloud requests. Warn once at module load if the
// env var looks like a non-cloud target so the misconfiguration is visible.
const CLOUD_BASE_URL = "https://ollama.com";
const envBase = typeof process !== "undefined" ? process.env?.OLLAMA_API_BASE : undefined;
if (envBase) {
  // Warn when OLLAMA_API_BASE is set to anything other than the cloud host.
  // Parse the URL so lookalikes (e.g. https://ollama.com.evil.com) are not
  // mistaken for the cloud base. OLLAMA_API_BASE is otherwise ignored: this
  // extension always targets CLOUD_BASE_URL.
  let isCloudBase = false;
  try {
    const url = new URL(envBase);
    isCloudBase = url.protocol === "https:" && url.hostname === "ollama.com";
  } catch {
    // Invalid URL: not the cloud base.
  }
  if (!isCloudBase) {
    console.warn(
      `[pi-ollama-cloud] Ignoring OLLAMA_API_BASE=${envBase}; ` +
        `this extension always targets ${CLOUD_BASE_URL}. ` +
        `Unset OLLAMA_API_BASE (or set it to the cloud URL) to silence this warning.`,
    );
  }
}
export const OLLAMA_BASE = CLOUD_BASE_URL.replace(/\/+$/, "");

// --- Raw API types ---
/** Response from POST /api/show */
interface OllamaShowResponse {
  model_info?: Record<string, unknown> | null;
  capabilities: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOllamaShowResponse(value: unknown): value is OllamaShowResponse {
  return (
    isRecord(value) &&
    (value.model_info === undefined || value.model_info === null || isRecord(value.model_info)) &&
    Array.isArray(value.capabilities) &&
    value.capabilities.every((capability) => typeof capability === "string")
  );
}

// --- Assembly: raw API data -> ProviderModelConfig[] ---

/**
 * Build an explicit OpenAICompletionsCompat for an Ollama Cloud model.
 * Every flag is set explicitly so the contract is visible to maintainers.
 *
 * Ollama API reference: https://docs.ollama.com/api/openai-compatibility
 * pi type definition: https://github.com/earendil-works/pi/blob/b94482762321ed0b9f8f245be57c84d786a7105d/packages/ai/src/types.ts#L361-L400
 * pi compat resolution:  https://docs.ollama.com/api/openai-compatibility https://github.com/badlogic/pi-mono/blob/main/packages/ai/src/types.ts#L365-L425
 */
function buildCompat(): ChatModelConfig["compat"] {
  return {
    // Ollama uses "system" role, not "developer" (ollama: docs.ollama.com/api/openai-compatibility, pi: types.ts#supportsDeveloperRole).
    supportsDeveloperRole: false,
    // reasoning_effort works (ollama: docs.ollama.com/api/openai-compatibility, pi: types.ts#supportsReasoningEffort).
    supportsReasoningEffort: true,
    // "store" is not a supported field (ollama: docs.ollama.com/api/openai-compatibility, pi: types.ts#supportsStore).
    supportsStore: false,
    // Ollama lists "max_tokens", not "max_completion_tokens" (ollama: docs.ollama.com/api/openai-compatibility, pi: types.ts#maxTokensField).
    maxTokensField: "max_tokens",
    // stream_options.include_usage is supported (ollama: docs.ollama.com/api/openai-compatibility, pi: types.ts#supportsUsageInStreaming).
    supportsUsageInStreaming: true,
    // Default: tool results don't need a name field (pi: types.ts#requiresToolResultName).
    requiresToolResultName: false,
    // Default: no assistant message required between tool result and user (pi: types.ts#requiresAssistantAfterToolResult).
    requiresAssistantAfterToolResult: false,
    // Ollama supports native thinking blocks (pi: types.ts#requiresThinkingAsText).
    requiresThinkingAsText: false,
    // DeepSeek-specific, not needed for Ollama (pi: types.ts#requiresReasoningContentOnAssistantMessages).
    requiresReasoningContentOnAssistantMessages: false,
    // reasoning_effort format works (pi: types.ts#thinkingFormat).
    thinkingFormat: "openai",
    // Ollama does not support tool_choice, so strict mode is unavailable (ollama: docs.ollama.com/api/openai-compatibility, pi: types.ts#supportsStrictMode).
    supportsStrictMode: false,
    // Session affinity headers not relevant for Ollama (pi: types.ts#sendSessionAffinityHeaders).
    sendSessionAffinityHeaders: false,
    // No explicit cache-retention API (pi: types.ts#supportsLongCacheRetention).
    supportsLongCacheRetention: false,
    // Not z.ai (pi: types.ts#zaiToolStream).
    zaiToolStream: false,
    // Anthropic cache_control not relevant; Ollama has implicit KV cache only (pi: types.ts#cacheControlFormat).
    // Explicitly undefined: JSON.stringify drops undefined values, keeping
    // models.generated.ts structurally consistent with assembleModels() runtime output.
    cacheControlFormat: undefined,
    // OpenRouter / Vercel AI Gateway routing prefs. pi-ai's OpenAI transport
    // truthiness-checks the raw model.compat (not the resolved getCompat() value)
    // and forwards it verbatim: `if (model.compat?.openRouterRouting)
    // params.provider = ...` in packages/ai/src/api/openai-completions.ts. `{}` is
    // truthy, so baking it in sent a stray `provider: {}` on every Ollama request.
    // Express "none" as undefined, never `{}`; undefined is falsy at the wire site
    // and JSON.stringify drops it from models.generated.ts. The boolean flags above
    // stay explicit `false` on purpose: omitting a boolean makes getCompat() fall
    // back to detectCompat's generic-OpenAI defaults, which are wrong for Ollama
    // (e.g. maxTokensField -> "max_completion_tokens", supportsStrictMode -> true).
    openRouterRouting: undefined,
    vercelGatewayRouting: undefined,
  };
}

// Explicitly decide what a model is from `/api/show` capabilities, never from
// its name: chat models need `tools` and are not decision models; decision
// models report `decision` and never appear in the chat catalog.
export const isDecisionModel = (data: OllamaShowResponse): boolean => data.capabilities.includes("decision");

export const isChatModel = (data: OllamaShowResponse): boolean =>
  data.capabilities.includes("tools") && !isDecisionModel(data);

const validatedEntries = (raw: Record<string, unknown>): Array<readonly [string, OllamaShowResponse]> =>
  Object.entries(raw).map(([id, data]) => {
    if (!isOllamaShowResponse(data)) {
      throw new Error(`Invalid /api/show response for ${id}: expected string capabilities and model_info object.`);
    }
    return [id, data] as const;
  });

export function assembleModels(raw: Record<string, unknown>): ChatModelConfig[] {
  return validatedEntries(raw)
    .filter(([, data]) => isChatModel(data))
    .map(([id, data]) => ({
      id,
      name: id,
      reasoning: data.capabilities.includes("thinking"),
      thinkingLevelMap: resolveThinkingLevelMap(id, data.capabilities),
      input: (data.capabilities.includes("vision") ? ["text", "image"] : ["text"]) as ("text" | "image")[],
      cost: resolvePrice(id),
      contextWindow: getContextLength(data.model_info ?? {}),
      maxTokens: resolveMaxTokens(id),
      compat: buildCompat(),
    }));
}

/** A decision model config, matching Pi's `type: "classifier"` model shape. */
export interface DecisionModelConfig {
  type: "classifier";
  id: string;
  name: string;
  api: string;
  input: ("text" | "image")[];
  inputLimits?: { images: { maxPerRequest: number } };
  cost: ModelPrice;
  contextWindow: number;
}

/**
 * Decision models are discovered from `/api/show`, not from their names: any
 * model that reports the `"decision"` capability is served through the
 * System One endpoint instead of chat. Vision-capable decision models accept
 * a shared image array; the rest stay text-only.
 */
export function assembleDecisionModels(raw: Record<string, unknown>): DecisionModelConfig[] {
  return validatedEntries(raw)
    .filter(([, data]) => isDecisionModel(data))
    .map(([id, data]) => {
      const vision = data.capabilities.includes("vision");
      return {
        type: "classifier" as const,
        id,
        name: id,
        api: DECISION_API,
        input: (vision ? ["text", "image"] : ["text"]) as ("text" | "image")[],
        ...(vision ? { inputLimits: { images: { maxPerRequest: DECISION_MAX_IMAGES } } } : {}),
        cost: resolvePrice(id),
        contextWindow: getContextLength(data.model_info ?? {}),
      };
    });
}

// --- Fetch Models ---
export async function fetchModelIds(signal?: AbortSignal, timeoutMs = FETCH_TIMEOUT_MS): Promise<string[]> {
  const headers: Record<string, string> = {};
  const apiKey = process.env.OLLAMA_API_KEY;
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const res = await fetchJsonWithTimeout<unknown>(`${OLLAMA_BASE}/v1/models`, { headers }, timeoutMs, signal);

  if (res.status === 429) {
    throw new Error("Ollama Cloud model list fetch rate limited. Try again shortly.");
  }
  if (!res.ok) {
    if (res.status === 0) {
      throw new Error(
        `Ollama Cloud model list fetch failed: transport error (${res.error || "unknown"}). Try again shortly.`,
      );
    }
    throw new Error(`Failed to fetch model list: ${res.status}${res.error ? ` - ${res.error}` : ""}`);
  }
  if (!isRecord(res.data) || !Array.isArray(res.data.data)) {
    throw new Error("Failed to fetch model list: unexpected response shape (expected a data array).");
  }
  const ids: string[] = [];
  for (const [index, model] of res.data.data.entries()) {
    if (!isRecord(model) || typeof model.id !== "string" || model.id.trim() !== model.id || model.id === "") {
      throw new Error(`Failed to fetch model list: invalid model ID at data[${index}].`);
    }
    ids.push(model.id);
  }
  return ids;
}

export interface FetchModelDetailsOptions {
  /** Bypass the in-process `/api/show` cache (a forced catalog refresh). */
  force?: boolean;
  /** Override the cache TTL; 0 disables caching. */
  cacheTtlMs?: number;
}

interface CachedShow {
  expiresAt: number;
  data: OllamaShowResponse;
}

const showCache = new Map<string, CachedShow>();

/** Clear cached `/api/show` details (tests and explicit resets). */
export const clearModelDetailsCache = (): void => {
  showCache.clear();
};

export async function fetchModelDetails(
  id: string,
  signal?: AbortSignal,
  timeoutMs = FETCH_TIMEOUT_MS,
  options?: FetchModelDetailsOptions,
): Promise<OllamaShowResponse> {
  const ttl = options?.cacheTtlMs ?? SHOW_CACHE_TTL_MS;
  if (ttl > 0 && options?.force !== true) {
    const cached = showCache.get(id);
    if (cached && cached.expiresAt > Date.now()) return cached.data;
  }
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const apiKey = process.env.OLLAMA_API_KEY;
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const res = await fetchJsonWithTimeout<unknown>(
    `${OLLAMA_BASE}/api/show`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ model: id }),
    },
    timeoutMs,
    signal,
  );

  if (res.status === 429) {
    throw new Error("Ollama Cloud /api/show rate limited. Try again shortly.");
  }
  if (!res.ok) {
    if (res.status === 0) {
      throw new Error(
        `Ollama Cloud /api/show for ${id} failed: transport error (${res.error || "unknown"}). Try again shortly.`,
      );
    }
    throw new Error(`Failed to fetch /api/show for ${id}: ${res.status}${res.error ? ` - ${res.error}` : ""}`);
  }
  if (!isOllamaShowResponse(res.data)) {
    throw new Error(
      `Failed to fetch /api/show for ${id}: unexpected response shape (expected string capabilities and model_info object).`,
    );
  }
  if (ttl > 0) {
    if (showCache.size >= 128 && !showCache.has(id)) {
      const oldest = showCache.keys().next();
      if (!oldest.done) showCache.delete(oldest.value);
    }
    showCache.set(id, { expiresAt: Date.now() + ttl, data: res.data });
  }
  return res.data;
}

/**
 * Fetch per-model /api/show details for a list of model IDs, 8 workers at a time.
 * Returns the models that succeeded. Throws when every detail request fails
 * (the zero-succeeded case), so the caller can surface a real failure instead
 * of an empty catalog.
 */
export async function refreshOllamaCloudModels(
  modelIds: string[],
  signal?: AbortSignal,
  options?: FetchModelDetailsOptions,
): Promise<{ models: Record<string, OllamaShowResponse>; failed: number }> {
  const detailResults = await concurrentMap(modelIds, 8, async (id) => {
    return [id, await fetchModelDetails(id, signal, FETCH_TIMEOUT_MS, options)] as const;
  });
  const models: Record<string, OllamaShowResponse> = {};
  let failed = 0;
  for (const result of detailResults) {
    if (result.status === "fulfilled") {
      const [id, data] = result.value;
      models[id] = data;
    } else {
      failed++;
    }
  }
  if (Object.keys(models).length === 0) {
    throw new Error(`Failed to fetch model details${failed ? ` (${failed} failed)` : ""}`);
  }
  return { models, failed };
}

// --- refreshModels callback ---

/**
 * True when the persisted snapshot is young enough to skip the network round trip
 * and the refresh isn't forced (`pi update --models`). Mirrors pi-mono's
 * `remote-catalog-provider`.
 */
export function isStoredCatalogFresh(context: RefreshModelsContext): boolean {
  return context.force !== true
    && context.stored?.checkedAt !== undefined
    && Date.now() - context.stored.checkedAt < REFRESH_COOLDOWN_MS;
}

/**
 * The `refreshModels` callback pi invokes for the "ollama-cloud" provider.
 * Pi calls it twice per refresh: a restore phase (`allowNetwork: false`) before
 * auth resolution, then a network phase (`allowNetwork: true`) only when a
 * credential resolves. The composer swaps the return value into the model list
 * on every invocation, so this must never return `[]`.
 *
 * The model fetch itself is keyless (public `/v1/models` and `/api/show`
 * endpoints; `Authorization` is only added when `OLLAMA_API_KEY` is set). But
 * pi only invokes this network phase when a credential resolves, so a
 * credentialless user stays on `GENERATED_MODELS` until they configure a key.
 * That is a non-issue in practice because a credentialless user cannot run
 * models anyway.
 */
export async function refreshOllamaCatalog(context: RefreshModelsContext): Promise<ProviderModelConfig[]> {
  // The fallback list: supported models from the persisted snapshot (copied)
  // when any remain, else the baked-in chat catalog. The snapshot can hold
  // chat and decision models; both are kept because a refresh replaces the
  // list wholesale.
  // A mutable copy is returned because the stored list is `readonly` and the
  // return type is a mutable array.
  const storedModels = context.stored?.models;
  const fallback = storedModels?.length ? [...storedModels] : GENERATED_MODELS;

  // Restore phase. Rehydrate from the persisted snapshot so removals stick
  // across sessions; fall back to the baked-in list on first launch. Also the
  // early-out for an already-aborted signal.
  if (!context.allowNetwork || context.signal.aborted) {
    return fallback;
  }

  // Cooldown: skip the network fetch when the stored catalog was checked within
  // the freshness window and the refresh isn't forced. A forced refresh
  // (pi update --models) always fetches.
  if (isStoredCatalogFresh(context)) {
    return fallback;
  }

  // Network phase. The /v1/models and /api/show endpoints are publicly
  // accessible and do not require authentication, so context.credential is
  // intentionally not threaded into fetchModelIds/fetchModelDetails. Nothing on
  // this path needs the credential.
  //
  // Pi's model-selector aborts a catalog refresh after 15s
  // (packages/coding-agent/src/modes/interactive/components/model-selector.ts
  // in pi-mono), so a cold refresh must stay under that budget or the in-memory
  // list won't update on the first picker-open. With ~18 models and 8 workers
  // this is ~1s today; revisit if the catalog grows or the API slows.
  let raw: Record<string, OllamaShowResponse>;
  let failed = 0;
  try {
    const listedModelIds = await fetchModelIds(context.signal);
    if (context.signal.aborted) {
      return fallback;
    }
    if (listedModelIds.length === 0) {
      return fallback;
    }
    const result = await refreshOllamaCloudModels(listedModelIds, context.signal, { force: context.force === true });
    raw = result.models;
    failed = result.failed;
  } catch (error) {
    // Abort mid-flight returns the current baseline; any other error propagates
    // and pi keeps the last good catalog (no publish was reached).
    if (context.signal.aborted) {
      return fallback;
    }
    throw error;
  }
  if (context.signal.aborted) {
    return fallback;
  }

  const chatModels = assembleModels(raw);
  const decisionModels = assembleDecisionModels(raw);
  const models = [...chatModels, ...decisionModels];
  // Guard: an empty assembled list (e.g. the live API returned no usable
  // models) must not be persisted or swapped in, or it would kill the provider
  // for the cooldown window. Keep the last good catalog instead.
  if (models.length === 0) {
    return fallback;
  }

  // The store is typed to pi-ai's internal Model shape, so rehydrate the live
  // list with the provider identity fields. A Model is structurally assignable
  // to ProviderModelConfig, so the same list is returned to pi (the composer
  // overrides provider/api/baseUrl on the in-memory swap regardless).
  const persisted = models.map((model) => ({
    ...model,
    provider: "ollama-cloud",
    api: "api" in model ? model.api : "openai-completions",
    baseUrl: `${OLLAMA_BASE}/v1`,
  }));

  // Best-effort persistence into pi's FileModelsStore. The in-memory list swap
  // happens automatically from the return value, so a failed store write must
  // not prevent returning the fresh catalog.
  if (failed === 0) {
    // Fully successful: persist the fresh catalog.
    try {
      const published = await context.publish({ persist: { models: persisted, checkedAt: Date.now() } });
      if (!published) {
        console.warn("[pi-ollama-cloud] Catalog persist rejected (generation check failed or refresh superseded).");
      }
    } catch {
      // Persistence failure is non-fatal.
    }
  } else {
    // Partial failure: keep the last-good catalog (if any) but advance checkedAt
    // so the cooldown applies and a flaky catalog isn't re-fetched on every
    // /model open, then surface the incomplete refresh. Mirrors pi-mono's
    // remote-catalog-provider, which persists then throws on a transient failure;
    // pi keeps the last-good catalog and reports the error.
    if (storedModels?.length && context.stored) {
      try {
        const published = await context.publish({
          persist: { ...context.stored, models: storedModels, checkedAt: Date.now() },
        });
        if (!published) {
          console.warn(
            "[pi-ollama-cloud] Partial-failure persist rejected (generation check failed or refresh superseded).",
          );
        }
      } catch {
        // Persistence failure is non-fatal.
      }
    }
    throw new Error(`Ollama Cloud catalog refresh incomplete: ${failed} model(s) failed`);
  }

  return persisted;
}
