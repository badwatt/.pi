import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_DIFF_CHARS,
  emptyActivity,
  hasActivity,
  noteActivity,
  renderChangeSummary,
  touchedPaths,
  treeFingerprint,
  truncate,
} from "../src/changes.ts";

test("edit and write name their files; a rejected call would not even get here", () => {
  assert.deepEqual(touchedPaths("write", { path: "src/a.ts", content: "x" }), ["src/a.ts"]);
  assert.deepEqual(
    touchedPaths("edit", { path: "src/b.ts", edits: [{ oldText: "a", newText: "b" }] }),
    ["src/b.ts"],
  );
  // A read tool never counts as a change.
  assert.deepEqual(touchedPaths("read", { path: "src/a.ts" }), []);
  assert.deepEqual(touchedPaths("write", null), []);
  assert.deepEqual(touchedPaths("write", { path: "   " }), []);
});

test("a command is activity but not a named change", () => {
  const activity = emptyActivity();
  noteActivity(activity, "bash", { command: "ls -la" });
  assert.equal(activity.ranCommands, true);
  assert.deepEqual(activity.files, []);
  // It counts as "not silent": `ls` and `sed -i` are the same tool.
  assert.equal(hasActivity(activity), true);
});

test("lean-ctx shell aliases count as command activity", () => {
  for (const tool of ["ctx_shell", "shell"]) {
    const activity = emptyActivity();
    noteActivity(activity, tool, { command: "git status" });
    assert.equal(activity.ranCommands, true, tool);
    assert.deepEqual(activity.files, [], tool);
    assert.equal(hasActivity(activity), true, tool);
  }
});

test("lean-ctx edit tools record top-level and batch paths", () => {
  assert.deepEqual(touchedPaths("ctx_edit", { path: "src/a.ts", old_string: "x", new_string: "y" }), ["src/a.ts"]);
  assert.deepEqual(touchedPaths("ctx_patch", { path: "src/a.ts", op: "replace_unique" }), ["src/a.ts"]);
  assert.deepEqual(
    touchedPaths("ctx_patch", { ops: [{ path: "src/a.ts" }, { path: "src/b.ts" }, { line: 5 }] }),
    ["src/a.ts", "src/b.ts"],
  );
  assert.deepEqual(
    touchedPaths("ctx_patch", { path: "src/root.ts", ops: [{ path: "src/other.ts" }] }),
    ["src/root.ts", "src/other.ts"],
  );
});

test("read-only, unknown, and dry-run lean-ctx calls are not write activity", () => {
  const activity = emptyActivity();
  noteActivity(activity, "ctx_patch", { path: "src/a.ts", dry_run: true });
  noteActivity(activity, "ctx_grep", { pattern: "x" });
  noteActivity(activity, "unknown_tool", { path: "src/b.ts" });
  assert.deepEqual(touchedPaths("ctx_patch", { ops: [{ path: "src/a.ts" }], dry_run: true }), []);
  assert.equal(hasActivity(activity), false);
});

test("lean-ctx paths accumulate without duplicates", () => {
  const activity = emptyActivity();
  noteActivity(activity, "ctx_edit", { path: "a.ts" });
  noteActivity(activity, "ctx_patch", { ops: [{ path: "a.ts" }, { path: "b.ts" }] });
  assert.deepEqual(activity.files, ["a.ts", "b.ts"]);
});

test("files accumulate without duplicates", () => {
  const activity = emptyActivity();
  noteActivity(activity, "write", { path: "a.ts" });
  noteActivity(activity, "write", { path: "a.ts" });
  noteActivity(activity, "edit", { edits: [{ path: "b.ts" }] });
  assert.deepEqual(activity.files, ["a.ts", "b.ts"]);
  assert.equal(hasActivity(activity), true);
});

test("an untouched worker has no activity at all", () => {
  const activity = emptyActivity();
  noteActivity(activity, "edit", {});
  assert.equal(hasActivity(activity), false);
});

test("the summary says explicitly when nothing changed", () => {
  const silent = renderChangeSummary({ activity: emptyActivity() });
  assert.match(silent, /none\./);
  assert.match(silent, /edited no files/);

  const commands = emptyActivity();
  noteActivity(commands, "bash", { command: "sed -i s/a/b/ f.ts" });
  assert.match(renderChangeSummary({ activity: commands }), /cannot be ruled out/);
});

test("the summary carries the git detail when there is any", () => {
  const activity = emptyActivity();
  noteActivity(activity, "write", { path: "f.ts" });
  const summary = renderChangeSummary({
    activity,
    status: " M f.ts",
    stat: " f.ts | 2 +-",
    diff: "-old\n+new",
  });
  assert.match(summary, /- f\.ts/);
  assert.match(summary, /git status --short/);
  assert.match(summary, /git diff --stat/);
  assert.match(summary, /\+new/);
});

test("a long diff is truncated rather than shipped whole", () => {
  const long = "x".repeat(MAX_DIFF_CHARS + 500);
  const out = truncate(long);
  assert.ok(out.length < long.length);
  assert.match(out, /truncated/);
  assert.equal(truncate("short"), "short");
});

test("the fingerprint tells content apart from index and HEAD", () => {
  // Same bytes -> same identity, whatever the surrounding whitespace noise.
  assert.equal(treeFingerprint("diff a", "new.ts"), treeFingerprint("diff a", "new.ts"));
  // A commit flips the index, not the content: `git diff` stays put, so the
  // fingerprint must not move either.
  assert.equal(treeFingerprint("diff a", null), treeFingerprint("diff a", ""));
  // New content is a new identity.
  assert.notEqual(treeFingerprint("diff a", null), treeFingerprint("diff b", null));
  assert.notEqual(treeFingerprint(null, null), treeFingerprint("", null));
  // Unreadable tree: null, so the caller falls back to the ledger.
  assert.equal(treeFingerprint(null, null), null);
});
