/**
 * autorouter — virtual-model routing policy (pure, no pi imports).
 *
 * The model a session runs on is now chosen per request by the virtual model
 * `autorouter/auto`. This module holds the decisions that need no host: which
 * role drives a phase, what the branch-stored state looks like, and when a
 * fresh session must take the branch's word for its phase.
 */

import type { AutoState } from "./phases.js";
import type { Phase, RoleModel } from "./types.js";

/** The small JSON state pi stores on the session branch. */
export interface RouteState {
  phase: Phase;
  worker: RoleModel | null;
  boss: RoleModel | null;
  task: string | null;
  plan: string | null;
  rounds: number;
  /** Optional for snapshots written before the ask_boss counter was added. */
  askedBoss?: number;
}

/** Which role drives a request in this phase. */
export const roleForPhase = (phase: Phase): "worker" | "boss" =>
  phase === "plan" || phase === "review" || phase === "answer" ? "boss" : "worker";

const sameModel = (a: RoleModel | null, b: RoleModel | null | undefined): boolean =>
  !a && !b ? true : !!a && !!b && a.provider === b.provider && a.modelId === b.modelId &&
    a.thinkingLevel === b.thinkingLevel;

const sameText = (a: string | null, b: string | null | undefined): boolean => (a ?? null) === (b ?? null);

/** The branch-stored snapshot of a live state. */
export const toRouteState = (state: AutoState): RouteState => ({
  phase: state.phase,
  worker: state.worker,
  boss: state.boss,
  task: state.task,
  plan: state.plan,
  rounds: state.rounds,
  askedBoss: state.askedBoss,
});

/** Field-by-field equality, so a new object is returned only when something moved. */
export function sameRouteState(a: RouteState, b: RouteState | undefined | null): boolean {
  if (!b || typeof b !== "object") return false;
  return (
    a.phase === b.phase &&
    a.rounds === b.rounds &&
    (a.askedBoss ?? 0) === (b.askedBoss ?? 0) &&
    sameText(a.task, b.task) &&
    sameText(a.plan, b.plan) &&
    sameModel(a.worker, b.worker) &&
    sameModel(a.boss, b.boss)
  );
}

/**
 * A restart or a compaction can leave the live phase idle while the session
 * branch still remembers a task in flight. Take the branch's word for it,
 * before routing decides anything from the phase.
 *
 * Returns whether the state was adopted.
 */
export function rehydrate(state: AutoState, saved: RouteState | undefined | null): boolean {
  if (!saved || typeof saved !== "object") return false;
  if (state.phase !== "idle") return false;
  if (saved.phase === undefined || saved.phase === "idle") return false;
  if (!saved.worker && !saved.boss) return false;
  state.phase = saved.phase;
  state.worker = saved.worker ?? null;
  state.boss = saved.boss ?? null;
  state.task = saved.task ?? null;
  state.plan = saved.plan ?? null;
  state.rounds = typeof saved.rounds === "number" ? saved.rounds : 0;
  state.askedBoss = typeof saved.askedBoss === "number" ? saved.askedBoss : 0;
  return true;
}
