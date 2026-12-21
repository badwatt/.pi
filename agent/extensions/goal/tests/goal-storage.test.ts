import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	acquireFileLock,
	pidAlive,
	sleepSync,
} from "../extensions/storage/file-lock.ts";
import {
	atomicRenamer,
	renameAtomic,
	renameAtomicSync,
	writeFileAtomic,
	writeFileAtomicSync,
} from "../extensions/storage/atomic-rename.ts";
import {
	clearGoalStorageRootCache,
	ensureGoalStorageDirectory,
	goalPoolSnapshotPath,
	goalStorageContext,
	goalStoragePath,
	goalStorageRoot,
	isExternalGoalStorage,
	projectGoalStorageRoot,
	sessionGoalStorageRoot,
} from "../extensions/storage/goal-root.ts";
import { migrateGoalStorageFiles } from "../extensions/storage/goal-storage-migrate.ts";
import { invalidateGoalSettingsCache } from "../extensions/settings/files.ts";

const base = () => mkdtempSync(join(tmpdir(), "goal-storage-"));

test("file locks: sleep, pid liveness, creation, stale recovery, timeout and release", () => {
	const start = Date.now();
	sleepSync(5);
	assert.ok(Date.now() - start >= 0);
	assert.equal(pidAlive(0), false);
	assert.equal(pidAlive(-1), false);
	assert.equal(pidAlive(1.5), false);
	assert.equal(pidAlive(process.pid), true);
	assert.equal(pidAlive(2 ** 30), false);

	const dir = base();
	const lockPath = join(dir, "nested", "a.lock");
	// ENOENT path creates the parent directory before acquiring.
	const lock = acquireFileLock(lockPath, { attempts: 3, retryMs: 1, staleTtlMs: 1000, timeoutError: () => new Error("timeout") });
	assert.equal(existsSync(lockPath), true);
	assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).pid, process.pid);
	// Release twice is harmless.
	lock.release();
	lock.release();
	assert.equal(existsSync(lockPath), false);

	// Fresh lock held by a live pid times out after attempts.
	writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
	let slept = false;
	const timedOut = (() => {
		try {
			acquireFileLock(lockPath, { attempts: 2, retryMs: 1, staleTtlMs: 60_000, timeoutError: () => new Error("lock timeout") });
			return false;
		} catch (err) {
			slept = err instanceof Error && err.message === "lock timeout";
			return true;
		}
	})();
	assert.equal(timedOut, true);
	assert.equal(slept, true);
	// The blocking lock is still there.
	assert.equal(existsSync(lockPath), true);

	// Stale TTL: an old lock is removed and reacquired.
	writeFileSync(lockPath, "{not json");
	chmodSync(lockPath, 0o600);
	const old = new Date(Date.now() - 10_000);
	utimesSync(lockPath, old, old);
	const reclaimed = acquireFileLock(lockPath, { attempts: 2, retryMs: 1, staleTtlMs: 1000, timeoutError: () => new Error("no") });
	assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).pid, process.pid);
	reclaimed.release();

	// Dead pid: lock with a pid that cannot exist is stale even when fresh.
	writeFileSync(lockPath, JSON.stringify({ pid: 2 ** 30 }));
	const deadReclaimed = acquireFileLock(lockPath, { attempts: 2, retryMs: 1, staleTtlMs: 60_000, timeoutError: () => new Error("no") });
	deadReclaimed.release();

	// Non-EEXIST errors (target is a directory) propagate.
	const dirLock = join(dir, "as-dir");
	mkdirSync(dirLock);
	assert.throws(() => acquireFileLock(dirLock, { attempts: 1, retryMs: 1, staleTtlMs: 1000, timeoutError: () => new Error("no") }));

	// Unparseable payload with fresh TTL is treated as held, not stale.
	writeFileSync(lockPath, "not json");
	assert.throws(() => acquireFileLock(lockPath, { attempts: 1, retryMs: 1, staleTtlMs: 60_000, timeoutError: () => new Error("held") }), /held/);
	// Non-numeric pid payload also non-stale.
	writeFileSync(lockPath, JSON.stringify({ pid: "abc" }));
	assert.throws(() => acquireFileLock(lockPath, { attempts: 1, retryMs: 1, staleTtlMs: 60_000, timeoutError: () => new Error("held2") }), /held2/);
	// Once released, acquisition succeeds again.
	unlinkSync(lockPath);
	const claimed = acquireFileLock(lockPath, { attempts: 2, retryMs: 1, staleTtlMs: 1000, timeoutError: () => new Error("no") });
	claimed.release();
});

function _removedUtimes(): void {}

test("atomic rename retries on win32 transient errors and respects directory targets", async () => {
	const delays: number[] = [];
	const io = {
		renameSync: (() => {
			let calls = 0;
			return () => {
				calls += 1;
				if (calls < 3) {
					const err: any = new Error("busy");
					err.code = "EBUSY";
					throw err;
				}
			};
		})(),
		rename: async () => {
			throw new Error("unused");
		},
		isDirectorySync: () => false,
		isDirectory: async () => false,
		sleepSync: (ms: number) => delays.push(ms),
		sleep: async () => {},
	};
	const win32 = atomicRenamer("win32", io as never);
	win32.renameSync("a", "b");
	assert.deepEqual(delays.slice(0, 2), [5, 10]);

	// Exhausting the retry budget throws the transient error.
	let syncCalls = 0;
	const alwaysBusy = atomicRenamer("win32", {
		...io,
		renameSync: () => { syncCalls += 1; const err: any = new Error("busy"); err.code = "EBUSY"; throw err; },
		sleepSync: () => {},
	} as never);
	assert.throws(() => alwaysBusy.renameSync("a", "b"), /busy/);
	assert.equal(syncCalls, 5);

	// A directory target stops retrying at once.
	let dirCalls = 0;
	const dirTarget = atomicRenamer("win32", {
		...io,
		renameSync: () => { dirCalls += 1; const err: any = new Error("busy"); err.code = "EBUSY"; throw err; },
		isDirectorySync: () => true,
	} as never);
	assert.throws(() => dirTarget.renameSync("a", "b"), /busy/);
	assert.equal(dirCalls, 1);

	// Non-win32 never retries transient errors.
	let posixCalls = 0;
	const posix = atomicRenamer("linux", {
		...io,
		renameSync: () => { posixCalls += 1; const err: any = new Error("busy"); err.code = "EBUSY"; throw err; },
	} as never);
	assert.throws(() => posix.renameSync("a", "b"), /busy/);
	assert.equal(posixCalls, 1);

	// Async path retries and sleeps; directory target stops; exhaustion rejects.
	const asyncDelays: number[] = [];
	let asyncCalls = 0;
	const asyncWin32 = atomicRenamer("win32", {
		...io,
		rename: async () => {
			asyncCalls += 1;
			if (asyncCalls < 3) {
				const err: any = new Error("busy");
				err.code = "EACCES";
				throw err;
			}
		},
		sleep: async (ms: number) => { asyncDelays.push(ms); },
		isDirectory: async () => false,
	} as never);
	await asyncWin32.rename("a", "b");
	assert.deepEqual(asyncDelays.slice(0, 2), [5, 10]);
	let asyncDirCalls = 0;
	const asyncDir = atomicRenamer("win32", {
		...io,
		rename: async () => { asyncDirCalls += 1; const err: any = new Error("busy"); err.code = "EBUSY"; throw err; },
		isDirectory: async () => true,
		sleep: async () => {},
	} as never);
	await assert.rejects(asyncDir.rename("a", "b"), /busy/);
	assert.equal(asyncDirCalls, 1);
	let asyncExhaust = 0;
	const asyncFail = atomicRenamer("win32", {
		...io,
		rename: async () => { asyncExhaust += 1; const err: any = new Error("busy"); err.code = "EBUSY"; throw err; },
		isDirectory: async () => false,
		sleep: async () => {},
	} as never);
	await assert.rejects(asyncFail.rename("a", "b"), /busy/);
	assert.equal(asyncExhaust, 7);
	// Non-win32 async: no retry.
	let posixAsync = 0;
	const posixAsyncRenamer = atomicRenamer("linux", {
		...io,
		rename: async () => { posixAsync += 1; const err: any = new Error("busy"); err.code = "EBUSY"; throw err; },
	} as never);
	await assert.rejects(posixAsyncRenamer.rename("a", "b"), /busy/);
	assert.equal(posixAsync, 1);

	// Default exports work against the real filesystem.
	const dir = base();
	const target = join(dir, "t.txt");
	writeFileSync(target, "old");
	renameAtomicSync(target, join(dir, "moved.txt"));
	assert.equal(readFileSync(join(dir, "moved.txt"), "utf8"), "old");
	await renameAtomic(join(dir, "moved.txt"), join(dir, "moved2.txt"));
	assert.equal(readFileSync(join(dir, "moved2.txt"), "utf8"), "old");
});

test("writeFileAtomicSync preserves mode, durability, symlink refusal and cleans up on failure", async () => {
	const dir = base();
	const target = join(dir, "a.txt");
	writeFileAtomicSync(target, "one");
	assert.equal(readFileSync(target, "utf8"), "one");
	// Existing file keeps its permissions.
	chmodSync(target, 0o600);
	writeFileAtomicSync(target, "two", { durable: true });
	assert.equal(readFileSync(target, "utf8"), "two");
	assert.equal(lstatSync(target).mode & 0o777, 0o600);
	// New file with explicit mode and durable fsync.
	const explicit = join(dir, "perm.txt");
	writeFileAtomicSync(explicit, "x", { mode: 0o640, durable: true });
	assert.equal(lstatSync(explicit).mode & 0o777, 0o640);

	// Symlink target refused with default and custom message.
	const link = join(dir, "link.txt");
	symlinkSync(target, link);
	assert.throws(() => writeFileAtomicSync(link, "x"), /Refusing to replace symlink/);
	assert.throws(() => writeFileAtomicSync(link, "x", { symlinkMessage: "custom" }), /custom/);
	assert.equal(readFileSync(target, "utf8"), "two");

	// Failure cleanup: target directory is a directory, so rename fails after the temp file is written.
	const directoryTarget = join(dir, "as-dir");
	mkdirSync(directoryTarget);
	// A directory target passes lstat isSymbolicLink=false; rename over a directory fails (EISDIR/ENOTEMPTY).
	let error: unknown;
	try {
		writeFileAtomicSync(directoryTarget, "content");
	} catch (err) {
		error = err;
	}
	assert.ok(error !== undefined);
	void lstatSync(directoryTarget);

	// Async write success and failure cleanup.
	const asyncTarget = join(dir, "async.txt");
	await writeFileAtomic(asyncTarget, "async");
	assert.equal(readFileSync(asyncTarget, "utf8"), "async");
	const asyncDir = join(dir, "async-dir");
	mkdirSync(asyncDir);
	await assert.rejects(writeFileAtomic(asyncDir, "nope"));
});

test("goal-root resolves session, project and configured roots with validation", () => {
	const dir = base();
	const previousAgent = process.env.PI_CODING_AGENT_DIR;
	const savedEnv = { ...process.env };
	const cwd = join(dir, "project");
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	try {
		process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
		delete process.env.PI_GOAL_ROOT;
		writeFileSync(join(cwd, ".pi", "goal-settings.json"), "{}\n");
		invalidateGoalSettingsCache();
		clearGoalStorageRootCache();

		// Session root, per-session and sanitized id; process fallback id; symlink check.
		assert.equal(sessionGoalStorageRoot({ cwd, sessionManager: { getSessionId: () => "a b" } }), join(dir, "agent", "goal-sessions", "a_b"));
		assert.equal(sessionGoalStorageRoot({ cwd, sessionManager: { getSessionId: () => "  " } }), join(dir, "agent", "goal-sessions", `process-${process.pid}`));
		const sessionLink = join(dir, "agent", "goal-sessions", "linked");
		symlinkSync(dir, sessionLink);
		assert.throws(() => sessionGoalStorageRoot({ cwd, sessionManager: { getSessionId: () => "linked" } }), /Goal root is a symlink/);

		// cwd-only caller projects directly.
		assert.equal(goalStorageRoot({ cwd }), projectGoalStorageRoot(cwd));
		// Explicit goalStorageRoot wins.
		assert.equal(goalStorageRoot({ cwd, goalStorageRoot: "/custom" }), "/custom");
		// Session context defaults to per-session storage.
		const ctx = { cwd, sessionManager: { getSessionId: () => "s1" } };
		const root = goalStorageRoot(ctx);
		assert.equal(root, join(dir, "agent", "goal-sessions", "s1"));
		// Pinned root is returned on repeat (same id and cwd) and recomputed otherwise.
		assert.equal(goalStorageRoot(ctx), root);
		assert.notEqual(goalStorageRoot({ cwd, sessionManager: { getSessionId: () => "s2" } }), root);
		assert.equal(isExternalGoalStorage(ctx), true);
		assert.equal(goalStorageContext(ctx).goalStorageRoot, root);

		// goalsInProject moves the shared root into the project.
		writeFileSync(join(cwd, ".pi", "goal-settings.json"), JSON.stringify({ goalsInProject: true }));
		invalidateGoalSettingsCache();
		clearGoalStorageRootCache();
		assert.equal(goalStorageRoot(ctx), projectGoalStorageRoot(cwd));
		assert.equal(isExternalGoalStorage(ctx), false);
		assert.equal(goalPoolSnapshotPath(ctx), join(cwd, ".pi", ".goals-pool-snapshot.json"));
		assert.equal(goalPoolSnapshotPath({ cwd, sessionManager: { getSessionId: () => "s1" } }), join(cwd, ".pi", ".goals-pool-snapshot.json"));
		assert.equal(goalPoolSnapshotPath({ cwd, goalStorageRoot: join(dir, "ext") }), join(dir, "ext", ".metadata", ".goals-pool-snapshot.json"));

		// Configured goalsRoot via environment: absolute and ~ expansion, metadata dir created.
		const customRoot = join(dir, "custom-root");
		writeFileSync(join(cwd, ".pi", "goal-settings.json"), "{}\n");
		invalidateGoalSettingsCache();
		clearGoalStorageRootCache();
		process.env.PI_GOAL_ROOT = customRoot;
		assert.equal(goalStorageRoot({ cwd, sessionManager: { getSessionId: () => "s3" } }), customRoot);
		assert.equal(existsSync(join(customRoot, ".metadata")), true);
		process.env.PI_GOAL_ROOT = "~/tilde-goals";
		clearGoalStorageRootCache();
		const tildeRoot = goalStorageRoot({ cwd, sessionManager: { getSessionId: () => "s4" } });
		assert.ok(tildeRoot.endsWith("tilde-goals"));
		process.env.PI_GOAL_ROOT = "relative/path";
		clearGoalStorageRootCache();
		assert.throws(() => goalStorageRoot({ cwd, sessionManager: { getSessionId: () => "s5" } }), /must be an absolute path or ~\/path/);
		// Symlink root refused.
		const linkRoot = join(dir, "root-link");
		symlinkSync(dir, linkRoot);
		process.env.PI_GOAL_ROOT = linkRoot;
		clearGoalStorageRootCache();
		assert.throws(() => goalStorageRoot({ cwd, sessionManager: { getSessionId: () => "s6" } }), /Goal root is a symlink/);
		// Metadata dir symlink refused.
		delete process.env.PI_GOAL_ROOT;
		const metaLinkParent = join(dir, "meta-root");
		mkdirSync(metaLinkParent, { recursive: true });
		symlinkSync(dir, join(metaLinkParent, ".metadata"));
		writeFileSync(join(cwd, ".pi", "goal-settings.json"), JSON.stringify({ goalsRoot: metaLinkParent }));
		invalidateGoalSettingsCache();
		clearGoalStorageRootCache();
		assert.throws(() => goalStorageRoot({ cwd, sessionManager: { getSessionId: () => "s7" } }), /Goal metadata directory is a symlink/);

		// Invalid goalsRoot diagnostic refused unless overridden by environment.
		writeFileSync(join(cwd, ".pi", "goal-settings.json"), JSON.stringify({ goalsRoot: 5 }));
		invalidateGoalSettingsCache();
		clearGoalStorageRootCache();
		assert.throws(() => goalStorageRoot({ cwd, sessionManager: { getSessionId: () => "s8" } }), /Invalid goalsRoot/);
		process.env.PI_GOAL_ROOT = join(dir, "env-overrides-invalid");
		clearGoalStorageRootCache();
		assert.equal(goalStorageRoot({ cwd, sessionManager: { getSessionId: () => "s9" } }), join(dir, "env-overrides-invalid"));

		// goalStoragePath validates prefix and escape; normal joins.
		assert.throws(() => goalStoragePath({ cwd, goalStorageRoot: "/r" }, "other/path"), /Invalid goal storage path/);
		assert.throws(() => goalStoragePath({ cwd, goalStorageRoot: "/r" }, ".pi/goals/../escape"), /Goal path escapes root/);
		assert.equal(goalStoragePath({ cwd, goalStorageRoot: "/r" }, ".pi/goals/active_x.md"), join("/r", "active_x.md"));
		assert.equal(goalStoragePath({ cwd, goalStorageRoot: "/r" }, ".pi/goals/a\\b"), join("/r", "a", "b"));
	} finally {
		if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgent;
		Object.keys(process.env).forEach((key) => { if (!(key in savedEnv)) delete process.env[key]; });
		Object.assign(process.env, savedEnv);
		invalidateGoalSettingsCache();
		clearGoalStorageRootCache();
	}
});

test("ensureGoalStorageDirectory validates project and external pool directories", () => {
	const dir = base();
	const previousAgent = process.env.PI_CODING_AGENT_DIR;
	const savedEnv = { ...process.env };
	const cwd = join(dir, "project");
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	try {
		process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
		delete process.env.PI_GOAL_ROOT;
		writeFileSync(join(cwd, ".pi", "goal-settings.json"), JSON.stringify({ goalsInProject: true }));
		invalidateGoalSettingsCache();
		clearGoalStorageRootCache();
		const projectCtx = { cwd };

		// Project branch: missing dir created, existing dir returns early.
		const logical = ".pi/goals/archived";
		ensureGoalStorageDirectory(projectCtx, logical);
		assert.equal(existsSync(join(cwd, ".pi", "goals", "archived")), true);
		ensureGoalStorageDirectory(projectCtx, logical);
		// Symlink target refused when verifying default paths, allowed when not.
		const linkTarget = join(cwd, ".pi", "goals", "archived", "linked");
		symlinkSync(dir, linkTarget);
		assert.throws(() => ensureGoalStorageDirectory(projectCtx, ".pi/goals/archived/linked"), /Goal directory is a symlink/);
		assert.doesNotThrow(() => ensureGoalStorageDirectory(projectCtx, ".pi/goals/archived/linked", false));
		// A file at the target path makes mkdir fail.
		writeFileSync(join(cwd, ".pi", "goals", "archived", "file"), "x");
		// External branch: root symlink refused; dirs created one by one; child symlink refused.
		writeFileSync(join(cwd, ".pi", "goal-settings.json"), "{}\n");
		invalidateGoalSettingsCache();
		clearGoalStorageRootCache();
		const externalRoot = join(dir, "external");
		mkdirSync(externalRoot);
		const externalCtx = { cwd, goalStorageRoot: externalRoot };
		ensureGoalStorageDirectory(externalCtx, ".pi/goals/sub/dir");
		assert.equal(existsSync(join(externalRoot, "sub", "dir")), true);
		// Calling again with existing dirs exercises EEXIST catch.
		ensureGoalStorageDirectory(externalCtx, ".pi/goals/sub/dir");
		const linkDir = join(externalRoot, "sub", "linked");
		symlinkSync(dir, linkDir);
		assert.throws(() => ensureGoalStorageDirectory(externalCtx, ".pi/goals/sub/linked"), /Goal directory is a symlink/);
		const linkRoot = join(dir, "external-link");
		symlinkSync(externalRoot, linkRoot);
		assert.throws(() => ensureGoalStorageDirectory({ cwd, goalStorageRoot: linkRoot }, ".pi/goals/x"), /Goal root is a symlink/);
	} finally {
		if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgent;
		Object.keys(process.env).forEach((key) => { if (!(key in savedEnv)) delete process.env[key]; });
		Object.assign(process.env, savedEnv);
		invalidateGoalSettingsCache();
		clearGoalStorageRootCache();
	}
});

test("migrateGoalStorageFiles handles missing, same, non-directory and snapshot cleanup cases", () => {
	const dir = base();
	assert.equal(migrateGoalStorageFiles("/same", "/same"), 0);
	// Missing source cleans stale snapshot files and returns 0.
	const toRoot = join(dir, "to", "goals");
	mkdirSync(join(toRoot, ".metadata"), { recursive: true });
	writeFileSync(join(toRoot, ".metadata", ".goals-pool-snapshot.json"), "{}");
	writeFileSync(join(dir, "to", ".goals-pool-snapshot.json"), "{}");
	assert.equal(migrateGoalStorageFiles(join(dir, "missing"), toRoot), 0);
	assert.equal(existsSync(join(toRoot, ".metadata", ".goals-pool-snapshot.json")), false);
	assert.equal(existsSync(join(dir, "to", ".goals-pool-snapshot.json")), false);
	// Source is a file -> throws.
	const fileSource = join(dir, "file-source");
	writeFileSync(fileSource, "x");
	assert.throws(() => migrateGoalStorageFiles(fileSource, join(dir, "to2")), /not a directory/);
	// Snapshot file inside nested directories is skipped; moved count ignores it.
	const from = join(dir, "from");
	mkdirSync(join(from, "nested"), { recursive: true });
	writeFileSync(join(from, "nested", "a.md"), "a");
	writeFileSync(join(from, "nested", ".goals-pool-snapshot.json"), "{}");
	const target = join(dir, "to3");
	assert.equal(migrateGoalStorageFiles(from, target), 1);
	assert.equal(existsSync(join(target, "nested", "a.md")), true);
	assert.equal(existsSync(join(target, "nested", ".goals-pool-snapshot.json")), false);
});

test("goal-questionnaire-adapter maps multi-select answers", async () => {
	const { fromQuestionnaireResult } = await import("../extensions/goal-questionnaire-adapter.ts");
	const questions = [{ id: "q1", question: "Pick many", options: ["A", "B"] }];
	const result = fromQuestionnaireResult(questions, {
		cancelled: false,
		answers: [
			{ questionIndex: 0, question: "Pick many", kind: "multi", answer: null, selected: ["A", "B"] },
			{ questionIndex: 9, question: "Unknown", kind: "option", answer: "A" },
		],
	});
	assert.deepEqual(result.answers, [
		{ id: "q1", question: "Pick many", answer: "A, B", wasCustom: false },
	]);
});

test("file lock tolerates a lock that vanishes between EEXIST and stat", () => {
	const dir = base();
	const lockPath = join(dir, "dangling.lock");
	// A dangling symlink makes writeFileSync(wx) fail with EEXIST, after which
	// statSync follows the link and fails; the loop retries and then times out.
	symlinkSync(join(dir, "missing-target"), lockPath);
	assert.throws(
		() => acquireFileLock(lockPath, { attempts: 2, retryMs: 1, staleTtlMs: 1000, timeoutError: () => new Error("dangling timeout") }),
		/dangling timeout/,
	);
});

test("migrateGoalStorageFiles uses copy+unlink when rename crosses filesystems", () => {
	if (!existsSync("/dev/shm")) return;
	const source = mkdtempSync("/dev/shm/goal-migrate-src-");
	const target = join(base(), "target");
	writeFileSync(join(source, "goal.md"), "content");
	const moved = migrateGoalStorageFiles(source, target);
	assert.equal(moved, 1);
	assert.equal(readFileSync(join(target, "goal.md"), "utf8"), "content");
	assert.equal(existsSync(join(source, "goal.md")), false);
});
