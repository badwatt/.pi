/**
 * autorouter — one session, two roles.
 *
 * The classifier picks who starts: `direct` sends the turn straight to the
 * worker; `plan` runs the read-only boss first, and the boss hands the task
 * over through the `delegate_to_worker` tool. Handoffs are real model switches
 * inside the same run (verified against pi 1.8): the next request goes to the
 * new model with the new tool set and the new phase instruction.
 *
 * On failure the worker hands back to the boss for one review, and a clean run's
 * changes can be reviewed too; the worker can also ask the boss itself through
 * `ask_boss`. When the task ends, the user's own model and tool set are restored.
 *
 * This file is wiring only: the tools live in `tools.ts`, the command and menu
 * in `commands.ts`, the working-tree probing in `git.ts`.
 */

import { convertToLlm, serializeConversation, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  capOutputTokens,
  clearFailure,
  detectFailoverError,
  explainDeadEnd,
  type DeadEnd,
  firstInChain,
  isContextOverflow,
  markFailed,
  modelKey,
  nextInChain,
  nextToRecover,
  OUTPUT_FLOOR_TOKENS,
  retryFailoverCode,
  type Cooldowns,
} from "./chains.js";
import { emptyActivity, hasActivity, noteActivity, type WorkerActivity } from "./changes.js";
import { collectChanges, snapshotTree, type TreeSnapshot } from "./git.js";
import { registerTools } from "./tools.js";
import { baselineToolSet } from "./toolset.js";
import { registerCommand } from "./commands.js";
import { buildReviewContext, mapReview, reviewPolicy, stepOverride, type ReviewStep } from "./review.js";
import { pickReviewer } from "./reviewer.js";
import { emptyAccuracy, formatAccuracy, accuracyHint, noteEffort, noteOutcome, type Accuracy } from "./accuracy.js";
import { buildEffortContext, effortWhenUnavailable, mapEffort, resolveClassifiers } from "./classifier.js";
import { buildConversation, dropCurrentPrompt, type Turn } from "./conversation.js";
import { clip } from "./truncate.js";
import { askDecision, decisionAvailable, type DecisionCooldowns } from "./decision.js";
import { loadConfig, readPiDefaults, saveUserModel, takeUserModel, clearUserModel, type LoadedConfig } from "./config.js";
import {
  awaitUser,
  createState,
  finish,
  handoffToWork,
  needsReview,
  phaseForEffort,
  recordTask,
  recordDoneSteps,
  recordToolResult,
  startChangeReview,
  startPartialReview,
  startAnswer,
  startPlan,
  startReview,
  startWork,
  stepsProgress,
  type AutoState,
  correctionIsUnresolved,
} from "./phases.js";
import { ANSWER_TOOL, ASK_BOSS_TOOL, ASK_QUESTION_TOOL, ASK_TOOL, HANDOFF_TOOL, REPORT_PARTIAL_TOOL, isReadOnlyPhase, phaseInstruction } from "./prompts.js";
import { withSystemInstruction } from "./system-prompt.js";
import { buildUserContext, mapUserNeed, resumeTask } from "./user-input.js";
import { lastAssistantAborted, lastAssistantError, lastAssistantText } from "./transcript.js";
import { statusLabel } from "./status.js";
import { emptyLedger, formatLedger, noteDecision, noteSwitch, recordUsage, type Ledger, type LedgerRole } from "./ledger.js";
import { rehydrate, roleForPhase, sameRouteState, toRouteState } from "./router.js";
import { expandPiDefault, isPiDefault, type PiDefaults } from "./pi-default.js";
import { effectiveThinkingLevel } from "./effort.js";
import { createSessionBeforeCompactHandler } from "./compaction.js";
import { piThinkingLevels } from "./effort-pi.js";
import type { AutoConfig, ClassifierModel, ModelRegistryLike, Pricing, RoleModel } from "./types.js";

/** Tools a boss phase must never have: the worker's write path. */
const BOSS_BLOCKED = new Set(["edit", "write", "bash"]);

/** Inspector tools the boss is allowed, when the session knows them. */
const BOSS_INSPECT = ["read", "grep", "find", "ls"];

interface Runtime {
  config: AutoConfig;
  configPath: string;
  state: AutoState;
  cooldowns: Cooldowns;
  /**
   * Models dropped for the rest of the session after failing a failover.
   *
   * A cooldown expires, so the router went back to the model that failed as soon
   * as the backoff ran out. This keeps it on the model that works until `/reload`
   * (or `/autorouter reset`), which is what the user asked for.
   */
  discarded: Set<string>;
  /** Classifiers benched after a failed decision call, so a dead one is not re-asked. */
  decisionCooldowns: DecisionCooldowns;
  /** The session's own tools, restored when autorouter is not driving. */
  baselineTools: string[];
  /** One failover continuation per run: a retry loop must not be unbounded. */
  retryQueued: boolean;
  /** One automatic handoff per task: the boss cannot strand a plan twice. */
  autoHandoffDone: boolean;
  statusBar: boolean;
  log: boolean;
  /** pi's configured default model, for the `pi/defaultModel` chain alias. */
  piDefaults: PiDefaults | null;
  /**
   * True while the router itself is switching the model. `/model`, model cycling
   * and `pi.setModel()` all fire `model_select`, so without this the router's own
   * switches would be recorded as the user's choice.
   */
  ownModelChange: boolean;
  /** The alias-dropped warning is worth saying once, not on every request. */
  aliasMissing: boolean;
  /** What the worker did this task, for the review decision. */
  activity: WorkerActivity;
  /**
   * Fingerprint of the tree before this task's first request, started (not
   * awaited) so it captures the pre-work state without adding latency.
   */
  treeBaseline: Promise<TreeSnapshot> | null;
  /** Fingerprint of the tree state already reviewed, so a diff is never
   * reviewed twice. */
  reviewedTree: string | null;
  /** What each role cost this task, and how many model switches it took. */
  ledger: Ledger;
  /** Whether the effort verdicts held up, per session. */
  accuracy: Accuracy;
  /**
   * The physical model route() last chose for this task, with its context
   * window when the catalog declares one. Null until the task's first request.
   */
  routed: { provider: string; id: string; contextWindow?: number } | null;
  /** A change review is running with the decision model unavailable. */
  reviewDegraded: boolean;
  /** The one notice per session that a configured classifier never answered. */
  classifierUnavailable: boolean;
  /**
   * The current review turn runs on the `reviewer` chain, not the boss. Only the
   * accounting reads it: a cheap reviewer attributed to the boss would inflate
   * the boss's spend and distort the savings baseline.
   */
  reviewerActive: boolean;
  /**
   * The last run ended on a context overflow. Pi may still recover by itself;
   * the notice waits for `agent_settled`, which only fires once it has not.
   */
  overflowPending: boolean;
  /**
   * The last failure left this role with nowhere to fail over to. Shown once, at
   * `agent_settled`, for the same reason as the overflow notice: the attempts
   * before that would each repeat it.
   */
  deadEnd: DeadEnd | null;
  /**
   * The message to deliver when the task must continue on the model a failover
   * just switched to, and the run has not continued by itself.
   *
   * Queuing it from `agent_end` guaranteed the continuation but paid a turn for
   * it: pi retries the failed request on its own, so the follow-up was delivered
   * into that retry and the new model answered the same turn twice. Waiting for
   * `agent_before_settle` instead is the same guarantee without the duplicate —
   * pi makes the request only when nothing else already did.
   */
  failoverContinue: string | null;
  /**
   * A non-interactive run (`pi -p`, JSON mode).
   *
   * One-shot calls are scripts, not conversations: they must use the model pi was
   * asked for — the configured default, or the one on the command line — and never
   * be classified, routed, reviewed or moved onto a chain. `hasUI` is false exactly
   * in those modes, and it is the only signal available at `session_start`.
   */
  passive: boolean;
}

export default function autorouter(pi: ExtensionAPI): void {
  const rt: Runtime = {
    config: {} as AutoConfig,
    configPath: "",
    state: createState(2),
    cooldowns: new Map(),
    discarded: new Set(),
    decisionCooldowns: new Map(),
    baselineTools: [],
    retryQueued: false,
    autoHandoffDone: false,
    statusBar: true,
    log: false,
    piDefaults: null,
    ownModelChange: false,
    aliasMissing: false,
    activity: emptyActivity(),
    treeBaseline: null,
    reviewedTree: null,
    ledger: emptyLedger(),
    accuracy: emptyAccuracy(),
    routed: null,
    reviewDegraded: false,
    classifierUnavailable: false,
    reviewerActive: false,
    overflowPending: false,
    deadEnd: null,
    failoverContinue: null,
    passive: false,
  };

  const log = (message: string): void => {
    if (rt.log) console.warn(`[autorouter] ${message}`);
  };

  /**
   * Run a hook body; a throw must never become an uncaughtException in pi.
   *
   * These handlers run inside pi's own loops: an exception there ends the
   * process, not the turn. A router bug must degrade to "did nothing this
   * time", which is recoverable, not to a dead session.
   */
  const guarded = (name: string, fn: (...args: any[]) => unknown) =>
    async (...args: any[]): Promise<unknown> => {
      try {
        return await fn(...args);
      } catch (err) {
        console.warn(
          `[autorouter] ${name} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        return undefined;
      }
    };

  const registry = (ctx: any): ModelRegistryLike | undefined => ctx?.modelRegistry;
  const now = (): number => Date.now();

  // ── Model and tool plumbing ───────────────────────────────────

  function availableTools(all: { name?: string }[] | undefined): Set<string> {
    return new Set((all ?? []).map((t) => t?.name ?? "").filter(Boolean));
  }

  /** Boss tools: read-only inspectors the session knows, plus the two exits. */
  /**
   * The tool the boss asks the user with.
   *
   * `ask_user` is this extension's own: one free-text question. The `ask_user_question`
   * extension renders options and returns the choice inside the same turn, which is what a
   * boss asking "which of these two?" wants. When the session has it, it replaces the plain
   * one: offering both would leave the model picking the weaker tool by accident, and a
   * prompt that explains the difference costs bytes on every request.
   */
  function askTool(): string {
    const known = availableTools(typeof pi.getAllTools === "function" ? (pi.getAllTools() as any) : []);
    return known.has(ASK_QUESTION_TOOL) ? ASK_QUESTION_TOOL : ASK_TOOL;
  }

  function bossToolSet(): string[] {
    const known = availableTools(typeof pi.getAllTools === "function" ? (pi.getAllTools() as any) : []);
    return [...BOSS_INSPECT.filter((name) => known.has(name)), HANDOFF_TOOL, ANSWER_TOOL, askTool()];
  }

  const workerToolSet = (): string[] =>
    rt.state.maxAskBoss > 0
      ? [...rt.baselineTools, ASK_BOSS_TOOL, REPORT_PARTIAL_TOOL]
      : [...rt.baselineTools, REPORT_PARTIAL_TOOL];

  /**
   * The session's own tools, recaptured at each new task.
   *
   * A boss phase leaves the read-only set active, so learning the baseline from there
   * learned `edit`/`write`/`bash` as absent — and turning the router off then handed
   * the user a session that could not write. The catalog is consulted instead: when it
   * knows write tools that are not active, the active set is narrowed, not the truth.
   */
  function captureBaselineTools(): void {
    rt.baselineTools = baselineToolSet({
      active: pi.getActiveTools?.() ?? [],
      known: (pi.getAllTools?.() ?? []).map((tool: any) => tool?.name).filter(Boolean),
      previous: rt.baselineTools,
    });
  }

  function applyTools(names: string[]): void {
    const current = pi.getActiveTools?.() ?? [];
    if (current.join(",") === names.join(",")) return;
    pi.setActiveTools?.(names);
  }

  async function switchRole(role: RoleModel | null, ctx: any, tools: string[]): Promise<boolean> {
    if (role) {
      const model = registry(ctx)?.find?.(role.provider, role.modelId);
      if (!model) {
        log(`model not found: ${role.provider}/${role.modelId}`);
        return false;
      }
      const before = ctx?.model
        ? modelKey(ctx.model.provider, ctx.model.id ?? ctx.model.modelId)
        : null;
      const ok = await pi.setModel(model as never);
      if (!ok) {
        log(`setModel refused (auth?): ${role.provider}/${role.modelId}`);
        return false;
      }
      // Re-selecting the same model (every follow-up turn) costs no cache, so
      // only a REAL change is counted.
      if (before !== modelKey(role.provider, role.modelId)) noteSwitch(rt.ledger);
    }
    applyTools(tools);
    return true;
  }

  /**
   * The status key that says the router is ON, not what it is doing.
   *
   * The label key above only exists while a phase runs, so anything watching for "autorouter
   * is in play" saw it flicker with every task. This one is set once while `enabled` is true
   * and cleared when it is off — which is what a footer icon should follow.
   */
  const ENABLED_STATUS_KEY = "autorouter-enabled";
  /** Last value announced, so the event fires on a change rather than on every status call. */
  let announcedEnabled: boolean | null = null;

  function updateStatus(ctx: any): void {
    // Published even with the status bar off: the router's own label is a preference, whether
    // it is running is a fact another extension may want.
    ctx?.ui?.setStatus?.(ENABLED_STATUS_KEY, rt.config.enabled ? "on" : undefined);
    // A status value changes without pi repainting anyone else's bar, so a mark that follows
    // it would linger until the next tick — the footer's own timer, up to 30 seconds. The
    // event is the only way to say "this just changed, redraw".
    if (announcedEnabled !== rt.config.enabled) {
      announcedEnabled = rt.config.enabled;
      pi.events?.emit?.("autorouter:enabled", { enabled: rt.config.enabled });
    }
    if (!rt.statusBar) {
      ctx?.ui?.setStatus?.("autorouter", undefined);
      return;
    }
    ctx?.ui?.setStatus?.("autorouter", statusLabel(rt.state, rt.config.enabled));
  }

  /** The user's own model back, whenever autorouter stops driving. */
  async function restoreUserModel(ctx: any): Promise<void> {
    const own = rt.state.userModel;
    if (!own) return;
    const model = registry(ctx)?.find?.(own.provider, own.modelId);
    if (!model) return;
    rt.ownModelChange = true;
    try {
      await pi.setModel(model as never);
    } finally {
      rt.ownModelChange = false;
    }
  }

  /**
   * The boss chain head — the model this task would otherwise have run on.
   *
   * Read from the config, not from the live state, so a task that never
   * reached the boss still has a baseline to compare its spend against. The
   * `pi/defaultModel` alias is expanded first, and cooldowns are ignored on
   * purpose: the baseline describes the user's choice, not today's outages.
   */
  function baselinePricing(ctx: any): Pricing | null {
    const head = [...expandPiDefault(rt.config.boss.models, rt.piDefaults)].sort(
      (a, b) => a.priority - b.priority,
    )[0];
    if (!head) return null;
    try {
      const model = registry(ctx)?.find?.(head.provider, head.model) as { cost?: Pricing } | undefined;
      return model?.cost && typeof model.cost === "object" ? model.cost : null;
    } catch {
      return null;
    }
  }

  /** End of task: the user gets their model and their tools back. */
  async function finishTask(ctx: any): Promise<void> {
    // A task that started `direct` and ended up needing the boss was misrouted.
    // A worker that asked for a decision is a routing miss; a review is the
    // verification policy working, so the two are counted apart.
    const started = rt.state.startedEffort;
    if (started === "direct") {
      if (rt.state.askedBoss > 0) noteOutcome(rt.accuracy, "direct", "asked");
      else if (rt.state.rounds > 0) noteOutcome(rt.accuracy, "direct", "reviewed");
    }
    log(formatLedger(rt.ledger, baselinePricing(ctx)));
    const ratio = formatAccuracy(rt.accuracy);
    if (ratio) log(ratio);
    const advice = accuracyHint(rt.accuracy);
    if (advice) log(`hint: ${advice}`);
    finish(rt.state);
    rt.retryQueued = false;
    rt.autoHandoffDone = false;
    rt.reviewerActive = false;
    rt.activity = emptyActivity();
    applyTools(rt.baselineTools);
    // The parked model exists to survive an interruption; a clean end has
    // nothing to recover, so the file goes away.
    await clearUserModel();
    await restoreUserModel(ctx);
    updateStatus(ctx);
  }

  /**
   * Park the run on the user without ending it.
   *
   * The boss ended its turn waiting for an answer. Closing the task here
   * (finishTask) threw its plan away and made the next message start a fresh
   * task that looped the same way. Keep it open: `pendingTask` lets the next
   * reply resume it. The user's model and tools come back so they read and
   * answer with what they chose.
   */
  async function parkForUser(ctx: any, task: string): Promise<void> {
    awaitUser(rt.state, task);
    applyTools(rt.baselineTools);
    await restoreUserModel(ctx);
    updateStatus(ctx);
  }

  /** Stop a correction that made no verifiable progress instead of accepting it. */
  async function stopUnresolvedCorrection(ctx: any): Promise<boolean> {
    if (rt.state.phase !== "work" || !rt.state.correctionPending) return false;
    const cwd = typeof ctx?.cwd === "string" ? ctx.cwd : process.cwd();
    const baseline = await rt.treeBaseline;
    const current = await snapshotTree(cwd, baseline?.dirtyPaths ?? []);
    if (!correctionIsUnresolved(rt.state, current.fingerprint, rt.reviewedTree)) {
      rt.state.correctionPending = false;
      return false;
    }

    const message = "autorouter: correction made no verifiable progress; task remains unresolved and was not accepted";
    log(message);
    await finishTask(ctx);
    ctx?.ui?.notify?.(message, "warning");
    return true;
  }

  /** Resolve a role against its chain, honouring cooldowns. */
  function resolveRole(role: "boss" | "worker" | "reviewer", ctx: any, skip?: string): RoleModel | null {
    const reg = registry(ctx);
    // The `pi/defaultModel` alias is expanded HERE, not at save time: the chain
    // then follows pi's current default without a router edit.
    const models = rt.config[role]?.models;
    if (!models?.length) return null;
    // An unresolvable alias is dropped so the chain continues with its other
    // entries — but dropping the only entry leaves the role with no model at all,
    // and that used to happen without a word.
    if (!rt.piDefaults && !rt.aliasMissing && models.some(isPiDefault)) {
      rt.aliasMissing = true;
      const note = "autorouter: pi/defaultModel cannot be resolved — settings.json has no defaultProvider/defaultModel, so the alias is dropped from the chain";
      log(note);
      ctx?.ui?.notify?.(note, "warning");
    }
    const chain = expandPiDefault(models, rt.piDefaults);
    const deps = {
      find: (provider: string, modelId: string) => reg?.find?.(provider, modelId),
      cooldowns: rt.cooldowns,
      discarded: rt.discarded,
      now: now(),
      skip,
    };
    const usable = firstInChain(chain, deps);
    if (usable) return usable;
    // Every entry is benched. One probe beats refusing to work: a cooldown is a
    // prediction, and a 2xx clears it through after_provider_response. An empty
    // account (402) is never probed, since it does not refill by asking.
    const probe = nextToRecover(chain, deps);
    if (probe) {
      log(`${role}: every model is benched — probing ${probe.provider}/${probe.modelId} early`);
    }
    return probe;
  }

  /**
   * The model for a review turn: the `reviewer` chain when configured, the boss
   * otherwise. `model: null` with `configured: true` means a reviewer was asked
   * for and nothing in it can answer — the caller must skip the review rather
   * than review on the boss or invent a verdict.
   */
  function resolveReviewer(ctx: any, skip?: string) {
    const choice = pickReviewer(rt.config, (role, roleSkip) => resolveRole(role, ctx, roleSkip), skip);
    // Accounting follows the chain that actually spent the tokens.
    rt.reviewerActive = choice.configured;
    if (choice.configured && !choice.model) {
      log("reviewer unavailable — review not run");
      rt.state.reviewSkipped = true;
    }
    return choice;
  }

  function nextRole(role: "boss" | "worker", failed: string, ctx: any): RoleModel | null {
    const reg = registry(ctx);
    return nextInChain(expandPiDefault(rt.config[role].models, rt.piDefaults), failed, {
      find: (provider, modelId) => reg?.find?.(provider, modelId),
      cooldowns: rt.cooldowns,
      discarded: rt.discarded,
      now: now(),
      skip: failed,
    });
  }

  /**
   * Why this role cannot move past `failed`, or null when it can.
   *
   * Recorded, not shown: `route()` has no interface to the user, and `agent_end`
   * fires once per failed attempt, so a notice there would repeat. The single
   * notice waits for `agent_settled`, which fires once pi has stopped trying.
   */
  function noteDeadEnd(role: "boss" | "worker", failed: string, ctx: any): void {
    const reg = registry(ctx);
    const dead = explainDeadEnd(expandPiDefault(rt.config[role].models, rt.piDefaults), failed, role, {
      find: (provider, modelId) => reg?.find?.(provider, modelId),
      cooldowns: rt.cooldowns,
      discarded: rt.discarded,
      now: now(),
      skip: failed,
    });
    if (dead) {
      rt.deadEnd = dead;
      log(`dead end (${dead.reason}): ${dead.text}`);
    }
  }

  /** The decision models in play, or none when the classifier is off. */
  function classifyEndpoints(ctx: any): ClassifierModel[] {
    return rt.config.routing.classifier.mode === "decision"
      ? resolveClassifiers(rt.config.routing.classifier.models, registry(ctx))
      : [];
  }

  // ── Virtual model ────────────────────────────────────────────
  //
  // The session runs on `autorouter/auto`, and pi asks route() who should
  // actually answer each request. That is the only place a model is chosen
  // inside a task now; before_agent_start selects the virtual model once.

  const VIRTUAL_PROVIDER = "autorouter";
  const VIRTUAL_ID = "auto";

  /** pi's registry entry for the router's own virtual model, or null. */
  function virtualModel(ctx: any): any | null {
    try {
      return registry(ctx)?.find?.(VIRTUAL_PROVIDER, VIRTUAL_ID) ?? null;
    } catch {
      return null;
    }
  }

  /** A registry model in the plain shape the state machine stores. */
  const registryRole = (model: any): RoleModel | null => {
    const id = model?.id ?? model?.modelId;
    return typeof model?.provider === "string" && typeof id === "string"
      ? { provider: model.provider, modelId: id }
      : null;
  };

  /** Put the session back on pi's default model, out of the router's hands. */
  async function leaveVirtualModel(ctx: any): Promise<void> {
    const provider = ctx?.model?.provider;
    const id = ctx?.model?.id ?? ctx?.model?.modelId;
    if (provider !== VIRTUAL_PROVIDER || id !== VIRTUAL_ID) return;
    const defaults = rt.piDefaults ?? (await readPiDefaults());
    if (!defaults?.provider || !defaults.model) {
      log("non-interactive run on the virtual model, and pi has no default to fall back to");
      return;
    }
    const model = registry(ctx)?.find?.(defaults.provider, defaults.model);
    if (!model) {
      log(`non-interactive run: default ${defaults.provider}/${defaults.model} is not in the catalog`);
      return;
    }
    rt.ownModelChange = true;
    try {
      const ok = await pi.setModel(model as never);
      log(
        ok
          ? `non-interactive run — left the virtual model for pi's default ${defaults.provider}/${defaults.model}`
          : "non-interactive run: pi refused the default model",
      );
    } finally {
      rt.ownModelChange = false;
    }
  }

  /** Put the session on the virtual model, so route() is consulted at all. */
  async function ensureVirtual(ctx: any): Promise<boolean> {
    const model = virtualModel(ctx);
    if (!model) return false;
    const currentId = ctx?.model?.id ?? ctx?.model?.modelId;
    if (ctx?.model?.provider === VIRTUAL_PROVIDER && currentId === VIRTUAL_ID) return true;
    const ok = await pi.setModel(model as never);
    if (!ok) log("setModel refused for autorouter/auto");
    return ok === true;
  }

  /** The context window of the model route() last chose, for the output cap. */
  function routedContextWindow(ctx: any): number | undefined {
    if (!rt.routed) return undefined;
    if (typeof rt.routed.contextWindow === "number") return rt.routed.contextWindow;
    const model = registry(ctx)?.find?.(rt.routed.provider, rt.routed.id);
    return typeof (model as any)?.contextWindow === "number" ? (model as any).contextWindow : undefined;
  }

  /** Hand pi a physical model, remembering which one this task is on. */
  function routeTo(ctx: any, ref: RoleModel, request: any, countSwitch = true): any {
    const model = registry(ctx)?.find?.(ref.provider, ref.modelId);
    if (!model) throw new Error(`autorouter: ${ref.provider}/${ref.modelId} is not in the catalog`);
    // Tell the other extensions which model is about to answer. Without this they only
    // learn it from the response, so a 429 failover leaves their UI on the dead
    // provider for as long as the replacement takes to answer.
    const previousRoute = rt.routed;
    rt.routed = {
      provider: ref.provider,
      id: ref.modelId,
      contextWindow:
        typeof (model as any).contextWindow === "number" ? (model as any).contextWindow : undefined,
    };
    if (previousRoute?.provider !== ref.provider || previousRoute?.id !== ref.modelId) {
      pi.events?.emit?.("autorouter:model", { provider: ref.provider, id: ref.modelId });
    }
    if (countSwitch) {
      const previous = request?.previous?.model;
      if (previous && (previous.provider !== ref.provider || previous.id !== ref.modelId)) {
        noteSwitch(rt.ledger);
      }
    }
    const thinkingLevel = effectiveThinkingLevel(
      request?.thinkingLevel,
      ref.thinkingLevel,
      piThinkingLevels(model),
    );
    const state = toRouteState(rt.state);
    return sameRouteState(state, request?.state)
      ? { model, thinkingLevel }
      : { model, thinkingLevel, state };
  }

  /** A compact one-line tag of the live routing state, for the [autorouter] log. */
  const stateTag = (): string => {
    const on = (model: RoleModel | null): string => (model ? model.modelId : "-");
    return `${rt.state.phase}:w=${on(rt.state.worker)}:b=${on(rt.state.boss)}:plan=${rt.state.plan ? "y" : "n"}`;
  };

  /**
   * pi asks the virtual model who should answer, once per request.
   *
   * A `direct` request is not the task's — a compaction summary or another
   * extension's call — so it goes to the worker (the cheap model to summarize
   * on) and is not remembered. Everything else is routed from the phase the
   * task is in; pi's automatic retry keeps its model unless the failure was a
   * credit or rate wall.
   */
  async function routeRequest(request: any, ctx: any): Promise<any> {
    const reason = request?.reason;

    // A non-interactive run must answer with the model pi chose, never with one of
    // the chains. `session_start` already moved the session off the virtual model, so
    // this is the belt for a resumed session where that switch could not happen — the
    // request keeps the model it was going to use.
    if (rt.passive) {
      const sticky = request?.failed?.model ?? request?.previous?.model;
      if (sticky) return { model: sticky, thinkingLevel: request?.thinkingLevel };
    }

    if (reason === "direct") {
      const worker = resolveRole("worker", ctx) ?? registryRole(request?.previous?.model);
      if (!worker) throw new Error("autorouter: no worker model for a direct request");
      const model = registry(ctx)?.find?.(worker.provider, worker.modelId);
      if (!model) throw new Error(`autorouter: ${worker.provider}/${worker.modelId} is not in the catalog`);
      return {
        model,
        thinkingLevel: effectiveThinkingLevel(request?.thinkingLevel, worker.thinkingLevel, piThinkingLevels(model)),
      };
    }

    // A restart or a compaction: the branch remembers a task the live state lost.
    if (rehydrate(rt.state, request?.state)) log("route: rehydrated the phase from the session branch");

    const role = roleForPhase(rt.state.phase);

    if (reason === "retry" && request?.failed) {
      const failed = request.failed.model;
      const code = retryFailoverCode(request.failed.message?.errorMessage);
      if (code && failed) {
        markFailed(rt.cooldowns, failed.provider, failed.id, now(), code);
        // Dropped for the session, not just benched: the router must not go back
        // to it when its backoff expires.
        rt.discarded.add(modelKey(failed.provider, failed.id));
        log(`${role} ${failed.provider}/${failed.id} failed (${code}) on retry — cooling down`);
        const replacement = nextRole(role, modelKey(failed.provider, failed.id), ctx);
        if (replacement) {
          if (role === "worker") rt.state.worker = replacement;
          else rt.state.boss = replacement;
          log(`route retry → ${role} ${replacement.provider}/${replacement.modelId}`);
          return routeTo(ctx, replacement, request);
        }
        // Nothing to switch to. Recorded, never shown from here: `route()` cannot
        // talk to the user and throwing would end the request as an error.
        noteDeadEnd(role, modelKey(failed.provider, failed.id), ctx);
      }
      // No failover: keep the model pi just tried, so its own compact-and-retry
      // after a context overflow keeps the same model and prompt cache.
      const active = role === "worker" ? rt.state.worker : rt.state.boss;
      const same = failed
        ? {
            provider: failed.provider,
            modelId: failed.id,
            ...(active?.provider === failed.provider && active.modelId === failed.id && active.thinkingLevel
              ? { thinkingLevel: active.thinkingLevel }
              : {}),
          }
        : registryRole(request?.previous?.model);
      if (same) {
        log("route retry → same model");
        return routeTo(ctx, same, request, false);
      }
    }

    const chosen =
      (role === "worker" ? rt.state.worker : rt.state.boss) ??
      resolveRole(role, ctx) ??
      registryRole(request?.previous?.model);
    if (!chosen) throw new Error("autorouter: no physical model to route to");
    log(
      `route reason=${reason} phase=${rt.state.phase} state=${stateTag()}` +
        ` saved=${request?.state?.phase ?? "-"} → ${role} ${chosen.provider}/${chosen.modelId}`,
    );
    return routeTo(ctx, chosen, request);
  }

  // Registered up front so pi can offer and select it from the first turn.
  if (typeof (pi as any).registerVirtualModel === "function") {
    (pi as any).registerVirtualModel({
      provider: VIRTUAL_PROVIDER,
      id: VIRTUAL_ID,
      name: "autorouter (auto)",
      thinkingLevels: ["low", "medium", "high"],
      route: routeRequest,
    });
  } else {
    console.warn("[autorouter] this pi has no virtual models — falling back to physical switches");
  }

  /**
   * Bring the session onto a role's tools. While the virtual model is in play
   * the model itself is chosen later, by route(); without it (an older pi) the
   * physical model is switched the old way.
   */
  async function applyRole(role: RoleModel | null, ctx: any, tools: string[]): Promise<boolean> {
    // Every model change the router makes itself must not be mistaken for the
    // user's choice, or the model to restore at the end of a task becomes the
    // role that happened to run last.
    rt.ownModelChange = true;
    try {
      if (!virtualModel(ctx)) return await switchRole(role, ctx, tools);
      if (role && !registry(ctx)?.find?.(role.provider, role.modelId)) {
        log(`model not found: ${role.provider}/${role.modelId}`);
        return false;
      }
      if (!(await ensureVirtual(ctx))) return false;
      applyTools(tools);
      return true;
    } finally {
      rt.ownModelChange = false;
    }
  }

  // ── Session lifecycle ─────────────────────────────────────────
  // Replaced summary generation stays testable without importing Pi's host runtime.
  pi.on("session_before_compact", guarded("session_before_compact", createSessionBeforeCompactHandler({
    enabled: () => rt.config.enabled && !rt.passive,
    currentModel: (ctx) => ctx?.model,
    resolveWorker: (ctx) => resolveRole("worker", ctx),
    findModel: (ctx, ref) => registry(ctx)?.find?.(ref.provider, ref.modelId),
    serialize: (messages) => serializeConversation(convertToLlm(messages)),
    supportedEffort: (model) => piThinkingLevels(model) ?? [],
    complete: (ctx, model, prompt, options) => {
      const modelRegistry = registry(ctx);
      if (!modelRegistry?.complete) throw new Error("model registry cannot complete summary requests");
      return modelRegistry.complete(model, {
        messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }],
      }, {
        ...(typeof options.maxTokens === "number" ? { maxTokens: options.maxTokens } : {}),
        signal: options.signal,
        cacheRetention: "none",
        ...(options.reasoning && options.reasoning !== "off" ? { reasoning: options.reasoning } : {}),
      });
    },
  })));

  pi.on("session_start", guarded("session_start", async (_event, ctx) => {
    const loaded: LoadedConfig = await loadConfig(ctx.cwd).catch(() => ({
      config: rt.config,
      source: "user" as const,
      path: "",
      piDefaults: null,
    }));
    rt.config = loaded.config;
    rt.configPath = loaded.path;
    rt.piDefaults = loaded.piDefaults;
    rt.statusBar = rt.config.ux.statusBar;
    rt.log = rt.config.ux.log;
    rt.cooldowns = new Map();
    rt.discarded = new Set();
    rt.decisionCooldowns = new Map();
    // `pi -p` and JSON mode are scripts, not conversations: they keep whatever model
    // pi was asked for — the default — and the router stays out of the way. A session
    // that was resumed still holding the virtual model is put back on the default,
    // because otherwise route() would answer the one-shot call.
    rt.passive = !ctx.hasUI;
    if (rt.passive) {
      await leaveVirtualModel(ctx);
    }
    // A restart mid-task leaves the worker as `ctx.model`; prefer the model
    // parked before the task started, and always consume the file.
    const saved = await takeUserModel();
    const own: RoleModel | null = saved ?? (ctx.model
      ? { provider: ctx.model.provider, modelId: ctx.model.id ?? ctx.model.modelId }
      : null);
    rt.state = createState(rt.config.routing.maxRounds, own, rt.config.routing.maxAskBoss ?? 0);
    rt.reviewDegraded = false;
    rt.classifierUnavailable = false;
    rt.overflowPending = false;
    rt.deadEnd = null;
    rt.failoverContinue = null;
    captureBaselineTools();
    updateStatus(ctx);
  }));

  // ── The user's own model ──────────────────────────────────────
  //
  // `state.userModel` is the model a task hands back at the end. It used to be
  // captured once at `session_start`, so changing the model with `/model` or
  // `Ctrl+P` was silently reverted by the next task: the router restored the
  // model the session started on, not the one the user had just picked.
  pi.on("model_select", guarded("model_select", (event: any) => {
    if (rt.ownModelChange) return;
    if (rt.state.phase !== "idle") return;
    const selected = event?.model;
    const provider = selected?.provider;
    const id = selected?.id ?? selected?.modelId;
    if (typeof provider !== "string" || typeof id !== "string") return;
    // The router's own virtual model is a routing device, not a model to restore.
    if (provider === VIRTUAL_PROVIDER && id === VIRTUAL_ID) return;
    const current = rt.state.userModel;
    if (current?.provider === provider && current.modelId === id) return;
    rt.state.userModel = { provider, modelId: id };
    log(`user model → ${provider}/${id}`);
  }));

  // ── Per-turn routing ──────────────────────────────────────────

  pi.on("before_agent_start", guarded("before_agent_start", async (event, ctx) => {
    if (!rt.config.enabled || rt.passive) return;

    // A follow-up run (review or failover retry) keeps the phase it was queued
    // for: re-classifying here would fight the loop the router just built.
    if (rt.state.phase !== "idle") {
      const role = rt.state.phase === "work" ? rt.state.worker : rt.state.boss;
      const tools = rt.state.phase === "work" ? workerToolSet() : bossToolSet();
      await applyRole(role, ctx, tools);
      updateStatus(ctx);
      return;
    }

    if (!event.prompt?.trim()) return;

    // The session's own tools, recaptured here: the user may have changed them
    // since the session started, and a parked task left the boss's set active.
    captureBaselineTools();

    // A parked task: the boss stopped on the previous turn waiting for the
    // user. The reply resumes it on the worker — re-classifying would only
    // rebuild the loop that stopped — and the reply itself travels with the
    // plan, because for a parked question the reply IS the answer. `/autorouter
    // cancel` is how the user discards it instead.
    const pending = rt.state.pendingTask;
    if (pending !== null) {
      const worker = resolveRole("worker", ctx);
      if (worker && (await applyRole(worker, ctx, workerToolSet()))) {
        // The reply resumes the parked task: a bare go-ahead keeps the parked
        // plan, anything else is the answer the boss was waiting for and travels
        // with it. Throwing the task away for every other reply is what made
        // answering a question replan the whole task from scratch.
        rt.state.plan = resumeTask(pending, event.prompt);
        rt.state.pendingTask = null;
        startWork(rt.state, worker);
        rt.retryQueued = false;
        rt.autoHandoffDone = false;
        log("resuming the parked task with the user's reply");
        updateStatus(ctx);
        return;
      }
      // No worker to resume on: start over rather than strand the task.
      rt.state.pendingTask = null;
      rt.state.plan = null;
    }

    // Park the user's own model before this task switches it, so a restart
    // mid-task does not hand the worker the "user model" identity.
    if (rt.state.userModel) await saveUserModel(rt.state.userModel);

    // Re-read pi's default model once per task. It was read only at
    // `session_start`, so changing the default in pi kept the `pi/defaultModel`
    // alias pointing at the old model until a reload — which is not "the model
    // pi is configured to use".
    rt.piDefaults = await readPiDefaults();

    // A new task: remember what was asked for (the review prompt needs it) and
    // start the activity ledger from scratch.
    recordTask(rt.state, event.prompt);
    rt.activity = emptyActivity();
    rt.reviewedTree = null;
    rt.ledger = emptyLedger();
    rt.routed = null;
    // Started here, NOT awaited: this must capture the tree before the worker
    // touches it, and it must not add latency to the turn. Scoped to nothing
    // yet (the ledger is empty), so it is the whole working tree — which is what
    // "did anything change during this task" needs as a baseline.
    const baselineCwd = typeof ctx?.cwd === "string" ? ctx.cwd : process.cwd();
    rt.treeBaseline = snapshotTree(baselineCwd);

    const worker = resolveRole("worker", ctx);
    if (!worker) {
      log("no worker model available — leaving routing to pi");
      return;
    }

    // Is a classifier configured at all? An empty one is the user's choice to
    // plan every turn; a broken one is not.
    const classifierConfigured =
      rt.config.routing.classifier.mode === "decision" && rt.config.routing.classifier.models.length > 0;
    const endpoints = classifyEndpoints(ctx);
    // Only a call the router actually pays for is counted.
    if (classifierConfigured) noteDecision(rt.ledger);
    const effort = await askDecision(
      registry(ctx),
      endpoints,
      buildEffortContext(event.prompt, conversationBefore(ctx, event.prompt)),
      { timeoutMs: rt.config.routing.classifier.timeoutMs, cooldowns: rt.decisionCooldowns, now },
      (raw) => mapEffort(raw, rt.config.routing.minConfidence),
    );
    if (classifierConfigured && effort === null && !rt.classifierUnavailable) {
      rt.classifierUnavailable = true;
      log("classifier unavailable → starting on the worker instead of escalating");
      if (rt.config.ux.toast) {
        ctx.ui.notify(
          "autorouter: classifier unavailable — starting on the worker until it answers again",
          "warning",
        );
      }
    }
    const verdict = effort === null
      ? { effort: effortWhenUnavailable(classifierConfigured), via: "fallback" as const }
      : { ...effort, via: "decision" as const };
    const startPhase = phaseForEffort(verdict.effort);
    // The verdict is recorded here so its outcome can be checked when the task
    // ends: a `direct` that needed the boss afterwards was a wrong call.
    rt.state.startedEffort = verdict.effort;
    noteEffort(rt.accuracy, verdict.effort);
    log(`effort=${verdict.effort} via=${verdict.via} conf=${verdict.confidence ?? "?"} → ${startPhase}`);

    if (startPhase === "work") {
      if (!(await applyRole(worker, ctx, workerToolSet()))) return;
      startWork(rt.state, worker);
    } else {
      const boss = resolveRole("boss", ctx);
      if (!boss) {
        // No boss configured: a work turn still goes to the worker, which is
        // better than idling on the user's own model. An `answer` turn cannot be
        // handed to the worker — it would act on a question nobody asked it to
        // act on — so that one falls back to the user's own model.
        if (startPhase === "answer") {
          log("no boss for an answer turn — leaving it to the session's own model");
          await restoreUserModel(ctx);
          finish(rt.state);
          updateStatus(ctx);
          return;
        }
        if (!(await applyRole(worker, ctx, workerToolSet()))) return;
        startWork(rt.state, worker);
      } else {
        if (!(await applyRole(boss, ctx, bossToolSet()))) return;
        if (startPhase === "answer") startAnswer(rt.state, boss);
        else startPlan(rt.state, boss);
      }
    }
    rt.retryQueued = false;
    rt.autoHandoffDone = false;
    updateStatus(ctx);
    if (rt.config.ux.toast) {
      const who = rt.state.boss?.modelId ?? "?";
      if (verdict.effort === "plan") ctx.ui.notify(`autorouter: 🧠 planning on ${who}`, "info");
      if (verdict.effort === "answer") ctx.ui.notify(`autorouter: 💬 answering on ${who}`, "info");
    }
  }));

  /**
   * The conversation the effort classifier gets to see.
   *
   * The newest message arrives as `event.prompt`, so only what came before it
   * belongs here: without it, "now add the test" is classified as if it were a
   * first request. Best-effort — a session that cannot be read simply gets no
   * history, which is the behaviour before this existed.
   */
  function conversationBefore(ctx: any, prompt: string): string {
    try {
      const branch = ctx?.sessionManager?.getBranch?.() ?? [];
      const turns: Turn[] = [];
      for (const entry of branch) {
        if (entry?.type !== "message") continue;
        const message = entry.message;
        const role = message?.role;
        if (role !== "user" && role !== "assistant") continue;
        turns.push({ role, text: messageText(message) });
      }
      // The message being classified belongs to the prompt, not the history.
      return buildConversation(dropCurrentPrompt(turns, prompt));
    } catch {
      return "";
    }
  }

  // ── Phase instruction, per request ───────────────────────────
  //
  // The phase can change mid-run (delegate), so the instruction is attached to
  // the request rather than to the run. Pi rebuilds the payload per request, so
  // this appends exactly once each time.

  pi.on("context_with_system", guarded("context_with_system", (event: any) => {
    if (!rt.config.enabled || rt.passive || rt.state.phase === "idle") return;
    if (!Array.isArray(event?.messages)) return;
    const messages = withSystemInstruction(event.messages, phaseInstruction(rt.state, askTool()));
    return messages === undefined ? undefined : { messages };
  }));

  pi.on("before_provider_request", guarded("before_provider_request", (event: any, ctx: any) => {
    if (!rt.config.enabled || rt.passive || rt.state.phase === "idle") return;
    const payload = event?.payload;
    if (!payload) return;

    // Pi owns provider-specific serialization. Only adjust the generic request
    // limit here; role instructions were added to the system context above.
    const usage = ctx?.getContextUsage?.();
    const capped = capOutputTokens(payload, {
      contextWindow: routedContextWindow(ctx),
      estimatedInput: typeof usage?.tokens === "number" ? usage.tokens : undefined,
      margin: rt.config.routing.outputMarginTokens,
      floor: OUTPUT_FLOOR_TOKENS,
    });
    return capped === payload ? undefined : capped;
  }));

  // A model that answers is not benched — and now something does ask it:
  //
  // `rt.routed` is the right source for the response in hand, because routeTo()
  // writes it for every request the router sends, so a 2xx is evidence about
  // exactly the model that produced it. The request that can reach a benched
  // model is the one `resolveRole` picks when a whole chain is cooling
  // (`nextToRecover`): without that probe, the bench could only ever expire on
  // its own clock, and a transient 429 would cost the model for up to six hours.
  pi.on("after_provider_response", guarded("after_provider_response", (event: any) => {
    if (!rt.config.enabled || rt.passive || rt.state.phase === "idle") return;
    const status = Number(event?.status);
    if (!(status >= 200 && status < 300)) return;
    const model = rt.routed;
    if (!model) return;
    if (clearFailure(rt.cooldowns, model.provider, model.id)) {
      log(`${model.provider}/${model.id} answered — cooldown cleared`);
    }
    // It answered, so nothing died here: a dead end seen during the failed
    // attempts before this one no longer describes what happened.
    rt.deadEnd = null;
    // A request went out on the model the failover chose, so the continuation it
    // would have asked for has already happened.
    rt.failoverContinue = null;
  }));

  // ── Read-only gate ───────────────────────────────────────────

  pi.on("tool_call", guarded("tool_call", async (event: any) => {
    if (!rt.config.enabled || rt.passive) return;
    if (!isReadOnlyPhase(rt.state)) return;
    if (!BOSS_BLOCKED.has(event?.toolName)) return;
    return {
      block: true,
      reason:
        `The boss phase is read-only (autorouter): ${event.toolName} is disabled. ` +
        `Call ${HANDOFF_TOOL} with a task the worker can execute, or answer with ${ANSWER_TOOL}.`,
    };
  }));

  pi.on("tool_result", guarded("tool_result", async (event: any) => {
    if (!rt.config.enabled || rt.passive || rt.state.phase !== "work") return;
    const text = Array.isArray(event?.content)
      ? event.content.map((c: any) => (typeof c?.text === "string" ? c.text : "")).join("\n")
      : typeof event?.content === "string"
        ? event.content
        : "";
    // The error text is what the boss reads when it reviews the failure, so a
    // cut one says how much it lost: a bare 500-character slice read as if the
    // whole error had been shown.
    recordToolResult(rt.state, event?.isError === true, clip(text, 500));
    // A FAILED write did not change anything, so it must not count as activity:
    // otherwise a worker whose only edit was rejected would look productive.
    if (event?.isError !== true) noteActivity(rt.activity, event?.toolName, event?.input);
  }));

  // Which role the current phase spends its tokens as.
  const currentRole = (): LedgerRole =>
    rt.state.phase === "work"
      ? "worker"
      : rt.state.phase === "idle"
        ? "other"
        : rt.reviewerActive
          ? "reviewer"
          : "boss";

  /** Every text block of an assistant message, thinking included. */
  const messageText = (message: any): string => {
    const content = message?.content;
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
      .map((block: any) =>
        typeof block?.text === "string"
          ? block.text
          : typeof block?.thinking === "string"
            ? block.thinking
            : "",
      )
      .join("\n");
  };

  // Every completed assistant response is billed to the role that was driving
  // it, and a worker's `[DONE:n]` markers are read from it. Thinking blocks
  // count: a reasoning model puts the markers there, not in the visible text.
  pi.on("message_end", guarded("message_end", (event: any, ctx: any) => {
    if (!rt.config.enabled || rt.passive) return;
    const message = event?.message;
    if (message?.role !== "assistant") return;
    recordUsage(rt.ledger, currentRole(), message.usage);
    if (rt.state.phase !== "work" || rt.state.steps.length === 0) return;
    const marked = recordDoneSteps(rt.state, messageText(message));
    for (const n of marked) {
      const { done, total } = stepsProgress(rt.state);
      log(`plan step ${n} done (${done}/${total})`);
    }
    if (marked.length > 0) updateStatus(ctx);
  }));

  // ── Tools ─────────────────────────────────────────────────────

  registerTools(pi, {
    get state() {
      return rt.state;
    },
    log,
    updateStatus,
    resolveRole,
    switchRole: applyRole,
    resolveReviewer,
    bossToolSet,
    workerToolSet,
  });

  // ── End of run: review on failure, restore when done ─────────

  pi.on("agent_end", guarded("agent_end", async (event: any, ctx) => {
    if (!rt.config.enabled || rt.passive) return;

    // Fresh run: unless it ends on an overflow, there is nothing to report.
    rt.overflowPending = false;

    // Pi is going to retry this run itself — a backoff retry, or a
    // compact-and-retry after an overflow. Acting here too would queue a second
    // continuation, bench the model twice, or warn about a session Pi is
    // already compacting.
    if (event?.willRetry === true) return;

    // Escape: the run was stopped, not finished. Reviewing — or continuing —
    // what the user just cancelled is the wrong answer, so park the task and
    // let a reply resume it.
    if (lastAssistantAborted((event as any).messages ?? [])) {
      const parked = rt.state.plan ?? rt.state.task ?? "";
      log("run aborted — parking the task, no review");
      if (parked) await parkForUser(ctx, parked);
      else await finishTask(ctx);
      return;
    }

    // A provider error on the role model: cool it down, try the next in the
    // same chain once. The task continues where it stopped.
    const failure = lastAssistantError((event as any).messages ?? []);
    if (failure) {
      // The request did not fit the window: an interruption, not a completion.
      // Pi owns this one — with autorouter off, a 400 carrying
      // `context_length_exceeded` triggers a summarization request and a retry
      // on its own — so ending the task here, or switching the model or the
      // tools, would sabotage that; and if Pi does not retry it would leave a
      // half-closed task. Never bench the model: nothing is broken and no
      // fallback is guaranteed to fit either.
      if (isContextOverflow(failure.message)) {
        // Do not warn yet: Pi may still compact and retry this itself, and a
        // warning that tells the user to /compact while that is happening is
        // noise. `agent_settled` fires only once Pi has stopped recovering.
        rt.overflowPending = true;
        log("context overflow — leaving the recovery to pi");
        return;
      }
      const role = rt.state.phase === "work" ? "worker" : "boss";
      const current = rt.state.phase === "work" ? rt.state.worker : rt.state.boss;
      const code = detectFailoverError(failure.message);
      if (current && code) {
        markFailed(rt.cooldowns, current.provider, current.modelId, now(), code);
        rt.discarded.add(modelKey(current.provider, current.modelId));
        log(`${role} ${current.provider}/${current.modelId} failed (${code}) — cooling down`);
        const replacement = nextRole(role, current.modelId, ctx);
        if (replacement && !rt.retryQueued) {
          rt.retryQueued = true;
          const tools = role === "worker" ? workerToolSet() : bossToolSet();
          if (await applyRole(replacement, ctx, tools)) {
            if (role === "worker") rt.state.worker = replacement;
            else rt.state.boss = replacement;
            updateStatus(ctx);
            // Not a follow-up: pi is about to retry this run on the new model by
            // itself, and a queued message would be delivered into that same
            // retry, making the new model answer the failed turn twice. The
            // message waits for `agent_before_settle`, which asks for one
            // continuation only if nothing else already caused one.
            rt.failoverContinue = `The previous model failed (${code}). Continue the same task on this one.`;
            return;
          }
        }
        // Benched and nowhere to go: remembered for the one notice at
        // `agent_settled`, because this handler runs once per failed attempt.
        if (!replacement) noteDeadEnd(role, modelKey(current.provider, current.modelId), ctx);
      }
      // No replacement: report and stop cleanly rather than loop.
      await finishTask(ctx);
      if (rt.config.ux.toast) {
        ctx.ui.notify(`autorouter: task stopped — ${clip(failure.message, 120)}`, "warning");
      }
      return;
    }

    if (rt.state.phase === "work" && needsReview(rt.state)) {
      const skip = rt.state.boss ? modelKey(rt.state.boss.provider, rt.state.boss.modelId) : undefined;
      const choice = resolveReviewer(ctx, skip);
      const boss = choice.model ?? (choice.configured ? null : resolveRole("boss", ctx));
      if (!boss && choice.configured) {
        // A configured reviewer that cannot answer: the worker FAILED and nobody
        // looked at the failure, so the task is not finished. Park it for the
        // user instead of closing a task whose work was never reviewed, which
        // keeps the plan to continue from.
        if (rt.config.ux.toast) ctx.ui.notify("autorouter: reviewer unavailable — reply to continue", "warning");
        await parkForUser(ctx, rt.state.plan ?? rt.state.task ?? "");
        return;
      }
      if (boss && (await applyRole(boss, ctx, bossToolSet()))) {
        const error = rt.state.lastError ?? "tool error";
        if (startReview(rt.state, boss)) {
          updateStatus(ctx);
          pi.sendMessage(
            {
              customType: "autorouter-review",
              content: `The worker stopped on an error. Review it and either re-delegate a corrected task or answer the user.\n\nError:\n${error}`,
              display: false,
            },
            { deliverAs: "followUp", triggerTurn: true },
          );
          if (rt.config.ux.toast) ctx.ui.notify("autorouter: 🧐 boss reviewing a failed worker run", "info");
          return;
        }
      }
    }

    // A boss that did not delegate left one of two things: a plan the router
    // should hand over, or something addressed to the user (a question, a
    // proposal awaiting a decision). A text rule cannot tell them apart —
    // "Si quieres, lo implemento" is a proposal with no question mark — so the
    // decision model decides, and a doubtful or missing verdict keeps the turn
    // with the user. Handing a question to the worker answers something nobody
    // read; stopping only asks the user to continue.
    //
    // A `question` review is the same situation with the roles reversed: the
    // boss was asked by the worker, so a plain-text answer is FOR the worker and
    // must reach it. The same decision tells the two apart.
    const bossEndedOnPlan = rt.state.phase === "plan" && !rt.autoHandoffDone;
    const bossEndedOnQuestion = rt.state.phase === "review" && rt.state.reviewReason === "question";
    if ((bossEndedOnPlan || bossEndedOnQuestion) && !rt.state.answered) {
      const text = lastAssistantText((event as any).messages ?? []);
      // No message means no plan. Handing over an empty task asks the worker to
      // implement nothing — a task literally reading "the plan above" with no
      // plan above it.
      if (!text) {
        log("boss produced no plan — keeping the task open for the user");
        if (rt.config.ux.toast) {
          ctx.ui.notify("autorouter: ⚠ the boss produced no plan — reply to continue", "warning");
        }
        await parkForUser(ctx, rt.state.task ?? "");
        return;
      }
      const needsUser = rt.state.askedUser
        ? true
        : await (async () => {
            // The explicit tool settles it; otherwise ask — and only a call that
            // is actually made is counted.
            const userEndpoints = classifyEndpoints(ctx);
            if (userEndpoints.length > 0) noteDecision(rt.ledger);
            const verdict = await askDecision(
              registry(ctx),
              userEndpoints,
              buildUserContext(rt.state.task ?? "", text),
              { timeoutMs: rt.config.routing.classifier.timeoutMs, cooldowns: rt.decisionCooldowns, now },
              (raw) => mapUserNeed(raw, rt.config.routing.review?.confidence ?? 0.7),
            );
            log(
              `boss did not delegate: ${verdict === null ? "no verdict → waiting for the user" : verdict.needed ? "user needed" : "plain plan → hand over"}` +
                (verdict?.confidence !== undefined ? ` (conf=${verdict.confidence.toFixed(2)})` : ""),
            );
            // No verdict means "could not tell", and the safe reading is that
            // the user is waiting to be answered.
            return verdict?.needed !== false;
          })();

      if (needsUser) {
        log("boss is waiting for the user — keeping the task open for their reply");
        await parkForUser(ctx, text);
        if (rt.config.ux.toast) {
          ctx.ui.notify("autorouter: ❓ the boss is waiting for you — reply to continue", "info");
        }
        return;
      }

      // A plan the boss never handed over would end the run with no code written
      // and no explanation: take it as the worker's task instead. A question
      // review is the same move: the boss's answer is FOR the worker, and a boss
      // that only wrote text would otherwise leave it with an unanswered
      // question.
      const worker = resolveRole("worker", ctx);
      if (worker && (await applyRole(worker, ctx, workerToolSet()))) {
        rt.autoHandoffDone = true;
        handoffToWork(rt.state, worker, text);
        updateStatus(ctx);
        log(bossEndedOnQuestion
          ? "boss answered in plain text — handing the answer to the worker"
          : "boss did not delegate — handing the plan to the worker automatically");
        if (rt.config.ux.toast) {
          ctx.ui.notify(
            bossEndedOnQuestion
              ? "autorouter: 🦾 boss answered — worker continuing"
              : "autorouter: 🦾 boss did not delegate — worker continuing with its plan",
            "warning",
          );
        }
        pi.sendMessage(
          {
            customType: "autorouter-autohandoff",
            content: bossEndedOnQuestion
              ? "The boss answered your question. Continue the task with this:\n\n" + text
              : "The boss produced this plan and did not delegate. Implement it:\n\n" + text,
            display: false,
          },
          { deliverAs: "followUp", triggerTurn: true },
        );
        return;
      }
    }

    if (await stopUnresolvedCorrection(ctx)) return;

    // ── Review the changes (no failure involved) ────────────────
    //
    // A clean worker run used to end the task unseen, which misses the most
    // expensive failure there is: work that completed without an error and is
    // still wrong. The decision model answers one yes/no question about the
    // changes; a worker that changed NOTHING is reviewed without asking, since
    // no model can be consulted about work that does not exist.
    if (rt.state.phase === "work" && rt.state.rounds < rt.state.maxRounds) {
      const cwd = typeof ctx?.cwd === "string" ? ctx.cwd : process.cwd();
      const baseline = await rt.treeBaseline;
      const currentSnapshot = await snapshotTree(cwd, baseline?.dirtyPaths ?? []);
      const currentTree = currentSnapshot.fingerprint;
      // An unknown tree is not a clean tree: keep review eligible, but the
      // collector will send metadata only when it cannot establish a baseline.
      const baselineAvailable = baseline !== null
        && baseline.root !== null
        && baseline.root === currentSnapshot.root
        && baseline.fingerprint !== null
        && currentTree !== null;
      const treeChanged = !baselineAvailable || currentTree !== baseline!.fingerprint;
      const alreadyReviewed = rt.reviewedTree !== null && rt.reviewedTree === currentTree;
      const rawDecision = reviewPolicy({
        edited: rt.activity.files.length > 0,
        commandsOnly: rt.activity.files.length === 0 && hasActivity(rt.activity),
        treeChanged,
        complex: rt.state.boss !== null,
        filesTouched: rt.activity.files.length,
        simpleMinFiles: rt.config.routing.review?.simpleMinFiles ?? 0,
        onComplex: rt.config.routing.review?.onComplex ?? true,
        alreadyReviewed,
      });
      // A worker that took part in the step protocol and left steps unmarked is
      // reviewed without asking. A diff already reviewed is not re-reviewed,
      // steps or not.
      const progress = stepsProgress(rt.state);
      const overridden = alreadyReviewed
        ? rawDecision
        : stepOverride(rawDecision, progress, rt.state.doneSteps.length > 0);
      // A worker that reported unverified work is always reviewed: the gap is the
      // thing to look at, and a routine-looking diff proves nothing about it.
      const partial = rt.state.partial;
      const decision = partial !== null || overridden === "review-now" ? "review-now" : rawDecision;
      const stepped = decision === "review-now" && rawDecision !== "review-now";
      // A worker that ends without editing a file or running a command did no
      // work at all. Reviewing that spends a boss turn to confirm a no-op, and
      // re-delegating to the same model repeats whatever produced the silence.
      // Move to the next model of the worker chain instead, once per task.
      const silentNoop = rt.activity.files.length === 0 && !hasActivity(rt.activity) && !treeChanged;
      if (silentNoop && !rt.state.workerEscalated && partial === null) {
        const current = rt.state.worker;
        const next = current
          ? nextRole("worker", modelKey(current.provider, current.modelId), ctx)
          : resolveRole("worker", ctx);
        if (next && (await applyRole(next, ctx, workerToolSet()))) {
          rt.state.workerEscalated = true;
          rt.state.worker = next;
          updateStatus(ctx);
          log(`worker produced nothing on ${current?.modelId ?? "?"} — escalating to ${next.modelId}`);
          pi.sendMessage(
            {
              customType: "autorouter-worker-escalation",
              content:
                "The previous attempt ended without editing a file or running a command. " +
                "Do the work now: use the tools, then say what you changed and what you verified.",
              display: false,
            },
            { deliverAs: "followUp", triggerTurn: true },
          );
          if (rt.config.ux.toast) ctx.ui.notify("autorouter: ⬆ worker produced nothing — trying the next model", "warning");
          return;
        }
      }
      // What the boss is told about the plan: the steps, with what the worker
      // says it finished, so it judges the gap instead of the whole transcript.
      const reviewSteps: ReviewStep[] = rt.state.steps.map((step) => ({
        n: step.n,
        text: step.text,
        done: rt.state.doneSteps.includes(step.n),
      }));
      if (decision !== "skip") {
        const { summary: changeSummary, changed } = await collectChanges(
          cwd,
          rt.activity,
          baseline?.dirtyPaths ?? null,
          treeChanged,
          baselineAvailable,
          baseline?.root ?? null,
        );
        // Commands alone with nothing in git: a commit moved HEAD, no byte on disk
        // changed. The fingerprint cannot see that; the empty diff settles it.
        const commandsOnlyNoChange = rt.activity.files.length === 0 && hasActivity(rt.activity) && !changed;
        // A partial report outranks the commands-only shortcut: a worker that ran
        // a check, watched it fail for an environmental reason and changed nothing
        // is the case the report exists for. Skipping the review there loses the
        // gap and ends the task as if it were clean.
        let wanted = partial !== null || (decision === "review-now" && !commandsOnlyNoChange);
        if (commandsOnlyNoChange && partial === null) log("commands changed no content — nothing to review");
        if (!commandsOnlyNoChange || partial !== null) {
          if (decision === "ask-model") {
            const endpoints = classifyEndpoints(ctx);
            if (!decisionAvailable(endpoints, rt.decisionCooldowns, now())) {
              // The decision model is off or cooling down after a failure: fall
              // back to the deterministic policy instead of sending every clean
              // task to the boss for the whole cooldown.
              wanted = false;
              if (!rt.reviewDegraded) {
                rt.reviewDegraded = true;
                log("change review: decision model unavailable → deterministic policy");
                if (rt.config.ux.toast) {
                  ctx.ui.notify("autorouter: classifier unavailable — change reviews degraded", "warning");
                }
              }
            } else {
              rt.reviewDegraded = false;
              noteDecision(rt.ledger);
              const verdict = await askDecision(
                registry(ctx),
                endpoints,
                buildReviewContext(rt.state.task ?? "", rt.state.plan ?? "", changeSummary, reviewSteps),
                { timeoutMs: rt.config.routing.classifier.timeoutMs, cooldowns: rt.decisionCooldowns, now },
                (raw) => mapReview(raw, rt.config.routing.review?.confidence ?? 0.7),
              );
              // A missing or doubtful verdict reviews: looking costs a turn, not
              // looking costs a wrong result.
              wanted = verdict?.review !== false;
              log(
                `change review: ${verdict === null ? "no verdict → reviewing" : verdict.review ? "yes" : "no"}` +
                  (verdict?.confidence !== undefined ? ` (conf=${verdict.confidence.toFixed(2)})` : ""),
              );
            }
          } else if (stepped) {
            log(`worker left ${progress.total - progress.done}/${progress.total} plan steps unmarked — reviewing`);
          } else {
            log("worker changed nothing — reviewing");
          }
        }
        if (wanted) {
          const choice = resolveReviewer(ctx);
          const boss = choice.model;
          if (!boss && choice.configured) {
            // Configured reviewer, nothing usable in it: the changes go
            // unreviewed and the user is told, instead of a silent approval.
            if (rt.config.ux.toast) ctx.ui.notify("autorouter: reviewer unavailable, changes not reviewed", "warning");
            await finishTask(ctx);
            return;
          }
          if (boss && (await applyRole(boss, ctx, bossToolSet()))) {
            const started = partial !== null
              ? startPartialReview(rt.state, boss, partial, changeSummary)
              : startChangeReview(rt.state, boss, changeSummary);
            if (started) {
              // Remember WHICH tree was reviewed, so an unchanged diff is never
              // sent to the boss a second time.
              rt.reviewedTree = currentTree;
              updateStatus(ctx);
              pi.sendMessage(
                {
                  customType: "autorouter-change-review",
                  content:
                    (partial !== null
                      ? "The worker reported its work as unverified before this task is accepted. "
                      : "The worker finished without an error. Review the changes before this task is accepted, ") +
                    "then delegate a corrected task or close the turn with answer_here.",
                  display: false,
                },
                { deliverAs: "followUp", triggerTurn: true },
              );
              const who = rt.reviewerActive ? "reviewer" : "boss";
              if (rt.config.ux.toast) ctx.ui.notify(`autorouter: 🧐 ${who} reviewing the changes`, "info");
              return;
            }
          }
        }
      }
    }

    // Plan without a delegation, a finished review, a healthy worker: done.
    await finishTask(ctx);
  }));

  // A run started: if it is pi's own retry of the failed request, the
  // continuation a failover wanted is already in flight, so the boundary must not
  // ask for a second one. Runs we request from the boundary clear it there.
  pi.on("agent_start", guarded("agent_start", async () => {
    if (!rt.config.enabled || rt.passive) return;
    rt.failoverContinue = null;
  }));

  // Pi is about to settle: this is the last point that can ask for one more
  // request. A failover set `failoverContinue` because the task must not stop on
  // a model that just refused, but pi may have retried already — and in that case
  // `agent_start` cleared the flag, so nothing is asked for twice.
  pi.on("agent_before_settle", guarded("agent_before_settle", async (event: any) => {
    if (!rt.config.enabled || !rt.failoverContinue) return;
    const content = rt.failoverContinue;
    rt.failoverContinue = null;
    log("failover continuation requested at the settle boundary");
    return {
      entries: [
        ...(event?.entries ?? []),
        { type: "custom_message", customType: "autorouter-retry", content, display: false },
      ],
      continue: true,
    };
  }));

  // Pi has stopped working on this run for good: only now is an overflow that
  // survived recovery worth telling the user about. A dead end waits for the same
  // moment, for the same reason: every attempt before it would repeat the notice.
  pi.on("agent_settled", guarded("agent_settled", async (_event: any, ctx: any) => {
    if (!rt.config.enabled || rt.passive) return;
    if (rt.deadEnd) {
      const dead = rt.deadEnd;
      rt.deadEnd = null;
      // Not gated on ux.toast: this is the only explanation the user gets for a
      // task that stopped, so it is reported exactly like the overflow notice.
      ctx.ui.notify(`autorouter: ${dead.text}`, "warning");
    }
    if (!rt.overflowPending) return;
    rt.overflowPending = false;
    ctx.ui.notify(
      "autorouter: the session is too long for this model — run /compact or start a new session",
      "warning",
    );
  }));

  // ── Command ───────────────────────────────────────────────────

  registerCommand(pi, {
    get config() {
      return rt.config;
    },
    set config(config: AutoConfig) {
      rt.config = config;
    },
    get configPath() {
      return rt.configPath;
    },
    get statusBar() {
      return rt.statusBar;
    },
    set statusBar(on: boolean) {
      rt.statusBar = on;
    },
    get log() {
      return rt.log;
    },
    set log(on: boolean) {
      rt.log = on;
    },
    get state() {
      return rt.state;
    },
    get ledger() {
      return rt.ledger;
    },
    get accuracy() {
      return rt.accuracy;
    },
    get piDefaults() {
      return rt.piDefaults;
    },
    resetFailover() {
      rt.cooldowns = new Map();
      rt.discarded = new Set();
      rt.decisionCooldowns = new Map();
    },
    registry,
    baselinePricing,
    updateStatus,
    finishTask,
  });
}
