/**
 * autorouter — did the effort verdict hold up? (pure, no pi imports)
 *
 * The classifier decides, on every turn, whether the work can start on the
 * worker or needs a plan first. Until now nothing checked whether that was
 * right, so `minConfidence` and the instructions could only be tuned by feel.
 *
 * A `direct` that went wrong fails in two different ways, and lumping them
 * together makes the number useless:
 *
 *   - **asked** — the worker had to stop and ask the boss for a decision. The
 *     routing was wrong: that task needed direction from the start.
 *   - **reviewed** — the work ran and the boss looked at the result. That is the
 *     verification policy doing its job, not evidence of a bad verdict.
 *
 * Only `asked` argues for a lower `minConfidence`. Counting reviews as routing
 * failures would make a cautious review policy look like a misrouting problem.
 *
 * One-directional on purpose: a `plan` that turned out trivial is not counted,
 * because "the boss delegated one small step" is a legitimate plan and the cheap
 * direction is the one at risk.
 */

export type EffortVerdict = "direct" | "plan" | "answer";

export interface EffortTally {
  /** Turns that started with this verdict. */
  total: number;
  /** Of those, the ones where the worker needed a decision from the boss. */
  asked: number;
  /** Of those, the ones the boss then reviewed. Verification, not misrouting. */
  reviewed: number;
}

export interface Accuracy {
  direct: EffortTally;
  plan: EffortTally;
  /** Turns the classifier judged to need no execution at all. */
  answer: EffortTally;
}

export const emptyAccuracy = (): Accuracy => ({
  direct: { total: 0, asked: 0, reviewed: 0 },
  plan: { total: 0, asked: 0, reviewed: 0 },
  answer: { total: 0, asked: 0, reviewed: 0 },
});

export const noteEffort = (accuracy: Accuracy, verdict: EffortVerdict): void => {
  accuracy[verdict].total += 1;
};

/**
 * Record how a `direct` task went wrong. `asked` wins when both happened: a task
 * that needed a decision is a routing miss whatever the review did afterwards.
 * Ignored for `plan`, which already started with the boss.
 */
export const noteOutcome = (accuracy: Accuracy, verdict: EffortVerdict, outcome: "asked" | "reviewed"): void => {
  accuracy[verdict][outcome] += 1;
};

/** `direct 5 (1 asked, 2 reviewed)` per verdict, or "" when nothing has run. */
export function formatAccuracy(accuracy: Accuracy): string {
  const parts: string[] = [];
  for (const verdict of ["direct", "plan", "answer"] as const) {
    const tally = accuracy[verdict];
    if (tally.total === 0) continue;
    // Only `direct` can be misrouted: a `plan` already started with the boss.
    const details: string[] = [];
    if (verdict === "direct") {
      if (tally.asked > 0) details.push(`${tally.asked} asked`);
      if (tally.reviewed > 0) details.push(`${tally.reviewed} reviewed`);
    }
    const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
    parts.push(`${verdict} ${tally.total}${suffix}`);
  }
  return parts.length > 0 ? `effort ${parts.join(" · ")}` : "";
}

/**
 * Enough `direct` turns to judge the threshold at all.
 *
 * Below this a ratio is noise: one misroute out of two turns is not evidence.
 */
export const HINT_MIN_SAMPLE = 5;

/** Share of `direct` turns that had to ask before the verdict looks too loose. */
export const HINT_ASKED_SHARE = 0.4;

/**
 * A one-line recommendation, or "" when there is not enough evidence to make
 * one.
 *
 * This is the whole point of counting: a high share of `asked` says the
 * classifier is sending work to the worker that needed a decision first, and the
 * lever for that is `routing.minConfidence`. Reviews are deliberately excluded —
 * they measure the review policy, not the verdict.
 */
export function accuracyHint(accuracy: Accuracy): string {
  const { total, asked } = accuracy.direct;
  if (total < HINT_MIN_SAMPLE) return "";
  const share = asked / total;
  if (share < HINT_ASKED_SHARE) return "";
  return (
    `${asked}/${total} direct tasks had to ask the boss for a decision — ` +
    "consider raising routing.minConfidence"
  );
}
