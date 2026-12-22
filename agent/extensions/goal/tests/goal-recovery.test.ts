import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	RECOVERY_BACKUP_DIR,
	formatRecoveryReport,
	runRecoveryRepair,
	runRecoveryReport,
} from "../extensions/goal-recovery.ts";
import { GOALS_DIR, invalidateGoalPoolCache } from "../extensions/storage/goal-files.ts";
import { GOAL_LOCK_DIR, safeLockName } from "../extensions/storage/goal-lock.ts";
import { goalPoolSnapshotPath, goalStoragePath } from "../extensions/storage/goal-root.ts";
import { writeActiveGoalFile } from "../extensions/storage/goal-files.ts";
import { invalidateGoalLedgerCache } from "../extensions/goal-ledger.ts";

const goal = (over: Record<string, unknown> = {}) => ({
	id: "g1",
	objective: "Objective",
	status: "active",
	autoContinue: true,
	usage: { tokensUsed: 0, activeSeconds: 0 },
	sisyphus: false,
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
	revision: 0,
	activePath: ".pi/goals/active_goal_g1.md",
	...over,
}) as never;

const makeCtx = () => {
	const base = mkdtempSync(join(tmpdir(), "goal-recovery-"));
	const root = join(base, "goals");
	mkdirSync(root, { recursive: true });
	return { ctx: { cwd: base, goalStorageRoot: root }, base, root };
};

test("recovery report finds malformed goals, stale locks and orphaned snapshot entries", () => {
	const { ctx, base, root } = makeCtx();
	try {
		// Missing directories produce an empty healthy report.
		invalidateGoalPoolCache();
		const empty = runRecoveryReport(ctx);
		assert.equal(empty.malformedGoalFiles.length, 0);
		assert.equal(empty.staleLocks.length, 0);
		assert.equal(empty.orphanedSnapshotGoals.length, 0);
		assert.equal(formatRecoveryReport(empty), "Recovery report: OK — no issues found.");

		// Valid goal plus malformed active file.
		const goalsDir = goalStoragePath(ctx, GOALS_DIR);
		mkdirSync(goalsDir, { recursive: true });
		writeActiveGoalFile(ctx, goal());
		writeFileSync(join(goalsDir, "active_goal_bad.md"), "not a goal file");
		writeFileSync(join(goalsDir, "ignored.txt"), "ignored");

		// Lock directory with stale, healthy and malformed lock files.
		const locksDir = goalStoragePath(ctx, GOAL_LOCK_DIR);
		mkdirSync(locksDir, { recursive: true });
		const old = new Date(Date.now() - 60_000).toISOString();
		writeFileSync(join(locksDir, `${safeLockName("dead")}.lock`), JSON.stringify({ pid: 999999, startedAt: old }));
		writeFileSync(join(locksDir, `${safeLockName("ok")}.lock`), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
		writeFileSync(join(locksDir, `${safeLockName("bad")}.lock`), "{not json");
		writeFileSync(join(locksDir, "other.txt"), "x");
		writeFileSync(join(locksDir, `${safeLockName("badage")}.lock`), JSON.stringify({ pid: process.pid, startedAt: "not-a-date" }));

		// Snapshot with a matching entry and an orphan.
		const snapshotPath = goalPoolSnapshotPath(ctx);
		mkdirSync(join(snapshotPath, ".."), { recursive: true });
		writeFileSync(
			snapshotPath,
			JSON.stringify({
				version: 1,
				goals: [
					{ goalId: "g1", activePath: ".pi/goals/active_goal_g1.md" },
					{ goalId: "ghost", activePath: ".pi/goals/active_goal_ghost.md" },
					{ goalId: 1, activePath: 2 },
				],
			}),
		);

		const report = runRecoveryReport(ctx);
		assert.equal(report.malformedGoalFiles.length, 1);
		assert.equal(report.malformedGoalFiles[0]!.relPath, ".pi/goals/active_goal_bad.md");
		assert.ok(report.staleLocks.some((lock) => lock.fileName.includes("dead")));
		assert.ok(report.staleLocks.some((lock) => lock.fileName.includes("bad")));
		assert.ok(report.staleLocks.some((lock) => lock.fileName.includes("badage")));
		assert.ok(!report.staleLocks.some((lock) => lock.fileName.includes("ok")));
		assert.equal(report.orphanedSnapshotGoals.length, 1);
		assert.equal(report.orphanedSnapshotGoals[0]!.goalId, "ghost");
		assert.equal(report.healthy, false);

		const formatted = formatRecoveryReport(report, { "goal-recovery": ["goal recovery"] });
		assert.match(formatted, /Recovery report: issues found/);
		assert.match(formatted, /1 malformed goal file/);
		assert.match(formatted, /stale lock/);
		assert.match(formatted, /orphaned snapshot entry/);
		assert.match(formatted, /\/goal recovery repair/);

		// A malformed ledger line is counted, and no commands disables the repair hint.
		const ledgerFile = join(root, "goal_events.jsonl");
		writeFileSync(ledgerFile, "not json\n");
		invalidateGoalLedgerCache();
		const withLedger = runRecoveryReport(ctx);
		assert.equal(withLedger.malformedLedgerLines >= 1, true);
		assert.match(formatRecoveryReport(withLedger, { "goal-recovery": [] }), /Enable a recovery command/);
		assert.match(formatRecoveryReport(withLedger, {}), /malformed ledger line/);

		// Missing snapshot is tolerated, corrupt snapshot too.
		rmSync(snapshotPath, { force: true });
		assert.equal(runRecoveryReport(ctx).orphanedSnapshotGoals.length, 0);
		writeFileSync(snapshotPath, "bad json");
		assert.equal(runRecoveryReport(ctx).orphanedSnapshotGoals.length, 0);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("recovery repair requires confirmation, backs up and removes stale locks, refreshes snapshot", async () => {
	const { ctx, base, root } = makeCtx();
	try {
		const healthy = runRecoveryReport(ctx);
		assert.deepEqual(await runRecoveryRepair(ctx, healthy, async () => true), {
			applied: [],
			backupDir: null,
			confirmed: false,
		});

		const goalsDir = goalStoragePath(ctx, GOALS_DIR);
		mkdirSync(goalsDir, { recursive: true });
		writeActiveGoalFile(ctx, goal());
		const locksDir = goalStoragePath(ctx, GOAL_LOCK_DIR);
		mkdirSync(locksDir, { recursive: true });
		const deadLock = join(locksDir, `${safeLockName("dead")}.lock`);
		writeFileSync(deadLock, JSON.stringify({ pid: 999999, startedAt: new Date(0).toISOString() }));
		const snapshotPath = goalPoolSnapshotPath(ctx);
		mkdirSync(join(snapshotPath, ".."), { recursive: true });
		writeFileSync(snapshotPath, JSON.stringify({ version: 1, goals: [{ goalId: "ghost", activePath: ".pi/goals/active_goal_ghost.md" }] }));

		const report = runRecoveryReport(ctx);
		assert.equal(await runRecoveryRepair(ctx, report, async () => false).then((r) => r.confirmed), false);
		const repaired = await runRecoveryRepair(ctx, report, async () => true);
		assert.equal(repaired.confirmed, true);
		assert.equal(existsSync(deadLock), false);
		assert.ok(repaired.applied.some((line) => line.includes("removed stale lock")));
		assert.ok(repaired.applied.some((line) => line.includes("refreshed pool snapshot")));
		assert.ok(repaired.backupDir?.includes(".recovery-backup"));
		assert.equal(readdirSync(join(repaired.backupDir!, "..")).length >= 1, true);

		// Repair tolerates a missing lock file and missing snapshot without claiming success.
		const ghostReport = {
			scannedAt: new Date().toISOString(),
			malformedGoalFiles: [],
			malformedLedgerLines: 0,
			staleLocks: [{ fileName: "missing.lock", pid: 1, startedAt: "", ageMs: 1 }],
			orphanedSnapshotGoals: [{ goalId: "ghost", activePath: ".pi/goals/active_goal_ghost.md" }],
			healthy: false,
		} as never;
		const partial = await runRecoveryRepair(ctx, ghostReport, async () => true);
		// The snapshot refresh still succeeds after the missing lock is skipped.
		assert.ok(partial.applied.some((line) => line.includes("refreshed pool snapshot")));
		// Missing snapshot path branch: remove snapshot and ensure backup branch skips copy.
		rmSync(snapshotPath, { force: true });
		const missingSnapshot = await runRecoveryRepair(ctx, ghostReport, async () => true);
		assert.ok(missingSnapshot.confirmed);
		// Pool read failure is caught: make snapshot path a directory so read/write fails.
		rmSync(snapshotPath, { force: true });
		mkdirSync(snapshotPath, { recursive: true });
		const dirSnapshot = await runRecoveryRepair(ctx, ghostReport, async () => true);
		assert.deepEqual(dirSnapshot.applied, []);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("recovery report tolerates unreadable directories", () => {
	const { ctx, base } = makeCtx();
	try {
		// A file where the goals root should be makes readdir fail.
		const goalsDir = goalStoragePath(ctx, GOALS_DIR);
		rmSync(goalsDir, { recursive: true, force: true });
		writeFileSync(goalsDir, "not a directory");
		const report = runRecoveryReport(ctx);
		assert.deepEqual(report.malformedGoalFiles, []);
		assert.deepEqual(report.orphanedSnapshotGoals, []);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});
