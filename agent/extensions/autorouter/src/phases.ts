/**
 * autorouter — phase state machine (pure, no pi imports).
 *
 * The router is one session with two roles, so the phase is the only piece of
 * state that decides: which model runs, which tools are declared, and which
 * instruction is appended to the system prompt. Keeping it pure is what makes
 * the transitions testable without a host.
 */

import type { Effort, Phase, RoleModel } from "./types.js";
import type { EffortVerdict } from "./accuracy.js";

/** Why the boss is reviewing: a failed worker run, the changes it made, the
 * worker's question, or a worker that reports its checks did not run. */
export type ReviewReason = "failure" | "changes" | "question" | "partial";

/**
 * What a worker says it could not verify.
 *
 * A run that could not execute its checks is not a clean run: reporting it as
 * one sends the boss to read a diff while the real gap is that nothing proves
 * the diff works.
 */
export interface PartialReport {
  /** One line: what blocked the checks. */
  reason: string;
  /** The exact commands or checks that did not run. */
  unverified: string[];
}

/** One numbered step of a plan or a delegated task. */
export interface Step {
  n: number;
  text: string;
}

export interface AutoState {
  phase: Phase;
  /** The model the session was on before autorouter touched it. */
  userModel: RoleModel | null;
  boss: RoleModel | null;
  worker: RoleModel | null;
  /** Completed worker → review cycles this task. */
  rounds: number;
  maxRounds: number;
  /** Boss questions the worker has asked this task, and the cap for the task. */
  askedBoss: number;
  maxAskBoss: number;
  /** A change review was rejected and the boss delegated a correction. */
  correctionPending: boolean;
  /** True when the worker's last tool result was an error. */
  failedInWork: boolean;
  lastError: string | null;
  /** The user's own request for this task, as written. */
  task: string | null;
  /** The task the boss handed to the worker, when it delegated. */
  plan: string | null;
  /**
   * The task a boss left waiting on the user. Set when the boss stopped to ask
   * something; the next user reply resumes this task instead of starting a new
   * one. Cleared when any phase begins and when the run ends.
   */
  pendingTask: string | null;
  /**
   * The boss deliberately answered instead of delegating (it called
   * `answer_here`). Distinguishes "this needed no code" from "the boss forgot
   * to hand the work over", which the end-of-run handoff acts on.
   */
  answered: boolean;
  /**
   * The boss is waiting for the user (it called `ask_user`). Same effect as
   * `answered` for the automatic handoff — a question must never be handed to
   * the worker — but kept apart because the two mean different things.
   */
  askedUser: boolean;
  /** Set while a boss review is running; null in every other phase. */
  reviewReason: ReviewReason | null;
  /** Rendered change summary handed to a `changes` review, when one was taken. */
  changeSummary: string | null;
  /** The worker's question handed to a `question` boss turn, when one was taken. */
  bossQuestion: string | null;
  /**
   * A reviewer chain is configured but gave nothing usable, so the review was
   * skipped. The boss is never substituted and no verdict is invented: the user
   * is told the changes went unreviewed instead of being told they passed.
   */
  reviewSkipped: boolean;
  /** The worker's own report that its checks did not run, or null. */
  partial: PartialReport | null;
  /**
   * The effort verdict this task started with, so the router can tell afterwards
   * whether a `direct` held up. Null before the first verdict.
   */
  startedEffort: EffortVerdict | null;
  /**
   * The worker chain was already escalated once for this task because the worker
   * produced nothing. Bounds the escalation so a dead chain cannot make the
   * router re-run the same task for every model in it.
   */
  workerEscalated: boolean;
  /**
   * The numbered steps of the plan (or the delegated task). Empty for a task
   * with no numbering — then there is nothing to track and nobody was told to
   * mark anything.
   */
  steps: Step[];
  /** Step numbers the worker reported done this task, in the order reported. */
  doneSteps: number[];
}

/**
 * A configuration number that is not a number must not disable the cap it
 * controls: `rounds >= NaN` is always false, so a typo in `config.json` turned
 * `maxRounds` into "unbounded". Anything unusable falls back to the default.
 */
const count = (value: unknown, min: number, fallback: number): number => {
  const n = typeof value === "number" ? Math.floor(value) : Number.NaN;
  return Number.isFinite(n) ? Math.max(min, n) : fallback;
};

export const createState = (
  maxRounds: number,
  userModel: RoleModel | null = null,
  maxAskBoss = 0,
): AutoState => ({
  phase: "idle",
  userModel,
  boss: null,
  worker: null,
  rounds: 0,
  maxRounds: count(maxRounds, 1, 2),
  askedBoss: 0,
  maxAskBoss: count(maxAskBoss, 0, 0),
  correctionPending: false,
  failedInWork: false,
  lastError: null,
  task: null,
  plan: null,
  pendingTask: null,
  answered: false,
  askedUser: false,
  reviewReason: null,
  reviewSkipped: false,
  partial: null,
  startedEffort: null,
  workerEscalated: false,
  changeSummary: null,
  bossQuestion: null,
  steps: [],
  doneSteps: [],
});

/** Strip the markdown a plan usually carries, so a step reads as a sentence. */
const cleanStepText = (text: string): string =>
  text
    .replace(/\*{1,2}([^*]+)\*{1,2}/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();

/** A numbered line: "1. …" or "2) …", with any indentation. */
const STEP_LINE = /^\s*(\d{1,3})[.)]\s+(.+?)\s*$/;

/**
 * The numbered steps of a plan or a delegated task.
 *
 * A "Plan:" header is tolerated but not required: the numbering is the signal.
 * A repeated number keeps the last text, and the result is sorted. Empty when
 * the text has no numbering at all — a free-text task has no steps to track.
 */
export function parseSteps(text: string | null | undefined): Step[] {
  if (!text) return [];
  const byNumber = new Map<number, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = STEP_LINE.exec(line);
    if (!match) continue;
    const cleaned = cleanStepText(match[2]!);
    if (cleaned) byNumber.set(Number(match[1]), cleaned);
  }
  return [...byNumber.entries()]
    .map(([n, text]) => ({ n, text }))
    .sort((a, b) => a.n - b.n);
}

/** `[DONE:1]`, `[done:2]`, `[DONE 3]` — how a worker reports a finished step. */
const DONE_MARKER = /\[done[:\s]+\s*(\d{1,3})\s*\]/gi;

/**
 * Mark the steps a worker says it finished. Only numbers the plan actually has
 * count, so a stray marker cannot invent step seven, and already-marked numbers
 * are not returned twice. Returns the newly marked numbers.
 */
export function recordDoneSteps(s: AutoState, text: string | null | undefined): number[] {
  if (!text || s.steps.length === 0) return [];
  const known = new Set(s.steps.map((step) => step.n));
  const done = new Set(s.doneSteps);
  const marked: number[] = [];
  for (const match of text.matchAll(DONE_MARKER)) {
    const n = Number(match[1]);
    if (!known.has(n) || done.has(n)) continue;
    done.add(n);
    marked.push(n);
  }
  if (marked.length > 0) s.doneSteps = [...s.doneSteps, ...marked];
  return marked;
}

/** How much of the plan the worker says it finished. */
export const stepsProgress = (s: AutoState): { done: number; total: number } => ({
  done: s.doneSteps.length,
  total: s.steps.length,
});

/** The steps the plan has and the worker has not marked. */
export const unfinishedSteps = (s: AutoState): Step[] =>
  s.steps.filter((step) => !s.doneSteps.includes(step.n));

/** Attach a plan — or none — and parse its steps in the same move. */
const setPlan = (s: AutoState, plan: string | null): void => {
  s.plan = plan;
  s.steps = parseSteps(plan);
  s.doneSteps = [];
};

/** The boss plans first: the classifier asked for it, or it was unsure. */
export const startPlan = (s: AutoState, boss: RoleModel): void => {
  s.phase = "plan";
  s.boss = boss;
  setPlan(s, null);
  s.pendingTask = null;
  s.answered = false;
  s.askedUser = false;
  s.reviewReason = null;
  s.changeSummary = null;
  s.bossQuestion = null;
};

/**
 * The boss answers instead of planning: the classifier decided nothing has to be
 * executed. It reads what it needs and closes with `answer_here`; a plain reply
 * also ends the turn, because there is no work to hand over.
 */
export const startAnswer = (s: AutoState, boss: RoleModel): void => {
  s.phase = "answer";
  s.boss = boss;
  setPlan(s, null);
  s.pendingTask = null;
  s.answered = false;
  s.askedUser = false;
  s.reviewReason = null;
  s.changeSummary = null;
  s.bossQuestion = null;
};

/** The worker runs the turn directly (simple task). */
export const startWork = (s: AutoState, worker: RoleModel): void => {
  s.phase = "work";
  s.worker = worker;
  // The plan may have just been attached (a handoff): parse its steps here, at
  // the one place the worker starts, so the two paths cannot drift.
  setPlan(s, s.plan);
  s.pendingTask = null;
  s.bossQuestion = null;
  s.failedInWork = false;
  s.lastError = null;
  s.answered = false;
  s.askedUser = false;
  s.reviewReason = null;
  s.changeSummary = null;
  // A report belongs to the run that made it. Leaving it set would tell the next
  // worker turn not to report again, and would force every later review to look
  // at a gap that the correction may well have closed.
  s.partial = null;
};

/** Remember the user's request, for the review prompt later in the task. */
export const recordTask = (s: AutoState, task: string): void => {
  s.task = task.trim() || null;
  // A new task gets a fresh question budget and no plan: leaving the previous
  // task's plan behind would show its steps to this task's review.
  s.askedBoss = 0;
  s.rounds = 0;
  // A correction belongs to the task that asked for it. Leaving the flag set
  // after the task ended made the NEXT task abort with "correction made no
  // verifiable progress" whenever it legitimately changed nothing.
  s.correctionPending = false;
  setPlan(s, null);
};

/**
 * Boss → worker. Allowed from a plan, an answer and a review (the retry).
 *
 * The answer phase is included on purpose: if the classifier decided nothing has
 * to be executed and the boss finds that something does, it must be able to hand
 * the work over rather than ask the user to repeat themselves. Returns false when
 * the current phase never delegates.
 */
export const handoffToWork = (s: AutoState, worker: RoleModel, task?: string): boolean => {
  if (s.phase !== "plan" && s.phase !== "review" && s.phase !== "answer") return false;
  const isCorrection = s.phase === "review" && s.reviewReason === "changes";
  if (task !== undefined) setPlan(s, task);
  startWork(s, worker);
  s.correctionPending = isCorrection;
  return true;
};

/**
 * The boss is waiting for the user: keep the task OPEN instead of closing it.
 *
 * `finish()` here threw the plan away and made the next user message start a
 * brand-new task — classify again, plan again, narrate again, stop again. The
 * task is not over, so only the phase returns to idle; the task is parked for
 * the next reply.
 */
export const awaitUser = (s: AutoState, task: string): void => {
  s.phase = "idle";
  s.pendingTask = task;
};

/** Shared entry into a review, so the round cap is enforced in one place. */
const enterReview = (s: AutoState, boss: RoleModel, reason: ReviewReason): boolean => {
  if (s.rounds >= s.maxRounds) return false;
  s.rounds += 1;
  s.phase = "review";
  s.boss = boss;
  s.reviewReason = reason;
  s.failedInWork = false;
  s.answered = false;
  s.askedUser = false;
  s.bossQuestion = null;
  return true;
};

/**
 * Worker → boss after a failure. One review per failed worker run, capped by
 * `maxRounds` so a boss that keeps re-delegating cannot loop the session.
 */
export const startReview = (s: AutoState, boss: RoleModel): boolean => {
  if (s.phase !== "work" || !s.failedInWork) return false;
  const ok = enterReview(s, boss, "failure");
  if (ok) s.changeSummary = null;
  return ok;
};

/**
 * Worker → boss because the changes warrant it, with no failure involved: the
 * decision model asked for the review, or the worker changed nothing at all
 * and that silence needs looking at.
 */
export const startChangeReview = (s: AutoState, boss: RoleModel, summary: string | null): boolean => {
  if (s.phase !== "work") return false;
  const ok = enterReview(s, boss, "changes");
  if (ok) s.changeSummary = summary;
  return ok;
};

/**
 * Worker → boss mid-task: the worker reached a decision it should not make
 * alone. Capped by `maxAskBoss`, so a cheap worker cannot outsource its thinking
 * to the expensive one; once the budget is spent it must decide.
 */
export const startBossQuestion = (s: AutoState, boss: RoleModel, question: string): boolean => {
  if (s.phase !== "work") return false;
  if (s.askedBoss >= s.maxAskBoss) return false;
  s.askedBoss += 1;
  s.phase = "review";
  s.boss = boss;
  s.reviewReason = "question";
  s.bossQuestion = question;
  s.failedInWork = false;
  s.answered = false;
  s.askedUser = false;
  return true;
};

/**
 * Worker → boss because the worker says its work is unverified.
 *
 * Not a failure: the work may be complete and the checks simply could not run.
 * The boss has to see the gap, because "the diff looks right" is exactly the
 * judgement that hides a missing test run. Counted like any other review, so it
 * is bounded by `maxRounds`.
 */
export const startPartialReview = (
  s: AutoState,
  boss: RoleModel,
  report: PartialReport,
  summary: string | null = null,
): boolean => {
  if (s.phase !== "work") return false;
  const ok = enterReview(s, boss, "partial");
  if (ok) {
    s.partial = report;
    s.changeSummary = summary;
  }
  return ok;
};

/** The worker said it could not verify its work. */
export const recordPartial = (s: AutoState, report: PartialReport): void => {
  s.partial = report;
};

/** The boss decided the request needs no code change (it called answer_here). */
export const markAnswered = (s: AutoState): void => {
  s.answered = true;
};

/** The boss needs something only the user can provide (it called ask_user). */
export const markAskedUser = (s: AutoState): void => {
  s.askedUser = true;
};

/**
 * Record the outcome of a tool call. A later success clears the flag: what
 * matters is whether the worker ended stuck, not that it stumbled once.
 */
export const recordToolResult = (s: AutoState, isError: boolean, errorText?: string): void => {
  if (s.phase !== "work") return;
  s.failedInWork = isError;
  if (isError) s.lastError = errorText ?? "tool error";
};

/** A rejected correction with no verifiable tree change must not be accepted. */
export const correctionIsUnresolved = (
  s: AutoState,
  currentTree: string | null,
  reviewedTree: string | null,
): boolean =>
  s.correctionPending && (currentTree === null || reviewedTree === null || currentTree === reviewedTree);

/** Should the run hand back to the boss for a review? */
export const needsReview = (s: AutoState): boolean =>
  s.phase === "work" && s.failedInWork && s.rounds < s.maxRounds;

/** Boss phases are read-only and may delegate. */
export const isBossPhase = (s: AutoState): boolean =>
  s.phase === "plan" || s.phase === "review" || s.phase === "answer";
/** The run is over: back to the user's own model and tool set. */
export const finish = (s: AutoState): void => {
  s.phase = "idle";
  s.pendingTask = null;
  s.correctionPending = false;
  s.failedInWork = false;
  s.lastError = null;
  s.reviewReason = null;
  s.reviewSkipped = false;
  s.partial = null;
  s.startedEffort = null;
  s.workerEscalated = false;
  s.changeSummary = null;
  s.bossQuestion = null;
};

/** Which role a turn starts on, from the classifier's verdict. */
export const phaseForEffort = (effort: Effort): Phase =>
  effort === "direct" ? "work" : effort === "answer" ? "answer" : "plan";
