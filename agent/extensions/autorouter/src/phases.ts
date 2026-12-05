/**
 * autorouter — phase state machine (pure, no pi imports).
 *
 * The router is one session with two roles, so the phase is the only piece of
 * state that decides: which model runs, which tools are declared, and which
 * instruction is appended to the system prompt. Keeping it pure is what makes
 * the transitions testable without a host.
 */

import type { Effort, Phase, RoleModel } from "./types.js";

export interface AutoState {
  phase: Phase;
  /** The model the session was on before autorouter touched it. */
  userModel: RoleModel | null;
  boss: RoleModel | null;
  worker: RoleModel | null;
  /** Completed worker → review cycles this task. */
  rounds: number;
  maxRounds: number;
  /** True when the worker's last tool result was an error. */
  failedInWork: boolean;
  lastError: string | null;
  /** The task the boss handed to the worker, when it delegated. */
  plan: string | null;
  /**
   * The boss deliberately answered instead of delegating (it called
   * `answer_here`). Distinguishes "this needed no code" from "the boss forgot
   * to hand the work over", which the end-of-run handoff acts on.
   */
  answered: boolean;
}

export const createState = (maxRounds: number, userModel: RoleModel | null = null): AutoState => ({
  phase: "idle",
  userModel,
  boss: null,
  worker: null,
  rounds: 0,
  maxRounds: Math.max(1, Math.floor(maxRounds)),
  failedInWork: false,
  lastError: null,
  plan: null,
  answered: false,
});

/** The boss plans first: the classifier asked for it, or it was unsure. */
export const startPlan = (s: AutoState, boss: RoleModel): void => {
  s.phase = "plan";
  s.boss = boss;
  s.plan = null;
  s.answered = false;
};

/** The worker runs the turn directly (simple task). */
export const startWork = (s: AutoState, worker: RoleModel): void => {
  s.phase = "work";
  s.worker = worker;
  s.failedInWork = false;
  s.lastError = null;
  s.answered = false;
};

/**
 * Boss → worker. Allowed from a plan and from a review (the retry). Returns
 * false when the current phase never delegates.
 */
export const handoffToWork = (s: AutoState, worker: RoleModel, task?: string): boolean => {
  if (s.phase !== "plan" && s.phase !== "review") return false;
  if (task !== undefined) s.plan = task;
  startWork(s, worker);
  return true;
};

/**
 * Worker → boss after a failure. One review per failed worker run, capped by
 * `maxRounds` so a boss that keeps re-delegating cannot loop the session.
 */
export const startReview = (s: AutoState, boss: RoleModel): boolean => {
  if (s.phase !== "work" || !s.failedInWork) return false;
  if (s.rounds >= s.maxRounds) return false;
  s.rounds += 1;
  s.phase = "review";
  s.boss = boss;
  s.failedInWork = false;
  s.answered = false;
  return true;
};

/** The boss decided the request needs no code change (it called answer_here). */
export const markAnswered = (s: AutoState): void => {
  s.answered = true;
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

/** Should the run hand back to the boss for a review? */
export const needsReview = (s: AutoState): boolean =>
  s.phase === "work" && s.failedInWork && s.rounds < s.maxRounds;

/** Boss phases are read-only and may delegate. */
export const isBossPhase = (s: AutoState): boolean => s.phase === "plan" || s.phase === "review";

/** The run is over: back to the user's own model and tool set. */
export const finish = (s: AutoState): void => {
  s.phase = "idle";
  s.failedInWork = false;
  s.lastError = null;
};

/** Which role a turn starts on, from the classifier's verdict. */
export const phaseForEffort = (effort: Effort): Phase => (effort === "direct" ? "work" : "plan");
