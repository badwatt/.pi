import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyPendingEdits, clearPendingCache, pendingEdits, pendingPreview } from "./pending.ts";

const withDir = (fn: (dir: string) => void): void => {
  const dir = mkdtempSync(join(tmpdir(), "pierre-pending-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test("pendingEdits accepts edits arrays, legacy shapes and rejects malformed input", () => {
  assert.deepEqual(pendingEdits({ edits: [{ oldText: "a", newText: "b" }, { oldText: 1, newText: "x" }, null] }), [
    { oldText: "a", newText: "b" },
  ]);
  assert.deepEqual(pendingEdits({ oldText: "a", newText: "b" }), [{ oldText: "a", newText: "b" }]);
  assert.deepEqual(pendingEdits({ edits: [{ oldText: "only" }], oldText: "a", newText: "b" }), [
    { oldText: "a", newText: "b" },
  ]);
  assert.equal(pendingEdits({ edits: [{ oldText: "only" }] }), undefined);
  assert.equal(pendingEdits({}), undefined);
  assert.equal(pendingEdits(null), undefined);
  assert.equal(pendingEdits([]), undefined);
});

test("applyPendingEdits handles unique replacements, line endings, BOM and rejects bad matches", () => {
  assert.equal(applyPendingEdits("a", []), undefined);
  assert.equal(applyPendingEdits("a", [{ oldText: "", newText: "b" }]), undefined);
  assert.equal(applyPendingEdits("a", [{ oldText: "z", newText: "b" }]), undefined);
  assert.equal(applyPendingEdits("aa", [{ oldText: "a", newText: "b" }]), undefined);

  // Two edits, both matched against the original content and disjoint.
  assert.equal(
    applyPendingEdits("one two three", [
      { oldText: "three", newText: "3" },
      { oldText: "one", newText: "1" },
    ]),
    "1 two 3",
  );

  // Overlapping regions are rejected.
  assert.equal(
    applyPendingEdits("abcdef", [
      { oldText: "abcd", newText: "x" },
      { oldText: "cdef", newText: "y" },
    ]),
    undefined,
  );

  // CRLF and BOM survive the projection.
  assert.equal(applyPendingEdits("\uFEFFa\r\nb\r\n", [{ oldText: "a\nb", newText: "a\nc" }]), "\uFEFFa\r\nc\r\n");
  assert.equal(applyPendingEdits("a\nb\n", [{ oldText: "b", newText: "c" }]), "a\nc\n");
});

test("pendingPreview projects write creates and overwrites", () => {
  withDir((dir) => {
    const created = pendingPreview("write", { path: "new.ts", content: "one\ntwo\n" }, dir);
    assert.equal(created?.label, "pending create");
    assert.match(created?.patch ?? "", /new file mode 100644/);
    assert.match(created?.patch ?? "", /^\+one$/m);
    assert.match(created?.patch ?? "", /^\+two$/m);

    // Empty file creation has no visible rows.
    assert.equal(pendingPreview("write", { path: "empty.ts", content: "" }, dir), undefined);
    assert.equal(pendingPreview("write", { path: "empty.ts", content: "   " }, dir)?.label, "pending create");

    writeFileSync(join(dir, "a.txt"), "old\nkeep\n");
    const overwrite = pendingPreview("write", { path: "a.txt", content: "new\nkeep\n" }, dir);
    assert.equal(overwrite?.label, "pending overwrite");
    assert.match(overwrite?.patch ?? "", /^-old$/m);
    assert.match(overwrite?.patch ?? "", /^\+new$/m);

    // Same content, trailing-newline-only difference, directory and unreadable files yield no preview.
    assert.equal(pendingPreview("write", { path: "a.txt", content: "old\nkeep\n" }, dir), undefined);
    assert.equal(pendingPreview("write", { path: "a.txt", content: "old\nkeep" }, dir), undefined);

    const big = join(dir, "big.txt");
    writeFileSync(big, "x");
    truncateSync(big, 1_000_001);
    assert.equal(pendingPreview("write", { path: "big.txt", content: "y" }, dir), undefined);
    mkdirSync(join(dir, "sub"));
    assert.equal(pendingPreview("write", { path: "sub", content: "y" }, dir), undefined);

    // Path outside the workspace and malformed inputs are refused.
    assert.equal(pendingPreview("write", { path: "../escape.txt", content: "y" }, dir), undefined);
    assert.equal(pendingPreview("write", { path: "a.txt" }, dir), undefined);
    assert.equal(pendingPreview("write", { file_path: "alt.txt", content: "alt\n" }, dir)?.label, "pending create");
    assert.equal(pendingPreview("write", "bad", dir), undefined);
    assert.equal(pendingPreview("write", { path: "  ", content: "x" }, dir), undefined);
  });
});

test("pendingPreview projects edits with multiple hunks and rejects unsafe projections", () => {
  withDir((dir) => {
    const lines = Array.from({ length: 20 }, (_, index) => `row-${String(index + 1).padStart(2, "0")}`);
    writeFileSync(join(dir, "code.txt"), `${lines.join("\n")}\n`);

    const first = pendingPreview(
      "edit",
      { path: "code.txt", edits: [{ oldText: "row-02", newText: "row two" }, { oldText: "row-18", newText: "row eighteen" }] },
      dir,
    );
    assert.equal(first?.label, "pending edit");
    assert.equal((first?.patch.match(/^@@ /gm) ?? []).length, 2);
    assert.match(first?.patch ?? "", /^-row-02$/m);
    assert.match(first?.patch ?? "", /^\+row two$/m);

    const legacy = pendingPreview("edit", { file_path: "code.txt", oldText: "row-05", newText: "row five" }, dir);
    assert.match(legacy?.patch ?? "", /^\+row five$/m);

    const deletion = pendingPreview("edit", { path: "code.txt", oldText: "row-03\n", newText: "" }, dir);
    assert.equal(deletion?.label, "pending edit");
    assert.match(deletion?.patch ?? "", /^-row-03$/m);
    assert.doesNotMatch(deletion?.patch ?? "", /^\+(?!\+\+)/m);

    // Unmatched, duplicate, unchanged and missing-file projections have no preview.
    assert.equal(pendingPreview("edit", { path: "code.txt", edits: [{ oldText: "row-nope", newText: "x" }] }, dir), undefined);
    assert.equal(pendingPreview("edit", { path: "code.txt", edits: [{ oldText: "row-", newText: "x" }] }, dir), undefined);
    assert.equal(pendingPreview("edit", { path: "code.txt", edits: [{ oldText: "row-02", newText: "row-02" }] }, dir), undefined);
    assert.equal(pendingPreview("edit", { path: "missing.txt", oldText: "a", newText: "b" }, dir), undefined);
    assert.equal(pendingPreview("edit", { path: "code.txt" }, dir), undefined);
    assert.equal(pendingPreview("edit", null, dir), undefined);
  });
});

test("pendingPreview caches file reads and refreshes them when the file changes", () => {
  withDir((dir) => {
    clearPendingCache();
    const file = join(dir, "cached.txt");
    writeFileSync(file, "one\n");
    const args = { path: "cached.txt", oldText: "one", newText: "two" };
    assert.match(pendingPreview("edit", args, dir)?.patch ?? "", /^\+two$/m);
    // A second projection of the unchanged file is a cache hit.
    assert.match(pendingPreview("edit", args, dir)?.patch ?? "", /^\+two$/m);
    // A changed file (new mtime/ctime/size) is re-read and the old cache entry replaced.
    writeFileSync(file, "one\nmore\n");
    assert.match(pendingPreview("edit", args, dir)?.patch ?? "", /^\+two$/m);
    // 32 further files exercise cache eviction.
    for (let index = 0; index < 33; index++) {
      writeFileSync(join(dir, `f${index}.txt`), "x\n");
      assert.equal(pendingPreview("write", { path: `f${index}.txt`, content: "y\n" }, dir)?.label, "pending overwrite");
    }
    clearPendingCache();
    assert.match(pendingPreview("edit", args, dir)?.patch ?? "", /^\+two$/m);
  });
});

test("pendingPreview falls back to a block diff past the LCS cell limit", () => {
  withDir((dir) => {
    const before = Array.from({ length: 600 }, (_, index) => `old-${index}`).join("\n");
    const after = Array.from({ length: 600 }, (_, index) => `new-${index}`).join("\n");
    writeFileSync(join(dir, "huge.txt"), `${before}\n`);

    const preview = pendingPreview("edit", { path: "huge.txt", oldText: before, newText: after }, dir);
    assert.equal(preview?.label, "pending edit");
    assert.match(preview?.patch ?? "", /^-old-0$/m);
    assert.match(preview?.patch ?? "", /^\+new-0$/m);
    // Context around an unchanged suffix keeps the fallback diff anchored.
    assert.match(preview?.patch ?? "", /@@ /);
  });
});
