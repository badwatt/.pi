import assert from "node:assert/strict";
import { test } from "node:test";
import {
	fetchFireworksUsage,
	fetchMiniMaxUsage,
	fetchMoonshotBalance,
	fetchVercelCredits,
	fetchXaiUsage,
	fetchZaiUsage,
	resolveUsageEndpoints,
} from "../core.ts";

const endpoints = resolveUsageEndpoints({});
const reply = (body: unknown, status = 200, headers?: { get(name: string): string | null }) => ({
	ok: status >= 200 && status < 300,
	status,
	headers,
	json: async () => body,
}) as Response;

test("fetchMiniMaxUsage walks the endpoint candidates, handles 2062 and credential errors", async () => {
	const minimaxPayload = {
		data: { services: [
			{ window_type: "interval", percent: 20, end_time: "2026-12-11T12:00:00Z" },
			{ window_type: "weekly", percent: 40, end_time: "2026-12-15T00:00:00Z" },
		] },
	};
	const ok = await fetchMiniMaxUsage("tok", "minimax", { endpoints, fetchFn: async () => reply(minimaxPayload) });
	assert.equal(ok.session, 20);
	assert.equal(ok.weekly, 40);
	const cn = await fetchMiniMaxUsage("tok", "minimax-cn", { endpoints, fetchFn: async () => reply(minimaxPayload) });
	assert.equal(cn.sessionLabel, "5-hour");

	// Primary endpoint 2062 (no active Token Plan) then legacy succeeds.
	let calls = 0;
	const fallback = await fetchMiniMaxUsage("tok", "minimax", {
		endpoints,
		fetchFn: async () => {
			calls++;
			return calls === 1 ? reply({ data: { base_resp: { status_code: 2062 } } }) : reply(minimaxPayload);
		},
	});
	assert.equal(fallback.session, 20);
	assert.equal(calls, 2);

	// Only 2062 on every candidate.
	const noPlan = await fetchMiniMaxUsage("tok", "minimax", {
		endpoints,
		fetchFn: async () => reply({ data: { base_resp: { status_code: 2062 } } }),
	});
	assert.equal(noPlan.quotaHidden, true);
	assert.match(noPlan.notice ?? "", /No active Token Plan/);

	// 401 on the first endpoint is remembered even when a later endpoint returns another error.
	const credential = await fetchMiniMaxUsage("tok", "minimax", {
		endpoints,
		fetchFn: async (url) => url === endpoints.minimax ? reply({}, 401) : reply({}, 500),
	});
	assert.equal(credential.error, "HTTP 401");

	// Payload-level error with a message, and unrecognized shape.
	const payloadError = await fetchMiniMaxUsage("tok", "minimax", {
		endpoints,
		fetchFn: async () => reply({ data: { base_resp: { status_code: 1004, status_msg: "bad token" } } }),
	});
	assert.equal(payloadError.error, "API 1004: bad token");
	const shape = await fetchMiniMaxUsage("tok", "minimax", {
		endpoints,
		fetchFn: async () => reply({}),
	});
	assert.equal(shape.error, "unrecognized response shape");

	// Aborted signal stops after the first failure.
	const aborted = new AbortController();
	aborted.abort();
	let seen = 0;
	const cancelled = await fetchMiniMaxUsage("tok", "minimax", {
		endpoints, signal: aborted.signal,
		fetchFn: async () => { seen++; return reply({}, 500); },
	});
	assert.equal(seen, 0);
	assert.equal(cancelled.error, "request cancelled");
});

test("fetchFireworksUsage discovers the account, retries 429, maps billing errors", async () => {
	const accounts = { accounts: [{ name: "accounts/acct_1" }], totalSize: 1 };
	const summary = { lineItems: [{ totalCost: { currencyCode: "usd", units: 2, nanos: 500_000_000 } }] };
	let retries = 0;
	const ok = await fetchFireworksUsage("tok", {
		endpoints,
		nowMs: Date.parse("2026-02-15T00:00:00Z"),
		fetchFn: async (url) => {
			if (url.includes("/accounts?")) {
				retries++;
				return retries === 1 ? reply({}, 429, { get: () => "0" }) : reply(accounts);
			}
			return reply(summary);
		},
	});
	assert.equal(ok.accountSpend?.monthly, 2.5);
	assert.equal(retries, 2);

	// Account discovery errors are prefixed.
	const listError = await fetchFireworksUsage("tok", { endpoints, fetchFn: async () => reply({}, 500) });
	assert.equal(listError.error, "account discovery: HTTP 500");
	// Invalid configured account id.
	const invalidId = await fetchFireworksUsage("tok", {
		endpoints: { ...endpoints, fireworksAccountId: "bad id!" },
		fetchFn: async () => reply(accounts),
	});
	assert.equal(invalidId.error, "invalid PI_FIREWORKS_ACCOUNT_ID");
	// Configured id not in the accessible list.
	const notAccessible = await fetchFireworksUsage("tok", {
		endpoints: { ...endpoints, fireworksAccountId: "acct_2" },
		fetchFn: async () => reply(accounts),
	});
	assert.match(notAccessible.error ?? "", /not accessible/);
	// No accounts.
	const none = await fetchFireworksUsage("tok", { endpoints, fetchFn: async () => reply({ accounts: [] }) });
	assert.equal(none.error, "no accessible Fireworks account");
	// Several accounts without configuration.
	const many = await fetchFireworksUsage("tok", {
		endpoints,
		fetchFn: async () => reply({ accounts: [{ name: "a" }, { name: "b" }], totalSize: 2 }),
	});
	assert.match(many.error ?? "", /multiple Fireworks accounts/);
	// Billing errors and bad shapes.
	const billingError = await fetchFireworksUsage("tok", {
		endpoints,
		fetchFn: async (url) => url.includes("/billing/") ? reply({}, 500) : reply(accounts),
	});
	assert.equal(billingError.error, "billing summary: HTTP 500");
	const badSummary = await fetchFireworksUsage("tok", {
		endpoints,
		fetchFn: async (url) => url.includes("/billing/") ? reply({}) : reply(accounts),
	});
	assert.equal(badSummary.error, "unrecognized billing summary response shape");
	// Retry on 503 then cancelled while sleeping.
	const cancelledRetry = new AbortController();
	let count = 0;
	const retryCancelled = await fetchFireworksUsage("tok", {
		endpoints,
		signal: cancelledRetry.signal,
		fetchFn: async () => {
			count++;
			cancelledRetry.abort();
			return reply({}, 503, { get: () => "5" });
		},
	});
	assert.equal(retryCancelled.error, "account discovery: request cancelled");
	assert.equal(count, 1);
});

test("fetchXaiUsage validates the team key and reports partial billing errors", async () => {
	const base = endpoints.xaiManagementApi;
	const validation = (scope = "SCOPE_TEAM", scopeId = "team_1") => ({ scope, scopeId });
	const prepaid = { total: { val: 1234 } };
	const preview = { coreInvoice: { totalWithCorr: { val: 500 } } };

	const ok = await fetchXaiUsage("tok", {
		endpoints,
		fetchFn: async (url) => {
			if (url.includes("management-keys/validation")) return reply(validation());
			if (url.includes("prepaid/balance")) return reply(prepaid);
			return reply(preview);
		},
	});
	assert.equal(ok.accountBalance?.amount, -12.34);
	assert.equal(ok.accountSpend?.monthly, 5);
	assert.equal(ok.warning, undefined);

	// Validation failure, wrong scope, missing team id.
	assert.match((await fetchXaiUsage("tok", { endpoints, fetchFn: async () => reply({}, 401) })).error ?? "", /key validation: HTTP 401/);
	assert.match((await fetchXaiUsage("tok", { endpoints, fetchFn: async () => reply(validation("SCOPE_USER")) })).error ?? "", /team-scoped/);
	assert.match((await fetchXaiUsage("tok", { endpoints, fetchFn: async () => reply(validation("SCOPE_TEAM", "")) })).error ?? "", /team ID/);
	// teamId fallback field.
	const teamId = await fetchXaiUsage("tok", {
		endpoints,
		fetchFn: async (url) => {
			if (url.includes("validation")) return reply({ scope: "SCOPE_TEAM", teamId: "team_2" });
			if (url.includes("prepaid")) return reply(prepaid);
			return reply(preview);
		},
	});
	assert.equal(teamId.accountBalance?.amount, -12.34);

	// Partial billing failure returns a warning, both failing returns both errors.
	const partial = await fetchXaiUsage("tok", {
		endpoints,
		fetchFn: async (url) => {
			if (url.includes("validation")) return reply(validation());
			if (url.includes("prepaid")) return reply(prepaid);
			return reply({}, 500);
		},
	});
	assert.equal(partial.accountBalance?.amount, -12.34);
	assert.match(partial.warning ?? "", /invoice preview unavailable/);
	const both = await fetchXaiUsage("tok", {
		endpoints,
		fetchFn: async (url) => url.includes("validation") ? reply(validation()) : reply({}, 500),
	});
	assert.match(both.error ?? "", /prepaid balance: HTTP 500; invoice preview: HTTP 500/);
	// Both ok but unrecognized.
	const shape = await fetchXaiUsage("tok", {
		endpoints,
		fetchFn: async (url) => url.includes("validation") ? reply(validation()) : reply({}),
	});
	assert.equal(shape.error, "unrecognized xAI billing response shape");
	assert.ok(base);
});

test("Vercel, Moonshot and Z.ai fetchers map success and errors", async () => {
	// Vercel.
	const vercel = await fetchVercelCredits("tok", {
		endpoints, fetchFn: async () => reply({ balance: 0, total_used: 12.5 }),
	});
	assert.equal(vercel.accountBalance?.amount, 0);
	assert.equal(vercel.accountSpend?.lifetime, 12.5);
	assert.match(vercel.warning ?? "", /Balance exhausted/);
	assert.equal((await fetchVercelCredits("tok", { endpoints, fetchFn: async () => reply({}, 500) })).error, "HTTP 500");
	assert.equal((await fetchVercelCredits("tok", { endpoints, fetchFn: async () => reply({}) })).error, "unrecognized response shape");

	// Moonshot.
	const moonshot = await fetchMoonshotBalance("tok", "moonshot-cn", {
		endpoints,
		fetchFn: async () => reply({ data: { available_balance: 0, cash_balance: 1, voucher_balance: 2 } }),
	});
	assert.equal(moonshot.accountBalance?.unit, "CNY");
	assert.deepEqual(moonshot.accountBalanceDetails?.map((d) => d.label), ["Cash", "Voucher"]);
	assert.match(moonshot.warning ?? "", /Balance exhausted/);
	const usd = await fetchMoonshotBalance("tok", "moonshot", {
		endpoints, fetchFn: async () => reply({ available_balance: 5 }),
	});
	assert.equal(usd.accountBalance?.unit, "USD");
	assert.equal((await fetchMoonshotBalance("tok", "moonshot", { endpoints, fetchFn: async () => reply({}, 500) })).error, "HTTP 500");
	assert.equal((await fetchMoonshotBalance("tok", "moonshot", { endpoints, fetchFn: async () => reply({}) })).error, "unrecognized response shape");

	// Z.ai direct shape and fallback to extractUsageFromPayload.
	const zaiPayload = {
		data: { limits: [
			{ type: "TOKENS_LIMIT", unit: 3, percentage: 10, nextResetTime: Date.now() + 60_000 },
			{ type: "CREDIT_LIMIT", unit: 6, percentage: 20 },
		] },
	};
	const zai = await fetchZaiUsage("tok", "zai", { endpoints, fetchFn: async () => reply(zaiPayload) });
	assert.equal(zai.session, 10);
	assert.equal(zai.weekly, 20);
	const zaiCn = await fetchZaiUsage("tok", "zai-cn", {
		endpoints,
		fetchFn: async () => reply({ session: 5, weekly: 6 }),
	});
	assert.equal(zaiCn.session, 5);
	assert.equal((await fetchZaiUsage("tok", "zai", { endpoints, fetchFn: async () => reply({}, 500) })).error, "HTTP 500");
	assert.equal((await fetchZaiUsage("tok", "zai", { endpoints, fetchFn: async () => reply({}) })).error, "unrecognized response shape");
});
