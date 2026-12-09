/**
 * autorouter — status-bar label (pure).
 *
 * One badge answers: who is working, on which model, and how many review
 * rounds are left. Rendering only; no state changes.
 */

import type { AutoState } from "./phases.js";
import { stepsProgress } from "./phases.js";

/**
 * `provider/model`, the way the footer names the model when the router is idle.
 *
 * Only the model id used to be shown, which read well until a chain held the same
 * model under two providers — `minimax-m4` exists on both `opencode-go` and
 * `minimax`, and a failover between them was invisible in the label.
 */
const REF = (model: { provider: string; modelId: string }): string => `${model.provider}/${model.modelId}`;

/** `undefined` means "clear the status slot" (autorouter is idle). */
export function statusLabel(state: AutoState, enabled: boolean): string | undefined {
  if (!enabled && state.phase === "idle") return undefined;
  switch (state.phase) {
    case "idle":
      return undefined;
    case "plan":
      return `[🧠 plan · ${state.boss ? REF(state.boss) : "?"}]`;
    case "answer":
      return `[💬 answer · ${state.boss ? REF(state.boss) : "?"}]`;
    case "review":
      return `[🧐 review · ${state.boss ? REF(state.boss) : "?"} · ${state.rounds}/${state.maxRounds}]`;
    case "work": {
      const total = state.steps.length;
      // Only when the task has steps: a direct task has nothing to count.
      const steps = total > 0 ? ` · ${state.doneSteps.length}/${total}` : "";
      return `[🦾 work · ${state.worker ? REF(state.worker) : "?"}${steps}${state.partial ? " · unverified" : ""}]`;
    }
  }
}

/** Human-readable one-liner for commands and toasts. */
export function describeState(state: AutoState): string {
  const boss = state.boss ? `${state.boss.provider}/${state.boss.modelId}` : "(none)";
  const worker = state.worker ? `${state.worker.provider}/${state.worker.modelId}` : "(none)";
  const questions = state.maxAskBoss > 0 ? `${state.askedBoss}/${state.maxAskBoss}` : "disabled";
  const skipped = state.reviewSkipped ? " review=skipped(reviewer unavailable)" : "";
  // Only for a planned task: a direct one has no steps, and `steps=0/0` would be
  // noise. This is the only place the worker's marks are visible without the log.
  const { done, total } = stepsProgress(state);
  const steps = total > 0 ? ` steps=${done}/${total}` : "";
  return `phase=${state.phase} boss=${boss} worker=${worker} rounds=${state.rounds}/${state.maxRounds}` +
    ` ask_boss=${questions} automatic_reviews=${state.rounds}${steps}${skipped}`;
}
