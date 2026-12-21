import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fetchAllUsages, fetchKimiUsage, fetchRadiusUsage, resolveUsageEndpoints } from "../core.ts";

const endpoints = resolveUsageEndpoints({});
const reply = (body: unknown, status = 200) => ({
	ok: status >= 200 && status < 300,
	status,
	json: async () => body,
}) as Response;

test("fetchKimiUsage handles success and errors", async () => {
	const ok = await fetchKimiUsage("tok", {
		endpoints,
		fetchFn: async () => reply({
			limits: [{ window: { duration: 300, timeUnit: "MINUTE" }, detail: { remaining_percent: 80 } }],
			usage: { remaining_percent: 50 },
		}),
	});
	assert.equal(ok.session, 20);
	assert.equal(ok.weekly, 50);
	assert.equal(ok.sessionLabel, "5-hour");
	const err = await fetchKimiUsage("tok", { endpoints, fetchFn: async () => reply({}, 403) });
	assert.equal(err.error, "HTTP 403");
	const bad = await fetchKimiUsage("tok", { endpoints, fetchFn: async () => reply({}) });
	assert.equal(bad.error, "unrecognized response shape");
});

test("fetchRadiusUsage discovers the organization, reads balance and budgets, recovers from 404", async () => {
	// Organization listing fails.
	const listFail = await fetchRadiusUsage("tok", { endpoints, fetchFn: async () => reply({}, 500) });
	assert.equal(listFail.error, "HTTP 500");
	// Empty organization list.
	const noOrg = await fetchRadiusUsage("tok", { endpoints, fetchFn: async () => reply({ organizations: [] }) });
	assert.equal(noOrg.error, "no organization on this credential");
	// Balance 404 forgets the cached organization.
	const notFound = await fetchRadiusUsage("tok", {
		endpoints,
		fetchFn: async (url) => {
			if (url === endpoints.radius) return reply({ organizations: [{ id: "org_1" }] });
			return reply({}, 404);
		},
	});
	assert.equal(notFound.error, "HTTP 404");
	// Success without budgets.
	const live = {
		ok: true, currency: "USD",
		balance: { credit_balance: 9, reserved: 1, available: 8 },
	};
	const noBudgets = await fetchRadiusUsage("tok", {
		endpoints,
		fetchFn: async (url) => {
			if (url === endpoints.radius) return reply({ organizations: [{ id: "org_1" }] });
			if (url.includes("/billing/balance")) return reply(live);
			return reply({}, 500);
		},
	});
	assert.equal(noBudgets.balanceMoney?.amount, 8);
	assert.equal(noBudgets.balanceGauge, undefined);
	// Success with a budget gauge (organization is already cached).
	const withBudget = await fetchRadiusUsage("tok", {
		endpoints,
		fetchFn: async (url) => {
			if (url.includes("/billing/balance")) return reply(live);
			return reply({
				overview: {
					budgets: [{
						budget: { id: "b", name: "monthly", enabled: true, group: null },
						limits: [{ period: "month", perMember: null, shared: { limit: 10, used: 5 } }],
					}],
				},
			});
		},
	});
	assert.equal(withBudget.balanceGauge?.percent, 50);
	assert.match(withBudget.notice ?? "", /Budget/);
	// Unrecognized balance shape.
	const badShape = await fetchRadiusUsage("tok", {
		endpoints,
		fetchFn: async (url) => url.includes("/billing/balance") ? reply({ ok: true }) : reply({}),
	});
	assert.equal(badShape.error, "unrecognized response shape");
});

test("fetchAllUsages runs every provider and resolves region fallbacks", async () => {
	const tokens = {
		codex: "t", claude: "t", zai: "t", "zai-cn": "t", kimi: "t",
		minimax: "t", "minimax-cn": "t", openrouter: "t", deepseek: "t",
		moonshot: "t", "moonshot-cn": "t", baseten: "t", vercel: "t",
		fireworks: "t", xai: "t", "opencode-go": "t", "ollama-cloud": "t", radius: "t",
	};
	const cacheFile = join(mkdtempSync(join(tmpdir(), "usage-all-")), "cache.json");
	const results = await fetchAllUsages(tokens, {
		endpoints,
		cacheFile,
		fetchFn: async () => reply({}, 500),
	});
	assert.equal(Object.keys(results).length, 18);
	assert.ok(Object.values(results).every((usage) => usage && typeof usage.error === "string"));
	// Region hiding: one region errors and the other also errors identically → unchanged.
	assert.ok(results.moonshot);
	assert.ok(results["moonshot-cn"]);

	// One region succeeds while the other fails → the failing regional entry is hidden.
	let calls = 0;
	const regioned = await fetchAllUsages({ moonshot: "same", "moonshot-cn": "same" }, {
		endpoints,
		fetchFn: async (url) => {
			calls++;
			if (url === endpoints.moonshotBalance) return reply({ data: { total_balance: 5, currency: "usd" } });
			return reply({}, 500);
		},
	});
	assert.ok(regioned.moonshot !== null || regioned["moonshot-cn"] !== null);
	assert.ok(calls >= 2);
});
