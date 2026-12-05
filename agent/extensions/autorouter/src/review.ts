/**
 * autorouter — should the boss review the worker's changes?
 *
 * A failed worker run always gets a review (existing behaviour). A *clean* run
 * used to end the task unseen, which misses the expensive failure: work that
 * completed without an error but badly.
 *
 * Two rules keep the decision cheap and honest:
 *
 *   - A worker that changed nothing when the task asked for changes is a silent
 *     no-op. The classifier cannot see that (it is asked before the work
 *     exists), so this case is reviewed unconditionally.
 *   - Otherwise the decision model answers one yes/no question, with the
 *     changes in front of it. A doubtful or missing answer reviews: looking
 *     costs a turn, not looking costs a wrong result.
 *
 * Everything here is pure; the transport lives in the caller.
 */

import type {
  ClassifierModel,
  ClassifierResultLike,
  ModelRegistryLike,
} from "./types.js";

/**
 * Timeout floor per classifier protocol, in milliseconds.
 *
 * Duplicated from `classifier.ts` on purpose: a cross-module VALUE import would
 * make this file fail to load under `node --test`, which resolves `.js`
 * specifiers literally (the `.js` → `.ts` mapping is pi's loader, not node's).
 * Keeping the review decision directly testable is worth three lines.
 */
const classifierFloor = (api: string | undefined): number =>
  api === "openai-decisions" ? 8_000 : 15_000;

export const REVIEW_QUESTION = "review";

export const REVIEW_INSTRUCTIONS =
  "Do the changes described in `changes` warrant a second opinion before this task is accepted? " +
  "Answer yes when a mistake would be costly or hard to notice: security, data, money, public APIs, " +
  "irreversible operations, concurrency, or changes that reach far beyond the request. " +
  "Answer no when the changes are routine and self-evidently correct.";

export const REVIEW_CRITERIA = {
  true: "Delicate or high-blast-radius: worth a reviewer's turn.",
  false: "Routine and contained: a review would only spend time.",
} as const;

export interface ReviewContextLike {
  state: { task: string; plan: string; changes: string };
  questions: {
    review: { type: "bool"; instructions: string; criteria: { true: string; false: string } };
  };
}

/** Build the one question, with the changes in the state so it is judged, not guessed. */
export function buildReviewContext(task: string, plan: string, changes: string): ReviewContextLike {
  return {
    state: {
      task: task.slice(0, 8_000),
      plan: plan.slice(0, 8_000),
      changes: changes.slice(0, 12_000),
    },
    questions: {
      review: { type: "bool", instructions: REVIEW_INSTRUCTIONS, criteria: { ...REVIEW_CRITERIA } },
    },
  };
}

/** What the router should do about a finished worker run. */
export type ReviewDecision = "review-now" | "ask-model" | "skip";

export interface PolicyInput {
  /** A file was edited or written through a tool. */
  edited: boolean;
  /** Commands ran, but no file was edited through a tool. */
  commandsOnly: boolean;
  /** The working tree content changed since the task began. */
  treeChanged: boolean;
  /** The turn started on the boss, i.e. the classifier called the task complex. */
  complex: boolean;
  /** Files the worker edited, for the simple-task threshold. */
  filesTouched: number;
  /** Ask about simple tasks that reached this many files. 0 disables it. */
  simpleMinFiles: number;
  /** Ask about complex tasks at all. */
  onComplex: boolean;
  /** This exact tree state has already been reviewed in this task. */
  alreadyReviewed: boolean;
}

/**
 * The deterministic half of the decision: when to consult the model, when to
 * review regardless, and when to leave it alone.
 *
 * The order matters:
 *   - A tree already reviewed is skipped: reviewing the same diff twice adds
 *     nothing and spends a boss turn to say so.
 *   - A worker that touched nothing at all is a silent no-op: exactly the
 *     failure no model can be asked about, so it is reviewed outright.
 *   - A worker that only ran commands is NOT necessarily a change. `bash` covers
 *     `ls` and `sed -i` alike, so the tree decides: nothing written, nothing to
 *     review. That is what kept flagging administrative tasks (commits, moves).
 */
export function reviewPolicy(input: PolicyInput): ReviewDecision {
  if (input.alreadyReviewed) return "skip";
  if (!input.edited && !input.commandsOnly) return "review-now";
  if (!input.edited && !input.treeChanged) return "skip";
  if (input.complex) return input.onComplex ? "ask-model" : "skip";
  if (input.simpleMinFiles > 0 && input.filesTouched >= input.simpleMinFiles) return "ask-model";
  return "skip";
}

export interface ReviewVerdict {
  review: boolean;
  confidence?: number;
}

/**
 * Map the answer onto a verdict.
 *
 * `confidence` is the confidence the verdict must reach to be taken at face
 * value — the fraction of decisiveness, `max(p, 1-p)`. Below it the answer is
 * treated as doubtful and the review happens anyway: this router leans towards
 * looking, because a review costs a cheap turn while a missed defect costs the
 * result. It has its own bar rather than reusing the effort threshold, which is
 * far too lenient here (0.5 would accept a coin flip).
 *
 * null means "no usable answer" (transport failure, refusal, malformed). The
 * caller reviews in that case too: a missing verdict is not a "no".
 */
export function mapReview(
  raw: ClassifierResultLike | null | undefined,
  confidence: number,
): ReviewVerdict | null {
  try {
    if (!raw || raw.stopReason !== "stop") return null;
    const answer = (raw.answers as Record<string, any>)?.[REVIEW_QUESTION];
    if (!answer) return null;
    if (answer.type === "refusal") return null;
    const probability = typeof answer.probability === "number" ? answer.probability : undefined;
    if (probability === undefined) return null;
    const decisive = Math.max(probability, 1 - probability);
    if (probability >= 0.5) return { review: true, confidence: decisive };
    // A "no" the model is not sure about is not a no.
    return { review: decisive < confidence, confidence: decisive };
  } catch {
    return null;
  }
}

export interface AskReviewOptions {
  registry?: ModelRegistryLike;
  timeoutMs: number;
  /** Confidence a "no" needs before it is believed. */
  confidence: number;
  signal?: AbortSignal;
}

/**
 * Ask the decision model. Never throws; null means "could not answer", and the
 * caller treats that as "review".
 */
export async function askForReview(
  context: ReviewContextLike,
  endpoints: ClassifierModel[],
  opts: AskReviewOptions,
): Promise<ReviewVerdict | null> {
  const { registry } = opts;
  if (!endpoints.length || typeof registry?.classify !== "function") return null;
  for (const model of endpoints) {
    const timeout = Math.max(opts.timeoutMs, classifierFloor(model.api));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const raw = await registry.classify(model, context, {
        timeoutMs: timeout,
        maxRetries: 0,
        signal: opts.signal ?? controller.signal,
      });
      const verdict = mapReview(raw, opts.confidence);
      if (verdict) return verdict;
    } catch {
      // A dead classifier is not a routing error: try the next, then review.
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}
