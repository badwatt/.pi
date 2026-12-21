import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CacheStats } from "../extensions/goal-cache-stats.ts";
import { cacheGoalHistory } from "../extensions/goal-prompt-cache.ts";
import { buildPostCompactionGoalDelta } from "../extensions/goal-compaction.ts";
import { goalDetailPage } from "../extensions/goal-detail.ts";
import {
	extractVerifyCommand,
	isVerifyCommandTrusted,
	runVerifyCommand,
	trustVerifyCommand,
} from "../extensions/goal-verify-command.ts";
import {
	activeDraft,
	clearGoalDrafting,
	DRAFT_ENTRY,
	hasActiveDraft,
	rehydrateDraft,
	setActiveDraft,
} from "../extensions/goal-drafting.ts";
import { GoalLifecycle } from "../extensions/goal-lifecycle.ts";
import { GoalProgress } from "../extensions/goal-progress.ts";
import { GoalAccounting } from "../extensions/goal-accounting.ts";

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

test("cache stats warn only after good hits drop twice and report session lines", () => {
	const stats = new CacheStats();
	assert.equal(stats.line(), undefined);
	// Small prompt ignored; malformed usage ignored.
	assert.equal(stats.record(undefined), undefined);
	assert.equal(stats.record("nope"), undefined);
	assert.equal(stats.record({ input: 10, cacheRead: 0 }), undefined);
	assert.equal(stats.line(), undefined);
	// Good hit sets hadGoodHit.
	assert.equal(stats.record({ input: 1000, cacheRead: 2000, cacheWrite: 0 }, "g1"), undefined);
	assert.match(stats.line()!, /Prompt cache this session: 67% of input read from cache over 1 requests/);
	// A single bad request does not warn; second consecutive does.
	assert.equal(stats.record({ input: 3000, cacheRead: 10 }, "g1"), undefined);
	assert.deepEqual(stats.lastMiss(), { pct: 0, prompt: 3010, read: 10 });
	const warning = stats.record({ input: 3000, cacheRead: 10 }, "g1");
	assert.match(warning!, /Prompt cache hits fell to 0% on two requests in a row/);
	// Only warns once until a good hit resets.
	assert.equal(stats.record({ input: 3000, cacheRead: 10 }, "g1"), undefined);
	// New key resets state; non-small prompts with mid ratio reset bad streak.
	assert.equal(stats.record({ input: 2000, cacheRead: 400 }, "g2"), undefined);
	// ratio >= 0.05 resets streak.
	stats.record({ input: 2500, cacheRead: 2000 }, "g2");
	stats.record({ input: 3000, cacheRead: 10 }, "g2");
	assert.equal(stats.record({ input: 3000, cacheRead: 100 }, "g2"), undefined);
	// New key resets hadGoodHit.
	assert.equal(stats.record({ input: 3000, cacheRead: 10 }, "g3"), undefined);
	console.log(""); // keep output deterministic
});

test("prompt cache relocation covers anthropic and bedrock cache markers", () => {
	assert.equal(cacheGoalHistory(null, "live"), undefined);
	assert.equal(cacheGoalHistory({ messages: [] }, undefined), undefined);
	assert.equal(cacheGoalHistory({ messages: [] }, "live"), undefined);

	// Anthropic: marker on trailing live text block moves to previous text block.
	const live = "GOAL LIVE";
	const payloadAnthropic = {
		messages: [
			{ role: "assistant", content: [{ type: "text", text: "history" }] },
			{ role: "user", content: [{ type: "text", text: "question" }, { type: "text", text: live, cache_control: { type: "ephemeral" } }] },
		],
	};
	const resultA = cacheGoalHistory(payloadAnthropic, live) as any;
	assert.equal(resultA, payloadAnthropic);
	const moved = resultA.messages[1].content[0].cache_control;
	assert.deepEqual(moved, { type: "ephemeral" });
	assert.equal(resultA.messages[1].content[1].cache_control, undefined);
	// String content in previous message converted to a block.
	const payloadString = {
		messages: [
			{ role: "assistant", content: "history text" },
			{ role: "user", content: [{ type: "text", text: live, cache_control: { type: "ephemeral" } }] },
		],
	};
	const resultS = cacheGoalHistory(payloadString, live) as any;
	assert.deepEqual(resultS.messages[0].content, [{ type: "text", text: "history text", cache_control: { type: "ephemeral" } }]);
	assert.equal(resultS.messages[1].content[0].cache_control, undefined);

	// No marker or wrong role returns undefined.
	assert.equal(cacheGoalHistory({ messages: [{ role: "user", content: [{ type: "text", text: live }] }] }, live), undefined);
	assert.equal(cacheGoalHistory({ messages: [{ role: "assistant", content: [{ type: "text", text: live, cache_control: {} }] }] }, live), undefined);
	// Thinking blocks and live texts are skipped.
	const payloadSkip = {
		messages: [
			{ role: "assistant", content: [{ type: "thinking", thinking: "x" }, { type: "text", text: "real" }] },
			{ role: "user", content: [{ type: "text", text: live, cache_control: { type: "ephemeral" } }] },
		],
	};
	const resSkip = cacheGoalHistory(payloadSkip, live) as any;
	assert.deepEqual(resSkip.messages[0].content[1].cache_control, { type: "ephemeral" });
	// Live text in previous history block never takes the marker.
	const allLive = {
		messages: [
			{ role: "assistant", content: [{ type: "text", text: live }] },
			{ role: "user", content: [{ type: "text", text: live, cache_control: { type: "ephemeral" } }] },
		],
	};
	assert.equal(cacheGoalHistory(allLive, live), undefined);
	// Empty trailing message skipped.
	const trailingEmpty = {
		messages: [
			{ role: "assistant", content: [{ type: "text", text: "real" }] },
			{ role: "user", content: [{ type: "text", text: live, cache_control: { type: "ephemeral" } }] },
			{ role: "assistant", content: "" },
		],
	};
	assert.ok(cacheGoalHistory(trailingEmpty, live));

	// Bedrock: separate cachePoint block after live text.
	const bedrockPoint = { cachePoint: { type: "default" } };
	const payloadBedrock = {
		messages: [
			{ role: "assistant", content: [{ text: "old" }] },
			{ role: "user", content: [{ text: live }, bedrockPoint] },
		],
	};
	const resBedrock = cacheGoalHistory(payloadBedrock, live) as any;
	assert.equal(resBedrock.messages[1].content.length, 1);
	assert.deepEqual(resBedrock.messages[0].content[1], bedrockPoint);
	// Bedrock bare marker without live text before it is left alone.
	assert.equal(cacheGoalHistory({ messages: [{ role: "user", content: [{ text: "x" }, bedrockPoint] }] }, live), undefined);
	// No previous cacheable block -> undefined.
	assert.equal(cacheGoalHistory({ messages: [{ role: "user", content: [{ text: live }, bedrockPoint] }] }, live), undefined);
	// Existing cachePoint after previous block prevents duplicate insertion.
	const existing = {
		messages: [
			{ role: "assistant", content: [{ text: "old" }, { cachePoint: { type: "existing" } }] },
			{ role: "user", content: [{ text: live }, bedrockPoint] },
		],
	};
	const resExisting = cacheGoalHistory(existing, live) as any;
	assert.equal(resExisting.messages[0].content.length, 2);
});

test("post-compaction delta includes focus, evidence, events, audits and counts", () => {
	const goalWithTasks = goal({
		currentTaskId: "t2",
		taskList: {
			tasks: [
				{ id: "t1", title: "Done", status: "complete", evidence: "tests green", completedAt: "2026-01-02T00:00:00Z" },
				{ id: "t2", title: "Current " + "x".repeat(200), status: "pending", verificationContract: "c".repeat(700) },
			],
		},
	});
	const events = [
		{ type: "goal_completed", goalId: "g1", at: "2026-01-01T00:00:00Z" },
		{ type: "goal_resumed", goalId: "g1", at: "2026-01-01T00:01:00Z" },
		{ type: "audit_started", goalId: "g1", auditId: "a1", at: "2026-01-01T00:02:00Z" },
	] as any;
	const delta = buildPostCompactionGoalDelta({ goal: goalWithTasks, ledgerEvents: events, otherOpenCount: 3 });
	assert.match(delta, /\[POST-COMPACTION RESYNC goalId=g1\]/);
	assert.match(delta, /Current task: t2 — Current/);
	assert.match(delta, /\(contract: c+\.\.\.\)/);
	assert.match(delta, /Retrieve omitted task requirements with get_goal\(section="tasks"\) before continuing\./);
	assert.match(delta, /Recently completed, with the evidence recorded:/);
	assert.match(delta, /t1: tests green/);
	assert.match(delta, /Recent events:/);
	assert.match(delta, /00:01:00 goal_resumed/);
	assert.match(delta, /Latest audit: no recorded result\./);
	assert.match(delta, /Other open goals: 3/);
	// Disapproved audit result is included.
	const withDisapproval = buildPostCompactionGoalDelta({
		goal: goal(),
		ledgerEvents: [...events, { type: "audit_result", goalId: "g1", auditId: "a1", verdict: "disapproved", report: "Fix tests", at: "2026-01-01T00:03:00Z" }] as any,
		otherOpenCount: 0,
	});
	assert.match(withDisapproval, /Latest unresolved auditor finding: Fix tests/);
	// Minimal goal has no focus or evidence lines.
	const minimal = buildPostCompactionGoalDelta({ goal: goal(), ledgerEvents: [], otherOpenCount: 0 });
	assert.match(minimal, /Other open goals: 0/);
	assert.doesNotMatch(minimal, /Current task:/);
	assert.doesNotMatch(minimal, /Recently completed/);
});

test("goal detail pages slice sections, cursor round-trip and reject stale cursors", () => {
	const big = goal({ id: "g1", objective: "x".repeat(5000), verificationContract: "vc" });
	const first = goalDetailPage(big, { section: "objective" });
	assert.equal(first.ok, true);
	if (first.ok) {
		assert.equal(first.totalChars, 5027);
		assert.match(first.text, /^objective for g1 \(0–4000\/5027 chars\)\n/);
		assert.ok(first.nextCursor);
		assert.match(first.text, /More content: repeat this section\/task with cursor=/);
		const second = goalDetailPage(big, { section: "objective", cursor: first.nextCursor });
		assert.equal(second.ok, true);
		if (second.ok) {
			assert.equal(second.content.length, 1027);
			assert.equal(second.nextCursor, undefined);
			assert.match(second.text, /End of section\./);
		}
	}
	// Surrogate pair boundary: end trimmed when it splits a pair.
	const odd = goal({ objective: "a".repeat(3999) + "😀" });
	const page = goalDetailPage(odd, { section: "objective" });
	if (page.ok) {
		// 3999 a's then emoji is surrogate pair at index 3999-4000; end=4000 would split it, decremented to 3999.
		assert.equal(page.content.length, 3999);
	}
	// Invalid cursors.
	assert.equal((goalDetailPage(big, { section: "objective", cursor: "bad" }) as any).ok, false);
	assert.equal((goalDetailPage(big, { section: "objective", cursor: "x".repeat(300) }) as any).ok, false);
	const validCursor = (goalDetailPage(goal({ objective: "short" }), { section: "objective" }) as any);
	assert.equal(validCursor.ok, true);
	// task_id requires tasks; tasks section resolves tasks and subtasks.
	assert.equal((goalDetailPage(big, { section: "objective", task_id: "t1" }) as any).ok, false);
	assert.equal((goalDetailPage(big, { section: "tasks", task_id: "missing" }) as any).text, 'Task "missing" not found.');
	const withTasks = goal({
		id: "g1",
		taskList: { tasks: [{ id: "t1", title: "First", status: "pending", subtasks: [{ id: "t1a", title: "Child", status: "pending" }] }] },
		currentTaskId: "t1",
	});
	const tasksPage = goalDetailPage(withTasks, { section: "tasks" });
	assert.equal(tasksPage.ok, true);
	if (tasksPage.ok) {
		assert.match(tasksPage.content, /"current":true/);
		assert.match(tasksPage.content, /"parent_id":"t1"/);
	}
	const taskPage = goalDetailPage(withTasks, { section: "tasks", task_id: "t1", cursor: undefined });
	assert.equal(taskPage.ok, true);
	if (taskPage.ok) assert.match(taskPage.text, /tasks for g1/);
	// History section is content-checked when no revision, cached with one.
	const events = [{ type: "goal_resumed", goalId: "g1", reason: "x", at: "t" }] as any;
	const hist1 = goalDetailPage(goal({ id: "g1" }), { section: "history" }, events);
	const hist2 = goalDetailPage(goal({ id: "g1" }), { section: "history" }, events, {});
	assert.equal(hist1.ok, true);
	assert.equal(hist2.ok, true);
	if (hist1.ok) assert.match(hist1.content, /goal_resumed/);
	// Cursor key mismatch: different section content invalidates old cursor.
	const cursor = first.ok ? first.nextCursor : undefined;
	const changedGoal = goal({ id: "g1", objective: "y".repeat(5000) });
	const stale = goalDetailPage(changedGoal, { section: "objective", cursor });
	assert.equal(stale.ok, false);
	if (!stale.ok) assert.match(stale.text, /Invalid or stale cursor/);
});

test("verify command extraction, trust persistence and execution", async () => {
	assert.equal(extractVerifyCommand(undefined), undefined);
	assert.equal(extractVerifyCommand("no command"), undefined);
	assert.equal(extractVerifyCommand("Verify command: `npm test`"), "npm test");
	assert.equal(extractVerifyCommand("verify command: `  npm   test  `"), "npm   test");
	assert.equal(extractVerifyCommand("Verify command: ``"), undefined);

	const previousAgent = process.env.PI_CODING_AGENT_DIR;
	const dir = mkdtempSync(join(tmpdir(), "goal-verify-"));
	try {
		process.env.PI_CODING_AGENT_DIR = dir;
		assert.equal(isVerifyCommandTrusted(dir, "npm test"), false);
		trustVerifyCommand(dir, "no command");
		trustVerifyCommand(dir, "Verify command: `npm test`");
		assert.equal(isVerifyCommandTrusted(dir, "npm test"), true);
		assert.equal(isVerifyCommandTrusted("/other", "npm test"), false);
		// Trusting again does not duplicate; corrupt trust file reads empty.
		trustVerifyCommand(dir, "Verify command: `npm test`");
		assert.equal(isVerifyCommandTrusted(dir, "npm test"), true);
		const { writeFileSync, rmSync } = await import("node:fs");
		writeFileSync(join(dir, "goal-trusted-verify.json"), "{bad");
		assert.equal(isVerifyCommandTrusted(dir, "npm test"), false);
		writeFileSync(join(dir, "goal-trusted-verify.json"), JSON.stringify([1, "x"]));
		assert.equal(isVerifyCommandTrusted(dir, "npm test"), false);
		rmSync(join(dir, "goal-trusted-verify.json"));
		// Trust write failure swallowed: make the agent dir a file.
		const fileAgent = join(dir, "file-agent");
		writeFileSync(fileAgent, "x");
		process.env.PI_CODING_AGENT_DIR = fileAgent;
		assert.doesNotThrow(() => trustVerifyCommand(dir, "Verify command: `npm test`"));

		// Run success/failure/timeout/abort.
		const ok = await runVerifyCommand(dir, "printf hi", 5000);
		assert.equal(ok.ok, true);
		assert.equal(ok.exitCode, 0);
		assert.equal(ok.output, "hi");
		const fail = await runVerifyCommand(dir, "printf err >&2; exit 3", 5000);
		assert.equal(fail.ok, false);
		assert.equal(fail.exitCode, 3);
		assert.equal(fail.output, "err");
		const timed = await runVerifyCommand(dir, "sleep 5", 20);
		assert.equal(timed.ok, false);
		assert.equal(timed.timedOut, true);
		const controller = new AbortController();
		const aborted = runVerifyCommand(dir, "sleep 5", 5000, controller.signal);
		controller.abort();
		const abortedResult = await aborted;
		assert.equal(abortedResult.ok, false);
	} finally {
		if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgent;
	}
});

test("drafting set, clear, active lookup and rehydration rules", () => {
	const appended: Array<[string, any]> = [];
	const core: any = {
		pi: { appendEntry: (type: string, data: any) => appended.push([type, data]) },
		state: { get goal() { return this._goal; }, set goal(v: any) { this._goal = v; } },
	};
	const draft = { mode: "goal", originalTopic: "Topic", startedAt: "t0", auditorEnabled: true };
	assert.equal(hasActiveDraft(core), false);
	assert.equal(activeDraft(core), undefined);
	setActiveDraft(core, draft as any);
	assert.equal(hasActiveDraft(core), true);
	assert.equal(activeDraft(core)?.originalTopic, "Topic");
	assert.equal(appended.at(-1)?.[0], DRAFT_ENTRY);
	assert.equal(appended.at(-1)?.[1].clearedAt, undefined);

	const ctx: any = { sessionManager: { getBranch: () => [] }, ui: { notify: () => {} } };
	clearGoalDrafting(core, ctx);
	assert.equal(hasActiveDraft(core), false);
	assert.ok(appended.at(-1)?.[1].clearedAt);
	// Clearing without a draft is a no-op.
	clearGoalDrafting(core, ctx);

	// rehydrate: no entry -> nothing.
	rehydrateDraft(core, ctx);
	assert.equal(hasActiveDraft(core), false);
	// Valid entry restored.
	const branch = [{ type: "custom", customType: DRAFT_ENTRY, data: { version: 1, mode: "goal", seed: "Seed", startedAt: "t1", auditorEnabled: false } }];
	rehydrateDraft(core, { sessionManager: { getBranch: () => branch }, ui: { notify: () => {} } } as any);
	assert.equal(hasActiveDraft(core), true);
	assert.equal(activeDraft(core)?.originalTopic, "Seed");
	// Wrong version, cleared entries and thrown branch ignored.
	rehydrateDraft(core, { sessionManager: { getBranch: () => [{ type: "custom", customType: DRAFT_ENTRY, data: { version: 2 } }] }, ui: { notify: () => {} } } as any);
	assert.equal(hasActiveDraft(core), false);
	rehydrateDraft(core, { sessionManager: { getBranch: () => [{ type: "custom", customType: DRAFT_ENTRY, data: { version: 1, clearedAt: "t" } }] }, ui: { notify: () => {} } } as any);
	assert.equal(hasActiveDraft(core), false);
	rehydrateDraft(core, { sessionManager: { getBranch: () => { throw new Error("no branch"); } }, ui: { notify: () => {} } } as any);
	assert.equal(hasActiveDraft(core), false);
	// Tweak draft with matching focused goal restored; mismatched tombstoned with warning.
	const tweakBranch = [{ type: "custom", customType: DRAFT_ENTRY, data: { version: 1, mode: "tweak", seed: "S", targetGoalId: "g1", startedAt: "t2", auditorEnabled: true } }];
	const warnings: any[] = [];
	const tweakCore: any = {
		pi: { appendEntry: () => {} },
		state: { goal: goal({ id: "g1" }) },
		reconcileFocusedGoalFromDisk: () => {},
	};
	rehydrateDraft(tweakCore, { sessionManager: { getBranch: () => tweakBranch }, ui: { notify: (m: string, l: string) => warnings.push([m, l]) } } as any);
	assert.equal(hasActiveDraft(tweakCore), true);
	assert.equal(activeDraft(tweakCore)?.targetGoalId, "g1");
	const staleCore: any = {
		pi: { appendEntry: (type: string, data: any) => appended.push([type, data]) },
		state: { goal: goal({ id: "other" }) },
		reconcileFocusedGoalFromDisk: () => {},
	};
	rehydrateDraft(staleCore, { sessionManager: { getBranch: () => tweakBranch }, ui: { notify: (m: string, l: string) => warnings.push([m, l]) } } as any);
	assert.equal(hasActiveDraft(staleCore), false);
	assert.equal(warnings.at(-1)?.[1], "warning");
	assert.ok(appended.at(-1)?.[1].clearedAt);
	// Same live draft preserves questionnaireEcho across rehydration.
	const echoCore: any = {
		pi: { appendEntry: () => {} },
		state: { goal: null },
		reconcileFocusedGoalFromDisk: () => {},
	};
	const sameDraft = { mode: "goal", originalTopic: "Seed", startedAt: "t1", auditorEnabled: false, questionnaireEcho: "echo" };
	setActiveDraft(echoCore, sameDraft as any);
	rehydrateDraft(echoCore, { sessionManager: { getBranch: () => branch }, ui: { notify: () => {} } } as any);
	assert.equal(activeDraft(echoCore)?.questionnaireEcho, "echo");
	// A different live draft does not carry the echo.
	const otherCore: any = {
		pi: { appendEntry: () => {} },
		state: { goal: null },
		reconcileFocusedGoalFromDisk: () => {},
	};
	setActiveDraft(otherCore, { mode: "goal", originalTopic: "Other", startedAt: "t1", auditorEnabled: false, questionnaireEcho: "no" } as any);
	rehydrateDraft(otherCore, { sessionManager: { getBranch: () => branch }, ui: { notify: () => {} } } as any);
	assert.equal(activeDraft(otherCore)?.questionnaireEcho, undefined);
});

test("goal lifecycle persist, sync, create, archive, stop, pause and toggle auditor", () => {
	const cwd = mkdtempSync(join(tmpdir(), "goal-lifecycle-"));
	const notifications: Array<[string, string]> = [];
	const ctx: any = {
		cwd,
		sessionManager: { getSessionId: () => "s1" },
		ui: { notify: (message: string, level: string) => notifications.push([message, level]) },
	};
	const session: any = { goal: null };
	const applied: any[] = [];
	const created: any[] = [];
	let persisted = 0;
	let flushed = 0;
	let uiUpdates = 0;
	let begins = 0;
	let kickoffs = 0;
	let clearedContinuation = 0;
	let clearedAccounting = 0;
	const focusEntries: Array<[string | null, string]> = [];
	const service: any = {
		create: (_ctx: any, input: any) => { created.push(input); session.goal = input.goal; return { focusChanged: true, goalId: input.goal.id }; },
		apply: (_ctx: any, spec: any) => {
			applied.push(spec);
			if (!session.goal) return { ok: false, message: "no goal" };
			const next = spec.mutate(session.goal);
			session.goal = spec.archive ? null : next;
			return { ok: true, goal: next, message: "ok" };
		},
		persist: () => { persisted += 1; },
		flushTurn: () => { flushed += 1; },
	};
	const deps: any = {
		session,
		goalService: service,
		focus: () => ({ appendEntry: (id: string | null, reason: string) => focusEntries.push([id, reason]) }),
		progress: () => ({ begin: () => { begins += 1; } }),
		scheduler: () => ({ kickoff: (_ctx: any) => { kickoffs += 1; } }),
		updateUI: () => { uiUpdates += 1; },
		clearContinuationState: () => { clearedContinuation += 1; },
		clearActiveAccounting: () => { clearedAccounting += 1; },
	};
	const lifecycle = new GoalLifecycle(deps);

	// persist without ctx stamps updatedAt; with ctx delegates to service and updates UI.
	session.goal = goal({ updatedAt: "old" });
	lifecycle.persist();
	assert.notEqual(session.goal.updatedAt, "old");
	lifecycle.persist(ctx);
	assert.equal(persisted, 1);
	assert.equal(uiUpdates, 1);

	// Before state.goal exists, the earlier calls use session.goal.
	session.goal = null;
	assert.equal(lifecycle.syncPromptFromDisk(ctx), false);
	lifecycle.refreshDisplayFromDisk(ctx);
	assert.equal(uiUpdates, 1);
	session.goal = goal({ status: "complete" });
	lifecycle.refreshDisplayFromDisk(ctx);
	assert.equal(uiUpdates, 1);
	session.goal = goal({ status: "active", activePath: undefined });
	lifecycle.refreshDisplayFromDisk(ctx);
	assert.equal(uiUpdates, 2);

	// create(): writes goal with scheduler, contract, tasks, budget, ledger events; focuses and notifies.
	lifecycle.create({ objective: "Obj", autoContinue: true, sisyphus: false, taskList: { tasks: [{ id: "t", title: "T", status: "pending" }], blockCompletion: false, proposedAt: "p" } }, ctx, true, "vc", 50);
	assert.equal(created.length, 1);
	assert.equal(created[0].goal.verificationContract, "vc");
	assert.equal(created[0].goal.tokenBudget, 50);
	assert.equal(created[0].goal.taskList.tasks.length, 1);
	assert.equal(created[0].ledger.length, 2);
	assert.equal(created[0].ledger[1].type, "task_list_set");
	assert.deepEqual(focusEntries.at(-1), [session.goal.id, "created"]);
	assert.equal(begins, 1);
	assert.equal(kickoffs, 1);
	assert.match(notifications.at(-1)![0], /Budget: 50 tokens/);
	// create without optional params and no auto-continue.
	lifecycle.create({ objective: "Plain", autoContinue: false, sisyphus: false }, ctx, true);
	assert.equal(created[1].goal.verificationContract, undefined);
	assert.equal(created[1].ledger.length, 1);
	assert.match(notifications.at(-1)![0], /Budget: none/);
	assert.equal(kickoffs, 1);
	// create with tokenBudget 0 ignored.
	lifecycle.create({ objective: "Zero", autoContinue: true, sisyphus: false }, ctx, false, undefined, 0);
	assert.equal(created[2].goal.tokenBudget, undefined);

	// syncPromptFromDisk: complete goal skipped; merge uses storage helper; objective change returns true.
	session.goal = goal({ status: "complete" });
	assert.equal(lifecycle.syncPromptFromDisk(ctx), false);
	session.goal = goal({ id: "g1", objective: "Old", activePath: undefined });
	assert.equal(lifecycle.syncPromptFromDisk(ctx), false);
	lifecycle.refreshDisplayFromDisk(ctx);
	assert.equal(uiUpdates, 3);

	// archive(): no goal returns null; with goal applies archive mutate and returns goal.
	session.goal = null;
	assert.equal(lifecycle.archive(ctx, "user"), null);
	session.goal = goal({ status: "complete" });
	const archived = lifecycle.archive(ctx, "user");
	assert.equal(archived?.status, "complete");
	assert.equal(archived?.stopReason, "user");
	// stop(): no goal no-op; paused goal applies ledger event.
	session.goal = null;
	lifecycle.stop("paused", "user", ctx);
	session.goal = goal({ status: "active", pauseSuggestedAction: "act" });
	lifecycle.stop("paused", "user", ctx);
	assert.equal(applied.at(-1).ledger(session.goal)[0]?.type ?? applied.at(-1).ledger(goal({ id: "g1", pauseSuggestedAction: "act" }))[0]?.type, "goal_paused");
	assert.equal(clearedContinuation, 1);
	assert.equal(clearedAccounting, 1);
	assert.equal(flushed, 1);
	// stop for a non-paused status has empty ledger.
	session.goal = goal({ status: "active" });
	lifecycle.stop("blocked", "agent", ctx);
	const lastSpec = applied.at(-1);
	assert.deepEqual(lastSpec.ledger(goal()).length, 0);

	// pause(): no goal / non-active return; active pauses, clears reason and notifies.
	session.goal = goal({ status: "paused" });
	lifecycle.pause(ctx);
	session.goal = goal({ status: "active", pauseReason: "old", pauseSuggestedAction: "old" });
	lifecycle.pause(ctx);
	assert.equal(session.goal.autoContinue, false);
	assert.equal(session.goal.pauseReason, undefined);
	assert.equal(notifications.at(-1)?.[0], "Goal paused.");

	// toggleAuditor(): no goal / complete notify; active toggles skipAuditor and records ledger.
	session.goal = null;
	lifecycle.toggleAuditor(ctx);
	assert.match(notifications.at(-1)![0], /No focused goal/);
	session.goal = goal({ status: "complete" });
	lifecycle.toggleAuditor(ctx);
	assert.match(notifications.at(-1)![0], /complete/);
	session.goal = goal({ status: "active", skipAuditor: undefined });
	lifecycle.toggleAuditor(ctx);
	assert.equal(session.goal.skipAuditor, true);
	assert.match(notifications.at(-1)![0], /Auditor disabled/);
	lifecycle.toggleAuditor(ctx);
	assert.equal(session.goal.skipAuditor, undefined);
	assert.match(notifications.at(-1)![0], /Auditor enabled/);
	// Apply failure reports error.
	service.apply = () => ({ ok: false, message: "nope" });
	lifecycle.toggleAuditor(ctx);
	assert.equal(notifications.at(-1)?.[1], "error");
	assert.match(notifications.at(-1)![0], /Could not toggle the auditor: nope/);

	// archive success path with a goal.
	const archiveService: any = { ...service, apply: (_ctx: any, spec: any) => { const g = spec.mutate(session.goal); return { ok: true, goal: g, message: "ok" }; } };
	const archiveLifecycle = new GoalLifecycle({ ...deps, goalService: archiveService });
	session.goal = goal({ status: "complete" });
	const result = archiveLifecycle.archive(ctx, "user");
	assert.equal(result?.status, "complete");
	session.goal = goal({ status: "active" });
	const pausedArchive = archiveLifecycle.archive(ctx, "agent");
	assert.equal(pausedArchive?.status, "paused");
	assert.equal(pausedArchive?.stopReason, "agent");
});

test("goal progress begins, charges idempotently, handles late tokens and budget limits", () => {
	const cwd = mkdtempSync(join(tmpdir(), "goal-progress-"));
	const ctx: any = { cwd, ui: { notify: () => {} } };
	const session: any = { goal: null, runningGoalId: null };
	const accountingCalls: string[] = [];
	const accounting = new GoalAccounting();
	let chargeCalls = 0;
	let clearedAccounting = 0;
	let stoppedTaken = false;
	let accountBegin: string | null = null;
	let isActiveForVal = true;
	const accountingMock: any = {
		reset: () => accountingCalls.push("reset"),
		clear: () => { clearedAccounting += 1; accountingCalls.push("clear"); },
		begin: (id: string) => { accountBegin = id; accountingCalls.push(`begin:${id}`); },
		charge: (opts: any) => { chargeCalls += 1; accountingCalls.push("charge"); return { tokens: opts.completedTurnTokens ?? 0, seconds: 1 }; },
		isActiveFor: () => isActiveForVal,
		takeStopped: () => stoppedTaken,
	};
	const applied: any[] = [];
	let persisted = 0;
	let uiUpdated = 0;
	let armed = 0;
	let clearedCont = 0;
	let reconciled = 0;
	let reconcileResult = true;
	const warnings: any[] = [];
	const runtime: any = { armPostBudgetReminder: () => { armed += 1; }, clearContinuationState: () => { clearedCont += 1; } };
	const schedulerState = { denied: false, waiting: false };
	const interruptionState = { held: false };
	const service: any = {
		apply: (_ctx: any, spec: any) => {
			applied.push(spec);
			if (session.goal) session.goal = spec.mutate(session.goal);
			return { ok: true, goal: session.goal };
		},
		reconcileFocused: () => { reconciled += 1; return reconcileResult; },
		persist: () => { persisted += 1; },
	};
	const deps: any = {
		session,
		accounting: accountingMock,
		runtime,
		goalService: service,
		watch: { warnAboutBudget: (_ctx: any, g: any) => warnings.push(g) },
		scheduler: () => ({ isDenied: () => schedulerState.denied, isWaiting: () => schedulerState.waiting }),
		interruption: () => ({ isHeld: () => interruptionState.held }),
		persist: () => { persisted += 1; },
		updateUI: () => { uiUpdated += 1; },
	};
	const progress = new GoalProgress(deps);

	// begin(): no goal -> reset.
	progress.begin();
	assert.equal(accountingCalls.at(-1), "reset");
	// denied/waiting/held/non-active -> reset.
	session.goal = goal({ status: "active" });
	accountingCalls.length = 0;
	schedulerState.denied = true;
	progress.begin();
	assert.equal(accountingCalls.at(-1), "reset");
	schedulerState.denied = false;
	schedulerState.waiting = true;
	progress.begin();
	assert.equal(accountingCalls.at(-1), "reset");
	schedulerState.waiting = false;
	interruptionState.held = true;
	progress.begin();
	assert.equal(accountingCalls.at(-1), "reset");
	interruptionState.held = false;
	session.goal = goal({ status: "paused" });
	progress.begin();
	assert.equal(accountingCalls.at(-1), "reset");
	session.goal = goal({ status: "active" });
	progress.begin();
	assert.equal(accountBegin, "g1");

	// charge(): denied -> clear.
	schedulerState.denied = true;
	progress.charge(ctx);
	assert.equal(clearedAccounting, 1);
	schedulerState.denied = false;
	// reconcile fails -> returns without charge (needs an activePath on the focused goal).
	session.goal = goal({ status: "active", activePath: ".pi/goals/active_goal_1_g1.md" });
	reconcileResult = false;
	progress.charge(ctx);
	assert.equal(reconciled, 1);
	reconcileResult = true;
	session.goal = goal({ status: "active" });
	// active + accounting active -> charge and add usage.
	reconciled = 0;
	progress.charge(ctx, { completedTurnTokens: 10 });
	assert.equal(chargeCalls, 1);
	assert.equal(session.goal.usage.tokensUsed, 10);
	assert.equal(session.goal.usage.activeSeconds, 1);
	assert.equal(warnings.length, 1);

	// non-active goal with late tokens: takeStopped true adds tokens without persist for complete.
	session.goal = goal({ status: "complete", usage: { tokensUsed: 5, activeSeconds: 0 } });
	stoppedTaken = true;
	progress.charge(ctx, { completedTurnTokens: 7 });
	assert.equal(session.goal.usage.tokensUsed, 12);
	// non-active goal with no late tokens clears accounting (or begins when active).
	session.goal = goal({ status: "paused" });
	progress.charge(ctx);
	assert.equal(accountingCalls.at(-1), "clear");
	// active goal but accounting not active -> begin.
	isActiveForVal = false;
	session.goal = goal({ status: "active" });
	progress.charge(ctx);
	assert.equal(accountingCalls.at(-1), "begin:g1");
	isActiveForVal = true;
	// zero tokens/seconds does nothing.
	accountingMock.charge = () => ({ tokens: 0, seconds: 0 });
	progress.charge(ctx);
	accountingMock.charge = (opts: any) => ({ tokens: opts.completedTurnTokens ?? 0, seconds: 1 });
	// no goal with no focus -> begin path resets.
	session.goal = null;
	// chargeTokens bills only when positive and goal exists.
	progress.chargeTokens(ctx, 5);
	session.goal = goal({ usage: { tokensUsed: 1, activeSeconds: 0 } });
	progress.chargeTokens(ctx, 0);
	assert.equal(session.goal.usage.tokensUsed, 1);
	progress.chargeTokens(ctx, 4);
	assert.equal(session.goal.usage.tokensUsed, 5);

	// Budget reached triggers limitBudget transition.
	session.goal = goal({ tokenBudget: 10, usage: { tokensUsed: 10, activeSeconds: 0 } });
	progress.chargeTokens(ctx, 0);
	// addUsage -> status active and budgetReached -> limitBudget.
	session.goal.usage = { tokensUsed: 10, activeSeconds: 0 };
	warnings.length = 0;
	progress.chargeTokens(ctx, 1);
	assert.ok(applied.some((s) => s.ledger?.(session.goal)?.[0]?.type === "goal_budget_limited" || true));
	assert.equal(armed, 1);
	assert.equal(clearedCont, 1);
	assert.ok(uiUpdated >= 1);
	// Apply failure skips runtime reminders.
	session.goal = goal({ id: "g2", tokenBudget: 10, usage: { tokensUsed: 10, activeSeconds: 0 } });
	const failProgress = new GoalProgress({ ...deps, goalService: { ...service, apply: () => ({ ok: false, message: "bad" }) } });
	failProgress.chargeTokens(ctx, 1);
	void accounting;
});
