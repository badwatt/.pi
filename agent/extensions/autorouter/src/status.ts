/**
 * autorouter — status-bar label (pure).
 *
 * One badge answers: who is working, on which model, and how many review
 * rounds are left. Rendering only; no state changes.
 */

import type { AutoState } from "./phases.js";

const SHORT = (id: string): string => id.split("/").pop() ?? id;

/** `undefined` means "clear the status slot" (autorouter is idle). */
export function statusLabel(state: AutoState, enabled: boolean): string | undefined {
  if (!enabled && state.phase === "idle") return undefined;
  switch (state.phase) {
    case "idle":
      return undefined;
    case "plan":
      return `[🧠 plan · ${state.boss ? SHORT(state.boss.modelId) : "?"}]`;
    case "answer":
      return `[💬 answer · ${state.boss ? SHORT(state.boss.modelId) : "?"}]`;
    case "review":
      return `[🧐 review · ${state.boss ? SHORT(state.boss.modelId) : "?"} · ${state.rounds}/${state.maxRounds}]`;
    case "work": {
      const total = state.steps.length;
      // Only when the task has steps: a direct task has nothing to count.
      const steps = total > 0 ? ` · ${state.doneSteps.length}/${total}` : "";
      return `[🦾 work · ${state.worker ? SHORT(state.worker.modelId) : "?"}${steps}${state.partial ? " · unverified" : ""}]`;
    }
  }
}

/** Human-readable one-liner for commands and toasts. */
export function describeState(state: AutoState): string {
  const boss = state.boss ? `${state.boss.provider}/${state.boss.modelId}` : "(none)";
  const worker = state.worker ? `${state.worker.provider}/${state.worker.modelId}` : "(none)";
  const questions = state.maxAskBoss > 0 ? `${state.askedBoss}/${state.maxAskBoss}` : "disabled";
  const skipped = state.reviewSkipped ? " review=skipped(reviewer unavailable)" : "";
  return `phase=${state.phase} boss=${boss} worker=${worker} rounds=${state.rounds}/${state.maxRounds}` +
    ` ask_boss=${questions} automatic_reviews=${state.rounds}${skipped}`;
}
