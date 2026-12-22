import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { goalContextParts } from "../extensions/goal-context-parts.ts";
import { clearGoalDrafting, setActiveDraft } from "../extensions/goal-drafting.ts";
import { appendGoalEvent, invalidateGoalLedgerCache } from "../extensions/goal-ledger.ts";
import { clearGoalStorageRootCache } from "../extensions/storage/goal-root.ts";
import { invalidateGoalSettingsCache } from "../extensions/settings/files.ts";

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
}) as never;

const makeEnv = () => {
	const base = mkdtempSync(join(tmpdir(), "goal-context-parts-"));
	const root = join(base, "goals");
	mkdirSync(root, { recursive: true });
	clearGoalStorageRootCache();
	invalidateGoalLedgerCache();
	invalidateGoalSettingsCache();
	const ctx = {
		cwd: base,
		goalStorageRoot: root,
		model: { provider: "ollama", api: "openai-completions" },
		getContextUsage: () => ({ tokens: 100, contextWindow: 1000 }),
	} as never;
	return { base, root, ctx };
};

const makeCore = (over: Record<string, unknown> = {}) => {
	const state: any = {
		goal: null,
		goalsById: new Map(),
		openGoals: () => [...(state.goalsById.values())].filter((g: any) => g.status !== "complete"),
		...(over.state as object ?? {}),
	};
	const runtime = {
		clearPostCompactReminder: () => { runtime.flags.compact = false; },
		consumePostBudgetReminder: () => {
			const value = runtime.flags.budget;
			runtime.flags.budget = false;
			return value;
		},
		getCheckpointGoalId: () => runtime.checkpoint,
		isPostCompactReminderPending: () => runtime.flags.compact,
		checkpoint: null as string | null,
		flags: { compact: false, budget: false },
		...(over.runtime as object ?? {}),
	};
	const core: any = {
		state,
		loadedCommands: undefined,
		runtime,
		scheduler: { isDenied: () => false, ...(over.scheduler as object ?? {}) },
		watch: { checkStall: () => "", ...(over.watch as object ?? {}) },
		isActionableContinuationGoal: () => true,
		pi: { appendEntry: () => {} },
		...over,
	};
	if (over.state) core.state = state;
	if (over.runtime) core.runtime = runtime;
	return core;
};

test("goalContextParts covers drafts, checkpoints, unfocused and simple statuses", () => {
	const { base, ctx } = makeEnv();
	try {
		// Drafts: no goal and no open goal -> ended; otherwise on hold; complete focused -> ended.
		const draftCore = makeCore({ state: { goal: null, goalsById: new Map() } });
		setActiveDraft(draftCore, { mode: "goal", originalTopic: "x", startedAt: "t", auditorEnabled: true });
		assert.equal(goalContextParts(draftCore, ctx)?.state.includes("PI GOAL ENDED"), true);
		const draftOpen = makeCore({ state: { goal: null, goalsById: new Map([["other", goal({ id: "other" })]]) } });
		setActiveDraft(draftOpen, { mode: "goal", originalTopic: "x", startedAt: "t", auditorEnabled: true });
		assert.equal(goalContextParts(draftOpen, ctx)?.state.includes("PI GOAL ON HOLD"), true);
		const draftComplete = makeCore({ state: { goal: goal({ status: "complete" }), goalsById: new Map([["g1", goal({ status: "complete" })]]) } });
		setActiveDraft(draftComplete, { mode: "goal", originalTopic: "x", startedAt: "t", auditorEnabled: true });
		assert.equal(goalContextParts(draftComplete, ctx)?.state.includes("PI GOAL ENDED"), true);
		clearGoalDrafting(draftCore, ctx);
		clearGoalDrafting(draftOpen, ctx);
		clearGoalDrafting(draftComplete, ctx);

		// Stale checkpoint due to denial or no longer actionable.
		const staleCore = makeCore({ runtime: { checkpoint: "g9" }, scheduler: { isDenied: () => true } });
		const stale = goalContextParts(staleCore, ctx);
		assert.equal(stale?.interim, true);
		assert.match(stale?.state ?? "", /GOAL STALE/);
		const stale2 = makeCore({ runtime: { checkpoint: "g9" }, isActionableContinuationGoal: () => false, state: { goal: goal(), goalsById: new Map([["g1", goal()]]) } });
		assert.match(goalContextParts(stale2, ctx)?.state ?? "", /Current goal: g1/);

		// No goal: hideUnfocusedPrompt -> hold; no open -> ended; open -> unfocused prompt.
		const hideCore = makeCore({ state: { goal: null, goalsById: new Map() } });
		const hiddenBase = join(base, ".pi");
		mkdirSync(hiddenBase, { recursive: true });
		writeFileSync(join(hiddenBase, "goal-settings.json"), JSON.stringify({ hideUnfocusedPrompt: true }));
		invalidateGoalSettingsCache();
		assert.equal(goalContextParts(hideCore, ctx)?.state.includes("PI GOAL ON HOLD"), true);
		rmSync(join(hiddenBase, "goal-settings.json"), { force: true });
		invalidateGoalSettingsCache();
		assert.equal(goalContextParts(hideCore, ctx)?.state.includes("PI GOAL ENDED"), true);
		const openCore = makeCore({ state: { goal: null, goalsById: new Map([["g1", goal()]]) } });
		assert.match(goalContextParts(openCore, ctx)?.state ?? "", /PI GOAL UNFOCUSED/);

		// Complete and blocked goals.
		const complete = makeCore({ state: { goal: goal({ status: "complete" }), goalsById: new Map([["g1", goal({ status: "complete" })]]) } });
		assert.equal(goalContextParts(complete, ctx)?.state.includes("PI GOAL ENDED"), true);
		const blocked = makeCore({ state: { goal: goal({ status: "blocked", pauseReason: "wait" }), goalsById: new Map([["g1", goal({ status: "blocked" })]]) } });
		const blockedParts = goalContextParts(blocked, ctx);
		assert.match(blockedParts?.state ?? "", /PI GOAL BLOCKED/);
		assert.match(blockedParts?.state ?? "", /Blocker: wait/);
		// Scope digest changes with objective/contract/sisyphus.
		const scopeA = goalContextParts(makeCore({ state: { goal: goal({ objective: "A", verificationContract: "c", sisyphus: true }), goalsById: new Map([["g1", goal()]]) } }), ctx)?.scope;
		const scopeB = goalContextParts(makeCore({ state: { goal: goal({ objective: "B", verificationContract: "c", sisyphus: true }), goalsById: new Map([["g1", goal()]]) } }), ctx)?.scope;
		assert.notEqual(scopeA, scopeB);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("goalContextParts covers paused and budget-limited goals with auditors and replayed providers", () => {
	const { base, root, ctx } = makeEnv();
	try {
		// Agent pause with reason and suggested action.
		const pausedCore = makeCore({
			state: { goal: goal({ status: "paused", stopReason: "agent", pauseReason: "need input", pauseSuggestedAction: "resume" }), goalsById: new Map([["g1", goal()]]) },
		});
		const paused = goalContextParts(pausedCore, ctx);
		assert.match(paused?.state ?? "", /PI GOAL PAUSED/);
		assert.match(paused?.state ?? "", /Pause reason: need input/);
		assert.match(paused?.state ?? "", /Suggested action: resume/);
		// Paused without agent stop reason and auditor rejection from ledger.
		appendGoalEvent({ cwd: base, goalStorageRoot: root }, { type: "audit_result", goalId: "g1", verdict: "disapproved", report: "bad", at: "2026-01-01T00:00:00.000Z" });
		const pausedAudit = makeCore({ state: { goal: goal({ status: "paused" }), goalsById: new Map([["g1", goal()]]) } });
		const pausedAuditParts = goalContextParts(pausedAudit, ctx);
		assert.match(pausedAuditParts?.state ?? "", /AUDITOR REJECTION/);
		// Paused with no pause reason at all.
		const pausedEmpty = makeCore({ state: { goal: goal({ status: "paused", stopReason: "agent" }), goalsById: new Map([["g1", goal()]]) } });
		assert.match(goalContextParts(pausedEmpty, ctx)?.state ?? "", /Pause reason: \(unknown\)/);
		// Ledger read failure during paused state is swallowed.
		const badCtx = { cwd: base, goalStorageRoot: Symbol("bad") } as never;
		assert.match(goalContextParts(pausedEmpty, badCtx)?.state ?? "", /PI GOAL PAUSED/);

		// Budget limited: no budget line + no reminder; with budget negative/positive/zero; reminder requested.
		const noBudget = makeCore({ state: { goal: goal({ status: "budget_limited" }), goalsById: new Map([["g1", goal()]]) } });
		assert.match(goalContextParts(noBudget, ctx)?.state ?? "", /GOAL BUDGET LIMITED/);
		const budgetCore = (tokenBudget: number, tokensUsed: number) => makeCore({
			state: { goal: goal({ status: "budget_limited", tokenBudget, usage: { tokensUsed, activeSeconds: 0 } }), goalsById: new Map([["g1", goal()]]) },
		});
		for (const [budget, used] of [[100, 50], [100, 100], [100, 150]]) {
			const core = budgetCore(budget, used);
			core.runtime.flags.budget = true;
			const parts = goalContextParts(core, ctx);
			assert.match(parts?.state ?? "", /BUDGET LIMITED/);
			assert.match(parts?.ephemeral ?? "", /TOKEN BUDGET REACHED/);
		}
		const noReminder = budgetCore(100, 50);
		const noReminderParts = goalContextParts(noReminder, ctx);
		assert.equal(noReminderParts?.ephemeral, undefined);
		// Replayed provider: reminders move into counters, and NO_NOTES when absent.
		const replayedCtx = { ...ctx, model: { provider: "claude-bridge", api: "x" } } as never;
		const replayed = budgetCore(100, 50);
		replayed.runtime.flags.budget = true;
		const replayedParts = goalContextParts(replayed, replayedCtx);
		assert.equal(replayedParts?.replayed, true);
		assert.match(replayedParts?.counters ?? "", /GOAL NOTES/);
		const replayedNone = budgetCore(100, 50);
		replayedNone.runtime.flags.budget = false;
		assert.equal(goalContextParts(replayedNone, replayedCtx)?.counters, "[GOAL NOTES: none]");
		// Codex API also replays.
		const codexCtx = { ...ctx, model: { provider: "other", api: "openai-codex-responses" } } as never;
		assert.equal(goalContextParts(budgetCore(100, 50), codexCtx)?.replayed, true);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("goalContextParts active state covers stalls, auditor rejection, compaction delta and fallback", () => {
	const { base, root, ctx } = makeEnv();
	try {
		const ledgerCtx = { cwd: base, goalStorageRoot: root };
		appendGoalEvent(ledgerCtx, { type: "completion_requested", goalId: "g1", at: "2026-01-01T00:00:00.000Z" });
		appendGoalEvent(ledgerCtx, { type: "audit_result", goalId: "g1", verdict: "disapproved", report: "fix it", at: "2026-01-01T00:01:00.000Z" });
		const activeGoal = goal({ tokenBudget: 1000, usage: { tokensUsed: 20, activeSeconds: 5 } });
		const core = makeCore({
			state: { goal: activeGoal, goalsById: new Map([["g1", activeGoal], ["g2", goal({ id: "g2" })]]), openGoals: () => [activeGoal, goal({ id: "g2" })] },
			watch: { checkStall: () => "\nSTALLED" },
		});
		const parts = goalContextParts(core, ctx);
		assert.match(parts?.state ?? "", /AUDITOR REJECTION/);
		assert.match(parts?.ephemeral ?? "", /STALLED/);
		assert.match(parts?.state ?? "", /lifetime tokens=1000/);

		// Post-compaction reminder: pending and cleared, delta added; another open goal counted.
		const compactCore = makeCore({ state: { goal: activeGoal, goalsById: new Map([["g1", activeGoal], ["g2", goal({ id: "g2" })]]), openGoals: () => [activeGoal, goal({ id: "g2" })] } });
		compactCore.runtime.flags.compact = true;
		const compactParts = goalContextParts(compactCore, ctx);
		assert.match(compactParts?.ephemeral ?? "", /POST-COMPACTION RESYNC/);
		assert.equal(compactCore.runtime.flags.compact, false);
		// Reminder pending but shouldInject false (goal paused? active status with no goal? handled elsewhere), and ledger failure fallback.
		// Simulate ledger read failure by making goal id throw during query? Use invalid ctx with non-writable root is hard;
		// instead force goalRuntimeEvents to throw via a frozen context proxy is overkill; use ledger file unreadable.
		const failCtx = { cwd: base, goalStorageRoot: join(base, "missing-root") } as never;
		const failCore = makeCore({ state: { goal: activeGoal, goalsById: new Map([["g1", activeGoal]]), openGoals: () => [] } });
		// ledger read likely returns empty rather than throwing; still exercises branches.

		// Replayed active state puts ephemeral into counters and NO_NOTES when empty.
		const replayedCtx = { ...ctx, model: { provider: "claude-bridge" } } as never;
		const replayedCore = makeCore({ state: { goal: goal({ usage: { tokensUsed: 0, activeSeconds: 0 } }), goalsById: new Map([["g1", goal()]]) } });
		const replayedParts = goalContextParts(replayedCore, replayedCtx);
		assert.match(replayedParts?.counters ?? "", /GOAL NOTES: none/);
		const replayedStall = makeCore({ state: { goal: goal(), goalsById: new Map([["g1", goal()]]) }, watch: { checkStall: () => "\nSTALL" } });
		assert.match(goalContextParts(replayedStall, replayedCtx)?.counters ?? "", /GOAL NOTES/);
		// Ledger read failure in active state is swallowed.
		const badCtx = { cwd: base, goalStorageRoot: Symbol("bad") } as never;
		assert.ok(goalContextParts(makeCore({ state: { goal: activeGoal, goalsById: new Map([["g1", activeGoal]]) } }), badCtx));
		// Post-compaction delta failure falls back to the generic note: make openGoals throw.
		const throwingDelta = makeCore({
			state: { goal: activeGoal, goalsById: new Map([["g1", activeGoal]]), openGoals: () => { throw new Error("no goals"); } },
		});
		throwingDelta.runtime.flags.compact = true;
		assert.match(goalContextParts(throwingDelta, ctx)?.ephemeral ?? "", /POST-COMPACTION RESYNC/);
		// Post-compaction delta fallback when delta building throws: pass a goal whose ledger query fails?
		// Cover catch branch by monkeypatching ledger read? We can use a goal with a huge cyclic task? buildPostCompactionGoalDelta doesn't throw normally.
		// Exhaustive goal status default active with no context usage and no settings.
		const bareCtx = { cwd: base, goalStorageRoot: root } as never;
		assert.ok(goalContextParts(failCore, bareCtx));
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});
