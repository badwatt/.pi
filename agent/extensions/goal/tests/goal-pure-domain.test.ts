import assert from "node:assert/strict";
import { test } from "node:test";
import {
	displayObjectiveTitle,
	displayStatusLabel,
	footerStatus,
	formatDuration,
	formatTokenValue,
	statusLabel,
} from "../extensions/goal-display.ts";
import {
	auditorReportText,
	buildCompletionReport,
	buildGoalCreatedReport,
	buildTaskSummary,
	checkSubtasksComplete,
	clearGoalCommandMessage,
	countOrderedSteps,
	findSubtaskDepthViolation,
	findTaskInTree,
	formatGoalBudget,
	shouldArmPostCompactReminder,
	shouldInjectPostCompactReminder,
	sisyphusStepProgress,
	skipAllSubtasks,
	taskCompletionBlockWarning,
	updateTaskInTree,
	validateGoalAgentPause,
	validateGoalBlock,
	validateGoalCompletion,
} from "../extensions/goal-policy.ts";
import {
	asRecord,
	cloneGoal,
	createGoal,
	currentTaskIdIsPending,
	goalFocusDetails,
	normalizeGoalFocusEntry,
	normalizeGoalRecord,
	normalizeRelPath,
	normalizeTaskItem,
	normalizeTaskList,
	nowIso,
	safeIdPart,
	summarizeGoal,
	validateTokenBudgetInput,
} from "../extensions/goal-record.ts";
import {
	countTasks,
	convertFlatTasks,
	mergeTasksWithExisting,
	renderTaskLines,
} from "../extensions/goal-task-tree.ts";
import {
	applyTaskBatch,
	applyTaskUpdate,
	resolveUpdatedCurrentTaskId,
	withUpdatedTask,
} from "../extensions/goal-task-update.ts";
import { deriveTasksFromObjective } from "../extensions/goal-task-derive.ts";
import { countTaskSubtree } from "../extensions/goal-task-count.ts";
import { taskIndex } from "../extensions/goal-task-index.ts";
import {
	extractVerificationContract,
	promptSafeObjective,
	sisyphusObjectiveSufficient,
} from "../extensions/goal-contract.ts";
import {
	newGoalScheduler,
	normalizeGoalScheduler,
	schedulerSummary,
	schedulerSummaryParts,
} from "../extensions/goal-scheduler-state.ts";
import {
	GoalAccounting,
	budgetLine,
	budgetReached,
	budgetRemaining,
	contextUsageLine,
	modelBudgetLine,
} from "../extensions/goal-accounting.ts";
import {
	assistantTurnTokens,
	extractGoalIdFromInjectedMessage,
	hasAbortedAssistantMessage,
	hasErrorAssistantMessage,
	hasNetworkErrorAssistantMessage,
	isAbortedAssistantMessage,
	isErrorAssistantMessage,
	isMeaningfulProgressToolCall,
	isNetworkErrorAssistantMessage,
	providerErrorText,
} from "../extensions/goal-messages.ts";

const task = (over: Record<string, unknown> = {}) => ({
	id: "t1",
	title: "Task",
	status: "pending",
	...over,
}) as any;
const goal = (over: Record<string, unknown> = {}) => ({
	id: "g1",
	objective: "Objective",
	status: "active",
	autoContinue: true,
	usage: { tokensUsed: 0, activeSeconds: 0 },
	sisyphus: false,
	createdAt: "now",
	updatedAt: "now",
	...over,
}) as any;

test("goal-display formats objectives, tokens, durations and status lines", () => {
	assert.equal(displayObjectiveTitle("=== Goal ===\nObjective: Ship it\nmore"), "Ship it");
	assert.equal(displayObjectiveTitle("Objective： 中文目标"), "中文目标");
	assert.equal(displayObjectiveTitle("Success criteria: done\nFirst line"), "First line");
	assert.equal(displayObjectiveTitle("  \n  ===== GOAL =====\n  Actual text "), "Actual text");
	assert.equal(displayObjectiveTitle(""), "");
	assert.equal(displayObjectiveTitle("x".repeat(200)), "x".repeat(200));

	assert.equal(formatTokenValue(0), "0 tokens");
	assert.equal(formatTokenValue(999), "999 tokens");
	assert.equal(formatTokenValue(1000), "1K (1,000) tokens");
	assert.equal(formatTokenValue(1500), "1.5K (1,500) tokens");
	assert.equal(formatTokenValue(10_000), "10K (10,000) tokens");
	assert.equal(formatTokenValue(1_000_000), "1M (1,000,000) tokens");
	assert.equal(formatTokenValue(10_500_000), "11M (10,500,000) tokens");
	assert.equal(formatTokenValue(1_000_000_000), "1B (1,000,000,000) tokens");
	assert.equal(formatTokenValue(12_000_000_000), "12B (12,000,000,000) tokens");
	assert.equal(formatTokenValue(-5), "0 tokens");

	assert.equal(formatDuration(0), "0s");
	assert.equal(formatDuration(65), "1m05s");
	assert.equal(formatDuration(3661), "1h01m01s");
	assert.equal(formatDuration(-3), "0s");

	assert.equal(statusLabel(goal({ status: "active", autoContinue: true })), "running");
	assert.equal(statusLabel(goal({ status: "active", autoContinue: false })), "active");
	assert.equal(statusLabel(goal({ status: "paused", stopReason: "agent" })), "paused (agent)");
	assert.equal(statusLabel(goal({ status: "paused", stopReason: "user" })), "paused");
	assert.equal(statusLabel(goal({ status: "blocked", sisyphus: true })), "sisyphus blocked");
	assert.equal(statusLabel(goal({ status: "budget_limited" })), "budget limited");
	assert.equal(statusLabel(goal({ status: "complete" })), "complete");

	assert.equal(displayStatusLabel(goal({ status: "active", autoContinue: true })), "running");
	assert.equal(displayStatusLabel(goal({ status: "active", autoContinue: true, sisyphus: true })), "sisyphus running");
	assert.equal(displayStatusLabel(goal({ status: "paused", stopReason: "agent" })), "paused (agent)");
	assert.equal(displayStatusLabel(goal({ status: "paused", stopReason: "agent", sisyphus: true })), "sisyphus paused (agent)");
	assert.equal(displayStatusLabel(goal({ status: "blocked" })), "blocked");
	assert.equal(displayStatusLabel(goal({ status: "blocked", sisyphus: true })), "sisyphus blocked");
	assert.equal(displayStatusLabel(goal({ status: "budget_limited" })), "budget limited");
	assert.equal(displayStatusLabel(goal({ status: "budget_limited", sisyphus: true })), "sisyphus budget limited");
	assert.equal(displayStatusLabel(goal({ status: "active", autoContinue: false })), "active");
	assert.equal(displayStatusLabel(goal({ status: "active", autoContinue: false, sisyphus: true })), "sisyphus active");
	assert.equal(displayStatusLabel(goal({ status: "paused", stopReason: "user" })), "paused");
	assert.equal(displayStatusLabel(goal({ status: "paused", stopReason: "user", sisyphus: true })), "sisyphus paused");
	assert.equal(displayStatusLabel(goal({ status: "complete" })), "complete");
	assert.equal(displayStatusLabel(goal({ status: "complete", sisyphus: true })), "sisyphus complete");

	assert.equal(footerStatus(goal({ usage: { tokensUsed: 0, activeSeconds: 0 } })), "goal: running - Objective");
	assert.equal(footerStatus(goal({ sisyphus: true, usage: { tokensUsed: 1200, activeSeconds: 125 } })), "goal✊: sisyphus running [2m05s 1.2K] - Objective");
	assert.equal(footerStatus(goal({ usage: { tokensUsed: 500, activeSeconds: 0 } })), "goal: running [500] - Objective");
});

test("goal-policy validates transitions, reports and task helpers", () => {
	assert.deepEqual(validateGoalCompletion({ goal: null }), { ok: false, message: "No goal is set." });
	assert.equal(validateGoalCompletion({ goal: goal() }).ok, true);
	assert.equal(validateGoalCompletion({ goal: goal({ status: "paused" }) }).ok, true);
	assert.equal(validateGoalCompletion({ goal: goal({ status: "budget_limited" }) }).ok, true);
	assert.equal(validateGoalCompletion({ goal: goal({ status: "blocked" }) }).ok, false);
	const mismatch = validateGoalCompletion({ goal: goal(), runningGoalId: "other" });
	assert.equal(mismatch.ok, false);
	assert.match(mismatch.message, /active goal changed/);
	assert.equal(validateGoalBlock({ goal: null }).ok, false);
	assert.equal(validateGoalBlock({ goal: goal({ status: "active" }) }).ok, true);
	assert.equal(validateGoalBlock({ goal: goal({ status: "paused" }) }).ok, false);
	assert.equal(validateGoalAgentPause({ goal: null }).ok, false);
	assert.equal(validateGoalAgentPause({ goal: goal({ status: "active" }) }).ok, true);
	assert.equal(validateGoalAgentPause({ goal: goal({ status: "paused" }) }).ok, false);
	assert.equal(clearGoalCommandMessage({ archived: true }), "Goal cleared and archived.");
	assert.equal(clearGoalCommandMessage({ archived: false }), "No goal is set.");

	assert.equal(buildTaskSummary({ tasks: [], blockCompletion: false, proposedAt: "x" }), "No tasks");
	assert.equal(buildTaskSummary({ tasks: [task({ status: "complete" }), task({ id: "t2" })], blockCompletion: false, proposedAt: "x" }), "1/2 tasks complete");
	assert.equal(buildTaskSummary({ tasks: [task({ status: "complete" }), task({ id: "t2", status: "skipped" })], blockCompletion: false, proposedAt: "x" }), "1/2 tasks complete (1 skipped)");
	assert.equal(taskCompletionBlockWarning({ tasks: [task()], blockCompletion: false, proposedAt: "x" }), null);
	assert.equal(taskCompletionBlockWarning({ tasks: [task({ status: "complete" })], blockCompletion: true, proposedAt: "x" }), null);
	assert.match(taskCompletionBlockWarning({ tasks: [task(), task({ id: "t2" })], blockCompletion: true, proposedAt: "x" })!, /2 tasks still pending/);
	assert.match(taskCompletionBlockWarning({ tasks: [task()], blockCompletion: true, proposedAt: "x" })!, /1 task still pending/);

	// Subtask depth: root depth 0; child depth 1; nested > maxDepth.
	assert.equal(findSubtaskDepthViolation([task()], 1), undefined);
	const nested = [task({ subtasks: [task({ id: "c", subtasks: [task({ id: "gc" })] })] })];
	assert.match(findSubtaskDepthViolation(nested, 1)!, /nesting depth 2, exceeding/);
	assert.equal(findSubtaskDepthViolation(nested, 2), undefined);
	const twoRoots = [task(), task({ id: "r2", subtasks: [task({ id: "c2", subtasks: [task({ id: "gc2" })] })] })];
	assert.ok(findSubtaskDepthViolation(twoRoots, 1));

	// find/update in tree.
	const tree = [task({ id: "a", subtasks: [task({ id: "b" })] }), task({ id: "c" })];
	assert.equal(findTaskInTree(tree, "b")?.id, "b");
	assert.equal(findTaskInTree(tree, "zz"), undefined);
	const updated = updateTaskInTree(tree, "b", (t) => ({ ...t, status: "complete" }));
	assert.equal(findTaskInTree(updated, "b")?.status, "complete");
	assert.notEqual(updated, tree);
	assert.notEqual(updated[0]!.subtasks, tree[0]!.subtasks);
	assert.equal(updateTaskInTree(tree, "missing", (t) => t), tree);
	const updatedRoot = updateTaskInTree(tree, "c", (t) => ({ ...t, title: "C" }));
	assert.equal(updatedRoot[1]!.title, "C");
	assert.equal(updatedRoot[0], tree[0]);

	// checkSubtasksComplete recursive.
	assert.equal(checkSubtasksComplete(task({ subtasks: [task({ id: "c", status: "complete" }), task({ id: "s", status: "skipped" })] })), undefined);
	assert.equal(checkSubtasksComplete(task({ lightweightSubtasks: true, subtasks: [task({ id: "c" })] })), undefined);
	assert.match(checkSubtasksComplete(task({ id: "p", subtasks: [task({ id: "c" })] }))!, /pending subtask "c"/);
	assert.match(checkSubtasksComplete(task({ id: "p", subtasks: [task({ id: "c", status: "complete", subtasks: [task({ id: "gc" })] })] }))!, /pending subtask "gc"/);

	// skipAllSubtasks skips pending children, leaves complete children, recurses.
	const skipped = skipAllSubtasks(task({
		id: "p",
		subtasks: [
			task({ id: "done", status: "complete" }),
			task({ id: "todo", subtasks: [task({ id: "deep" })] }),
		],
	}), "now", "why");
	assert.equal(skipped.subtasks?.[0]?.status, "complete");
	assert.equal(skipped.subtasks?.[1]?.status, "skipped");
	assert.equal(skipped.subtasks?.[1]?.skipReason, "why");
	assert.equal(skipped.subtasks?.[1]?.subtasks?.[0]?.status, "skipped");
	assert.equal(skipAllSubtasks(task(), "now", "why").subtasks, undefined);

	// Reports.
	assert.equal(auditorReportText("Looks good <approved/>"), "Looks good");
	assert.equal(auditorReportText("No marker"), "No marker");
	assert.equal(buildCompletionReport({ detailedSummary: "Done." }), "Goal complete.\n\nDone.");
	assert.equal(buildCompletionReport({ detailedSummary: "Done.", taskSummary: "2/2", auditSkippedReason: "disabled" }), "Goal audit skipped.\n\nReason: disabled\n\nGoal complete.\n\nTask summary: 2/2\n\nDone.");
	assert.equal(buildCompletionReport({ detailedSummary: "Done.", auditorReport: "Report" }), "Goal audit approved.\n\nAuditor approval:\nReport\n\nGoal complete.\n\nDone.");
	assert.match(buildGoalCreatedReport({ objective: " Obj ", confirmed: true, goalId: "g1", filePath: "/f", taskCount: 2, verificationContract: " v ", auditorEnabled: true, tokenBudget: 100, detailedSummary: " sum " }), /✓ Goal created and focused\.[\s\S]*Goal details:[\s\S]*Goal id: g1[\s\S]*File: \/f[\s\S]*Tasks: 2[\s\S]*Verification: v[\s\S]*Auditor: enabled[\s\S]*Budget: 100 tokens[\s\S]*sum/);
	assert.equal(buildGoalCreatedReport({ objective: "Obj" }), "Goal confirmed and created.\n\nFinalized goal:\n\nObj\n\nGoal details:\nBudget: none");
	assert.equal(formatGoalBudget(undefined), "Budget: none");
	assert.equal(formatGoalBudget(5), "Budget: 5 tokens");
	assert.equal(countOrderedSteps("1. a\n2. b"), 2);
	assert.equal(countOrderedSteps("Step 1\nstep 2\n3) x"), 2);
	assert.equal(countOrderedSteps("none"), 0);
	assert.equal(sisyphusStepProgress({ sisyphus: false, objective: "1. a" }), null);
	assert.equal(sisyphusStepProgress({ sisyphus: true, objective: "plain" }), null);
	assert.deepEqual(sisyphusStepProgress({ sisyphus: true, objective: "1. a\n2. b" }), { current: 1, total: 2 });
	assert.deepEqual(sisyphusStepProgress({ sisyphus: true, objective: "1. a\n2. b", taskList: { tasks: [{ status: "complete" }] } }), { current: 2, total: 2 });
	assert.equal(shouldArmPostCompactReminder(null), false);
	assert.equal(shouldArmPostCompactReminder(goal()), true);
	assert.equal(shouldArmPostCompactReminder(goal({ status: "paused" })), false);
	assert.equal(shouldInjectPostCompactReminder({ pending: false, goal: goal() }), false);
	assert.equal(shouldInjectPostCompactReminder({ pending: true, goal: null }), false);
	assert.equal(shouldInjectPostCompactReminder({ pending: true, goal: goal() }), true);
});

test("goal-record normalizes, clones, summarizes and validates", () => {
	assert.equal(nowIso(0), "1970-01-01T00:00:00.000Z");
	assert.equal(safeIdPart("a b/c"), "a_b_c");
	assert.equal(safeIdPart(""), "goal");
	assert.equal(normalizeRelPath("a\\b\\c"), "a/b/c");
	assert.deepEqual(asRecord({ a: 1 }), { a: 1 });
	assert.equal(asRecord([]), null);
	assert.equal(asRecord(null), null);

	const created = createGoal({ objective: "Obj", autoContinue: false, sisyphus: true, skipAuditor: true }, 1000);
	assert.equal(created.status, "active");
	assert.equal(created.sisyphus, true);
	assert.equal(created.skipAuditor, true);
	assert.equal(created.revision, 0);
	assert.equal(created.createdAt, "1970-01-01T00:00:01.000Z");
	assert.equal(createGoal({ objective: "O", autoContinue: true, sisyphus: false }).skipAuditor, undefined);

	const long = createGoal({ objective: "x".repeat(250), autoContinue: true, sisyphus: false });
	const summary = summarizeGoal(long);
	assert.equal(summary.objective.length, 201);
	assert.equal(summary.objective.endsWith("…"), true);
	assert.deepEqual(summary.usage, { tokensUsed: 0, activeSeconds: 0 });
	const rich = summarizeGoal(goal({ stopReason: "agent", revision: 3, tokenBudget: 5, currentTaskId: "t" }));
	assert.equal(rich.stopReason, "agent");
	assert.equal(rich.revision, 3);
	assert.equal(rich.tokenBudget, 5);
	assert.equal(rich.currentTaskId, "t");

	const original = goal({
		scheduler: { version: 1, owner: "o", generation: "g", used: 0, phase: "idle", repairUsed: false },
		taskList: { tasks: [task({ subtasks: [task({ id: "c" })] })], blockCompletion: true, proposedAt: "p" },
	});
	const copy = cloneGoal(original as never);
	assert.notEqual(copy, original);
	assert.notEqual(copy.scheduler, original.scheduler);
	assert.notEqual(copy.usage, original.usage);
	assert.notEqual(copy.taskList!.tasks[0], original.taskList!.tasks[0]);
	assert.notEqual(copy.taskList!.tasks[0]!.subtasks, original.taskList!.tasks[0]!.subtasks);
	assert.equal(cloneGoal(goal({ taskList: undefined }) as never).taskList, undefined);

	assert.deepEqual(goalFocusDetails("g/1", "created"), { version: 1, focusedGoalId: "g_1", reason: "created" });
	assert.deepEqual(goalFocusDetails(null, "unfocused"), { version: 1, focusedGoalId: null, reason: "unfocused" });
	assert.equal(normalizeGoalFocusEntry(null), null);
	assert.equal(normalizeGoalFocusEntry({ version: 2 }), null);
	assert.deepEqual(normalizeGoalFocusEntry({ version: 1, focusedGoalId: "  ", reason: "bogus" }), { version: 1, focusedGoalId: null, reason: "selected" });
	assert.deepEqual(normalizeGoalFocusEntry({ version: 1, focusedGoalId: "g", reason: "resumed", storageRoot: "/r" }), { version: 1, focusedGoalId: "g", reason: "resumed", storageRoot: "/r" });

	assert.equal(normalizeTaskItem({ id: "t", title: "x" })?.status, "pending");
	assert.equal(normalizeTaskItem({ id: "", title: "x" }), undefined);
	assert.equal(normalizeTaskItem({ id: "t", title: "  " }), undefined);
	assert.deepEqual(normalizeTaskItem({ id: " t ", title: " x ", status: "complete", completedAt: "c", skippedAt: "s", evidence: "e", skipReason: "r", verificationContract: "v", lightweightSubtasks: true, subtasks: [{ id: "c", title: "child" }] }), {
		id: "t", title: "x", status: "complete", completedAt: "c", skippedAt: "s", evidence: "e", skipReason: "r", verificationContract: "v", lightweightSubtasks: true,
		subtasks: [{ id: "c", title: "child", status: "pending", completedAt: undefined, skippedAt: undefined, evidence: undefined, skipReason: undefined, verificationContract: undefined, lightweightSubtasks: undefined, subtasks: undefined }],
	});
	assert.equal(normalizeTaskItem({ id: "t", title: "x", status: "weird" })?.status, "pending");
	assert.equal(normalizeTaskItem({ id: "t", title: "x", subtasks: [] })?.subtasks, undefined);
	assert.equal(normalizeTaskItem({ id: "t", title: "x", subtasks: [null, 5] })?.subtasks, undefined);
	assert.equal(normalizeTaskList(null), undefined);
	assert.equal(normalizeTaskList({ tasks: "no" }), undefined);
	assert.equal(normalizeTaskList({ tasks: [] }), undefined);
	const list = normalizeTaskList({ tasks: [5, [], { id: "t", title: "x" }], blockCompletion: true, proposedAt: "p" });
	assert.equal(list?.proposedAt, "p");
	assert.equal(list?.tasks.length, 1);
	assert.equal(normalizeTaskList({ tasks: [{ id: "t", title: "x" }] })?.proposedAt.endsWith("Z"), true);

	assert.deepEqual(validateTokenBudgetInput(5), { ok: true, value: 5 });
	assert.equal(validateTokenBudgetInput("5").ok, false);
	assert.equal(validateTokenBudgetInput(NaN).ok, false);
	assert.equal(validateTokenBudgetInput(1.5).ok, false);
	assert.equal(validateTokenBudgetInput(0).ok, false);

	assert.equal(currentTaskIdIsPending(undefined, "t"), false);
	assert.equal(currentTaskIdIsPending([task()], "t1"), true);
	assert.equal(currentTaskIdIsPending([task({ status: "complete" })], "t"), false);
	assert.equal(currentTaskIdIsPending([task({ subtasks: [task({ id: "c" })] })], "c"), true);

	assert.equal(normalizeGoalRecord(null), null);
	assert.equal(normalizeGoalRecord({ objective: "   " }), null);
	const normal = normalizeGoalRecord({
		objective: " Obj ",
		status: "budget_limited",
		usage: { tokensUsed: -5, activeSeconds: 1.9 },
		id: "a/b",
		revision: -1,
		tokenBudget: 0,
		currentTaskId: "t1",
		taskList: { tasks: [{ id: "t1", title: "T" }], blockCompletion: false },
		scheduler: { version: 1, owner: "o", generation: "g", used: 0, phase: "idle", repairUsed: false },
	});
	assert.equal(normal?.objective, "Obj");
	assert.equal(normal?.status, "budget_limited");
	assert.equal(normal?.usage.tokensUsed, 0);
	assert.equal(normal?.usage.activeSeconds, 1);
	assert.equal(normal?.id, "a_b");
	assert.equal(normal?.revision, 0);
	assert.equal(normal?.tokenBudget, undefined);
	assert.equal(normal?.currentTaskId, "t1");
	assert.equal(normal?.autoContinue, true);
	assert.equal(normal?.sisyphus, false);
	assert.ok(normal?.scheduler);
	const full = normalizeGoalRecord({
		objective: "O",
		status: "complete",
		autoContinue: false,
		sisyphus: true,
		createdAt: "c",
		updatedAt: "u",
		activePath: "a",
		archivedPath: "b",
		stopReason: "user",
		pauseReason: "  why ",
		pauseSuggestedAction: " act ",
		skipAuditor: true,
		revision: 4,
		tokenBudget: 10,
		verificationContract: "vc",
		usage: "bad",
	});
	assert.equal(full?.status, "complete");
	assert.equal(full?.autoContinue, false);
	assert.equal(full?.stopReason, "user");
	assert.equal(full?.pauseReason, "  why ");
	assert.equal(full?.pauseSuggestedAction, " act ");
	assert.equal(full?.tokenBudget, 10);
	assert.equal(full?.revision, 4);
	assert.equal(full?.usage.tokensUsed, 0);
	assert.equal(normalizeGoalRecord({ objective: "O", status: "paused" })?.status, "paused");
	assert.equal(normalizeGoalRecord({ objective: "O", status: "blocked" })?.status, "blocked");
	assert.equal(normalizeGoalRecord({ objective: "O", status: "weird" })?.status, "active");
});

test("task tree conversion, merge, counting, rendering", () => {
	assert.equal(convertFlatTasks("no" as never).ok, false);
	const tooMany = Array.from({ length: 51 }, (_, i) => ({ id: `t${i}`, title: "T" }));
	assert.match((convertFlatTasks(tooMany) as any).message, /cannot exceed 50/);
	const noId = convertFlatTasks([{ id: " ", title: "T" }]);
	assert.match((noId as any).message, /non-empty id/);
	assert.match((convertFlatTasks([{ id: "a", title: "T" }, { id: "a", title: "T2" }]) as any).message, /Duplicate task id/);
	assert.match((convertFlatTasks([{ id: "a", title: " " }]) as any).message, /non-empty title/);
	assert.match((convertFlatTasks([{ id: "a", title: "T", parent_id: "missing" }]) as any).message, /missing parent/);
	assert.match((convertFlatTasks([{ id: "a", title: "A", parent_id: "b" }, { id: "b", title: "B", parent_id: "a" }]) as any).message, /Cyclic parent/);
	const selfCycle = convertFlatTasks([{ id: "a", title: "A", parent_id: "a" }]);
	assert.equal(selfCycle.ok, false);
	const tooDeep = convertFlatTasks([
		{ id: "a", title: "A" },
		{ id: "b", title: "B", parent_id: "a" },
		{ id: "c", title: "C", parent_id: "b" },
	], { maxSubtaskDepth: 1 });
	assert.match((tooDeep as any).message, /nesting depth/);
	const ok = convertFlatTasks([
		{ id: "a", title: " A ", verification_contract: " v ", lightweight_subtasks: true },
		{ id: "b", title: "B", parent_id: "a" },
		{ id: "c", title: "C", parent_id: "a" },
		{ id: "d", title: "D" },
	], { maxSubtaskDepth: 1 });
	assert.equal(ok.ok, true);
	if (ok.ok) {
		assert.equal(ok.tasks.length, 2);
		assert.equal(ok.tasks[0]!.id, "a");
		assert.equal(ok.tasks[0]!.title, "A");
		assert.equal(ok.tasks[0]!.verificationContract, "v");
		assert.equal(ok.tasks[0]!.lightweightSubtasks, true);
		assert.equal(ok.tasks[0]!.subtasks?.length, 2);
		assert.equal(ok.tasks[1]!.id, "d");
	}
	assert.match((convertFlatTasks([{ id: "a", title: "A", lightweight_subtasks: true }]) as any).message, /no subtasks/);
	assert.equal(convertFlatTasks([]).ok, true);

	// Merge preserves progress only.
	const existing = [task({
		id: "a",
		title: "Old",
		status: "complete",
		evidence: "e",
		completedAt: "c",
		skippedAt: "s",
		skipReason: "r",
		verificationContract: "old-vc",
		lightweightSubtasks: true,
		subtasks: [task({ id: "child", status: "skipped" })],
	})];
	const incoming = [
		{ id: "a", title: "New", status: "pending" },
		{ id: "b", title: "B", status: "pending", subtasks: [{ id: "child", title: "Child", status: "pending" }] },
	] as any;
	const merged = mergeTasksWithExisting(existing, incoming);
	assert.equal(merged[0]!.title, "New");
	assert.equal(merged[0]!.status, "complete");
	assert.equal(merged[0]!.evidence, "e");
	assert.equal(merged[0]!.completedAt, "c");
	assert.equal(merged[0]!.skippedAt, "s");
	assert.equal(merged[0]!.skipReason, "r");
	assert.equal(merged[0]!.verificationContract, undefined);
	assert.equal(merged[0]!.lightweightSubtasks, undefined);
	assert.equal(merged[0]!.subtasks, undefined);
	assert.equal(merged[1]!.subtasks?.[0]?.status, "skipped");
	assert.deepEqual(mergeTasksWithExisting(undefined, incoming)[0]!.status, "pending");

	assert.equal(countTasks(undefined), 0);
	assert.equal(countTasks([task({ subtasks: [task({ id: "c" })] }), task({ id: "d" })]), 3);
	const lines = renderTaskLines([task({ id: "a", status: "complete" }), task({ id: "b", status: "skipped", lightweightSubtasks: true, subtasks: [task({ id: "c" })] })]);
	assert.deepEqual(lines, ["[x] a: Task", "[~] b: Task (lightweight)", "  [ ] c: Task"]);
});

test("task updates apply single, batch and focus rules", () => {
	const tasks = [task({ id: "a", subtasks: [task({ id: "b" })] }), task({ id: "c" })];
	assert.match((applyTaskUpdate(tasks, { taskId: "missing", update: (t: any) => t } as never) as any).message, /not found/);
	const rejected = applyTaskUpdate(tasks, { taskId: "a", validate: () => ({ ok: false, message: "no" }), update: (t: any) => t } as never);
	assert.equal(rejected.ok, false);
	const failedUpdate = applyTaskUpdate(tasks, { taskId: "a", update: () => ({ ok: false, message: "bad" }) } as never);
	assert.equal(failedUpdate.ok, false);
	const single = applyTaskUpdate(tasks, { taskId: "b", update: (t: any) => ({ ...t, status: "complete" }) } as never);
	assert.equal(single.ok, true);
	if (single.ok) {
		assert.equal(single.updatedTask.status, "complete");
		assert.equal(findTaskInTree(single.updatedTasks, "b")?.status, "complete");
	}

	assert.equal(resolveUpdatedCurrentTaskId({ setCurrentTaskId: "x" } as never, "a", task()), "x");
	assert.equal(resolveUpdatedCurrentTaskId({} as never, "a", task({ status: "complete" })), "a");
	assert.equal(resolveUpdatedCurrentTaskId({ taskId: "a" } as never, "a", task({ status: "complete" })), undefined);
	assert.equal(resolveUpdatedCurrentTaskId({ taskId: "a" } as never, "a", task({ status: "skipped" })), undefined);
	assert.equal(resolveUpdatedCurrentTaskId({ taskId: "a" } as never, "other", task({ status: "complete" })), "other");
	assert.equal(resolveUpdatedCurrentTaskId({ taskId: "a" } as never, "a", task()), "a");

	const base = goal({ taskList: { tasks: [task()], blockCompletion: false, proposedAt: "p" }, currentTaskId: "t1" });
	const withTask = withUpdatedTask(base, { taskId: "t1" } as never, task({ status: "complete" }), [task({ status: "complete" })], 2);
	assert.equal(withTask.revision, 2);
	assert.equal(withTask.currentTaskId, undefined);
	assert.equal(withTask.taskList?.tasks[0]?.status, "complete");
	assert.ok(withTask.updatedAt.endsWith("Z"));

	// Batch: failures, token check, id rename, subtask replacement, ledger events.
	let next = goal({
		taskList: {
			tasks: [task({ id: "a", subtasks: [task({ id: "b" })] }), task({ id: "c" })],
			blockCompletion: false,
			proposedAt: "p",
		},
		currentTaskId: "a",
	});
	const tokenBad = applyTaskBatch(next, [{ taskId: "a", focusToken: { goalId: "g1", revision: 1 }, update: (t: any) => t } as never], () => false);
	assert.equal(tokenBad.ok, false);
	const missing = applyTaskBatch(next, [{ taskId: "zz", update: (t: any) => t } as never], () => true);
	assert.equal(missing.ok, false);
	const invalid = applyTaskBatch(next, [{ taskId: "a", validate: () => ({ ok: false, message: "v" }), update: (t: any) => t } as never], () => true);
	assert.equal(invalid.ok, false);
	const updateFail = applyTaskBatch(next, [{ taskId: "a", update: () => ({ ok: false, message: "u" }) } as never], () => true);
	assert.equal(updateFail.ok, false);

	const events: any[] = [];
	const batch = applyTaskBatch(next, [
		{
			taskId: "a",
			update: (t: any) => ({ ...t, id: "a2", status: "complete", verificationContract: "vc" }),
			ledger: (g: any, ut: any) => { events.push({ type: "task_complete", id: ut.id }); return [{ type: "task_complete", goalId: g.id, taskId: ut.id, at: "x" }]; },
		},
		{ taskId: "b", update: (t: any) => ({ ...t, status: "complete" }) },
		{ taskId: "a2", setCurrentTaskId: "c", update: (t: any) => t },
	], () => true);
	assert.equal(batch.ok, true);
	if (batch.ok) {
		assert.equal(batch.events.length, 1);
		assert.equal(next.taskList!.tasks[0]!.id, "a2");
		assert.equal(next.currentTaskId, "c");
	}
	assert.equal(events.length, 1);

	// Replacing subtasks removes stale descendants and handles removal + addition.
	next = goal({ taskList: { tasks: [task({ id: "a", subtasks: [task({ id: "b", subtasks: [task({ id: "c" })] })] })], blockCompletion: false, proposedAt: "p" } });
	const replaced = applyTaskBatch(next, [
		{ taskId: "a", update: (t: any) => ({ ...t, subtasks: undefined }) },
		{ taskId: "a", update: (t: any) => ({ ...t, subtasks: [{ id: "new1", title: "N1", status: "pending" }, { id: "new2", title: "N2", status: "pending", subtasks: [{ id: "deep", title: "D", status: "pending" }] }] }) },
		{ taskId: "new2", update: (t: any) => ({ ...t, status: "complete" }) },
	], () => true);
	assert.equal(replaced.ok, true);
	assert.equal(findTaskInTree(next.taskList!.tasks, "new2")?.status, "complete");
});

test("objective derivation, task counts, indexing, contract parsing", () => {
	assert.equal(deriveTasksFromObjective("plain text"), null);
	assert.equal(deriveTasksFromObjective("1. only one"), null);
	assert.equal(deriveTasksFromObjective("1. a\n2. b")?.length, 2);
	assert.equal(deriveTasksFromObjective("1) a\n2: b")?.length, 2);
	assert.deepEqual(deriveTasksFromObjective("- [ ] one\n[ ] two")?.map((t) => t.title), ["one", "two"]);
	assert.equal(deriveTasksFromObjective("- [ ] one")?.length, 1);
	assert.equal(deriveTasksFromObjective("nothing\n\n")?.length ?? 0, 0);

	const subtree = [task({ status: "complete", subtasks: [task({ id: "c", status: "skipped" }), task({ id: "d" })] }), task({ id: "e", status: "complete" })];
	const counts = countTaskSubtree(subtree);
	assert.deepEqual(counts, { total: 4, complete: 2, skipped: 1, pending: 1 });
	assert.deepEqual(countTaskSubtree(subtree, { doneIncludesSkipped: true }).complete, 3);
	assert.deepEqual(countTaskSubtree(subtree, { collectPending: true }).pendingTasks?.map((t) => t.id), ["d"]);

	const idx = taskIndex(subtree);
	assert.equal(idx.tasks.length, 2);
	assert.equal(idx.byId.get("d")?.id, "d");
	assert.equal(idx.ordered.length, 4);
	assert.equal(idx.ordered.find((e) => e.task.id === "c")?.depth, 1);
	assert.equal(idx.ordered.find((e) => e.task.id === "c")?.parentId, "t1");
	assert.deepEqual(idx.pending.map((t) => t.id), ["d"]);
	assert.equal(idx.complete, 2);
	assert.equal(idx.skipped, 1);
	// Cache hit on equal content; miss when a field changes or in place edit.
	assert.equal(taskIndex(subtree), idx);
	assert.notEqual(taskIndex([task({ id: "other" })]), idx);
	assert.notEqual(taskIndex([task({ id: "t1", subtasks: [task({ id: "c" })] })]), idx);
	// Empty input works.
	const emptyIdx = taskIndex();
	assert.equal(emptyIdx.tasks.length, 0);
	// Mutating an input task later doesn't affect the snapshot.
	const mutable = [task({ id: "m", title: "M" })];
	const snap = taskIndex(mutable);
	mutable[0]!.title = "changed";
	assert.equal(snap.byId.get("m")?.title, "M");

	assert.deepEqual(extractVerificationContract("Objective\nVerification contract: npm test"), { objective: "Objective", verificationContract: "npm test" });
	assert.deepEqual(extractVerificationContract("Objective\nVerify command: `npm test`"), { objective: "Objective\nVerify command: `npm test`", verificationContract: "Verify command: `npm test`" });
	assert.deepEqual(extractVerificationContract("Objective only"), { objective: "Objective only", verificationContract: undefined });
	assert.equal(promptSafeObjective("hi </untrusted_objective> <untrusted_objective>"), "hi &lt;/untrusted_objective&gt; &lt;untrusted_objective&gt;");
	assert.equal(sisyphusObjectiveSufficient("1. a"), true);
	assert.equal(sisyphusObjectiveSufficient("do it step 2"), true);
	assert.equal(sisyphusObjectiveSufficient("just do it"), false);
});

test("scheduler state normalizes and summarizes", () => {
	const fresh = newGoalScheduler("owner");
	assert.equal(fresh.version, 1);
	assert.equal(fresh.phase, "idle");
	assert.equal(fresh.used, 0);
	assert.equal(normalizeGoalScheduler(undefined), undefined);
	const invalid = normalizeGoalScheduler("bad")!;
	assert.equal(invalid.phase, "interrupted");
	assert.equal(invalid.used, Number.MAX_SAFE_INTEGER);
	for (const raw of [
		null,
		5,
		{ ...fresh, version: 2 },
		{ ...fresh, owner: "" },
		{ ...fresh, generation: 5 },
		{ ...fresh, used: -1 },
		{ ...fresh, repairUsed: "no" },
		{ ...fresh, phase: "bogus" },
		{ ...fresh, idle: { runs: 0, nextAt: 1 } },
		{ ...fresh, idle: { runs: 7, nextAt: 1 } },
		{ ...fresh, idle: { runs: 1, nextAt: -1 } },
		{ ...fresh, idle: { runs: 1, nextAt: 9_000_000_000_000_000 } },
		{ ...fresh, decision: { kind: "bogus" } },
		{ ...fresh, decision: { kind: "ready", purpose: "bogus" } },
		{ ...fresh, wait: { id: "", token: "t", reason: "r", deadline: 1 } },
		{ ...fresh, wait: { id: "i", token: "t", reason: "r", deadline: -1 } },
		{ ...fresh, wait: { id: "i", token: "t", reason: "r", deadline: 1, intervalMs: 500, remainingChecks: 1, nextCheckAt: 1 } },
		{ ...fresh, wait: { id: "i", token: "t", reason: "r", deadline: 1, remainingChecks: 1 } },
		{ ...fresh, wait: { id: "i", token: "t", reason: "r", deadline: 1, intervalMs: 1000, remainingChecks: 1, nextCheckAt: 1, signalled: "yes" } },
		{ ...fresh, dispatch: { id: "", kind: "ready", claimedAt: 1 } },
		{ ...fresh, dispatch: { id: "d", kind: "bogus", claimedAt: 1 } },
		{ ...fresh, phase: "claimed" },
		{ ...fresh, phase: "ready" },
		{ ...fresh, phase: "waiting" },
	]) {
		assert.equal(normalizeGoalScheduler(raw)?.phase, "interrupted", JSON.stringify(raw).slice(0, 80));
	}
	const stripped = normalizeGoalScheduler({ ...fresh, decision: { kind: "ready", purpose: "ready", nextAction: "old" } })!;
	assert.equal("nextAction" in stripped.decision!, false);
	const withIdle = normalizeGoalScheduler({ ...fresh, idle: { runs: 2, nextAt: 1 }, decision: { kind: "ready", purpose: "repair" } })!;
	assert.deepEqual(withIdle.idle, { runs: 2, nextAt: 1 });
	const withDispatch = normalizeGoalScheduler({ ...fresh, phase: "running", dispatch: { id: "d", kind: "check", claimedAt: 1 } })!;
	assert.equal(withDispatch.dispatch?.id, "d");
	const waiting = normalizeGoalScheduler({ ...fresh, phase: "waiting", decision: { kind: "wait" }, wait: { id: "i", token: "t", reason: "r", deadline: 100, intervalMs: 1000, remainingChecks: 2, nextCheckAt: 200, signalled: false } })!;
	assert.equal(waiting.wait?.id, "i");

	// Summary parts: runs line, waiting, interrupted, claimed, idle pacing, UI vs model text.
	assert.deepEqual(schedulerSummaryParts(undefined), { runs: "", instructions: "", idlePacing: undefined, standing: "" });
	assert.equal(schedulerSummaryParts(undefined, 5).runs, "Autonomous runs: 0/5.");
	assert.equal(schedulerSummaryParts(undefined, 5, true, false, undefined, true).runs, "Autonomous runs: 0/5.");
	assert.equal(schedulerSummaryParts(undefined, 0, true, false, undefined, true).runs, "Autonomous runs: 0/0 (automatic continuation disabled).");
	assert.equal(schedulerSummaryParts(undefined, 0).runs, "Autonomous runs: 0/0 (automatic continuation disabled).");
	assert.equal(schedulerSummaryParts(undefined, 5, false).runs, "");
	assert.equal(schedulerSummaryParts(fresh, undefined).runs, "");
	const waitingSched = {
		...fresh,
		wait: { id: "i", token: "t", reason: "later", deadline: 1000, intervalMs: 1000, remainingChecks: 3, nextCheckAt: 2000 },
		decision: { kind: "wait" as const },
	};
	const waitParts = schedulerSummaryParts(waitingSched as never, 5);
	assert.match(waitParts.instructions, /Waiting: later; wait_id=i; deadline=1970-01-01T00:00:01\.000Z\./);
	assert.match(waitParts.instructions, /Next check: 1970-01-01T00:00:02\.000Z; 3 checks remaining\./);
	const waitUi = schedulerSummaryParts(waitingSched as never, 5, true, false, undefined, true);
	assert.match(waitUi.instructions, /Waiting: later; wait_id=i/);
	assert.match(waitUi.instructions, /Next check:/);
	const waitNoChecks = schedulerSummaryParts({ ...fresh, wait: { id: "i", token: "t", reason: "r", deadline: 1000 } } as never);
	assert.match(waitNoChecks.instructions, /Waiting: r/);
	assert.doesNotMatch(waitNoChecks.instructions, /Next check/);
	const interrupted = schedulerSummaryParts({ ...fresh, phase: "interrupted" } as never);
	assert.match(interrupted.standing, /Turn stopped/);
	const interruptedUi = schedulerSummaryParts({ ...fresh, phase: "interrupted" } as never, 5, true, false, undefined, true);
	assert.match(interruptedUi.standing, /Turn stopped/);
	const claimed = schedulerSummaryParts({ ...fresh, phase: "claimed", dispatch: { id: "d", kind: "ready", claimedAt: 1 } } as never);
	assert.match(claimed.standing, /Execution requires dispatch admission/);
	const claimedUi = schedulerSummaryParts({ ...fresh, phase: "claimed", dispatch: { id: "d", kind: "ready", claimedAt: 1 } } as never, 5, true, false, undefined, true);
	assert.match(claimedUi.standing, /Execution requires dispatch admission/);
	const idleSched = { ...fresh, phase: "ready" as const, decision: { kind: "ready" as const, purpose: "ready" as const }, idle: { runs: 1, nextAt: Date.now() + 90_000 } };
	const idleParts = schedulerSummaryParts(idleSched as never, 5, true, true);
	assert.match(idleParts.idlePacing!, /Next automatic attempt in \d+s .*\/goal resume now\./);
	const idlePartsOff = schedulerSummaryParts(idleSched as never, 5, true, false);
	assert.equal(idlePartsOff.idlePacing, undefined);
	const idleUi = schedulerSummaryParts(idleSched as never, 5, true, true, undefined, true);
	assert.match(idleUi.idlePacing!, /Next automatic attempt in \d+s/);
	const idleUiNoCommands = schedulerSummaryParts(idleSched as never, 5, true, true, { "goal-resume": [] }, true);
	assert.match(idleUiNoCommands.idlePacing!, /\/goal-settings controls to enable resume the goal/);
	const summary = schedulerSummary(waitingSched as never, 5);
	assert.match(summary, /Autonomous runs: 0\/5\.\nWaiting:/);
	assert.equal(schedulerSummary(undefined), "");
});

test("accounting charges elapsed time once and budget helpers", () => {
	class FakeAccounting extends GoalAccounting {}
	const acct = new FakeAccounting();
	assert.equal(acct.goalId, null);
	assert.equal(acct.isActiveFor("g"), false);
	assert.equal(acct.liveSeconds(1000), 0);
	assert.deepEqual(acct.charge({ now: 5000, completedTurnTokens: 10 }), { tokens: 10, seconds: 0 });

	acct.begin("g1");
	assert.equal(acct.goalId, "g1");
	assert.equal(acct.isActiveFor("g1"), true);
	acct.charge({ now: 100_000 + 5000, completedTurnTokens: 20 });
	// Charge again at +3.9s gives 3 seconds, then immediately 0.
	const first = acct.charge({ now: 105_000 + 3900 });
	assert.equal(first.seconds, 3);
	assert.deepEqual(acct.charge({ now: 105_300 }), { tokens: 0, seconds: 0 });
	assert.deepEqual(acct.charge({ now: 108_300, completedTurnTokens: -5 }), { tokens: 0, seconds: 3 });
	assert.equal(acct.liveSeconds(108_300 + 2500), 2);

	acct.clear();
	assert.equal(acct.goalId, null);
	assert.equal(acct.isActiveFor("g1"), false);
	assert.equal(acct.takeStopped("g1"), true);
	assert.equal(acct.takeStopped("g1"), false);
	acct.clear();
	acct.begin("g2");
	acct.reset();
	assert.equal(acct.takeStopped("g2"), false);
	acct.begin(null);
	assert.equal(acct.isActiveFor("g2"), false);

	// Budget helpers.
	assert.equal(budgetRemaining({ usage: { tokensUsed: 5 } }), null);
	assert.equal(budgetRemaining({ tokenBudget: NaN, usage: { tokensUsed: 5 } }), null);
	assert.equal(budgetRemaining({ tokenBudget: 0, usage: { tokensUsed: 5 } }), null);
	assert.equal(budgetRemaining({ tokenBudget: 100, usage: { tokensUsed: 40.9 } }), 60);
	assert.equal(budgetRemaining({ tokenBudget: 100, usage: { tokensUsed: 200 } }), 0);
	assert.equal(budgetReached({ tokenBudget: 100, usage: { tokensUsed: 40 } }), false);
	assert.equal(budgetReached({ tokenBudget: 100, usage: { tokensUsed: 100 } }), true);
	assert.equal(budgetReached({ usage: { tokensUsed: 0 } }), false);
	assert.equal(budgetLine({ usage: { tokensUsed: 0 } }), null);
	assert.equal(budgetLine({ tokenBudget: 100, usage: { tokensUsed: 40 } }), "token budget: 40/100 used, 60 remaining");
	assert.equal(modelBudgetLine({ usage: { tokensUsed: 0 } }), null);
	assert.equal(modelBudgetLine({ tokenBudget: 100, usage: { tokensUsed: 40 } }), "Lifetime token budget: 40/100 used, 60 remaining (spending cap, not context capacity)");

	assert.equal(contextUsageLine(), "Context snapshot: unavailable");
	assert.equal(contextUsageLine({ tokens: null, contextWindow: 100 }), "Context snapshot: unavailable");
	assert.equal(contextUsageLine({ tokens: -1, contextWindow: 100 }), "Context snapshot: unavailable");
	assert.equal(contextUsageLine({ tokens: 10, contextWindow: 0 }), "Context snapshot: unavailable");
	assert.equal(contextUsageLine({ tokens: 10, contextWindow: NaN }), "Context snapshot: unavailable");
	assert.equal(contextUsageLine({ tokens: 50, contextWindow: 200 }), "Context snapshot: 50/200 tokens (25%)");
});

test("goal messages parse markers, failures and progress tool calls", () => {
	assert.equal(extractGoalIdFromInjectedMessage('<pi_goal_continuation goal_id="g1" kind="checkpoint" v="2"/>'), "g1");
	assert.equal(extractGoalIdFromInjectedMessage('<pi_goal_continuation goal_id="g2" kind="x">'), "g2");
	assert.equal(extractGoalIdFromInjectedMessage("[GOAL CHECKPOINT goalId=g3] rest"), "g3");
	assert.equal(extractGoalIdFromInjectedMessage("[GOAL STALE goalId=g4]"), "g4");
	assert.equal(extractGoalIdFromInjectedMessage("plain"), null);

	assert.equal(isAbortedAssistantMessage({ role: "assistant", stopReason: "aborted" }), true);
	assert.equal(isAbortedAssistantMessage({ role: "user", stopReason: "aborted" }), false);
	assert.equal(isAbortedAssistantMessage(null), false);
	assert.equal(isErrorAssistantMessage({ role: "assistant", stopReason: "error" }), true);
	assert.equal(isErrorAssistantMessage({}), false);

	assert.equal(isNetworkErrorAssistantMessage({ role: "assistant", stopReason: "error", errorMessage: "network error" }), true);
	assert.equal(isNetworkErrorAssistantMessage({ role: "assistant", stopReason: "error", rawStopReason: "protocol_error" }), true);
	assert.equal(isNetworkErrorAssistantMessage({ role: "assistant", stopReason: "error", errorMessage: "HTTP 503" }), true);
	assert.equal(isNetworkErrorAssistantMessage({ role: "assistant", stopReason: "error", errorMessage: "rate limited" }), true);
	assert.equal(isNetworkErrorAssistantMessage({ role: "assistant", stopReason: "error", errorMessage: "insufficient_quota" }), false);
	assert.equal(isNetworkErrorAssistantMessage({ role: "assistant", stopReason: "error", errorMessage: "billing" }), false);
	assert.equal(isNetworkErrorAssistantMessage({ role: "assistant", stopReason: "error", errorMessage: "invalid request" }), false);
	assert.equal(isNetworkErrorAssistantMessage({ role: "assistant", stopReason: "aborted", errorMessage: "network error" }), false);
	assert.equal(isNetworkErrorAssistantMessage({ role: "assistant", stopReason: "error" }), false);

	assert.equal(hasAbortedAssistantMessage([{ role: "user" }, { role: "assistant", stopReason: "aborted" }]), true);
	assert.equal(hasAbortedAssistantMessage([]), false);
	assert.equal(hasErrorAssistantMessage([{ role: "assistant", stopReason: "error" }]), true);
	assert.equal(hasNetworkErrorAssistantMessage([{ role: "assistant", stopReason: "error", errorMessage: "timeout 502" }]), true);
	assert.equal(hasNetworkErrorAssistantMessage([]), false);
	assert.equal(providerErrorText([{ role: "assistant", stopReason: "error", errorMessage: "  a   b  " }]), "a b");
	assert.equal(providerErrorText([{ role: "assistant", stopReason: "error", errorMessage: "x".repeat(250) }])?.length, 200);
	assert.equal(providerErrorText([{ role: "assistant", stopReason: "error", errorMessage: "  " }]), undefined);
	assert.equal(providerErrorText([]), undefined);

	assert.equal(assistantTurnTokens({ role: "assistant", usage: { input: 10, output: 5 } }), 15);
	assert.equal(assistantTurnTokens({ role: "assistant", usage: { input: "10", output: -3 } }), 0);
	assert.equal(assistantTurnTokens({ role: "assistant", usage: {} }), 0);
	assert.equal(assistantTurnTokens({ role: "user", usage: { input: 1 } }), 0);
	assert.equal(assistantTurnTokens({ role: "assistant" }), 0);
	assert.equal(assistantTurnTokens(null), 0);

	assert.equal(isMeaningfulProgressToolCall("read", { path: "src/a.ts" }), true);
	assert.equal(isMeaningfulProgressToolCall("read", { path: ".pi/goals/x" }), false);
	assert.equal(isMeaningfulProgressToolCall("read", { path: ".pi/goals" }), false);
	assert.equal(isMeaningfulProgressToolCall("bash", { command: "ls" }), true);
	assert.equal(isMeaningfulProgressToolCall("bash", { command: "  echo hi" }), false);
	assert.equal(isMeaningfulProgressToolCall("write", {}), true);
	assert.equal(isMeaningfulProgressToolCall("get_goal", {}), false);
	assert.equal(isMeaningfulProgressToolCall("unknown", {}), false);
});
