import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	buildGoalListText,
	buildUnfocusedOpenGoalsSummary,
	focusedGoalFromPool,
	goalSelectorLabel,
	mergeFocusedGoalWithDisk,
	openGoalsFromPool,
	otherOpenGoalCount,
	resolveSessionFocus,
	unfocusedOpenGoalsNotice,
} from "../extensions/goal-pool.ts";
import { WakeTimer } from "../extensions/goal-wake-timer.ts";
import {
	NETWORK_ERROR_BACKOFF_DELAYS_MS,
	networkErrorBackoffPlan,
} from "../extensions/network-error-backoff.ts";
import { planReconcile } from "../extensions/goal-reconcile.ts";
import { GoalWatch } from "../extensions/goal-watch.ts";
import { setProjectGoalStorage } from "../extensions/goal-storage-toggle.ts";
import { clearGoalStorageRootCache } from "../extensions/storage/goal-root.ts";
import { invalidateGoalSettingsCache } from "../extensions/settings/files.ts";
import { invalidateGoalPoolCache } from "../extensions/storage/goal-files.ts";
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
	...over,
}) as any;

test("goal pool helpers sort, focus, count and describe open goals", () => {
	const pool = new Map<string, any>([
		["g2", goal({ id: "g2", createdAt: "2026-01-03T00:00:00.000Z", sisyphus: true, activePath: ".pi/goals/active_goal_g2.md", usage: { tokensUsed: 1500, activeSeconds: 125 } })],
		["g1", goal({ id: "g1", createdAt: "2026-01-02T00:00:00.000Z" })],
		["done", goal({ id: "done", status: "complete", createdAt: "2026-01-01T00:00:00.000Z" })],
		["g3", goal({ id: "g3", createdAt: "2026-01-02T00:00:00.000Z" })],
	]);
	assert.deepEqual(openGoalsFromPool(pool).map((g) => g.id), ["g1", "g3", "g2"]);
	// Same createdAt breaks ties by id.
	const sameTime = new Map<string, any>([
		["b", goal({ id: "b", createdAt: "t" })],
		["a", goal({ id: "a", createdAt: "t" })],
	]);
	assert.deepEqual(openGoalsFromPool(sameTime).map((g) => g.id), ["a", "b"]);

	assert.equal(focusedGoalFromPool(pool, null), null);
	assert.equal(focusedGoalFromPool(pool, "g1")?.id, "g1");
	assert.equal(focusedGoalFromPool(pool, "missing"), null);
	assert.equal(otherOpenGoalCount(pool, "g1"), 2);
	assert.equal(otherOpenGoalCount(pool, null), 3);

	// resolveSessionFocus: focused open goal wins.
	assert.equal(resolveSessionFocus({ pool, focusEntry: { version: 1, focusedGoalId: "g1", reason: "selected" } }), "g1");
	// Focus entry pointing at none or a complete goal -> no focus (legacy not consulted when entry exists).
	assert.equal(resolveSessionFocus({ pool, focusEntry: { version: 1, focusedGoalId: "done", reason: "selected" } }), null);
	assert.equal(resolveSessionFocus({ pool, focusEntry: { version: 1, focusedGoalId: "missing", reason: "selected" } }), null);
	// No focus entry: legacy goal adopted even if not yet in pool.
	const legacy = goal({ id: "legacy" });
	const legacyPool = new Map<string, any>();
	assert.equal(resolveSessionFocus({ pool: legacyPool, legacyGoal: legacy }), "legacy");
	assert.equal(legacyPool.has("legacy"), true);
	assert.notEqual(legacyPool.get("legacy"), legacy);
	const legacyPool2 = new Map<string, any>([["legacy", legacy]]);
	assert.equal(resolveSessionFocus({ pool: legacyPool2, legacyGoal: legacy }), "legacy");
	assert.equal(legacyPool2.get("legacy"), legacy);
	assert.equal(resolveSessionFocus({ pool, legacyGoal: goal({ id: "done", status: "complete" }) }), null);
	// Auto-select single open goal only when enabled and exactly one.
	const singlePool = new Map<string, any>([["only", goal({ id: "only" })]]);
	assert.equal(resolveSessionFocus({ pool: singlePool, autoSelectSingleGoal: false }), null);
	assert.equal(resolveSessionFocus({ pool: singlePool, autoSelectSingleGoal: true }), "only");
	assert.equal(resolveSessionFocus({ pool, autoSelectSingleGoal: true }), null);
	assert.equal(resolveSessionFocus({ pool: new Map() }), null);

	assert.match(goalSelectorLabel(pool.get("g1"), "g1"), /^\* g1 \| running \| goal \| Objective$/);
	assert.match(goalSelectorLabel(pool.get("g2"), "g1"), /^  g2 \| sisyphus running \| sisyphus \| Objective \.pi\/goals\/active_goal_g2\.md$/);

	const listText = buildGoalListText(pool, "g1");
	assert.match(listText, /Open goals: 3/);
	assert.match(listText, /\* g1 — running · goal/);
	assert.match(listText, /g2 — sisyphus running · sisyphus · 2m05s · 1\.5K/);
	assert.match(listText, /  \.pi\/goals\/active_goal_g2\.md/);
	assert.match(buildGoalListText(new Map(), null), /No open goals/);

	assert.match(buildUnfocusedOpenGoalsSummary(1), /1 open goal exist/);
	assert.match(buildUnfocusedOpenGoalsSummary(2), /2 open goals exist/);
	assert.match(unfocusedOpenGoalsNotice(1), /1 open goal exist/);
	assert.match(unfocusedOpenGoalsNotice(2), /2 open goals exist/);

	const merged = mergeFocusedGoalWithDisk({
		memoryGoal: goal({ usage: { tokensUsed: 10, activeSeconds: 5 } }),
		diskGoal: goal({ objective: "Disk", usage: { tokensUsed: 20, activeSeconds: 1 } }),
	});
	assert.equal(merged.objective, "Disk");
	assert.deepEqual(merged.usage, { tokensUsed: 20, activeSeconds: 5 });
});

test("wake timer clamps delays and replaces pending timers; backoff ladder caps", async () => {
	const timer = new WakeTimer();
	timer.cancel(); // cancel with no timer
	let fired = 0;
	let delaySeen: number | undefined;
	const originalSetTimeout = globalThis.setTimeout;
	(globalThis as any).setTimeout = (fn: () => void, ms: number) => {
		delaySeen = ms;
		const handle: any = { unref: () => {}, fn };
		handle.id = setTimeoutReal(fn, 1);
		return handle;
	};
	const setTimeoutReal = originalSetTimeout;
	try {
		timer.arm(-5, () => { fired += 1; });
		assert.equal(delaySeen, 0);
		timer.arm(10, () => { fired += 1; });
		assert.equal(delaySeen, 10);
		// Arming again replaces the pending timer.
		timer.arm(2_147_483_647 * 2, () => { fired += 1; });
		assert.equal(delaySeen, 2_147_483_647);
	} finally {
		(globalThis as any).setTimeout = originalSetTimeout;
		timer.cancel();
		timer.cancel();
	}
	// Let the 1ms timers run; only replacement semantics matter.
	await new Promise((resolve) => originalSetTimeout(resolve, 5));
	void fired;

	assert.equal(NETWORK_ERROR_BACKOFF_DELAYS_MS[4], 80_000);
	assert.equal(networkErrorBackoffPlan(0), undefined);
	assert.equal(networkErrorBackoffPlan(1.5), undefined);
	assert.equal(networkErrorBackoffPlan(1)?.delayMs, 5_000);
	assert.equal(networkErrorBackoffPlan(2)?.delayMs, 10_000);
	assert.equal(networkErrorBackoffPlan(5)?.delayMs, 80_000);
	assert.equal(networkErrorBackoffPlan(9)?.delayMs, 80_000);
	const bounded = networkErrorBackoffPlan(3, { maxAttempts: 2, maxDelayMs: 15_000 });
	assert.equal(bounded, undefined);
	assert.equal(networkErrorBackoffPlan(2, { maxAttempts: 2, maxDelayMs: 15_000 })?.delayMs, 10_000);
	assert.equal(networkErrorBackoffPlan(1, { maxAttempts: 0, maxDelayMs: 1_000 })?.delayMs, 1_000);
});

test("reconcile plans unchanged, pool-only, focus, memory-only and lost cases", () => {
	const current = goal({ id: "g1", activePath: ".pi/goals/active_goal_g1.md" });
	const view = new Map<string, any>([["g1", current]]);
	const source = new Map<string, any>([["g1", current]]);
	// Unchanged with focus.
	const unchanged = planReconcile({ current, focusedGoalId: "g1", view, source, buffered: null });
	assert.equal(unchanged.kind, "unchanged");
	assert.equal(unchanged.kind === "unchanged" ? unchanged.goal : undefined, current);
	// Unchanged without focus: goal undefined.
	const unchangedNoFocus = planReconcile({ current, focusedGoalId: null, view, source, buffered: null });
	assert.equal(unchangedNoFocus.kind, "unchanged");
	assert.equal(unchangedNoFocus.kind === "unchanged" ? unchangedNoFocus.goal : "x", undefined);
	// Unchanged with buffered goal replaced in view.
	const buffered = goal({ id: "g1", objective: "New" });
	const unchangedBuffered = planReconcile({
		current,
		focusedGoalId: "g1",
		view: new Map([["g1", buffered]]),
		source,
		buffered,
	});
	assert.equal(unchangedBuffered.kind, "unchanged");
	// Unchanged without focus when source contains the same object.
	const poolOnlyEven = planReconcile({ current: null, focusedGoalId: null, view, source, buffered: null });
	assert.equal(poolOnlyEven.kind, "unchanged");
	// Unchanged false: source has different object, unfocused -> pool-only.
	const changedSource = new Map<string, any>([["g1", { ...current }]]);
	const poolOnly = planReconcile({ current: null, focusedGoalId: null, view, source: changedSource, buffered: null });
	assert.equal(poolOnly.kind, "pool-only");
	if (poolOnly.kind === "pool-only") assert.equal(poolOnly.pool.get("g1"), changedSource.get("g1"));
	// Buffered overlay added to fresh pool.
	const freshSource = new Map<string, any>();
	const poolOnlyBuffered = planReconcile({ current: null, focusedGoalId: null, view, source: freshSource, buffered });
	assert.equal(poolOnlyBuffered.kind, "pool-only");
	if (poolOnlyBuffered.kind === "pool-only") assert.equal(poolOnlyBuffered.pool.get("g1"), buffered);
	// Focused goal from disk.
	const diskGoal = goal({ id: "g2", objective: "Disk" });
	const focusFromDisk = planReconcile({ current: null, focusedGoalId: "g2", view: new Map(), source: new Map([["g2", diskGoal]]), buffered: null });
	assert.equal(focusFromDisk.kind, "focus");
	assert.equal(focusFromDisk.kind === "focus" && focusFromDisk.fromDisk, true);
	assert.equal(focusFromDisk.kind === "focus" ? focusFromDisk.goal : undefined, diskGoal);
	// Preserve memory usage merges usage from memory with disk fields.
	const memGoal = goal({ id: "g2", objective: "Mem", usage: { tokensUsed: 50, activeSeconds: 9 } });
	const mergedFocus = planReconcile({ current: memGoal, focusedGoalId: "g2", view: new Map(), source: new Map([["g2", diskGoal]]), buffered: null, preserveMemoryUsage: true });
	assert.equal(mergedFocus.kind, "focus");
	if (mergedFocus.kind === "focus") {
		assert.equal(mergedFocus.goal.objective, "Disk");
		assert.deepEqual(mergedFocus.goal.usage, { tokensUsed: 50, activeSeconds: 9 });
	}
	// Focused goal only in memory with no activePath: keep it.
	const memoryOnly = goal({ id: "m1" });
	const focusMemory = planReconcile({ current: memoryOnly, focusedGoalId: "m1", view: new Map([["m1", memoryOnly]]), source: new Map(), buffered: null });
	assert.equal(focusMemory.kind, "focus");
	assert.equal(focusMemory.kind === "focus" && focusMemory.fromDisk, false);
	// Focused goal gone from disk and had a path -> lost.
	const lost = planReconcile({ current, focusedGoalId: "g1", view, source: new Map(), buffered: null });
	assert.equal(lost.kind, "lost");
	assert.equal(lost.kind === "lost" ? lost.lostGoalId : undefined, "g1");
	const lostNoCurrent = planReconcile({ current: null, focusedGoalId: "zz", view: new Map(), source: new Map(), buffered: null });
	assert.equal(lostNoCurrent.kind, "lost");
	assert.equal(lostNoCurrent.kind === "lost" ? lostNoCurrent.lostGoalId : "x", null);
});

test("goal watch raises stall and budget warnings once with the right settings", () => {
	const base = mkdtempSync(join(tmpdir(), "goal-watch-"));
	const previousAgent = process.env.PI_CODING_AGENT_DIR;
	const previousStallEnv = process.env.PI_GOAL_STALL;
	try {
		const agent = join(base, "agent");
		const cwd = join(base, "project");
		mkdirSync(agent, { recursive: true });
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		process.env.PI_CODING_AGENT_DIR = agent;
		writeFileSync(join(cwd, ".pi", "goal-settings.json"), JSON.stringify({ stallTimeoutMinutes: 1 }));
		invalidateGoalSettingsCache();

		const events: any[] = [];
		const notifications: Array<[string, string]> = [];
		const session: any = { goal: goal({ id: "g1", usage: { tokensUsed: 0, activeSeconds: 0 } }) };
		const ctx: any = { cwd, ui: { notify: (message: string, level: string) => notifications.push([message, level]) } };
		const goalService: any = { appendEvents: (_ctx: any, evts: any[]) => events.push(...evts) };
		const watch = new GoalWatch({ session, goalService, getCommands: () => undefined });

		// Not active / no auto-continue: no stall note.
		session.goal = goal({ status: "paused" });
		assert.equal(watch.checkStall(ctx), "");
		session.goal = goal({ autoContinue: false });
		assert.equal(watch.checkStall(ctx), "");

		// Active auto-continue: no stall before the timeout.
		session.goal = goal({ id: "g1", autoContinue: true });
		assert.equal(watch.checkStall(ctx), "");
		assert.equal(watch.isStalled(), false);

		// Move time forward: stall fires once and writes a ledger event + notification.
		const realNow = Date.now;
		const baseTime = realNow();
		Date.now = () => baseTime + 120_000;
		try {
			const note = watch.checkStall(ctx);
			assert.match(note, /\[GOAL STALLED goalId=g1\]/);
			assert.match(note, /No continuation or tool activity for 1 minute\./);
			assert.equal(watch.isStalled(), true);
			assert.equal(events.at(-1)?.type, "goal_stalled");
			assert.equal(notifications.at(-1)?.[1], "warning");
			assert.match(notifications.at(-1)![0], /Goal stalled: no activity for 1 minute\./);
			// Second call does not repeat.
			assert.equal(watch.checkStall(ctx), "");
		} finally {
			Date.now = realNow;
		}
		// touchActivity clears the stall; a throwing appendEvents does not crash.
		watch.touchActivity();
		assert.equal(watch.isStalled(), false);
		goalService.appendEvents = () => { throw new Error("ledger down"); };
		Date.now = () => baseTime + 180_000;
		try {
			assert.match(watch.checkStall(ctx), /\[GOAL STALLED/);
		} finally {
			Date.now = realNow;
		}
		// Zero/invalid stall timeout disables the check.
		writeFileSync(join(cwd, ".pi", "goal-settings.json"), JSON.stringify({ stallTimeoutMinutes: 0 }));
		invalidateGoalSettingsCache();
		watch.touchActivity();
		assert.equal(watch.checkStall(ctx), "");

		// Budget warnings: fires once per threshold, once per call even across multiple thresholds.
		goalService.appendEvents = (_ctx: any, evts: any[]) => events.push(...evts);
		session.goal = goal({ id: "b1", tokenBudget: 100, usage: { tokensUsed: 0, activeSeconds: 0 } });
		watch.warnAboutBudget(ctx, goal({ tokenBudget: undefined }));
		watch.warnAboutBudget(ctx, goal({ status: "paused", tokenBudget: 100, usage: { tokensUsed: 60, activeSeconds: 0 } }));
		watch.warnAboutBudget(ctx, goal({ tokenBudget: 100, usage: { tokensUsed: 0, activeSeconds: 0 } }));
		assert.equal(notifications.filter(([m]) => m.includes("Token budget")).length, 0);
		watch.warnAboutBudget(ctx, goal({ id: "b1", tokenBudget: 100, usage: { tokensUsed: 60, activeSeconds: 0 } }));
		assert.equal(notifications.at(-1)?.[1], "warning");
		assert.match(notifications.at(-1)![0], /Token budget 60% used \(60\/100 tokens\)/);
		assert.match(notifications.at(-1)![0], /\/goal tweak|\/goal-tweak/);
		assert.equal(events.at(-1)?.type, "goal_budget_warning");
		assert.equal(events.at(-1)?.pct, 60);
		// Same threshold not repeated.
		watch.warnAboutBudget(ctx, goal({ id: "b1", tokenBudget: 100, usage: { tokensUsed: 60, activeSeconds: 0 } }));
		assert.equal(events.filter((e) => e.type === "goal_budget_warning").length, 1);
		// Crossing multiple thresholds at once fires one warning per call.
		watch.warnAboutBudget(ctx, goal({ id: "b1", tokenBudget: 100, usage: { tokensUsed: 95, activeSeconds: 0 } }));
		assert.equal(events.filter((e) => e.type === "goal_budget_warning").length, 2);
		assert.equal(events.at(-1)?.pct, 95);
		watch.warnAboutBudget(ctx, goal({ id: "b1", tokenBudget: 100, usage: { tokensUsed: 95, activeSeconds: 0 } }));
		assert.equal(events.filter((e) => e.type === "goal_budget_warning").length, 2);
		// A raised budget re-arms warnings.
		watch.warnAboutBudget(ctx, goal({ id: "b1", tokenBudget: 200, usage: { tokensUsed: 120, activeSeconds: 0 } }));
		assert.equal(events.filter((e) => e.type === "goal_budget_warning").length, 3);
		// Throwing ledger append does not crash the warning.
		goalService.appendEvents = () => { throw new Error("down"); };
		ctx.ui.notify = () => {};
		assert.doesNotThrow(() => watch.warnAboutBudget(ctx, goal({ id: "b2", tokenBudget: 100, usage: { tokensUsed: 80, activeSeconds: 0 } })));
		// Commands hint when commands configured.
		const watch2 = new GoalWatch({ session, goalService: { appendEvents: () => {} } as any, getCommands: () => ({ "goal-tweak": ["gt"] }) });
		const notes2: Array<[string, string]> = [];
		watch2.warnAboutBudget({ cwd, ui: { notify: (m: string, l: string) => notes2.push([m, l]) } } as any, goal({ id: "b3", tokenBudget: 100, usage: { tokensUsed: 55, activeSeconds: 0 } }));
		assert.match(notes2[0]![0], /\/gt/);
	} finally {
		if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgent;
		if (previousStallEnv === undefined) delete process.env.PI_GOAL_STALL;
		else process.env.PI_GOAL_STALL = previousStallEnv;
		invalidateGoalSettingsCache();
		clearGoalStorageRootCache();
	}
});

test("setProjectGoalStorage migrates goals and refuses a configured goalsRoot", () => {
	const base = mkdtempSync(join(tmpdir(), "goal-storage-toggle-"));
	const previousAgent = process.env.PI_CODING_AGENT_DIR;
	const previousRoot = process.env.PI_GOAL_ROOT;
	try {
		const agent = join(base, "agent");
		const cwd = join(base, "project");
		mkdirSync(agent, { recursive: true });
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		process.env.PI_CODING_AGENT_DIR = agent;
		delete process.env.PI_GOAL_ROOT;
		writeFileSync(join(cwd, ".pi", "goal-settings.json"), "{}");
		invalidateGoalSettingsCache();
		clearGoalStorageRootCache();
		invalidateGoalPoolCache();
		invalidateGoalLedgerCache();

		const flushes: any[] = [];
		const appended: Array<[string | null, string]> = [];
		const assigned: Array<string | null> = [];
		const uiCalls: any[] = [];
		const state: any = {
			goalsById: new Map(),
			focusedGoalId: "g1",
			focusStorageRoot: "",
			externalFocusRoot: false,
			assignFocusedGoalId: (id: string | null) => { assigned.push(id); state.focusedGoalId = id; },
		};
		const deps: any = {
			state,
			focus: { appendEntry: (id: string | null, reason: string) => appended.push([id, reason]) },
			goalService: { flushTurn: (c: any) => flushes.push(c) },
			updateUI: (c: any) => uiCalls.push(c),
		};
		const ctx: any = { cwd, sessionManager: { getSessionId: () => "s1" } };
		// A goal in the session pool moves to the project pool on enable.
		const sessionDir = join(agent, "goal-sessions", "s1");
		mkdirSync(sessionDir, { recursive: true });
		writeFileSync(join(sessionDir, "active_goal_1_g1.md"), JSON.stringify({ version: 3, ...goal({ id: "g1", activePath: ".pi/goals/active_goal_1_g1.md", objective: "Session goal" }) }) + "\n");
		const result = setProjectGoalStorage(deps, ctx, true);
		assert.equal(result.moved, 1);
		assert.equal(result.to, join(cwd, ".pi", "goals"));
		assert.equal(JSON.parse(readFileSync(join(cwd, ".pi", "goal-settings.json"), "utf8")).goalsInProject, true);
		assert.equal(flushes.length, 1);
		assert.equal(state.focusStorageRoot, join(cwd, ".pi", "goals"));
		assert.equal(state.externalFocusRoot, false);
		assert.equal(state.goalsById.has("g1"), true);
		assert.equal(assigned.length, 0);
		assert.deepEqual(appended[0], ["g1", "migrated"]);
		assert.equal(uiCalls.length, 1);

		// Disable: moves back to the session root; focus goal missing from the new pool is cleared.
		const back = setProjectGoalStorage(deps, ctx, false);
		assert.equal(back.to, join(agent, "goal-sessions", "s1"));
		assert.equal(JSON.parse(readFileSync(join(cwd, ".pi", "goal-settings.json"), "utf8")).goalsInProject, false);
		assert.equal(state.goalsById.has("g1"), true);
		// Remove state goal so the missing-focus branch runs on enable with an empty pool.
		state.goalsById = new Map();
		state.focusedGoalId = "ghost";
		const ghost = setProjectGoalStorage(deps, ctx, true);
		assert.equal(ghost.moved, 1);
		assert.deepEqual(assigned, [null]);
		assert.deepEqual(appended.at(-1), [null, "migrated"]);

		// A configured goalsRoot refuses the toggle.
		process.env.PI_GOAL_ROOT = join(base, "root");
		invalidateGoalSettingsCache();
		clearGoalStorageRootCache();
		assert.throws(() => setProjectGoalStorage(deps, ctx, true), /goalsRoot is set in settings or PI_GOAL_ROOT/);
		// Regression check for imported internals still available.
		assert.ok(existsSync(agent));
	} finally {
		if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgent;
		if (previousRoot === undefined) delete process.env.PI_GOAL_ROOT;
		else process.env.PI_GOAL_ROOT = previousRoot;
		invalidateGoalSettingsCache();
		clearGoalStorageRootCache();
		invalidateGoalPoolCache();
		invalidateGoalLedgerCache();
	}
});
