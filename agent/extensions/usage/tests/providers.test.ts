import assert from "node:assert/strict";
import { test } from "node:test";
import {
	clampPercent,
	colorForPercent,
	detectProvider,
	detectProviderRoute,
	extractBasetenUsageFromPayload,
	extractDeepSeekBalanceFromPayload,
	extractOpenRouterUsageFromPayloads,
	fetchBasetenUsage,
	fetchDeepSeekBalance,
	fetchOpenRouterUsage,
	formatFinancialAmount,
	formatPercent,
	formatQuota,
	isProviderRoute,
	providerToPiProviderId,
	resolveUsageEndpoints,
} from "../core.ts";

const endpoints = resolveUsageEndpoints({});
const reply = (body: unknown, status = 200) => ({
	ok: status >= 200 && status < 300,
	status,
	json: async () => body,
}) as Response;

test("OpenRouter payloads combine credits balance, key spend and limit", () => {
	const usage = extractOpenRouterUsageFromPayloads(
		{ data: { total_credits: 10, total_usage: 2.5 } },
		{ data: { usage_daily: 1, usage_weekly: 3, usage_monthly: 4, usage: 20, limit: 5, limit_remaining: 2 } },
	);
	assert.ok(usage);
	assert.equal(usage.session, 60);
	assert.deepEqual(usage.accountBalance, { amount: 7.5, unit: "USD", label: "Balance" });
	assert.equal(usage.accountSpend?.daily, 1);
	assert.equal(usage.accountSpend?.lifetime, 20);
	assert.deepEqual(usage.sessionQuota, { used: 3, limit: 5, unit: "USD" });
	assert.equal(usage.quotaHidden, false);

	// No usable data → null; no limit hides the quota but keeps the balance.
	assert.equal(extractOpenRouterUsageFromPayloads({}, {}), null);
	const balanceOnly = extractOpenRouterUsageFromPayloads(
		{ totalCredits: 5, totalUsage: 1 },
		{ usageDaily: 0.5 },
	);
	assert.equal(balanceOnly?.quotaHidden, true);
	assert.equal(balanceOnly?.session, 0);
	assert.equal(balanceOnly?.sessionLabel, "Key limit");
	// Limit with zero total is ignored.
	assert.equal(extractOpenRouterUsageFromPayloads({}, { limit: 0, limit_remaining: 1 }), null);
});

test("fetchOpenRouterUsage reports successful usage or combined errors", async () => {
	const good = await fetchOpenRouterUsage("tok", {
		endpoints,
		fetchFn: async (url) => url === endpoints.openRouterCredits
			? reply({ data: { total_credits: 10, total_usage: 1 } })
			: reply({ data: { limit: 10, limit_remaining: 5 } }),
	});
	assert.equal(good.session, 50);

	const bad = await fetchOpenRouterUsage("tok", {
		endpoints,
		fetchFn: async () => reply({}, 500),
	});
	assert.match(bad.error ?? "", /credits: HTTP 500; key: HTTP 500/);

	// One endpoint failing still uses the other's data.
	const partial = await fetchOpenRouterUsage("tok", {
		endpoints,
		fetchFn: async (url) => url === endpoints.openRouterCredits
			? reply({}, 500)
			: reply({ data: { usage_daily: 1 } }),
	});
	assert.equal(partial.accountSpend?.daily, 1);
	// Both ok but unrecognized shapes.
	const unrecognized = await fetchOpenRouterUsage("tok", {
		endpoints,
		fetchFn: async () => reply({}),
	});
	assert.equal(unrecognized.error, "unrecognized response shape");
});

test("DeepSeek balance extraction and fetch", async () => {
	assert.equal(extractDeepSeekBalanceFromPayload({}), null);
	assert.equal(extractDeepSeekBalanceFromPayload({ balance_infos: [{}] }), null);
	const usage = extractDeepSeekBalanceFromPayload({
		is_available: false,
		balance_infos: [
			{ currency: "cny", total_balance: 10, topped_up_balance: 5, granted_balance: 5 },
			{ currency: "usd", totalBalance: 20 },
			{ currency: "eur" },
		],
	});
	assert.equal(usage?.accountBalance?.amount, 10);
	assert.equal(usage?.accountBalance?.unit, "CNY");
	assert.deepEqual(usage?.accountBalanceDetails?.map((d) => d.label), ["Topped up", "Granted", "Total balance"]);
	assert.match(usage?.warning ?? "", /not currently available/);

	const fetched = await fetchDeepSeekBalance("tok", {
		endpoints,
		fetchFn: async () => reply({ balance_infos: [{ currency: "usd", total_balance: 3 }] }),
	});
	assert.equal(fetched.accountBalance?.amount, 3);
	const error = await fetchDeepSeekBalance("tok", { endpoints, fetchFn: async () => reply({}, 401) });
	assert.equal(error.error, "HTTP 401");
	const badShape = await fetchDeepSeekBalance("tok", { endpoints, fetchFn: async () => reply({}) });
	assert.equal(badShape.error, "unrecognized response shape");
});

test("Baseten usage extraction and fetch", async () => {
	assert.equal(extractBasetenUsageFromPayload(null), null);
	assert.equal(extractBasetenUsageFromPayload({}), null);
	const usage = extractBasetenUsageFromPayload({
		dedicated_usage: { credits_used: 1.1 },
		training_usage: { credits_used: "2.2" },
		model_apis_usage: null,
	});
	assert.equal(usage?.accountUsage?.amount, 3.3);
	assert.equal(usage?.accountUsage?.unit, "credits");

	const fetched = await fetchBasetenUsage("tok", {
		endpoints,
		nowMs: Date.parse("2026-02-15T12:00:00Z"),
		fetchFn: async (url) => {
			assert.match(url, /start_date=/);
			return reply({ dedicated_usage: { credits_used: 4 } });
		},
	});
	assert.equal(fetched.accountUsage?.amount, 4);
	const invalid = await fetchBasetenUsage("tok", {
		endpoints: { ...endpoints, basetenUsage: "not a url" },
		fetchFn: async () => reply({}),
	});
	assert.equal(invalid.error, "invalid Baseten usage endpoint");
	const err = await fetchBasetenUsage("tok", { endpoints, fetchFn: async () => reply({}, 500) });
	assert.equal(err.error, "HTTP 500");
	const shape = await fetchBasetenUsage("tok", { endpoints, fetchFn: async () => reply({}) });
	assert.equal(shape.error, "unrecognized response shape");
});

test("provider routing helpers", () => {
	assert.equal(isProviderRoute("codex", undefined), true);
	assert.equal(isProviderRoute("codex", "not a url"), true);
	assert.equal(isProviderRoute("codex", "https://chatgpt.com/v1"), true);
	assert.equal(isProviderRoute("codex", "https://api.openai.com/v1"), false);
	assert.equal(isProviderRoute("codex", "https://example.com"), false);
	assert.equal(detectProvider(null), null);
	assert.equal(detectProvider("codex"), null);
	assert.equal(detectProvider({ provider: "openai-codex" }), "codex");
	assert.deepEqual(detectProviderRoute({ provider: "openai-codex", baseUrl: "https://chatgpt.com" }), { provider: "codex", credential: "provider" });
	// Gateway hosts with an unknown provider route use the model credential.
	const gateway = detectProviderRoute({ provider: "unknown", baseUrl: "https://openrouter.ai/api/v1" });
	assert.deepEqual(gateway, { provider: "openrouter", credential: "model" });
	assert.equal(detectProvider({ provider: "unknown", baseUrl: "https://example.com" }), null);
	assert.equal(providerToPiProviderId("codex"), "openai-codex");
	assert.equal(providerToPiProviderId("xai"), "usage-xai-management");
	assert.equal(providerToPiProviderId("zai-cn"), "zai-coding-cn");
	assert.throws(() => providerToPiProviderId("bogus" as never), /no pi provider id/);
});

test("percent, financial and quota formatting", () => {
	assert.equal(clampPercent(Number.NaN), 0);
	assert.equal(clampPercent(-5), 0);
	assert.equal(clampPercent(150), 100);
	assert.equal(clampPercent(42.6), 43);
	assert.equal(formatPercent(0.2), "<1%");
	assert.equal(formatPercent(0), "0%");
	assert.equal(formatPercent(42), "42%");
	assert.equal(formatFinancialAmount(12, "USD"), "$12.00");
	assert.equal(formatFinancialAmount(12, "credits"), "12 credits");
	assert.equal(formatQuota({ used: 12, limit: 20, unit: "USD" }), "$12.00 / $20.00");
	assert.equal(formatQuota({ used: 12000, limit: 20000, unit: "USD" }, true), "$12K/$20K");
	assert.equal(formatQuota({ used: 12000, limit: 20000, unit: "credits" }, true), "12K credits/20K credits");
	assert.equal(formatQuota({ used: 5, limit: 10 }), "5 / 10");
	assert.equal(formatQuota({ used: 5, limit: 10 }, true), "5/10");
	assert.equal(colorForPercent(95), "error");
	assert.equal(colorForPercent(75), "warning");
	assert.equal(colorForPercent(10), "success");
});
