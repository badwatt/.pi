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
 */

import { execFile } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  detectFailoverError,
  firstInChain,
  isContextOverflow,
  markFailed,
  modelKey,
  nextInChain,
  type Cooldowns,
} from "./chains.js";
import {
  emptyActivity,
  gitShowsChange,
  hasActivity,
  noteActivity,
  renderChangeSummary,
  treeFingerprint,
  type WorkerActivity,
} from "./changes.js";
import { buildReviewContext, mapReview, reviewPolicy } from "./review.js";
import { buildEffortContext, mapEffort, resolveClassifiers } from "./classifier.js";
import { askDecision, type DecisionCooldowns } from "./decision.js";
import { loadConfig, saveConfig, saveUserModel, takeUserModel, clearUserModel, type LoadedConfig } from "./config.js";
import {
  awaitUser,
  createState,
  finish,
  handoffToWork,
  needsReview,
  phaseForEffort,
  recordTask,
  recordToolResult,
  startChangeReview,
  startPlan,
  startReview,
  startWork,
  markAnswered,
  markAskedUser,
  startBossQuestion,
  type AutoState,
} from "./phases.js";
import { HANDOFF_TOOL, ANSWER_TOOL, ASK_TOOL, ASK_BOSS_TOOL, isReadOnlyPhase, phaseInstruction } from "./prompts.js";
import { buildUserContext, isContinuation, mapUserNeed } from "./user-input.js";
import { lastAssistantError, lastAssistantText } from "./transcript.js";
import { describeState, statusLabel } from "./status.js";
import { createConfigMenu } from "./tui/menu.js";
import { sharedModels } from "./validate.js";
import { expandPiDefault, PI_DEFAULT, type PiDefaults } from "./pi-default.js";
import type { AutoConfig, ClassifierModel, ModelRegistryLike, RegistryModel, RoleModel } from "./types.js";

/** Tools a boss phase must never have: the worker's write path. */
const BOSS_BLOCKED = new Set(["edit", "write", "bash"]);

/** Tools only a boss phase declares; they must never leak into the baseline. */
const BOSS_ONLY_TOOLS = new Set(["delegate_to_worker", "answer_here", "ask_user"]);

/** Inspector tools the boss is allowed, when the session knows them. */
const BOSS_INSPECT = ["read", "grep", "find", "ls"];

interface Runtime {
  config: AutoConfig;
  configPath: string;
  state: AutoState;
  cooldowns: Cooldowns;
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
  /** What the worker did this task, for the review decision. */
  activity: WorkerActivity;
  /**
   * Fingerprint of the tree before this task's first request, started (not
   * awaited) so it captures the pre-work state without adding latency.
   */
  treeBaseline: Promise<string | null> | null;
  /** Fingerprint of the tree state already reviewed, so a diff is never
   * reviewed twice. */
  reviewedTree: string | null;
}

export default function autorouter(pi: ExtensionAPI): void {
  const rt: Runtime = {
    config: {} as AutoConfig,
    configPath: "",
    state: createState(2),
    cooldowns: new Map(),
    decisionCooldowns: new Map(),
    baselineTools: [],
    retryQueued: false,
    autoHandoffDone: false,
    statusBar: true,
    log: false,
    piDefaults: null,
    activity: emptyActivity(),
    treeBaseline: null,
    reviewedTree: null,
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
  function bossToolSet(): string[] {
    const known = availableTools(typeof pi.getAllTools === "function" ? (pi.getAllTools() as any) : []);
    return [...BOSS_INSPECT.filter((name) => known.has(name)), HANDOFF_TOOL, ANSWER_TOOL, ASK_TOOL];
  }

  const workerToolSet = (): string[] =>
    rt.state.maxAskBoss > 0 ? [...rt.baselineTools, ASK_BOSS_TOOL] : [...rt.baselineTools];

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
      const ok = await pi.setModel(model as never);
      if (!ok) {
        log(`setModel refused (auth?): ${role.provider}/${role.modelId}`);
        return false;
      }
    }
    applyTools(tools);
    return true;
  }

  function updateStatus(ctx: any): void {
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
    if (model) await pi.setModel(model as never);
  }

  /** End of task: the user gets their model and their tools back. */
  async function finishTask(ctx: any): Promise<void> {
    finish(rt.state);
    rt.retryQueued = false;
    rt.autoHandoffDone = false;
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
   * reply resume it. Only the session model returns to the user's own, so they
   * read and answer with the model they chose.
   */
  async function parkForUser(ctx: any, task: string): Promise<void> {
    awaitUser(rt.state, task);
    await restoreUserModel(ctx);
    updateStatus(ctx);
  }

  /** Resolve a role against its chain, honouring cooldowns. */
  function resolveRole(role: "boss" | "worker", ctx: any, skip?: string): RoleModel | null {
    const reg = registry(ctx);
    // The `pi/defaultModel` alias is expanded HERE, not at save time: the chain
    // then follows pi's current default without a router edit.
    return firstInChain(expandPiDefault(rt.config[role].models, rt.piDefaults), {
      find: (provider, modelId) => reg?.find?.(provider, modelId),
      cooldowns: rt.cooldowns,
      now: now(),
      skip,
    });
  }

  function nextRole(role: "boss" | "worker", failed: string, ctx: any): RoleModel | null {
    const reg = registry(ctx);
    return nextInChain(expandPiDefault(rt.config[role].models, rt.piDefaults), failed, {
      find: (provider, modelId) => reg?.find?.(provider, modelId),
      cooldowns: rt.cooldowns,
      now: now(),
      skip: failed,
    });
  }

  /** The decision models in play, or none when the classifier is off. */
  function classifyEndpoints(ctx: any): ClassifierModel[] {
    return rt.config.routing.classifier.mode === "decision"
      ? resolveClassifiers(rt.config.routing.classifier.models, registry(ctx))
      : [];
  }

  /** One git command, best-effort and time-boxed: a hang must not stall a turn. */
  function gitOutput(cwd: string, args: string[], timeoutMs = 2_000): Promise<string | null> {
    return new Promise((resolve) => {
      try {
        execFile("git", args, { cwd, timeout: timeoutMs, maxBuffer: 1_048_576 }, (err, stdout) => {
          resolve(err ? null : String(stdout));
        });
      } catch {
        resolve(null);
      }
    });
  }

  /**
   * Fingerprint the working tree CONTENT: `git diff` plus untracked files.
   *
   * Deliberately not `git status` alone: the index flips when a commit is made,
   * and a commit is not a change to the code under review.
   */
  function fingerprintTree(cwd: string, paths: readonly string[]): Promise<string | null> {
    const scope = paths.length > 0 ? ["--", ...paths] : [];
    return Promise.all([
      gitOutput(cwd, ["diff", ...scope]),
      gitOutput(cwd, ["ls-files", "--others", "--exclude-standard", ...scope]),
    ]).then(([diff, untracked]) => treeFingerprint(diff, untracked));
  }

  /**
   * The change block handed to a review prompt, scoped to THIS task.
   *
   * The tool ledger is the reliable half (it is what tells "nothing changed"
   * from "something changed"), and it is also the scope: unscoped git would
   * show a previous task's leftovers as if the worker had made them.
   *
   * Also reports whether git showed any change, which the review decision needs
   * for commands-only runs.
   */
  async function collectChanges(ctx: any, activity: WorkerActivity): Promise<{ summary: string; changed: boolean }> {
    const cwd = typeof ctx?.cwd === "string" ? ctx.cwd : process.cwd();
    const scope = activity.files.length > 0 ? ["--", ...activity.files] : [];
    const [status, stat, diff] = await Promise.all([
      gitOutput(cwd, ["status", "--short", ...scope]),
      gitOutput(cwd, ["diff", "--stat", ...scope]),
      gitOutput(cwd, ["diff", ...scope]),
    ]);
    const changed = gitShowsChange(status, stat, diff);
    return { summary: renderChangeSummary({ activity, status, stat, diff }), changed };
  }

  // ── Session lifecycle ─────────────────────────────────────────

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
    rt.decisionCooldowns = new Map();
    // A restart mid-task leaves the worker as `ctx.model`; prefer the model
    // parked before the task started, and always consume the file.
    const saved = await takeUserModel();
    const own: RoleModel | null = saved ?? (ctx.model
      ? { provider: ctx.model.provider, modelId: ctx.model.id ?? ctx.model.modelId }
      : null);
    rt.state = createState(rt.config.routing.maxRounds, own, rt.config.routing.maxAskBoss ?? 0);
    rt.baselineTools = (pi.getActiveTools?.() ?? []).filter(
      (name) => !BOSS_ONLY_TOOLS.has(name) && name !== ASK_BOSS_TOOL,
    );
    updateStatus(ctx);
  }));

  // ── Per-turn routing ──────────────────────────────────────────

  pi.on("before_agent_start", guarded("before_agent_start", async (event, ctx) => {
    if (!rt.config.enabled) return;

    // A follow-up run (review or failover retry) keeps the phase it was queued
    // for: re-classifying here would fight the loop the router just built.
    if (rt.state.phase !== "idle") {
      const role = rt.state.phase === "work" ? rt.state.worker : rt.state.boss;
      const tools = rt.state.phase === "work" ? workerToolSet() : bossToolSet();
      await switchRole(role, ctx, tools);
      updateStatus(ctx);
      return;
    }

    if (!event.prompt?.trim()) return;

    // A parked task: the boss stopped on the previous turn waiting for the
    // user. A short reply or a plain go-ahead resumes it on the worker with the
    // plan the boss already made — re-classifying would only rebuild the loop
    // that stopped. A long, unrelated prompt abandons the parked plan.
    const pending = rt.state.pendingTask;
    if (pending !== null) {
      if (isContinuation(event.prompt)) {
        const worker = resolveRole("worker", ctx);
        if (worker && (await switchRole(worker, ctx, workerToolSet()))) {
          rt.state.plan = pending;
          rt.state.askedBoss = 0;
          startWork(rt.state, worker);
          rt.retryQueued = false;
          rt.autoHandoffDone = false;
          log("continuing pending task after user reply");
          updateStatus(ctx);
          return;
        }
      }
      rt.state.pendingTask = null;
      rt.state.plan = null;
    }

    // Park the user's own model before this task switches it, so a restart
    // mid-task does not hand the worker the "user model" identity.
    if (rt.state.userModel) await saveUserModel(rt.state.userModel);

    // A new task: remember what was asked for (the review prompt needs it) and
    // start the activity ledger from scratch.
    recordTask(rt.state, event.prompt);
    rt.activity = emptyActivity();
    rt.reviewedTree = null;
    // Started here, NOT awaited: this must capture the tree before the worker
    // touches it, and it must not add latency to the turn. Scoped to nothing
    // yet (the ledger is empty), so it is the whole working tree — which is what
    // "did anything change during this task" needs as a baseline.
    const baselineCwd = typeof ctx?.cwd === "string" ? ctx.cwd : process.cwd();
    rt.treeBaseline = fingerprintTree(baselineCwd, []);

    const worker = resolveRole("worker", ctx);
    if (!worker) {
      log("no worker model available — leaving routing to pi");
      return;
    }

    const endpoints = classifyEndpoints(ctx);
    const effort = await askDecision(
      registry(ctx),
      endpoints,
      buildEffortContext(event.prompt),
      { timeoutMs: rt.config.routing.classifier.timeoutMs, cooldowns: rt.decisionCooldowns, now },
      (raw) => mapEffort(raw, rt.config.routing.minConfidence),
    );
    const verdict = effort === null
      ? { effort: "plan" as const, via: "fallback" as const }
      : { ...effort, via: "decision" as const };
    const startPhase = phaseForEffort(verdict.effort);
    log(`effort=${verdict.effort} via=${verdict.via} conf=${verdict.confidence ?? "?"} → ${startPhase}`);

    if (startPhase === "work") {
      if (!(await switchRole(worker, ctx, workerToolSet()))) return;
      startWork(rt.state, worker);
    } else {
      const boss = resolveRole("boss", ctx);
      if (!boss) {
        // No boss configured: the worker still gets the task, it just runs it
        // directly. Better than idling on the user's own model.
        if (!(await switchRole(worker, ctx, workerToolSet()))) return;
        startWork(rt.state, worker);
      } else {
        if (!(await switchRole(boss, ctx, bossToolSet()))) return;
        startPlan(rt.state, boss);
      }
    }
    rt.retryQueued = false;
    rt.autoHandoffDone = false;
    updateStatus(ctx);
    if (rt.config.ux.toast && verdict.effort === "plan") {
      ctx.ui.notify(`autorouter: 🧠 planning on ${rt.state.boss?.modelId ?? "?"}`, "info");
    }
  }));

  // ── Phase instruction, per request ───────────────────────────
  //
  // The phase can change mid-run (delegate), so the instruction is attached to
  // the request rather than to the run. Pi rebuilds the payload per request, so
  // this appends exactly once each time.

  pi.on("before_provider_request", guarded("before_provider_request", (event: any) => {
    if (!rt.config.enabled || rt.state.phase === "idle") return;
    const payload = event?.payload;
    if (!payload || !Array.isArray(payload.messages)) return;
    const index = payload.messages.findIndex((m: any) => m?.role === "system");
    if (index < 0) return;
    const instruction = phaseInstruction(rt.state);
    if (!instruction) return;
    const base = typeof payload.messages[index].content === "string" ? payload.messages[index].content : "";
    const messages = [...payload.messages];
    messages[index] = { ...messages[index], content: `${base}\n\n${instruction}` };
    return { ...payload, messages };
  }));

  // ── Read-only gate ───────────────────────────────────────────

  pi.on("tool_call", guarded("tool_call", async (event: any) => {
    if (!rt.config.enabled) return;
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
    if (!rt.config.enabled || rt.state.phase !== "work") return;
    const text = Array.isArray(event?.content)
      ? event.content.map((c: any) => (typeof c?.text === "string" ? c.text : "")).join("\n")
      : typeof event?.content === "string"
        ? event.content
        : "";
    recordToolResult(rt.state, event?.isError === true, text.slice(0, 500));
    // A FAILED write did not change anything, so it must not count as activity:
    // otherwise a worker whose only edit was rejected would look productive.
    if (event?.isError !== true) noteActivity(rt.activity, event?.toolName, event?.input);
  }));

  // ── Handoff tool ─────────────────────────────────────────────

  pi.registerTool({
    name: HANDOFF_TOOL,
    label: "Delegate to worker",
    description:
      "Hand the current task to the worker model, which has the write tools. Use it once, on its own, with a self-contained task.",
    promptSnippet: "Hand the task to the worker model (write access lives there)",
    promptGuidelines: [
      `Use ${HANDOFF_TOOL} when the work needs files changed or commands run: the boss cannot do either.`,
    ],
    // Never part of the session's baseline: the boss set adds it explicitly.
    defaultActive: false,
    parameters: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description: "Self-contained task: goal, constraints, acceptance, files, out of scope.",
        },
      },
      required: ["task"],
    } as never,
    async execute(_toolCallId: string, params: { task?: string }, _signal: unknown, _onUpdate: unknown, ctx: any) {
      try {
        const task = typeof params?.task === "string" ? params.task.trim() : "";
        if (!task) {
          return { content: [{ type: "text", text: "delegate_to_worker needs a non-empty task." }], isError: true };
        }
        if (rt.state.phase !== "plan" && rt.state.phase !== "review") {
          return { content: [{ type: "text", text: "Not in a boss phase: nothing to delegate." }], isError: true };
        }
        const worker = resolveRole("worker", ctx);
        if (!worker) {
          return {
            content: [{ type: "text", text: "No worker model is available (check the chain and its auth)." }],
            isError: true,
          };
        }
        if (!(await switchRole(worker, ctx, workerToolSet()))) {
          return {
            content: [{ type: "text", text: `Could not switch to ${worker.provider}/${worker.modelId}.` }],
            isError: true,
          };
        }
        handoffToWork(rt.state, worker, task);
        updateStatus(ctx);
        log(`handoff → ${worker.provider}/${worker.modelId} (${task.length} chars)`);
        return {
          content: [
            {
              type: "text",
              text:
                `Handed off. You are now the WORKER (${worker.provider}/${worker.modelId}) with write access. ` +
                "Implement the task above and verify it.",
            },
          ],
          details: { worker: `${worker.provider}/${worker.modelId}` },
        };
      } catch (err) {
        // A tool that throws is an uncaughtException too.
        return {
          content: [
            { type: "text", text: `delegate_to_worker failed: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    },
  } as never);

  pi.registerTool({
    name: ANSWER_TOOL,
    label: "Answer without code",
    description:
      "End a boss turn when the request needs no code change: a question, an explanation, a review, or a decision already made. State the answer in plain text, then call this.",
    promptSnippet: "Close the turn when no code change is needed",
    promptGuidelines: [
      `Use ${ANSWER_TOOL} instead of ${HANDOFF_TOOL} when the request needs no code change, so the run knows the boss is finished.`,
    ],
    defaultActive: false,
    parameters: {
      type: "object",
      properties: {
        reason: {
          type: "string",
          description: "Short reason no code change is needed (e.g. \"answered a question\").",
        },
      },
      required: [],
    } as never,
    async execute(_toolCallId: string, params: { reason?: string }, _signal: unknown, _onUpdate: unknown) {
      markAnswered(rt.state);
      log(`boss answered without code (${params?.reason ?? "no reason"})`);
      return {
        content: [{ type: "text", text: "Noted: no code change needed. Your answer above is final." }],
      };
    },
  } as never);

  pi.registerTool({
    name: ASK_TOOL,
    label: "Ask the user",
    description:
      "End the turn to ask the user something only they can answer (which environment, which design, a missing constraint). Write the question in plain text, then call this. The turn ends and the user replies.",
    promptSnippet: "Ask the user and stop, when only they can settle something",
    promptGuidelines: [
      `Use ${ASK_TOOL} instead of guessing: a question handed to the worker is a question nobody answers.`,
    ],
    defaultActive: false,
    parameters: {
      type: "object",
      properties: {},
      required: [],
    } as never,
    async execute() {
      markAskedUser(rt.state);
      log("boss asked the user — waiting for an answer, not handing off");
      return {
        content: [{ type: "text", text: "Noted: your question is now with the user. The turn ends here." }],
      };
    },
  } as never);

  pi.registerTool({
    name: ASK_BOSS_TOOL,
    label: "Ask the boss",
    description:
      "Ask the boss model to decide something you should not settle alone: an ambiguity, a risky design choice, a missing constraint. It answers and you continue. Bounded per task; do not use it for progress reports.",
    promptSnippet: "Ask the boss to decide something before you proceed",
    promptGuidelines: [
      `Use ${ASK_BOSS_TOOL} for a decision that changes the work and that the task does not settle, not for status updates.`,
    ],
    defaultActive: false,
    parameters: {
      type: "object",
      properties: {
        question: {
          type: "string",
          description: "Self-contained question: the context, the options, and what you already tried.",
        },
      },
      required: ["question"],
    } as never,
    async execute(_toolCallId: string, params: { question?: string }, _signal: unknown, _onUpdate: unknown, ctx: any) {
      try {
        const question = typeof params?.question === "string" ? params.question.trim() : "";
        if (!question) {
          return { content: [{ type: "text", text: "ask_boss needs a non-empty question." }], isError: true };
        }
        if (rt.state.phase !== "work") {
          return { content: [{ type: "text", text: "Not in the worker phase: nothing to ask." }], isError: true };
        }
        if (rt.state.askedBoss >= rt.state.maxAskBoss) {
          return {
            content: [
              {
                type: "text",
                text: `No boss questions left this task (${rt.state.maxAskBoss}). Decide yourself and say what you chose.`,
              },
            ],
          };
        }
        const boss = resolveRole("boss", ctx);
        if (!boss) {
          return {
            content: [{ type: "text", text: "No boss model is available (check the chain and its auth)." }],
            isError: true,
          };
        }
        if (!(await switchRole(boss, ctx, bossToolSet()))) {
          return {
            content: [{ type: "text", text: `Could not switch to ${boss.provider}/${boss.modelId}.` }],
            isError: true,
          };
        }
        if (!startBossQuestion(rt.state, boss, question)) {
          return { content: [{ type: "text", text: "Could not raise the question; decide yourself." }], isError: true };
        }
        updateStatus(ctx);
        log(`worker question → ${boss.provider}/${boss.modelId} (${question.length} chars)`);
        return {
          content: [
            {
              type: "text",
              text: `Question sent to the boss (${boss.provider}/${boss.modelId}). Its answer comes back as your corrected task.`,
            },
          ],
          details: { boss: `${boss.provider}/${boss.modelId}` },
        };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `ask_boss failed: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    },
  } as never);

  // ── End of run: review on failure, restore when done ─────────

  pi.on("agent_end", guarded("agent_end", async (event: any, ctx) => {
    if (!rt.config.enabled) return;

    // A provider error on the role model: cool it down, try the next in the
    // same chain once. The task continues where it stopped.
    const failure = lastAssistantError((event as any).messages ?? []);
    if (failure) {
      // The session outgrew the model's window: benching the model would be wrong
      // (nothing is broken) and no fallback is guaranteed to fit. Say what to do.
      if (isContextOverflow(failure.message)) {
        await finishTask(ctx);
        ctx.ui.notify(
          "autorouter: the session is too long for this model — run /compact or start a new session",
          "warning",
        );
        return;
      }
      const role = rt.state.phase === "work" ? "worker" : "boss";
      const current = rt.state.phase === "work" ? rt.state.worker : rt.state.boss;
      const code = detectFailoverError(failure.message);
      if (current && code) {
        markFailed(rt.cooldowns, current.provider, current.modelId, now(), code);
        log(`${role} ${current.provider}/${current.modelId} failed (${code}) — cooling down`);
        const replacement = nextRole(role, current.modelId, ctx);
        if (replacement && !rt.retryQueued) {
          rt.retryQueued = true;
          const tools = role === "worker" ? workerToolSet() : bossToolSet();
          if (await switchRole(replacement, ctx, tools)) {
            if (role === "worker") rt.state.worker = replacement;
            else rt.state.boss = replacement;
            updateStatus(ctx);
            pi.sendMessage(
              {
                customType: "autorouter-retry",
                content: `The previous model failed (${code}). Continue the same task on this one.`,
                display: false,
              },
              { deliverAs: "followUp", triggerTurn: true },
            );
            return;
          }
        }
      }
      // No replacement: report and stop cleanly rather than loop.
      await finishTask(ctx);
      if (rt.config.ux.toast) {
        ctx.ui.notify(`autorouter: task stopped — ${failure.message.slice(0, 120)}`, "warning");
      }
      return;
    }

    if (rt.state.phase === "work" && needsReview(rt.state)) {
      const boss = resolveRole("boss", ctx, rt.state.boss ? modelKey(rt.state.boss.provider, rt.state.boss.modelId) : undefined)
        ?? resolveRole("boss", ctx);
      if (boss && (await switchRole(boss, ctx, bossToolSet()))) {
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
            // The explicit tool settles it; otherwise ask.
            const verdict = await askDecision(
              registry(ctx),
              classifyEndpoints(ctx),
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
      if (worker && (await switchRole(worker, ctx, workerToolSet()))) {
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

    // ── Review the changes (no failure involved) ────────────────
    //
    // A clean worker run used to end the task unseen, which misses the most
    // expensive failure there is: work that completed without an error and is
    // still wrong. The decision model answers one yes/no question about the
    // changes; a worker that changed NOTHING is reviewed without asking, since
    // no model can be consulted about work that does not exist.
    if (rt.state.phase === "work" && rt.state.rounds < rt.state.maxRounds) {
      const cwd = typeof ctx?.cwd === "string" ? ctx.cwd : process.cwd();
      const currentTree = await fingerprintTree(cwd, []);
      const baseline = (await rt.treeBaseline) ?? null;
      // Only meaningful when we could read the tree at all.
      const treeChanged = currentTree !== null && baseline !== null && currentTree !== baseline;
      const decision = reviewPolicy({
        edited: rt.activity.files.length > 0,
        commandsOnly: rt.activity.files.length === 0 && hasActivity(rt.activity),
        treeChanged,
        complex: rt.state.boss !== null,
        filesTouched: rt.activity.files.length,
        simpleMinFiles: rt.config.routing.review?.simpleMinFiles ?? 0,
        onComplex: rt.config.routing.review?.onComplex ?? true,
        alreadyReviewed: rt.reviewedTree !== null && rt.reviewedTree === currentTree,
      });
      if (decision !== "skip") {
        const { summary: changeSummary, changed } = await collectChanges(ctx, rt.activity);
        // Commands alone with nothing in git: a commit moved HEAD, no byte on disk
        // changed. The fingerprint cannot see that; the empty diff settles it.
        const commandsOnlyNoChange = rt.activity.files.length === 0 && hasActivity(rt.activity) && !changed;
        let wanted = decision === "review-now" && !commandsOnlyNoChange;
        if (commandsOnlyNoChange) log("commands changed no content — nothing to review");
        if (!commandsOnlyNoChange) {
          if (decision === "ask-model") {
            const verdict = await askDecision(
              registry(ctx),
              classifyEndpoints(ctx),
              buildReviewContext(rt.state.task ?? "", rt.state.plan ?? "", changeSummary),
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
          } else {
            log("worker changed nothing — reviewing");
          }
        }
        if (wanted) {
          const boss = resolveRole("boss", ctx);
          if (boss && (await switchRole(boss, ctx, bossToolSet())) && startChangeReview(rt.state, boss, changeSummary)) {
            // Remember WHICH tree was reviewed, so an unchanged diff is never
            // sent to the boss a second time.
            rt.reviewedTree = currentTree;
            updateStatus(ctx);
            pi.sendMessage(
              {
                customType: "autorouter-change-review",
                content:
                  "The worker finished without an error. Review the changes before this task is accepted, " +
                  "then delegate a corrected task or close the turn with answer_here.",
                display: false,
              },
              { deliverAs: "followUp", triggerTurn: true },
            );
            if (rt.config.ux.toast) ctx.ui.notify("autorouter: 🧐 boss reviewing the changes", "info");
            return;
          }
        }
      }
    }

    // Plan without a delegation, a finished review, a healthy worker: done.
    await finishTask(ctx);
  }));

  // ── Commands ─────────────────────────────────────────────────

  const saveAndApply = async (ctx: any): Promise<void> => {
    if (rt.configPath) await saveConfig(rt.config, rt.configPath).catch(() => undefined);
    rt.statusBar = rt.config.ux.statusBar;
    rt.log = rt.config.ux.log;
    updateStatus(ctx);
  };

  /**
   * `/autorouter` — the configuration menu, the equivalent of `/router config`.
   * The catalog is read before opening: the component never awaits.
   */
  async function openMenu(ctx: any): Promise<void> {
    if (ctx.mode !== "tui") {
      ctx.ui.notify(
        "autorouter: the configuration menu needs the TUI. Use /autorouter status, on, off, boss <p/m>, worker <p/m>.",
        "info",
      );
      return;
    }
    const reg = registry(ctx);
    const available: RegistryModel[] = (() => {
      try {
        return [...(reg?.getAvailable?.() ?? reg?.getAll?.() ?? [])];
      } catch {
        return [];
      }
    })();
    // The alias is not a catalog model, so it is offered explicitly — otherwise
    // `pi/defaultModel` could be typed but never picked.
    const models: RegistryModel[] = [
      { provider: PI_DEFAULT.provider, id: PI_DEFAULT.model },
      ...available,
    ];
    const classifiers: ClassifierModel[] = await (async () => {
      try {
        if (typeof reg?.getAvailableOfType === "function") {
          return [...(await reg.getAvailableOfType("classifier"))] as ClassifierModel[];
        }
        return [...(reg?.getModelsOfType?.("classifier") ?? [])] as ClassifierModel[];
      } catch {
        return [];
      }
    })();

    const saved = await ctx.ui.custom<AutoConfig | null>(
      (tui: any, theme: any, keybindings: any, done: (v: AutoConfig | null) => void) =>
        createConfigMenu({
          config: rt.config,
          models,
          classifiers,
          theme,
          tui,
          keybindings,
          onSave: (config) => done(config),
          onCancel: () => done(null),
        }),
    );
    if (!saved) return;
    rt.config = saved;
    rt.statusBar = saved.ux.statusBar;
    rt.log = saved.ux.log;
    if (rt.configPath) await saveConfig(saved, rt.configPath).catch(() => undefined);
    updateStatus(ctx);
    ctx.ui.notify(`autorouter: configuration saved to ${rt.configPath}`, "info");
    const shared = sharedModels(saved);
    if (shared.length > 0) {
      ctx.ui.notify(
        `autorouter: ⚠ shared boss/worker model: ${shared.join(", ")} — that model writes as the worker`,
        "warning",
      );
    }
  }

  pi.registerCommand("autorouter", {
    description: "autorouter: configuration menu (no args), status, on/off, boss/model, worker/model",
    getArgumentCompletions: (prefix: string) => {
      const cmds = ["config", "status", "on", "off", "boss", "worker"].filter((c) => c.startsWith(prefix.trim()));
      return cmds.length ? cmds.map((c) => ({ value: c, label: c })) : null;
    },
    handler: async (args: string, ctx: any) => {
      const raw = args.trim();
      const [cmd, ...rest] = raw.split(/\s+/);
      const arg = (cmd ?? "").toLowerCase();

      if (!arg || arg === "config" || arg === "menu") {
        await openMenu(ctx);
        return;
      }
      if (arg === "status") {
        const boss = rt.config.boss.models.map((m) => `${m.provider}/${m.model}`).join(", ") || "(none)";
        const worker = rt.config.worker.models.map((m) => `${m.provider}/${m.model}`).join(", ") || "(none)";
        const shared = sharedModels(rt.config);
        ctx.ui.notify(
          `autorouter: ${rt.config.enabled ? "on" : "off"} · boss: ${boss} · worker: ${worker}\n${describeState(rt.state)}` +
            (shared.length > 0
              ? `\n⚠ shared boss/worker model: ${shared.join(", ")} — that model writes as the worker`
              : ""),
          shared.length > 0 ? "warning" : "info",
        );
        return;
      }
      if (arg === "on" || arg === "off") {
        rt.config.enabled = arg === "on";
        if (!rt.config.enabled) await finishTask(ctx);
        await saveAndApply(ctx);
        ctx.ui.notify(`autorouter: ${rt.config.enabled ? "on" : "off"}`, "info");
        return;
      }
      if (arg === "boss" || arg === "worker") {
        const ref = rest[0] ?? "";
        const [provider, ...modelParts] = ref.split("/");
        const model = modelParts.join("/");
        if (!provider || !model) {
          ctx.ui.notify(`autorouter: usage /autorouter ${arg} <provider/model>`, "warning");
          return;
        }
        const entry = { provider, model, priority: 1 };
        const models = rt.config[arg].models.filter((m) => m.provider !== provider || m.model !== model);
        rt.config[arg].models = [entry, ...models.map((m, i) => ({ ...m, priority: i + 2 }))];
        await saveAndApply(ctx);
        ctx.ui.notify(`autorouter: ${arg} chain starts with ${provider}/${model}`, "info");
        return;
      }
      ctx.ui.notify("autorouter: usage /autorouter [status|on|off|boss <p/m>|worker <p/m>]", "info");
    },
  });
}

