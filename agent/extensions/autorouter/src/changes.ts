/**
 * autorouter — what the worker actually changed (pure, no pi imports).
 *
 * The review decision is only as good as what it is shown. Two sources feed it:
 * the tool calls the worker made (always available, and the only way to tell
 * "changed nothing" from "changed something"), and a `git` summary the caller
 * collects best-effort.
 */

/** Tools whose successful use can name files the worker changed. */
const WRITE_TOOLS = new Set(["edit", "write", "ctx_edit", "ctx_patch"]);

/** Commands can write too (`sed -i`, redirections); the name alone cannot tell. */
const COMMAND_TOOLS = new Set(["bash", "ctx_shell", "shell"]);

export interface WorkerActivity {
  /** Files named by a successful edit/write. */
  files: string[];
  /** The worker ran at least one command. */
  ranCommands: boolean;
}

export const emptyActivity = (): WorkerActivity => ({ files: [], ranCommands: false });

/** Paths named by a tool input, defensively: the shape is the model's. */
export function touchedPaths(toolName: string, input: unknown): string[] {
  if (!WRITE_TOOLS.has(toolName) || !input || typeof input !== "object") return [];
  const record = input as Record<string, unknown>;
  if (toolName === "ctx_patch" && record["dry_run"] === true) return [];
  const out: string[] = [];
  const addPath = (value: unknown): void => {
    if (typeof value === "string" && value.trim()) out.push(value.trim());
  };
  addPath(record["path"]);
  for (const key of ["edits", "ops"]) {
    const entries = record[key];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) addPath((entry as { path?: unknown })?.path);
  }
  return out;
}

/**
 * Fold one tool call into the activity ledger.
 *
 * A command does NOT count as a change on its own: `ls` and `sed -i` are the
 * same tool. It counts as "not silent", which is what keeps a read-only worker
 * from being mistaken for one that did nothing.
 */
export function noteActivity(activity: WorkerActivity, toolName: string, input: unknown): void {
  if (COMMAND_TOOLS.has(toolName)) activity.ranCommands = true;
  for (const path of touchedPaths(toolName, input)) {
    if (!activity.files.includes(path)) activity.files.push(path);
  }
}

/** A file-touching or command-running worker is not silent. */
export const hasActivity = (activity: WorkerActivity): boolean =>
  activity.files.length > 0 || activity.ranCommands;

import { createHash } from "node:crypto";

/**
 * Identity of the working tree's CONTENT (not the index, not HEAD).
 *
 * Two uses, and both need "the bytes on disk", not "what git has recorded":
 *   - telling whether commands actually wrote something (`sed -i` changes this;
 *     `git commit` does not), and
 *   - telling whether the diff under review is the one already reviewed.
 *
 * null means "could not read it" (no git, not a repo): the caller must then
 * fall back to the tool ledger rather than guess.
 */
export function treeFingerprint(diff: string | null, untracked: string | null): string | null {
  if (diff === null && untracked === null) return null;
  return createHash("sha1").update(`${diff ?? ""}\u0000${untracked ?? ""}`).digest("hex");
}

/** Keep a diff readable: the prompt pays for every character it carries. */
export const MAX_DIFF_CHARS = 4_000;

export function truncate(text: string, max = MAX_DIFF_CHARS): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n… (${text.length - max} more characters truncated)`;
}

export interface ChangeInputs {
  activity: WorkerActivity;
  /** `git diff --stat` output, when the caller could collect it. */
  stat?: string | null;
  /** `git status --short` output, so new files show up (diff misses them). */
  status?: string | null;
  /** `git diff` output, when the caller could collect it. */
  diff?: string | null;
}

/**
 * Render the block that goes into a review prompt.
 *
 * A worker that changed nothing says so explicitly: an empty section would read
 * as "no data" and the reviewer would go looking for itself.
 */
export function renderChangeSummary(input: ChangeInputs): string {
  const { activity } = input;
  const lines: string[] = [];
  lines.push(
    activity.files.length > 0
      ? `Files edited by the worker:\n${activity.files.map((f) => `- ${f}`).join("\n")}`
      : "Files edited by the worker: none.",
  );
  if (activity.files.length === 0) {
    lines.push(
      activity.ranCommands
        ? "The worker ran commands but named no file, so a write cannot be ruled out."
        : "The worker ran no commands and edited no files.",
    );
  }
  if (input.status?.trim()) lines.push(`\`git status --short\`:\n${truncate(input.status.trim())}`);
  if (input.stat?.trim()) lines.push(`\`git diff --stat\`:\n${truncate(input.stat.trim())}`);
  if (input.diff?.trim()) lines.push(`\`git diff\` (truncated):\n${truncate(input.diff.trim())}`);
  return lines.join("\n\n");
}

/**
 * Whether git shows any working-tree change at all.
 *
 * A commit moves HEAD: `git diff` empties although no byte on disk changed, and
 * the tree fingerprint with it. The fingerprint cannot tell that from a real
 * write, but the three outputs can: a commit leaves all of them empty.
 */
export function gitShowsChange(status: string | null | undefined, stat: string | null | undefined, diff: string | null | undefined): boolean {
  return [status, stat, diff].some((out) => !!out?.trim());
}
