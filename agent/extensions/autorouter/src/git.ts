/**
 * autorouter — working-tree probing.
 *
 * Git is the source of truth for "did anything change": the tool ledger says
 * what the worker called, git says what is on disk. Every call is best-effort
 * and time-boxed, because a hanging git must not stall a turn.
 */

import { execFile } from "node:child_process";
import {
  gitShowsChange,
  renderChangeSummary,
  treeFingerprint,
  type WorkerActivity,
} from "./changes.js";

/** One git command, best-effort and time-boxed: a hang must not stall a turn. */
export function gitOutput(cwd: string, args: string[], timeoutMs = 2_000): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile("git", args, { cwd, timeout: timeoutMs, maxBuffer: 1_048_576 }, (err, stdout) => {
        resolve(err ? null : String(stdout));
      });
    } catch {
      resolve(null);
    }
  });
}

/**
 * Fingerprint the working tree CONTENT: `git diff` plus untracked files.
 *
 * Deliberately not `git status` alone: the index flips when a commit is made,
 * and a commit is not a change to the code under review.
 */
export function fingerprintTree(cwd: string, paths: readonly string[]): Promise<string | null> {
  const scope = paths.length > 0 ? ["--", ...paths] : [];
  return Promise.all([
    gitOutput(cwd, ["diff", ...scope]),
    gitOutput(cwd, ["ls-files", "--others", "--exclude-standard", ...scope]),
  ]).then(([diff, untracked]) => treeFingerprint(diff, untracked));
}

/**
 * The change block handed to a review prompt, scoped to THIS task, plus whether
 * git showed any change (the review decision needs that for commands-only runs).
 *
 * The tool ledger is the reliable half — it tells "nothing changed" from
 * "something changed" — and it is also the scope: unscoped git would show a
 * previous task's leftovers as if the worker had made them.
 */
export async function collectChanges(
  cwd: string,
  activity: WorkerActivity,
): Promise<{ summary: string; changed: boolean }> {
  const scope = activity.files.length > 0 ? ["--", ...activity.files] : [];
  const [status, stat, diff] = await Promise.all([
    gitOutput(cwd, ["status", "--short", ...scope]),
    gitOutput(cwd, ["diff", "--stat", ...scope]),
    gitOutput(cwd, ["diff", ...scope]),
  ]);
  const changed = gitShowsChange(status, stat, diff);
  return { summary: renderChangeSummary({ activity, status, stat, diff }), changed };
}
