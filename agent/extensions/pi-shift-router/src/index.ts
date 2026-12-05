/**
 * pi-shift-router — Pi-agent Extension
 *
 * Routes tasks to the optimal model based on complexity.
 * Two tiers: Fast (execution) ↔ Smart (judgment).
 * Uses sliding window trend detection with LLM Judge.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Tier, ShiftRouterConfig, RouterState, ProviderEndpoint } from "./types.js";
import { SMART_READ_ONLY_TOOLS, SMART_READ_ONLY_INSPECT_TOOLS } from "./types.js";
import { appendRouterLog } from "./log.js";
import { loadConfig, resolveJudgeEndpoints, withPiDefaults } from "./config.js";
import { formatTierDisplay } from "./tier.js";
import { formatStatusBarLabel } from "./status-bar.js";
import { classify, chooseFailoverModel } from "./judge.js";
import {
  createRouterState,
  processRoute,
  planNoJudge,
  applyModelSwitch,
  clearManualOverride,
  setManualOverrideTier,
  syncSessionModel,
} from "./router.js";
import {
  planTurnFailover,
  listFailoverCandidates,
  modelKey,
  markModelFailed,
  clearModelCooldown,
  isModelInCooldown,
  cooldownPredicate,
  remainingCooldownMs,
  formatRemaining,
  tokensPerSecond,
  recordSpeed,
  recordTurnThroughputFallback,
  findTierForModel,
} from "./failover.js";
import { registerCommands } from "./commands.js";

/** Check if both tiers share the same model configuration */
function allTiersIdentical(config: ShiftRouterConfig): boolean {
  const { fast, smart } = config.tiers;
  const modelsJson = (tc: typeof fast) =>
    tc.models.map((m) => `${m.provider}/${m.model}`).sort().join(",");
  return modelsJson(fast) === modelsJson(smart);
}

export default function slimRouterExtension(pi: ExtensionAPI) {

  /**
   * The config as it exists on disk (defaults ← user ← project). This is the
   * ONLY object that may ever be written back.
   */
  let baseConfig: ShiftRouterConfig;
  /**
   * The EFFECTIVE config — what the router actually runs on: the base
   * resolved against pi's `settings.json` for `pi/defaultModel`. Never written
   * to disk: `saveConfig` writes the whole snapshot, so handing it a resolved
   * config would persist the alias as a model id.
   */
  let config: ShiftRouterConfig;
  let state: RouterState;
  let fastEndpoints: ProviderEndpoint[] = [];
  let initialized = false;
  // One-shot diagnostics flag: warn once per process when message_end arrives
  // without message_start wall-clock timing (throughput fallback engaged).
  let throughputTimingWarned = false;
  // Best-effort registry ref for the status-bar "intended model" fallback
  // (a null currentModelId shows `[🦾 model?]` instead of `[🦾 …]`).
  let statusBarRegistry: { find: (provider: string, modelId: string) => unknown } | undefined;

  // Track the ACTUAL session model for display purposes. The router only
  // updates state.current* on its own switches; user-driven changes via
  // pi's native picker (/model, Ctrl+P) or session restore arrive as
  // model_select events. Without this sync the badge shows a model that
  // is no longer running.
  pi.on("model_select", async (event, ctx) => {
    if (!initialized) await init(ctx);
    const e: any = event;
    const provider: string | undefined = e?.model?.provider;
    const modelId: string | undefined = e?.model?.id ?? e?.model?.modelId;
    if (!provider || !modelId) return;
    const tierChanged = syncSessionModel(state, config, provider, modelId);
    if (config.ux.routerLogVerbose) {
      appendRouterLog(
        `[ShiftRouter][diag] model_select (${e?.source}): ${provider}/${modelId}` +
          (tierChanged ? ` (tier -> ${state.currentTier})` : ""),
      );
    }
    if (config.ux.statusBar) updateBar(ctx.ui, config, state);
  });

  // Status-bar loading animation. `setStatus` frames are cheap and the bar
  // repaints every frame — we animate by cycling a suffix (· → ·· → ···) so
  // the user sees progress during the Judge API call
  // instead of a frozen badge (which reads as "hung"). The interval is
  // per-turn; stopped on agent_end / judge-complete.
  let loadingTimer: ReturnType<typeof setInterval> | null = null;
  let loadingPhase = 0;
  /** One user-visible notice per session when no judge endpoint can be resolved. */
  let judgeUnavailableNotified = false;
  const LOADING_DOTS = ["", ".", "..", "..."];


  // Turn-scoped flag: did the PRIMARY throughput path (message_start →
  // message_end wall-clock) record a reading during THIS turn? agent_end's
  // fallback needs exactly this — the old guard sniffed the session-persistent
  // recentSpeeds window and permanently disabled itself after the first
  // successful recording anywhere in the session (Bug A, v1.4.2).
  let primarySpeedRecorded = false;

  /**
   * Turn-scoped read-only Smart tier (fork-local): the tools hidden from this
   * turn's request and blocked at call time, or null when the turn is not
   * read-only. Cleared at agent_end, recomputed on every before_agent_start.
   */
  let smartReadOnlyTools: string[] | null = null;

  /**
   * The session's own tool set, captured before a read-only turn replaced it.
   * Null when no read-only turn has changed anything, which is what makes
   * `restoreSessionTools` a cheap no-op on every ordinary turn.
   */
  let readOnlyToolBaseline: string[] | null = null;

  const getConfig = () => config;
  const getBaseConfig = () => baseConfig;
  const getState = () => state;

  /** Animate the status badge suffix until stopLoading is called. */
  function startLoading(ui: any, base: string) {
    stopLoading();
    if (!config?.ux?.statusBar) return;
    loadingPhase = 0;
    ui.setStatus("shift-router", base + LOADING_DOTS[loadingPhase]);
    loadingTimer = setInterval(() => {
      loadingPhase = (loadingPhase + 1) % LOADING_DOTS.length;
      try { ui.setStatus("shift-router", base + LOADING_DOTS[loadingPhase]); } catch { /* ignore */ }
    }, 250);
  }

  /** Stop the loading animation (idempotent). */
  function stopLoading() {
    if (loadingTimer !== null) {
      clearInterval(loadingTimer);
      loadingTimer = null;
    }
  }

  /** Put the session's own tool set back after a read-only Smart turn. */
  function restoreSessionTools() {
    if (readOnlyToolBaseline === null) return;
    const baseline = readOnlyToolBaseline;
    readOnlyToolBaseline = null;
    const current = pi.getActiveTools?.() ?? [];
    if (current.join(",") !== baseline.join(",")) pi.setActiveTools?.(baseline);
  }

  // ── Init ────────────────────────────────────────────────────

  async function init(ctx: { cwd: string; ui?: any; modelRegistry?: any }) {
    if (initialized) return;
    baseConfig = await loadConfig(ctx.cwd);
    state = createRouterState();
    config = withPiDefaults(baseConfig);
    fastEndpoints = await resolveJudgeEndpoints(config, undefined, undefined, process.env, ctx.modelRegistry as any);
    initialized = true;
  }

  // ── Status bar ──────────────────────────────────────────────

  function updateBar(ui: any, cfg: ShiftRouterConfig, s: RouterState) {
    ui.setStatus("shift-router", formatStatusBarLabel(cfg, s, statusBarRegistry));
  }

  // ── Session start ───────────────────────────────────────────
  //
  // Observe only: read config, init state, update status bar.
  // Do NOT call pi.setModel() — respect the user's default model.
  // The router only changes models during before_agent_start.

  pi.on("session_start", async (_event, ctx) => {
    await init(ctx);
     // Bug B (v1.4.2): sync the ACTUAL session model into display state. The
    // router's state starts as a guess ("fast", null) and pi's session
    // default never emits model_select, so the badge could show a model that
    // was never running. Display-only: no setModel — session_start stays
    // observe-only (SPEC contract).
    const m: any = (ctx as any).model;
    if (m?.provider && (m.id ?? m.modelId)) {
      const modelId = m.id ?? m.modelId;
      syncSessionModel(state, config, m.provider, modelId);
      // The user's own model — the fallback identity for "no judge available".
      // Captured before any switch so restoring it is exact.
      state.sessionModel = { provider: m.provider, modelId };
      judgeUnavailableNotified = false;
    }
    updateBar(ctx.ui, config, state);

    // Hint when tiers are identically configured
    if (config.enabled && allTiersIdentical(config)) {
      console.warn(
        "[ShiftRouter] Both tiers share the same model. " +
        "Run '/router config' to set up tier-specific routing."
      );
    }
  });

  // ── Before each turn ────────────────────────────────────────

  pi.on("before_agent_start", async (event, ctx) => {
    if (!initialized) await init(ctx);
    statusBarRegistry = (ctx as any).modelRegistry as any;


    // New turn → the primary throughput path has recorded nothing yet.
    primarySpeedRecorded = false;
    // Cleared before the enabled/prompt early return: a stale read-only flag
    // must never leak into a turn that never recomputes it.
    smartReadOnlyTools = null;

    if (!config?.enabled || !event.prompt?.trim()) return;

    const tDiag = Date.now();
    const verbose = config.ux.routerLogVerbose;
    const promptPreview = event.prompt.slice(0, 80).replace(/\n/g, " ");
    if (verbose) {
      appendRouterLog(`\n[ShiftRouter] ─── Turn start ───`);
      appendRouterLog(`[ShiftRouter] prompt: "${promptPreview}${event.prompt.length > 80 ? "…" : ""}"`);
      appendRouterLog(`[ShiftRouter] current: ${formatTierDisplay(state.currentTier, state.currentModelId)}`);
      appendRouterLog(`[ShiftRouter][diag] before_agent_start entered @${tDiag}`);
      appendRouterLog(`[ShiftRouter][diag] systemPrompt base: ${(event as any).systemPrompt?.length ?? "?"} chars`);
    }

    // Restore the working indicator flag. pi's `agent_start` only shows the
    // spinner when `workingVisible` is true (interactive-mode.js ~L2501); our
    // defensive clear in `agent_end` sets it false, and without restoring it
    // here every later turn would silently skip the spinner. Clearing then
    // re-setting also sweeps away any spinner frame that survived an aborted
    // `agent_end` delivery.
    try {
      ctx.ui.setWorkingVisible(false);
      ctx.ui.setWorkingVisible(true);
    } catch { /* ignore */ }

    /**
     * Bottom rung of the judge ladder: no verdict can be produced — either no
     * endpoint resolved, or every rung failed at call time. Stop routing rather
     * than guess: no model switch, and the user's own model
     * back if an earlier turn switched it. The turn then runs exactly as it
     * would with the plugin uninstalled, announced once per session.
     */
    const stopRouting = async (reason: string) => {
      if (verbose) appendRouterLog(`[ShiftRouter] judge exhausted (${reason}) — routing disabled for this turn`);
      if (!judgeUnavailableNotified) {
        judgeUnavailableNotified = true;
        ctx.ui.notify(
          "pi-shift-router: ⚠ judge unavailable (" +
            reason +
            ") — routing is off this turn: no model switch. " +
            "Check /router config; meanwhile the router stays out of the way.",
          "warning",
        );
      }
      const plan = planNoJudge(state);
      const own = plan.restoreTo;
      if (own) {
        // Restore via the same registry→pi.setModel path the router uses for
        // switches, so the turn runs exactly on the model the user chose.
        const found =
          (ctx.modelRegistry as any)?.find?.(own.provider, own.modelId) ??
          (ctx.modelRegistry as any)?.getAll?.()?.find?.(
            (m: any) => m.provider === own.provider && (m.id ?? m.modelId) === own.modelId,
          );
        try {
          if (found) await pi.setModel(found as any);
          else await (ctx.modelRegistry as any)?.setModel?.(own.provider, own.modelId);
          syncSessionModel(state, config, own.provider, own.modelId);
        } catch { /* restoring is best-effort; never break the turn */ }
      }
      updateBar(ctx.ui, config, state);
    };

    if (fastEndpoints.length === 0) {
      await stopRouting("no judge endpoint configured");
      return;
    }
    judgeUnavailableNotified = false;

    if (config.ux.statusBar) startLoading(ctx.ui, "🧭 judging");

    let judgeResult;
    try {
      judgeResult = await classify(
        event.prompt,
        fastEndpoints,
        config.routing.judgeTimeout,
        verbose,
        cooldownPredicate(state.modelCooldowns, Date.now()),
        // Judge-side failure → mark the model into the shared cooldown map so
        // (a) the next judge call skips it without re-burning a 429, and
        // (b) the turn-path (`findBestModelForTier`) also avoids it.
        // Mirrors SPEC §8.5: only failover signatures cool down; classify's
        // own policy already excludes network/timeout/unparseable failures.
        (provider, model, code) => markModelFailed(state.modelCooldowns, provider, model, Date.now(), code),
        // Provider attribution for our own outbound calls (issue #48): the same
        // session id pi attaches to its requests for this model.
        ctx.sessionManager.getSessionId(),
        // Native classifier path (issue #54): a judge ref that resolved to a
        // pi classifier model is judged through the host's own transport.
        ctx.modelRegistry as any,
      );
    } finally {
      // Restore the proper status badge immediately, regardless of judge outcome.
      stopLoading();
      updateBar(ctx.ui, config, state);
    }

    // Every rung of the ladder failed at call time (429/5xx/timeout/cooldown on
    // the configured chain AND on the LLM judge) → no verdict exists. Same
    // bottom rung as "nothing configured": stop routing, don't guess.
    if (judgeResult.source === "fallback") {
      await stopRouting("every judge endpoint failed");
      return;
    }

    if (verbose) {
      const ratio = state.window.length === 0
        ? "0/0"
        : `${state.window.filter((e) => e.tier === "fast").length}/${state.window.length}`;
      appendRouterLog(
        `[ShiftRouter] judge: ${judgeResult.tier} (${judgeResult.source})` +
          (judgeResult.confidence !== undefined ? ` conf=${judgeResult.confidence.toFixed(2)}` : "") +
          (judgeResult.reason !== undefined ? ` reason=${judgeResult.reason}` : "") +
          `, window=[${state.window.map((e) => e.tier[0]).join("")}] (${ratio} fast)`,
      );
    }

    // Explicit intent is honored by the Judge itself (prompts/judge.md §1:
    // explicit request → forced tier + confidence ≥ 0.9).

    const result = processRoute(judgeResult, state, config, ctx.modelRegistry as any);
    // /router status "Last:" line — the most recent decision, one place.
    state.lastDecision = {
      verdict: judgeResult.tier,
      confidence: judgeResult.confidence,
      action: result.action,
      reason: judgeResult.reason,
      at: Date.now(),
    };

    if (verbose) {
      appendRouterLog(`[ShiftRouter][diag] before_agent_start classify done in ${Date.now() - tDiag}ms`);
      appendRouterLog(`[ShiftRouter] decision: ${result.action}${result.switchTo ? ` → ${result.switchTo.provider}/${result.switchTo.modelId}` : ""}`);
    }


    // ── Read-only Smart tier (fork-local, opt-in) ────────────────
    // The declarations leave the request (that is the token saving) AND the
    // call is blocked at runtime, so the model cannot route around a schema
    // it no longer sees.
    // Pi applies a tool-set change for the rest of the session, so a read-only
    // turn must be undone explicitly — first thing every turn, and at agent_end.
    restoreSessionTools();

    if (config.routing.smartReadOnly?.enabled && result.decisionTier === "smart") {
      const blocked = new Set(config.routing.smartReadOnly.tools ?? SMART_READ_ONLY_TOOLS);
      if (blocked.size > 0) {
        const baseline = pi.getActiveTools?.() ?? [];
        const known = new Set((pi.getAllTools?.() ?? []).map((t: any) => t.name));
        // Read-only inspectors are lent to the turn, never written to
        // settings.json: they cost nothing on Fast turns because they are gone
        // again when the turn ends.
        const inspect = SMART_READ_ONLY_INSPECT_TOOLS.filter(
          (name) => known.has(name) && !baseline.includes(name),
        );
        const effective = [...baseline, ...inspect].filter((name) => !blocked.has(name));
        smartReadOnlyTools = [...blocked];
        readOnlyToolBaseline = baseline;
        if (effective.join(",") !== baseline.join(",")) pi.setActiveTools?.(effective);
        const options = (event as any).systemPromptOptions;
        if (options) {
          options.promptGuidelines = [
            ...(options.promptGuidelines ?? []),
            `This turn runs on the Smart tier with ${[...blocked].join(", ")} unavailable: do not write, edit, ` +
              "or run commands, and do not retry a blocked call — the block is not a permission prompt. " +
              `You still have: ${effective.join(", ")}. ` +
              "Your job is the plan, the exact changes, or the review; the Fast tier executes them.",
          ];
        }
        if (config.ux.routerLogVerbose) {
          appendRouterLog(
            `[ShiftRouter] 🔒 read-only smart turn — blocked ${[...blocked].join(", ")}` +
              (inspect.length > 0 ? `, lent ${inspect.join(", ")}` : "") +
              ` → tools ${effective.join(", ")}`,
          );
        }
      }
    }

    try {
      if (result.switchTo) {
        const ok = await applyModelSwitch(
          result.switchTo, state,
          ctx.modelRegistry as any,
          (m) => pi.setModel(m as any),
        );
        if (verbose) appendRouterLog(`[ShiftRouter] model switch ${ok ? "ok" : "FAILED"}`);
        if (ok && !config.ux.quietMode && config.ux.inlineToast) {
          ctx.ui.notify(`${formatTierDisplay(state.currentTier, state.currentModelId)}`, "info");
        }
      }
    } catch (err) {
      // Error containment: if the model switch throws (missing model, refused
      // auth, a throwing registry), the turn must still run on the current
      // model; per AGENTS.md errors are logged, never crash the host.
      appendRouterLog(`[ShiftRouter] before_agent_start error — recovering: ${err}`);
    }

    if (config.ux.routerLogVerbose) {
      appendRouterLog(
        `[ShiftRouter][diag] before_agent_start end: systemPrompt=${(event as any).systemPrompt?.length ?? "?"} chars, current=${formatTierDisplay(state.currentTier, state.currentModelId)}`,
      );
    }

    updateBar(ctx.ui, config, state);
    if (state.manualOverride.active) clearManualOverride(state);

  });

  // ── Runtime failover (SPEC §8.5) ──────────────────────────────
  //
  // agent_end: if the turn failed with a failover signature, mark the
  // model into exponential-backoff cooldown and immediately setModel to
  // the next healthy model in the same tier. pi's pending
  // agent.continue() retry then runs with the fallback model.

  pi.on("agent_end", async (event, ctx) => {
    const tEnd0 = Date.now();
    if (config.ux.routerLogVerbose) {
      appendRouterLog(`[ShiftRouter][diag] agent_end handler ENTER @${tEnd0}`);
    }
    // Defensive: explicitly clear the working spinner. If anything in this
    // handler (or pi's own agent_end → UI emit chain) hangs and prevents
    // the UI from clearing it, this guarantees it goes away.
    try { ctx.ui.setWorkingVisible(false); } catch { /* ignore */ }
    if (!initialized) await init(ctx);
    // The read-only Smart window is per turn: it must never leak into the next.
    smartReadOnlyTools = null;
    restoreSessionTools();


    if (!config?.enabled) return;
    if (state.manualOverride.active) return; // user forced a model — don't override

    const t0 = Date.now();
    statusBarRegistry = (ctx as any).modelRegistry as any;
    // Throughput fallback: message_start may never fire with a usable role
    // for some providers, so streamingStartTime stays null and recentSpeeds
    // stays empty (no "• N tok/s" in the bar). agent_end always has the
    // full messages — derive speed from timestamps + usage when needed, and
    // REPAINT the bar: recording alone leaves the stale no-speed label up.
    let throughputRecorded = false;
    try {
      throughputRecorded = recordTurnThroughputFallback((event as any).messages ?? [], state, primarySpeedRecorded);
    } catch (fallbackErr) {
      appendRouterLog(`[ShiftRouter] throughput fallback failed: ${fallbackErr}`);
    }
    const msgCount = (event as any).messages?.length ?? 0;
    const plan = planTurnFailover(
      (event as any).messages ?? [],
      state,
      config,
      (ctx as any).modelRegistry as any,
      t0,
    );

    // ── Judge-picked failover (fork-local, opt-in) ────────────────
    // The failed model's tier usually has several healthy candidates. With
    // `failover.judgePicks` on, the decision judge picks the one that fits
    // THIS task instead of taking the first by priority. Any failure falls
    // back to the priority order — this path never blocks the retry.
    let chosenFallback = plan?.fallback ?? null;
    if (plan && chosenFallback && config.routing.failover?.judgePicks) {
      const registry = (ctx as any).modelRegistry as any;
      const failTier =
        findTierForModel(config, plan.failed.provider, plan.failed.model) ?? state.currentTier;
      const candidates = listFailoverCandidates(
        failTier,
        config,
        registry,
        state.modelCooldowns,
        t0,
        modelKey(plan.failed.provider, plan.failed.model),
      );
      if (candidates.length > 1) {
        const priced = candidates.map((c) => {
          const model = (() => {
            try {
              return registry?.find?.(c.provider, c.modelId);
            } catch {
              return undefined;
            }
          })() as { cost?: { input?: number }; contextWindow?: number } | undefined;
          return {
            ...c,
            ...(typeof model?.cost?.input === "number" ? { cost: model.cost.input } : {}),
            ...(typeof model?.contextWindow === "number" ? { contextWindow: model.contextWindow } : {}),
          };
        });
        const picked = await chooseFailoverModel(
          lastUserPrompt((event as any).messages ?? []),
          fastEndpoints,
          plan.failed,
          priced,
          config.routing.judgeTimeout ?? 10_000,
          config.ux.routerLogVerbose,
          registry,
        );
        if (picked) {
          chosenFallback = { provider: picked.provider, modelId: picked.modelId, tier: failTier };
        }
      }
    }

    if (config.ux.routerLogVerbose) {
      appendRouterLog(`[ShiftRouter][diag] agent_end entered: messages=${msgCount} plan=${plan ? "failover" : "none"} elapsed=${Date.now() - t0}ms`);
      // Dump a compact shape of every message so the next-turn API 400
      // ("role 'tool' without preceding tool_calls") can be traced to a
      // specific message in agent.state.messages. Each message is wrapped in
      // try/catch so a single malformed entry cannot hide the rest.
      // Format: idx | role | stopReason? | toolCallId? | toolUseIds? |
      //         contentKind | contentPreview (truncated).
      // Only dump when a failover actually happened — no need to spam per-turn logs.
      if (plan) {
      const msgs = (event as any).messages ?? [];
      for (let i = 0; i < msgs.length; i++) {
        const m: any = msgs[i];
        try {
          const role = m.role ?? "(no role)";
          const stop = m.stopReason ? ` stop=${m.stopReason}` : "";
          const tcid = m.toolCallId ? ` tcid=${m.toolCallId}` : "";
          let kind = "";
          let preview = "";
          if (Array.isArray(m.content)) {
            const types = m.content
              .map((b: any) => b?.type ?? "?")
              .filter((x: string, idx: number, arr: string[]) => arr.indexOf(x) === idx);
            kind = ` kinds=[${types.join(",")}]`;
            // First 60 chars of first text block as a preview.
            const firstText = m.content.find((b: any) => b?.type === "text");
            if (firstText?.text) {
              preview = ` text="${String(firstText.text).slice(0, 60).replace(/\n/g, " ")}${firstText.text.length > 60 ? "…" : ""}"`;
            }
          } else if (typeof m.content === "string") {
            kind = ` str.len=${m.content.length}`;
            preview = ` text="${m.content.slice(0, 60).replace(/\n/g, " ")}${m.content.length > 60 ? "…" : ""}"`;
          } else if (m.content === undefined || m.content === null) {
            kind = ` content=(${m.content === null ? "null" : "undefined"})`;
          } else {
            kind = ` content.type=${typeof m.content}`;
          }
          let toolUseIds = "";
          if (role === "assistant" && Array.isArray(m.content)) {
            const ids = m.content
              .filter((b: any) => b?.type === "toolCall")
              .map((b: any) => b.id)
              .filter(Boolean);
            if (ids.length > 0) toolUseIds = ` toolUse=[${ids.join(",")}]`;
          }
          // Provider/model info (helps confirm api=openai-completions vs
          // anthropic-messages for the failure case).
          const provider = m.provider ? ` provider=${m.provider}` : "";
          const api = m.api ? ` api=${m.api}` : "";
          appendRouterLog(
            `[ShiftRouter][diag]   msg[${i}] role=${role}${stop}${tcid}${provider}${api}${kind}${toolUseIds}${preview}`,
          );
        } catch (dumpErr) {
          appendRouterLog(
            `[ShiftRouter][diag]   msg[${i}] <dump failed: ${dumpErr instanceof Error ? dumpErr.message : String(dumpErr)}> keys=${m && typeof m === "object" ? Object.keys(m).join(",") : "?"}`,
          );
        }
      }


      }
    }


    if (!plan) {
      // Healthy turn (or non-failover error). Repaint so a speed recorded by
      // the agent_end fallback actually reaches the bar — message_end may
      // have painted without one (empty recentSpeeds / no wall-clock timing).
      if (throughputRecorded && config.ux.statusBar) updateBar(ctx.ui, config, state);
      if (config.ux.routerLogVerbose) {
        appendRouterLog(`[ShiftRouter][diag] agent_end exiting (no failover) @${Date.now()} total=${Date.now() - tEnd0}ms`);
      }
      return; // healthy turn or non-failover error
    }

    if (config.ux.routerLogVerbose) {
      appendRouterLog(
        `[ShiftRouter] ⚠ ${plan.failed.provider}/${plan.failed.model} failed (${plan.failed.code}) → cooldown ${formatRemaining(remainingFor(state, plan.failed.provider, plan.failed.model))}`,
      );
    }
    // Diagnosability: a failed failover is otherwise easy to miss when
    // pi's own same-model retries keep producing identical errors. Warn
    // unconditionally (console.warn is not gated by inlineToast).
    if (!plan.switched || !chosenFallback) {
      const failTier = findTierForModel(config, plan.failed.provider, plan.failed.model) ?? state.currentTier;
      console.warn(
        `[ShiftRouter] ⚠ failover unavailable: ${plan.failed.provider}/${plan.failed.model} failed (${plan.failed.code}); no healthy ${failTier}-tier candidate (cooldown/exhausted). Keeping current model. Cross-tier switching is disabled by principle.`,
      );
    }

    if (plan.switched && chosenFallback) {
      const ok = await applyModelSwitch(
        chosenFallback, state,
        (ctx as any).modelRegistry as any,
        (m) => pi.setModel(m as any),
      );
      if (ok && !config.ux.quietMode && config.ux.inlineToast) {
        const retry = formatRemaining(remainingFor(state, plan.failed.provider, plan.failed.model));
        ctx.ui.notify(
          `⚠️ ${shortModel(plan.failed.provider, plan.failed.model)} unavailable (${plan.failed.code}), ` +
          `switching to ${shortModel(chosenFallback.provider, chosenFallback.modelId)} — retry in ${retry}`,
          "warning",
        );
      }
    } else if (!config.ux.quietMode && config.ux.inlineToast) {
      ctx.ui.notify(
        `⚠️ ${shortModel(plan.failed.provider, plan.failed.model)} unavailable (${plan.failed.code}) — ` +
        `all ${plan.failed.provider} models in cooldown, keeping current`,
        "warning",
      );
    }
  });
  // clear its cooldown immediately (SPEC §8.5.2(4) recovery).

  pi.on("agent_settled", async () => {
    if (config.ux.routerLogVerbose) {
      appendRouterLog(`[ShiftRouter][diag] agent_settled handler @${Date.now()}`);
    }
  });

   // ── Read-only Smart tier: drop the declarations per request ────
  // Pi rebuilds `systemPromptOptions.hiddenTools` from its own loadout, so
  // mutating it in before_agent_start has no effect. The payload is the only
  // place a declaration can actually leave the request: dropping it there
  // saves those tokens on every request of the turn and leaves the model no
  // schema to call. The runtime block below is the second half of the gate.
  pi.on("before_provider_request", (event: any) => {
    if (!smartReadOnlyTools?.length) return;
    const payload = event?.payload;
    if (!Array.isArray(payload?.tools)) return;
    const hidden = new Set(smartReadOnlyTools);
    const kept = payload.tools.filter((tool: any) => !hidden.has(tool?.function?.name ?? tool?.name));
    if (kept.length === payload.tools.length) return;
    if (config?.ux?.routerLogVerbose) {
      appendRouterLog(`[ShiftRouter] 🔒 dropped ${payload.tools.length - kept.length} tool declaration(s) from the request`);
    }
    return { ...payload, tools: kept };
  });

  pi.on("tool_call", async (event, ctx) => {
    if (!initialized) await init(ctx);
    if (!config?.enabled) return;
    const e: any = event;
    // Read-only Smart tier (fork-local): refuse the hidden tools at runtime.
    if (smartReadOnlyTools?.includes(e?.toolName)) {
      appendRouterLog(`[ShiftRouter] 🔒 blocked ${e.toolName} on the read-only Smart tier`);
      return {
        block: true,
        reason:
          `The Smart tier is read-only in this session (pi-shift-router): ${e.toolName} is disabled. ` +
          "Produce the plan or the exact changes instead; the Fast tier implements them.",
      };
    }
  });

  pi.on("turn_end", async (event) => {
    if (config.ux.routerLogVerbose) {
      const msg: any = (event as any).message;
      appendRouterLog(`[ShiftRouter][diag] turn_end handler @${Date.now()} role=${msg?.role} stop=${msg?.stopReason ?? ""} err=${msg?.errorMessage ?? ""}`);
    }
  });

  pi.on("after_provider_response", async (event, ctx) => {
    if (!initialized) await init(ctx);
    if (!config?.enabled) return;
    if (event.status >= 200 && event.status < 300 && state.currentProvider && state.currentModelId) {
      if (isModelInCooldown(state.modelCooldowns, state.currentProvider, state.currentModelId, Date.now())) {
        clearModelCooldown(state.modelCooldowns, state.currentProvider, state.currentModelId);
        if (config.ux.routerLogVerbose) {
          appendRouterLog(
            `[ShiftRouter] ✓ ${state.currentProvider}/${state.currentModelId} recovered (HTTP ${event.status}) — cooldown cleared`,
          );
        }
      }
    }
  });

  // Track token throughput. message_start records when streaming began;
  // message_end computes tokens/sec from elapsed time and usage.output.

  pi.on("message_start", async (_event, ctx) => {
    if (!initialized) await init(ctx);
    const msg: any = (_event as any).message;
    // Use Date.now() rather than msg.timestamp because at stream-start the
    // timestamp field may not yet be populated on the partial message.
    if (msg?.role === "assistant") {
      state.streamingStartTime = Date.now();
    }
  });

  pi.on("message_end", async (event, ctx) => {
    if (!initialized) await init(ctx);
    const msg: any = (event as any).message;
    if (!msg || msg.role !== "assistant") return;

    // Display-only model sync (Bug B, v1.4.2): keep the badge on the ACTUAL
    // running model even when the divergence source is not a model_select
    // event (session default, provider-level switch). Idempotent — the
    // router's own applyModelSwitch already set these same values before the
    // message streamed; routing decisions are untouched.
    const msgModel: string | undefined = msg.model ?? msg.modelId;
    if (msg.provider && msgModel &&
        (msg.provider !== state.currentProvider || msgModel !== state.currentModelId)) {
      syncSessionModel(state, config, msg.provider, msgModel);
      if (config.ux.statusBar) updateBar(ctx.ui, config, state);
    }

    const usage = msg.usage;
    const outputTokens: number = usage?.output ?? 0;
    state.totalOutputTokens += outputTokens;
    // Cache-aware routing (SPEC §9.2): record the last activity so the
    // session-boundary gate knows whether the prompt cache is still warm.
    state.lastActivityAt = Date.now();

    // ── Throughput FIRST ──────────────────────────────────────────
    // The status bar's "• N tok/s" must never be starved by a fault in the
    // cost-telemetry block below (a throw there previously skipped the speed
    // record entirely — leaving fast turns without an indicator while smart
    // turns kept theirs, depending on which message shape tripped it).
    const startTime = state.streamingStartTime;
    if (startTime !== null && outputTokens > 0) {
      const elapsed = Date.now() - startTime;
      const tps = tokensPerSecond(outputTokens, elapsed);
      if (tps > 0) {
        recordSpeed(state.recentSpeeds, tps);
        primarySpeedRecorded = true; // turn-scoped: gates the agent_end fallback
        if (config.ux.routerLogVerbose) {
          appendRouterLog(
            `[ShiftRouter] ${outputTokens} tokens in ${elapsed}ms = ${tps} tok/s (total ${state.totalOutputTokens.toLocaleString()})`,
          );
        }
      } else if (config.ux.routerLogVerbose) {
        appendRouterLog(
          `[ShiftRouter] message_end: tokens=${outputTokens} elapsed=${elapsed}ms startTime=${startTime} msgTs=${msg.timestamp}`,
        );
      }
    } else if (outputTokens > 0 && startTime === null && !throughputTimingWarned) {
      // Primary wall-clock path unavailable (message_start never delivered a
      // usable assistant timing). One warn per process; the agent_end
      // timestamp fallback covers the indicator.
      throughputTimingWarned = true;
      console.warn(
        `[ShiftRouter] throughput: message_end without message_start timing (output=${outputTokens}) — status bar relies on the agent_end timestamp fallback`,
      );
    } else if (config.ux.routerLogVerbose) {
      appendRouterLog(
        `[ShiftRouter] message_end: tokens=${outputTokens} startTime=${startTime} usage=${usage ? JSON.stringify(usage) : "undefined"}`,
      );
    }

    // ── Cost telemetry (SPEC §9 "Cost telemetry — deep view") ────────
    // Attribute this message's tokens + cost to whichever tier was active
    // when it ran (`state.currentTier` reflects the model picked during
    // `before_agent_start`).
    const tokens = {
      input: usage?.input ?? 0,
      output: outputTokens,
      cacheRead: usage?.cacheRead ?? 0,
      cacheWrite: usage?.cacheWrite ?? 0,
    };
    const messageCost = usage?.cost?.total ?? 0;
    const tierUsage = state.tierUsage[state.currentTier];
    tierUsage.calls += 1;
    tierUsage.tokens.input += tokens.input;
    tierUsage.tokens.output += tokens.output;
    tierUsage.tokens.cacheRead += tokens.cacheRead;
    tierUsage.tokens.cacheWrite += tokens.cacheWrite;
    tierUsage.cost += messageCost;
    state.callLog.push({
      tier: state.currentTier,
      provider: state.currentProvider ?? "?",
      modelId: state.currentModelId ?? "?",
      tokens,
      cost: messageCost,
    });

    // Always reset start time and refresh status bar — guarantees the bar
    // updates even when output_tokens=0 (reasoning-only models, free providers,
    // etc.).
    state.streamingStartTime = null;
    updateBar(ctx.ui, config, state);
    if (config.ux.routerLogVerbose) {
      appendRouterLog(`[ShiftRouter][diag] message_end handler done (role=assistant)`);
    }
  });

  // ── Commands ────────────────────────────────────────────────

  registerCommands(
    pi,
    getConfig,
    getBaseConfig,
    getState,
    async () => {
      const { loadConfig: reloadConfig, invalidateConfigCache: clearCache } =
        await import("./config.js");
      clearCache();
      try {
        baseConfig = await reloadConfig(process.cwd());
        config = withPiDefaults(baseConfig);
      } catch {
        /* keep old config on reload failure */
      }
      // No ctx in this command-reload callback — reuse the registry captured at
      // session_start (statusBarRegistry), falling back to the store path.
      fastEndpoints = await resolveJudgeEndpoints(config, undefined, undefined, process.env, statusBarRegistry as any);
      state.window = [];
      state.modelCooldowns.clear();
      state.tierUsage.fast = { calls: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0 };
      state.tierUsage.smart = { calls: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0 };
      state.callLog = [];
      clearManualOverride(state);
    },
    (tier: Tier) => setManualOverrideTier(state, tier),
    (ui: any) => updateBar(ui, config, state),
  );
}

// ── Display helpers ────────────────────────────────────────────────

/** Last user text in a transcript — the prompt the failover judge reasons about. */
function lastUserPrompt(messages: readonly unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: string; content?: unknown } | undefined;
    if (m?.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      return m.content
        .map((b) => (typeof (b as { text?: unknown })?.text === "string" ? (b as { text: string }).text : ""))
        .join("\n");
    }
    return "";
  }
  return "";
}

/** Short model name: "minimax/MiniMax-M3" → "MiniMax-M3". */
function shortModel(_provider: string, model: string): string {
  return model.split("/").pop() ?? model;
}

/** Remaining cooldown for a model from the state map. */
function remainingFor(
  state: RouterState,
  provider: string,
  model: string,
): number {
  return remainingCooldownMs(state.modelCooldowns, provider, model, Date.now());
}
