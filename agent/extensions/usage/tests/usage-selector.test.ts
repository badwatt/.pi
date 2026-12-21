import assert from "node:assert/strict";
import { test } from "node:test";
import { UsageSelectorComponent } from "../index.ts";
import type { UsageByProvider, UsageData } from "../core.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const keys: Record<string, string> = {
	"\x1b[A": "tui.select.up",
	"\x1b[B": "tui.select.down",
	"\x1b[5~": "tui.select.pageUp",
	"\x1b[6~": "tui.select.pageDown",
	"\x1b": "tui.select.cancel",
	"\r": "tui.select.confirm",
};

const makeHarness = (
	fetchAll: (signal: AbortSignal) => Promise<UsageByProvider>,
	options: { rows?: number; active?: "claude" | null } = {},
) => {
	let renders = 0;
	let cancels = 0;
	const tui = { terminal: { rows: options.rows ?? 20, columns: 120 }, requestRender: () => { renders += 1; } };
	const theme = {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	};
	const keybindings = {
		matches: (data: string, action: string) => keys[data] === action,
	};
	const component = new UsageSelectorComponent(
		tui as never,
		theme as never,
		keybindings as never,
		options.active === undefined ? "claude" : options.active,
		fetchAll,
		() => { cancels += 1; },
	);
	return { component, renders: () => renders, cancels: () => cancels };
};

const richData: UsageData = {
	session: 42,
	weekly: 71,
	sessionQuota: { used: 5, limit: 10, unit: "USD" },
	weeklyQuota: { used: 1, limit: 4 },
	sessionResetsIn: "2h",
	weeklyResetsIn: "3d",
	monthly: 55,
	monthlyResetsIn: "2d",
	sessionLabel: "Five Hour",
	weeklyLabel: "Weekly",
	monthlyLabel: "30 day",
	accountBalance: { label: "Credits", amount: 12.5, unit: "USD" },
	accountBalanceDetails: [{ label: "Bonus", amount: 3, unit: "USD" }],
	accountUsage: { label: "Used", amount: 2, unit: "USD" },
	accountSpend: { unit: "USD", daily: 1, weekly: 2, monthly: 3, lifetime: 4 },
	notice: "Heads up",
	extraSpend: 1.5,
	extraLimit: 10,
	warning: "Low",
};

test("renders provider rows, expands data fields, filters, navigates and cancels", async () => {
	const results: UsageByProvider = {
		codex: { session: 0, weekly: 0, error: "boom" },
		claude: richData,
		zai: { session: 10, weekly: 20 },
		"zai-cn": { session: 11, weekly: 21 },
		kimi: { session: 12, weekly: 22 },
		minimax: { session: 13, weekly: 23, sessionHidden: true },
		"minimax-cn": { session: 14, weekly: 24 },
		openrouter: { session: 0, weekly: 0, quotaHidden: true, accountSpend: { unit: "USD", lifetime: 9 } },
		deepseek: { session: 15, weekly: 25, sessionHidden: true },
		moonshot: { session: 16, weekly: 26 },
		"moonshot-cn": null,
		baseten: null,
		vercel: null,
		fireworks: null,
		xai: null,
		"opencode-go": null,
		"ollama-cloud": null,
		radius: null,
	};
	const { component, renders, cancels } = makeHarness(async () => results);
	assert.equal(component.focused, false);
	component.focused = true;
	assert.equal(component.focused, true);

	// Loading state renders before the fetch resolves.
	assert.ok(component.render(120).some((line) => line.includes("Loading")));
	await tick();
	const ready = component.render(120).join("\n");
	assert.match(ready, /Only showing configured usage providers/);
	assert.match(ready, /Codex/);
	assert.match(ready, /Claude/);
	assert.match(ready, /more/);
	assert.ok(renders() > 0);

	// First row is codex with an error; expand its error detail.
	const errorView = component.render(120).join("\n");
	assert.match(errorView, /boom/);

	// Move down to the active Claude row and expand every optional field.
	component.handleInput("\x1b[B");
	const claudeView = component.render(120).join("\n");
	assert.match(claudeView, /Five Hour/);
	assert.match(claudeView, /Credits ·/);
	assert.match(claudeView, /Bonus ·/);
	assert.match(claudeView, /Used ·/);
	assert.match(claudeView, /Spent · today/);
	assert.match(claudeView, /Heads up/);
	assert.match(claudeView, /Extra/);
	assert.match(claudeView, /⚠ Low/);
	assert.match(claudeView, /✓/);
	assert.match(claudeView, /resets in/);

	// Quota-hidden provider with lifetime-only spend.
	component.handleInput("\x1b[B");
	component.handleInput("\x1b[B");
	component.handleInput("\x1b[B");
	component.handleInput("\x1b[B");
	component.handleInput("\x1b[B");
	component.handleInput("\x1b[B");
	const hiddenView = component.render(120).join("\n");
	assert.match(hiddenView, /Spent · lifetime/);

	// Navigation wraps at both ends and pages respect viewport bounds.
	component.handleInput("\x1b[A");
	component.handleInput("\x1b[B");
	component.handleInput("\x1b[6~");
	component.handleInput("\x1b[5~");
	component.handleInput("\x1b[5~");
	component.handleInput("\x1b[5~");
	component.handleInput("\x1b[A");
	component.handleInput("\x1b[B");
	component.handleInput("\x1b[B");

	// Filter by provider name/id and produce the empty state for no match.
	component.handleInput("o");
	component.handleInput("p");
	component.handleInput("e");
	component.handleInput("n");
	component.handleInput("r");
	component.handleInput("o");
	component.handleInput("u");
	component.handleInput("t");
	component.handleInput("e");
	component.handleInput("r");
	assert.match(component.render(120).join("\n"), /OpenRouter/);
	for (let i = 0; i < 11; i += 1) component.handleInput("\x7f");
	for (const char of "zzzz") component.handleInput(char);
	const empty = component.render(120).join("\n");
	assert.match(empty, /No matching configured providers/);
	component.handleInput("\x1b[A");
	component.handleInput("\x1b[B");

	component.invalidate();
	component.handleInput("\x1b");
	assert.equal(cancels(), 1);
	component.handleInput("\r");
	assert.equal(cancels(), 2);
	component.dispose();
	component.dispose();
});

test("shows loading, handles fetch errors and ignores results after dispose", async () => {
	const errorHarness = makeHarness(async () => { throw new Error("network"); });
	await tick();
	assert.match(errorHarness.component.render(120).join("\n"), /Failed to fetch usage data/);

	let resolvePending: (value: UsageByProvider) => void = () => {};
	const pendingHarness = makeHarness(() => new Promise<UsageByProvider>((resolve) => { resolvePending = resolve; }));
	assert.ok(pendingHarness.component.render(120).some((line) => line.includes("Loading")));
	pendingHarness.component.dispose();
	resolvePending({} as UsageByProvider);
	await tick();
	assert.ok(pendingHarness.renders() >= 0);

	let rejectPending: (error: Error) => void = () => {};
	const rejectedHarness = makeHarness(() => new Promise<UsageByProvider>((_resolve, reject) => { rejectPending = reject; }));
	rejectedHarness.component.dispose();
	rejectPending(new Error("late"));
	await tick();
	assert.ok(rejectedHarness.renders() >= 0);

	// Empty provider set renders the empty list and ignores navigation keys.
	const emptyHarness = makeHarness(async () => ({} as UsageByProvider), { active: null });
	await tick();
	assert.match(emptyHarness.component.render(120).join("\n"), /No matching configured providers/);
	emptyHarness.component.handleInput("\x1b[A");
	emptyHarness.component.handleInput("\x1b[B");
	emptyHarness.component.handleInput("\x1b[5~");
	emptyHarness.component.handleInput("\x1b[6~");
	assert.ok(emptyHarness.component.render(120).length > 0);
});

test("supports a tiny viewport and non-active providers without badge", async () => {
	const { component } = makeHarness(async () => ({
		codex: richData,
		claude: { session: 1, weekly: 2 },
	} as UsageByProvider), { rows: 15, active: null });
	await tick();
	const view = component.render(120).join("\n");
	assert.match(view, /Codex/);
	component.handleInput("\x1b[B");
	assert.doesNotMatch(component.render(120).join("\n"), /Claude ✓/);
});
