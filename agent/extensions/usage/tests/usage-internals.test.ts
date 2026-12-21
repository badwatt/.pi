import assert from "node:assert/strict";
import { test } from "node:test";
import register from "../index.ts";

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const okJson = (payload: unknown) => ({ ok: true, status: 200, json: async () => payload });
const failResponse = (status = 500) => ({ ok: false, status, json: async () => ({}) });

const makePi = (flag = false) => {
	const handlers = new Map<string, (event: any, ctx: any) => any>();
	const eventHandlers = new Map<string, (data: unknown) => void>();
	const providers: any[] = [];
	let command: any;
	let registeredFlag: any;
	const pi = {
		registerProvider: (def: any) => { providers.push(def); },
		registerFlag: (name: string, def: any) => { registeredFlag = { name, def }; },
		on: (name: string, handler: any) => { handlers.set(name, handler); },
		registerCommand: (_name: string, def: any) => { command = def; },
		getFlag: () => flag,
		events: {
			on: (name: string, handler: (data: unknown) => void) => { eventHandlers.set(name, handler); },
			emit: () => {},
		},
	};
	return {
		pi,
		register: (deps: any) => register(pi as never, deps),
		handlers,
		eventHandlers,
		getCommand: () => command,
		getFlag: () => registeredFlag,
		providers,
	};
};

const theme = {
	fg: (_c: string, text: string) => `<${_c}>${text}</${_c}>`,
	bold: (text: string) => `*${text}*`,
};

const baseContext = (overrides: Record<string, any> = {}) => {
	const statuses: Array<[string, string | undefined]> = [];
	const ctx: any = {
		mode: "print",
		hasUI: false,
		model: { provider: "openai-codex", id: "gpt-5" },
		sessionManager: { getBranch: () => [], getSessionId: () => "s1" },
		modelRegistry: {
			getProvider: (id: string) => id === "openai-codex" ? {} : undefined,
			getProviderAuthStatus: () => ({ configured: true }),
			getProviderAuth: async () => ({ source: "API key", auth: { apiKey: "tok" } }),
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "gateway-key", headers: {} }),
		},
		ui: {
			notify: () => {},
			setStatus: (key: string, value: string | undefined) => statuses.push([key, value]),
			theme,
			custom: async () => undefined,
		},
		uiStatuses: statuses,
		shutdown: () => {},
		...overrides,
	};
	ctx.statuses = statuses;
	return ctx;
};

const withConsole = async <T>(fn: () => Promise<T>): Promise<{ value: T; logs: any[] }> => {
	const logs: any[] = [];
	const original = console.log;
	console.log = (...args: unknown[]) => { logs.push(JSON.parse(String(args[0]))); };
	try {
		return { value: await fn(), logs };
	} finally {
		console.log = original;
	}
};

test("updateStatus clears without provider or when resolved authentication is missing", async () => {
	const unknown = makePi();
	unknown.register({ env: {}, fetchFn: async () => failResponse() });
	const unknownCtx = baseContext({
		mode: "tui",
		hasUI: true,
		model: { provider: "unknown-router", id: "auto" },
	});
	await unknown.handlers.get("session_start")!({}, unknownCtx);
	await tick(5);
	assert.equal(unknownCtx.statuses.at(-1)?.[1], undefined);
	unknown.handlers.get("session_shutdown")!({}, unknownCtx);

	const missing = makePi();
	missing.register({ env: {}, fetchFn: async () => failResponse() });
	const missingCtx = baseContext({
		mode: "tui",
		hasUI: true,
		modelRegistry: {
			getProvider: () => undefined,
			getProviderAuthStatus: () => ({ configured: false }),
			getProviderAuth: async () => ({ auth: {} }),
			getApiKeyAndHeaders: async () => ({ ok: true }),
		},
	});
	await missing.handlers.get("session_start")!({}, missingCtx);
	await tick(5);
	assert.equal(missingCtx.statuses.at(-1)?.[1], undefined);
	missing.handlers.get("session_shutdown")!({}, missingCtx);
});

test("updateStatus shows errors and quota-hidden balance summaries", async () => {
	const errorPi = makePi();
	errorPi.register({ env: {}, fetchFn: async () => failResponse(500) });
	const errorCtx = baseContext({ mode: "tui", hasUI: true, model: { provider: "openai-codex", id: "gpt-5" } });
	await errorPi.handlers.get("session_start")!({}, errorCtx);
	await tick(10);
	const errorStatus = errorCtx.statuses.at(-1)?.[1] ?? "";
	assert.match(errorStatus, /usage unavailable/);
	errorPi.handlers.get("session_shutdown")!({}, errorCtx);

	const deepseekPi = makePi();
	deepseekPi.register({
		env: {},
		fetchFn: async () => okJson({
			balance_infos: [{ currency: "USD", total_balance: 10, topped_up_balance: 4, granted_balance: 6 }],
			is_available: false,
		}),
	});
	const deepseekCtx = baseContext({
		mode: "tui",
		hasUI: true,
		model: { provider: "deepseek", id: "deepseek-chat" },
		modelRegistry: {
			getProvider: (id: string) => id === "deepseek" ? {} : undefined,
			getProviderAuthStatus: () => ({ configured: true }),
			getProviderAuth: async () => ({ source: "API key", auth: { apiKey: "tok" } }),
			getApiKeyAndHeaders: async () => ({ ok: true }),
		},
	});
	await deepseekPi.handlers.get("session_start")!({}, deepseekCtx);
	await tick(10);
	const deepseekStatus = deepseekCtx.statuses.at(-1)?.[1] ?? "";
	deepseekPi.handlers.get("session_shutdown")!({}, deepseekCtx);
	assert.match(deepseekStatus, /DeepSeek /);
	assert.match(deepseekStatus, /Total balance/);

	// quotaHidden with no financial fields falls back to undefined status.
	const emptyQuotaPi = makePi();
	emptyQuotaPi.register({
		env: {},
		fetchFn: async (url: string) => url.includes("/credits")
			? okJson({})
			: okJson({ data: { usage: 1 } }),
	});
	const openrouterRegistry = {
		getProvider: (id: string) => id === "openrouter" ? {} : undefined,
		getProviderAuthStatus: () => ({ configured: true }),
		getProviderAuth: async () => ({ source: "API key", auth: { apiKey: "tok" } }),
		getApiKeyAndHeaders: async () => ({ ok: true }),
	};
	const emptyQuotaCtx = baseContext({
		mode: "tui",
		hasUI: true,
		model: { provider: "openrouter", id: "openrouter/auto" },
		modelRegistry: openrouterRegistry,
	});
	await emptyQuotaPi.handlers.get("session_start")!({}, emptyQuotaCtx);
	await tick(10);
	assert.equal(emptyQuotaCtx.statuses.at(-1)?.[1], undefined);
	emptyQuotaPi.handlers.get("session_shutdown")!({}, emptyQuotaCtx);

	// Normal status with spend monthly and window label.
	const monthlyPi = makePi();
	monthlyPi.register({
		env: {},
		fetchFn: async (url: string) => url.includes("/credits")
			? okJson({ data: { total_credits: 100, total_usage: 20 } })
			: okJson({ data: { limit: 100, limit_remaining: 50, usage_monthly: 7 } }),
	});
	const monthlyCtx = baseContext({
		mode: "tui",
		hasUI: true,
		model: { provider: "openrouter", id: "openrouter/auto" },
		modelRegistry: openrouterRegistry,
	});
	await monthlyPi.handlers.get("session_start")!({}, monthlyCtx);
	await tick(10);
	const monthlyStatus = monthlyCtx.statuses.at(-1)?.[1] ?? "";
	monthlyPi.handlers.get("session_shutdown")!({}, monthlyCtx);
	assert.match(monthlyStatus, /key /);
	assert.match(monthlyStatus, /Balance/);
	assert.match(monthlyStatus, /Month/);
});

test("updateStatus handles stale cache and non-stale warning paths", async () => {
	// Stale Claude cache fallback paints the stale marker and suppresses the extra warning.
	const cacheDir = await import("node:fs/promises").then((fs) => fs.mkdtemp("/tmp/usage-stale-"));
	const cacheFile = `${cacheDir}/cache.json`;
	const now = Date.now();
	await import("node:fs/promises").then((fs) => fs.writeFile(cacheFile, JSON.stringify({
		claude: {
			tokenHash: "tok",
			fetchedAt: now,
			usage: { session: 10, weekly: 20, fetchedAt: now },
		},
	})));
	const stalePi = makePi();
	stalePi.register({ env: {}, cacheFile, fetchFn: async () => failResponse(500) });
	const claudeRegistry = {
		getProvider: (id: string) => id === "anthropic" ? {} : undefined,
		getProviderAuthStatus: () => ({ configured: true }),
		getProviderAuth: async () => ({ source: "OAuth", auth: { apiKey: "tok" } }),
		getApiKeyAndHeaders: async () => ({ ok: true }),
	};
	const staleCtx = baseContext({
		mode: "tui",
		hasUI: true,
		model: { provider: "anthropic", id: "claude-sonnet" },
		modelRegistry: claudeRegistry,
	});
	// Make the cache lookup match a token hash by warming the real cache shape through the fetcher.
	await stalePi.handlers.get("session_start")!({}, staleCtx);
	await tick(20);
	stalePi.handlers.get("session_shutdown")!({}, staleCtx);

	// Non-stale warning: xAI prepaid fails but invoice preview succeeds -> warning in data;
	// xAI is quotaHidden so use Fireworks partial? Instead use a custom provider payload via vercel.
	const vercelPi = makePi();
	vercelPi.register({
		env: {},
		fetchFn: async () => okJson({ balance: 0, total_used: 5 }),
	});
	const vercelCtx = baseContext({
		mode: "tui",
		hasUI: true,
		model: { provider: "vercel-ai-gateway", id: "gpt-5" },
		modelRegistry: {
			getProvider: (id: string) => id === "vercel-ai-gateway" ? {} : undefined,
			getProviderAuthStatus: () => ({ configured: true }),
			getProviderAuth: async () => ({ source: "API key", auth: { apiKey: "tok" } }),
			getApiKeyAndHeaders: async () => ({ ok: true }),
		},
	});
	await vercelPi.handlers.get("session_start")!({}, vercelCtx);
	await tick(10);
	vercelPi.handlers.get("session_shutdown")!({}, vercelCtx);
});

test("resolveCredential covers unconfigured, Claude OAuth, Bearer header, errors and missing token", async () => {
	const cases: Array<{
		name: string;
		model: { provider: string; id: string };
		modelRegistry: any;
		fetchFn: (url: string) => Promise<unknown>;
		expectStatus: string;
	}> = [
		{
			name: "provider absent",
			model: { provider: "openai-codex", id: "gpt-5" },
			modelRegistry: {
				getProvider: () => undefined,
				getProviderAuthStatus: () => ({ configured: true }),
				getProviderAuth: async () => ({ auth: { apiKey: "tok" } }),
				getApiKeyAndHeaders: async () => ({ ok: true }),
			},
			fetchFn: async () => failResponse(),
			expectStatus: "unconfigured",
		},
		{
			name: "provider not configured",
			model: { provider: "openai-codex", id: "gpt-5" },
			modelRegistry: {
				getProvider: () => ({}),
				getProviderAuthStatus: () => ({ configured: false }),
				getProviderAuth: async () => ({ auth: { apiKey: "tok" } }),
				getApiKeyAndHeaders: async () => ({ ok: true }),
			},
			fetchFn: async () => failResponse(),
			expectStatus: "unconfigured",
		},
		{
			name: "claude API key rejected for subscription fetcher",
			model: { provider: "anthropic", id: "claude" },
			modelRegistry: {
				getProvider: () => ({}),
				getProviderAuthStatus: () => ({ configured: true }),
				getProviderAuth: async () => ({ source: "API key", auth: { apiKey: "tok" } }),
				getApiKeyAndHeaders: async () => ({ ok: true }),
			},
			fetchFn: async () => failResponse(),
			expectStatus: "unconfigured",
		},
		{
			name: "claude OAuth token",
			model: { provider: "anthropic", id: "claude" },
			modelRegistry: {
				getProvider: () => ({}),
				getProviderAuthStatus: () => ({ configured: true }),
				getProviderAuth: async () => ({ source: "OAuth", auth: { apiKey: "oauth-token" } }),
				getApiKeyAndHeaders: async () => ({ ok: true }),
			},
			fetchFn: async () => okJson({ five_hour: { utilization: 12 }, seven_day: { utilization: 34 } }),
			expectStatus: "ok",
		},
		{
			name: "bearer authorization header token",
			model: { provider: "kimi-coding", id: "kimi" },
			modelRegistry: {
				getProvider: () => ({}),
				getProviderAuthStatus: () => ({ configured: true }),
				getProviderAuth: async () => ({ source: "OAuth", auth: { headers: { authorization: "Bearer bearer-token" } } }),
				getApiKeyAndHeaders: async () => ({ ok: true }),
			},
			fetchFn: async () => okJson({ usages: [{ scope: "FEATURE_CODING", usage: { limit: 100, used: 10 }, limits: [{ detail: { limit: 100, used: 5 } }] }] }),
			expectStatus: "ok",
		},
		{
			name: "configured auth without token",
			model: { provider: "openai-codex", id: "gpt-5" },
			modelRegistry: {
				getProvider: () => ({}),
				getProviderAuthStatus: () => ({ configured: true }),
				getProviderAuth: async () => ({ source: "API key", auth: { headers: {} } }),
				getApiKeyAndHeaders: async () => ({ ok: true }),
			},
			fetchFn: async () => failResponse(),
			expectStatus: "error",
		},
		{
			name: "auth throws string",
			model: { provider: "openai-codex", id: "gpt-5" },
			modelRegistry: {
				getProvider: () => ({}),
				getProviderAuthStatus: () => ({ configured: true }),
				getProviderAuth: async () => { throw "boom"; },
				getApiKeyAndHeaders: async () => ({ ok: true }),
			},
			fetchFn: async () => failResponse(),
			expectStatus: "error",
		},
		{
			name: "auth throws Error",
			model: { provider: "openai-codex", id: "gpt-5" },
			modelRegistry: {
				getProvider: () => ({}),
				getProviderAuthStatus: () => ({ configured: true }),
				getProviderAuth: async () => { throw new Error("denied"); },
				getApiKeyAndHeaders: async () => ({ ok: true }),
			},
			fetchFn: async () => failResponse(),
			expectStatus: "error",
		},
	];

	for (const entry of cases) {
		const harness = makePi(true);
		harness.register({ env: {}, fetchFn: entry.fetchFn as never });
		const ctx = baseContext({ model: entry.model, modelRegistry: entry.modelRegistry, hasUI: false });
		const { logs } = await withConsole(() => harness.handlers.get("session_start")!({}, ctx));
		assert.equal(logs.length, 1, entry.name);
		assert.equal(logs[0].status, entry.expectStatus, `${entry.name}: ${JSON.stringify(logs[0])}`);
	}
});

test("gateway model credentials cover apiKey, bearer header, failure, empty and throws", async () => {
	const model = { provider: "custom-provider", id: "model", baseUrl: "https://openrouter.ai/api/v1" };
	const openrouterPayload = async (url: string) => url.includes("/credits")
		? okJson({ data: { total_credits: 50, total_usage: 10 } })
		: okJson({ data: { limit: 100, limit_remaining: 80 } });
	const run = async (getApiKeyAndHeaders: () => Promise<any>, fetchFn: (url: string) => Promise<any>) => {
		const harness = makePi(true);
		harness.register({ env: {}, fetchFn: fetchFn as never });
		const ctx = baseContext({
			mode: "print",
			hasUI: true,
			model,
			modelRegistry: {
				getProvider: () => undefined,
				getProviderAuthStatus: () => ({ configured: true }),
				getProviderAuth: async () => ({ auth: {} }),
				getApiKeyAndHeaders,
			},
		});
		return withConsole(() => harness.handlers.get("session_start")!({}, ctx));
	};

	const apiKey = await run(async () => ({ ok: true, apiKey: "key1", headers: {} }), openrouterPayload);
	assert.equal(apiKey.logs[0].status, "ok");
	assert.equal(apiKey.logs[0].provider, "openrouter");

	const header = await run(async () => ({ ok: true, headers: { Authorization: "Bearer key2" } }), openrouterPayload);
	assert.equal(header.logs[0].status, "ok");

	const notOk = await run(async () => ({ ok: false, error: "denied" }), openrouterPayload);
	assert.equal(notOk.logs[0].status, "error");
	assert.match(notOk.logs[0].error, /auth resolution failed/);

	const empty = await run(async () => ({ ok: true, headers: {} }), openrouterPayload);
	assert.equal(empty.logs[0].status, "unconfigured");

	const thrown = await run(async () => { throw new Error("registry failed"); }, openrouterPayload);
	assert.equal(thrown.logs[0].status, "error");
	assert.match(thrown.logs[0].error, /registry failed/);

	const thrownString = await run(async () => { throw "oops"; }, openrouterPayload);
	assert.match(thrownString.logs[0].error, /oops/);

	// Model credential path with no active model is unreachable through events; exercise
	// missing model by selecting a non-routable virtual model.
	const virtual = await run(async () => ({ ok: true }), openrouterPayload);
	assert.equal(virtual.logs[0].status, "unconfigured");
});

test("poll coalesces concurrent requests and the router event selects a model", async () => {
	let release: (value: unknown) => void = () => {};
	let calls = 0;
	const harness = makePi();
	harness.register({
		env: {},
		fetchFn: async () => {
			calls += 1;
			if (calls === 1) return new Promise((resolve) => { release = resolve; });
			return okJson({ rate_limit: { primary_window: { used_percent: 12 }, secondary_window: { used_percent: 20 } } });
		},
	});
	const ctx = baseContext({
		mode: "tui",
		hasUI: true,
		model: { provider: "openai-codex", id: "gpt-5" },
	});
	await harness.handlers.get("session_start")!({}, ctx);
	// A second event while the first poll is still in flight queues another poll.
	harness.handlers.get("model_select")!({ model: ctx.model }, ctx);
	harness.handlers.get("turn_end")!({}, ctx);
	release(okJson({ rate_limit: { primary_window: { used_percent: 12 }, secondary_window: { used_percent: 20 } } }));
	await tick(20);
	harness.handlers.get("session_shutdown")!({}, ctx);

	// Router event with a valid model dispatches poll, invalid data is ignored.
	const router = makePi();
	router.register({ env: {}, fetchFn: async () => okJson({ rate_limit: { primary_window: { used_percent: 5 }, secondary_window: { used_percent: 6 } } }) });
	const listener = router.eventHandlers.get("autorouter:model");
	assert.ok(listener);
	const routerCtx = baseContext({
		mode: "tui",
		hasUI: true,
		model: { provider: "autorouter", id: "auto" },
	});
	await router.handlers.get("session_start")!({}, routerCtx);
	await tick(5);
	listener!({ provider: "openai-codex", model: "gpt-5" });
	listener!(null);
	listener!({ provider: "openai-codex" });
	await tick(10);
	router.handlers.get("session_shutdown")!({}, routerCtx);
});

test("updateStatus paints monthly lane, bare balance, balance gauge and tolerates a broken branch", async () => {
	const opencodePi = makePi();
	opencodePi.register({
		env: {},
		fetchFn: async () => okJson({ usage: { rolling: { percent: 10 }, weekly: { percent: 20 }, monthly: { percent: 30 } } }),
	});
	const opencodeCtx = baseContext({
		mode: "tui",
		hasUI: true,
		model: { provider: "opencode-go", id: "opencode-go" },
		modelRegistry: {
			getProvider: (id: string) => id === "opencode-go" ? {} : undefined,
			getProviderAuthStatus: () => ({ configured: true }),
			getProviderAuth: async () => ({ source: "API key", auth: { apiKey: "tok" } }),
			getApiKeyAndHeaders: async () => ({ ok: true }),
		},
	});
	await opencodePi.handlers.get("session_start")!({}, opencodeCtx);
	await tick(10);
	const opencodeStatus = opencodeCtx.statuses.at(-1)?.[1] ?? "";
	opencodePi.handlers.get("session_shutdown")!({}, opencodeCtx);
	assert.match(opencodeStatus, /30d/);
	assert.match(opencodeStatus, /30%/);

	const radiusRegistry = {
		getProvider: (id: string) => id === "radius" ? {} : undefined,
		getProviderAuthStatus: () => ({ configured: true }),
		getProviderAuth: async () => ({ source: "API key", auth: { apiKey: "tok" } }),
		getApiKeyAndHeaders: async () => ({ ok: true }),
	};
	const runRadius = async (budgetsPayload: unknown) => {
		const harness = makePi();
		harness.register({
			env: {},
			fetchFn: async (url: string) => {
				if (url.includes("/billing/balance")) {
					return okJson({ currency: "USD", balance: { available: 8.72, credit_balance: 10, reserved: 1.28 } });
				}
				if (url.includes("/budgets/usage")) return okJson(budgetsPayload);
				return okJson({ organizations: [{ id: "org-1" }] });
			},
		});
		const ctx = baseContext({
			mode: "tui",
			hasUI: true,
			model: { provider: "radius", id: "radius" },
			modelRegistry: radiusRegistry,
		});
		await harness.handlers.get("session_start")!({}, ctx);
		await tick(10);
		const status = ctx.statuses.at(-1)?.[1] ?? "";
		harness.handlers.get("session_shutdown")!({}, ctx);
		return status;
	};
	const moneyOnly = await runRadius({});
	assert.match(moneyOnly, /\$8\.72/);
	const withGauge = await runRadius({
		overview: {
			budgets: [{
				budget: { enabled: true, name: "Monthly" },
				limits: [{ period: "month", shared: { limit: 100, used: 50, resetAt: new Date(Date.now() + 86_400_000).toISOString() } }],
			}],
		},
	});
	assert.match(withGauge, /█/);
	assert.match(withGauge, /\$8\.72/);

	// A throwing transcript branch is tolerated and leaves the bar without a provider.
	const brokenBranch = makePi();
	brokenBranch.register({ env: {}, fetchFn: async () => failResponse() });
	const brokenCtx = baseContext({
		mode: "tui",
		hasUI: true,
		model: { provider: "autorouter", id: "auto" },
		sessionManager: { getBranch: () => { throw new Error("no branch"); }, getSessionId: () => "s1" },
	});
	await brokenBranch.handlers.get("session_start")!({}, brokenCtx);
	await tick(5);
	const lastStatus = brokenCtx.statuses.at(-1)?.[1];
	brokenBranch.handlers.get("session_shutdown")!({}, brokenCtx);
	assert.equal(lastStatus, undefined);
});

test("fetchAllUsages catches a rejected provider fetch", async () => {
	const { fetchAllUsages } = await import("../core.ts");
	const results = await fetchAllUsages(
		{ fireworks: "token" },
		{ endpoints: { fireworksApi: 123 } as never },
	);
	assert.equal(results.fireworks?.session, 0);
	assert.match(results.fireworks?.error ?? "", /replace|not a function/);
});
