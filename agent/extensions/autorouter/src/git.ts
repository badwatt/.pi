/**
 * autorouter — task-scoped working-tree probing.
 *
 * Git is the source of truth for worker content changes. Calls are best-effort
 * and time-boxed; new-file previews are small, regular text files only.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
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
  root: string | null;
  fingerprint: string | null;
  /** Paths are relative to the Git worktree root, not the caller's cwd. */
  dirtyPaths: string[];
}

const gitRoot = async (cwd: string): Promise<string | null> => {
  const output = await gitOutput(cwd, ["rev-parse", "--show-toplevel"]);
  return output ? resolve(output.trim()) : null;
};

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

const relativeInside = (root: string, absolute: string): string | null => {
  const rel = relative(root, absolute);
  return !rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? null : rel;
};

/** Normalize a tool path (cwd-relative or absolute) to a worktree-root path. */
const taskPath = (cwd: string, root: string, value: string): string | null =>
  relativeInside(root, resolve(cwd, value));

const exactPathspec = (path: string): string => `:(top,glob)${path.replace(/[\\*?\[\]]/g, "\\$&")}`;

const openContainedFile = async (root: string, path: string): Promise<FileHandle> => {
  const absolute = resolve(root, path);
  const [rootReal, fileReal, fileStat] = await Promise.all([realpath(root), realpath(absolute), lstat(absolute)]);
  const rel = relativeInside(rootReal, fileReal);
  if (!rel || !fileStat.isFile() || fileStat.isSymbolicLink()) {
    throw new Error("refusing an outside, non-regular, or symbolic-link path");
  }
  return open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
};

/** Read at most maxBytes + 1 bytes, detecting concurrent growth without readFile(). */
const readBounded = async (handle: FileHandle, maxBytes: number): Promise<{ bytes: Buffer; exceeded: boolean }> => {
  const buffer = Buffer.alloc(maxBytes + 1);
  let length = 0;
  while (length < buffer.length) {
    const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  return { bytes: buffer.subarray(0, Math.min(length, maxBytes)), exceeded: length > maxBytes };
};

const contentFingerprint = async (root: string, paths: readonly string[]): Promise<string> => {
  const hash = createHash("sha256");
  const unique = [...new Set(paths)].sort();
  for (const name of unique) hash.update(name).update("\0");
  let filesRead = 0;
  let bytesRead = 0;
  for (const name of unique.slice(0, 256)) {
    const path = relativeInside(root, resolve(root, name));
    if (!path) continue;
    hash.update(path).update("\0");
    try {
      const handle = await openContainedFile(root, path);
      try {
        const stat = await handle.stat();
        const remaining = 4 * 1024 * 1024 - bytesRead;
        if (!stat.isFile() || stat.size > 256 * 1024 || filesRead >= 256 || stat.size > remaining) {
          hash.update(`stat:${stat.size}:${stat.mtimeMs}`);
          continue;
        }
        const { bytes, exceeded } = await readBounded(handle, Math.min(256 * 1024, remaining));
        if (exceeded) hash.update(`stat:${stat.size}:${stat.mtimeMs}`);
        else {
          filesRead += 1;
          bytesRead += bytes.length;
          hash.update(bytes);
        }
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

/** Snapshot working-tree bytes using paths relative to the Git worktree root. */
export async function snapshotTree(cwd: string, includePaths: readonly string[] = []): Promise<TreeSnapshot> {
  const root = await gitRoot(cwd);
  if (!root) return { root: null, fingerprint: null, dirtyPaths: [] };
  const status = await gitOutput(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const dirtyPaths = parseStatusPaths(status);
  const allPaths = [...new Set([...dirtyPaths, ...includePaths])];
  const fingerprint = status === null ? null : await contentFingerprint(root, allPaths);
  return { root, fingerprint, dirtyPaths };
}

/** Fingerprint working-tree bytes; staging and commits alone do not change it. */
export async function fingerprintTree(cwd: string, paths: readonly string[]): Promise<string | null> {
  return (await snapshotTree(cwd, paths)).fingerprint;
}

const sensitivePath = (path: string): boolean =>
  path.split(/[\\/]/).some((part) => /^(?:\.env(?:\.|$)|.*(?:secret|credential|token|private.?key|id_rsa).*)/i.test(part));

const redactDiff = (diff: string | null): string | null => {
  if (!diff) return diff;
  if (/-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/i.test(diff)) return "(diff omitted: possible private key)";
  return diff.replace(/^([+ -].*(?:api[_-]?key|secret|password|token)\s*[:=]).+$/gim, "$1 [REDACTED]");
};

const previewUntracked = async (root: string, paths: readonly string[]): Promise<string> => {
  const blocks: string[] = [];
  let remaining = 4_000;
  for (const name of paths.slice(0, 100)) {
    if (remaining <= 0) break;
    if (sensitivePath(name)) {
      blocks.push(`- ${name}: content omitted (sensitive filename)`);
      continue;
    }
    try {
      const handle = await openContainedFile(root, name);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > 64 * 1024) {
          blocks.push(`- ${name}: content omitted (not a small regular file)`);
          continue;
        }
        const { bytes, exceeded } = await readBounded(handle, 64 * 1024);
        if (exceeded) {
          blocks.push(`- ${name}: content omitted (file grew beyond preview limit)`);
          continue;
        }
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

const isRegularPath = async (root: string, path: string): Promise<boolean> => {
  try {
    const stat = await lstat(resolve(root, path));
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
};

/** Collect only exact, task-local file changes; unknown baselines fail closed. */
export async function collectChanges(
  cwd: string,
  activity: WorkerActivity,
  baselineDirtyPaths: readonly string[] | null = null,
  treeChanged = false,
  snapshotsAvailable = false,
  expectedRoot: string | null = null,
): Promise<{ summary: string; changed: boolean }> {
  const root = await gitRoot(cwd);
  if (!snapshotsAvailable || baselineDirtyPaths === null || root === null || (expectedRoot !== null && expectedRoot !== root)) {
    return {
      summary: [renderChangeSummary({ activity }), "A task-local Git baseline or current snapshot was unavailable; no file content was sent for review."].join("\n\n"),
      changed: true,
    };
  }
  if (activity.files.length === 0 && !activity.ranCommands) {
    return { summary: renderChangeSummary({ activity }), changed: treeChanged };
  }
  const currentStatus = await gitOutput(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (currentStatus === null) {
    return {
      summary: [renderChangeSummary({ activity }), "The current Git snapshot was unavailable; no file content was sent for review."].join("\n\n"),
      changed: true,
    };
  }

  const baseline = new Set(baselineDirtyPaths);
  const rawActivityPaths = activity.files.map((file) => taskPath(cwd, root, file)).filter((file): file is string => file !== null);
  const activityPaths = [...new Set(await Promise.all(rawActivityPaths.map(async (path) => await isRegularPath(root, path) ? path : null)))].filter((path): path is string => path !== null);
  const currentPaths = parseStatusPaths(currentStatus);
  const scope = activity.files.length > 0
    ? activityPaths
    : activity.ranCommands ? [...new Set(currentPaths.filter((file) => !baseline.has(file)))] : [];
  const excluded = [...new Set(scope.filter((file) => baseline.has(file)))];
  const sensitive = [...new Set(scope.filter(sensitivePath))];
  const safeScope = [...new Set(scope.filter((file) => !baseline.has(file) && !sensitivePath(file)))];
  const pathspecs = safeScope.map(exactPathspec);
  const args = pathspecs.length > 0 ? ["--", ...pathspecs] : [];
  const [status, stat, diff, untracked] = pathspecs.length > 0
    ? await Promise.all([
        gitOutput(root, ["status", "--short", ...args]),
        gitOutput(root, ["diff", "--stat", "HEAD", ...args]),
        gitOutput(root, ["diff", "HEAD", ...args]),
        gitOutput(root, ["ls-files", "--others", "--exclude-standard", "-z", ...args]),
      ])
    : ["", "", "", ""];
  const allowed = new Set(safeScope);
  const untrackedPaths = (untracked ?? "").split("\0").filter((path) => allowed.has(path));
  const preview = await previewUntracked(root, untrackedPaths);
  const omittedMessages = [
    excluded.length > 0 ? `Pre-existing dirty paths were excluded from the diff: ${excluded.join(", ")}.` : "",
    sensitive.length > 0 ? `Sensitive paths were excluded from the diff: ${sensitive.join(", ")}.` : "",
    activity.files.length > 0 && activityPaths.length === 0
      ? "The worker reported no usable in-repository regular-file paths; no unscoped diff was sent."
      : "",
    activity.files.length === 0 && activity.ranCommands && safeScope.length > 0
      ? `Working-tree paths observed during this task (not proven worker edits): ${safeScope.join(", ")}.`
      : "",
    treeChanged && safeScope.length === 0
      ? "Working-tree content changed or could not be compared; no safe task-local diff was available."
      : "",
  ].filter(Boolean);
  const summary = [
    renderChangeSummary({ activity, status, stat, diff: redactDiff(diff) }),
    preview ? `New untracked text files:\n${preview}` : "",
    omittedMessages.join(" "),
  ].filter(Boolean).join("\n\n");
  const changed = treeChanged || gitShowsChange(status, stat, diff) || untrackedPaths.length > 0 || activity.files.length > 0;
  return { summary, changed };
}
