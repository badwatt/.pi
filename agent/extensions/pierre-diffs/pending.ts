/**
 * Projected diffs for `edit` and `write` calls that are still streaming.
 *
 * Pi renders a tool call while its arguments are still arriving. Reading the
 * target file and applying the partial arguments in memory gives the user the
 * pending change before the tool runs; the tool row later replaces it with the
 * patch the tool actually produced.
 *
 * Projection is best effort and exact: when an edit does not match one unique
 * region of the current file, no preview is shown instead of a misleading one.
 */

import { readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

/** Larger files are not read for a preview: the TUI must not stall on them. */
const MAX_PREVIEW_BYTES = 1_000_000;
/** Small file-state cache so streaming arguments do not re-read the same file every update. */
const FILE_CACHE_LIMIT = 32;
/** LCS cells allowed for a projected diff; past this the middle is shown as a block. */
const MAX_DIFF_CELLS = 250_000;
const CONTEXT_LINES = 3;

export interface PendingEdit {
  oldText: string;
  newText: string;
}

export interface PendingPreview {
  path: string;
  patch: string;
  label: "pending edit" | "pending overwrite" | "pending create";
}

type DiffOpKind = "context" | "deletion" | "addition";

interface DiffOp {
  kind: DiffOpKind;
  text: string;
}

const toRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const pathOf = (args: unknown): string | undefined => {
  const record = toRecord(args);
  if (!record) return undefined;
  const path = typeof record.path === "string" ? record.path.trim() : "";
  const filePath = typeof record.file_path === "string" ? record.file_path.trim() : "";
  const chosen = path || filePath;
  return chosen.length > 0 ? chosen : undefined;
};

/** Extract replacement blocks from an edit call, including the legacy shape. */
export const pendingEdits = (args: unknown): PendingEdit[] | undefined => {
  const record = toRecord(args);
  if (!record) return undefined;

  if (Array.isArray(record.edits)) {
    const edits: PendingEdit[] = [];
    for (const entry of record.edits) {
      const item = toRecord(entry);
      if (item && typeof item.oldText === "string" && typeof item.newText === "string") {
        edits.push({ oldText: item.oldText, newText: item.newText });
      }
    }
    if (edits.length > 0) return edits;
  }

  if (typeof record.oldText === "string" && typeof record.newText === "string") {
    return [{ oldText: record.oldText, newText: record.newText }];
  }
  return undefined;
};

const normalizeLf = (text: string): string => text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

/**
 * Apply exact edits to content in memory. Every oldText must occur exactly
 * once and edits must not overlap; anything else returns undefined (no preview).
 */
export const applyPendingEdits = (
  content: string,
  edits: readonly PendingEdit[],
): string | undefined => {
  if (edits.length === 0) return undefined;

  const bom = content.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = bom ? content.slice(1) : content;
  const crlf = text.includes("\r\n");
  const normalized = normalizeLf(text);
  const ranges: Array<{ start: number; end: number; replacement: string }> = [];

  for (const edit of edits) {
    const oldText = normalizeLf(edit.oldText);
    if (oldText.length === 0) return undefined;
    const start = normalized.indexOf(oldText);
    if (start === -1) return undefined;
    if (normalized.indexOf(oldText, start + 1) !== -1) return undefined;
    ranges.push({ start, end: start + oldText.length, replacement: normalizeLf(edit.newText) });
  }

  ranges.sort((left, right) => left.start - right.start);
  for (let index = 1; index < ranges.length; index++) {
    if (ranges[index].start < ranges[index - 1].end) return undefined;
  }

  let cursor = 0;
  let output = "";
  for (const range of ranges) {
    output += normalized.slice(cursor, range.start) + range.replacement;
    cursor = range.end;
  }
  output += normalized.slice(cursor);

  return `${bom}${crlf ? output.replace(/\n/g, "\r\n") : output}`;
};

/** Lines of a file, matching `parsePatch`'s line model (no trailing phantom). */
const splitLines = (text: string): string[] => {
  if (text.length === 0) return [];
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  return lines;
};

const diffOps = (before: readonly string[], after: readonly string[]): DiffOp[] => {
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix++;
  }

  const middleBefore = before.slice(prefix, before.length - suffix);
  const middleAfter = after.slice(prefix, after.length - suffix);
  const ops: DiffOp[] = [];
  for (let index = 0; index < prefix; index++) ops.push({ kind: "context", text: before[index] });

  if (middleBefore.length === 0) {
    for (const text of middleAfter) ops.push({ kind: "addition", text });
  } else if (middleAfter.length === 0) {
    for (const text of middleBefore) ops.push({ kind: "deletion", text });
  } else if (middleBefore.length * middleAfter.length > MAX_DIFF_CELLS) {
    for (const text of middleBefore) ops.push({ kind: "deletion", text });
    for (const text of middleAfter) ops.push({ kind: "addition", text });
  } else {
    const width = middleAfter.length + 1;
    const table = new Uint32Array((middleBefore.length + 1) * width);
    for (let i = middleBefore.length - 1; i >= 0; i--) {
      for (let j = middleAfter.length - 1; j >= 0; j--) {
        table[i * width + j] =
          middleBefore[i] === middleAfter[j]
            ? table[(i + 1) * width + j + 1] + 1
            : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
      }
    }

    let i = 0;
    let j = 0;
    while (i < middleBefore.length && j < middleAfter.length) {
      if (middleBefore[i] === middleAfter[j]) {
        ops.push({ kind: "context", text: middleBefore[i] });
        i++;
        j++;
      } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
        ops.push({ kind: "deletion", text: middleBefore[i++] });
      } else {
        ops.push({ kind: "addition", text: middleAfter[j++] });
      }
    }
    while (i < middleBefore.length) ops.push({ kind: "deletion", text: middleBefore[i++] });
    while (j < middleAfter.length) ops.push({ kind: "addition", text: middleAfter[j++] });
  }

  for (let index = 0; index < suffix; index++) {
    ops.push({ kind: "context", text: before[before.length - suffix + index] });
  }
  return ops;
};

/** Build unified-diff hunks from a pair of line lists. */
const hunksFor = (before: readonly string[], after: readonly string[]): string[] => {
  const ops = diffOps(before, after);
  const changed: number[] = [];
  for (let index = 0; index < ops.length; index++) {
    if (ops[index].kind !== "context") changed.push(index);
  }
  if (changed.length === 0) return [];

  const oldBefore = new Array<number>(ops.length + 1);
  const newBefore = new Array<number>(ops.length + 1);
  let oldLine = 1;
  let newLine = 1;
  for (let index = 0; index < ops.length; index++) {
    oldBefore[index] = oldLine;
    newBefore[index] = newLine;
    if (ops[index].kind !== "addition") oldLine++;
    if (ops[index].kind !== "deletion") newLine++;
  }
  oldBefore[ops.length] = oldLine;
  newBefore[ops.length] = newLine;

  const hunks: string[] = [];
  let position = 0;
  while (position < changed.length) {
    let end = position;
    while (
      end + 1 < changed.length &&
      changed[end + 1] - changed[end] - 1 <= CONTEXT_LINES * 2
    ) {
      end++;
    }

    const from = Math.max(0, changed[position] - CONTEXT_LINES);
    const to = Math.min(ops.length - 1, changed[end] + CONTEXT_LINES);
    let oldCount = 0;
    let newCount = 0;
    const rows: string[] = [];
    for (let index = from; index <= to; index++) {
      const op = ops[index];
      if (op.kind === "context") {
        oldCount++;
        newCount++;
        rows.push(` ${op.text}`);
      } else if (op.kind === "deletion") {
        oldCount++;
        rows.push(`-${op.text}`);
      } else {
        newCount++;
        rows.push(`+${op.text}`);
      }
    }
    hunks.push(
      `@@ -${oldBefore[from]},${oldCount} +${newBefore[from]},${newCount} @@\n${rows.join("\n")}`,
    );
    position = end + 1;
  }
  return hunks;
};

const unifiedPatch = (path: string, before: string, after: string): string | undefined => {
  const hunks = hunksFor(splitLines(before), splitLines(after));
  if (hunks.length === 0) return undefined;
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${hunks.join("\n")}`;
};

const addedPatch = (path: string, content: string): string | undefined => {
  const lines = splitLines(content);
  if (lines.length === 0) return undefined;
  const rows = lines.map((line) => `+${line}`);
  return (
    `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n` +
    `@@ -0,0 +1,${lines.length} @@\n${rows.join("\n")}`
  );
};

interface FileState {
  exists: boolean;
  content?: string;
}

interface CachedFile {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  state: FileState;
}

const fileCache = new Map<string, CachedFile>();

/** Drop cached file reads (tests and explicit cache resets). */
export const clearPendingCache = (): void => {
  fileCache.clear();
};

const readExisting = (absolutePath: string): FileState => {
  try {
    const stats = statSync(absolutePath);
    if (!stats.isFile() || stats.size > MAX_PREVIEW_BYTES) return { exists: true };
    const cached = fileCache.get(absolutePath);
    if (cached && cached.mtimeMs === stats.mtimeMs && cached.ctimeMs === stats.ctimeMs && cached.size === stats.size) {
      // Refresh insertion order so a hot file stays in the bounded cache.
      fileCache.delete(absolutePath);
      fileCache.set(absolutePath, cached);
      return cached.state;
    }
    const state: FileState = { exists: true, content: readFileSync(absolutePath, "utf8") };
    if (fileCache.size >= FILE_CACHE_LIMIT) {
      const oldest = fileCache.keys().next();
      if (!oldest.done) fileCache.delete(oldest.value);
    }
    fileCache.set(absolutePath, { mtimeMs: stats.mtimeMs, ctimeMs: stats.ctimeMs, size: stats.size, state });
    return state;
  } catch {
    return { exists: false };
  }
};

const isWithin = (base: string, target: string): boolean => {
  const rel = relative(base, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

/**
 * Project what an `edit` or `write` call will change, from the current file on
 * disk and the arguments received so far. Returns undefined when no safe
 * projection can be made (missing file, unmatched edit, path outside cwd, …).
 */
export const pendingPreview = (
  tool: "edit" | "write",
  args: unknown,
  cwd: string,
): PendingPreview | undefined => {
  const rawPath = pathOf(args);
  if (!rawPath) return undefined;

  const base = resolve(cwd);
  const absolutePath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(base, rawPath);
  if (!isWithin(base, absolutePath)) return undefined;

  if (tool === "write") {
    const record = toRecord(args);
    const content = record && typeof record.content === "string" ? record.content : undefined;
    if (content === undefined) return undefined;

    const existing = readExisting(absolutePath);
    if (!existing.exists) {
      const patch = addedPatch(rawPath, content);
      return patch ? { path: rawPath, patch, label: "pending create" } : undefined;
    }
    if (existing.content === undefined || existing.content === content) return undefined;

    const patch = unifiedPatch(rawPath, existing.content, content);
    return patch ? { path: rawPath, patch, label: "pending overwrite" } : undefined;
  }

  const edits = pendingEdits(args);
  if (!edits) return undefined;
  const existing = readExisting(absolutePath);
  if (!existing.exists || existing.content === undefined) return undefined;

  const next = applyPendingEdits(existing.content, edits);
  if (next === undefined || next === existing.content) return undefined;

  const patch = unifiedPatch(rawPath, existing.content, next);
  return patch ? { path: rawPath, patch, label: "pending edit" } : undefined;
};
