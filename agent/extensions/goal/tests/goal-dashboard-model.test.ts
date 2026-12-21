import assert from "node:assert/strict";
import { test } from "node:test";
import {
	deriveAuditResultCard,
	deriveAuditorDashboardModel,
} from "../extensions/widgets/auditor-dashboard-model.ts";
import {
	deriveCurrentTask,
	deriveCurrentTaskSubtaskProgress,
	deriveGoalDashboardModel,
	deriveGoalStatus,
	deriveTopLevelTaskProgress,
	flattenTaskTree,
} from "../extensions/widgets/goal-dashboard-model.ts";
import {
	applyStableHeightBound,
	boundWidgetRenderLines,
	measureDockReserve,
	newStableHeightState,
	WIDGET_HEIGHT_RESERVE,
} from "../extensions/widgets/widget-height.ts";

const goal = (over: Record<string, unknown> = {}) => ({
	id: "g1",
	objective: "Objective",
	status: "active",
	autoContinue: true,
	usage: { tokensUsed: 0, activeSeconds: 0 },
	sisyphus: false,
	createdAt: "t",
	updatedAt: "t",
	revision: 0,
	...over,
}) as any;

test("auditor dashboard model follows percentage bands and finished verdicts", () => {
	const progress = (over: Record<string, unknown> = {}) => ({
		phase: "running",
		percentage: 0,
		elapsedMs: 1000,
		label: "Auditor",
		recentOutput: [],
		...over,
	}) as any;
	// Active: bands.
	const p10 = deriveAuditorDashboardModel(progress({ percentage: 10 }));
	assert.equal(p10.active, true);
	assert.deepEqual(p10.checks.map((c) => c.state), ["running", "pending", "pending", "pending", "pending"]);
	const p30 = deriveAuditorDashboardModel(progress({ percentage: 30 }));
	assert.deepEqual(p30.checks.map((c) => c.state), ["passed", "running", "pending", "pending", "pending"]);
	const p50 = deriveAuditorDashboardModel(progress({ percentage: 50, currentTool: "read", currentToolArgs: "--x" }));
	assert.deepEqual(p50.checks.map((c) => c.state), ["passed", "passed", "running", "pending", "pending"]);
	assert.equal(p50.currentTool, "read");
	assert.equal(p50.currentToolArgs, "--x");
	const p70 = deriveAuditorDashboardModel(progress({ percentage: 70 }));
	assert.deepEqual(p70.checks.map((c) => c.state), ["passed", "passed", "passed", "running", "pending"]);
	const p90 = deriveAuditorDashboardModel(progress({ percentage: 90 }));
	assert.deepEqual(p90.checks.map((c) => c.state), ["passed", "passed", "passed", "passed", "running"]);
	// Undefined percentage clamps to 0; over 100 clamps to 100; round.
	assert.equal(deriveAuditorDashboardModel(progress({ percentage: undefined })).percentage, undefined);
	assert.equal(deriveAuditorDashboardModel(progress({ percentage: 150 })).percentage, 100);
	assert.equal(deriveAuditorDashboardModel(progress({ percentage: -5 })).percentage, 0);
	assert.equal(deriveAuditorDashboardModel(progress({ percentage: 19.6 })).percentage, 20);

	// Done: all pass, decision follows verdict.
	const approved = deriveAuditorDashboardModel(progress({ phase: "done" }), { verdict: "approved", auditorLabel: "Custom" });
	assert.equal(approved.active, false);
	assert.equal(approved.auditorLabel, "Custom");
	assert.deepEqual(approved.checks.map((c) => c.state), ["passed", "passed", "passed", "passed", "passed"]);
	const disapproved = deriveAuditorDashboardModel(progress({ phase: "done" }), { verdict: "disapproved" });
	assert.equal(disapproved.checks.at(-1)?.state, "failed");
	const errored = deriveAuditorDashboardModel(progress({ phase: "done" }), { verdict: "error" });
	assert.equal(errored.checks.at(-1)?.state, "failed");
	// No verdict at all -> decision passed.
	const unknown = deriveAuditorDashboardModel(progress({ phase: "done" }));
	assert.equal(unknown.checks.at(-1)?.state, "passed");
	assert.equal(unknown.verdict, undefined);

	// Result cards.
	const ok = deriveAuditResultCard("approved", "ignored");
	assert.equal(ok.label, "APPROVED");
	assert.equal(ok.lines.length, 3);
	const err = deriveAuditResultCard("error", "  boom \n boom ");
	assert.equal(err.label, "ERROR");
	assert.deepEqual(err.lines, ["boom boom"]);
	const blankError = deriveAuditResultCard("error", "  ");
	assert.match(blankError.lines[0]!, /could not finish/);
	const changes = deriveAuditResultCard("disapproved", [
		"Audit report:",
		"Auditor: someone",
		"1. First <finding>",
		"- Bullet two",
		"* Third bullet",
		"✓ Fourth ignored due to cap",
		"<disapproved/>",
	].join("\n"));
	assert.equal(changes.label, "CHANGES REQUIRED");
	assert.deepEqual(changes.lines, ["First <finding>", "Bullet two", "Third bullet"]);
	const longFinding = deriveAuditResultCard("disapproved", "x".repeat(250));
	assert.equal(longFinding.lines[0]!.length, 200);
	assert.equal(longFinding.lines[0]!.endsWith("..."), true);
	const emptyFindings = deriveAuditResultCard("disapproved", "Audit report:\n<approved/>");
	assert.deepEqual(emptyFindings.lines, ["Audit report: <approved/>"]);
	const emptyReport = deriveAuditResultCard("disapproved", "  ");
	assert.match(emptyReport.lines[0]!, /requested changes/);
});

test("dashboard status, task progress, tree flattening and current task inference", () => {
	assert.equal(deriveGoalStatus(goal()).code, "running");
	assert.equal(deriveGoalStatus(goal({ autoContinue: false })).code, "idle");
	assert.equal(deriveGoalStatus(goal({ status: "paused", stopReason: "agent", pauseReason: "r", pauseSuggestedAction: "s" }))?.label, "Paused (agent)");
	assert.equal(deriveGoalStatus(goal({ status: "paused", stopReason: "user" })).label, "Paused (user)");
	assert.equal(deriveGoalStatus(goal({ status: "paused" })).label, "Paused");
	const blocked = deriveGoalStatus(goal({ status: "blocked", pauseReason: "b", pauseSuggestedAction: "a" }));
	assert.equal(blocked.code, "blocked");
	assert.equal(blocked.reason, "b");
	assert.equal(blocked.suggestedAction, "a");
	assert.equal(deriveGoalStatus(goal({ status: "budget_limited" })).code, "budget_limited");
	assert.equal(deriveGoalStatus(goal({ status: "complete" })).code, "complete");

	assert.equal(deriveTopLevelTaskProgress(goal()), undefined);
	assert.equal(deriveTopLevelTaskProgress(goal({ taskList: { tasks: [], blockCompletion: false, proposedAt: "p" } })), undefined);
	const prog = deriveTopLevelTaskProgress(goal({
		taskList: {
			tasks: [
				{ id: "a", title: "A", status: "complete", subtasks: [{ id: "a1", title: "A1", status: "pending" }] },
				{ id: "b", title: "B", status: "skipped" },
				{ id: "c", title: "C", status: "pending" },
			],
			blockCompletion: false,
			proposedAt: "p",
		},
	}));
	assert.deepEqual(prog, { completed: 2, total: 3, percentage: 67 });

	const tree = flattenTaskTree([
		{ id: "a", title: "A", status: "complete", completedAt: "c", evidence: "e", subtasks: [{ id: "a1", title: "A1", status: "pending" }, { id: "a2", title: "A2", status: "skipped" }] },
		{ id: "b", title: "B", status: "pending" },
	], "b");
	assert.deepEqual(tree.map((n) => [n.id, n.depth, n.isCurrent]), [["a", 0, false], ["a1", 1, false], ["a2", 1, false], ["b", 0, true]]);
	assert.equal(tree[0]!.totalSubtasks, 2);
	assert.equal(tree[0]!.completedSubtasks, 1);
	assert.equal(tree[0]!.evidence, "e");
	assert.equal(flattenTaskTree(undefined).length, 0);

	const tasks = [
		{ id: "p", title: "P", status: "pending", subtasks: [{ id: "c1", title: "C1", status: "complete" }, { id: "c2", title: "C2", status: "skipped" }, { id: "c3", title: "C3", status: "pending" }] },
		{ id: "leaf", title: "Leaf", status: "pending" },
	];
	assert.deepEqual(deriveCurrentTaskSubtaskProgress({ id: "p" }, tasks), { completedSubtasks: 2, totalSubtasks: 3, subtaskPercentage: 67 });
	assert.deepEqual(deriveCurrentTaskSubtaskProgress({ id: "leaf" }, tasks), { completedSubtasks: 0, totalSubtasks: 0, subtaskPercentage: 0 });
	assert.deepEqual(deriveCurrentTaskSubtaskProgress({ id: "missing" }, tasks), { completedSubtasks: 0, totalSubtasks: 0, subtaskPercentage: 0 });

	// Derive current task: persisted pending wins; completed/invalid falls back to first pending (inferred).
	const nodes = flattenTaskTree(tasks);
	assert.equal(deriveCurrentTask(goal({ taskList: { tasks, blockCompletion: false, proposedAt: "p" }, currentTaskId: "p" }), nodes)?.id, "p");
	assert.equal(deriveCurrentTask(goal({ taskList: { tasks, blockCompletion: false, proposedAt: "p" }, currentTaskId: "c1" }), nodes)?.inferred, true);
	const inferred = deriveCurrentTask(goal({ taskList: { tasks, blockCompletion: false, proposedAt: "p" }, currentTaskId: "nope" }), nodes);
	assert.equal(inferred?.id, "p");
	assert.equal(inferred?.inferred, true);
	assert.equal(deriveCurrentTask(goal(), nodes), undefined);
	assert.equal(deriveCurrentTask(goal({ taskList: { tasks: [], blockCompletion: false, proposedAt: "p" } }), []), undefined);
	const allDone = flattenTaskTree([{ id: "a", title: "A", status: "complete" }]);
	assert.equal(deriveCurrentTask(goal({ taskList: { tasks: [{ id: "a", title: "A", status: "complete" }], blockCompletion: false, proposedAt: "p" } }), allDone), undefined);
});

test("deriveGoalDashboardModel covers status overrides, budgets, usage, tasks-disabled and caching", () => {
	assert.equal(deriveGoalDashboardModel(null, { focused: false, otherOpenGoals: 0 }), null);
	const interrupted = deriveGoalDashboardModel(goal({ scheduler: { version: 1, owner: "o", generation: "g", used: 0, phase: "interrupted", repairUsed: false } }), { focused: true, otherOpenGoals: 1 });
	assert.equal(interrupted?.status.code, "idle");
	assert.equal(interrupted?.status.label, "Waiting for you");
	const waiting = deriveGoalDashboardModel(goal({ scheduler: { version: 1, owner: "o", generation: "g", used: 0, phase: "waiting", repairUsed: false, wait: { id: "i", token: "t", reason: "r", deadline: 1_000 }, decision: { kind: "wait" } } }), { focused: true, otherOpenGoals: 0 });
	assert.equal(waiting?.status.label, "Waiting");
	assert.ok(waiting?.scheduling.length);

	const rich = deriveGoalDashboardModel(goal({
		objective: "Ship the thing",
		tokenBudget: 1000,
		usage: { tokensUsed: 1500, activeSeconds: 125 },
		activePath: ".pi/goals/active_goal_1_g1.md",
		verificationContract: "vc",
		skipAuditor: true,
		taskList: {
			tasks: [
				{ id: "a", title: "A", status: "complete", completedAt: "2026-01-01T00:00:00Z" },
				{ id: "b", title: "B", status: "pending" },
			],
			blockCompletion: false,
			proposedAt: "p",
		},
	}), {
		focused: true,
		otherOpenGoals: 2,
		ledgerEvents: [{ type: "task_complete", goalId: "g1", taskId: "a", evidence: "done", at: "2026-01-01T00:00:00Z" }] as any,
		activityLimit: 5,
		maxAutonomousRuns: 5,
		showAutonomousRuns: true,
	});
	assert.equal(rich?.goalId, "g1");
	assert.equal(rich?.title, "Ship the thing");
	assert.equal(rich?.focused, true);
	assert.equal(rich?.auditorEnabled, false);
	assert.equal(rich?.filePath, ".pi/goals/active_goal_1_g1.md");
	assert.equal(rich?.usage.footerBits, "2m05s 1.5K");
	assert.deepEqual(rich?.budget, { used: 1500, total: 1000, percentage: 100, remaining: 0 });
	assert.deepEqual(rich?.taskProgress, { completed: 1, total: 2, percentage: 50 });
	assert.equal(rich?.currentTask?.id, "b");
	assert.equal(rich?.currentTask?.inferred, true);
	assert.equal(rich?.goalVerificationContract, "vc");
	assert.equal(rich?.otherOpenGoals, 2);
	assert.ok(rich?.recentActivity.some((a) => a.text.includes("Completed “A”")));
	assert.equal(rich?.scheduling[0], "Autonomous runs: 0/5.");

	// No usage: footerBits empty; archived path fallback; no budget.
	const plain = deriveGoalDashboardModel(goal({ status: "paused", archivedPath: ".pi/goals/archived/x.md" }), { focused: false, otherOpenGoals: 0 });
	assert.equal(plain?.usage.footerBits, "");
	assert.equal(plain?.filePath, ".pi/goals/archived/x.md");
	assert.equal(plain?.budget, undefined);
	assert.equal(plain?.taskProgress, undefined);
	assert.equal(plain?.auditorEnabled, true);

	// Tasks disabled omits task sections.
	const disabled = deriveGoalDashboardModel(goal({ taskList: { tasks: [{ id: "a", title: "A", status: "pending" }], blockCompletion: false, proposedAt: "p" } }), { focused: false, otherOpenGoals: 0, tasksDisabled: true });
	assert.equal(disabled?.taskTree.length, 0);
	assert.equal(disabled?.taskProgress, undefined);
	assert.equal(disabled?.currentTask, undefined);
	// Repeated call with same inputs hits the presentation cache.
	assert.deepEqual(deriveGoalDashboardModel(goal({ taskList: { tasks: [{ id: "a", title: "A", status: "pending" }], blockCompletion: false, proposedAt: "p" } }), { focused: false, otherOpenGoals: 0 }), deriveGoalDashboardModel(goal({ taskList: { tasks: [{ id: "a", title: "A", status: "pending" }], blockCompletion: false, proposedAt: "p" } }), { focused: false, otherOpenGoals: 0 }));
	// Commands option reaches scheduling parts (claimed phase uses commandInstructions).
	const withCommands = deriveGoalDashboardModel(goal({ status: "active", scheduler: { version: 1, owner: "o", generation: "g", used: 1, phase: "claimed", repairUsed: false, dispatch: { id: "d", kind: "ready", claimedAt: 1 } } }), { focused: true, otherOpenGoals: 0, commands: { "goal-resume": ["gr"] } });
	assert.ok(withCommands!.scheduling.some((line) => line.includes("/gr")));
});

test("widget height bounding keeps frames stable and measures dock reserve", () => {
	assert.equal(WIDGET_HEIGHT_RESERVE, 6);
	assert.deepEqual(boundWidgetRenderLines(["a", "b", "c"], 20), ["a", "b", "c"]);
	assert.deepEqual(boundWidgetRenderLines(["a", "b", "c"], undefined), ["a", "b", "c"]);
	assert.deepEqual(boundWidgetRenderLines(["a", "b", "c"], 2), ["a"]);
	assert.deepEqual(boundWidgetRenderLines(["a", "b", "c"], 0), ["a", "b", "c"]);
	assert.deepEqual(boundWidgetRenderLines(["a", "b", "c"], -1), ["a", "b", "c"]);

	const state = newStableHeightState();
	assert.ok(state);
	// applyStableHeightBound clips to available terminal space and remembers a cap.
	const lines = Array.from({ length: 100 }, (_, i) => `line ${i}`);
	const bounded = applyStableHeightBound(lines, 30, state);
	assert.ok(bounded.length < lines.length);
	// Repeating with the same terminal keeps the same bound.
	assert.deepEqual(applyStableHeightBound(lines, 30, state), bounded);
	// Huge terminal yields all lines (capped by available rows).
	const all = applyStableHeightBound(["a"], 100, state);
	assert.deepEqual(all, ["a"]);
	// Tiny terminal still yields at least one line.
	assert.ok(applyStableHeightBound(lines, 8, state).length >= 1);
	assert.deepEqual(applyStableHeightBound([], 30, state), []);
	// measureDockReserve returns undefined when no tui-like structure is given.
	assert.equal(measureDockReserve({} as any, { render: () => [], invalidate: () => {} } as any, 80), undefined);
});

test("applyStableHeightBound latches per regime, slices growth and pads shrink", () => {
	const state = newStableHeightState();
	// Unbounded without terminal rows.
	assert.deepEqual(applyStableHeightBound(["a", "b"], undefined, state), ["a", "b"]);
	assert.deepEqual(applyStableHeightBound(["a", "b"], 0, state), ["a", "b"]);
	// First render latches 2 lines in regime A; growth slices back to 2; shrink pads to 2.
	const a1 = applyStableHeightBound(["a", "b"], 30, state, "A");
	assert.deepEqual(a1, ["a", "b"]);
	assert.equal((state as any).stickyRegime, "A");
	const grown = applyStableHeightBound(["a", "b", "c", "d"], 30, state, "A");
	assert.deepEqual(grown, ["a", "b"]);
	const shrunk = applyStableHeightBound(["a"], 30, state, "A");
	assert.deepEqual(shrunk, ["a", ""]);
	// Regime change re-latches from the new natural height.
	const b1 = applyStableHeightBound(["x", "y", "z"], 30, state, "B");
	assert.deepEqual(b1, ["x", "y", "z"]);
	// Terminal resize re-latches.
	const resized = applyStableHeightBound(["x"], 10, state, "B");
	assert.deepEqual(resized, ["x"]);
	// Reserve change re-latches (smaller reserve gives more cap).
	const more = applyStableHeightBound(Array.from({ length: 10 }, (_, i) => String(i)), 30, state, "B", 4);
	assert.equal(more.length, 10);
	// Cap when natural exceeds terminal - reserve.
	const fresh = newStableHeightState();
	const capped = applyStableHeightBound(Array.from({ length: 20 }, (_, i) => String(i)), 10, fresh, "C");
	assert.equal(capped.length, 4);
	// lines equal to stickyCap return same array reference.
	const same = ["a", "b"];
	const state2 = newStableHeightState();
	applyStableHeightBound(same, 30, state2, "A");
	assert.equal(applyStableHeightBound(same, 30, state2, "A"), same);
});

test("measureDockReserve measures regular and fullscreen dock layouts", () => {
	const self = { render: () => [], invalidate: () => {} } as any;
	// No children or too few -> undefined.
	assert.equal(measureDockReserve({} as any, self, 80), undefined);
	assert.equal(measureDockReserve({ children: [] } as any, self, 80), undefined);
	assert.equal(measureDockReserve({ children: [{ render: () => [] }] } as any, self, 80), undefined);

	// Regular layout: self sits directly in a top-level widget container; first child (document) skipped.
	const regularTop = [
		{ render: () => ["doc"] }, // skipped as first top-level
		{ render: () => ["status"] }, // 1
		{ children: [self], render: () => ["self"] }, // widget container skipped
		{ render: () => ["editor1", "editor2"] }, // 2
		{ render: () => ["footer"] }, // 1
	];
	const regular = measureDockReserve({ children: regularTop } as any, self, 80);
	assert.equal(regular, 1 + 2 + 1 + 1); // total 4 + slack 1

	// Fullscreen layout: top-level [transcript, dock(vstack)]; self inside nested container.
	const dockVStack = {
		children: [
			{ render: () => ["chat"] }, // first in dockList (not top) is counted
			{ children: [self], render: () => ["self"] }, // widget container
			{ render: () => ["editor", "line2", "line3"] }, // 3
		],
	};
	const fullscreenTop = [
		{ render: () => ["transcript"] }, // doc-like: counted because dockList !== top? top-level i===0 skip only if dockList===top
		dockVStack,
	];
	const full = measureDockReserve({ children: fullscreenTop } as any, self, 80);
	// dockList = dockVStack.children; i===0 counted ("chat" 1), widget skipped, editor 3, slack 1.
	// Wait, dockList !== top so i===0 not skipped -> 1 + 3 + 1 = 5.
	assert.equal(full, 5);

	// Missing self in children -> undefined.
	assert.equal(measureDockReserve({ children: [{ render: () => [] }, { children: [] }] } as any, self, 80), undefined);
	// Sibling without render is skipped; non-array render skipped.
	const mixed = [
		{ render: () => ["doc"] },
		{ children: [self], render: () => ["self"] },
		{ render: () => "not-an-array" },
		null as any,
		{ render: () => ["ok"] },
	];
	assert.equal(measureDockReserve({ children: mixed } as any, self, 80), 2); // only "ok" (1) + slack 1; doc skipped (top i=0)
	// Sibling render throwing -> undefined.
	const throwing = [
		{ render: () => ["doc"] },
		{ children: [self], render: () => ["self"] },
		{ render: () => { throw new Error("boom"); } },
	];
	assert.equal(measureDockReserve({ children: throwing } as any, self, 80), undefined);
});
