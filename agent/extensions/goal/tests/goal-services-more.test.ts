import assert from "node:assert/strict";
import { test } from "node:test";
import {
	AUDITOR_THINKING_LEVELS,
	buildAuditorModelChoices,
	configuredAuditorModelKey,
	filterAuditorModelChoices,
	parseManualAuditorModel,
	thinkingLevelChoices,
} from "../extensions/auditor-selector.ts";
import { buildGoalAuditorPrompt } from "../extensions/goal-auditor-prompt.ts";
import { identityOf, snapshotMessage, unchanged } from "../extensions/goal-message-snapshot.ts";
import {
	claimDispatch,
	declareWait,
	dispatchKind,
	goalContentKey,
	idleDelay,
	isRepairReady,
	markImplicitReady,
	nextIdlePacing,
	releaseToIdle,
	waitHold,
} from "../extensions/goal-scheduler-rules.ts";
import {
	formatAuditElapsed,
	formatBudget,
	formatCompactTokens,
	formatDashboardDuration,
	percentageOf,
} from "../extensions/widgets/dashboard-format.ts";
import { buildGoalRunningNotification } from "../extensions/widgets/goal-notifications.ts";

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

test("auditor selector choices, filter, manual parse and thinking levels", () => {
	assert.equal(configuredAuditorModelKey({}), undefined);
	assert.equal(configuredAuditorModelKey({ provider: "p" }), undefined);
	assert.equal(configuredAuditorModelKey({ provider: "p", model: "m" }), "p/m");
	assert.deepEqual(AUDITOR_THINKING_LEVELS, ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

	const available = [
		{ provider: "b", id: "m2", name: "Beta" },
		{ provider: "a", id: "m1", name: "m1" },
		{ provider: "a", id: "m2" },
	];
	// Default without configured, without session.
	const noConfig = buildAuditorModelChoices(available, undefined, undefined);
	assert.equal(noConfig[0]!.kind, "default");
	assert.match((noConfig[0] as any).label, /Current session \/ default \(system default\)/);
	assert.match((noConfig[1] as any).label, /^  a\/m1$/);
	assert.match((noConfig[2] as any).label, /^  a\/m2$/);
	assert.match((noConfig[3] as any).label, /^  b\/m2 — Beta$/);
	assert.equal(noConfig.at(-1)!.kind, "manual");
	// With session and configured model keys, checkmark placement.
	const withConfig = buildAuditorModelChoices(available, "a/m2", "sess");
	assert.match((withConfig[0] as any).label, /^  Current session \/ default \(sess\)/);
	assert.match((withConfig.find((c) => c.kind === "model" && c.model === "m2") as any).label, /^✓ a\/m2$/);
	const noConfigSession = buildAuditorModelChoices(available, undefined, "sess");
	assert.match((noConfigSession[0] as any).label, /^✓ Current session/);
	assert.match((noConfigSession[1] as any).label, /^  a\/m1/);

	// Filter keeps default and manual, lowercases model matches.
	assert.equal(filterAuditorModelChoices(noConfig, "").length, noConfig.length);
	assert.equal(filterAuditorModelChoices(noConfig, "  ").length, noConfig.length);
	const filtered = filterAuditorModelChoices(noConfig, "BETA");
	assert.equal(filtered.length, 3); // default + b/m2 — Beta + manual
	assert.equal(filterAuditorModelChoices(noConfig, "zzz").length, 2);

	assert.deepEqual(parseManualAuditorModel(" p/m "), { provider: "p", model: "m" });
	assert.ok("error" in parseManualAuditorModel("no-slash"));
	assert.ok("error" in parseManualAuditorModel("/m"));
	assert.ok("error" in parseManualAuditorModel("p/"));
	assert.deepEqual(parseManualAuditorModel("p/m/n"), { provider: "p", model: "m/n" });

	const levels = thinkingLevelChoices(undefined);
	assert.equal(levels[0], "  (default)");
	assert.equal(levels.length, 8);
	const marked = thinkingLevelChoices("high");
	assert.ok(marked.includes("✓ high"));
	assert.ok(marked.includes("  (default)"));
});

test("auditor prompt escapes payloads, includes checklist sections and respects settings", () => {
	const full = buildGoalAuditorPrompt({
		goal: goal({
			objective: "Ship <b>&</b>",
			verificationContract: "run < tests > & pass",
			tokenBudget: 100,
			usage: { tokensUsed: 40, activeSeconds: 0 },
			taskList: {
				blockCompletion: true,
				proposedAt: "p",
				tasks: [
					{ id: "t1", title: "Done <x>", status: "complete" },
					{ id: "t2", title: "Skip", status: "skipped" },
					{ id: "t3", title: "Do & thing", status: "pending", subtasks: [{ id: "c", title: "Child", status: "pending" }] },
				],
			},
		}),
		detailedSummary: "summary",
		completionSummary: " claim <script> ",
		warmContext: " warm <ctx> ",
		settings: { instructions: { auditor: "Be strict." } } as never,
	});
	assert.match(full, /You are the independent completion auditor for pi-goal/);
	assert.match(full, /3\. Verify that the executor has satisfied every item in the <verification_contract>/);
	assert.match(full, /Additional instructions from the user:\nBe strict\./);
	assert.match(full, /<objective>\nShip &lt;b&gt;&amp;&lt;\/b&gt;\n<\/objective>/);
	assert.match(full, /<executor_claim>\nclaim &lt;script&gt;\n<\/executor_claim>/);
	assert.match(full, /Lifetime spending cap: 100 tokens \(40 cumulatively used; not context occupancy\)/);
	assert.match(full, /<task_state>\nTasks: 1\/4 complete, 1 skipped \| TASK GATE: pending tasks block completion/);
	assert.match(full, /\[x\] t1: Done &lt;x&gt;/);
	assert.match(full, /  \[ \] c: Child/);
	assert.match(full, /<verification_contract>\nrun &lt; tests &gt; &amp; pass\n<\/verification_contract>/);
	assert.match(full, /<warm_context>\nwarm &lt;ctx&gt;\n<\/warm_context>/);

	// Defaults: no contract, no tasks, no claim, no warm context.
	const minimal = buildGoalAuditorPrompt({ goal: goal(), detailedSummary: "s" });
	assert.doesNotMatch(minimal, /verification_contract>/);
	assert.doesNotMatch(minimal, /<task_state>/);
	assert.match(minimal, /<executor_claim>\n\(no claim provided\)\n<\/executor_claim>/);
	assert.doesNotMatch(minimal, /<warm_context>/);
	assert.doesNotMatch(minimal, /Lifetime spending cap/);
	// Settings disable contracts/tasks and omit empty task lists.
	const disabled = buildGoalAuditorPrompt({
		goal: goal({ objective: "o", verificationContract: "v", taskList: { tasks: [], blockCompletion: false, proposedAt: "p" } }),
		detailedSummary: "s",
		settings: { disableContracts: true, disableTasks: true } as never,
	});
	assert.doesNotMatch(disabled, /<verification_contract>/);
	assert.doesNotMatch(disabled, /<task_state>/);
});

test("message snapshots compare shorts, hashed long strings, class instances and cycles", () => {
	assert.equal(identityOf(null), "");
	assert.equal(identityOf({}), "");
	assert.equal(identityOf({ timestamp: 1 }), "|1||");
	const id = identityOf({ role: "assistant", timestamp: 123, customType: "t", toolCallId: "c" });
	assert.equal(id, "assistant|123|t|c");
	assert.equal(identityOf({ role: "user", timestamp: "x" }), "");

	// Plain values (null is indistinguishable from "not copyable" and never matches).
	assert.equal(snapshotMessage(null), null);
	for (const value of [undefined, 5, true, "short", [1, 2], { a: 1, nested: { b: [true, null] } }]) {
		const snap = snapshotMessage(value);
		assert.notEqual(snap, null);
		assert.equal(unchanged(snap, value), true);
	}
	assert.equal(unchanged(null, "anything"), false);
	assert.equal(unchanged(snapshotMessage("a"), "b"), false);
	assert.equal(unchanged(snapshotMessage([1]), [1, 2]), false);
	assert.equal(unchanged(snapshotMessage([1]), "not array"), false);
	assert.equal(unchanged(snapshotMessage({ a: 1 }), { a: 1, b: 2 }), false);
	assert.equal(unchanged(snapshotMessage({ a: 1 }), { b: 1 }), false);
	assert.equal(unchanged(snapshotMessage({ a: 1 }), []), false);
	assert.equal(unchanged(snapshotMessage({ a: 1 }), new Date()), false);

	// Long string hashed as length + sha256: same content matches, changed doesn't.
	const long = "x".repeat(5000);
	const longSnap = snapshotMessage(long);
	assert.notEqual(longSnap, long);
	assert.equal(unchanged(longSnap, long), true);
	assert.equal(unchanged(longSnap, long + "y"), false);
	assert.equal(unchanged(longSnap, 5), false);

	// Class instances fall back to a serialized hash.
	const instance = new Date(1_700_000_000_000);
	const instanceSnap = snapshotMessage(instance);
	assert.notEqual(instanceSnap, null);
	assert.equal(unchanged(instanceSnap, new Date(1_700_000_000_000)), true);
	assert.equal(unchanged(instanceSnap, new Date(1_700_000_000_001)), false);
	assert.equal(unchanged(instanceSnap, 5), false);

	// Unserializable values produce null (circular and BigInt).
	const circular: any = {};
	circular.self = circular;
	assert.equal(snapshotMessage(circular), null);
	assert.equal(snapshotMessage({ big: 1n }), null);

	// Depth guard triggers serialized fallback for deep plain arrays.
	let deep: any = [];
	for (let i = 0; i < 70; i += 1) deep = [deep];
	const deepSnap = snapshotMessage(deep);
	assert.notEqual(deepSnap, null);
	assert.equal(unchanged(deepSnap, deep), true);
	// Matched deep snapshot false when value not object.
	assert.equal(unchanged(deepSnap, 5), false);
});

test("scheduler rules: content key, pacing, waits, dispatch claims and release", () => {
	assert.equal(goalContentKey(null), undefined);
	assert.equal(goalContentKey(goal()), goalContentKey(goal()));
	assert.notEqual(goalContentKey(goal({ objective: "a" })), goalContentKey(goal({ objective: "b" })));

	const state: any = { version: 1, owner: "o", generation: "g", used: 0, phase: "idle", repairUsed: false };
	markImplicitReady(state);
	assert.equal(state.phase, "ready");
	assert.deepEqual(state.decision, { kind: "ready", purpose: "ready" });

	// Idle pacing ladder: 0, 30s, 60s, 120s, 240s, 300s (capped).
	assert.equal(nextIdlePacing(undefined, true, 0), undefined);
	assert.deepEqual(nextIdlePacing(undefined, false, 1000), { runs: 1, nextAt: 1000 });
	assert.deepEqual(nextIdlePacing({ runs: 1, nextAt: 0 }, false, 1000), { runs: 2, nextAt: 31_000 });
	assert.deepEqual(nextIdlePacing({ runs: 2, nextAt: 0 }, false, 1000), { runs: 3, nextAt: 61_000 });
	assert.deepEqual(nextIdlePacing({ runs: 3, nextAt: 0 }, false, 1000), { runs: 4, nextAt: 121_000 });
	assert.deepEqual(nextIdlePacing({ runs: 4, nextAt: 0 }, false, 1000), { runs: 5, nextAt: 241_000 });
	assert.deepEqual(nextIdlePacing({ runs: 5, nextAt: 0 }, false, 1000), { runs: 6, nextAt: 301_000 });
	assert.deepEqual(nextIdlePacing({ runs: 6, nextAt: 0 }, false, 1000), { runs: 6, nextAt: 301_000 });

	// idleDelay only for ready-pacing.
	assert.equal(idleDelay({ ...state, idle: { runs: 1, nextAt: 5000 } }, 1000), 4000);
	assert.equal(idleDelay({ ...state, idle: { runs: 1, nextAt: 500 } }, 1000), 0);
	assert.equal(idleDelay({ ...state, phase: "idle", idle: { runs: 1, nextAt: 5000 } }, 1000), 0);
	assert.equal(idleDelay({ ...state, decision: { kind: "wait" } }, 1000), 0);
	assert.equal(idleDelay({ ...state, decision: { kind: "ready", purpose: "repair" } }, 1000), 0);

	assert.equal(isRepairReady({ ...state, decision: { kind: "ready", purpose: "repair" } }), true);
	assert.equal(isRepairReady(state), false);
	assert.equal(isRepairReady({ ...state, phase: "idle" }), false);

	// declareWait requires strict.
	assert.throws(() => declareWait({ ...state, phase: "idle" } as any, { kind: "wait", reason: "r", deadline: new Date(Date.now() + 60_000).toISOString() } as any, false, Date.now()), /strictExecutionContract=true/);
	const now = 1_000_000;
	const future = new Date(now + 60_000).toISOString();
	let waitState: any = { version: 1, owner: "o", generation: "g", used: 0, phase: "idle", repairUsed: false };
	assert.throws(() => declareWait(waitState, { kind: "wait", reason: "", deadline: future } as any, true, now), /nonempty reason/);
	assert.throws(() => declareWait(waitState, { kind: "wait", reason: "x".repeat(2001), deadline: future } as any, true, now), /nonempty reason/);
	assert.throws(() => declareWait(waitState, { kind: "wait", reason: "r", deadline: "no-date" } as any, true, now), /future ISO deadline/);
	assert.throws(() => declareWait(waitState, { kind: "wait", reason: "r", deadline: new Date(now - 1000).toISOString() } as any, true, now), /future ISO deadline/);
	assert.throws(() => declareWait(waitState, { kind: "wait", reason: "r", deadline: new Date(now + 1000).toISOString().slice(0, 19) } as any, true, now), /future ISO deadline/);
	assert.throws(() => declareWait(waitState, { kind: "wait", reason: "r", deadline: future, wait_id: "unknown" } as any, true, now), /Unknown wait_id/);
	assert.throws(() => declareWait(waitState, { kind: "wait", reason: "r", deadline: future, polling: { interval_seconds: 0, max_checks: 1 } } as any, true, now), /Polling requires/);
	assert.throws(() => declareWait(waitState, { kind: "wait", reason: "r", deadline: future, polling: { interval_seconds: 3_000_000, max_checks: 1 } } as any, true, now), /Polling requires/);
	assert.throws(() => declareWait(waitState, { kind: "wait", reason: "r", deadline: future, polling: { interval_seconds: 5, max_checks: 0 } } as any, true, now), /Polling requires/);
	declareWait(waitState, { kind: "wait", reason: "  later  ", deadline: future, polling: { interval_seconds: 5, max_checks: 2 } } as any, true, now);
	assert.equal(waitState.phase, "waiting");
	assert.equal(waitState.wait.reason, "later");
	assert.equal(waitState.wait.intervalMs, 5000);
	assert.equal(waitState.wait.remainingChecks, 2);
	assert.equal(waitState.wait.nextCheckAt, now + 5000);
	// Re-declaring same wait requires same id/deadline/polling; extends nextCheckAt and rotates token.
	const waitId = waitState.wait.id;
	const oldToken = waitState.wait.token;
	assert.throws(() => declareWait(waitState, { kind: "wait", reason: "r", deadline: future, wait_id: "other" } as any, true, now), /Re-declare/);
	assert.throws(() => declareWait(waitState, { kind: "wait", reason: "r", deadline: future, wait_id: waitId, polling: { interval_seconds: 6, max_checks: 2 } } as any, true, now), /cannot be reset/);
	declareWait(waitState, { kind: "wait", reason: "r", deadline: future, wait_id: waitId } as any, true, now + 100);
	assert.equal(waitState.wait.intervalMs, 5000);
	assert.notEqual(waitState.wait.token, oldToken);
	assert.equal(waitState.wait.nextCheckAt, now + 100 + 5000);
	// Non-polling wait path.
	const simpleWait: any = { version: 1, owner: "o", generation: "g", used: 0, phase: "idle", repairUsed: false };
	declareWait(simpleWait, { kind: "wait", reason: "r", deadline: future } as any, true, now);
	assert.equal(simpleWait.wait.intervalMs, undefined);

	// waitHold branches.
	const baseWait = { ...waitState };
	assert.deepEqual(waitHold({ ...baseWait, wait: { ...baseWait.wait, signalled: true } }, now), { action: "proceed", releaseAccounting: true });
	assert.deepEqual(waitHold({ ...baseWait, wait: { ...baseWait.wait, remainingChecks: 0 } }, now), { action: "pause", reason: "Wait check allowance exhausted.", releaseAccounting: true });
	assert.deepEqual(waitHold(baseWait, now), { action: "timer", delay: 5100, releaseAccounting: true });
	assert.deepEqual(waitHold({ ...baseWait, wait: { ...baseWait.wait, nextCheckAt: now - 1 } }, now), { action: "proceed", releaseAccounting: true });
	assert.deepEqual(waitHold({ ...baseWait, wait: { ...baseWait.wait, deadline: now - 1 } }, now), { action: "pause", reason: "Wait deadline reached.", releaseAccounting: false });
	assert.deepEqual(waitHold({ ...state, phase: "idle" }, now), { action: "proceed", releaseAccounting: false });
	assert.deepEqual(waitHold({ ...baseWait, wait: { ...baseWait.wait, intervalMs: undefined, remainingChecks: undefined, nextCheckAt: undefined, deadline: now + 10_000 } }, now), { action: "timer", delay: 10_000, releaseAccounting: true });

	// dispatchKind: ready, signalled, poll decrement.
	const readyState: any = { ...state };
	assert.equal(dispatchKind(readyState, now), "ready");
	const signalledState: any = { ...baseWait, wait: { ...baseWait.wait, signalled: true } };
	assert.equal(dispatchKind(signalledState, now), "wake");
	const duePoll: any = { ...baseWait, wait: { ...baseWait.wait, nextCheckAt: now - 1, remainingChecks: 2 } };
	assert.equal(dispatchKind(duePoll, now), "check");
	assert.equal(duePoll.wait.remainingChecks, 1);
	const notDue: any = { ...baseWait, wait: { ...baseWait.wait, nextCheckAt: now + 1000, remainingChecks: 0 } };
	assert.equal(dispatchKind(notDue, now), undefined);
	const idleState: any = { ...state, phase: "idle" };
	assert.equal(dispatchKind(idleState, now), undefined);

	// claimDispatch spends a run and records repair use.
	const claimState: any = { version: 1, owner: "o", generation: "gen", used: 0, phase: "ready", repairUsed: false, decision: { kind: "ready", purpose: "ready" }, wait: { id: "i", token: "t", reason: "r", deadline: 1, signalled: true } };
	const claim1 = claimDispatch(claimState, "repair", now);
	assert.equal(claimState.used, 1);
	assert.equal(claimState.phase, "claimed");
	assert.equal(claimState.repairUsed, true);
	assert.equal(claim1.generation, "gen");
	assert.equal(claimState.wait.token === "t", false);
	assert.equal(claimState.wait.signalled, false);
	claimState.phase = "ready";
	claimDispatch(claimState, "recovery", now);
	assert.equal(claimState.repairUsed, true); // recovery retains repairUsed
	claimState.phase = "ready";
	claimDispatch(claimState, "ready", now);
	assert.equal(claimState.repairUsed, false);

	// releaseToIdle clears scheduling state and pacing.
	const releaseState: any = { ...claimState, idle: { runs: 2, nextAt: 1 } };
	releaseToIdle(releaseState);
	assert.equal(releaseState.phase, "idle");
	assert.equal(releaseState.decision, undefined);
	assert.equal(releaseState.dispatch, undefined);
	assert.equal(releaseState.wait, undefined);
	assert.equal(releaseState.repairUsed, false);
	assert.equal(releaseState.idle, undefined);
});

test("dashboard formatting and running notifications", () => {
	assert.equal(percentageOf(0, 0), 0);
	assert.equal(percentageOf(5, 10), 50);
	assert.equal(percentageOf(-1, 10), 0);
	assert.equal(percentageOf(20, 10), 100);
	assert.equal(formatDashboardDuration(65), "1m05s");
	assert.equal(formatAuditElapsed(65_000), "1m05s");
	assert.equal(formatAuditElapsed(-500), "0s");
	assert.equal(formatCompactTokens(0), "0");
	assert.equal(formatCompactTokens(999), "999");
	assert.equal(formatCompactTokens(1000), "1K");
	assert.equal(formatCompactTokens(1500), "1.5K");
	assert.equal(formatCompactTokens(1_000_000), "1M");
	assert.equal(formatCompactTokens(2_500_000), "2.5M");
	assert.equal(formatBudget(18_200, 50_000), "18.2K / 50K · 36%");

	const running = buildGoalRunningNotification({ objective: "=== Goal ===\nObjective: Ship it", sisyphus: false, autoContinue: true });
	assert.equal(running, "● Goal running\n├─ ⟡ Ship it\n└─ auto-continue on");
	const sisyphus = buildGoalRunningNotification({ objective: "Do " + "x".repeat(200), sisyphus: true, autoContinue: false });
	assert.match(sisyphus, /^◆ Sisyphus running\n├─ ⟡ Do /);
	assert.match(sisyphus, /└─ manual mode$/);
});
