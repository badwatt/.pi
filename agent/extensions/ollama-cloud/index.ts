/**
 * Ollama Cloud Provider Extension
 *
 * Registers Ollama Cloud as a model provider with a baked-in fallback catalog
 * and a native `refreshModels` callback that overlays live API updates.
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

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig, resolveWebToolsEnv } from "./config.js";
import { GENERATED_MODELS } from "./models.generated.js";
import { OLLAMA_BASE, isDecisionModel, refreshOllamaCatalog } from "./models.js";
import { fetchUsage, fetchUsageStats, formatUsage, formatUsageStatusColored, type UsageStats } from "./usage.js";
import { getCloudApiKey } from "./utils.js";
import { registerWebFetchTool, registerWebSearchTool } from "./web-tools.js";

/** Guard usage-status refreshes against stale generations and duplicate triggers. */
export function createUsageStatusRefreshGuard() {
  let generation = 0;
  let inFlightGeneration: number | undefined;

  return {
    invalidate() {
      generation += 1;
    },
    async run(
      isCurrent: () => boolean,
      refresh: (stillCurrent: () => boolean) => Promise<string | undefined>,
      setStatus: (text: string | undefined) => void,
    ): Promise<void> {
      if (inFlightGeneration === generation || !isCurrent()) return;
      const requestGeneration = generation;
      inFlightGeneration = requestGeneration;
      try {
        const text = await refresh(() => generation === requestGeneration && isCurrent());
        if (generation === requestGeneration && isCurrent()) setStatus(text);
      } catch {
        if (generation === requestGeneration && isCurrent()) setStatus(undefined);
      } finally {
        if (inFlightGeneration === requestGeneration) inFlightGeneration = undefined;
      }
    },
  };
}

/** Resolve the new enabled state for /ollama-usage-status from its argument. */
export function resolveUsageStatusToggle(arg: string, current: boolean): { enabled: boolean; error?: string } {
  const a = arg.trim().toLowerCase();
  if (a === "on" || a === "enable") return { enabled: true };
  if (a === "off" || a === "disable") return { enabled: false };
  if (a === "") return { enabled: !current };
  return {
    enabled: current,
    error: `Unknown argument "${arg.trim()}". Usage: /ollama-usage-status [on|off|enable|disable]`,
  };
}


// --- Clef, the decision model -------------------------------------------------------
//
// Ollama serves Clef through `/v1/systemone` instead of chat completions. Pi's built-in
// System One client is bound to its own providers, so this implements the small
// `classify()` call itself. It used to be a separate extension (ollama-clef) registering
// its own provider; merging it here means one credential and one /login entry.

const CLEF_API = "ollama-system-one";
const CLEF_PRICE = { input: 0.24, output: 0, cacheRead: 0.24, cacheWrite: 0 };

type ClefQuestion = { type: "choice" | "score" | "bool"; [key: string]: unknown };
type ClefContext = { state: unknown; questions: Record<string, ClefQuestion>; images?: unknown[] };
type ClefOptions = { apiKey?: string; signal?: AbortSignal; headers?: Record<string, string> };
type ClefModelRef = { api: string; provider: string; id: string; baseUrl: string };

/** One decision-model config; every entry this function builds looks the same. */
const decisionModel = (id: string, contextWindow = 65536) => ({
  type: "classifier" as const,
  id,
  name: id,
  api: CLEF_API,
  input: ["text"] as ("text" | "image")[],
  cost: CLEF_PRICE,
  contextWindow,
});

/**
 * The decision models Ollama lists, or the built-in fallback when the catalog cannot be
 * read.
 *
 * Discovered, not hardcoded: whatever family `isDecisionModel` accepts appears here, so
 * a future decision model is one addition to that family list and nothing else. The
 * fallback keeps `clef:27b` working offline, which is the model this shipped with.
 */
const FALLBACK_DECISION_MODELS = [decisionModel("clef:27b")];

async function fetchDecisionModels(signal?: AbortSignal): Promise<ReturnType<typeof decisionModel>[]> {
  try {
    const res = await fetch(`${OLLAMA_BASE}/v1/models`, { signal });
    if (!res.ok) return FALLBACK_DECISION_MODELS;
    const body = await res.json();
    const ids = (body?.data ?? [])
      .map((entry: { id?: unknown }) => (typeof entry?.id === "string" ? entry.id : ""))
      .filter((id: string) => id && isDecisionModel(id));
    return ids.length > 0 ? ids.map((id: string) => decisionModel(id)) : FALLBACK_DECISION_MODELS;
  } catch {
    return FALLBACK_DECISION_MODELS;
  }
}

const wireQuestions = (questions: Record<string, ClefQuestion>): Record<string, ClefQuestion> =>
  Object.fromEntries(
    Object.entries(questions).map(([id, q]) => [id, q.type === "bool" ? { ...q, type: "noul" as "bool" } : q]),
  );

const toAnswer = (q: ClefQuestion, a: Record<string, unknown>): Record<string, unknown> => {
  if (q.type === "choice") return { type: "choice", choice: a.choice, probabilities: a.probabilities, confidence: a.confidence };
  if (q.type === "score") return { type: "score", score: a.score, confidence: a.confidence };
  return { type: "bool", probability: a.noul };
};

const clefUsage = (
  raw: { input_tokens?: number; output_tokens?: number } | undefined,
): Record<string, unknown> | undefined => {
  if (!raw) return undefined;
  const input = raw.input_tokens ?? 0;
  const output = raw.output_tokens ?? 0;
  const cost = { input: (input * CLEF_PRICE.input) / 1e6, output: 0, cacheRead: 0, cacheWrite: 0 };
  return { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: { ...cost, total: cost.input } };
};

const classifyClef = async (
  model: ClefModelRef,
  context: ClefContext,
  options?: ClefOptions,
): Promise<Record<string, unknown>> => {
  const base = { api: model.api, provider: model.provider, model: model.id, timestamp: Date.now() };
  try {
    if (context.images?.length) throw new Error(`${model.id} accepts text only`);
    if (!options?.apiKey) throw new Error("No OLLAMA_API_KEY");
    const res = await fetch(`${model.baseUrl.replace(/\/+$/u, "")}/systemone`, {
      method: "POST",
      headers: { ...options.headers, authorization: `Bearer ${options.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: model.id, state: context.state, questions: wireQuestions(context.questions) }),
      signal: options.signal,
    });
    const body = await res.json();
    if (!res.ok) throw new Error(`Ollama System One error (${res.status}): ${JSON.stringify(body)}`);
    const answers = Object.fromEntries(
      Object.entries(context.questions).map(([id, q]) => [id, toAnswer(q, body.answers?.[id] ?? {})]),
    );
    return { ...base, answers, usage: clefUsage(body.usage), stopReason: "stop" };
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
      classifiers: { [CLEF_API]: { classify: classifyClef } },
      // A catalog refresh replaces the model list with the live chat catalog, which has
      // no decision models in it, so they are re-appended to whatever it returns.
      refreshModels: async (context: any) => {
        const refreshed = await refreshOllamaCatalog(context);
        const current = await fetchDecisionModels(context?.signal);
        return [
          ...refreshed.map((model) => ({ ...model, api: "openai-completions" })),
          ...current,
        ];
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
    registerMergedProvider();
    // The live decision catalogue, once the scoped list has already been resolved: a
    // second registration is cheap and keeps the network off the critical path.
    void fetchDecisionModels(ctx?.signal).then((decisions) => {
      if (decisions.length > FALLBACK_DECISION_MODELS.length) registerMergedProvider(decisions);
    });
  });

  // --- Web Tools Management ---

  /**
   * Ensure web tools are registered (idempotent).
   * Returns true if any tools were newly registered.
   */
  function ensureWebToolsRegistered(): boolean {
    const allTools = pi.getAllTools();
    let registered = false;
    if (!allTools.some((t) => t.name === "ollama_web_search")) {
      registerWebSearchTool(pi);
      registered = true;
    }
    if (!allTools.some((t) => t.name === "ollama_web_fetch")) {
      registerWebFetchTool(pi);
      registered = true;
    }
    return registered;
  }

  /**
   * Add or remove web tools from the active tools set.
   */
  function setWebToolsActive(active: boolean) {
    const currentActive = pi.getActiveTools();
    const webToolNames = ["ollama_web_search", "ollama_web_fetch"];

    if (active) {
      const missing = webToolNames.filter((n) => !currentActive.includes(n));
      if (missing.length > 0) {
        pi.setActiveTools([...currentActive, ...missing]);
      }
    } else {
      const filtered = currentActive.filter((t) => !webToolNames.includes(t));
      if (filtered.length < currentActive.length) {
        pi.setActiveTools(filtered);
      }
    }
  }

  // Config is read once per extension factory invocation (on the first
  // session_start). The factory is re-invoked on /new, /fork, /resume, and
  // /reload, so runtime toggles (e.g. /ollama-webtools, /ollama-usage-status)
  // reset to the config default on each session restart. Restart pi or /reload
  // to pick up config file changes.
  let configLoaded = false;
  let webToolsEnabled = false;
  let usageStatusEnabled = false;

  pi.on("session_start", async (_event, ctx) => {
    if (!configLoaded) {
      configLoaded = true;
      const config = loadConfig(ctx.cwd);
      if (config.webTools !== false) {
        webToolsEnabled = true;
        ensureWebToolsRegistered();
      }
      // The status bar is opt-in: enabled only when the config explicitly sets it true.
      usageStatusEnabled = config.usageStatus === true;
    }
    // On every session start (including resume/fork/new), re-apply the
    // runtime state. Tools may have been unregistered during teardown.
    if (webToolsEnabled) {
      ensureWebToolsRegistered();
      setWebToolsActive(true);
    }
    // Start the usage status bar when ollama-cloud is the active provider.
    if (usageStatusEnabled && isOllamaCloud(ctx)) {
      startUsageStatus(ctx);
    }
  });

  // --- Usage Command ---

  pi.registerCommand("ollama-cloud-usage", {
    description: "Show Ollama Cloud usage limits.",
    handler: async (_args, ctx) => {
      const apiKey = await getCloudApiKey(ctx);
      if (!apiKey) {
        ctx.ui.notify("No Ollama Cloud API key configured. Set OLLAMA_API_KEY or add to auth.json.", "error");
        return;
      }
      try {
        const data = await fetchUsage(apiKey);
        let stats: UsageStats | undefined;
        let statsError: string | undefined;
        try {
          stats = await fetchUsageStats(apiKey);
        } catch (err) {
          statsError = err instanceof Error ? err.message : String(err);
        }
        ctx.ui.notify(formatUsage(data, stats), "info");
        if (statsError) {
          ctx.ui.notify(`Ollama Cloud request statistics unavailable: ${statsError}`, "warning");
        }
      } catch (err) {
        ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
      }
    },
  });

  // --- Usage Status Bar ---

  // Footer status showing live quota while ollama-cloud is the
  // active provider. Refreshes on a 5-minute timer; agent_end also triggers a
  // refresh but is throttled to the same cooldown. Quota comes from the
  // /api/balance endpoint. The quota-bar concept is inspired by
  // @entelligentsia/pi-ollama-cloud-usage-tracker.
  const USAGE_STATUS_KEY = "ollama-usage";
  const USAGE_REFRESH_MS = 5 * 60_000;
  let usageTimer: ReturnType<typeof setInterval> | null = null;
  let usageActive = false;
  const usageRefreshGuard = createUsageStatusRefreshGuard();
  // Timestamp (ms) of the most recent refresh attempt; gates the agent_end
  // refresh so it fires at most once per cooldown. Set when a fetch starts, so
  // a failing endpoint is also throttled, not just a successful one.
  let lastRefreshAt = 0;

  async function refreshUsageStatus(ctx: ExtensionContext) {
    await usageRefreshGuard.run(
      () => usageActive && isOllamaCloud(ctx),
      async (stillCurrent) => {
        const apiKey = await getCloudApiKey(ctx);
        if (!stillCurrent() || !apiKey) return undefined;
        lastRefreshAt = Date.now();
        const data = await fetchUsage(apiKey);
        return formatUsageStatusColored(ctx.ui.theme, data);
      },
      (text) => ctx.ui.setStatus(USAGE_STATUS_KEY, text),
    );
  }

  function startUsageStatus(ctx: ExtensionContext) {
    if (usageActive) return;
    // The status bar is TUI-only; skip the fetch and timer in print/json/rpc.
    if (ctx.mode !== "tui") return;
    usageActive = true;
    refreshUsageStatus(ctx);
    usageTimer = setInterval(() => refreshUsageStatus(ctx), USAGE_REFRESH_MS);
  }

  function stopUsageStatus(ctx: ExtensionContext) {
    usageRefreshGuard.invalidate();
    usageActive = false;
    if (usageTimer) {
      clearInterval(usageTimer);
      usageTimer = null;
    }
    ctx.ui.setStatus(USAGE_STATUS_KEY, undefined);
  }

  function isOllamaCloud(ctx: ExtensionContext): boolean {
    return ctx.model?.provider === "ollama-cloud";
  }

  pi.on("model_select", async (_event, ctx) => {
    if (usageStatusEnabled && isOllamaCloud(ctx)) {
      startUsageStatus(ctx);
    } else {
      stopUsageStatus(ctx);
    }
  });

  pi.on("agent_end", async (_event, ctx) => {
    // Throttle the after-turn refresh to the same cooldown as the timer so a
    // burst of turns never exceeds one /api/balance call per 5 minutes.
    if (usageActive && isOllamaCloud(ctx) && Date.now() - lastRefreshAt >= USAGE_REFRESH_MS) {
      await refreshUsageStatus(ctx);
    }
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    stopUsageStatus(ctx);
  });

  pi.registerCommand("ollama-usage-status", {
    description:
      "Enable or disable the Ollama Cloud usage status bar. " +
      "Accepts optional argument: on/off/enable/disable. Without argument, toggles.",
    handler: async (args, ctx) => {
      const { enabled, error } = resolveUsageStatusToggle(args, usageStatusEnabled);
      if (error) {
        ctx.ui.notify(error, "error");
        return;
      }
      usageStatusEnabled = enabled;

      if (usageStatusEnabled && isOllamaCloud(ctx)) {
        startUsageStatus(ctx);
      } else {
        stopUsageStatus(ctx);
      }

      ctx.ui.notify(`Ollama Cloud usage status: ${usageStatusEnabled ? "enabled" : "disabled"}`, "info");
    },
  });

  // Only register the runtime toggle command when the env var doesn't force tools off.
  // PI_OLLAMA_WEB_TOOLS acts as a hard kill switch — no command to re-enable.
  if (resolveWebToolsEnv() !== false) {
    pi.registerCommand("ollama-webtools", {
      description:
        "Enable or disable Ollama Cloud web tools (ollama_web_search, ollama_web_fetch). " +
        "Accepts optional argument: on/off/enable/disable. Without argument, toggles.",
      handler: async (args, ctx) => {
        const arg = args.trim().toLowerCase();

        if (arg === "on" || arg === "enable") {
          webToolsEnabled = true;
        } else if (arg === "off" || arg === "disable") {
          webToolsEnabled = false;
        } else if (arg === "") {
          // Toggle current state
          webToolsEnabled = !webToolsEnabled;
        } else {
          ctx.ui.notify(`Unknown argument "${args.trim()}". Usage: /ollama-webtools [on|off|enable|disable]`, "error");
          return;
        }

        if (webToolsEnabled) {
          ensureWebToolsRegistered();
          setWebToolsActive(true);
        } else {
          setWebToolsActive(false);
        }

        ctx.ui.notify(`Ollama Web Tools: ${webToolsEnabled ? "enabled" : "disabled"}`, "info");
      },
    });
  }
}
