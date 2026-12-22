import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GoalView } from "../extensions/goal-view.ts";
import { clearGoalStorageRootCache } from "../extensions/storage/goal-root.ts";
import { invalidateGoalSettingsCache } from "../extensions/settings/files.ts";

const goal = (over: Record<string, unknown> = {}) => ({
	id: "g1",
	objective: "Objective",
	status: "active",
	autoContinue: true,
	usage: { tokensUsed: 0, activeSeconds: 10 },
	sisyphus: false,
	createdAt: "t",
	updatedAt: "t",
	revision: 0,
	...over,
}) as never;

const makeCtx = (options: { hasUI?: boolean; cwd?: string; root?: string } = {}) => {
	const calls: Array<{ kind: string; args: unknown[] }> = [];
	const ctx: any = {
		hasUI: options.hasUI ?? true,
		cwd: options.cwd ?? "/tmp",
		goalStorageRoot: options.root,
		ui: {
			setStatus: (...args: unknown[]) => calls.push({ kind: "status", args }),
			setWidget: (...args: unknown[]) => calls.push({ kind: "widget", args }),
		},
	};
	return { ctx, calls };
};

const makeView = (over: Record<string, unknown> = {}) => {
	const session: any = {
		goal: null,
		goalsById: new Map(),
		activeAudit: null,
		...(over.session as object ?? {}),
	};
	const accounting = {
		isActiveFor: () => false,
		liveSeconds: () => 0,
		...(over.accounting as object ?? {}),
	};
	const deps: any = {
		session,
		accounting,
		isInterruptionHeld: () => false,
		getCommands: () => undefined,
		isStalled: () => false,
		loadWidget: async () => ({
			makeGoalWidgetFactory: (options: any) => {
				return (_tui: unknown, _theme: unknown) => {
					const component = { render: () => [], invalidate() {}, update() {} };
					if (options.componentRef) options.componentRef.current = component;
					return component;
				};
			},
		}) as never,
		...over,
	};
	const view = new GoalView(deps);
	return { view, deps };
};

test("GoalView display goal, audit cards and animation lifecycle", async () => {
	const originalSetTimeout = globalThis.setTimeout;
	const originalClearTimeout = globalThis.clearTimeout;
	const originalSetInterval = globalThis.setInterval;
	const originalClearInterval = globalThis.clearInterval;
	const timeouts: Array<{ fn: () => void; ms: number; cleared: boolean; handle: number }> = [];
	const intervals: Array<{ fn: () => void; ms: number; cleared: boolean; handle: number }> = [];
	let id = 0;
	globalThis.setTimeout = ((fn: () => void, ms: number) => {
		const handle = ++id;
		timeouts.push({ fn, ms, cleared: false, handle });
		return { unref: () => {}, handle } as never;
	}) as typeof setTimeout;
	globalThis.clearTimeout = ((handle: unknown) => {
		const h = (handle as { handle?: number })?.handle;
		const entry = timeouts.find((item) => item.handle === h);
		if (entry) entry.cleared = true;
	}) as typeof clearTimeout;
	globalThis.setInterval = ((fn: () => void, ms: number) => {
		const handle = ++id;
		intervals.push({ fn, ms, cleared: false, handle });
		return { handle } as never;
	}) as typeof setInterval;
	globalThis.clearInterval = ((handle: unknown) => {
		const h = (handle as { handle?: number })?.handle;
		const entry = intervals.find((item) => item.handle === h);
		if (entry) entry.cleared = true;
	}) as typeof clearInterval;

	try {
		let active = false;
		let live = 0;
		let invalidated = 0;
		const { view, deps } = makeView({
			session: { goal: goal(), goalsById: new Map([["g1", goal()]]) },
			accounting: { isActiveFor: () => active, liveSeconds: () => live },
		});
		view.widgetRef.current = { invalidate: () => { invalidated++; }, update: () => {} } as never;

		// goalForDisplay branches.
		assert.equal(view.goalForDisplay(), deps.session.goal);
		active = true;
		assert.equal(view.goalForDisplay(), deps.session.goal);
		live = 5;
		const display = view.goalForDisplay() as any;
		assert.equal(display.usage.activeSeconds, 15);
		deps.session.goal = goal({ status: "paused" });
		assert.equal(view.goalForDisplay(), deps.session.goal);
		active = false;
		deps.session.goal = null;
		assert.equal(view.goalForDisplay(), null);

		// Dashboard expand toggles and invalidates.
		assert.equal(view.isDashboardExpanded(), false);
		view.toggleDashboardExpanded();
		assert.equal(view.isDashboardExpanded(), true);
		assert.equal(invalidated, 1);
		view.toggleDashboardExpanded();

		// Audit result card auto-clears after its timer; replacing clears the old timer.
		view.setAuditResult("approved", "ok");
		assert.equal(view.auditResult?.verdict, "approved");
		assert.equal(timeouts.at(-1)?.ms, 6000);
		const firstTimer = timeouts.at(-1)!;
		view.setAuditResult("disapproved", "no");
		assert.equal(firstTimer.cleared, true);
		const secondTimer = timeouts.at(-1)!;
		// Stale timer callback (result replaced) does nothing.
		firstTimer.fn();
		assert.equal(view.auditResult?.verdict, "disapproved");
		// Clear manually; callback after clear is harmless.
		view.clearAuditResult();
		assert.equal(view.auditResult, null);
		view.setAuditResult("error", "boom");
		const thirdTimer = timeouts.at(-1)!;
		const beforeInvalidated = invalidated;
		thirdTimer.fn();
		assert.equal(view.auditResult, null);
		assert.equal(invalidated, beforeInvalidated + 1);
		// clearAuditResult with no timer is a no-op.
		view.clearAuditResult();

		// Audit animation start/stop and abort.
		view.stopAuditAnimation(); // no timer
		const handle = setInterval(() => {}, 1000) as never;
		view.auditAnimationTimer = handle;
		view.stopAuditAnimation();
		assert.equal(view.auditAnimationTimer, null);
		// abortAudit: no audit or not running returns.
		view.abortAudit();
		deps.session.activeAudit = { phase: "done", controller: new AbortController() };
		view.abortAudit();
		const controller = new AbortController();
		view.auditProgress = { recentOutput: [], phase: "running", elapsedMs: 1 };
		view.auditAnimationTimer = setInterval(() => {}, 1000) as never;
		deps.session.activeAudit = { phase: "running", controller };
		view.abortAudit();
		assert.equal(controller.signal.aborted, true);
		assert.equal(deps.session.activeAudit.phase, "awaiting-choice");
		assert.equal(view.auditProgress, null);
		assert.equal(view.auditAnimationTimer, null);
		assert.equal(invalidated, beforeInvalidated + 2);
	} finally {
		globalThis.setTimeout = originalSetTimeout;
		globalThis.clearTimeout = originalClearTimeout;
		globalThis.setInterval = originalSetInterval;
		globalThis.clearInterval = originalClearInterval;
	}
});

test("GoalView update coalesces, renders statuses and registers the widget", async () => {
	const base = mkdtempSync(join(tmpdir(), "goal-view-"));
	const root = join(base, "goals");
	mkdirSync(root, { recursive: true });
	clearGoalStorageRootCache();
	invalidateGoalSettingsCache();
	try {
		const { view, deps } = makeView({
			session: { goal: null, goalsById: new Map(), activeAudit: null },
		});
		const noUi = makeCtx({ hasUI: false, cwd: base, root });
		view.update(noUi.ctx);
		assert.equal(noUi.calls.length, 0);

		// Coalesced updates: first schedules, second returns; microtask renders once.
		const harness = makeCtx({ cwd: base, root });
		let renders = 0;
		harness.ctx.ui.setWidget = (...args: unknown[]) => {
			renders++;
			harness.calls.push({ kind: "widget", args });
		};
		deps.isInterruptionHeld = () => true;
		view.update(harness.ctx);
		view.update(harness.ctx);
		await new Promise((resolve) => setTimeout(resolve, 0));
		// Interruption is held: no goal-interrupt clear; no goal/open goals clears.
		assert.deepEqual(harness.calls[0], { kind: "status", args: ["goal", undefined] });
		assert.ok(!harness.calls.some((call) => call.kind === "status" && call.args[0] === "goal-interrupt"));
		assert.deepEqual(harness.calls.at(-1), { kind: "widget", args: ["goal", undefined] });

		// No focused goal with an open goal shows unfocused status and registers widget.
		deps.isInterruptionHeld = () => false;
		deps.session.goalsById = new Map([["g1", goal()]]);
		harness.calls.length = 0;
		view.update(harness.ctx);
		await new Promise((resolve) => setTimeout(resolve, 0));
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.ok(harness.calls.some((call) => call.kind === "status" && call.args[0] === "goal" && String(call.args[1]).includes("goal: unfocused")));
		assert.ok(renders >= 1);
		// Widget already requested: update calls widgetRef.current.update().
		let updated = 0;
		view.widgetRef.current = { invalidate: () => {}, update: () => { updated++; } } as never;
		view.update(harness.ctx);
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.equal(updated, 1);

		// hideUnfocusedBanner true clears instead of showing.
		const hiddenDir = join(base, ".pi");
		mkdirSync(hiddenDir, { recursive: true });
		writeFileSync(join(hiddenDir, "goal-settings.json"), JSON.stringify({ hideUnfocusedBanner: true }));
		invalidateGoalSettingsCache();
		harness.calls.length = 0;
		view.update(harness.ctx);
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.deepEqual(harness.calls.at(-1), { kind: "widget", args: ["goal", undefined] });
		rmSync(join(hiddenDir, "goal-settings.json"), { force: true });
		invalidateGoalSettingsCache();

		// Focused goal clears footer hint and registers widget; factory callback creates component.
		deps.session.goal = goal();
		view.clear(harness.ctx);
		view.update(harness.ctx);
		await new Promise((resolve) => setTimeout(resolve, 0));
		await new Promise((resolve) => setTimeout(resolve, 0));
		const widgetCall = harness.calls.filter((call) => call.kind === "widget" && call.args[0] === "goal" && typeof call.args[1] === "function").at(-1);
		assert.ok(widgetCall);
		const factory = widgetCall!.args[1] as any;
		const widget = factory({ requestRender: () => {} }, { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t });
		assert.ok(widget);
		assert.ok(view.widgetRef.current);

		// Clearing while the widget import is in flight does not register it.
		const delayed = makeView({ session: { goal: goal(), goalsById: new Map([["g1", goal()]]) } });
		const calls2 = makeCtx({ cwd: base, root });
		delayed.view.update(calls2.ctx);
		delayed.view.clear(calls2.ctx);
		await new Promise((resolve) => setTimeout(resolve, 0));
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.ok(!calls2.calls.some((call) => call.kind === "widget" && typeof call.args[1] === "function"));

		// clear with no UI still resets refs.
		const noUi2 = makeCtx({ hasUI: false, cwd: base, root });
		delayed.view.widgetRef.current = { invalidate: () => {}, update: () => {} } as never;
		delayed.view.clear(noUi2.ctx);
		assert.equal(delayed.view.widgetRef.current, null);
		assert.equal(noUi2.calls.length, 0);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});
