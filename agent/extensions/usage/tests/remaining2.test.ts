import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	compactMoney,
	extractFireworksSpendFromPayload,
	extractKimiUsageFromPayload,
	extractMiniMaxUsageFromPayload,
	extractRadiusBalance,
	fetchAllUsages,
	fetchClaudeUsageWithFallback,
	fetchFireworksUsage,
	resolveUsageEndpoints,
} from "../core.ts";

const endpoints = resolveUsageEndpoints({});
const reply = (body: unknown, status = 200) => ({
	ok: status >= 200 && status < 300,
	status,
	json: async () => body,
}) as Response;

test("Kimi extractor reads used/total and remaining counts", () => {
	const usage = extractKimiUsageFromPayload({
		limits: [{ window: { duration: 300, timeUnit: "MINUTE" }, detail: { limit: 10, remaining: 8 } }],
		usage: { limit: 10, used: 4 },
	}, 0);
	assert.equal(usage?.session, 20);
	assert.equal(usage?.weekly, 40);
	// Invalid total and no counts → null.
	assert.equal(extractKimiUsageFromPayload({
		limits: [{ window: { duration: 300, timeUnit: "MINUTE" }, detail: { limit: 0, used: 2 } }],
		usage: { limit: 10, used: 4 },
	}), null);
	assert.equal(extractKimiUsageFromPayload({
		limits: [{ window: { duration: 300, timeUnit: "MINUTE" }, detail: { limit: 10 } }],
		usage: { limit: 10, used: 4 },
	}), null);
});

test("MiniMax model_remains windows and reset formats", () => {
	const now = Date.parse("2026-01-01T00:00:00Z");
	const usage = extractMiniMaxUsageFromPayload({
		data: {
			model_remains: [
				null,
				{
					current_interval_remaining_percent: 70,
					current_interval_total_count: 10,
					current_interval_usage_count: 3,
					current_interval_remains_time: 60_000,
					current_weekly_remaining_percent: 80,
					weekly_remains_time: 3_600_000,
					current_weekly_status: 3,
				},
				{
					current_interval_status: 3,
					current_interval_remaining_percent: 100,
					current_interval_total_count: 0,
					current_interval_usage_count: 0,
					current_weekly_status: 3,
					current_weekly_remaining_percent: 100,
					current_weekly_total_count: 0,
					current_weekly_usage_count: 0,
				},
			],
		},
	}, now);
	// model_remains path: session 30% (remaining 0.7 → 30), weekly 20% (remaining 80).
	assert.equal(usage?.session, 30);
	assert.equal(usage?.weekly, 20);
});

test("MiniMax iso/remains reset paths via services", () => {
	const usage = extractMiniMaxUsageFromPayload({
		data: { services: [
			{ window_type: "interval", percent: 10, end_time: 1_700_000_000 },
			{ window_type: "weekly", percent: 20, remains_time: 1000 },
		] },
	}, 0);
	assert.ok(usage);
	assert.equal(usage.session, 10);
	assert.equal(usage.weekly, 20);
});

test("compactMoney handles unknown ISO codes", () => {
	const usage = extractRadiusBalance({ ok: true, currency: "ZZZ", balance: { credit_balance: 5, reserved: 0, available: 5 } });
	assert.ok(usage);
	assert.match(usage.notice ?? "", /^Credit 5\.00 ZZZ|Credit 5\.00/);
});

test("Fireworks extractor rejects invalid money and configured id path works", async () => {
	assert.equal(extractFireworksSpendFromPayload({ lineItems: [{ totalCost: { currencyCode: "USD", units: "bad" } }] }), null);
	assert.equal(extractFireworksSpendFromPayload({ lineItems: [{ totalCost: { currencyCode: "", units: 1 } }] }), null);
	assert.equal(extractFireworksSpendFromPayload({ lineItems: [{ totalCost: { currencyCode: "USD", nanos: 1_500_000_000 } }] }), null);
	assert.equal(extractFireworksSpendFromPayload({ lineItems: [{ totalCost: { currencyCode: "USD", units: 1 } }, { totalCost: { currencyCode: "EUR", units: 1 } }] }), null);

	const accounts = { accounts: [{ name: "accounts/acct_1" }], totalSize: 1 };
	const summary = { lineItems: [{ totalCost: { currencyCode: "USD", units: 1 } }] };
	const ok = await fetchFireworksUsage("tok", {
		endpoints: { ...endpoints, fireworksAccountId: "acct_1" },
		fetchFn: async (url) => url.includes("/billing/") ? reply(summary) : reply(accounts),
	});
	assert.equal(ok.accountSpend?.monthly, 1);
});

test("Claude lock: stale lock is replaced; fresh lock + abort returns cancelled", async () => {
	const dir = mkdtempSync(join(tmpdir(), "usage-lock-"));
	const cacheFile = join(dir, "cache.json");
	const lockFile = `${cacheFile}.claude.lock`;
	writeFileSync(lockFile, "{}");
	const old = new Date(Date.now() - 60_000);
	utimesSync(lockFile, old, old);
	const ok = await fetchClaudeUsageWithFallback("tok", {
		cacheFile,
		fetchFn: async () => reply({ five_hour: { utilization: 10 }, seven_day: { utilization: 20 } }),
	});
	assert.equal(ok.session, 10);

	// Fresh lock held: abort while waiting for it.
	const cache2 = join(dir, "cache2.json");
	writeFileSync(`${cache2}.claude.lock`, "{}");
	const controller = new AbortController();
	setTimeout(() => controller.abort(), 50);
	const cancelled = await fetchClaudeUsageWithFallback("tok", {
		cacheFile: cache2, signal: controller.signal,
		fetchFn: async () => reply({ five_hour: { utilization: 10 } }),
	});
	assert.equal(cancelled.error, "request cancelled");

	// Fresh lock held, waited outcome found in cache? Cache with cooldown error.
	const cache3 = join(dir, "cache3.json");
	writeFileSync(cache3, JSON.stringify({ version: 1, claude: { cooldownUntil: Date.now() + 60_000 } }));
	const cachedCooldown = await fetchClaudeUsageWithFallback("tok", { cacheFile: cache3, fetchFn: async () => reply({}) });
	assert.match(cachedCooldown.error ?? "", /rate limited/);
});

test("Claude cooldown with lastSuccess returns stale cached usage", async () => {
	const dir = mkdtempSync(join(tmpdir(), "usage-claude-cooldown-"));
	const cacheFile = join(dir, "cache.json");
	writeFileSync(cacheFile, JSON.stringify({
		version: 1,
		claude: {
			cooldownUntil: Date.now() + 60_000,
			lastSuccess: { session: 7, weekly: 8, fetchedAt: 1 },
		},
	}));
	const stale = await fetchClaudeUsageWithFallback("tok", { cacheFile, fetchFn: async () => reply({}) });
	assert.equal(stale.stale, true);
	assert.equal(stale.session, 7);
	assert.match(stale.warning ?? "", /rate limited/);
});

test("Claude cache write failure is non-fatal and invalid cache JSON is ignored", async () => {
	const dir = mkdtempSync(join(tmpdir(), "usage-claude-write-"));
	// cacheFile is a directory: reads fail (invalid cache) and writes fail, but usage is returned.
	const cacheDir = join(dir, "cache-as-dir");
	mkdirSync(cacheDir);
	const usage = await fetchClaudeUsageWithFallback("tok", {
		cacheFile: cacheDir,
		fetchFn: async () => reply({ five_hour: { utilization: 15 }, seven_day: { utilization: 25 } }),
	});
	assert.equal(usage.session, 15);
	// Invalid JSON cache file is treated as empty.
	const bad = join(dir, "bad.json");
	writeFileSync(bad, "{not json");
	const ok = await fetchClaudeUsageWithFallback("tok", {
		cacheFile: bad,
		fetchFn: async () => reply({ five_hour: { utilization: 5 }, seven_day: { utilization: 6 } }),
	});
	assert.equal(ok.session, 5);
});

test("fetchAllUsages hides the failing region in both directions", async () => {
	const first = await fetchAllUsages({ moonshot: "same", "moonshot-cn": "same" }, {
		endpoints,
		fetchFn: async (url) => url === endpoints.moonshotCnBalance
			? reply({ data: { available_balance: 5 } })
			: reply({}, 500),
	});
	assert.equal(first.moonshot, null);
	assert.ok(first["moonshot-cn"]);
	const second = await fetchAllUsages({ moonshot: "same", "moonshot-cn": "same" }, {
		endpoints,
		fetchFn: async (url) => url === endpoints.moonshotBalance
			? reply({ data: { available_balance: 5 } })
			: reply({}, 500),
	});
	assert.equal(second["moonshot-cn"], null);
	assert.ok(second.moonshot);
});

test("Claude lock release tolerates a lock removed during the request", async () => {
	const { rmSync } = await import("node:fs");
	const dir = mkdtempSync(join(tmpdir(), "usage-lock-gone-"));
	const cacheFile = join(dir, "cache.json");
	const ok = await fetchClaudeUsageWithFallback("tok", {
		cacheFile,
		fetchFn: async () => {
			rmSync(`${cacheFile}.claude.lock`, { force: true });
			return reply({ five_hour: { utilization: 1 }, seven_day: { utilization: 2 } });
		},
	});
	assert.equal(ok.session, 1);
});

test("compactMoney falls back to plain money when Intl rejects a currency", () => {
	const Original = Intl.NumberFormat;
	try {
		(Intl as any).NumberFormat = function () { throw new RangeError("bad currency"); };
		assert.equal(compactMoney(5, "ABC"), "5.00 ABC");
	} finally {
		(Intl as any).NumberFormat = Original;
	}
	assert.equal(compactMoney(5, "USD"), "$5.00");
	assert.equal(compactMoney(5, "credits"), "5.00 credits");
});

test("Claude lock wait times out after the poll window and still proceeds", async () => {
	const dir = mkdtempSync(join(tmpdir(), "usage-lock-timeout-"));
	const cacheFile = join(dir, "cache.json");
	writeFileSync(`${cacheFile}.claude.lock`, "{}");
	const started = Date.now();
	const usage = await fetchClaudeUsageWithFallback("tok", {
		cacheFile,
		fetchFn: async () => reply({ five_hour: { utilization: 10 }, seven_day: { utilization: 20 } }),
	});
	assert.equal(usage.session, 10);
	assert.ok(Date.now() - started >= 3900);
});
