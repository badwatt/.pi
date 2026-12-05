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

const BOSS_RULES = `## Role: BOSS (read-only)

You direct; a separate worker model does the work. You cannot write, edit or run commands —
those tools are not available, so do not try, and do not retry a blocked call.

- Read what you need with read/grep/find/ls.
- Then call \`${HANDOFF_TOOL}\` once, on its own, with a task the worker can execute without asking
  questions: goal, constraints, acceptance, files, and what is out of scope.
- Do not paste file contents into the task: reference paths.
- If you need no more information, delegate immediately. Do not narrate the plan to the user
  first: the worker's result is what they see.`;

const WORKER_RULES = `## Role: WORKER

You implement. You have the full tool set; the boss does not. Work until the task is done:
edit files, run the tests, verify the result. Report what changed and what you verified.

If the task is impossible or blocked, say exactly what blocks it instead of a partial guess.`;

const REVIEW_RULES = (state: AutoState): string => `## Role: BOSS (review)

The worker just stopped on an error:

\`\`\`
${(state.lastError ?? "unknown error").slice(0, 1200)}
\`\`\`

Diagnose it and either call \`${HANDOFF_TOOL}\` once with a corrected task (include the failure
report: what failed, where, and the acceptance check to re-run), or answer the user yourself if
the task cannot proceed. Round ${state.rounds} of ${state.maxRounds}.`;

/**
 * The instruction block for the phase that is about to run, or undefined when
 * autorouter is not driving.
 */
export function phaseInstruction(state: AutoState): string | undefined {
  if (state.phase === "plan") return BOSS_RULES;
  if (state.phase === "review") return REVIEW_RULES(state);
  if (state.phase === "work") {
    const task = state.plan ? `\n\nThe boss handed you this task:\n\n\`\`\`\n${state.plan}\n\`\`\`` : "";
    return `${WORKER_RULES}${task}`;
  }
  return undefined;
}

/** True when this phase must not touch the filesystem or a shell. */
export const isReadOnlyPhase = (state: AutoState): boolean => isBossPhase(state);
