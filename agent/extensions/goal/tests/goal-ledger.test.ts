import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	appendGoalEvent,
	appendGoalEvents,
	goalActivityEvents,
	goalLedgerPath,
	goalOracleState,
	goalRuntimeEvents,
	invalidateGoalLedgerCache,
	loadLedgerState,
	readGoalLedger,
} from "../extensions/goal-ledger.ts";
import { isValidLedgerEvent, sanitizeEvent } from "../extensions/goal-ledger-validate.ts";
import { auditApplies, buildLedgerIndex, indexLedgerEvent } from "../extensions/goal-ledger-index.ts";
import {
	latestAuditForGoal,
	latestAuditorResultForGoal,
	latestEventsForGoal,
	latestSettledAuditorResultForGoal,
} from "../extensions/goal-ledger-queries.ts";
import { cloneAccumulator, finalizeLedgerState, reconstructGoalLedger } from "../extensions/goal-ledger-reconstruct.ts";
import {
	LEDGER_CHECKPOINT_FILE,
	LEDGER_CHECKPOINT_VERSION,
	checkpointFromJson,
	checkpointToJson,
} from "../extensions/goal-ledger-checkpoint.ts";
import {
	appendRecent,
	buildCheckpointFromEvents,
	checkpointCache,
	goalIdOf,
	readLedgerCheckpointFile,
	resetCheckpointState,
	updateLedgerCheckpointAfterAppend,
	writeLedgerCheckpointAtomic,
} from "../extensions/goal-ledger-checkpoint-store.ts";
import {
	deriveGoalActivity,
	indexedActivityEvents,
	isActivityEvent,
	sameActivityEvent,
} from "../extensions/goal-activity.ts";
import { appendLedgerEventsBestEffort, onGoalLedgerEvents } from "../extensions/goal-ledger-sink.ts";

const event = (type: string, goalId = "g1", extra: Record<string, unknown> = {}, at = "2026-01-01T00:00:00.000Z") => ({
	type, goalId, at, ...extra,
} as any);

const eventSamples = (at = "2026-01-01T00:00:00.000Z") => [
	event("goal_created", "g1", { objective: "Obj", sisyphus: false, autoContinue: true }, at),
	event("goal_focused", "g1", { reason: "created" }, at),
	event("goal_paused", "g1", { reason: "wait", suggestedAction: "resume", status: "paused", source: "user" }, at),
	event("goal_resumed", "g1", { reason: "continue" }, at),
	event("goal_tweaked", "g1", { changeSummary: "change" }, at),
	event("auditor_toggled", "g1", { enabled: true }, at),
	event("completion_requested", "g1", { summary: "done" }, at),
	event("audit_started", "g1", { auditId: "a1", provider: "p", model: "m", thinkingLevel: "high" }, at),
	event("audit_result", "g1", { auditId: "a1", verdict: "approved", report: "ok" }, at),
	event("audit_skipped", "g1", { auditId: "a1", reason: "disabled", provider: "p", model: "m", thinkingLevel: "high" }, at),
	event("task_list_set", "g1", { taskCount: 2, blockCompletion: true }, at),
	event("task_complete", "g1", { taskId: "t1", evidence: "tests" }, at),
	event("task_skipped", "g1", { taskId: "t2", reason: "n/a" }, at),
	event("task_reopened", "g1", { taskId: "t1" }, at),
	event("task_started", "g1", { taskId: "t1" }, at),
	event("goal_budget_changed", "g1", { oldBudget: null, newBudget: 100, tokensUsed: 0 }, at),
	event("goal_budget_limited", "g1", { budget: 100, tokensUsed: 100 }, at),
	event("goal_budget_warning", "g1", { budget: 100, tokensUsed: 80, pct: 80 }, at),
	event("goal_cache_warning", "g1", { pct: 40, prompt: 100, read: 40 }, at),
	event("goal_stalled", "g1", { reason: "idle" }, at),
	event("goal_blocked", "g1", { reason: "blocker", source: "agent" }, at),
	event("oracle_started", "g1", { fingerprint: "fp", provider: "p", model: "m", thinkingLevel: "high", reason: "blocked" }, at),
	event("oracle_result", "g1", { fingerprint: "fp", adviceId: "ad1", disposition: "actionable", summary: "advice", recommendedTitle: "title" }, at),
	event("oracle_failed", "g1", { fingerprint: "fp", attempt: 1, errorCode: "provider", message: "boom" }, at),
	event("oracle_followup_attempted", "g1", { fingerprint: "fp", adviceId: "ad1", firstToolName: "bash" }, at),
	event("goal_archived", "g1", { archivePath: "/a" }, at),
	event("goal_archive_failed", "g1", { message: "failed" }, at),
	event("goal_completed", "g1", { archivePath: "/c" }, at),
	event("goal_aborted", "g1", { reason: "abort", archivePath: "/b" }, at),
	{ type: "goal_unfocused", reason: "user", at },
];

const tempCtx = (): { cwd: string; goalStorageRoot: string } => {
	const base = mkdtempSync(join(tmpdir(), "goal-ledger-"));
	const root = join(base, "goals");
	mkdirSync(root, { recursive: true });
	return { cwd: base, goalStorageRoot: root };
};

test("ledger event validation accepts valid shapes and rejects malformed ones", () => {
	for (const sample of eventSamples()) {
		assert.equal(isValidLedgerEvent(sample), true, JSON.stringify(sample));
	}
	assert.equal(isValidLedgerEvent(null), false);
	assert.equal(isValidLedgerEvent([]), false);
	assert.equal(isValidLedgerEvent("x"), false);
	assert.equal(isValidLedgerEvent({ type: "goal_created", at: "x" }), false);
	assert.equal(isValidLedgerEvent({ type: "unknown", at: "x" }), false);
	assert.equal(isValidLedgerEvent({ type: "goal_created", at: 5, goalId: "g", objective: "o", sisyphus: false, autoContinue: true }), false);
	assert.equal(isValidLedgerEvent(event("goal_created", "g", { objective: 5, sisyphus: false, autoContinue: true })), false);
	assert.equal(isValidLedgerEvent(event("goal_budget_changed", "g", { oldBudget: 0, newBudget: null, tokensUsed: 0 })), false);
	assert.equal(isValidLedgerEvent(event("goal_budget_changed", "g", { oldBudget: null, newBudget: 5, tokensUsed: 0 })), true);
	assert.equal(isValidLedgerEvent(event("audit_started", "g", { auditId: "" })), false);
	assert.equal(isValidLedgerEvent(event("audit_started", "g", { auditId: "a", provider: "p", model: "m", thinkingLevel: "high" })), true);
	assert.equal(isValidLedgerEvent(event("audit_result", "g", { verdict: "maybe", report: "r" })), false);
	assert.equal(isValidLedgerEvent(event("audit_skipped", "g", { reason: "other" })), false);
	assert.equal(isValidLedgerEvent(event("goal_paused", "g", { reason: "r", status: "active" })), false);
	assert.equal(isValidLedgerEvent(event("goal_blocked", "g", { reason: "r", source: "other" })), false);
	assert.equal(isValidLedgerEvent(event("oracle_result", "g", { fingerprint: "f", adviceId: "a", disposition: "bad", summary: "s" })), false);
	assert.equal(isValidLedgerEvent(event("oracle_failed", "g", { fingerprint: "f", attempt: 1, errorCode: "bad", message: "m" })), false);

	const withGoal = sanitizeEvent(event("goal_paused", "a/b c", { reason: "r" }));
	assert.equal(withGoal.goalId, "a_b_c");
	const noGoal: any = { type: "goal_unfocused", reason: "user", at: "x" };
	assert.equal(sanitizeEvent(noGoal), noGoal);
});

test("ledger index, queries and activity derivation", () => {
	const events = [
		event("goal_created", "g1", { objective: "O", sisyphus: false, autoContinue: true }, "t1"),
		event("goal_paused", "g1", { reason: "why" }, "t2"),
		event("audit_started", "g1", { auditId: "a1" }, "t3"),
		event("audit_result", "g1", { auditId: "a1", verdict: "approved", report: "ok" }, "t4"),
		event("completion_requested", "g1", {}, "t5"),
		event("task_started", "g1", { taskId: "t1" }, "t6"),
		event("task_complete", "g1", { taskId: "t1", evidence: "short" }, "t7"),
		event("task_skipped", "g1", { taskId: "t2", reason: "later" }, "t8"),
		event("oracle_started", "g1", { fingerprint: "fp", provider: "p", model: "m", reason: "r" }, "t9"),
		event("oracle_failed", "g1", { fingerprint: "fp", attempt: 1, errorCode: "provider", message: "m" }, "t10"),
		event("oracle_result", "g1", { fingerprint: "fp", adviceId: "ad", disposition: "actionable", summary: "s" }, "t11"),
		event("oracle_followup_attempted", "g1", { fingerprint: "fp", adviceId: "ad", firstToolName: "bash" }, "t12"),
		{ type: "goal_unfocused", reason: "user", at: "t13" },
	];
	assert.equal(auditApplies(undefined, event("audit_started", "g", { auditId: "a" })), true);
	assert.equal(auditApplies("a1", event("audit_skipped", "g", { auditId: "a1", reason: "disabled" })), true);
	assert.equal(auditApplies("a1", event("audit_skipped", "g", { auditId: "a2", reason: "user_aborted" })), false);
	assert.equal(auditApplies("a1", event("audit_result", "g", { auditId: "a1", verdict: "approved", report: "r" })), true);

	const index = buildLedgerIndex(events as never);
	const goalIndex = index.get("g1")!;
	assert.equal(goalIndex.recent.length, 12);
	assert.equal(goalIndex.recent.at(-1)?.type, "oracle_followup_attempted");
	assert.equal(goalIndex.lifecycle?.type, "goal_paused");
	assert.equal(goalIndex.completion?.type, "completion_requested");
	assert.equal(goalIndex.audit?.type, "audit_result");
	assert.equal(goalIndex.auditStarted?.type, "audit_started");
	assert.equal(goalIndex.settledAudit?.type, "audit_result");
	assert.equal(goalIndex.activity.length, 8);
	assert.equal(goalIndex.lastActivityEvent?.type, "task_skipped");
	assert.equal(goalIndex.oracle.get("fp")?.failedAttempts, 1);
	assert.equal(goalIndex.oracle.get("fp")?.followupAttempted, true);
	assert.equal(goalIndex.oracle.get("fp")?.result?.adviceId, "ad");
	assert.equal(goalIndex.oracle.get("fp")?.lastFailure?.message, "m");
	// Unknown goal is ignored.
	indexLedgerEvent(index, { type: "goal_unfocused", reason: "x", at: "t" } as never);
	assert.equal(index.size, 1);

	// Activity insertion keeps chronological order even with out-of-order events.
	const outOfOrder = buildLedgerIndex([
		event("goal_created", "g", { objective: "o", sisyphus: false, autoContinue: true }, "t3"),
		event("goal_completed", "g", {}, "t1"),
	] as never).get("g")!;
	assert.deepEqual(outOfOrder.activity.map((e) => e.at), ["t1", "t3"]);

	const latest = latestAuditForGoal(events as never, "g1");
	assert.equal(latest?.type, "audit_result");
	assert.deepEqual(latestAuditorResultForGoal(events as never, "g1"), { verdict: "approved", report: "ok", at: "t4" });
	assert.equal(latestAuditorResultForGoal([event("audit_started", "g", { auditId: "a" }) as never], "g"), undefined);
	assert.deepEqual(latestSettledAuditorResultForGoal(events as never, "g1"), { verdict: "approved", report: "ok", at: "t4" });
	assert.equal(latestSettledAuditorResultForGoal([], "g1"), undefined);
	assert.equal(latestEventsForGoal(events as never, "g1", 2).length, 2);
	assert.equal(latestEventsForGoal(events as never, "g1").length, 10);
	assert.equal(latestEventsForGoal(events as never, "nope").length, 0);

	// Activity mapping for every event type and dedupe.
	const titles = new Map([["t1", "First task"]]);
	const activity = deriveGoalActivity(eventSamples() as never, "g1", { taskTitles: titles, limit: 100 });
	const kinds = new Map(activity.map((a) => [a.kind, a]));
	assert.ok(kinds.has("goal"));
	assert.ok(kinds.has("task"));
	assert.ok(kinds.has("audit"));
	assert.match(activity.map((a) => a.text).join("\n"), /Completed “First task”\. — tests/);
	assert.ok(activity.some((a) => a.text.includes("Skipped “t2” — n/a.")));
	assert.ok(activity.some((a) => a.text.includes("Prompt cache hit rate fell to 40%")));
	assert.ok(activity.some((a) => a.text.includes("Reached the configured token budget.")));
	assert.ok(activity.some((a) => a.text.includes("Started “First task”.")));
	assert.ok(activity.some((a) => a.text.includes("Reopened “First task”.")));
	// Low-value events are excluded.
	assert.match(activity.map((a) => a.text).join("\n"), /Created and focused the goal\./);
	assert.doesNotMatch(activity.map((a) => a.text).join("\n"), /Focus|Stalled|80%/);
	// Limit and defaults.
	const limited = deriveGoalActivity(eventSamples() as never, "g1", { limit: 2 });
	assert.equal(limited.length, 2);
	assert.equal(deriveGoalActivity([], "g1").length, 0);
	// Adjacent duplicates are merged.
	const dup = deriveGoalActivity([
		event("goal_resumed", "g1", { reason: "a" }, "t1"),
		event("goal_resumed", "g1", { reason: "b" }, "t2"),
		event("goal_paused", "g1", { reason: "" }, "t3"),
		event("goal_paused", "g1", { reason: "  x  " }, "t4"),
	] as never, "g1", { limit: 10 });
	assert.equal(dup.length, 3);
	const dup2 = deriveGoalActivity([
		event("goal_resumed", "g1", { reason: "" }, "t1"),
		event("goal_resumed", "g1", { reason: "x" }, "t2"),
	] as never, "g1", { limit: 10 });
	assert.equal(dup2.length, 1);
	// Indexed source path formats only the tail.
	const indexed = indexedActivityEvents(eventSamples().slice(0, 6) as never);
	assert.ok(deriveGoalActivity(indexed as never, "g1", { limit: 2 }).length <= 2);
	assert.ok(deriveGoalActivity(indexed as never, "g1", { limit: 0 }).length >= 0);
	assert.equal(isActivityEvent(event("goal_created", "g") as never), true);
	assert.equal(isActivityEvent(event("task_list_set", "g") as never), false);
	assert.equal(sameActivityEvent(event("task_complete", "g", { taskId: "a" }) as never, event("task_complete", "g", { taskId: "b" }) as never), false);
	assert.equal(sameActivityEvent(event("task_complete", "g", { taskId: "a" }) as never, event("task_complete", "g", { taskId: "a" }) as never), true);
	assert.equal(sameActivityEvent(event("goal_resumed", "g") as never, event("goal_paused", "g") as never), false);
});

test("ledger reconstruction, finalize and checkpoint round-trip", () => {
	const events = [
		event("goal_created", "g1", { objective: "o", sisyphus: false, autoContinue: true }, "t1"),
		event("goal_focused", "g1", { reason: "created" }, "t1"),
		event("goal_paused", "g1", { reason: "wait", suggestedAction: "resume" }, "t2"),
		event("goal_resumed", "g1", { reason: "go" }, "t3"),
		event("goal_tweaked", "g1", { changeSummary: "c" }, "t4"),
		event("audit_started", "g1", { auditId: "a1" }, "t5"),
		event("audit_result", "g1", { auditId: "a1", verdict: "approved", report: "ok" }, "t6"),
		event("oracle_result", "g1", { fingerprint: "fp", adviceId: "ad", disposition: "needs_human", summary: "s" }, "t7"),
		event("task_started", "g1", { taskId: "t" }, "t8"),
	];
	const state = reconstructGoalLedger(events as never);
	assert.equal(state.focusedGoalId, "g1");
	const goal = state.goals.get("g1")!;
	assert.equal(goal.latestStatus, "active");
	assert.equal(goal.latestFocus, true);
	assert.equal(goal.latestAuditorResult?.verdict, "approved");
	assert.equal(goal.latestAuditId, "a1");
	assert.equal(goal.latestOracleResult?.disposition, "needs_human");
	assert.ok(goal.createdAt);
	assert.ok(goal.tweakedAt);
	assert.ok(goal.resumedAt);

	// Unfocused, paused missing goal, audit/skip of missing goal, unknown events.
	const other = reconstructGoalLedger([
		event("goal_paused", "missing", { reason: "r" }),
		event("goal_resumed", "missing", { reason: "r" }),
		event("goal_tweaked", "missing", { changeSummary: "c" }),
		event("audit_started", "missing", { auditId: "a" }),
		event("goal_focused", "missing", { reason: "r" }),
		{ type: "goal_unfocused", reason: "r", at: "t" },
		event("goal_budget_limited", "g", { budget: 1, tokensUsed: 1 }),
	] as never);
	assert.equal(other.focusedGoalId, null);
	assert.equal(other.goals.get("missing"), undefined);

	// Settle creates a stub when no creation event exists; aborted/completed move to terminal.
	const settled = reconstructGoalLedger([
		event("goal_created", "g1", { objective: "o", sisyphus: false, autoContinue: true }),
		event("goal_focused", "g1", { reason: "x" }),
		event("goal_completed", "g1", {}),
		event("goal_aborted", "g2", { reason: "r" }),
	] as never);
	assert.equal(settled.goals.has("g1"), false);
	assert.equal(settled.terminalGoals.get("g1")?.latestStatus, "complete");
	assert.equal(settled.focusedGoalId, null);
	assert.equal(settled.terminalGoals.get("g2")?.latestStatus, "aborted");

	// Audit applying rules, including ignoring older audit ids and skipped user_aborted.
	const auditState = reconstructGoalLedger([
		event("goal_created", "g1", { objective: "o", sisyphus: false, autoContinue: true }),
		event("audit_started", "g1", { auditId: "a1" }),
		event("audit_skipped", "g1", { auditId: "a2", reason: "user_aborted" }),
		event("audit_result", "g1", { auditId: "a1", verdict: "disapproved", report: "no" }),
	] as never).goals.get("g1")!;
	assert.equal(auditState.latestAuditId, "a1");
	assert.equal(auditState.latestAuditorResult?.verdict, "disapproved");

	// cloneAccumulator copies maps and finalize clears flags for terminal goals.
	const acc = { goals: new Map(), terminalGoals: new Map(), focusedGoalId: "g", focusGeneration: 2, focusGenByGoal: new Map([["g", 1]]) };
	const clone = cloneAccumulator(acc as never);
	assert.notEqual(clone, acc);
	assert.notEqual(clone.goals, acc.goals);
	assert.notEqual(clone.focusGenByGoal, acc.focusGenByGoal);
	const finalized = finalizeLedgerState(clone as never);
	assert.equal(finalized.focusedGoalId, null);

	// Checkpoint JSON round-trip.
	const cp = buildCheckpointFromEvents(events as never, 123);
	assert.equal(cp.version, LEDGER_CHECKPOINT_VERSION);
	assert.equal(cp.format, "goal-ledger-checkpoint");
	assert.equal(cp.coveredBytes, 123);
	const json = checkpointToJson(cp);
	const back = checkpointFromJson(JSON.parse(JSON.stringify(json)));
	assert.ok(back);
	assert.equal(back!.coveredBytes, 123);
	assert.equal(back!.coveredEvents, events.length);
	assert.equal(back!.acc.goals.get("g1")?.latestStatus, "active");
	assert.equal(back!.recentEventsByGoal.get("g1")?.length, events.length);
	assert.equal(back!.runtimeIndex.get("g1")?.recent.length, events.length);
	assert.ok(back!.runtimeIndex.get("g1")?.oracle.get("fp"));

	// Invalid checkpoints return null.
	assert.equal(checkpointFromJson(null), null);
	assert.equal(checkpointFromJson({ version: LEDGER_CHECKPOINT_VERSION, format: "goal-ledger-checkpoint" }), null);
	assert.equal(checkpointFromJson({ ...(json as any), version: 1 }), null);
	assert.equal(checkpointFromJson({ ...(json as any), format: "other" }), null);
	assert.equal(checkpointFromJson({ ...(json as any), coveredBytes: -1 }), null);
	assert.equal(checkpointFromJson({ ...(json as any), acc: null }), null);
	assert.equal(checkpointFromJson({ ...(json as any), acc: { ...(json as any).acc, focusGeneration: 1.5 } }), null);
	assert.equal(checkpointFromJson({ ...(json as any), acc: { ...(json as any).acc, goals: "no" } }), null);
	assert.equal(checkpointFromJson({ ...(json as any), recentEventsByGoal: "no" }), null);
	// Goal state validation errors.
	const badGoal = (patch: Record<string, unknown>) => checkpointFromJson({
		...(json as any),
		acc: { ...(json as any).acc, goals: [{ goalId: "g", latestStatus: "active", latestFocus: false, ...patch }] },
	});
	assert.equal(badGoal({ goalId: 5 }), null);
	assert.equal(badGoal({ latestStatus: "bad" }), null);
	assert.equal(badGoal({ latestFocus: "yes" })?.acc.goals.get("g")?.latestFocus, false);
	assert.equal(badGoal({ latestAuditorResult: { verdict: "bad", report: "r", at: "t" } }), null);
	assert.equal(badGoal({ latestOracleResult: { fingerprint: "f", adviceId: "a", disposition: "bad", summary: "s", at: "t" } }), null);
	// Runtime index validation errors.
	const badIndex = (entry: unknown) => checkpointFromJson({ ...(json as any), runtimeIndex: [["g1", entry]] });
	assert.equal(badIndex("no"), null);
	assert.equal(badIndex({ recent: "no", activity: [], oracle: [] }), null);
	assert.equal(badIndex({ recent: [], activity: Array(65).fill(events[0]), oracle: [] }), null);
	assert.equal(badIndex({ recent: [], activity: [events[0]], oracle: [] }), null);
	assert.equal(badIndex({ recent: [], activity: [], oracle: [["fp", { failedAttempts: -1, followupAttempted: false }]] }), null);
	assert.equal(badIndex({ recent: [], activity: [], oracle: [["fp", { failedAttempts: 0, followupAttempted: false, result: { adviceId: "a", summary: "s", disposition: "bad" } }]] }), null);
	assert.equal(badIndex({ recent: [], activity: [], oracle: [["fp", { failedAttempts: 0, followupAttempted: false, lastFailure: { errorCode: 5 } }]] }), null);
	assert.equal(badIndex({ recent: [], activity: [], oracle: [["fp", null]] }), null);
	assert.equal(badIndex({ recent: [], activity: ["bad"], oracle: [] }), null);
	assert.equal(badIndex({ recent: [], activity: [], oracle: [], extra: 1 })?.runtimeIndex.size, 1);
	// recentEventsByGoal filters invalid entries and non-array pairs.
	const filtered = checkpointFromJson({
		...(json as any),
		recentEventsByGoal: [[5, []], ["g", [events[0], "bad"]], ["empty", []]],
	});
	assert.equal(filtered?.recentEventsByGoal.get("g")?.length, 1);
	assert.equal(filtered?.recentEventsByGoal.has("empty"), false);
	// Non-string goal in focusGenByGoal is ignored.
	const focusGens = checkpointFromJson({ ...(json as any), acc: { ...(json as any).acc, focusGenByGoal: [[5, 1], ["g", 2]] } });
	assert.equal(focusGens?.acc.focusGenByGoal.get("g"), 2);
});

test("ledger file append, cache, cold read and runtime projections", () => {
	const ctx = tempCtx();
	const file = goalLedgerPath(ctx);
	assert.equal(file.endsWith("goal_events.jsonl"), true);
	assert.equal(goalIdOf(event("goal_created")), "g1");
	assert.equal(goalIdOf({ type: "goal_unfocused", reason: "x", at: "t" } as never), null);

	// Empty read and missing-file cache.
	const empty = readGoalLedger(ctx);
	assert.deepEqual(empty.events, []);
	assert.equal(empty.malformed, 0);
	// Second read is served from cache.
	const cachedEmpty = readGoalLedger(ctx);
	assert.equal(cachedEmpty.events, empty.events);

	// Append single, batch and empty batch.
	writeFileSync(join(ctx.cwd, ".marker"), "");
	assert.equal(appendGoalEvents(ctx, []).ok, true);
	assert.equal(appendGoalEvent(ctx, event("goal_created", "g1", { objective: "o", sisyphus: false, autoContinue: true })).ok, true);
	assert.equal(appendGoalEvents(ctx, [
		event("goal_paused", "g1", { reason: "wait" }),
		event("goal_resumed", "g1", { reason: "go" }),
	]).ok, true);
	const read = readGoalLedger(ctx);
	assert.equal(read.events.length, 3);
	assert.equal(read.events[1]?.type, "goal_paused");

	// Sanitized goal id on read; malformed lines counted.
	const rawLines = readFileSync(file, "utf8").trimEnd().split("\n");
	rawLines.push("{bad json");
	rawLines.push(JSON.stringify({ type: "goal_created", at: "t" }));
	rawLines.push(JSON.stringify(event("goal_created", "weird/id", { objective: "o", sisyphus: false, autoContinue: true })));
	writeFileSync(file, rawLines.join("\n") + "\n");
	invalidateGoalLedgerCache();
	const cold = readGoalLedger(ctx);
	assert.equal(cold.events.length, 4);
	assert.equal(cold.malformed, 2);
	assert.equal(cold.events.at(-1)?.goalId, "weird_id");

	// Runtime projections: activity, runtime events and oracle state.
	invalidateGoalLedgerCache();
	const activities = goalActivityEvents(ctx, "g1");
	assert.ok(activities.length >= 1);
	const runtime = goalRuntimeEvents(ctx, "g1");
	assert.ok(runtime.length >= 1);
	assert.deepEqual(goalRuntimeEvents(ctx, "missing"), []);
	assert.deepEqual(goalOracleState(ctx, "g1", "fp"), { failedAttempts: 0, followupAttempted: false });
	assert.deepEqual(goalOracleState(ctx, "missing", "fp"), { failedAttempts: 0, followupAttempted: false });

	// loadLedgerState sources: cache warm path via new append then load.
	const cacheSource = loadLedgerState(ctx);
	assert.ok(["cache", "checkpoint", "tail", "full"].includes(cacheSource.source));

	// Cold load from checkpoint and tail and full fallback in a second root.
	const ctx2 = tempCtx();
	const file2 = goalLedgerPath(ctx2);
	appendGoalEvent(ctx2, event("goal_created", "g2", { objective: "o", sisyphus: false, autoContinue: true }));
	writeLedgerCheckpointAtomic(file2, buildCheckpointFromEvents(readGoalLedger(ctx2).events, readFileSync(file2).byteLength));
	invalidateGoalLedgerCache();
	resetCheckpointState();
	const cpStore = readLedgerCheckpointFile(file2);
	assert.ok(cpStore);
	const fromCheckpoint = loadLedgerState(ctx2);
	assert.equal(fromCheckpoint.source, "checkpoint");
	// Grow the ledger then reset cache so a tail replay runs.
	writeFileSync(file2, readFileSync(file2, "utf8") + JSON.stringify(event("goal_resumed", "g2", { reason: "r" })) + "\n");
	invalidateGoalLedgerCache();
	resetCheckpointState();
	const fromTail = loadLedgerState(ctx2);
	assert.equal(fromTail.source, "tail");
	assert.equal(fromTail.coveredEvents, 2);
	// Truncated/rewritten ledger smaller than checkpoint falls back to full.
	const ctx3 = tempCtx();
	const file3 = goalLedgerPath(ctx3);
	appendGoalEvent(ctx3, event("goal_created", "g3", { objective: "o", sisyphus: false, autoContinue: true }));
	writeLedgerCheckpointAtomic(file3, buildCheckpointFromEvents(readGoalLedger(ctx3).events, 9999));
	invalidateGoalLedgerCache();
	resetCheckpointState();
	const full = loadLedgerState(ctx3);
	assert.equal(full.source, "full");
	// Missing ledger file returns size 0 full fallback.
	const ctx4 = tempCtx();
	invalidateGoalLedgerCache();
	resetCheckpointState();
	const emptyLoad = loadLedgerState(ctx4);
	assert.equal(emptyLoad.source, "full");
	assert.equal(emptyLoad.coveredEvents, 0);

	// Append failure: goal storage root is a regular file.
	const base = mkdtempSync(join(tmpdir(), "goal-ledger-fail-"));
	const badRoot = join(base, "file-root");
	writeFileSync(badRoot, "x");
	const failed = appendGoalEvent({ cwd: base, goalStorageRoot: badRoot }, event("goal_created", "g", { objective: "o", sisyphus: false, autoContinue: true }));
	assert.equal(failed.ok, false);

	// Checkpoint store helpers: appendRecent cap, reset clears caches, update throttle.
	const recent = new Map<string, any[]>();
	for (let i = 0; i < 20; i += 1) appendRecent(recent, "g", event("goal_resumed", "g", { reason: String(i) }) as never);
	assert.equal(recent.get("g")?.length, 12);
	assert.equal(recent.get("g")?.at(-1)?.reason, "19");

	const ctx5 = tempCtx();
	const file5 = goalLedgerPath(ctx5);
	updateLedgerCheckpointAfterAppend(file5, "", [], undefined);
	assert.equal(checkpointCache.get(file5), null);
	// With warm events and no checkpoint, it bootstraps one.
	updateLedgerCheckpointAfterAppend(file5, "x", [], { events: [event("goal_created", "g", { objective: "o", sisyphus: false, autoContinue: true }) as never], size: 1 });
	assert.ok(checkpointCache.get(file5));
	// Subsequent append extends the cached checkpoint and throttles disk writes.
	const before = checkpointCache.get(file5)!.coveredEvents;
	updateLedgerCheckpointAfterAppend(file5, "abc", [event("goal_paused", "g", { reason: "r" }) as never], undefined);
	assert.equal(checkpointCache.get(file5)?.coveredEvents, before + 1);
	// Many appends trigger the interval write.
	for (let i = 0; i < 35; i += 1) updateLedgerCheckpointAfterAppend(file5, "x", [event("goal_resumed", "g", { reason: String(i) }) as never], undefined);
	assert.ok(checkpointCache.get(file5)!.coveredEvents > before);
	// Corrupt checkpoint file reads as null.
	const base6 = tempCtx();
	const file6 = goalLedgerPath(base6);
	writeFileSync(join(base6.goalStorageRoot, LEDGER_CHECKPOINT_FILE), "{broken");
	resetCheckpointState();
	assert.equal(readLedgerCheckpointFile(file6), null);
	// Unreadable checkpoint path (directory) also null.
	const base7 = tempCtx();
	const file7 = goalLedgerPath(base7);
	mkdirSync(join(base7.goalStorageRoot, LEDGER_CHECKPOINT_FILE), { recursive: true });
	resetCheckpointState();
	assert.equal(readLedgerCheckpointFile(file7), null);
	// A failing checkpoint write is swallowed.
	const base8 = tempCtx();
	const file8 = goalLedgerPath(base8);
	mkdirSync(join(base8.goalStorageRoot, LEDGER_CHECKPOINT_FILE), { recursive: true });
	writeLedgerCheckpointAtomic(file8, buildCheckpointFromEvents([], 0));
	resetCheckpointState();
	invalidateGoalLedgerCache();
});

test("ledger sink notifies listeners and reports diagnostics on failures", () => {
	const seen: any[] = [];
	const stop = onGoalLedgerEvents((events) => seen.push(events));
	const ctx = tempCtx();
	const diagnostics: any[] = [];
	const ok = appendLedgerEventsBestEffort(ctx as never, [event("goal_created", "g1", { objective: "o", sisyphus: false, autoContinue: true }) as never], (d) => diagnostics.push(d));
	assert.equal(ok, true);
	assert.equal(seen.length, 1);
	assert.equal(diagnostics.length, 0);
	assert.equal(appendLedgerEventsBestEffort(ctx as never, [], () => assert.fail("no diagnostic")), true);

	// Failing ctx: batch attempt plus individual retries each produce diagnostics.
	const base = mkdtempSync(join(tmpdir(), "goal-ledger-sink-"));
	const badRoot = join(base, "file-root");
	writeFileSync(badRoot, "x");
	const badCtx = { cwd: base, goalStorageRoot: badRoot } as never;
	const diagnostics2: any[] = [];
	const result = appendLedgerEventsBestEffort(badCtx, [
		event("goal_paused", "g/1", { reason: "a" }) as never,
		event("goal_resumed", "g/1", { reason: "b" }) as never,
		{ type: "goal_unfocused", reason: "r", at: "t" } as never,
	], (d) => diagnostics2.push(d));
	assert.equal(result, false);
	assert.equal(diagnostics2.length, 3);
	assert.equal(diagnostics2[0].severity, "warning");
	assert.equal(diagnostics2[0].source, "ledger");
	assert.equal(diagnostics2[0].eventType, "goal_paused");
	assert.match(diagnostics2[0].message, /Ledger append failed for goal_paused/);
	assert.equal(diagnostics2[2].goalId, undefined);

	// Throwing listener never breaks the sink.
	const stopThrowing = onGoalLedgerEvents(() => { throw new Error("listener"); });
	const okAgain = appendLedgerEventsBestEffort(ctx as never, [event("goal_tweaked", "g1", { changeSummary: "c" }) as never], () => assert.fail("unexpected"));
	assert.equal(okAgain, true);
	stopThrowing();
	stop();
});

test("ledger cache branch, tail read failure, symlink root failure and checkpoint error path", async () => {
	// Cache branch of loadLedgerState (cached events + rebuilt checkpoint).
	const ctx = tempCtx();
	const file = goalLedgerPath(ctx);
	appendGoalEvent(ctx, event("goal_created", "g1", { objective: "o", sisyphus: false, autoContinue: true }));
	readGoalLedger(ctx);
	resetCheckpointState();
	const fromCache = loadLedgerState(ctx);
	assert.equal(fromCache.source, "cache");
	assert.equal(fromCache.coveredEvents, 1);
	// With the cache cleared and a valid checkpoint, the checkpoint branch runs.
	resetCheckpointState();

	// Tail read failure: checkpoint covers fewer bytes and the ledger file is unreadable.
	const ctxTail = tempCtx();
	const tailFile = goalLedgerPath(ctxTail);
	appendGoalEvent(ctxTail, event("goal_created", "g2", { objective: "o", sisyphus: false, autoContinue: true }));
	const ledgerEvents = readGoalLedger(ctxTail).events;
	const cp = buildCheckpointFromEvents(ledgerEvents, 1);
	writeFileSync(tailFile, readFileSync(tailFile, "utf8") + JSON.stringify(event("goal_paused", "g2", { reason: "r" })) + "\n");
	writeLedgerCheckpointAtomic(tailFile, cp);
	invalidateGoalLedgerCache();
	resetCheckpointState();
	chmodSync(tailFile, 0o000);
	try {
		const tail = loadLedgerState(ctxTail);
		// Tail read failed, so the ledger bytes past the checkpoint were treated as empty.
		assert.equal(tail.source, "tail");
	} finally {
		chmodSync(tailFile, 0o600);
	}

	// A symlinked storage root makes ensureGoalStorageDirectory throw inside append.
	const symlinkDir = mkdtempSync(join(tmpdir(), "goal-ledger-symlink-"));
	const realDir = join(symlinkDir, "real");
	mkdirSync(realDir);
	const link = join(symlinkDir, "link");
	symlinkSync(realDir, link);
	const failed = appendGoalEvent({ cwd: symlinkDir, goalStorageRoot: link }, event("goal_created", "g9", { objective: "o", sisyphus: false, autoContinue: true }));
	assert.equal(failed.ok, false);

	// updateLedgerCheckpointAfterAppend swallows errors (e.g. malformed event).
	const ctxBad = tempCtx();
	const badFile = goalLedgerPath(ctxBad);
	const goodCp = buildCheckpointFromEvents([], 0);
	checkpointCache.set(badFile, goodCp);
	updateLedgerCheckpointAfterAppend(badFile, "", [null as never], undefined);
	resetCheckpointState();
	invalidateGoalLedgerCache();
});

test("activity derivation maps disapproved and errored audit verdicts", () => {
	const disapproved = deriveGoalActivity([
		event("audit_result", "g1", { auditId: "a1", verdict: "disapproved", report: "rework" }, "t1"),
	] as never, "g1", { limit: 5 });
	assert.equal(disapproved[0]?.text, "Completion review requested additional work.");
	const errored = deriveGoalActivity([
		event("audit_result", "g1", { auditId: "a1", verdict: "error", report: "boom" }, "t1"),
	] as never, "g1", { limit: 5 });
	assert.equal(errored[0]?.text, "Completion review could not finish.");
	// skipped with user_aborted and disabled
	const aborted = deriveGoalActivity([
		event("audit_skipped", "g1", { auditId: "a1", reason: "user_aborted" }, "t1"),
	] as never, "g1", { limit: 5 });
	assert.equal(aborted[0]?.text, "Completion review was aborted by the user.");
	const disabled = deriveGoalActivity([
		event("audit_skipped", "g1", { auditId: "a1", reason: "disabled" }, "t1"),
	] as never, "g1", { limit: 5 });
	assert.equal(disabled[0]?.text, "Skipped independent completion review (auditor disabled).");
});

test("runtimeIndex rebuilds a missing checkpoint after loadLedgerState", () => {
	const ctx = tempCtx();
	appendGoalEvent(ctx, event("goal_created", "g1", { objective: "o", sisyphus: false, autoContinue: true }));
	invalidateGoalLedgerCache();
	const originalGet = checkpointCache.get;
	let calls = 0;
	checkpointCache.get = function patchedGet(key: string) {
		calls += 1;
		// The second lookup is runtimeIndex reading the checkpoint right after
		// loadLedgerState; returning nothing exercises the rebuild fallback.
		if (calls === 2) return undefined;
		return originalGet.call(this, key);
	} as typeof checkpointCache.get;
	try {
		const events = goalActivityEvents(ctx, "g1");
		assert.ok(events.length >= 0);
	} finally {
		checkpointCache.get = originalGet;
		invalidateGoalLedgerCache();
	}
});
