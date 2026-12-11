/**
 * autorouter — phase instructions.
 *
 * Injected by rewriting the leading system message of each request, so the
 * text always matches the phase that is about to run. The base prompt stays
 * pi's own: these blocks are appended, never replace it.
 */

import type { AutoState } from "./phases.js";
import { isBossPhase } from "./phases.js";
import { renderPlanSteps } from "./review.js";
import { clip } from "./truncate.js";

export const HANDOFF_TOOL = "delegate_to_worker";
export const ANSWER_TOOL = "answer_here";
export const ASK_TOOL = "ask_user";
/** The richer asker, from the ask-user-question extension, when the session has it. */
export const ASK_QUESTION_TOOL = "ask_user_question";
export const ASK_BOSS_TOOL = "ask_boss";
export const REPORT_PARTIAL_TOOL = "report_partial";

const BOSS_RULES = (ask: string): string => `## Role: BOSS (read-only)

You direct; a separate worker model does the work. You cannot write, edit or run commands —
those tools are not available, so do not try, and do not retry a blocked call.

Read what you need with read/grep/find/ls. Then end this turn with **exactly one** of these three
tools, called on its own:

- \`${HANDOFF_TOOL}\` — the request is clear and needs code changed, files written, or commands run.
  Pass a task the worker can execute without asking questions: goal, constraints, acceptance,
  files, and what is out of scope. Do not paste file contents into it: reference paths.
- \`${ask}\` — you need something only the user can tell you (which environment, which of two
  designs, a missing constraint). Write the question in plain text, call this, and stop: the turn
  ends and the user answers. Never guess and never hand a question to the worker.
- \`${ANSWER_TOOL}\` — the request needs no code change at all: a question, an explanation, a
  review, or a decision that is already made. Pass a short \`reason\`; state the answer itself in
  plain text before calling it.

Answering in plain text without calling any tool is a failure: the run cannot tell whether you
finished, forgot, or are waiting for the user. Decide, then call the tool.

When you delegate, write the worker's task as a numbered list — one line per step, in the order
they must be done — and keep that numbering in the task you pass to ${HANDOFF_TOOL}. The worker
reports each finished step by number, and the router uses it to scope the review.

Do not narrate the plan to the user before delegating: the worker's result is what they see.`;

const WORKER_RULES = (state: AutoState): string => `## Role: WORKER

You implement. You have the full tool set; the boss does not. Work until the task is done:
edit files, run the tests, verify the result. Report what changed and what you verified.
${state.maxAskBoss > 0
  ? `
If a decision changes the work and the task does not settle it — an ambiguity, a risky choice —
call \`${ASK_BOSS_TOOL}\` instead of guessing. It is bounded, so use it for decisions, not for
progress reports.
`
  : ""}${state.steps.length > 0
  ? `
This task is a numbered plan. When you finish step n, put \`[DONE:n]\` in your response — one
marker per step as you complete it, so the review sees which steps are still open.
`
  : ""}
If the task is impossible or blocked, say exactly what blocks it instead of a partial guess.
${state.partial === null
  ? `
If you finished the work but a check could not run — a missing tool, no network, a broken
environment — call \`${REPORT_PARTIAL_TOOL}\` with the reason and the exact commands that did not
run. That is not a failure report: the reviewer then judges what is unproven instead of reading a
diff that proves nothing. Never use it for a check you can still fix or re-run.`
  : ""}`;

const REVIEW_RULES = (state: AutoState, ask: string): string => `## Role: BOSS (review)

The worker just stopped on an error:

\`\`\`
${clip(state.lastError ?? "unknown error", 1200)}
\`\`\`

Diagnose it and then call **exactly one** tool: \`${HANDOFF_TOOL}\` with a corrected task (include
the failure report: what failed, where, and the acceptance check to re-run), \`${ask}\` if you
need the user to decide something before the work can continue, or \`${ANSWER_TOOL}\` if the task
cannot proceed and the user needs your answer instead. Answering in plain text without calling any
of them is a failure. Round ${state.rounds} of ${state.maxRounds}.`;

/**
 * The review of a worker run that did NOT fail.
 *
 * The changes are in the prompt on purpose: a boss with no shell would otherwise
 * go hunting with read/grep, spending more than the decision that sent it here.
 */
const CHANGE_REVIEW_RULES = (state: AutoState, ask: string): string => `## Role: BOSS (review the changes)

The worker finished without an error, but the changes need a second opinion before this task is
accepted. The user asked for:

\`\`\`
${clip(state.task ?? "(not recorded)", 2000)}
\`\`\`

What the worker changed:

\`\`\`
${clip(state.changeSummary ?? "(no summary was collected)", 8000)}
\`\`\`
${planAndProgress(state)}
Judge the work against the request. Then call **exactly one** tool: \`${HANDOFF_TOOL}\` with a
corrected task if something is wrong or missing (say what, where, and the acceptance check to
re-run), \`${ask}\` if only the user can settle something, or \`${ANSWER_TOOL}\` if the work is
acceptable. Do not edit anything yourself — you cannot. Round ${state.rounds} of ${state.maxRounds}.`;

/**
 * The plan with what the worker says it finished, for the boss's review prompt.
 * Empty when the task had no numbering, so nothing is added.
 */
const planAndProgress = (state: AutoState): string => {
  const line = renderPlanSteps(
    state.steps.map((step) => ({ n: step.n, text: step.text, done: state.doneSteps.includes(step.n) })),
  );
  return line ? `\n${line}\nJudge the steps it left open; do not re-do the ones it finished.\n` : "";
};

/**
 * The boss answering a worker's mid-task question.
 *
 * The answer must travel back inside the delegated task: a boss that replies in
 * plain text leaves the worker with nothing, so the router hands the text over as
 * the task (see the auto-handoff in index.ts).
 */
const QUESTION_RULES = (state: AutoState, ask: string): string => `## Role: BOSS (answer the worker)

The worker stopped mid-task to ask you something it should not decide alone:

\`\`\`
${clip(state.bossQuestion ?? "(no question recorded)", 4_000)}
\`\`\`

Decide, then call **exactly one** tool: \`${HANDOFF_TOOL}\` with the answer written into the
corrected task so the worker continues from it, \`${ask}\` if only the user can settle it, or
\`${ANSWER_TOOL}\` if the task should stop here. Question ${state.askedBoss} of ${state.maxAskBoss}.`;

/**
 * The review of a worker run that says its own work is unverified.
 *
 * The point of the state is that "the diff looks right" cannot answer it: the
 * gap is that nothing ran. The reviewer is told what did not run, and that it is
 * not the same as a passed check.
 */
const PARTIAL_REVIEW_RULES = (state: AutoState, ask: string): string => `## Role: BOSS (review unverified work)

The worker finished the work but says it could not verify it. The user asked for:

\`\`\`
${clip(state.task ?? "(not recorded)", 2000)}
\`\`\`

It reported this gap:

\`\`\`
${clip(state.partial?.reason ?? "(no reason recorded)", 1200)}
\`\`\`

Checks that did NOT run (unverified, not passed):

\`\`\`
${clip(state.partial?.unverified.length ? state.partial.unverified.join("\n") : "(none named)", 2000)}
\`\`\`

What it changed:

\`\`\`
${clip(state.changeSummary ?? "(no summary was collected)", 8000)}
\`\`\`
${planAndProgress(state)}
A diff cannot close this gap, so do not accept the work on the claim that it "looks right".
Decide whether the unrun checks are essential: call \`${HANDOFF_TOOL}\` with a corrected task that
gets them run (or that removes the dependency on them), \`${ask}\` if only the user can supply
what is missing, or \`${ANSWER_TOOL}\` to hand the result over and state plainly what remains
unverified. Round ${state.rounds} of ${state.maxRounds}.`;

const ANSWER_RULES = (ask: string): string => `## Role: BOSS (answer)

Nothing has to be executed: the answer is the deliverable. Read what you need with
read/grep/find/ls, then reply in plain text — or call \`${ANSWER_TOOL}\` with a short \`reason\`
once you have answered.

Do not call \`${HANDOFF_TOOL}\` (no work to hand over) and do not call \`${ask}\` unless
only the user holds a fact you need.

After \`${ANSWER_TOOL}\`, stop: repeating the answer prints it twice.`;

/**
 * The instruction block for the phase that is about to run, or undefined when
 * autorouter is not driving.
 */
export function phaseInstruction(state: AutoState, ask: string = ASK_TOOL): string | undefined {
  if (state.phase === "plan") return BOSS_RULES(ask);
  if (state.phase === "answer") return ANSWER_RULES(ask);
  if (state.phase === "review") {
    if (state.reviewReason === "changes") return CHANGE_REVIEW_RULES(state, ask);
    if (state.reviewReason === "question") return QUESTION_RULES(state, ask);
    if (state.reviewReason === "partial") return PARTIAL_REVIEW_RULES(state, ask);
    return REVIEW_RULES(state, ask);
  }
  if (state.phase === "work") {
    const task = state.plan ? `\n\nThe boss handed you this task:\n\n\`\`\`\n${state.plan}\n\`\`\`` : "";
    return `${WORKER_RULES(state)}${task}`;
  }
  return undefined;
}

/** True when this phase must not touch the filesystem or a shell. */
export const isReadOnlyPhase = (state: AutoState): boolean => isBossPhase(state);
