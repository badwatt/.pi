import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	fetchClaudeUsage,
	fetchClaudeUsageWithFallback,
	fetchCodexUsage,
	parseCodexRateLimit,
} from "../core.ts";

const response = (status: number, body: unknown, headers?: { get(name: string): string | null }) => ({
	ok: status >= 200 && status < 300,
	status,
	headers,
	json: async () => body,
}) as Response;

test("parseCodexRateLimit handles window positions, durations and missing windows", () => {
	const full = parseCodexRateLimit({
		rate_limit: {
			primary_window: { used_percent: 10, limit_window_seconds: 18_000, reset_after_seconds: 120 },
			secondary_window: { used_percent: 20, limit_window_seconds: 604_800 },
		},
	});
	assert.equal(full.session, 10);
	assert.equal(full.weekly, 20);
	assert.equal(full.sessionLabel, "5h");
	assert.equal(full.weeklyLabel, "7d");
	assert.equal(full.sessionResetsIn, "2m");

	// The seven-day quota can arrive as primary_window instead of secondary_window.
	const swapped = parseCodexRateLimit({
		rate_limits: {
			primary_window: { used_percent: 20, limit_window_seconds: 604_800 },
			secondary_window: { used_percent: 10, limit_window_seconds: 18_000 },
		},
	});
	assert.equal(swapped.session, 10);
	assert.equal(swapped.weekly, 20);

	// No windows: both hidden, zero percentages, no labels.
	const empty = parseCodexRateLimit({});
	assert.equal(empty.session, 0);
	assert.equal(empty.weekly, 0);
	assert.equal(empty.sessionHidden, true);
	assert.equal(empty.weeklyHidden, true);
	assert.equal(empty.sessionLabel, undefined);
	assert.equal(empty.weeklyLabel, undefined);

	// Windows without durations keep their position.
	const noDurations = parseCodexRateLimit({
		rate_limit: { primary: { used_percent: 5 }, weekly: { used_percent: 6 } },
	});
	assert.equal(noDurations.session, 5);
	assert.equal(noDurations.weekly, 6);
	// Non-object windows are ignored.
	assert.equal(parseCodexRateLimit({ rate_limit: { primary_window: "x" } }).sessionHidden, true);
});

test("fetchCodexUsage returns the parsed payload or an error", async () => {
	const ok = await fetchCodexUsage("tok", {
		fetchFn: async () => response(200, { rate_limit: { primary_window: { used_percent: 7 } } }),
	});
	assert.equal(ok.session, 7);
	assert.equal(ok.error, undefined);

	const bad = await fetchCodexUsage("tok", {
		fetchFn: async () => response(500, {}),
	});
	assert.equal(bad.error, "HTTP 500");
	// Fetch rejects with a plain string.
	const thrown = await fetchCodexUsage("tok", {
		fetchFn: async () => { throw "offline"; },
	});
	assert.equal(thrown.error, "offline");
	// Invalid JSON body.
	const invalid = await fetchCodexUsage("tok", {
		fetchFn: async () => ({ ok: true, status: 200, json: async () => { throw new Error("bad json"); } }) as never,
	});
	assert.equal(invalid.error, "invalid JSON response");
});

test("fetchClaudeUsage maps utilization, resets and extra usage", async () => {
	const usage = await fetchClaudeUsage("tok", {
		fetchFn: async () => response(200, {
			five_hour: { utilization: 0.4, resets_at: "2026-01-01T01:00:00Z" },
			seven_day: { utilization: 20, resets_at: "2026-01-08T00:00:00Z" },
			extra_usage: { is_enabled: true, used_credits: 5, monthly_limit: 100 },
		}),
	});
	assert.equal(usage.session, 40);
	assert.equal(usage.weekly, 20);
	assert.equal(usage.sessionResetsAt, "2026-01-01T01:00:00Z");
	assert.equal(usage.extraSpend, 5);
	assert.equal(usage.extraLimit, 100);

	// Extra usage disabled leaves those fields undefined; missing percentages are zero.
	const plain = await fetchClaudeUsage("tok", {
		fetchFn: async () => response(200, { extra_usage: { is_enabled: false } }),
	});
	assert.equal(plain.session, 0);
	assert.equal(plain.extraSpend, undefined);
	assert.equal(plain.weeklyResetsAt, undefined);

	// HTTP failure returns the status error.
	const failed = await fetchClaudeUsage("tok", {
		fetchFn: async () => response(401, {}),
	});
	assert.equal(failed.error, "HTTP 401");

	// Aborted before the request: cancelled; timeout abort: request timeout.
	const aborted = new AbortController();
	aborted.abort();
	assert.equal((await fetchClaudeUsage("tok", { signal: aborted.signal, fetchFn: async () => response(200, {}) })).error, "request cancelled");
	const timeoutError = new DOMException("Aborted", "AbortError");
	assert.equal((await fetchClaudeUsage("tok", { fetchFn: async () => { throw timeoutError; } })).error, "request timeout");
});

test("headers that throw are treated as absent", async () => {
	const usage = await fetchClaudeUsage("tok", {
		fetchFn: async () => response(429, {}, { get() { throw new Error("no headers"); } }),
	});
	assert.equal(usage.error, "HTTP 429");
});

test("fetchClaudeUsageWithFallback caches success, handles 429 cooldown and stale cache", async () => {
	const dir = mkdtempSync(join(tmpdir(), "usage-claude-"));
	const cacheFile = join(dir, "cache.json");
	const nowMs = Date.parse("2026-01-01T00:00:00Z");
	const okPayload = {
		five_hour: { utilization: 0.5, resets_at: "2026-01-01T02:00:00Z" },
		seven_day: { utilization: 10 },
	};
	const first = await fetchClaudeUsageWithFallback("tok", {
		cacheFile, nowMs,
		fetchFn: async () => response(200, okPayload),
	});
	assert.equal(first.session, 50);
	assert.ok(readFileSync(cacheFile, "utf8").includes("lastSuccess"));

	// Fresh cache: no request is needed.
	let fetched = 0;
	const fresh = await fetchClaudeUsageWithFallback("tok", {
		cacheFile, nowMs: nowMs + 1000,
		fetchFn: async () => { fetched++; return response(200, okPayload); },
	});
	assert.equal(fresh.session, 50);
	assert.equal(fetched, 0);

	// A new process/cache: first 429 writes the cooldown and reports it.
	const cacheFile2 = join(dir, "cache2.json");
	const limited = await fetchClaudeUsageWithFallback("tok", {
		cacheFile: cacheFile2, nowMs,
		fetchFn: async () => response(429, {}, { get: (name) => name === "retry-after" ? "30" : null }),
	});
	assert.match(limited.error ?? "", /HTTP 429; rate limited; retry in/);

	// Cached success + 429 → stale copy with warning.
	const cacheFile3 = join(dir, "cache3.json");
	await fetchClaudeUsageWithFallback("tok", { cacheFile: cacheFile3, nowMs, fetchFn: async () => response(200, okPayload) });
	const stale = await fetchClaudeUsageWithFallback("tok", {
		cacheFile: cacheFile3, nowMs: nowMs + 3 * 60 * 1000,
		fetchFn: async () => response(429, {}, { get: () => null }),
	});
	assert.equal(stale.stale, true);
	assert.match(stale.warning ?? "", /rate limited/);

	// Aborted signal without usable cache is cancelled.
	const aborted = new AbortController();
	aborted.abort();
	const cancelled = await fetchClaudeUsageWithFallback("tok", { cacheFile: join(dir, "cache4.json"), nowMs, signal: aborted.signal });
	assert.equal(cancelled.error, "request cancelled");

	// Other errors are returned as-is.
	const other = await fetchClaudeUsageWithFallback("tok", {
		cacheFile: join(dir, "cache5.json"), nowMs,
		fetchFn: async () => response(500, {}),
	});
	assert.equal(other.error, "HTTP 500");

	// Write failure is non-fatal: a directory where the file should be makes writes fail.
	const badDir = mkdtempSync(join(tmpdir(), "usage-claude-bad-"));
	const result = await fetchClaudeUsageWithFallback("tok", {
		cacheFile: join(badDir, "sub", "cache.json"), nowMs,
		fetchFn: async () => response(200, okPayload),
	});
	assert.equal(result.session, 50);
});
