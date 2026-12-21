import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	armOracleAdvice,
	consumeOracleFollowupMarker,
	hasPendingOracleAdviceForFocusedGoal,
} from "../extensions/goal-oracle-marker.ts";
import { RequestTrace, sharedRequestTrace } from "../extensions/goal-request-trace.ts";
import { UsageBaseline, addUsage, usageSince } from "../extensions/goal-usage-baseline.ts";
import { TurnBuffer } from "../extensions/goal-turn-buffer.ts";
import { GoalInterruption } from "../extensions/goal-interruption.ts";
import { invalidateGoalSettingsCache } from "../extensions/settings/files.ts";

const goal = (over: Record<string, unknown> = {}) => ({
	id: "g1",
	objective: "Objective",
	status: "active",
	autoContinue: true,
	usage: { tokensUsed: 0, activeSeconds: 0 },
	sisyphus: false,
	createdAt: "t",
	updatedAt: "t",
	...over,
}) as any;

test("oracle marker arms per goal, exposes pending state and consumes once", () => {
	const advice: any = {
		recommendedIndex: 0,
		alternatives: [{
			title: "Retry with cache",
			rationale: "Because the network dropped",
			steps: ["Check connectivity", "Retry"],
			expectedEvidence: ["http 200", "log line"],
		}],
	};
	assert.equal(hasPendingOracleAdviceForFocusedGoal("g1"), false);
	const id = armOracleAdvice("g1", "fp123", advice);
	assert.match(id, /^fp123-Retry_with_cache/);
	assert.equal(hasPendingOracleAdviceForFocusedGoal("g1"), true);
	assert.equal(hasPendingOracleAdviceForFocusedGoal("other"), false);
	const armed = consumeOracleFollowupMarker("g1");
	assert.equal(armed?.goalId, "g1");
	assert.equal(armed?.fingerprint, "fp123");
	assert.match(armed!.text, /Oracle suggested an alternative path:\nRetry with cache — Because the network dropped/);
	assert.match(armed!.text, /1\. Check connectivity\n  2\. Retry/);
	assert.match(armed!.text, /Expected evidence: http 200; log line/);
	assert.match(armed!.text, /Attempt this path before reporting blocked again\./);
	assert.equal(consumeOracleFollowupMarker("g1"), undefined);

	const noEvidence = armOracleAdvice("g2", "fp", { recommendedIndex: 0, alternatives: [{ title: undefined, rationale: "r", steps: ["s"], expectedEvidence: [] }] } as any);
	assert.match(noEvidence, /^fp-advice$/);
	const consumed = consumeOracleFollowupMarker("g2");
	assert.doesNotMatch(consumed!.text, /Expected evidence:/);
});

test("request trace detects tool, system, message edits and shorter history", () => {
	const trace = new RequestTrace();
	assert.equal(trace.note(), undefined);
	// Unusable payloads are ignored.
	trace.observe("s1", null);
	trace.observe("s1", { messages: "not-array" });
	assert.equal(trace.note(), undefined);

	const msg = (role: string | null, content = "x") => role === null ? { content } : { role, content };
	const payload = (messages: any[], system = "sys", tools = "tools") => ({ tools, system, messages });

	// First observation.
	trace.observe("s1", payload([msg("user", "a"), msg("assistant", "b")]));
	assert.equal(trace.note(), "Request prefix unchanged for all 1 requests");
	// Cache markers are stripped; the prior last message is not compared to a newly appended one.
	trace.observe("s1", payload([
		{ role: "user", content: "a", cache_control: { type: "ephemeral" } },
		msg("assistant", "b"),
		msg("user", "c"),
	]));
	assert.equal(trace.note(), "Request prefix unchanged for all 2 requests");
	// Tool list change (append a message so the old tail is not the comparison point).
	trace.observe("s1", payload([msg("user", "a"), msg("assistant", "b"), msg("user", "c")], "sys", "tools2"));
	assert.equal(trace.note(), "Request prefix changed 1 time in 3 requests; last on request 3: the tool list changed");
	// System prompt change.
	trace.observe("s1", payload([msg("user", "a"), msg("assistant", "b"), msg("user", "c")], "sys2", "tools2"));
	assert.match(trace.note()!, /last on request 4: the system prompt changed/);
	// Message 1 edited (was settled history).
	trace.observe("s1", payload([msg("user", "edited"), msg("assistant", "b"), msg("user", "c")], "sys2", "tools2"));
	assert.match(trace.note()!, /last on request 5: message 1 \(user\) was edited/);
	// History got shorter than the settled prefix.
	trace.observe("s1", payload([msg("user", "edited")], "sys2", "tools2"));
	assert.match(trace.note()!, /last on request 6: history got shorter \(message 2 is gone\)/);
	// Message without role reports "message".
	const noRole = new RequestTrace();
	noRole.observe("s", payload([msg(null, "a"), msg("assistant", "b"), msg("user", "c")]));
	noRole.observe("s", payload([msg(null, "changed"), msg("assistant", "b"), msg("user", "c")]));
	assert.match(noRole.note()!, /last on request 2: message 1 \(message\) was edited/);

	// Input shape.
	const inputTrace = new RequestTrace();
	inputTrace.observe("s", { input: [msg("user", "a"), msg("assistant", "b")] });
	inputTrace.observe("s", { input: [msg("user", "changed"), msg("assistant", "b")] });
	assert.match(inputTrace.note()!, /message 1 \(user\) was edited/);
	// Contents + instruction fields.
	const contentsTrace = new RequestTrace();
	contentsTrace.observe("s", { contents: [msg("user")], instructions: "i" });
	contentsTrace.observe("s", { contents: [msg("user")], systemInstruction: "s" });
	assert.match(contentsTrace.note()!, /system prompt changed/);
	// Shared instance is a singleton; many sessions evict the oldest without breaking.
	assert.equal(sharedRequestTrace(), sharedRequestTrace());
	const evict = new RequestTrace();
	for (let i = 0; i < 22; i += 1) evict.observe(`s${i}`, payload([msg("user")]));
	assert.match(evict.note()!, /unchanged/);
});

test("usage baseline computes clamped deltas and merges", () => {
	assert.deepEqual(usageSince({ tokensUsed: 10, activeSeconds: 5 }, { tokensUsed: 4, activeSeconds: 9 }), { tokens: 6, seconds: 0 });
	assert.deepEqual(addUsage({ tokensUsed: 3, activeSeconds: 2 }, { tokens: 1, seconds: 4 }), { tokensUsed: 4, activeSeconds: 6 });
	const baseline = new UsageBaseline();
	const current = goal({ usage: { tokensUsed: 30, activeSeconds: 10 } });
	const disk = goal({ usage: { tokensUsed: 5, activeSeconds: 2 } });
	// No baseline yet: falls back to disk usage.
	assert.deepEqual(baseline.deltaFor(current, disk), { tokens: 25, seconds: 8 });
	baseline.track("g1", { tokensUsed: 10, activeSeconds: 4 });
	assert.deepEqual(baseline.deltaFor(current, disk), { tokens: 20, seconds: 6 });
	assert.deepEqual(baseline.deltaFor(goal({ id: "g2", usage: { tokensUsed: 1, activeSeconds: 1 } }), disk), { tokens: 0, seconds: 0 });
	baseline.clear();
	assert.deepEqual(baseline.deltaFor(current, disk), { tokens: 25, seconds: 8 });
});

test("turn buffer opens, stages, switches, checks storage and resets", () => {
	const buffer = new TurnBuffer();
	const ctx = { cwd: mkdtempSync(join(tmpdir(), "goal-buffer-")), goalStorageRoot: "/root-a" };
	const focused = goal();
	buffer.open(ctx, "g1", focused);
	assert.equal(buffer.active, true);
	assert.equal(buffer.goalId, "g1");
	assert.equal(buffer.goal, null);
	assert.deepEqual(buffer.ledger, []);
	assert.notEqual(buffer.base, focused);
	assert.deepEqual(buffer.base?.usage, focused.usage);
	assert.equal(buffer.sameStorage({ ...ctx, goalStorageRoot: "/root-a" }), true);
	assert.equal(buffer.sameStorage({ ...ctx, goalStorageRoot: "/root-b" }), false);
	assert.equal(new TurnBuffer().sameStorage(ctx), false);

	const staged = goal({ id: "g1", objective: "Staged" });
	buffer.stage(staged);
	assert.equal(buffer.goal, staged);
	const other = goal({ id: "g2" });
	buffer.stage(other);
	assert.equal(buffer.goalId, "g2");
	assert.equal(buffer.base?.id, "g2");
	assert.notEqual(buffer.base, other);

	buffer.ledger.push({ type: "goal_resumed" } as never);
	buffer.archive = true;
	buffer.reject();
	assert.equal(buffer.active, false);
	assert.equal(buffer.goal, null);
	assert.deepEqual(buffer.ledger, []);
	assert.equal(buffer.archive, true);

	buffer.switchTo(other);
	assert.equal(buffer.active, true);
	assert.equal(buffer.goalId, "g2");
	assert.equal(buffer.goal, other);
	assert.equal(buffer.base, other);
	assert.equal(buffer.archive, false);
	buffer.reset();
	assert.equal(buffer.active, false);
	assert.equal(buffer.goalId, null);
	assert.equal(buffer.goal, null);
	assert.equal(buffer.context, null);
	assert.equal(buffer.base, null);

	const noFocus = new TurnBuffer();
	noFocus.open(ctx, null, null);
	assert.equal(noFocus.base, null);
	assert.equal(noFocus.goalId, null);
});

test("goal interruption holds, settles, resumes, pauses and finishes turns", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "goal-interrupt-"));
	const statuses: Array<[string, string | undefined]> = [];
	const notifications: Array<[string, string]> = [];
	let aborts = 0;
	const ctx: any = {
		cwd,
		hasUI: true,
		isIdle: () => false,
		abort: () => { aborts += 1; },
		ui: {
			setStatus: (key: string, value: string | undefined) => statuses.push([key, value]),
			notify: (message: string, level: string) => notifications.push([message, level]),
		},
	};

	let goalState: any = goal({ id: "g1" });
	const interrupted: any[] = [];
	const released: any[] = [];
	let clearedAccounting = 0;
	let clearedContinuation = 0;
	let pausedActive = 0;
	let uiUpdates = 0;
	const scheduler = {
		interrupt: (c: any) => interrupted.push(c),
		releaseInterrupt: (c: any) => released.push(c),
	};
	const core: any = {
		state: { get goal() { return goalState; }, set goal(v: any) { goalState = v; } },
		runningGoalId: "g1",
		clearActiveAccounting: () => { clearedAccounting += 1; },
		clearContinuationState: () => { clearedContinuation += 1; },
		pauseActiveGoal: () => { pausedActive += 1; },
		updateUI: () => { uiUpdates += 1; },
		scheduler,
	};
	const interruption = new GoalInterruption(core);

	// Nothing is held before an interrupt.
	assert.equal(interruption.isHeld("g1"), false);
	assert.equal(interruption.ignoreAbort("g1"), false);

	// interruptTurn stops the turn: holds the goal, clears continuation, interrupts scheduler, notifies, aborts, updates UI.
	interruption.interruptTurn(ctx);
	assert.equal(interruption.isHeld("g1"), true);
	assert.equal(interruption.isHeld("other"), false);
	assert.equal(interruption.isHeld(undefined), true);
	assert.equal(interruption.ignoreAbort("g1"), true);
	assert.equal(interruption.ignoreAbort("other"), false);
	assert.equal(interruption.ignoreAbort(), true);
	assert.equal(clearedContinuation, 1);
	assert.equal(interrupted.length, 1);
	assert.equal(aborts, 1);
	assert.equal(uiUpdates, 1);
	assert.equal(notifications.at(-1)?.[1], "info");
	assert.match(notifications.at(-1)![0], /Turn stopped\. The goal is waiting/);
	assert.equal(statuses.at(-1)?.[0], "goal-interrupt");
	assert.match(statuses.at(-1)![1]!, /Turn stopped · press pause again/);
	// A paused goal is not held.
	core.state.goal = goal({ id: "g1", status: "paused" });
	assert.equal(interruption.isHeld(), false);
	core.state.goal = goal({ id: "g1" });

	// settled clears active accounting while held and clears the abort marker; hold remains until resumed.
	interruption.settled();
	assert.equal(clearedAccounting, 1);
	assert.equal(interruption.ignoreAbort("g1"), false);
	assert.equal(interruption.isHeld(), true);
	// continueWithUser releases the interrupt hold and clears status.
	interruption.continueWithUser(ctx);
	assert.equal(released.length, 1);
	assert.equal(interruption.isHeld(), false);
	assert.equal(statuses.at(-1)?.[1], undefined);
	// When not held, continueWithUser only resets.
	const releasedBefore = released.length;
	interruption.continueWithUser(ctx);
	assert.equal(released.length, releasedBefore);

	// pause with no active goal aborts a busy turn.
	core.state.goal = goal({ id: "g1", status: "paused" });
	interruption.pause(ctx);
	assert.equal(aborts, 2);
	assert.equal(pausedActive, 0);
	// pause when not active and idle does not abort.
	const idleCtx = { ...ctx, isIdle: () => true };
	const abortsIdle = aborts;
	interruption.pause(idleCtx);
	assert.equal(aborts, abortsIdle);

	// Default order together: pauses the active goal and aborts the turn.
	core.state.goal = goal({ id: "g1", status: "active" });
	const abortsTogether = aborts;
	interruption.pause(ctx);
	assert.equal(pausedActive, 1);
	assert.equal(aborts, abortsTogether + 1);
	assert.equal(interruption.isHeld(), false);

	// goal-first: pauses the goal, sets finish term, and finishTurn aborts only the same paused goal.
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "goal-settings.json"), JSON.stringify({ pauseOrder: "goal-first" }));
	invalidateGoalSettingsCache();
	const goes = new GoalInterruption(core);
	goes.pause(ctx);
	assert.equal(pausedActive, 2);
	// finishTurn consumes the pending finish id; a mismatched goal does not abort.
	core.state.goal = goal({ id: "other", status: "paused" });
	const abortsMismatch = aborts;
	goes.finishTurn(ctx);
	assert.equal(aborts, abortsMismatch);
	// Pause goal-first again, then let finishTurn abort the matching paused goal.
	core.state.goal = goal({ id: "g1", status: "active" });
	goes.pause(ctx);
	assert.equal(pausedActive, 3);
	core.state.goal = goal({ id: "g1", status: "paused" });
	goes.finishTurn(ctx);
	assert.equal(aborts, abortsMismatch + 1);

	// turn-first: first press stops the turn; second press pauses the goal.
	writeFileSync(join(cwd, ".pi", "goal-settings.json"), JSON.stringify({ pauseOrder: "turn-first" }));
	invalidateGoalSettingsCache();
	core.state.goal = goal({ id: "g1", status: "active" });
	const turnFirst = new GoalInterruption(core);
	const abortsTurnFirst = aborts;
	const pausedTurnFirst = pausedActive;
	turnFirst.pause(ctx);
	assert.equal(turnFirst.isHeld(), true);
	assert.equal(aborts, abortsTurnFirst + 1);
	assert.equal(pausedActive, pausedTurnFirst);
	turnFirst.pause(ctx);
	assert.equal(pausedActive, pausedTurnFirst + 1);
	assert.equal(turnFirst.isHeld(), false);

	// resumed clears status and reset state.
	interruption.resumed(ctx);
	assert.equal(statuses.at(-1)?.[1], undefined);
	interruption.reset();
});
