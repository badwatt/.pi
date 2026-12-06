import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { emptyActivity, noteActivity } from "../src/changes.ts";
import { collectChanges, snapshotTree } from "../src/git.ts";

const withRepo = async (run: (cwd: string) => Promise<void>): Promise<void> => {
  const cwd = mkdtempSync(join(tmpdir(), "autorouter-git-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd });
    execFileSync("git", ["config", "user.name", "Test"], { cwd });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd });
    writeFileSync(join(cwd, "base.txt"), "base\n");
    execFileSync("git", ["add", "base.txt"], { cwd });
    execFileSync("git", ["commit", "-qm", "base"], { cwd });
    await run(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
};

const didChange = async (cwd: string, baseline: Awaited<ReturnType<typeof snapshotTree>>) => {
  const current = await snapshotTree(cwd, baseline.dirtyPaths);
  return { current, treeChanged: baseline.fingerprint !== null && current.fingerprint !== baseline.fingerprint };
};

test("an unavailable Git tree does not silently classify command activity as unchanged", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "autorouter-no-git-"));
  try {
    const baseline = await snapshotTree(cwd);
    assert.equal(baseline.fingerprint, null);
    const activity = emptyActivity();
    noteActivity(activity, "ctx_shell", { command: "write" });
    const result = await collectChanges(cwd, activity, baseline.dirtyPaths, true, false);
    assert.equal(result.changed, true);
    assert.match(result.summary, /baseline or current snapshot was unavailable/);
    assert.match(result.summary, /no file content was sent/);
    const unknownTree = await collectChanges(cwd, emptyActivity(), baseline.dirtyPaths, true, false);
    assert.equal(unknownTree.changed, true);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a failed task-start snapshot stays metadata-only if Git becomes available later", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "autorouter-recovered-git-"));
  try {
    const baseline = await snapshotTree(cwd);
    assert.equal(baseline.fingerprint, null);
    execFileSync("git", ["init", "-q"], { cwd });
    execFileSync("git", ["config", "user.name", "Test"], { cwd });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd });
    writeFileSync(join(cwd, "base.txt"), "base\n");
    execFileSync("git", ["add", "base.txt"], { cwd });
    execFileSync("git", ["commit", "-qm", "base"], { cwd });
    writeFileSync(join(cwd, "worker.txt"), "MUST NOT BE SENT WITHOUT BASELINE");
    const activity = emptyActivity();
    noteActivity(activity, "ctx_shell", { command: "write worker.txt" });
    const result = await collectChanges(cwd, activity, baseline.dirtyPaths, true, false);
    assert.equal(result.changed, true);
    assert.match(result.summary, /baseline or current snapshot was unavailable/);
    assert.doesNotMatch(result.summary, /MUST NOT BE SENT WITHOUT BASELINE/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("no tool activity never widens review to unrelated working-tree paths", async () => {
  await withRepo(async (cwd) => {
    const baseline = await snapshotTree(cwd);
    writeFileSync(join(cwd, "unrelated.txt"), "READ_ONLY_WORKER_MUST_NOT_SEND_THIS");
    const current = await snapshotTree(cwd, baseline.dirtyPaths);
    const result = await collectChanges(cwd, emptyActivity(), baseline.dirtyPaths, baseline.fingerprint !== current.fingerprint, true);
    assert.equal(result.changed, true);
    assert.doesNotMatch(result.summary, /READ_ONLY_WORKER_MUST_NOT_SEND_THIS/);
    assert.doesNotMatch(result.summary, /unrelated\.txt/);
  });
});

test("omitting the baseline argument fails closed even inside a Git repository", async () => {
  await withRepo(async (cwd) => {
    writeFileSync(join(cwd, "unrelated.txt"), "OMITTED_BASELINE_MUST_NOT_LEAK");
    const activity = emptyActivity();
    noteActivity(activity, "ctx_shell", { command: "write unrelated.txt" });
    const result = await collectChanges(cwd, activity);
    assert.equal(result.changed, true);
    assert.match(result.summary, /baseline or current snapshot was unavailable/);
    assert.doesNotMatch(result.summary, /OMITTED_BASELINE_MUST_NOT_LEAK/);
  });
});

test("a changed Git worktree root fails closed", async () => {
  await withRepo(async (root) => {
    const baseline = await snapshotTree(root);
    const inner = join(root, "inner");
    mkdirSync(inner);
    execFileSync("git", ["init", "-q"], { cwd: inner });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: inner });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: inner });
    writeFileSync(join(inner, "base.txt"), "inner base\n");
    execFileSync("git", ["add", "base.txt"], { cwd: inner });
    execFileSync("git", ["commit", "-qm", "inner base"], { cwd: inner });
    writeFileSync(join(inner, "worker.txt"), "CHANGED_ROOT_CONTENT_MUST_NOT_LEAK");
    const activity = emptyActivity();
    noteActivity(activity, "ctx_shell", { command: "write worker.txt" });
    const result = await collectChanges(inner, activity, baseline.dirtyPaths, true, true, baseline.root);
    assert.equal(result.changed, true);
    assert.match(result.summary, /baseline or current snapshot was unavailable/);
    assert.doesNotMatch(result.summary, /CHANGED_ROOT_CONTENT_MUST_NOT_LEAK/);
  });
});

test("explicit paths remain relative to a nested Pi cwd", async () => {
  await withRepo(async (root) => {
    const cwd = join(root, "nested");
    mkdirSync(cwd);
    const baseline = await snapshotTree(cwd);
    writeFileSync(join(cwd, "worker.txt"), "nested worker change");
    const activity = emptyActivity();
    noteActivity(activity, "ctx_edit", { path: "worker.txt" });
    const { treeChanged } = await didChange(cwd, baseline);
    const result = await collectChanges(cwd, activity, baseline.dirtyPaths, treeChanged, true);
    assert.match(result.summary, /nested worker change/);
    assert.equal(result.changed, true);
  });
});

test("nested-cwd baseline paths exclude a dirty file without matching its sibling", async () => {
  await withRepo(async (root) => {
    mkdirSync(join(root, "nested"));
    mkdirSync(join(root, "sibling"));
    writeFileSync(join(root, "nested", "same.txt"), "nested initial\n");
    writeFileSync(join(root, "sibling", "same.txt"), "sibling initial\n");
    execFileSync("git", ["add", "nested/same.txt", "sibling/same.txt"], { cwd: root });
    execFileSync("git", ["commit", "-qm", "add same-named files"], { cwd: root });
    const cwd = join(root, "nested");
    writeFileSync(join(cwd, "same.txt"), "PRETASK_NESTED_DIRTY_MARKER\n");
    const baseline = await snapshotTree(cwd);
    assert.ok(baseline.dirtyPaths.includes("nested/same.txt"));
    writeFileSync(join(cwd, "same.txt"), "WORKER_NESTED_FILE_MARKER\n");
    writeFileSync(join(root, "sibling", "same.txt"), "SIBLING_CONCURRENT_MARKER\n");
    const current = await snapshotTree(cwd, baseline.dirtyPaths);
    const named = emptyActivity();
    noteActivity(named, "ctx_edit", { path: "same.txt" });
    const namedResult = await collectChanges(cwd, named, baseline.dirtyPaths, baseline.fingerprint !== current.fingerprint, true);
    assert.doesNotMatch(namedResult.summary, /PRETASK_NESTED_DIRTY_MARKER/);
    assert.doesNotMatch(namedResult.summary, /WORKER_NESTED_FILE_MARKER/);
    assert.doesNotMatch(namedResult.summary, /SIBLING_CONCURRENT_MARKER/);

    const activity = emptyActivity();
    noteActivity(activity, "ctx_shell", { command: "write files" });
    const result = await collectChanges(cwd, activity, baseline.dirtyPaths, baseline.fingerprint !== current.fingerprint, true);
    assert.doesNotMatch(result.summary, /PRETASK_NESTED_DIRTY_MARKER/);
    assert.doesNotMatch(result.summary, /WORKER_NESTED_FILE_MARKER/);
    assert.match(result.summary, /SIBLING_CONCURRENT_MARKER/);
    assert.match(result.summary, /observed during this task \(not proven worker edits\)/);
  });
});

test("directory activity never recursively includes its contents", async () => {
  await withRepo(async (root) => {
    mkdirSync(join(root, "nested"));
    writeFileSync(join(root, "nested", "private.txt"), "DIRECTORY_RECURSION_MARKER");
    const baseline = await snapshotTree(root);
    const activity = emptyActivity();
    noteActivity(activity, "ctx_edit", { path: "nested" });
    const current = await snapshotTree(root, baseline.dirtyPaths);
    const result = await collectChanges(root, activity, baseline.dirtyPaths, baseline.fingerprint !== current.fingerprint, true);
    assert.match(result.summary, /no usable in-repository regular-file paths/);
    assert.doesNotMatch(result.summary, /DIRECTORY_RECURSION_MARKER/);
  });
});

test("review summary includes staged tracked edits", async () => {
  await withRepo(async (cwd) => {
    const baseline = await snapshotTree(cwd);
    writeFileSync(join(cwd, "base.txt"), "staged worker edit\n");
    execFileSync("git", ["add", "base.txt"], { cwd });
    const activity = emptyActivity();
    noteActivity(activity, "ctx_shell", { command: "git add" });
    const { treeChanged } = await didChange(cwd, baseline);
    const result = await collectChanges(cwd, activity, baseline.dirtyPaths, treeChanged, true);
    assert.equal(result.changed, true);
    assert.match(result.summary, /staged worker edit/);
  });
});

test("review summary includes bounded text from a new untracked file", async () => {
  await withRepo(async (cwd) => {
    const baseline = await snapshotTree(cwd);
    writeFileSync(join(cwd, "new.txt"), "new worker text\n");
    const activity = emptyActivity();
    noteActivity(activity, "ctx_edit", { path: "new.txt" });
    const { treeChanged } = await didChange(cwd, baseline);
    const result = await collectChanges(cwd, activity, baseline.dirtyPaths, treeChanged, true);
    assert.equal(result.changed, true);
    assert.match(result.summary, /new worker text/);
  });
});

test("exact pathspecs keep glob characters literal and exclude sibling files", async () => {
  await withRepo(async (cwd) => {
    const baseline = await snapshotTree(cwd);
    writeFileSync(join(cwd, "literal[1].txt"), "EXACT_LITERAL_PATH_MARKER");
    writeFileSync(join(cwd, "literal1.txt"), "GLOB_SIBLING_MUST_NOT_LEAK");
    const activity = emptyActivity();
    noteActivity(activity, "ctx_edit", { path: "literal[1].txt" });
    const current = await snapshotTree(cwd, baseline.dirtyPaths);
    const result = await collectChanges(cwd, activity, baseline.dirtyPaths, baseline.fingerprint !== current.fingerprint, true);
    assert.match(result.summary, /EXACT_LITERAL_PATH_MARKER/);
    assert.doesNotMatch(result.summary, /GLOB_SIBLING_MUST_NOT_LEAK/);
  });
});

test("named and command-only collection exclude unrelated pre-existing dirt", async () => {
  await withRepo(async (cwd) => {
    writeFileSync(join(cwd, "unrelated.txt"), "PREEXISTING SECRET-LIKE CONTENT\n");
    const baseline = await snapshotTree(cwd);
    writeFileSync(join(cwd, "base.txt"), "worker changed this\n");
    writeFileSync(join(cwd, "concurrent.txt"), "CONCURRENT UNRELATED MARKER\n");
    const { treeChanged } = await didChange(cwd, baseline);

    const named = emptyActivity();
    noteActivity(named, "ctx_edit", { path: "base.txt" });
    const namedResult = await collectChanges(cwd, named, baseline.dirtyPaths, treeChanged, true);
    assert.match(namedResult.summary, /worker changed this/);
    assert.doesNotMatch(namedResult.summary, /PREEXISTING SECRET-LIKE CONTENT/);
    assert.doesNotMatch(namedResult.summary, /unrelated\.txt/);
    assert.doesNotMatch(namedResult.summary, /CONCURRENT UNRELATED MARKER/);

    const commands = emptyActivity();
    noteActivity(commands, "ctx_shell", { command: "write base.txt" });
    const commandResult = await collectChanges(cwd, commands, baseline.dirtyPaths, treeChanged, true);
    assert.match(commandResult.summary, /worker changed this/);
    assert.doesNotMatch(commandResult.summary, /PREEXISTING SECRET-LIKE CONTENT/);
    assert.doesNotMatch(commandResult.summary, /unrelated\.txt/);
    assert.match(commandResult.summary, /observed during this task \(not proven worker edits\)/);
  });
});

test("an unusable explicit path does not widen review to unrelated dirty paths", async () => {
  await withRepo(async (cwd) => {
    const baseline = await snapshotTree(cwd);
    writeFileSync(join(cwd, "unrelated.txt"), "UNSCOPED_CONTENT_MARKER");
    const activity = emptyActivity();
    noteActivity(activity, "ctx_edit", { path: "../outside.txt" });
    const { treeChanged } = await didChange(cwd, baseline);
    const result = await collectChanges(cwd, activity, baseline.dirtyPaths, treeChanged, true);
    assert.equal(result.changed, true);
    assert.match(result.summary, /no usable in-repository regular-file paths/);
    assert.doesNotMatch(result.summary, /UNSCOPED_CONTENT_MARKER/);
  });
});

test("changing a pre-existing dirty path is reviewable without sending its old diff", async () => {
  await withRepo(async (cwd) => {
    writeFileSync(join(cwd, "base.txt"), "PREEXISTING CONTENT\n");
    const baseline = await snapshotTree(cwd);
    writeFileSync(join(cwd, "base.txt"), "worker changed pre-existing file\n");
    const { treeChanged } = await didChange(cwd, baseline);
    const activity = emptyActivity();
    noteActivity(activity, "ctx_edit", { path: "base.txt" });
    const result = await collectChanges(cwd, activity, baseline.dirtyPaths, treeChanged, true);
    assert.equal(result.changed, true);
    assert.match(result.summary, /Pre-existing dirty paths were excluded/);
    assert.doesNotMatch(result.summary, /PREEXISTING CONTENT/);
    assert.doesNotMatch(result.summary, /worker changed pre-existing file/);
  });
});

test("staging or committing existing bytes does not change the working-tree fingerprint", async () => {
  await withRepo(async (cwd) => {
    writeFileSync(join(cwd, "base.txt"), "already present before task\n");
    const baseline = await snapshotTree(cwd);
    execFileSync("git", ["add", "base.txt"], { cwd });
    const staged = await snapshotTree(cwd, baseline.dirtyPaths);
    assert.equal(staged.fingerprint, baseline.fingerprint);
    const activity = emptyActivity();
    noteActivity(activity, "ctx_shell", { command: "git add" });
    const stagedResult = await collectChanges(cwd, activity, baseline.dirtyPaths, false, true);
    assert.equal(stagedResult.changed, false);
    execFileSync("git", ["commit", "-qm", "commit existing bytes"], { cwd });
    const committed = await snapshotTree(cwd, baseline.dirtyPaths);
    assert.equal(committed.fingerprint, baseline.fingerprint);
    noteActivity(activity, "ctx_shell", { command: "git commit" });
    const result = await collectChanges(cwd, activity, baseline.dirtyPaths, false, true);
    assert.equal(result.changed, false);
  });
});

test("special files are skipped without blocking the review", async (t) => {
  if (process.platform === "win32") return t.skip("mkfifo is not available on Windows");
  await withRepo(async (cwd) => {
    const baseline = await snapshotTree(cwd);
    const fifo = join(cwd, "pipe");
    execFileSync("mkfifo", [fifo]);
    const activity = emptyActivity();
    noteActivity(activity, "ctx_shell", { command: "create pipe" });
    const started = Date.now();
    const current = await snapshotTree(cwd, ["pipe"]);
    const treeChanged = baseline.fingerprint !== current.fingerprint;
    const result = await collectChanges(cwd, activity, baseline.dirtyPaths, treeChanged, true);
    assert.ok(Date.now() - started < 2_000, "special-file inspection must be bounded");
    assert.doesNotMatch(result.summary, /pipe contents/);
  });
});

test("untracked previews omit symlinks, binaries, secrets, and oversized files", async () => {
  await withRepo(async (cwd) => {
    const baseline = await snapshotTree(cwd);
    writeFileSync(join(cwd, "base.txt"), "api_key=TRACKED_SECRET_VALUE\n");
    writeFileSync(join(cwd, "ordinary.txt"), "SAFE TEXT\n");
    writeFileSync(join(cwd, ".env"), "PRIVATE_KEY_CONTENT\n");
    mkdirSync(join(cwd, "config"));
    writeFileSync(join(cwd, "config", ".env.local"), "NESTED_ENV_SECRET_MARKER\n");
    writeFileSync(join(cwd, "id_rsa"), "PRIVATE KEY CONTENT\n");
    writeFileSync(join(cwd, "binary.dat"), Buffer.from([0, 1, 2]));
    writeFileSync(join(cwd, "invalid-utf8.dat"), Buffer.from([0xff, 0xfe]));
    writeFileSync(join(cwd, "large.txt"), "x".repeat(65 * 1024));
    const outside = mkdtempSync(join(tmpdir(), "autorouter-outside-"));
    writeFileSync(join(outside, "target.txt"), "DO NOT READ THROUGH LINK");
    symlinkSync(join(outside, "target.txt"), join(cwd, "link.txt"));
    const activity = emptyActivity();
    noteActivity(activity, "ctx_shell", { command: "create files" });
    const { treeChanged } = await didChange(cwd, baseline);
    const result = await collectChanges(cwd, activity, baseline.dirtyPaths, treeChanged, true);
    assert.match(result.summary, /SAFE TEXT/);
    assert.doesNotMatch(result.summary, /PRIVATE KEY CONTENT/);
    assert.doesNotMatch(result.summary, /PRIVATE_KEY_CONTENT/);
    assert.doesNotMatch(result.summary, /NESTED_ENV_SECRET_MARKER/);
    assert.doesNotMatch(result.summary, /TRACKED_SECRET_VALUE/);
    assert.match(result.summary, /REDACTED/);
    assert.doesNotMatch(result.summary, /DO NOT READ THROUGH LINK/);
    assert.equal(result.summary.includes("x".repeat(200)), false);
    assert.match(result.summary, /Sensitive paths were excluded/);
    assert.match(result.summary, /binary file/);
    assert.match(result.summary, /not a small regular file/);
    rmSync(outside, { recursive: true, force: true });
  });
});
