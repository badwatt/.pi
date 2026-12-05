/**
 * autorouter — phase instructions.
 *
 * Injected by rewriting the leading system message of each request, so the
 * text always matches the phase that is about to run. The base prompt stays
 * pi's own: these blocks are appended, never replace it.
 */

import type { AutoState } from "./phases.js";
import { isBossPhase } from "./phases.js";

export const HANDOFF_TOOL = "delegate_to_worker";
export const ANSWER_TOOL = "answer_here";
export const ASK_TOOL = "ask_user";

const BOSS_RULES = `## Role: BOSS (read-only)

You direct; a separate worker model does the work. You cannot write, edit or run commands —
those tools are not available, so do not try, and do not retry a blocked call.

Read what you need with read/grep/find/ls. Then end this turn with **exactly one** of these three
tools, called on its own:

- \`${HANDOFF_TOOL}\` — the request is clear and needs code changed, files written, or commands run.
  Pass a task the worker can execute without asking questions: goal, constraints, acceptance,
  files, and what is out of scope. Do not paste file contents into it: reference paths.
- \`${ASK_TOOL}\` — you need something only the user can tell you (which environment, which of two
  designs, a missing constraint). Write the question in plain text, call this, and stop: the turn
  ends and the user answers. Never guess and never hand a question to the worker.
- \`${ANSWER_TOOL}\` — the request needs no code change at all: a question, an explanation, a
  review, or a decision that is already made. Pass a short \`reason\`; state the answer itself in
  plain text before calling it.

Answering in plain text without calling any tool is a failure: the run cannot tell whether you
finished, forgot, or are waiting for the user. Decide, then call the tool.

Do not narrate the plan to the user before delegating: the worker's result is what they see.`;

const WORKER_RULES = `## Role: WORKER

You implement. You have the full tool set; the boss does not. Work until the task is done:
edit files, run the tests, verify the result. Report what changed and what you verified.

If the task is impossible or blocked, say exactly what blocks it instead of a partial guess.`;

const REVIEW_RULES = (state: AutoState): string => `## Role: BOSS (review)

The worker just stopped on an error:

\`\`\`
${(state.lastError ?? "unknown error").slice(0, 1200)}
\`\`\`

Diagnose it and then call **exactly one** tool: \`${HANDOFF_TOOL}\` with a corrected task (include
the failure report: what failed, where, and the acceptance check to re-run), \`${ASK_TOOL}\` if you
need the user to decide something before the work can continue, or \`${ANSWER_TOOL}\` if the task
cannot proceed and the user needs your answer instead. Answering in plain text without calling any
of them is a failure. Round ${state.rounds} of ${state.maxRounds}.`;

/**
 * The review of a worker run that did NOT fail.
 *
 * The changes are in the prompt on purpose: a boss with no shell would otherwise
 * go hunting with read/grep, spending more than the decision that sent it here.
 */
const CHANGE_REVIEW_RULES = (state: AutoState): string => `## Role: BOSS (review the changes)

The worker finished without an error, but the changes need a second opinion before this task is
accepted. The user asked for:

\`\`\`
${(state.task ?? "(not recorded)").slice(0, 2000)}
\`\`\`

What the worker changed:

\`\`\`
${(state.changeSummary ?? "(no summary was collected)").slice(0, 8000)}
\`\`\`

Judge the work against the request. Then call **exactly one** tool: \`${HANDOFF_TOOL}\` with a
corrected task if something is wrong or missing (say what, where, and the acceptance check to
re-run), \`${ASK_TOOL}\` if only the user can settle something, or \`${ANSWER_TOOL}\` if the work is
acceptable. Do not edit anything yourself — you cannot. Round ${state.rounds} of ${state.maxRounds}.`;

/**
 * The instruction block for the phase that is about to run, or undefined when
 * autorouter is not driving.
 */
export function phaseInstruction(state: AutoState): string | undefined {
  if (state.phase === "plan") return BOSS_RULES;
  if (state.phase === "review") {
    return state.reviewReason === "changes" ? CHANGE_REVIEW_RULES(state) : REVIEW_RULES(state);
  }
  if (state.phase === "work") {
    const task = state.plan ? `\n\nThe boss handed you this task:\n\n\`\`\`\n${state.plan}\n\`\`\`` : "";
    return `${WORKER_RULES}${task}`;
  }
  return undefined;
}

/** True when this phase must not touch the filesystem or a shell. */
export const isReadOnlyPhase = (state: AutoState): boolean => isBossPhase(state);
