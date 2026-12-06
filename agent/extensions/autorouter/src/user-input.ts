/**
 * autorouter — does the boss need the user before work can continue?
 *
 * The boss's turn can end without calling `delegate_to_worker`, and the router
 * has to decide what that means: a plan it should hand to the worker, or a
 * question/proposal waiting on the user. A text rule cannot tell those apart —
 * "Si quieres, lo implemento" is a proposal, has no question mark, and is not a
 * plan either. So the decision model is asked, and the SAFE answer is the
 * default:
 *
 *   - A doubtful or missing verdict counts as "the user is needed", because
 *     handing a question to the worker answers something nobody read, while
 *     stopping only asks the user to continue.
 *   - `ask_user` (the explicit tool) settles it without asking anyone.
 *
 * Everything here is pure; the transport lives in the caller.
 */

import type { ClassifierResultLike } from "./types.js";

export const USER_QUESTION = "needs_user";

export const USER_INSTRUCTIONS =
  "The assistant ended its turn without doing the work. Look at `boss_message`: does it need the " +
  "user to answer, choose, confirm, or provide something before anyone can continue? " +
  "Answer true for a question, a proposal awaiting a decision (\"shall I…\", \"if you want, I can…\"), " +
  "a request for missing information, or anything addressed to the user. " +
  "Answer false only when it is a self-contained plan that the assistant simply failed to hand over.";

/**
 * Criteria keys are `true`/`false`: the bool question travels to the wire as
 * `noul`, whose criteria are keyed by the two booleans, not by yes/no.
 */
export const USER_CRITERIA = {
  true: "Waiting on the user: a question, a proposal, or a missing fact.",
  false: "A self-contained plan that was never handed over.",
} as const;

export interface UserContextLike {
  state: { task: string; boss_message: string };
  questions: {
    needs_user: { type: "bool"; instructions: string; criteria: { true: string; false: string } };
  };
}

/** Build the one question, with the boss's message in the state so it is read, not guessed. */
export function buildUserContext(task: string, bossMessage: string): UserContextLike {
  return {
    state: {
      task: task.slice(0, 8_000),
      boss_message: bossMessage.slice(0, 8_000),
    },
    questions: {
      needs_user: {
        type: "bool",
        instructions: USER_INSTRUCTIONS,
        criteria: { ...USER_CRITERIA },
      },
    },
  };
}

export interface UserVerdict {
  /** true = stop and let the user reply; false = hand the plan to the worker. */
  needed: boolean;
  confidence?: number;
}

/**
 * Map the answer onto a verdict.
 *
 * `needed` is the PROBABILITY that the user is needed. Anything at or above the
 * bar — and every unusable answer — stops the turn. Only a confident "no" hands
 * the message to the worker.
 */
export function mapUserNeed(
  raw: ClassifierResultLike | null | undefined,
  confidence: number,
): UserVerdict | null {
  try {
    if (!raw || raw.stopReason !== "stop") return null;
    const answer = (raw.answers as Record<string, any>)?.[USER_QUESTION];
    if (!answer || answer.type === "refusal") return null;
    const probability =
      typeof answer.probability === "number"
        ? answer.probability
        : typeof answer.noul === "number"
          ? answer.noul
          : undefined;
    if (probability === undefined) return null;
    const decisive = Math.max(probability, 1 - probability);
    if (probability >= 0.5) return { needed: true, confidence: decisive };
    // A "no" the model is not sure about is not a no: assume the user is needed.
    return { needed: decisive < confidence, confidence: decisive };
  } catch {
    return null;
  }
}

/**
 * A reply that resumes a parked task: a plain go-ahead.
 *
 * Deliberately only the words themselves. A length rule treated ANY short
 * message as a continuation, so a short new request ("añade un test a foo.ts")
 * resumed the previous plan instead of routing the new request. The boundary is
 * unicode-aware because `\b` does not treat accented letters as word
 * characters, which made `sí` unmatchable.
 */
const CONTINUE_RE =
  /(?<![\p{L}\p{N}])(ok|okay|go|sí|si|adelante|dale|hazlo|continúa|continua|proceed|yes|do it)(?![\p{L}\p{N}])/iu;
export const isContinuation = (prompt: string): boolean => CONTINUE_RE.test(prompt);

/**
 * The task a parked run resumes with.
 *
 * A parked boss stopped to ask the user; the reply IS the answer, so it has to
 * reach the worker. A bare go-ahead carries no answer, so the parked plan
 * travels alone. The earlier rule — resume only on a go-ahead — threw the
 * parked task away for every other reply, so answering "postgres" replanned the
 * whole task from scratch.
 */
export function resumeTask(parked: string, reply: string): string {
  const task = parked.trim();
  const answer = reply.trim();
  if (!answer || isContinuation(answer)) return task;
  return `${task}\n\nThe user replied:\n${answer}`;
}
