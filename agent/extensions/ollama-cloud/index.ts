/**
 * Ollama Cloud Provider Extension
 *
 * Registers Ollama Cloud as a model provider with a baked-in fallback catalog
 * and a native `refreshModels` callback that overlays live API updates.
 *
 * Web search and fetch come from pi-web-access; this extension registers no web tools.
 *
 * Setup:
 *   1. Get an API key from https://ollama.com
 *   2. Add to auth.json in the agent config dir (~/.pi/agent/auth.json, or set PI_CODING_AGENT_DIR):
 *      { "ollama-cloud": { "type": "api_key", "key": "your-key" } }
 *   3. Use /model or ctrl+l to select an Ollama Cloud model
 *
 * Two endpoints are used to build the model list:
 *   - GET  https://ollama.com/v1/models  -> list of model IDs
 *   - POST https://ollama.com/api/show   -> per-model details (capabilities, context length)
 *
 * Catalog behavior:
 *   - The baked-in GENERATED_MODELS list (via `npm run generate-models`) is the
 *     first-launch fallback when no persisted catalog exists.
 *   - On startup, /model open, and `pi update --models`, pi calls the
 *     `refreshModels` callback, which fetches the live catalog and persists it
 *     through pi's own FileModelsStore. Refresh is automatic.
 *
 * Only models with "tools" capability are registered.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { GENERATED_MODELS } from "./models.generated.js";
import {
  DECISION_API,
  DECISION_MAX_IMAGES,
  OLLAMA_BASE,
  assembleDecisionModels,
  fetchModelIds,
  refreshOllamaCatalog,
  refreshOllamaCloudModels,
  type DecisionModelConfig,
} from "./models.js";

// --- Decision models ----------------------------------------------------------------
//
// Ollama serves decision models through `/v1/systemone` instead of chat completions.
// Pi's built-in System One client would send images as data URLs or a TypeSafe assets
// map, while Ollama's cloud API takes a raw base64 `images` array (up to 4 images).
// This implements the small `classify()` call on top of Pi 1.11's decision-model
// interface: `type: "classifier"`, `input`, `inputLimits` and a provider-level
// classifier keyed by the model's own api id.

const DECISION_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

type DecisionQuestion = { type: "choice" | "score" | "bool"; [key: string]: unknown };
type DecisionImage = { data: string; mimeType: string };
type DecisionContext = {
  state: unknown;
  questions: Record<string, DecisionQuestion>;
  images?: DecisionImage[];
};
type DecisionOptions = { apiKey?: string; signal?: AbortSignal; headers?: Record<string, string> };
type DecisionModelRef = {
  api: string;
  provider: string;
  id: string;
  baseUrl: string;
  cost?: { input?: number };
  inputLimits?: { images?: { maxPerRequest?: number } };
};

/** Decision models are discovered from catalog capabilities; offline there is none. */
const FALLBACK_DECISION_MODELS: DecisionModelConfig[] = [];

async function fetchDecisionModels(signal?: AbortSignal): Promise<DecisionModelConfig[]> {
  try {
    const ids = await fetchModelIds(signal);
    if (ids.length === 0) return [];
    const { models } = await refreshOllamaCloudModels(ids, signal);
    return assembleDecisionModels(models);
  } catch {
    return [];
  }
}

const wireQuestions = (questions: Record<string, DecisionQuestion>): Record<string, DecisionQuestion> =>
  Object.fromEntries(
    Object.entries(questions).map(([id, q]) => [id, q.type === "bool" ? { ...q, type: "noul" as "bool" } : q]),
  );

const requiredNumber = (value: unknown, field: string, id: string): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Ollama System One returned an invalid ${field} for ${id}`);
  }
  return value;
};

const parseProbabilities = (value: unknown, id: string): Record<string, number> => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Ollama System One returned invalid probabilities for ${id}`);
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, probability]) => [
      key,
      requiredNumber(probability, `probability for ${id}.${key}`, id),
    ]),
  );
};

const toAnswer = (q: DecisionQuestion, answer: unknown, id: string): Record<string, unknown> => {
  if (answer === null || typeof answer !== "object" || Array.isArray(answer)) {
    throw new Error(`Ollama System One did not return an answer for ${id}`);
  }
  const record = answer as Record<string, unknown>;
  if (q.type === "choice") {
    if (record.type !== "choice" || typeof record.choice !== "string") {
      throw new Error(`Ollama System One did not return a choice answer for ${id}`);
    }
    return {
      type: "choice",
      choice: record.choice,
      probabilities: parseProbabilities(record.probabilities, id),
      confidence: requiredNumber(record.confidence, `confidence for ${id}`, id),
    };
  }
  if (q.type === "score") {
    if (record.type !== "score") {
      throw new Error(`Ollama System One did not return a score answer for ${id}`);
    }
    return {
      type: "score",
      score: requiredNumber(record.score, `score for ${id}`, id),
      confidence: requiredNumber(record.confidence, `confidence for ${id}`, id),
    };
  }
  if (record.type !== "noul") {
    throw new Error(`Ollama System One did not return a bool answer for ${id}`);
  }
  return { type: "bool", probability: requiredNumber(record.noul, `probability for ${id}`, id) };
};

const decisionUsage = (
  raw: { input_tokens?: number; output_tokens?: number } | undefined,
  inputPrice = 0,
): Record<string, unknown> | undefined => {
  if (!raw) return undefined;
  const input = raw.input_tokens ?? 0;
  const output = raw.output_tokens ?? 0;
  const cost = { input: (input * inputPrice) / 1e6, output: 0, cacheRead: 0, cacheWrite: 0 };
  return { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: { ...cost, total: cost.input } };
};

const classifyDecision = async (
  model: DecisionModelRef,
  context: DecisionContext,
  options?: DecisionOptions,
): Promise<Record<string, unknown>> => {
  const base = { api: model.api, provider: model.provider, model: model.id, timestamp: Date.now() };
  try {
    if (!options?.apiKey) throw new Error("No OLLAMA_API_KEY");
    const images = context.images ?? [];
    const maxImages = model.inputLimits?.images?.maxPerRequest ?? DECISION_MAX_IMAGES;
    if (images.length > maxImages) {
      throw new Error(`${model.id} accepts at most ${maxImages} images, got ${images.length}`);
    }
    for (const image of images) {
      if (!DECISION_IMAGE_TYPES.has(image.mimeType)) {
        throw new Error(`${model.id} accepts PNG, JPEG, and WebP images, got ${image.mimeType}`);
      }
    }
    const res = await fetch(`${model.baseUrl.replace(/\/+$/u, "")}/systemone`, {
      method: "POST",
      headers: { ...options.headers, authorization: `Bearer ${options.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: model.id,
        state: context.state,
        ...(images.length > 0 ? { images: images.map((image) => image.data) } : {}),
        questions: wireQuestions(context.questions),
      }),
      signal: options.signal,
    });
    const body = await res.json();
    if (!res.ok) throw new Error(`Ollama System One error (${res.status}): ${JSON.stringify(body)}`);
    const answers = Object.fromEntries(
      Object.entries(context.questions).map(([id, q]) => [id, toAnswer(q, body.answers?.[id], id)]),
    );
    return {
      ...base,
      answers,
      usage: decisionUsage(body.usage, model.cost?.input ?? 0),
      stopReason: "stop",
    };
  } catch (error) {
    const stopReason = options?.signal?.aborted ? "aborted" : "error";
    return { ...base, answers: {}, stopReason, errorMessage: error instanceof Error ? error.message : String(error) };
  }
};

// --- Main ---


export default async function (pi: ExtensionAPI) {
  /**
   * Register the provider with BOTH kinds of model under one id.
   *
   * Three things had to line up, all measured:
   * - `ollama-cloud` is a built-in provider, so registering it is an override, and the
   *   override path keeps the operations the built-in knows — a classifier model riding
   *   along was silently dropped. Dropping the built-in first makes this a fresh
   *   registration, where chat and decision models coexist.
   * - `unregisterProvider` + `registerProvider` at factory time are queued and coalesced
   *   into that same override. Called from `session_start` they apply immediately, which
   *   is what makes the classifier stick.
   * - No provider-level `api`: it would apply to every model, including the decision
   *   ones, whose implementation is keyed by their own api id.
   *
   * The id stays `ollama-cloud`, so the stored credential is the same one and /login
   * shows a single Ollama entry for chat and decisions together.
   */
  function registerMergedProvider(decisions = FALLBACK_DECISION_MODELS): void {
    // The decision model used to live in its own extension under this id. A provider
    // registered by an extension outlives that extension in the same process — /reload
    // replaces the extensions but not their registrations — so the old id is dropped
    // explicitly, or it keeps appearing in every picker after the upgrade.
    (pi as any).unregisterProvider?.("ollama-cloud-decisions");
    (pi as any).unregisterProvider?.("ollama-cloud");
    // Nothing below may `await`: pi resolves `ctx.scopedModels` from `enabledModels`
    // against the catalogue as it stands at session start, and leaving the provider
    // unregistered across a network call made `ollama-cloud/*` match nothing — the
    // provider disappeared from the scoped list and from Ctrl+P cycling. The live
    // decision catalogue arrives later, through `refreshModels` and the follow-up below.
    pi.registerProvider("ollama-cloud", {
      name: "Ollama Cloud",
      baseUrl: `${OLLAMA_BASE}/v1`,
      apiKey: "$OLLAMA_API_KEY",
      models: [
        ...GENERATED_MODELS.map((model) => ({ ...model, api: "openai-completions" })),
        ...decisions,
      ],
      classifiers: { [DECISION_API]: { classify: classifyDecision } },
      // A catalog refresh replaces the model list with the live chat and decision
      // catalog, so both are returned together.
      refreshModels: async (context: any) => {
        const refreshed = await refreshOllamaCatalog(context);
        return refreshed.map((model: any) =>
          model.type === "classifier" ? model : { ...model, api: "openai-completions" },
        );
      },
    } as never);
  }

  // Registered at load as well as at session_start. `ctx.scopedModels` is resolved from
  // `enabledModels` against the catalogue as it stands then, and a provider that only
  // appears in a session_start handler is not in it yet — `ollama-cloud/*` matched
  // nothing and the provider was absent from the scoped list and Ctrl+P cycling. The
  // factory call fixes the scoping; the session_start one is what makes the decision
  // model stick (measured: the override at factory time keeps the built-in's operations).
  registerMergedProvider();

  pi.on("session_start", async (_event: any, ctx: any) => {
    // A persisted catalog already lists the decision models; reuse it and skip
    // the background `/v1/models` + `/api/show` round trips when possible.
    const known = ctx?.modelRegistry?.getModelsOfType?.("classifier", "ollama-cloud") ?? [];
    if (Array.isArray(known) && known.length > 0) {
      registerMergedProvider(known as DecisionModelConfig[]);
      return;
    }
    registerMergedProvider();
    // The live decision catalogue, once the scoped list has already been resolved: a
    // second registration is cheap and keeps the network off the critical path.
    void fetchDecisionModels(ctx?.signal).then((decisions) => {
      if (decisions.length > 0) registerMergedProvider(decisions);
    });
  });
}
