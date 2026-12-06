import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
    const result = await collectChanges(cwd, activity, baseline.dirtyPaths, true);
    assert.equal(result.changed, true);
    assert.match(result.summary, /could not be compared/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("review summary includes staged tracked edits", async () => {
  await withRepo(async (cwd) => {
    const baseline = await snapshotTree(cwd);
    writeFileSync(join(cwd, "base.txt"), "staged worker edit\n");
    execFileSync("git", ["add", "base.txt"], { cwd });
    const activity = emptyActivity();
    noteActivity(activity, "ctx_shell", { command: "git add" });
    const { treeChanged } = await didChange(cwd, baseline);
    const result = await collectChanges(cwd, activity, baseline.dirtyPaths, treeChanged);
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
    const result = await collectChanges(cwd, activity, baseline.dirtyPaths, treeChanged);
    assert.equal(result.changed, true);
    assert.match(result.summary, /new worker text/);
  });
});

test("named and command-only collection exclude unrelated pre-existing dirt", async () => {
  await withRepo(async (cwd) => {
    writeFileSync(join(cwd, "unrelated.txt"), "PREEXISTING SECRET-LIKE CONTENT\n");
    const baseline = await snapshotTree(cwd);
    writeFileSync(join(cwd, "base.txt"), "worker changed this\n");
    const { treeChanged } = await didChange(cwd, baseline);

    const named = emptyActivity();
    noteActivity(named, "ctx_edit", { path: "base.txt" });
    const namedResult = await collectChanges(cwd, named, baseline.dirtyPaths, treeChanged);
    assert.match(namedResult.summary, /worker changed this/);
    assert.doesNotMatch(namedResult.summary, /PREEXISTING SECRET-LIKE CONTENT/);
    assert.doesNotMatch(namedResult.summary, /unrelated\.txt/);

    const commands = emptyActivity();
    noteActivity(commands, "ctx_shell", { command: "write base.txt" });
    const commandResult = await collectChanges(cwd, commands, baseline.dirtyPaths, treeChanged);
    assert.match(commandResult.summary, /worker changed this/);
    assert.doesNotMatch(commandResult.summary, /PREEXISTING SECRET-LIKE CONTENT/);
    assert.doesNotMatch(commandResult.summary, /unrelated\.txt/);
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
    const result = await collectChanges(cwd, activity, baseline.dirtyPaths, treeChanged);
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
    const stagedResult = await collectChanges(cwd, activity, baseline.dirtyPaths, false);
    assert.equal(stagedResult.changed, false);
    execFileSync("git", ["commit", "-qm", "commit existing bytes"], { cwd });
    const committed = await snapshotTree(cwd, baseline.dirtyPaths);
    assert.equal(committed.fingerprint, baseline.fingerprint);
    noteActivity(activity, "ctx_shell", { command: "git commit" });
    const result = await collectChanges(cwd, activity, baseline.dirtyPaths, false);
    assert.equal(result.changed, false);
  });
});

test("untracked previews omit symlinks, binaries, secrets, and oversized files", async () => {
  await withRepo(async (cwd) => {
    const baseline = await snapshotTree(cwd);
    writeFileSync(join(cwd, "base.txt"), "api_key=TRACKED_SECRET_VALUE\n");
    writeFileSync(join(cwd, "ordinary.txt"), "SAFE TEXT\n");
    writeFileSync(join(cwd, ".env"), "PRIVATE_KEY_CONTENT\n");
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
    const result = await collectChanges(cwd, activity, baseline.dirtyPaths, treeChanged);
    assert.match(result.summary, /SAFE TEXT/);
    assert.doesNotMatch(result.summary, /PRIVATE KEY CONTENT/);
    assert.doesNotMatch(result.summary, /PRIVATE_KEY_CONTENT/);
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
