/**
 * autorouter — task-scoped working-tree probing.
 *
 * Git is the source of truth for the worker's content changes. Calls are best-
 * effort and time-boxed; new-file previews are small, regular text files only.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { gitShowsChange, renderChangeSummary, type WorkerActivity } from "./changes.ts";

/** One git command, best-effort and time-boxed: a hang must not stall a turn. */
export function gitOutput(cwd: string, args: string[], timeoutMs = 2_000): Promise<string | null> {
  return new Promise((resolveOutput) => {
    try {
      execFile("git", args, { cwd, timeout: timeoutMs, maxBuffer: 1_048_576 }, (err, stdout) => {
        resolveOutput(err ? null : String(stdout));
      });
    } catch {
      resolveOutput(null);
    }
  });
}

export interface TreeSnapshot {
  fingerprint: string | null;
  /** Paths already dirty before the current task began. */
  dirtyPaths: string[];
}

const parseStatusPaths = (status: string | null): string[] => {
  if (!status) return [];
  const records = status.split("\0");
  const paths: string[] = [];
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i]!;
    if (record.length < 4) continue;
    paths.push(record.slice(3));
    if (record[0] === "R" || record[0] === "C" || record[1] === "R" || record[1] === "C") {
      const original = records[i + 1];
      if (original) paths.push(original);
      i += 1;
    }
  }
  return paths;
};

const containedPath = (cwd: string, value: string): string | null => {
  const root = resolve(cwd);
  const absolute = resolve(root, value);
  const rel = relative(root, absolute);
  return !rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? null : rel;
};

const openContainedFile = async (cwd: string, path: string) => {
  const absolute = resolve(cwd, path);
  const [rootReal, fileReal, fileStat] = await Promise.all([realpath(cwd), realpath(absolute), lstat(absolute)]);
  const rel = relative(rootReal, fileReal);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) || fileStat.isSymbolicLink()) {
    throw new Error("refusing an outside or symbolic-link path");
  }
  return open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
};

const contentFingerprint = async (cwd: string, paths: readonly string[]): Promise<string> => {
  const hash = createHash("sha256");
  const unique = [...new Set(paths)].sort();
  for (const name of unique) hash.update(name).update("\0");
  let filesRead = 0;
  let bytesRead = 0;
  for (const name of unique.slice(0, 256)) {
    const path = containedPath(cwd, name);
    if (!path) continue;
    hash.update(path).update("\0");
    try {
      const handle = await openContainedFile(cwd, path);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > 256 * 1024 || filesRead >= 256 || bytesRead + stat.size > 4 * 1024 * 1024) {
          hash.update(`stat:${stat.size}:${stat.mtimeMs}`);
          continue;
        }
        const bytes = await handle.readFile();
        filesRead += 1;
        bytesRead += bytes.length;
        hash.update(bytes);
      } finally {
        await handle.close();
      }
    } catch {
      hash.update("unreadable-or-missing");
    }
    hash.update("\0");
  }
  return hash.digest("hex");
};

/** Snapshot working-tree bytes, independent of staging or moving HEAD. */
export async function snapshotTree(cwd: string, includePaths: readonly string[] = []): Promise<TreeSnapshot> {
  const status = await gitOutput(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const dirtyPaths = parseStatusPaths(status);
  const allPaths = [...new Set([...dirtyPaths, ...includePaths])];
  const fingerprint = status === null ? null : await contentFingerprint(cwd, allPaths);
  return { fingerprint, dirtyPaths };
}

/** Fingerprint working-tree bytes; staging and commits alone do not change it. */
export async function fingerprintTree(cwd: string, paths: readonly string[]): Promise<string | null> {
  return (await snapshotTree(cwd, paths)).fingerprint;
}

const sensitivePath = (path: string): boolean =>
  /^(?:\.env(?:\.|$)|.*(?:secret|credential|token|private.?key|id_rsa).*)/i.test(path);

const redactDiff = (diff: string | null): string | null => {
  if (!diff) return diff;
  if (/-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/i.test(diff)) return "(diff omitted: possible private key)";
  return diff.replace(/^([+ -].*(?:api[_-]?key|secret|password|token)\s*[:=]).+$/gim, "$1 [REDACTED]");
};

const previewUntracked = async (cwd: string, paths: readonly string[]): Promise<string> => {
  const blocks: string[] = [];
  let remaining = 4_000;
  for (const name of paths.slice(0, 100)) {
    if (remaining <= 0) break;
    if (sensitivePath(name)) {
      blocks.push(`- ${name}: content omitted (sensitive filename)`);
      continue;
    }
    const path = containedPath(cwd, name);
    if (!path) continue;
    try {
      const handle = await openContainedFile(cwd, path);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > 64 * 1024) {
          blocks.push(`- ${name}: content omitted (not a small regular file)`);
          continue;
        }
        const bytes = await handle.readFile();
        if (bytes.includes(0) || !Buffer.from(bytes.toString("utf8")).equals(bytes)) {
          blocks.push(`- ${name}: content omitted (binary file)`);
          continue;
        }
        const content = bytes.toString("utf8");
        if (/-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|(?:api[_-]?key|secret|password)\s*[:=]/i.test(content)) {
          blocks.push(`- ${name}: content omitted (possible secret)`);
          continue;
        }
        const snippet = content.slice(0, remaining);
        blocks.push(`### ${name}\n\`\`\`\n${snippet}${snippet.length < content.length ? "\n… (truncated)" : ""}\n\`\`\``);
        remaining -= snippet.length;
      } finally {
        await handle.close();
      }
    } catch {
      blocks.push(`- ${name}: content unavailable`);
    }
  }
  return blocks.join("\n\n");
};

/** Collect only this task's safely attributable changes. */
export async function collectChanges(
  cwd: string,
  activity: WorkerActivity,
  baselineDirtyPaths: readonly string[] = [],
  treeChanged = false,
): Promise<{ summary: string; changed: boolean }> {
  const baseline = new Set(baselineDirtyPaths);
  const activityPaths = activity.files.map((file) => containedPath(cwd, file)).filter((file): file is string => file !== null);
  const currentPaths = parseStatusPaths(await gitOutput(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]));
  const scope = [...new Set([...activityPaths, ...currentPaths.filter((file) => !baseline.has(file))])];
  const excluded = [...new Set(scope.filter((file) => baseline.has(file)))];
  const sensitive = [...new Set(scope.filter(sensitivePath))];
  const safeScope = [...new Set(scope.filter((file) => !baseline.has(file) && !sensitivePath(file)))];
  const args = safeScope.length > 0 ? ["--", ...safeScope.map((file) => `:(literal)${file}`)] : [];
  const [status, stat, diff, untracked] = safeScope.length > 0
    ? await Promise.all([
        gitOutput(cwd, ["status", "--short", ...args]),
        gitOutput(cwd, ["diff", "--stat", "HEAD", ...args]),
        gitOutput(cwd, ["diff", "HEAD", ...args]),
        gitOutput(cwd, ["ls-files", "--others", "--exclude-standard", "-z", ...args]),
      ])
    : ["", "", "", ""];
  const untrackedPaths = (untracked ?? "").split("\0").filter(Boolean);
  const preview = await previewUntracked(cwd, untrackedPaths);
  const omittedMessages = [
    excluded.length > 0 ? `Pre-existing dirty paths were excluded from the diff: ${excluded.join(", ")}.` : "",
    sensitive.length > 0 ? `Sensitive paths were excluded from the diff: ${sensitive.join(", ")}.` : "",
    treeChanged && activityPaths.length === 0 && safeScope.length === 0
      ? "Working-tree content changed or could not be compared; no safe task-local diff was available."
      : "",
  ].filter(Boolean);
  const omitted = omittedMessages.join(" ");
  const summary = [
    renderChangeSummary({ activity, status, stat, diff: redactDiff(diff) }),
    preview ? `New untracked text files:\n${preview}` : "",
    omitted,
  ].filter(Boolean).join("\n\n");
  const changed = treeChanged || gitShowsChange(status, stat, diff) || untrackedPaths.length > 0 || activityPaths.length > 0;
  return { summary, changed };
}
