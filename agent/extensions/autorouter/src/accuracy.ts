/**
 * autorouter — did the effort verdict hold up? (pure, no pi imports)
 *
 * The classifier decides, on every turn, whether the work can start on the
 * worker or needs a plan first. Until now nothing checked whether that was
 * right, so `minConfidence` and the instructions could only be tuned by feel.
 *
 * The router already has the evidence. A turn that started `direct` and then
 * needed the boss anyway — a question, a failed run, a review — is a `direct`
 * that did not hold. This module just counts that, per session, so the ratio is
 * visible before anyone changes a threshold.
 *
 * It is deliberately one-directional: a `plan` that turned out trivial is not
 * counted, because "the boss delegated one small step" is a legitimate plan and
 * the cheap direction is the one at risk.
 */

export type EffortVerdict = "direct" | "plan";

export interface EffortTally {
  /** Turns that started with this verdict. */
  total: number;
  /** Of those, the ones that needed a boss turn after all. */
  escalated: number;
}

export interface Accuracy {
  direct: EffortTally;
  plan: EffortTally;
}

export const emptyAccuracy = (): Accuracy => ({
  direct: { total: 0, escalated: 0 },
  plan: { total: 0, escalated: 0 },
});

export const noteEffort = (accuracy: Accuracy, verdict: EffortVerdict): void => {
  accuracy[verdict].total += 1;
};

/** A `direct` that needed the boss. Ignored for `plan`: it already started there. */
export const noteEscalation = (accuracy: Accuracy, verdict: EffortVerdict): void => {
  accuracy[verdict].escalated += 1;
};

/** `direct 5 (2 escalated)` per verdict, or "" when nothing has run. */
export function formatAccuracy(accuracy: Accuracy): string {
  const parts: string[] = [];
  for (const verdict of ["direct", "plan"] as const) {
    const tally = accuracy[verdict];
    if (tally.total === 0) continue;
    // Only `direct` can be escalated: a `plan` already started with the boss, so
    // counting it there would report a failure that cannot happen.
    const escalation = verdict === "direct" && tally.escalated > 0 ? ` (${tally.escalated} escalated)` : "";
    parts.push(`${verdict} ${tally.total}${escalation}`);
  }
  return parts.length > 0 ? `effort ${parts.join(" · ")}` : "";
}
