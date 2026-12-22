import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GoalService } from "../extensions/goal-service.ts";
import type { GoalServiceContext, GoalServiceRef } from "../extensions/goal-service-types.ts";
import { invalidateGoalPoolCache, readActiveGoalPool, writeActiveGoalFile } from "../extensions/storage/goal-files.ts";
import { GOAL_LOCK_DIR, safeLockName } from "../extensions/storage/goal-lock.ts";
import { clearGoalStorageRootCache, goalStoragePath } from "../extensions/storage/goal-root.ts";
import { invalidateGoalLedgerCache } from "../extensions/goal-ledger.ts";

const goal = (over: Record<string, unknown> = {}) => ({
	id: "g1",
	objective: "Objective",
	status: "active",
	autoContinue: true,
	usage: { tokensUsed: 10, activeSeconds: 5 },
	sisyphus: false,
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
	revision: 0,
	...over,
}) as never;

const makeEnv = () => {
	const base = mkdtempSync(join(tmpdir(), "goal-service-"));
	const root = join(base, "goals");
	mkdirSync(root, { recursive: true });
	clearGoalStorageRootCache();
	invalidateGoalPoolCache();
	invalidateGoalLedgerCache();
	const ctx: GoalServiceContext = { cwd: base, goalStorageRoot: root };
	const state: any = {
		pool: new Map(),
		focusId: null,
		revision: 0,
		tokenCurrent: true,
		diagnostics: [] as any[],
		lost: [] as any[],
		reconciled: [] as any[],
		focusChanged: [] as any[],
		focusEntries: [] as any[],
	};
	Object.defineProperty(state, "focused", {
		get() { return state.focusId ? state.pool.get(state.focusId) ?? null : null; },
		set(next) {
			if (next) state.pool.set(next.id, next);
			if (next) state.focusId = next.id;
			else if (state.focusId) { state.pool.delete(state.focusId); state.focusId = null; }
		},
	});
	const ref: GoalServiceRef = {
		getFocused: () => state.focused,
		setFocused: (next) => {
			state.focused = next;
		},
		getPool: () => state.pool,
		replacePool: (pool) => {
			state.pool = pool;
		},
		getFocusedGoalId: () => state.focusId,
		assignFocusedGoalId: (id) => {
			if (state.focusId !== id) {
				state.focusId = id;
				state.revision += 1;
			}
		},
		focusToken: (goalId) => ({ goalId, revision: state.revision }),
		isTokenCurrent: (token) => state.tokenCurrent && token.goalId === state.focusId && token.revision === state.revision,
		appendFocusEntry: (id, reason) => state.focusEntries.push({ id, reason }),
		onFocusedGoalLost: (id, c) => state.lost.push({ id, c }),
		onReconciled: (g) => state.reconciled.push(g),
		onFocusChanged: (from, to) => state.focusChanged.push({ from, to }),
		onDiagnostic: (d) => state.diagnostics.push(d),
	};
	const service = new GoalService(ref);
	return { base, root, ctx, state, ref, service };
};

test("GoalService create, apply locked, validation, ledger and persist paths", () => {
	const env = makeEnv();
	const { ctx, state, ref, service, root } = env;
	try {
		// No goal yet.
		assert.equal(service.apply(ctx, { mutate: (g) => g }).ok, false);
		assert.equal(service.persist(ctx), null);
		assert.equal(service.flushTurn(ctx), null);
		assert.equal(service.isTurnBuffered(), false);
		assert.equal(service.reconcileFocused(ctx), true);

		// Create without ledger and with focus change.
		const created = service.create(ctx, { goal: goal() });
		assert.equal(created.ok, true);
		assert.equal(created.focusChanged, true);
		assert.equal(state.focusChanged.length, 1);
		assert.ok(existsSync(goalStoragePath(ctx, created.goal.activePath!)));
		state.focusId = "g1";
		state.focused = created.goal;
		state.pool.set("g1", created.goal);

		// Expected id mismatch, stale token.
		assert.match((service.apply(ctx, { expectedGoalId: "other", mutate: (g) => g }) as any).message, /expected goal other/);
		const stale = ref.focusToken("g1");
		state.tokenCurrent = false;
		assert.match((service.apply(ctx, { focusToken: stale, mutate: (g) => g }) as any).message, /no longer focused/);
		state.tokenCurrent = true;

		// Successful locked apply with ledger function and objective merge from disk.
		const result = service.apply(ctx, {
			expectedGoalId: "g1",
			refreshFromDisk: true,
			mutate: (g) => ({ ...g, status: "paused", pauseReason: "later" }),
			ledger: (written) => [{ type: "goal_paused", goalId: written.id, reason: "later", at: "2026-01-01T00:00:00.000Z" }],
		});
		assert.equal(result.ok, true);
		if (result.ok) {
			assert.equal(result.goal.revision, (created.goal.revision ?? 0) + 1);
			assert.equal(result.focusChanged, false);
			assert.equal(state.focused.revision, result.goal.revision);
		}

		// Ledger function throwing returns no events (still succeeds).
		assert.equal(service.apply(ctx, { mutate: (g) => ({ ...g, status: "active" }), ledger: () => { throw new Error("ledger"); } }).ok, true);

		// Changing goal id causes focusChanged.
		const chained = service.apply(ctx, {
			mutate: (g) => ({ ...g, id: "g2", activePath: undefined }),
			ledger: [{ type: "goal_created", goalId: "g2", objective: "Objective", sisyphus: false, autoContinue: true, at: "2026-01-01T00:00:00.000Z" }],
		});
		assert.equal(chained.ok, true);
		if (chained.ok) {
			assert.equal(chained.focusChanged, true);
			assert.equal(state.focusId, "g2");
		}

		// commitFocused false keeps focus and writes active file.
		const notFocused = service.apply(ctx, { mutate: (g) => ({ ...g, objective: "Not focused" }), commitFocused: false });
		assert.equal(notFocused.ok, true);
		if (notFocused.ok) assert.equal(notFocused.goalId, "g2");

		// Archive path in applyLocked (adopt the disk state after the id change).
		invalidateGoalPoolCache();
		const poolAfter = readActiveGoalPool(ctx);
		state.pool = new Map(poolAfter);
		state.focusId = "g2";
		state.focused = poolAfter.get("g2")!;
		const archived = service.apply(ctx, { mutate: (g) => ({ ...g, status: "complete" }), archive: true });
		assert.equal(archived.ok, true, JSON.stringify(archived));
		if (archived.ok) assert.equal(archived.goal.activePath, undefined);

		// Missing disk file error (bypass reconcile to simulate the race).
		state.focused = goal({ id: "gone", activePath: ".pi/goals/active_goal_gone.md" });
		state.pool.set("gone", state.focused);
		state.focusId = "gone";
		const originalApplyReconcile = service.reconcileFocused.bind(service);
		service.reconcileFocused = () => true;
		let missing: any;
		try {
			missing = service.apply(ctx, { mutate: (g) => g });
		} finally {
			service.reconcileFocused = originalApplyReconcile;
		}
		assert.match(missing.message, /deleted or archived by another process/);

		// Revision mismatch error.
		const diskGoal = writeActiveGoalFile(ctx, goal({ id: "rev", activePath: undefined, revision: 2 }));
		state.focused = goal({ id: "rev", activePath: diskGoal.activePath, revision: 1 });
		state.pool.set("rev", state.focused);
		state.focusId = "rev";
		const originalMismatchReconcile = service.reconcileFocused.bind(service);
		service.reconcileFocused = () => true;
		let mismatch: any;
		try {
			mismatch = service.apply(ctx, { mutate: (g) => g });
		} finally {
			service.reconcileFocused = originalMismatchReconcile;
		}
		assert.match(mismatch.message, /modified by another process/);

		// Persist paths.
		assert.equal(service.persist(ctx), null); // current goal file revision differs? disk has revision 2, current 1 => delta maybe 0 => null
		state.focused = goal({ id: "rev", activePath: diskGoal.activePath, revision: 2, usage: { tokensUsed: 10, activeSeconds: 5 } });
		state.pool.set("rev", state.focused);
		// Same content as disk returns current without writing.
		assert.equal(service.persist(ctx), state.focused);
		// Changed content writes revision bump.
		state.focused = { ...state.focused, objective: "Changed" };
		const persisted = service.persist(ctx);
		assert.ok(persisted);
		assert.equal(persisted!.revision, 3);
		// Concurrent revision with usage delta merges.
		writeActiveGoalFile(ctx, { ...persisted!, revision: 5, usage: { tokensUsed: 20, activeSeconds: 9 } });
		state.focused = { ...persisted!, revision: 3, usage: { tokensUsed: 30, activeSeconds: 12 } };
		// Baseline was tracked at 10/5 (from create) or 20/9? current session usage delta merges.
		const merged = service.persist(ctx);
		assert.ok(merged);
		assert.equal(merged!.revision, 6);
		// Concurrent revision with zero delta returns null.
		state.focused = { ...state.focused, revision: 1, usage: { tokensUsed: 0, activeSeconds: 0 } };
		assert.equal(service.persist(ctx), null);
		// Lock failure returns null.
		state.focused = { ...state.focused, revision: 6, objective: "Locked" };
		const lockDir = goalStoragePath(ctx, GOAL_LOCK_DIR);
		mkdirSync(lockDir, { recursive: true });
		const lockPath = join(lockDir, `${safeLockName("rev")}.lock`);
		writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
		// persist uses 4 attempts × 25 ms; acceptable.
		assert.equal(service.persist(ctx), null);
		rmSync(lockPath, { force: true });
		// Missing activePath in persist returns null.
		state.focused = goal({ id: "noactive", activePath: undefined });
		assert.equal(service.persist(ctx), null);
		// Write focused archive path via persist on complete status.
		const diskComplete = writeActiveGoalFile(ctx, goal({ id: "done", activePath: undefined, status: "active" })) as any;
		state.focused = { ...diskComplete, status: "complete", objective: "Complete" };
		state.pool.set("done", state.focused);
		state.focusId = "done";
		const archivedPersist = service.persist(ctx);
		assert.ok(archivedPersist);
		assert.equal(archivedPersist!.activePath, undefined);
		// readFreshDiskGoal catch (bad active path) via apply (bypass reconcile).
		state.focused = goal({ id: "badpath", activePath: "../escape", revision: 0 });
		state.pool.set("badpath", state.focused);
		state.focusId = "badpath";
		service.reconcileFocused = () => true;
		try {
			assert.match((service.apply(ctx, { mutate: (g) => g }) as any).message, /deleted or archived/);
		} finally {
			service.reconcileFocused = originalMismatchReconcile;
		}
	} finally {
		rmSync(env.base, { recursive: true, force: true });
	}
});

test("GoalService buffered turns flush, reject conflicts, append events and end session", () => {
	const env = makeEnv();
	const { ctx, state, ref, service, root } = env;
	try {
		const created = service.create(ctx, { goal: goal() });
		state.focusId = "g1";
		state.focused = created.goal;
		state.pool.set("g1", created.goal);

		// beginTurn + flush with nothing staged clears active.
		service.beginTurn(ctx, "g1");
		assert.equal(service.isTurnBuffered(), true);
		service.beginTurn(ctx, "g1");
		assert.equal(service.flushTurn(ctx), null);
		assert.equal(service.isTurnBuffered(), false);
		service.beginTurn(ctx, "g1");
		service.endTurn(ctx);

		// Buffered apply, task update and batch update during a turn.
		service.beginTurn(ctx, "g1");
		const buffered = service.apply(ctx, {
			mutate: (g) => ({ ...g, taskList: { blockCompletion: false, proposedAt: "p", tasks: [{ id: "t1", title: "Task", status: "pending" }] }, currentTaskId: "t1" }),
		});
		assert.equal(buffered.ok, true);
		assert.equal(service.isTurnBuffered(), true);
		const taskUpdate = service.updateTask(ctx, {
			taskId: "t1",
			update: (task) => ({ ...task, status: "complete", evidence: "done" }),
			ledger: (_written, task) => [{ type: "task_complete", goalId: "g1", taskId: task.id, evidence: task.evidence, at: "2026-01-01T00:00:00.000Z" }],
		});
		assert.equal(taskUpdate.ok, true);
		const batch = service.updateTasks(ctx, [{ taskId: "t1", update: (task) => ({ ...task, status: "pending" }) }]);
		assert.equal(batch.ok, true);
		// appendEvents buffered same storage and immediate.
		assert.equal(service.appendEvents(ctx, [{ type: "goal_resumed", goalId: "g1", reason: "test", at: "2026-01-01T00:00:00.000Z" }]), true);
		assert.equal(service.appendEvents(ctx, [{ type: "goal_resumed", goalId: "g1", reason: "test", at: "2026-01-01T00:00:00.000Z" }], { immediate: true }), true);
		// Buffered updateTask errors: stale token, missing task list, invalid update.
		state.tokenCurrent = false;
		assert.match((service.updateTask(ctx, { focusToken: { goalId: "g1", revision: 0 }, taskId: "t1", update: (t) => t }) as any).message, /no longer focused/);
		state.tokenCurrent = true;
		assert.match((service.updateTask(ctx, { taskId: "missing", update: (t) => t }) as any).message, /not found/);
		// Missing task list buffered.
		const noTask = service.apply(ctx, { mutate: (g) => ({ ...g, taskList: undefined }) });
		assert.equal(noTask.ok, true);
		assert.match((service.updateTask(ctx, { taskId: "t1", update: (t) => t }) as any).message, /no task list/);
		// Restore task list for flush.
		service.apply(ctx, { mutate: (g) => ({ ...g, taskList: { blockCompletion: false, proposedAt: "p", tasks: [{ id: "t1", title: "Task", status: "pending" }] } }) });

		// Flush success writes and appends.
		const flushed = service.flushTurn(ctx);
		assert.ok(flushed);
		assert.equal(flushed!.revision, (created.goal.revision ?? 0) + 1);
		assert.equal(service.flushForAudit(ctx), null);

		// Lock failure during flush keeps buffer and sets flushError.
		state.focused = flushed!;
		service.beginTurn(ctx, "g1");
		service.apply(ctx, { mutate: (g) => ({ ...g, objective: "Locked turn" }) });
		const lockDir = goalStoragePath(ctx, GOAL_LOCK_DIR);
		mkdirSync(lockDir, { recursive: true });
		const lockPath = join(lockDir, `${safeLockName("g1")}.lock`);
		writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
		assert.equal(service.flushForAudit(ctx), "Goal storage is locked; pending changes have not been persisted.");
		assert.equal(service.isTurnBuffered(), true);
		// beginTurn while a locked buffer is open keeps the transaction open.
		service.beginTurn(ctx, "g1");
		assert.equal(service.isTurnBuffered(), true);
		// persist during a turn buffers the updated timestamp.
		assert.ok(service.persist(ctx));
		// applyBuffered while focus changed mid-turn and flush still locked returns error.
		state.focusId = "other";
		state.focused = goal({ id: "other", revision: 0 });
		state.pool.set("other", state.focused);
		assert.match((service.apply(ctx, { mutate: (g) => g }) as any).message, /locked/);
		rmSync(lockPath, { force: true });
		// Focus changed mid-turn: applyBuffered flushes previous buffer then switches to new goal.
		const otherDisk = writeActiveGoalFile(ctx, goal({ id: "other", activePath: undefined, revision: 0 }));
		state.focusId = "other";
		state.focused = otherDisk;
		state.pool.set("other", otherDisk);
		const switched = service.apply(ctx, { mutate: (g) => ({ ...g, objective: "other obj" }) });
		assert.equal(switched.ok, true);
		// End session with buffered changes: flush success then reset.
		const writtenSwitch = service.flushTurn(ctx);
		assert.ok(writtenSwitch);
		service.endSession(ctx);

		// Conflict rejection with existing fresh disk and focused goal.
		state.focusId = "g1";
		state.focused = goal({ id: "g1", revision: writtenSwitch!.revision, activePath: writtenSwitch!.activePath, usage: { tokensUsed: 10, activeSeconds: 5 } });
		state.pool.set("g1", state.focused);
		service.beginTurn(ctx, "g1");
		service.apply(ctx, { mutate: (g) => ({ ...g, usage: { tokensUsed: 50, activeSeconds: 5 } }) });
		writeActiveGoalFile(ctx, { ...state.focused, revision: (state.focused.revision ?? 0) + 1, usage: { tokensUsed: 20, activeSeconds: 6 } });
		assert.equal(service.flushTurn(ctx), null);
		assert.match(service.flushForAudit(ctx), /changed in another process/);
		assert.equal(state.focused.usage.tokensUsed, 60);
		// Conflict rejection when disk file is gone.
		service.beginTurn(ctx, "g1");
		service.apply(ctx, { mutate: (g) => ({ ...g, objective: "gone" }) });
		rmSync(goalStoragePath(ctx, state.focused.activePath!), { force: true });
		assert.equal(service.flushTurn(ctx), null);
		assert.equal(state.focusId, null);
		assert.ok(state.lost.some((entry) => entry.id === "g1"));
		// Conflict rejection when fresh disk exists but focused id differs (neither branch).
		const g2Disk = writeActiveGoalFile(ctx, goal({ id: "g2", revision: 0 }));
		state.focused = g2Disk;
		state.focusId = "g2";
		state.pool.set("g2", g2Disk);
		service.beginTurn(ctx, "g2");
		service.apply(ctx, { mutate: (g) => ({ ...g, objective: "conflict" }) });
		writeActiveGoalFile(ctx, { ...g2Disk, revision: 9 });
		state.focusId = "other";
		assert.equal(service.flushTurn(ctx), null);
		// endSession with active failing flush emits diagnostic.
		state.focusId = "g2";
		state.focused = g2Disk;
		service.beginTurn(ctx, "g2");
		service.apply(ctx, { mutate: (g) => ({ ...g, objective: "stuck" }) });
		writeActiveGoalFile(ctx, { ...g2Disk, revision: 11 });
		service.endSession(ctx);
		// appendEvents non-buffered path.
		assert.equal(service.appendEvents(ctx, []), true);
	} finally {
		rmSync(env.base, { recursive: true, force: true });
	}
});

test("GoalService reconcileFocused plans, task updates, retries and diagnostics", () => {
	const env = makeEnv();
	const { ctx, state, ref, service } = env;
	try {
		// Pool-only: no focused goal, disk has one.
		const disk = writeActiveGoalFile(ctx, goal({ id: "disk", activePath: undefined }));
		invalidateGoalPoolCache();
		assert.equal(service.reconcileFocused(ctx), true);
		assert.ok(state.pool.has("disk"));
		assert.equal(state.focusId, null);

		// Unchanged: focus disk in memory and source matches.
		state.pool = new Map([["disk", disk]]);
		state.focused = disk;
		state.focusId = "disk";
		assert.equal(service.reconcileFocused(ctx), true);
		assert.equal(state.reconciled.length, 1);

		// Focus from disk: memory has stale version.
		state.focused = { ...disk, objective: "stale" };
		state.pool = new Map([["disk", state.focused]]);
		assert.equal(service.reconcileFocused(ctx, { preserveMemoryUsage: true }), true);
		assert.equal(state.focused.objective, "Objective");
		// Focus from memory without activePath (new unsaved goal).
		state.focused = goal({ id: "mem", activePath: undefined });
		state.focusId = "mem";
		state.pool = new Map([["mem", state.focused]]);
		assert.equal(service.reconcileFocused(ctx), true);
		assert.equal(ref.getFocused()?.id, "mem");

		// Lost: focused has activePath but file missing.
		state.focused = goal({ id: "lost", activePath: ".pi/goals/active_goal_lost.md" });
		state.focusId = "lost";
		state.pool = new Map([["lost", state.focused]]);
		assert.equal(service.reconcileFocused(ctx), false);
		assert.ok(state.lost.some((entry) => entry.id === "lost"));

		// updateTask on persisted goal with task list.
		const withTasks = writeActiveGoalFile(ctx, goal({ id: "tasks", activePath: undefined, taskList: { blockCompletion: false, proposedAt: "p", tasks: [{ id: "t1", title: "Task", status: "pending" }] } }));
		invalidateGoalPoolCache();
		state.focused = withTasks;
		state.focusId = "tasks";
		state.pool = new Map([["tasks", withTasks]]);
		const updated = service.updateTask(ctx, { taskId: "t1", update: (t) => ({ ...t, status: "complete", evidence: "ok" }) });
		assert.equal(updated.ok, true);
		// updateTask validation failure.
		const gateFail = service.updateTask(ctx, { taskId: "t1", validate: () => ({ ok: false, message: "blocked" }), update: (t) => t });
		assert.match((gateFail as any).message, /blocked/);
		// Missing task.
		assert.match((service.updateTask(ctx, { taskId: "nope", update: (t) => t }) as any).message, /not found/);
		// Missing disk file for updateTask (bypass reconcile to simulate the race).
		state.focused = goal({ id: "gone2", activePath: ".pi/goals/active_goal_gone2.md" });
		state.focusId = "gone2";
		state.pool = new Map([["gone2", state.focused]]);
		const originalReconcile = service.reconcileFocused.bind(service);
		service.reconcileFocused = () => true;
		try {
			assert.match((service.updateTask(ctx, { taskId: "t1", update: (t) => t }) as any).message, /deleted or archived/);
		} finally {
			service.reconcileFocused = originalReconcile;
		}

		// Revision mismatch retries once then fails.
		const revGoal = writeActiveGoalFile(ctx, goal({ id: "retry", activePath: undefined, revision: 7, taskList: { blockCompletion: false, proposedAt: "p", tasks: [{ id: "t1", title: "Task", status: "pending" }] } }));
		state.focused = { ...revGoal, revision: 0 };
		state.focusId = "retry";
		state.pool = new Map([["retry", state.focused]]);
		const originalReconcile2 = service.reconcileFocused.bind(service);
		service.reconcileFocused = () => true;
		let retryFail: any;
		try {
			retryFail = service.updateTask(ctx, { taskId: "t1", update: (t) => ({ ...t, status: "complete" }) });
		} finally {
			service.reconcileFocused = originalReconcile2;
		}
		assert.match(retryFail.message, /modified by another process/);

		// task ledger throwing reports diagnostic.
		const ledgerGoal = writeActiveGoalFile(ctx, goal({ id: "ledger", activePath: undefined, taskList: { blockCompletion: false, proposedAt: "p", tasks: [{ id: "t1", title: "Task", status: "pending" }] } }));
		invalidateGoalPoolCache();
		invalidateGoalLedgerCache();
		state.focused = ledgerGoal;
		state.focusId = "ledger";
		state.pool = new Map([["ledger", ledgerGoal]]);
		const ledgerThrow = service.updateTask(ctx, {
			taskId: "t1",
			update: (t) => ({ ...t, status: "complete" }),
			ledger: () => { throw new Error("bad ledger"); },
		});
		assert.equal(ledgerThrow.ok, true);
		assert.ok(state.diagnostics.some((d) => d.message.includes("Ledger spec error")));

		// updateTasks: lost reconcile, no task list, token fail, missing/stale disk, persisted inactive, success.
		state.focused = goal({ id: "lost3", activePath: ".pi/goals/active_goal_lost3.md" });
		state.focusId = "lost3";
		state.pool = new Map([["lost3", state.focused]]);
		assert.match((service.updateTasks(ctx, []) as any).message, /No focused goal to mutate/);
		state.focused = ledgerGoal;
		state.focusId = "ledger";
		state.pool = new Map([["ledger", ledgerGoal]]);
		state.tokenCurrent = true;
		const batchSuccess = service.updateTasks(ctx, [{
			taskId: "t1",
			update: (t) => ({ ...t, status: "pending" }),
			ledger: () => [{ type: "task_reopened", goalId: "ledger", taskId: "t1", at: "2026-01-01T00:00:00.000Z" }],
		}]);
		assert.equal(batchSuccess.ok, true);
		// Token stale in batch.
		const staleBatch = service.updateTasks(ctx, [{ taskId: "t1", focusToken: { goalId: "wrong", revision: 0 }, update: (t) => t }]);
		assert.match((staleBatch as any).message, /focused goal changed/);
		// No task list.
		const noTasks = writeActiveGoalFile(ctx, goal({ id: "notasks", activePath: undefined }));
		state.focused = noTasks;
		state.focusId = "notasks";
		state.pool = new Map([["notasks", noTasks]]);
		assert.match((service.updateTasks(ctx, []) as any).message, /no task list/);
		// Missing fresh disk in updateTasks (bypass reconcile).
		state.focused = goal({ id: "missing4", activePath: ".pi/goals/active_goal_missing4.md", taskList: { blockCompletion: false, proposedAt: "p", tasks: [] } });
		state.focusId = "missing4";
		state.pool = new Map([["missing4", state.focused]]);
		const originalTasksReconcile = service.reconcileFocused.bind(service);
		service.reconcileFocused = () => true;
		let missingFresh: any;
		try {
			missingFresh = service.updateTasks(ctx, []);
		} finally {
			service.reconcileFocused = originalTasksReconcile;
		}
		assert.match(missingFresh.message, /changed in another process/);
		// Stale revision in updateTasks.
		const staleGoal = writeActiveGoalFile(ctx, goal({ id: "stale", activePath: undefined, revision: 7, taskList: { blockCompletion: false, proposedAt: "p", tasks: [{ id: "t1", title: "Task", status: "pending" }] } }));
		state.focused = { ...staleGoal, revision: 0 };
		state.focusId = "stale";
		state.pool = new Map([["stale", state.focused]]);
		service.reconcileFocused = () => true;
		try {
			assert.match((service.updateTasks(ctx, []) as any).message, /changed in another process/);
		} finally {
			service.reconcileFocused = originalTasksReconcile;
		}
		// Lost reconcile in apply and updateTask.
		state.focused = goal({ id: "lostapply", activePath: ".pi/goals/active_goal_lostapply.md", taskList: { blockCompletion: false, proposedAt: "p", tasks: [{ id: "t1", title: "Task", status: "pending" }] } });
		state.focusId = "lostapply";
		state.pool = new Map([["lostapply", state.focused]]);
		assert.match((service.apply(ctx, { mutate: (g) => g }) as any).message, /lost during reconciliation/);
		state.focused = goal({ id: "lostapply2", activePath: ".pi/goals/active_goal_lostapply2.md", taskList: { blockCompletion: false, proposedAt: "p", tasks: [{ id: "t1", title: "Task", status: "pending" }] } });
		state.focusId = "lostapply2";
		state.pool = new Map([["lostapply2", state.focused]]);
		assert.match((service.updateTask(ctx, { taskId: "t1", update: (t) => t }) as any).message, /lost during reconciliation/);
		// Non-turn stale token in updateTask.
		state.focused = ledgerGoal;
		state.focusId = "ledger";
		state.pool = new Map([["ledger", ledgerGoal]]);
		state.tokenCurrent = false;
		assert.match((service.updateTask(ctx, { taskId: "t1", focusToken: { goalId: "ledger", revision: 0 }, update: (t) => t }) as any).message, /no longer focused/);
		state.tokenCurrent = true;
		// Persisted goal not active in updateTasks.
		const pausedGoal = writeActiveGoalFile(ctx, goal({ id: "pausedbatch", activePath: undefined, status: "paused", taskList: { blockCompletion: false, proposedAt: "p", tasks: [] } }));
		state.focused = pausedGoal;
		state.focusId = "pausedbatch";
		state.pool = new Map([["pausedbatch", pausedGoal]]);
		assert.match((service.updateTasks(ctx, []) as any).message, /no longer active with tasks/);
		// Missing fresh disk in updateTaskAttempt and persist delta.
		const batchFail = service.updateTasks(ctx, [{ taskId: "t1", update: () => ({ ok: false, message: "bad task" }) }]);
		assert.match((batchFail as any).message, /no longer active with tasks/);
	} finally {
		rmSync(env.base, { recursive: true, force: true });
	}
});
