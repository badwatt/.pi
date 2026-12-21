import assert from "node:assert/strict";
import { test } from "node:test";
import register from "../index.ts";

const makePi = () => {
	const handlers = new Map<string, (event: any, ctx: any) => any>();
	let command: any;
	let provider: any;
	let flag: any;
	const emitted: Array<[string, unknown]> = [];
	const pi = {
		registerProvider: (def: any) => { provider = def; },
		registerFlag: (name: string, def: any) => { flag = { name, def }; },
		on: (name: string, handler: any) => { handlers.set(name, handler); },
		registerCommand: (_name: string, def: any) => { command = def; },
		getFlag: (_name: string) => false,
		events: { on: () => {}, emit: (name: string, data: unknown) => emitted.push([name, data]) },
	};
	return { pi, handlers, getCommand: () => command, getProvider: () => provider, getFlag: () => flag, emitted };
};

test("registers the xAI management provider, usage flag, command and event handlers", async () => {
	const harness = makePi();
	register(harness.pi as never, { env: {}, fetchFn: async () => ({ ok: false, status: 500, json: async () => ({}) }) as never });
	assert.equal(harness.getProvider()?.id, "usage-xai-management");
	assert.deepEqual(harness.getProvider()?.models, []);
	assert.throws(() => harness.getProvider().api.stream(), /Credential-only/);
	assert.throws(() => harness.getProvider().api.streamSimple(), /Credential-only/);
	assert.equal(harness.getFlag()?.name, "usage");
	assert.equal(harness.getFlag()?.def.type, "boolean");
	assert.ok(harness.getCommand());
	assert.ok(harness.handlers.has("session_start"));
	assert.ok(harness.handlers.has("session_shutdown"));
	assert.ok(harness.handlers.has("model_select"));
	assert.ok(harness.handlers.has("message_end"));
	assert.ok(harness.handlers.has("turn_end"));

	const notes: Array<[string, string]> = [];
	const statuses: Array<[string, string | undefined]> = [];
	const ctx = {
		mode: "print",
		hasUI: false,
		model: { provider: "openai-codex", id: "gpt-5", baseUrl: "https://chatgpt.com" },
		sessionManager: { getBranch: () => [], getSessionId: () => "s1" },
		ui: {
			notify: (text: string, level?: string) => notes.push([text, level ?? "info"]),
			setStatus: (key: string, value: string | undefined) => statuses.push([key, value]),
			theme: { fg: (_c: string, t: string) => t },
		},
	};
	await harness.handlers.get("session_start")!({}, ctx);
	await harness.handlers.get("model_select")!({ model: ctx.model }, ctx);
	await harness.handlers.get("message_end")!({ message: { role: "assistant", provider: "openai-codex", model: "gpt-5" } }, ctx);
	await harness.handlers.get("message_end")!({ message: { role: "user" } }, ctx);
	await harness.handlers.get("message_end")!({ message: { role: "assistant" } }, ctx);
	await harness.handlers.get("turn_end")!({}, ctx);
	harness.handlers.get("session_shutdown")!({}, ctx);
	// Non-TUI command: warns when there is a UI, silent otherwise.
	await harness.getCommand().handler("", ctx);
	await harness.getCommand().handler("", { ...ctx, hasUI: true });
	assert.equal(notes.length, 1);
	assert.match(notes[0]![0], /interactive mode/);
	// The events listener for the router is optional; nothing emitted without a fetch.
	assert.equal(Array.isArray(harness.emitted), true);
});

test("session_start with the usage flag prints one-line JSON for the active provider", async () => {
	const harness = makePi();
	(harness.pi as any).getFlag = () => true;
	register(harness.pi as never, {
		env: {},
		fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ rate_limit: { primary_window: { used_percent: 12 } } }) }) as never,
	});
	const logged: string[] = [];
	const origLog = console.log;
	console.log = (...args: unknown[]) => { logged.push(args.join(" ")); };
	let shutdown = 0;
	const ctx = {
		mode: "print",
		hasUI: false,
		model: { provider: "openai-codex", id: "gpt-5" },
		sessionManager: { getBranch: () => [], getSessionId: () => "s1" },
		modelRegistry: {
			getProvider: (id: string) => id === "openai-codex" ? {} : undefined,
			getProviderAuthStatus: () => ({ configured: true }),
			getProviderAuth: async () => ({ source: "API key", auth: { apiKey: "tok" } }),
		},
		ui: { notify: () => {}, setStatus: () => {}, theme: { fg: (_c: string, t: string) => t } },
		shutdown: () => { shutdown++; },
	};
	try {
		await harness.handlers.get("session_start")!({}, ctx);
	} finally {
		console.log = origLog;
	}
	assert.equal(shutdown, 1);
	assert.equal(logged.length, 1);
	const parsed = JSON.parse(logged[0]!);
	assert.equal(parsed.extension, "usage");
	assert.equal(parsed.provider, "codex");
	assert.equal(parsed.status, "ok");
	assert.equal(parsed.session, 12);

	// Unsupported provider prints status unsupported.
	logged.length = 0;
	shutdown = 0;
	const other = { ...ctx, model: { provider: "unknown-provider", id: "m" } };
	console.log = (...args: unknown[]) => { logged.push(args.join(" ")); };
	try {
		await harness.handlers.get("session_start")!({}, other);
	} finally {
		console.log = origLog;
	}
	const unsupported = JSON.parse(logged[0]!);
	assert.equal(unsupported.status, "unsupported");
	assert.equal(shutdown, 1);
});

test("tui session polls the active provider and paints its status", async () => {
	const harness = makePi();
	register(harness.pi as never, {
		env: {},
		fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ rate_limit: { primary_window: { used_percent: 12 }, secondary_window: { used_percent: 30 } } }) }) as never,
	});
	const statuses: Array<[string, string | undefined]> = [];
	const theme = {
		fg: (_c: string, t: string) => t,
		bg: (_c: string, t: string) => t,
		bold: (t: string) => t,
		getThinkingBorderColor: () => (t: string) => t,
	};
	const ctx = {
		mode: "tui",
		hasUI: true,
		model: { provider: "openai-codex", id: "gpt-5" },
		sessionManager: { getBranch: () => [], getSessionId: () => "s1" },
		modelRegistry: {
			getProvider: (id: string) => id === "openai-codex" ? {} : undefined,
			getProviderAuthStatus: () => ({ configured: true }),
			getProviderAuth: async () => ({ source: "API key", auth: { apiKey: "tok" } }),
		},
		ui: {
			notify: () => {},
			setStatus: (key: string, value: string | undefined) => statuses.push([key, value]),
			theme,
			custom: async () => undefined,
		},
		getContextUsage: () => ({ percent: 10, tokens: 1 }),
	};
	await harness.handlers.get("session_start")!({}, ctx);
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.ok(statuses.some(([key, value]) => key === "usage" && typeof value === "string" && value.includes("12%")));
	harness.handlers.get("session_shutdown")!({}, ctx);
	assert.equal(statuses.at(-1)?.[1], undefined);
});

test("the /usage command opens the selector and renders it", async () => {
	const harness = makePi();
	register(harness.pi as never, { env: {}, fetchFn: async () => ({ ok: true, status: 200, json: async () => ({}) }) as never });
	const theme = {
		fg: (_c: string, t: string) => t,
		bg: (_c: string, t: string) => t,
		bold: (t: string) => t,
	};
	let component: any;
	const tui = { terminal: { rows: 40, columns: 120 }, requestRender: () => {} };
	const ctx = {
		mode: "tui",
		hasUI: true,
		model: { provider: "openai-codex", id: "gpt-5" },
		sessionManager: { getBranch: () => [], getSessionId: () => "s1" },
		modelRegistry: {
			getProvider: (id: string) => id === "openai-codex" ? {} : undefined,
			getProviderAuthStatus: () => ({ configured: true }),
			getProviderAuth: async () => ({ source: "API key", auth: { apiKey: "tok" } }),
		},
		ui: {
			notify: () => {}, setStatus: () => {}, theme,
			custom: async (factory: any) => {
				component = factory(tui, theme, { matches: () => false }, () => {});
				return undefined;
			},
		},
	};
	await harness.getCommand().handler("", ctx);
	assert.ok(component);
	const lines = component.render(120);
	assert.ok(Array.isArray(lines));
});
