/** Quota, balance, and spend indicators for providers supported by current Pi releases. */

import {
  type ExtensionAPI,
  type ExtensionContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { createProvider, envApiKeyAuth } from "@earendil-works/pi-ai";
import {
  clampPercent,
  compactMoney,
  colorForPercent,
  detectProviderRoute,
  fetchAllUsages,
  formatFinancialAmount,
  formatPercent,
  formatQuota,
  lastDispatchedModel,
  pickGaugeModel,
  providerToPiProviderId,
  resolveUsageEndpoints,
  type FetchLike,
  type ProviderKey,
  type UsageByProvider,
  type UsageCredentialSource,
  type UsageData,
  type UsageTokens,
  XAI_MANAGEMENT_PROVIDER_ID,
} from "./core.js";
import { fetchUsageWithToken } from "./fetchers.js";
import {
  PROVIDER_LABELS,
  PROVIDERS,
  formatAccountBalance,
  formatAccountSpend,
} from "./providers.js";
import { UsageSelectorComponent } from "./selector.js";

export { UsageSelectorComponent };
export { XAI_MANAGEMENT_PROVIDER_ID } from "./core.js";

const POLL_INTERVAL_MS = 2 * 60 * 1000;
/** Our own id now: the status key and the update event are both internal to this repo. */
const EXTENSION_ID = "usage";
const STATUS_KEY = EXTENSION_ID;
const USAGE_UPDATE_EVENT = `${EXTENSION_ID}:update`;
const XAI_MANAGEMENT_PROVIDER_NAME = "xAI Management (usage)";

interface CredentialResolution {
  token?: string;
  error?: string;
}

interface UsageState extends UsageByProvider {
  activeProvider: ProviderKey | null;
  activeCredential: UsageCredentialSource;
  activeModel: ExtensionContext["model"];
  available: Partial<Record<ProviderKey, boolean>>;
  // The credential that produced each provider's footer data, so data fetched
  // with one key is never shown for a route that uses another.
  dataCredential: Partial<Record<ProviderKey, string>>;
}

// Optional seams for tests and embedders. Pi calls the extension with the API
// only, so every dependency falls back to the real implementation.
export interface UsageBarsDependencies {
  fetchFn?: FetchLike;
  env?: NodeJS.ProcessEnv;
  cacheFile?: string;
}

export default function (pi: ExtensionAPI, dependencies: UsageBarsDependencies = {}): void {
  // xAI exposes billing only through a separate Management Key. Register a
  // model-less provider so Pi owns secret prompting, storage, and resolution;
  // the key can never be selected for or sent to inference.
  pi.registerProvider(createProvider({
    id: XAI_MANAGEMENT_PROVIDER_ID,
    name: XAI_MANAGEMENT_PROVIDER_NAME,
    auth: {
      apiKey: envApiKeyAuth("xAI read-only Management Key", ["XAI_MANAGEMENT_KEY"]),
    },
    models: [],
    api: {
      stream() { throw new Error("Credential-only provider does not support inference"); },
      streamSimple() { throw new Error("Credential-only provider does not support inference"); },
    },
  }));

  pi.registerFlag("usage", {
    description: "Print one-line usage for the active provider and exit",
    type: "boolean",
    default: false,
  });

  const endpoints = resolveUsageEndpoints(dependencies.env);
  const requestConfig = { endpoints, fetchFn: dependencies.fetchFn, cacheFile: dependencies.cacheFile };
  const state: UsageState = {
    codex: null,
    claude: null,
    zai: null,
    "zai-cn": null,
    kimi: null,
    minimax: null,
    "minimax-cn": null,
    openrouter: null,
    deepseek: null,
    moonshot: null,
    "moonshot-cn": null,
    baseten: null,
    vercel: null,
    fireworks: null,
    xai: null,
    "opencode-go": null,
    "ollama-cloud": null,
    radius: null,
    activeProvider: null,
    activeCredential: "provider",
    activeModel: undefined,
    available: {},
    dataCredential: {},
  };

  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let pollInFlight: Promise<void> | undefined;
  let pollQueued = false;
  let currentContext: ExtensionContext | undefined;
  let sessionController: AbortController | undefined;
  let providerPollController: AbortController | undefined;

  const renderPercent = (theme: Theme, value: number) => {
    return theme.fg(colorForPercent(clampPercent(value)), formatPercent(value));
  };

  /** `5h`, `7d`, `90m`: a lane label that already states its window's length. */
  const isDurationLabel = (label: string | undefined): label is string =>
    typeof label === "string" && /^\d+[dmh]$/.test(label);

  const renderBar = (theme: Theme, value: number) => {
    const percent = clampPercent(value);
    // Same gauge as pi-ollama-cloud, so every provider's bar reads alike: ten
    // cells between edge markers, filled from the left.
    const width = 10;
    const filled = Math.min(Math.max(Math.floor(percent / 10), 0), width);
    return theme.fg(colorForPercent(percent), "▕") +
      theme.fg(colorForPercent(percent), "█".repeat(filled)) +
      theme.fg("dim", "░".repeat(width - filled)) +
      theme.fg(colorForPercent(percent), "▏");
  };



  function updateStatus(): void {
    const ctx = currentContext;
    if (!ctx || ctx.mode !== "tui") return;
    const provider = state.activeProvider;
    const current = provider !== null &&
      state.dataCredential[provider] === credentialKey(state.activeCredential, state.activeModel);
    if (!provider || (current && state.available[provider] === false)) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }

    const data = current ? state[provider] : null;
    const theme = ctx.ui.theme;
    const label = PROVIDER_LABELS[provider];
    if (!data) {
      ctx.ui.setStatus(STATUS_KEY, theme.fg("dim", `${label} usage: loading…`));
      return;
    }
    if (data.error) {
      ctx.ui.setStatus(STATUS_KEY, theme.fg("warning", `${label} usage unavailable (${data.error})`));
      return;
    }
    if (data.quotaHidden) {
      const financial = [
        data.accountBalance ? formatAccountBalance(data.accountBalance) : undefined,
        data.accountUsage ? formatAccountBalance(data.accountUsage) : undefined,
        data.accountSpend?.monthly === undefined
          ? undefined
          : `Month · ${formatFinancialAmount(data.accountSpend.monthly, data.accountSpend.unit)}`,
      ].filter((value): value is string => Boolean(value));
      const summary = financial.length > 0 ? financial.join(" · ") : data.notice;
      ctx.ui.setStatus(
        STATUS_KEY,
        summary ? theme.fg("dim", `${label} `) + theme.fg("muted", summary) : undefined,
      );
      return;
    }

    const session = clampPercent(data.session);
    const weekly = clampPercent(data.weekly);
    // Window names are what the user reads, so they say the length: 5h, 7d, 30d.
    // Reset countdowns moved to `/usage` — the bar is the glanceable view, and a
    // footer that also spells out "resets in 4d 6h" twice is unreadable.
    // A lane names its window. A label that already is a duration — `5h`, `7d` — comes from
    // the provider's own payload and is used as-is; the rest name a kind of window.
    const sessionPrefix = isDurationLabel(data.sessionLabel)
      ? data.sessionLabel
      : data.sessionLabel === "5-hour"
        ? "5h"
        : data.sessionLabel === "Interval"
          ? "int"
          : data.sessionLabel === "Key limit"
            ? "key"
            : "s";
    // The weekly lane used to print a literal `7d`; it now uses the label when the payload
    // gives one, so a provider with a different weekly window is not mislabelled.
    const weeklyPrefix = isDurationLabel(data.weeklyLabel) ? data.weeklyLabel : "7d";
    const quotaLanes: string[] = [];
    if (!data.sessionHidden) {
      quotaLanes.push(
        theme.fg("muted", `${sessionPrefix} `) + renderBar(theme, session) + " " + renderPercent(theme, data.session) +
          (data.sessionQuota ? theme.fg("muted", ` ${formatQuota(data.sessionQuota, true)}`) : ""),
      );
    }
    if (!data.weeklyHidden) {
      quotaLanes.push(
        theme.fg("muted", `${weeklyPrefix} `) + renderBar(theme, weekly) + " " + renderPercent(theme, data.weekly) +
          (data.weeklyQuota ? theme.fg("muted", ` ${formatQuota(data.weeklyQuota, true)}`) : ""),
      );
    }
    if (data.monthly !== undefined) {
      quotaLanes.push(
        theme.fg("muted", "30d ") + renderBar(theme, data.monthly) + " " + renderPercent(theme, data.monthly),
      );
    }
    // A prepaid balance: the amount, then how much of the credit it represents. No label —
    // "Available" said in eight characters what the money already says, and the gauge answers
    // "how much is left" on its own.
    if (data.balanceMoney && !data.balanceGauge) {
      // Bare money, no label and no separator of its own: it reads as one value, the way the
      // other providers read as one gauge.
      quotaLanes.push(theme.fg("accent", compactMoney(data.balanceMoney.amount, data.balanceMoney.unit)));
    }
    if (data.balanceGauge) {
      // Same direction and same colour rule as the lanes: the bar fills as the money is spent.
      const gauge = data.balanceGauge;
      quotaLanes.push(
        theme.fg(colorForPercent(gauge.percent), gauge.label) + " " + renderBar(theme, gauge.percent),
      );
    }
    const status =
      quotaLanes.join(" ") +
      (data.accountBalance ? theme.fg("muted", ` · ${formatAccountBalance(data.accountBalance)}`) : "") +
      (data.accountSpend?.monthly === undefined
        ? ""
        : theme.fg("muted", ` · Month ${formatFinancialAmount(data.accountSpend.monthly, data.accountSpend.unit)}`)) +
      (data.stale ? theme.fg("warning", " stale") : "") +
      (data.warning && !data.stale ? theme.fg("warning", " ⚠") : "");
    ctx.ui.setStatus(STATUS_KEY, status);
  }

  function credentialKey(credential: UsageCredentialSource, model: ExtensionContext["model"]): string {
    return credential === "model" ? `model:${model?.provider ?? ""}/${model?.id ?? ""}` : "provider";
  }

  function updateProviderFrom(model: ExtensionContext["model"]): boolean {
    const previousProvider = state.activeProvider;
    const previousKey = credentialKey(state.activeCredential, state.activeModel);
    const route = detectProviderRoute(model);
    state.activeProvider = route?.provider ?? null;
    state.activeCredential = route?.credential ?? "provider";
    state.activeModel = model;
    if (previousProvider !== state.activeProvider || previousKey !== credentialKey(state.activeCredential, model)) {
      providerPollController?.abort();
      updateStatus();
      return true;
    }
    return false;
  }

  /**
   * The model that just answered, read from the message itself.
   *
   * `message_end` fires before the message reaches the branch (measured), so the
   * transcript is still one turn behind there — but the event carries the answer's own
   * `provider`/`model`, which is the earliest moment the router's choice is knowable.
   */
  function modelFromMessage(message: any): ExtensionContext["model"] | null {
    const provider = message?.provider;
    const id = message?.model ?? message?.id;
    if (typeof provider !== "string" || !provider) return null;
    if (typeof id !== "string" || !id) return null;
    return { provider, id } as ExtensionContext["model"];
  }

  /**
   * The model a request actually went to.
   *
   * While a virtual model drives the session (`autorouter/auto`), `ctx.model` is
   * the selector, not the provider: it names the router, and no quota endpoint
   * belongs to it, so the bar disappeared exactly when the router took over. The
   * transcript records the physical model of every response — the one that spent
   * the quota — so the last assistant message is the honest answer.
   */
  function dispatchedModel(ctx: ExtensionContext): ExtensionContext["model"] | null {
    try {
      const last = lastDispatchedModel(ctx.sessionManager.getBranch());
      return last
        ? ({ provider: last.provider, id: last.model } as ExtensionContext["model"])
        : null;
    } catch {
      // A missing branch is not a reason to drop the bar entirely.
      return null;
    }
  }

  /**
   * The model the bar answers for: **the model selected right now**.
   *
   * The bars are a property of the model in play — its quota, its balance — so they
   * follow the selection, which is exactly what `/model`, model cycling and
   * autorouter's own switches change. This used to follow the last *dispatched* model
   * instead, and that showed one provider's quota while another provider's model was
   * selected.
   *
   * One case needs the transcript: a virtual model (`autorouter/auto`) is a selector,
   * not a provider — no quota endpoint belongs to it — so there the model that spent
   * the quota is the only honest answer.
   */
  function effectiveModel(ctx: ExtensionContext): ExtensionContext["model"] | null {
    return pickGaugeModel(ctx.model, Boolean(detectProviderRoute(ctx.model)), dispatchedModel(ctx));
  }

  function isClaudeSubscriptionAuth(source: string | undefined): boolean {
    // Pi exposes AuthResult.source as a human-readable label rather than a
    // credential-type discriminator. Keep this source-label assumption in one
    // place until ModelRegistry exposes the resolved credential type directly.
    return source === "OAuth";
  }

  async function resolveCredential(ctx: ExtensionContext, provider: ProviderKey): Promise<CredentialResolution> {
    const providerId = providerToPiProviderId(provider);
    if (!ctx.modelRegistry.getProvider(providerId)) return {};
    const status = ctx.modelRegistry.getProviderAuthStatus(providerId);
    if (!status.configured) return {};

    try {
      const resolved = await ctx.modelRegistry.getProviderAuth(providerId);
      if (provider === "claude" && !isClaudeSubscriptionAuth(resolved?.source)) return {};
      const token = resolved?.auth.apiKey;
      if (token) return { token };
      // Some OAuth flows (e.g. kimi-coding) expose the token only as a Bearer
      // Authorization header rather than as apiKey.
      const authorization = resolved?.auth.headers?.Authorization ?? resolved?.auth.headers?.authorization;
      if (typeof authorization === "string" && authorization.startsWith("Bearer ")) {
        return { token: authorization.slice("Bearer ".length) };
      }
      return { error: "configured authentication did not resolve a token" };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  async function resolveModelCredential(
    ctx: ExtensionContext,
    model: ExtensionContext["model"],
  ): Promise<CredentialResolution> {
    if (!model) return {};
    try {
      const resolved = await ctx.modelRegistry.getApiKeyAndHeaders(model);
      if (!resolved.ok) return { error: resolved.error };
      if (resolved.apiKey) return { token: resolved.apiKey };
      const authorization = resolved.headers?.Authorization ?? resolved.headers?.authorization;
      if (typeof authorization === "string" && authorization.startsWith("Bearer ")) {
        return { token: authorization.slice("Bearer ".length) };
      }
      return {};
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  async function fetchProvider(
    ctx: ExtensionContext,
    provider: ProviderKey,
    signal: AbortSignal,
    credentialSource: UsageCredentialSource = "provider",
  ): Promise<void> {
    const model = state.activeModel;
    const credential = credentialSource === "model"
      ? await resolveModelCredential(ctx, model)
      : await resolveCredential(ctx, provider);
    if (signal.aborted) return;

    let data: UsageData | null = null;
    if (credential.error) {
      data = { session: 0, weekly: 0, error: `auth resolution failed (${credential.error})` };
    } else if (credential.token) {
      data = await fetchUsageWithToken(provider, credential.token, signal, requestConfig);
      if (signal.aborted) return;
    }
    // Commit the data together with the credential that produced it, so a
    // fetch for a previous route can never be shown for the current one.
    state[provider] = data;
    state.available[provider] = Boolean(credential.token || credential.error);
    state.dataCredential[provider] = credentialKey(credentialSource, model);
  }

  async function runPoll(): Promise<void> {
    const ctx = currentContext;
    const sessionSignal = sessionController?.signal;
    const provider = state.activeProvider;
    if (!ctx || !sessionSignal || sessionSignal.aborted || ctx.mode !== "tui" || !provider) {
      updateStatus();
      return;
    }

    const controller = new AbortController();
    providerPollController = controller;
    const signal = AbortSignal.any([sessionSignal, controller.signal]);
    try {
      await fetchProvider(ctx, provider, signal, state.activeCredential);
      if (signal.aborted) return;
      const data = state[provider];
      if (data && !data.error) pi.events.emit(USAGE_UPDATE_EVENT, { provider, ...data });
      updateStatus();
    } finally {
      if (providerPollController === controller) providerPollController = undefined;
    }
  }

  async function poll(): Promise<void> {
    if (pollInFlight) {
      pollQueued = true;
      return pollInFlight;
    }
    do {
      pollQueued = false;
      pollInFlight = runPoll().catch(() => undefined).finally(() => {
        pollInFlight = undefined;
      });
      await pollInFlight;
    } while (pollQueued && !sessionController?.signal.aborted);
  }

  async function fetchAllForContext(ctx: ExtensionContext, signal: AbortSignal): Promise<UsageByProvider> {
    const resolutions = await Promise.all(PROVIDERS.map(async (provider) =>
      [provider, await resolveCredential(ctx, provider)] as const));
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");

    const tokens: UsageTokens = {};
    const authErrors: Partial<Record<ProviderKey, string>> = {};
    for (const [provider, resolution] of resolutions) {
      if (resolution.token) tokens[provider] = resolution.token;
      if (resolution.error) authErrors[provider] = resolution.error;
    }

    const results = await fetchAllUsages(tokens, { ...requestConfig, signal });
    for (const provider of PROVIDERS) {
      const error = authErrors[provider];
      if (error) results[provider] = { session: 0, weekly: 0, error: `auth resolution failed (${error})` };
    }
    return results;
  }

  pi.on("session_start", async (_event, ctx) => {
    currentContext = ctx;
    sessionController?.abort();
    sessionController = new AbortController();
    updateProviderFrom(effectiveModel(ctx));

    if (pollTimer) clearInterval(pollTimer);
    pollTimer = undefined;

    if (pi.getFlag("usage") === true) {
      const provider = state.activeProvider;
      if (provider) {
        await fetchProvider(ctx, provider, sessionController.signal, state.activeCredential);
        const data = state[provider];
        let status = "ok";
        if (data === null) status = "unconfigured";
        else if (data.error) status = "error";
        console.log(JSON.stringify({
          extension: EXTENSION_ID,
          provider,
          status,
          ...(data ?? {}),
        }));
      } else {
        console.log(JSON.stringify({ extension: EXTENSION_ID, status: "unsupported", provider: ctx.model?.provider }));
      }
      ctx.shutdown();
      return;
    }

    if (ctx.mode !== "tui") return;

    updateStatus();
    void poll();
    pollTimer = setInterval(() => void poll(), POLL_INTERVAL_MS);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    providerPollController?.abort();
    providerPollController = undefined;
    sessionController?.abort();
    sessionController = undefined;
    pollQueued = false;
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = undefined;
    if (ctx.mode === "tui") ctx.ui.setStatus(STATUS_KEY, undefined);
    currentContext = undefined;
  });

  pi.on("model_select", (event, ctx) => {
    currentContext = ctx;
    updateProviderFrom(event.model);
    void poll();
  });

  // The router announces the model it is dispatching to, which is earlier than any
  // response: on a 429 failover the bar must not sit on the dead provider while the
  // replacement is still answering.
  pi.events?.on?.("autorouter:model", (data: unknown) => {
    const model = modelFromMessage(data);
    if (!model) return;
    if (updateProviderFrom(model)) void poll();
  });

  // A virtual model keeps the selection still while the router switches the model
  // per request, so `model_select` never fires on a failover. Every response names
  // the model that answered, and `message_end` hands that message to us before it is
  // persisted — one event earlier than `turn_end`, which is what "the bars change when
  // the model changes" needs. `turn_end` stays as the fallback for a response the
  // event did not carry a model on.
  pi.on("message_end", (event, ctx) => {
    currentContext = ctx;
    const message = (event as { message?: { role?: string } })?.message;
    if (message?.role !== "assistant") return;
    const model = modelFromMessage(message);
    if (!model) return;
    if (updateProviderFrom(model)) void poll();
  });

  pi.on("turn_end", (_event, ctx) => {
    currentContext = ctx;
    if (updateProviderFrom(effectiveModel(ctx))) void poll();
  });

  pi.registerCommand("usage", {
    description: "Show quota, balance, and spend for configured providers",
    handler: async (_args, ctx) => {
      currentContext = ctx;
      updateProviderFrom(effectiveModel(ctx));
      if (ctx.mode !== "tui") {
        if (ctx.hasUI) ctx.ui.notify("/usage is available in interactive mode", "warning");
        return;
      }

      await ctx.ui.custom<void>((tui, theme, keybindings, done) =>
        new UsageSelectorComponent(
          tui,
          theme,
          keybindings,
          state.activeProvider,
          (signal) => fetchAllForContext(ctx, signal),
          () => done(),
        ));
      void poll();
    },
  });
}
