/**
 * autorouter — what the session's own tool set is, kept pure so it can be tested.
 *
 * The router swaps tool sets per phase: a boss phase is read-only, the worker gets
 * the session's tools back. Learning "the session's tools" from an active set that
 * the router itself narrowed is the trap this module exists for.
 */

/** Tools only autorouter gives out; they must never leak into the baseline. */
export const ROUTER_ONLY_TOOLS: readonly string[] = [
  "delegate_to_worker",
  "answer_here",
  "ask_user",
  "ask_boss",
  "report_partial",
];

/** Tools a boss phase must never have: the worker's write path. */
export const WRITE_TOOLS: readonly string[] = ["edit", "write", "bash"];

export interface BaselineInput {
  /** What pi reports as active right now. */
  active: readonly string[];
  /** What pi's catalog knows this session can use. */
  known: readonly string[];
  /** The baseline from before this capture. */
  previous: readonly string[];
}

/**
 * The session's own tools, or `previous` when the active set is not the truth.
 *
 * A boss phase leaves the read-only set active. Learning the baseline from there
 * learned `edit`/`write`/`bash` as absent, and turning the router off then handed the
 * user a session that could not write — the reported bug. The catalog is the witness:
 * when it knows write tools the active set lacks, the set was narrowed by the router,
 * so the previous baseline stands.
 */
export function baselineToolSet(input: BaselineInput): string[] {
  const { active, known, previous } = input;
  const narrowed =
    known.some((name) => WRITE_TOOLS.includes(name)) &&
    !active.some((name) => WRITE_TOOLS.includes(name));
  if (narrowed) return [...previous];
  return active.filter((name) => !ROUTER_ONLY_TOOLS.includes(name));
}
