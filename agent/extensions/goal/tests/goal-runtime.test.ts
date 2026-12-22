import assert from "node:assert/strict";
import { test } from "node:test";
import { GoalRuntime } from "../extensions/goal-runtime.ts";

const goal = (over: Record<string, unknown> = {}) => ({
	id: "g1",
	objective: "Objective",
	status: "active",
	autoContinue: true,
	usage: { tokensUsed: 0, activeSeconds: 0 },
	revision: 2,
	...over,
}) as never;

const ctx = (options: { idle?: boolean; pending?: boolean; throwIdle?: boolean } = {}) => ({
	isIdle: () => {
		if (options.throwIdle) throw new Error("busy");
		return options.idle ?? true;
	},
	hasPendingMessages: () => options.pending ?? false,
}) as never;

test("runtime continuation scheduling covers queue, retry, cancel and dispatch", () => {
	const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
	const originalSetTimeout = globalThis.setTimeout;
	const originalClearTimeout = globalThis.clearTimeout;
	let nextHandle = 0;
	const handles = new Map<number, (typeof timers)[number]>();
	globalThis.setTimeout = ((fn: () => void, ms: number) => {
		const entry = { fn, ms, cleared: false };
		const handle = ++nextHandle;
		handles.set(handle, entry);
		timers.push(entry);
		return { unref: () => {}, handle } as never;
	}) as typeof setTimeout;
	globalThis.clearTimeout = ((handle: unknown) => {
		const entry = handles.get((handle as { handle?: number })?.handle ?? -1);
		if (entry) entry.cleared = true;
	}) as typeof clearTimeout;

	try {
		const sent: Array<{ content: string; details: Record<string, unknown> }> = [];
		const events: string[] = [];
		let currentGoal = goal();
		let actionable = true;
		let authorize: (() => Record<string, unknown> | null) | undefined = () => ({ generation: "gen", dispatchId: "d1" });
		let failDispatch = false;
		const runtime = new GoalRuntime({
			authorize: () => authorize?.() ?? null,
			recover: () => events.push("recover"),
			dispatchFailed: () => events.push("dispatchFailed"),
			sendFollowUp: (content, details) => {
				if (failDispatch) throw new Error("boom");
				sent.push({ content, details });
			},
			getGoal: () => currentGoal,
			isActionable: () => actionable,
		});

		// Non-active or non-autoContinue goals do not queue.
		runtime.queueContinuation(ctx(), goal({ status: "paused" }));
		runtime.queueContinuation(ctx(), goal({ autoContinue: false }));
		assert.equal(timers.length, 0);

		// Busy context schedules with 50ms retry; idle schedules immediately.
		runtime.queueContinuation(ctx({ idle: false }), currentGoal);
		assert.equal(timers.at(-1)?.ms, 50);
		runtime.clearContinuationTimer();
		assert.equal(timers.at(-1)?.cleared, true);
		runtime.queueContinuation(ctx(), currentGoal);
		assert.equal(timers.at(-1)?.ms, 0);
		assert.equal(runtime.continuationPendingFor("g1"), true);
		runtime.queueContinuation(ctx(), currentGoal);
		assert.equal(timers.filter((t) => !t.cleared).length, 1);
		runtime.queueContinuation(ctx(), currentGoal, true);
		// Force bypasses dedup.
		assert.equal(timers.filter((t) => !t.cleared).length, 1);
		runtime.clearContinuationTimer();

		// ctx throws in queue -> no timer.
		const beforeThrow = timers.length;
		runtime.queueContinuation(ctx({ throwIdle: true }), currentGoal);
		assert.equal(timers.length, beforeThrow);

		// Successful dispatch.
		runtime.queueContinuation(ctx(), currentGoal);
		timers.at(-1)!.fn();
		assert.equal(sent.length, 1);
		assert.match(sent[0]!.content, /g1/);
		assert.equal(runtime.continuationPendingFor("g1"), true);

		// Cancel queued state; actionable false clears queued.
		runtime.cancelContinuationFor("g1");
		assert.equal(runtime.continuationPendingFor("g1"), false);
		runtime.queueContinuation(ctx(), currentGoal, true);
		actionable = false;
		timers.at(-1)!.fn();
		assert.equal(runtime.continuationPendingFor("g1"), false);

		// Not ready at fire time reschedules; pending messages path.
		actionable = true;
		runtime.queueContinuation(ctx(), currentGoal, true);
		const pendingCtx = ctx({ pending: true });
		timers.at(-1)!.fn.call(null); // timer closure uses original ctx; instead schedule with pending ctx
		runtime.queueContinuation(pendingCtx, currentGoal, true);
		timers.at(-1)!.fn();
		assert.equal(timers.at(-1)?.ms, 50);
		// The rescheduled callback uses the captured pending ctx and keeps retrying.
		timers.at(-1)!.fn();
		assert.equal(timers.at(-1)?.ms, 50);
		runtime.clearContinuationTimer();

		// ctx throws at fire time clears queued.
		runtime.queueContinuation(ctx({ throwIdle: true }), currentGoal, true);
		// queueContinuation returns early on throw, so create a queued state then fire with throwing ctx manually.
		runtime.queueContinuation(ctx(), currentGoal, true);
		// Replace timer callback? Instead re-queue by directly calling with ctx whose isIdle flips.
		let flip = false;
		const flipCtx = { isIdle: () => { if (flip) throw new Error("no"); return true; }, hasPendingMessages: () => false } as never;
		runtime.queueContinuation(flipCtx, currentGoal, true);
		flip = true;
		timers.at(-1)!.fn();
		assert.equal(runtime.continuationPendingFor("g1"), false);

		// Goal changed before send clears queued.
		flip = false;
		runtime.queueContinuation(flipCtx, currentGoal, true);
		currentGoal = goal({ id: "other" });
		timers.at(-1)!.fn();
		assert.equal(runtime.continuationPendingFor("g1"), false);
		currentGoal = goal();

		// authorize null returns without dispatch.
		authorize = () => null;
		const beforeSent = sent.length;
		runtime.queueContinuation(ctx(), currentGoal, true);
		timers.at(-1)!.fn();
		assert.equal(sent.length, beforeSent);
		authorize = () => ({ generation: "gen", dispatchId: "d2" });

		// sendFollowUp throwing calls dispatchFailed.
		failDispatch = true;
		runtime.queueContinuation(ctx(), currentGoal, true);
		timers.at(-1)!.fn();
		assert.ok(events.includes("dispatchFailed"));
		failDispatch = false;

		// Network error retry scheduling, attempts, policy cap and recovery callback.
		assert.equal(runtime.scheduleNetworkErrorRetry(ctx(), goal({ status: "paused" })), null);
		assert.equal(runtime.scheduleNetworkErrorRetry(ctx(), goal({ autoContinue: false })), null);
		const firstPlan = runtime.scheduleNetworkErrorRetry(ctx(), currentGoal);
		assert.equal(firstPlan?.attempt, 1);
		assert.equal(firstPlan?.delayMs, 5000);
		// A second schedule while timer pending returns null.
		assert.equal(runtime.scheduleNetworkErrorRetry(ctx(), currentGoal), null);
		// Fire recovery with actionable false -> no recover.
		actionable = false;
		timers.at(-1)!.fn();
		assert.ok(!events.includes("recover"));
		// Next attempt with different goal resets attempt; recover called when actionable and goal matches.
		actionable = true;
		currentGoal = goal({ id: "g2" });
		const plan2 = runtime.scheduleNetworkErrorRetry(ctx(), currentGoal);
		assert.equal(plan2?.attempt, 1);
		timers.at(-1)!.fn();
		assert.ok(events.includes("recover"));
		// Wrong goal at callback -> no recover.
		const recoverCount = events.filter((e) => e === "recover").length;
		runtime.scheduleNetworkErrorRetry(ctx(), currentGoal);
		currentGoal = goal({ id: "other" });
		timers.at(-1)!.fn();
		assert.equal(events.filter((e) => e === "recover").length, recoverCount);
		currentGoal = goal({ id: "g2" });
		// Same goal increments attempt; bounded policy returns null once cap reached.
		runtime.scheduleNetworkErrorRetry(ctx(), currentGoal);
		timers.at(-1)!.fn();
		const capped = runtime.scheduleNetworkErrorRetry(ctx(), currentGoal, { maxAttempts: 1, maxDelayMs: 1000 });
		assert.equal(capped, null);
		runtime.clearNetworkErrorBackoff();
		runtime.clearNetworkErrorBackoff();
		assert.equal(runtime.cancelContinuationFor("g2"), undefined);
		runtime.cancelContinuationFor("g2");

		// Turn-stop guard and stale checkpoint state.
		runtime.advanceTurn();
		assert.equal(runtime.currentTurnStoppedGoalId(), null);
		runtime.markTurnStopped("g1");
		assert.equal(runtime.currentTurnStoppedGoalId(), "g1");
		(runtime as any).turnSeq += 1;
		assert.equal(runtime.currentTurnStoppedGoalId(), null);
		runtime.advanceTurn();
		assert.equal(runtime.currentTurnStoppedGoalId(), null);
		runtime.setCheckpoint("g1");
		assert.equal(runtime.getCheckpointGoalId(), "g1");
		assert.equal(runtime.isStaleCheckpointBlocked("get_goal"), false);
		assert.equal(runtime.isStaleCheckpointBlocked("edit"), true);

		// One-time reminders.
		assert.equal(runtime.isPostCompactReminderPending(), false);
		assert.equal(runtime.consumePostCompactReminder(), false);
		runtime.armPostCompactReminder();
		assert.equal(runtime.isPostCompactReminderPending(), true);
		assert.equal(runtime.consumePostCompactReminder(), true);
		assert.equal(runtime.consumePostCompactReminder(), false);
		runtime.armPostCompactReminder();
		runtime.clearPostCompactReminder();
		assert.equal(runtime.isPostCompactReminderPending(), false);
		runtime.armPostBudgetReminder();
		assert.equal(runtime.consumePostBudgetReminder(), true);
		assert.equal(runtime.consumePostBudgetReminder(), false);
		runtime.clearContinuationState();
	} finally {
		globalThis.setTimeout = originalSetTimeout;
		globalThis.clearTimeout = originalClearTimeout;
	}
});
