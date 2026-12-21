import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	activePathForGoal,
	archivedPathForGoal,
	isSafeActivePath,
	resolveGoalPath,
	sanitizeGoalPaths,
	ARCHIVED_GOALS_DIR,
	GOALS_DIR,
} from "../extensions/storage/goal-paths.ts";
import { parseGoalFileContent, serializeGoalFile } from "../extensions/storage/goal-file-format.ts";
import {
	atomicWriteGoalFile,
	archiveGoalFile,
	ensureDirectory,
	invalidateGoalPoolCache,
	mergeGoalPromptFromDisk,
	parseGoalFile,
	readActiveGoalPool,
	readActiveGoalPoolAsync,
	readActiveGoalPoolView,
	refreshActiveGoalPool,
	safeUnlinkGoalFile,
	writeActiveGoalFile,
} from "../extensions/storage/goal-files.ts";
import { acquireGoalLock, safeLockName } from "../extensions/storage/goal-lock.ts";
import {
	poolFromSnapshot,
	readPoolSnapshotAsync,
	readPoolSnapshotSync,
	snapshotMatchesDirAsync,
	snapshotMatchesDirSync,
	snapshotMatchesNames,
	updatePoolSnapshotSync,
	writePoolSnapshotAsync,
	writePoolSnapshotSync,
} from "../extensions/storage/goal-pool-snapshot.ts";
import { createGoal, normalizeGoalRecord } from "../extensions/goal-record.ts";
void createGoal; void normalizeGoalRecord;

const goal = (over: Record<string, unknown> = {}) => ({
	id: "g1",
	objective: "Objective line",
	status: "active",
	autoContinue: true,
	usage: { tokensUsed: 10, activeSeconds: 65 },
	sisyphus: false,
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
	...over,
}) as any;

const ctx = () => {
	const base = mkdtempSync(join(tmpdir(), "goal-files-"));
	const root = join(base, "goals");
	mkdirSync(root, { recursive: true });
	return { cwd: base, goalStorageRoot: root };
};

test("goal file serialization round-trips metadata, objective, tasks, contracts and pause blocks", () => {
	const record = goal({
		objective: "  Ship it  ",
		pauseReason: "waiting",
		pauseSuggestedAction: "resume",
		verificationContract: "  run tests  ",
		taskList: {
			blockCompletion: true,
			proposedAt: "p",
			tasks: [
				{ id: "t1", title: "Done", status: "complete", evidence: "tests pass", verificationContract: "v" },
				{ id: "t2", title: "Skip", status: "skipped", skipReason: "n/a" },
				{ id: "t3", title: "Todo", status: "pending", verificationContract: "contract" },
			],
		},
	});
	const text = serializeGoalFile(record);
	assert.match(text, /"version": 3/);
	assert.match(text, /# Goal Prompt/);
	assert.match(text, /- Verification contract: run tests/);
	assert.match(text, /- \[x\] t1: Done — evidence: tests pass/);
	assert.match(text, /- \[~\] t2: Skip — skipped: n\/a/);
	assert.match(text, /- \[ \] t3: Todo — contract: contract/);
	assert.match(text, /- Agent pause reason: waiting/);
	assert.match(text, /- Agent suggests: resume/);
	assert.match(text, /TASK GATE|blockCompletion: true/);

	const parsed = parseGoalFileContent(text);
	assert.ok(parsed);
	assert.equal(parsed!.objective, "Ship it");
	assert.equal(parsed!.verificationContract, "  run tests  ");
	assert.equal(parsed!.taskList?.tasks.length, 3);

	// User-edited body objective wins over the metadata header.
	const edited = text.replace("Ship it\n\n## Progress", "Hand edited objective\n\n## Progress");
	const parsedEdited = parseGoalFileContent(edited);
	assert.equal(parsedEdited?.objective, "Hand edited objective");
	// No "# Goal Prompt" section: the body text itself is the objective.
	const noHeading = serializeGoalFile(goal({ objective: "Meta objective" })).replace("# Goal Prompt", "# Other");
	assert.equal(parseGoalFileContent(noHeading)?.objective.startsWith("Meta objective") || parseGoalFileContent(noHeading)?.objective.includes("Meta objective"), true);
	// Missing section and empty body falls back to metadata objective.
	const emptyBody = `${JSON.stringify({ version: 3, ...goal({ objective: "From meta" }) })}`;
	assert.equal(parseGoalFileContent(emptyBody)?.objective, "From meta");
	const headingOnly = `${JSON.stringify({ version: 3, ...goal() })}\n\n# Goal Prompt\n\n## Progress\n\nx`;
	assert.equal(parseGoalFileContent(headingOnly)?.objective, "Objective line");
	// Malformed or missing header returns undefined; unparseable header returns undefined.
	assert.equal(parseGoalFileContent("no json here"), undefined);
	assert.equal(parseGoalFileContent("{ invalid }"), undefined);
	assert.equal(parseGoalFileContent("{ \"objective\": 5 } trailing")?.objective, "trailing");
	// Readable header with no usable objective returns null.
	assert.equal(parseGoalFileContent(`${JSON.stringify({ version: 3, status: "active" })}\n# Goal Prompt\n\n## Progress`), null);
	// Escaped braces/quotes inside JSON strings do not split the object.
	const tricky = serializeGoalFile(goal({ objective: 'brace } and quote " inside' }));
	assert.equal(parseGoalFileContent(tricky)?.objective, 'brace } and quote " inside');
	assert.equal(parseGoalFileContent('{"objective":"\\"}{\""}'), undefined);
});

test("goal paths validate, sanitize and derive active and archived names", () => {
	const c = ctx();
	assert.equal(isSafeActivePath(c, ".pi/goals/active_goal_1_a.md"), true);
	assert.equal(isSafeActivePath(c, ".pi/goals/archived/goal_1.md"), false);
	assert.equal(isSafeActivePath(c, ".pi/goals/sub/active_goal_1_a.md"), false);
	assert.equal(isSafeActivePath(c, "active_goal_1_a.md"), false);
	assert.equal(isSafeActivePath(c, ".pi/goals/../escape.md"), false);
	assert.equal(isSafeActivePath(c, "/abs/active_goal_1.md"), false);
	assert.equal(isSafeActivePath(c, ".pi/goals/active_goal_1.md\0"), false);
	assert.equal(isSafeActivePath(c, null), false);
	assert.equal(isSafeActivePath(c, undefined), false);

	const clean = sanitizeGoalPaths(c, goal({
		activePath: "/etc/passwd",
		archivedPath: ".pi/goals/archived/goal_x.md",
	}));
	assert.equal(clean.activePath, undefined);
	assert.equal(clean.archivedPath, ".pi/goals/archived/goal_x.md");
	const badArchived = sanitizeGoalPaths(c, goal({ activePath: ".pi/goals/active_goal_1_a.md", archivedPath: ".pi/goals/active_goal_1_a.md" }));
	assert.equal(badArchived.activePath, ".pi/goals/active_goal_1_a.md");
	assert.equal(badArchived.archivedPath, undefined);

	assert.throws(() => resolveGoalPath(c, ARCHIVED_GOALS_DIR, ".pi/goals/active_goal_1.md"), /escapes/);
	assert.equal(resolveGoalPath(c, GOALS_DIR, ".pi/goals/active_goal_1.md"), join(c.goalStorageRoot, "active_goal_1.md"));

	const activeName = activePathForGoal(c, goal({ activePath: undefined }));
	assert.match(activeName, /^\.pi\/goals\/active_goal_\d+_g1\.md$/);
	assert.equal(activePathForGoal(c, goal({ activePath: ".pi/goals/active_goal_1.md" })), ".pi/goals/active_goal_1.md");
	const archivedName = archivedPathForGoal(c, goal({ archivedPath: undefined }));
	assert.match(archivedName, /^\.pi\/goals\/archived\/goal_\d+_g1\.md$/);
	assert.equal(archivedPathForGoal(c, goal({ archivedPath: ".pi/goals/archived/goal_1.md" })), ".pi/goals/archived/goal_1.md");
	// Invalid timestamps fall back to now.
	const invalidDate = activePathForGoal(c, goal({ createdAt: "not-a-date" }));
	assert.match(invalidDate, /^\.pi\/goals\/active_goal_\d+_g1\.md$/);
	assert.equal(ARCHIVED_GOALS_DIR, ".pi/goals/archived");
});

test("goal files write, parse, archive, merge, unlink and pool caches", async () => {
	const c = ctx();
	invalidateGoalPoolCache();
	ensureDirectory(c, GOALS_DIR);
	assert.equal(existsSync(join(c.goalStorageRoot, "archived")), false);

	const g = goal({ objective: "First objective" });
	const written = writeActiveGoalFile(c, g);
	assert.ok(written.activePath);
	assert.equal(existsSync(join(c.goalStorageRoot, written.activePath!.split("/").pop()!)), true);
	const parsed = parseGoalFile(join(c.goalStorageRoot, "active_goal_1_g1.md"));
	assert.equal(parsed, null); // name does not matter for direct parse; filename missing
	const actual = parseGoalFile(join(c.goalStorageRoot, written.activePath!.split("/").pop()!));
	assert.equal(actual?.objective, "First objective");

	// parseGoalFile caches by mtime+size and ignores symlinks/missing files.
	const filePath = join(c.goalStorageRoot, written.activePath!.split("/").pop()!);
	assert.equal(parseGoalFile(filePath), actual);
	assert.equal(parseGoalFile(join(c.goalStorageRoot, "missing.md")), null);
	const link = join(c.goalStorageRoot, "link.md");
	symlinkSync(filePath, link);
	assert.equal(parseGoalFile(link), null);
	// Unreadable file returns null.
	const unreadable = join(c.goalStorageRoot, "active_goal_x_bad.md");
	writeFileSync(unreadable, "{null}");
	assert.equal(parseGoalFile(unreadable), null);

	// atomicWriteGoalFile refuses symlink targets.
	const linkRel = ".pi/goals/active_goal_link.md";
	symlinkSync(filePath, join(c.goalStorageRoot, "active_goal_link.md"));
	assert.throws(() => atomicWriteGoalFile(c, GOALS_DIR, linkRel, "content"), /Refusing to write symlinked goal file/);
	// safeUnlinkGoalFile removes regular files and ignores symlinks/missing.
	safeUnlinkGoalFile(c, ARCHIVED_GOALS_DIR, ".pi/goals/archived/missing.md");
	safeUnlinkGoalFile(c, GOALS_DIR, written.activePath);
	assert.equal(existsSync(filePath), false);

	// Pool read: cold scan uses snapshot path; cache view; forced refresh; async read.
	const g2 = goal({ id: "g2", objective: "Second", activePath: undefined });
	const written2 = writeActiveGoalFile(c, g2);
	assert.ok(written2.activePath);
	invalidateGoalPoolCache();
	const view = readActiveGoalPoolView(c);
	assert.equal(view.size, 1);
	assert.equal(view.get("g2")?.objective, "Second");
	assert.equal(readActiveGoalPool(c).size, 1);
	const refreshed = refreshActiveGoalPool(c);
	assert.equal(refreshed.size, 1);
	invalidateGoalPoolCache();
	const asyncPool = await readActiveGoalPoolAsync(c);
	assert.equal(asyncPool.size, 1);
	// Cached async read returns the same pool.
	assert.equal((await readActiveGoalPoolAsync(c)).size, 1);

	// Complete goals are excluded from the pool.
	atomicWriteGoalFile(c, GOALS_DIR, ".pi/goals/active_goal_99_done.md", serializeGoalFile(goal({ id: "done", status: "complete", activePath: ".pi/goals/active_goal_99_done.md" })));
	invalidateGoalPoolCache();
	assert.equal(readActiveGoalPool(c).has("done"), false);

	// mergeGoalPromptFromDisk uses pool cache when warm, else parses the file.
	assert.equal(mergeGoalPromptFromDisk(c, { ...written2, objective: "old" }).objective, "Second");
	invalidateGoalPoolCache();
	assert.equal(mergeGoalPromptFromDisk(c, { ...written2, objective: "old" }).objective, "Second");
	assert.equal(mergeGoalPromptFromDisk(c, goal({ activePath: undefined })).objective, "Objective line");
	// File updated by hand: parse picks up new objective.
	writeFileSync(filePath, serializeGoalFile(goal({ id: "g1", objective: "Third", activePath: written.activePath })));
	const updated = mergeGoalPromptFromDisk(c, { ...written, objective: "old", activePath: written.activePath });
	assert.equal(updated.objective, "Third");

	// Archive moves the file into archived and drops the active copy.
	const archived = archiveGoalFile(c, { ...written2, activePath: written2.activePath });
	assert.ok(archived.archivedPath);
	assert.equal(archived.activePath, undefined);
	assert.equal(existsSync(join(c.goalStorageRoot, "archived", archived.archivedPath!.split("/").pop()!)), true);
	assert.equal(existsSync(join(c.goalStorageRoot, written2.activePath!.split("/").pop()!)), false);
	// Archiving a symlinked active path is tolerated.
	const archiveInput = goal({ id: "g3", activePath: undefined });
	const active3 = writeActiveGoalFile(c, archiveInput);
	const activeLink = join(c.goalStorageRoot, active3.activePath!.split("/").pop()!);
	const outside = join(c.cwd, "outside.md");
	writeFileSync(outside, serializeGoalFile(goal({ id: "g3b", activePath: ".pi/goals/active_goal_3_g3.md" })));
	unlinkSync(activeLink);
	symlinkSync(outside, activeLink);
	const archived3 = archiveGoalFile(c, { ...active3, activePath: active3.activePath });
	assert.ok(archived3.archivedPath);

	// Snapshot sync/async helpers, legacy fallback, matching and updates.
	const snapRoot = join(c.cwd, "snap-goals");
	mkdirSync(snapRoot, { recursive: true });
	const c2 = { cwd: c.cwd, goalStorageRoot: snapRoot };
	writePoolSnapshotSync(c2, snapRoot, [goal({ id: "s1", activePath: ".pi/goals/active_goal_1_s1.md" }), goal({ id: "s2", status: "complete", activePath: ".pi/goals/active_goal_2_s2.md" })]);
	const snap = readPoolSnapshotSync(c2, snapRoot);
	assert.ok(snap);
	assert.equal(snap!.goals.length, 2);
	const pool = poolFromSnapshot(snap!);
	assert.equal(pool.size, 1);
	assert.equal(pool.get("s1")?.id, "s1");
	assert.equal(snapshotMatchesNames(["active_goal_1_s1.md", "other.md"], { ...snap!, goals: [goal({ id: "s1", activePath: ".pi/goals/active_goal_1_s1.md" })] }), true);
	assert.equal(snapshotMatchesNames(["active_goal_1_s1.md"], { ...snap!, goals: [goal({ id: "s1", activePath: ".pi/goals/active_goal_1_s1.md" }), goal({ id: "s2", activePath: ".pi/goals/active_goal_2_s2.md" })] }), false);
	assert.equal(snapshotMatchesNames([], { ...snap!, goals: [goal({ id: "s2", status: "complete", activePath: ".pi/goals/active_goal_2_s2.md" })] }), false);
	assert.equal(snapshotMatchesDirSync(snapRoot, snap!), false); // no active files in dir
	files: {
		writeFileSync(join(snapRoot, "active_goal_1_s1.md"), "x");
		writeFileSync(join(snapRoot, "active_goal_2_s2.md"), "x");
		assert.equal(snapshotMatchesDirSync(snapRoot, snap!), true);
		assert.equal(await snapshotMatchesDirAsync(snapRoot, snap!), true);
	}
	assert.equal(snapshotMatchesDirSync(join(c.cwd, "missing-dir"), snap!), false);
	assert.equal(await snapshotMatchesDirAsync(join(c.cwd, "missing-dir"), snap!), false);

	// updatePoolSnapshotSync mutates a persisted snapshot; no snapshot is a no-op.
	updatePoolSnapshotSync(c2, snapRoot, (goals) => [...goals, goal({ id: "s3", activePath: ".pi/goals/active_goal_3_s3.md" })]);
	assert.equal(readPoolSnapshotSync(c2, snapRoot)?.goals.length, 3);
	const emptyCtxRoot = join(c.cwd, "empty-snap");
	mkdirSync(emptyCtxRoot, { recursive: true });
	updatePoolSnapshotSync({ cwd: c.cwd, goalStorageRoot: emptyCtxRoot }, emptyCtxRoot, () => []);
	assert.equal(readPoolSnapshotSync({ cwd: c.cwd, goalStorageRoot: emptyCtxRoot }, emptyCtxRoot), null);
	assert.equal(await readPoolSnapshotAsync(c2, snapRoot).then((s) => s?.goals.length), 3);
	// Legacy snapshot in goals dir is honoured and then removed after a new write.
	const legacyRoot = join(c.cwd, "legacy");
	mkdirSync(legacyRoot, { recursive: true });
	writeFileSync(join(legacyRoot, ".goals-pool-snapshot.json"), JSON.stringify({ version: 1, dirMtimeMs: 1, goals: [goal({ id: "leg", activePath: ".pi/goals/active_goal_1_leg.md" })] }));
	const legacyCtx = { cwd: c.cwd, goalStorageRoot: legacyRoot };
	assert.equal(readPoolSnapshotSync(legacyCtx, legacyRoot)?.goals.length, 1);
	assert.equal((await readPoolSnapshotAsync(legacyCtx, legacyRoot))?.goals.length, 1);
	writePoolSnapshotSync(legacyCtx, legacyRoot, [goal({ id: "new", activePath: ".pi/goals/active_goal_1_new.md" })]);
	assert.equal(existsSync(join(legacyRoot, ".goals-pool-snapshot.json")), false);
	await writePoolSnapshotAsync(legacyCtx, legacyRoot, [goal({ id: "new2", activePath: ".pi/goals/active_goal_1_new2.md" })]);
	assert.equal((await readPoolSnapshotAsync(legacyCtx, legacyRoot))?.goals[0]?.id, "new2");
	// Corrupt snapshot reads null.
	writeFileSync(join(c.goalStorageRoot, ".metadata", ".goals-pool-snapshot.json"), "{bad");
	assert.equal(readPoolSnapshotSync(c, c.goalStorageRoot), null);
	// Missing goals dir write is swallowed (best effort).
	const missingRoot = join(c.cwd, "does-not-exist");
	writePoolSnapshotSync({ cwd: c.cwd, goalStorageRoot: missingRoot }, missingRoot, []);
	await writePoolSnapshotAsync({ cwd: c.cwd, goalStorageRoot: missingRoot }, missingRoot, []);
	// updatePoolSnapshotSync swallows a stat failure after reading.
	// (remove root dir after snapshot read is hard to time; covered by try/catch path.)
});

test("goal locks name files safely and refuse an existing lock", () => {
	const c = ctx();
	assert.equal(safeLockName("a/b c"), "a_b_c");
	const lock = acquireGoalLock(c, "g1");
	lock.release();
	// Second lock while held times out.
	const held = acquireGoalLock(c, "g2");
	assert.throws(
		() => acquireGoalLock(c, "g2", { attempts: 2, retryMs: 1 }),
		/Timed out acquiring the goal lock for g2/,
	);
	held.release();
	// External pool pre-creates the lock directory.
	const ext = join(c.cwd, "external");
	mkdirSync(ext, { recursive: true });
	const externalLock = acquireGoalLock({ cwd: c.cwd, goalStorageRoot: ext }, "g3");
	externalLock.release();
	assert.equal(existsSync(join(ext, ".locks")), true);
});

test("reconcile and error paths of goal file parsing/scanning", () => {
	const c = ctx();
	// Symlinked external root raises during pool scan.
	const outside = join(c.cwd, "outside-dir");
	mkdirSync(outside, { recursive: true });
	const symRoot = join(c.cwd, "sym-root");
	symlinkSync(outside, symRoot);
	invalidateGoalPoolCache();
	assert.throws(() => readActiveGoalPool({ cwd: c.cwd, goalStorageRoot: symRoot }), /Goal root is a symlink/);
	// Non-external symlinked root is treated as empty.
	const projectDir = join(c.cwd, ".pi", "goals");
	mkdirSync(join(c.cwd, ".pi"), { recursive: true });
	symlinkSync(outside, projectDir);
	invalidateGoalPoolCache();
	assert.equal(readActiveGoalPool({ cwd: c.cwd }).size, 0);
	void readFileSync;
});

test("goal-files directory listing cache, snapshot serving, missing roots and async parallel scan", async () => {
	const c = ctx();
	// Missing external root: sync returns empty only after lstat failure; external throws on scan.
	invalidateGoalPoolCache();
	const missingExternal = { cwd: c.cwd, goalStorageRoot: join(c.cwd, "missing-ext") };
	// lstat fails -> rootStat null -> scan fails -> external rethrows.
	assert.throws(() => readGoalPoolSyncForTest(missingExternal), /ENOENT/);
	// Missing project root is treated as an empty pool (non-external).
	const projectCwd = join(mkdtempSync(join(tmpdir(), "goal-files-proj-")), "proj");
	mkdirSync(join(projectCwd, ".pi"), { recursive: true });
	invalidateGoalPoolCache();
	assert.equal(readActiveGoalPool({ cwd: projectCwd }).size, 0);
	// Async missing project root also yields empty.
	invalidateGoalPoolCache();
	assert.equal((await readActiveGoalPoolAsync({ cwd: projectCwd })).size, 0);

	// Snapshot serving hits the content check without a full scan.
	const root = join(c.cwd, "snap-serve");
	mkdirSync(root, { recursive: true });
	writeFileSync(join(root, "active_goal_1_s.md"), serializeGoalFile(goal({ id: "s", activePath: ".pi/goals/active_goal_1_s.md" })));
	const snapCtx = { cwd: c.cwd, goalStorageRoot: root };
	writePoolSnapshotSync(snapCtx, root, [goal({ id: "s", activePath: ".pi/goals/active_goal_1_s.md" })]);
	invalidateGoalPoolCache();
	// Rewrite the snapshot with a mismatched dirMtimeMs but matching names.
	const snapPath = join(root, ".metadata", ".goals-pool-snapshot.json");
	const snap = JSON.parse(readFileSync(snapPath, "utf8"));
	snap.dirMtimeMs = -1;
	writeFileSync(snapPath, JSON.stringify(snap));
	invalidateGoalPoolCache();
	const served = readActiveGoalPool(snapCtx);
	assert.equal(served.get("s")?.id, "s");
	// Same for the async reader.
	invalidateGoalPoolCache();
	const servedAsync = await readActiveGoalPoolAsync(snapCtx);
	assert.equal(servedAsync.get("s")?.id, "s");

	// Async scan over a real directory: valid file, symlinked file, unparseable file.
	const asyncRoot = join(c.cwd, "async-scan");
	mkdirSync(asyncRoot, { recursive: true });
	writeFileSync(join(asyncRoot, "active_goal_1_a.md"), serializeGoalFile(goal({ id: "a", activePath: ".pi/goals/active_goal_1_a.md" })));
	writeFileSync(join(asyncRoot, "active_goal_2_b.md"), "not json");
	writeFileSync(join(c.cwd, "outside.md"), serializeGoalFile(goal({ id: "out", activePath: ".pi/goals/active_goal_3_out.md" })));
	symlinkSync(join(c.cwd, "outside.md"), join(asyncRoot, "active_goal_3_out.md"));
	const asyncCtx = { cwd: c.cwd, goalStorageRoot: asyncRoot };
	invalidateGoalPoolCache();
	const pool = await readActiveGoalPoolAsync(asyncCtx);
	assert.equal(pool.size, 1); // a only: unparseable and symlinked files are dropped
	// Sync listing cache hit: refresh fills the listing cache; clearing only the pool cache keeps it.
	refreshActiveGoalPool(asyncCtx);
	invalidateGoalPoolCache();
	assert.equal(readActiveGoalPool(asyncCtx).size, pool.size);
	// Directory listing cache hit path (same dir mtime) is exercised by a repeat scan with pool cache cleared.
	invalidateGoalPoolCache();
	assert.equal(readActiveGoalPool(asyncCtx).size, pool.size);

	// updatePoolSnapshotSync catches a stat failure after reading an existing snapshot.
	const goneRoot = join(c.cwd, "gone-root");
	mkdirSync(goneRoot, { recursive: true });
	writePoolSnapshotSync(c, goneRoot, []);
	const goneCtx = { cwd: c.cwd, goalStorageRoot: goneRoot };
	// Remove the root after the snapshot exists and before the stat: root snapshot lives outside
	// when root === projectGoalStorageRoot; here use a mutate that deletes the root mid-update.
	updatePoolSnapshotSync(goneCtx, goneRoot, (goals) => {
		rmSync(goneRoot, { recursive: true, force: true });
		return goals;
	});
	// The catch swallows the stat error.
});

test("parseGoalFile returns null when the file cannot be read", () => {
	const c = ctx();
	const file = join(c.goalStorageRoot, "active_goal_unreadable.md");
	writeFileSync(file, serializeGoalFile(goal({ activePath: ".pi/goals/active_goal_unreadable.md" })));
	chmodSync(file, 0o000);
	try {
		assert.equal(parseGoalFile(file), null);
	} finally {
		chmodSync(file, 0o600);
	}
});

function readGoalPoolSyncForTest(ctxArg: any): any {
	// Use the public sync view; external missing dir throws from scan.
	return readActiveGoalPoolView(ctxArg);
}

test("goal-files warm listing cache and async scan file errors", async () => {
	const c = ctx();
	const root = join(c.cwd, "listing-cache");
	mkdirSync(join(root, ".metadata"), { recursive: true });
	writeFileSync(join(root, "active_goal_1_a.md"), serializeGoalFile(goal({ id: "a", activePath: ".pi/goals/active_goal_1_a.md" })));
	const listingCtx = { cwd: c.cwd, goalStorageRoot: root };
	// refresh fills the directory listing cache and writes a snapshot.
	refreshActiveGoalPool(listingCtx);
	// Drop the snapshot so the next cold read scans again while the listing cache stays warm.
	rmSync(join(root, ".metadata", ".goals-pool-snapshot.json"), { force: true });
	invalidateGoalPoolCache();
	assert.equal(readActiveGoalPool(listingCtx).get("a")?.id, "a");

	// Async scan: a dangling symlink makes readFile reject and the entry is skipped.
	const asyncRoot = join(c.cwd, "async-errors");
	mkdirSync(asyncRoot, { recursive: true });
	symlinkSync(join(c.cwd, "dangling-target"), join(asyncRoot, "active_goal_1_dangling.md"));
	writeFileSync(join(asyncRoot, "active_goal_2_ok.md"), serializeGoalFile(goal({ id: "ok", activePath: ".pi/goals/active_goal_2_ok.md" })));
	invalidateGoalPoolCache();
	const pool = await readActiveGoalPoolAsync({ cwd: c.cwd, goalStorageRoot: asyncRoot });
	assert.equal(pool.size, 1);
	assert.equal(pool.get("ok")?.id, "ok");

	// updatePoolSnapshotSync swallows a stat failure after a successful snapshot read.
	const goneRoot = join(c.cwd, "gone-root-2");
	mkdirSync(goneRoot, { recursive: true });
	const goneCtx = { cwd: c.cwd, goalStorageRoot: goneRoot };
	writePoolSnapshotSync(goneCtx, goneRoot, []);
	updatePoolSnapshotSync(goneCtx, goneRoot, (goals) => {
		rmSync(goneRoot, { recursive: true, force: true });
		return goals;
	});
});
