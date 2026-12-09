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
import { clip } from "./truncate.js";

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
      task: clip(task, 8_000),
      boss_message: clip(bossMessage, 8_000),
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
 * A reply that resumes a parked task: a plain go-ahead, and nothing else.
 *
 * The WHOLE reply must be go-ahead phrases. Matching a token anywhere made
 * "ok, usa postgres" a bare continuation, so the parked plan resumed without
 * the answer the boss had asked for — the same loss the length rule caused for
 * a short new request ("añade un test a foo.ts" resumed the previous plan).
 * Extra content of any kind keeps the reply: appending a redundant "ok" is
 * harmless, dropping an instruction is not. The phrases are joined only by
 * whitespace or a comma, with optional trailing period/exclamation marks: "ok.",
 * "DO IT!", "ok, do it" and "adelante, hazlo" count, while a question ("ok?"),
 * a quoted term ("`go`") or a symbol ("ok + go") is content and is kept.
 */
const GO_AHEAD =
  "(?:okay|ok|go|sí|si|adelante|dale|hazlo|continúa|continua|proceed|yes|do it)";
const CONTINUE_RE = new RegExp(
  `^\\s*${GO_AHEAD}(?:[\\s,]+${GO_AHEAD})*[.!]*\\s*$`,
  "iu",
);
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
