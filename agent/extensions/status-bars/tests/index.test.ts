import assert from "node:assert/strict";
import { test } from "node:test";
import register from "../index.ts";

const LAYOUT_NODE = Symbol.for("@earendil-works/pi-tui/layout-node");

const makePi = (options: { leanCtx?: boolean; thinkingLevel?: string | null } = {}) => {
	const handlers = new Map<string, (event: any, ctx: any) => any>();
	const pi = {
		on: (name: string, handler: any) => { handlers.set(name, handler); },
		getAllTools: () => options.leanCtx ? [{ name: "ctx_read" }] : [],
		getThinkingLevel: () => options.thinkingLevel === undefined ? "high" : options.thinkingLevel,
	};
	return { pi, handlers };
};

const makeTheme = () => ({
	fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
	bold: (text: string) => `*${text}*`,
});

const makeTui = () => {
	let renders = 0;
	return {
		tui: { requestRender: () => { renders += 1; } },
		renders: () => renders,
	};
};

const makeCtx = (options: { mode?: string; getContextUsage?: () => any; statuses?: Map<string, string>; branch?: string | null } = {}) => {
	let footerFactory: any;
	const widgets: Array<{ id: string; factory: any; opts: any }> = [];
	const cleared: Array<[string, any]> = [];
	let footerText: string[] = [];
	const statuses = options.statuses ?? new Map<string, string>();
	const branchListeners: Array<() => void> = [];
	let branch = options.branch === undefined ? "main" : options.branch;
	const ctx: any = {
		mode: options.mode ?? "tui",
		cwd: "/home/user/project",
		model: { id: "gpt-5", provider: "openai" },
		getContextUsage: options.getContextUsage ?? (() => ({ percent: 42 })),
		ui: {
			setFooter: (factory: any) => { footerFactory = factory; },
			setWidget: (id: string, factory: any, opts: any) => {
				if (factory === undefined) cleared.push([id, factory]);
				else widgets.push({ id, factory, opts });
			},
			setHeader: () => {},
			notify: () => {},
		},
	};
	const footerData = {
		onBranchChange: (listener: () => void) => {
			branchListeners.push(listener);
			return () => { branchListeners.splice(branchListeners.indexOf(listener), 1); };
		},
		getExtensionStatuses: () => new Map(statuses),
		getGitBranch: () => branch,
	};
	return {
		ctx, footerData,
		footerFactory: () => footerFactory,
		widgets,
		cleared,
		statuses,
		branchListeners,
		setBranch: (value: string | null) => { branch = value; },
		setFooterText: (lines: string[]) => { footerText = lines; },
		getFooterText: () => footerText,
	};
};

test("tui session installs footer and widget, renders all branches, and cleans up", async () => {
	const { pi, handlers } = makePi({ leanCtx: true });
	register(pi as never);
	const statuses = new Map<string, string>([
		["agentmemory", "🧠 memory"],
		["usage", "<usage-status>"],
		["other", "other-value"],
	]);
	const harness = makeCtx({ statuses });
	const { tui, renders } = makeTui();
	await handlers.get("session_start")!({ reason: "startup" }, harness.ctx);
	assert.equal(harness.widgets.length, 1);
	assert.equal(harness.widgets[0]!.id, "status-bars-usage");
	assert.equal(harness.widgets[0]!.opts.placement, "aboveEditor");
	assert.ok(harness.footerFactory());

	// Widget before any footer snapshot: only the rule is drawn.
	const widgetComponent = harness.widgets[0]!.factory(tui, makeTheme());
	const initialWidget = widgetComponent.render(80);
	assert.equal(initialWidget.length, 2);
	assert.match(initialWidget[1]!, /─/);

	const footer = harness.footerFactory()(tui, makeTheme(), harness.footerData);
	// Footer renders model, stats, cwd, branch, other statuses.
	assert.match(footer.render(300)[0]!, /gpt-5/);
	assert.match(footer.render(300)[0]!, /main/);
	assert.match(footer.render(300)[0]!, /other-value/);
	assert.match(footer.render(300)[0]!, /42%/);

	// Footer render snapshots top bar data and requests a repaint of both TUIs.
	const widgetRender = widgetComponent.render(300)[0]!;
	assert.match(widgetRender, /🧠/);
	assert.match(widgetRender, /<usage-status>/);
	assert.ok(renders() > 0);

	// A status change triggers another snapshot; same statuses do not loop.
	const before = renders();
	footer.render(120);
	assert.equal(renders(), before);
	harness.statuses.set("agentmemory", "🧠 changed");
	footer.render(120);
	assert.ok(renders() > before);

	// Branch change listener and timer callback repaint the footer.
	harness.branchListeners[0]!();
	harness.setBranch(null);
	assert.doesNotMatch(footer.render(120)[0]!, /main/);

	// Thinking level fallback and missing context usage.
	const noThinking = makePi({ leanCtx: false, thinkingLevel: null });
	register(noThinking.pi as never);
	const noThinkingCtx = makeCtx({
		getContextUsage: () => { throw new Error("no context"); },
	});
	const noThinkingTui = makeTui();
	await noThinking.handlers.get("session_start")!({ reason: "new" }, noThinkingCtx.ctx);
	const noThinkingFooter = noThinkingCtx.footerFactory()(noThinkingTui.tui, makeTheme(), noThinkingCtx.footerData);
	assert.match(noThinkingFooter.render(300)[0]!, /0%/);
	const noThinkingWidget = noThinkingCtx.widgets[0]!.factory(noThinkingTui.tui, makeTheme());
	assert.match(noThinkingWidget.render(80)[0]!, /─/);

	// Empty statuses and leanCtx false: widget only renders the rule.
	noThinkingCtx.statuses.clear();
	noThinkingFooter.render(80);
	assert.equal(noThinkingWidget.render(80).length, 1);

	// agent_start / agent_end compute throughput and elapsed from assistant messages.
	const originalNow = Date.now;
	let now = 1000;
	Date.now = () => now;
	try {
		handlers.get("agent_start")!({}, harness.ctx);
		now = 3000;
		handlers.get("agent_end")!({
			messages: [
				{ role: "assistant", usage: { output: 100 } },
				{ role: "user" },
			],
		});
		const withTps = footer.render(300)[0]!;
		assert.match(withTps, /tok\/s/);
		// agent_end without a matching start is ignored.
		handlers.get("agent_end")!({ messages: [] });
		// Elapsed zero leaves timings unset.
		handlers.get("agent_start")!({}, harness.ctx);
		now = 3000;
		handlers.get("agent_end")!({ messages: [{ role: "assistant", usage: { output: 10 } }] });
	} finally {
		Date.now = originalNow;
	}

	// Event handlers repaint and track web tool calls.
	handlers.get("model_select")!({ model: { id: "claude", provider: "anthropic" } });
	handlers.get("after_provider_response")!({});
	handlers.get("thinking_level_select")!({});
	handlers.get("session_switch")!({ reason: "new" }, harness.ctx);
	handlers.get("session_switch")!({ reason: "resume" }, harness.ctx);
	handlers.get("session_tree")!({}, harness.ctx);
	handlers.get("session_fork")!({}, harness.ctx);
	handlers.get("tool_execution_start")!({ toolName: "read" });
	handlers.get("tool_execution_start")!({ toolName: "web_search" });
	assert.match(widgetComponent.render(120)[0]!, /🧭/);
	handlers.get("tool_execution_end")!({ toolName: "read" });
	handlers.get("tool_execution_end")!({ toolName: "web_search" });
	handlers.get("tool_execution_end")!({ toolName: "web_search" });
	handlers.get("turn_end")!({ message: { role: "user" } });
	handlers.get("turn_end")!({ message: { role: "assistant" } });

	// Shutdown disposes footer and clears widget.
	handlers.get("session_shutdown")!({}, harness.ctx);
	assert.equal(harness.cleared.at(-1)?.[0], "status-bars-usage");
	// Disposing twice is harmless.
	handlers.get("session_shutdown")!({}, harness.ctx);
});

test("repaintSoon invokes the deferred timers", async () => {
	const { pi, handlers } = makePi();
	register(pi as never);
	const harness = makeCtx();
	const { tui, renders } = makeTui();
	await handlers.get("session_start")!({ reason: "startup" }, harness.ctx);
	harness.footerFactory()(tui, makeTheme(), harness.footerData);
	const callbacks: Array<() => void> = [];
	const originalSetTimeout = globalThis.setTimeout;
	(globalThis as any).setTimeout = (fn: () => void) => { callbacks.push(fn); return 0 as any; };
	try {
		handlers.get("turn_end")!({ message: { role: "assistant" } });
		assert.equal(callbacks.length, 3);
		const before = renders();
		for (const cb of callbacks) cb();
		assert.ok(renders() > before);
	} finally {
		globalThis.setTimeout = originalSetTimeout;
	}
	handlers.get("session_shutdown")!({}, harness.ctx);
});

test("fullscreen layout pins the bar at the top and restores the layout on shutdown", async () => {
	const { pi, handlers } = makePi();
	register(pi as never);
	const harness = makeCtx();
	const originalNode = () => ({ type: "vstack", entries: [{ component: { render: () => ["frame"] } }] });
	const layoutRoot: any = {
		render: () => ["root"],
		invalidate: () => {},
	};
	layoutRoot[LAYOUT_NODE] = originalNode;
	let hostRenders = 0;
	const tui: any = {
		mode: "fullscreen",
		layoutRoot,
		requestRender: () => { hostRenders += 1; },
	};
	await handlers.get("session_start")!({ reason: "startup" }, harness.ctx);
	const installedWidget = harness.widgets[0]!.factory(tui, makeTheme());
	assert.deepEqual(installedWidget.render(80), []);
	const node = layoutRoot[LAYOUT_NODE]();
	assert.equal(node.type, "vstack");
	assert.equal(node.entries.length, 2);
	const bar = node.entries[0].component;
	const rendered = bar.render(80);
	assert.equal(rendered.length >= 1, true);
	// The fake frame node is retained as the second entry.
	const inner = node.entries[1].component[LAYOUT_NODE]();
	assert.equal(inner.type, "vstack");
	assert.equal(inner.entries.length, 1);
	bar.invalidate();

	// Shutdown restores the original layout function and requests a repaint.
	handlers.get("session_shutdown")!({}, harness.ctx);
	assert.equal(layoutRoot[LAYOUT_NODE], originalNode);
	assert.ok(hostRenders > 0);

	// Non-fullscreen, missing root, and shape mismatches fall back to the widget.
	for (const badTui of [
		{ mode: "inline", requestRender: () => {} },
		{ mode: "fullscreen", requestRender: () => {} },
		{ mode: "fullscreen", layoutRoot: { render: () => [] }, requestRender: () => {} },
		{ mode: "fullscreen", layoutRoot: { get [LAYOUT_NODE]() { throw new Error("boom"); } }, requestRender: () => {} },
	]) {
		const fallback = harness.widgets[0]!.factory(badTui, makeTheme());
		assert.equal(typeof fallback.render, "function");
		assert.ok(fallback.render(80).length >= 1);
	}
});

test("non-tui sessions skip footer and widget installation", async () => {
	const { pi, handlers } = makePi();
	register(pi as never);
	const harness = makeCtx({ mode: "print" });
	await handlers.get("session_start")!({ reason: "startup" }, harness.ctx);
	assert.equal(harness.footerFactory(), undefined);
	assert.equal(harness.widgets.length, 0);
});
