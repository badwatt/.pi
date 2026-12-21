import assert from "node:assert/strict";
import { test } from "node:test";
import {
	extractUsageFromPayload,
	formatDuration,
	formatResetsAt,
	lastDispatchedModel,
	parseRetryAfterMs,
	pickGaugeModel,
	readLimitPercent,
	readPercentCandidate,
	windowLabel,
} from "../core.ts";

test("formatDuration covers each unit and the boundary cases", () => {
	assert.equal(formatDuration(Number.NaN), "now");
	assert.equal(formatDuration(0), "now");
	assert.equal(formatDuration(30), "<1m");
	assert.equal(formatDuration(60), "1m");
	assert.equal(formatDuration(3600), "1h");
	assert.equal(formatDuration(3660), "1h 1m");
	assert.equal(formatDuration(86400), "1d");
	assert.equal(formatDuration(90000), "1d 1h");
});

test("formatResetsAt and parseRetryAfterMs parse dates and bounds", () => {
	const now = Date.parse("2026-01-01T00:00:00Z");
	assert.equal(formatResetsAt("not a date", now), "");
	assert.equal(formatResetsAt("2026-01-01T00:00:30Z", now), "<1m");
	assert.equal(formatResetsAt("2026-01-01T01:00:00Z", now), "1h");
	assert.equal(parseRetryAfterMs(undefined, now), null);
	assert.equal(parseRetryAfterMs("", now), null);
	assert.equal(parseRetryAfterMs("5", now), 5000);
	assert.equal(parseRetryAfterMs("-1", now), 0);
	assert.equal(parseRetryAfterMs("", now), null);
	assert.equal(parseRetryAfterMs("2026-01-01T00:00:10Z", now), 10000);
	assert.equal(parseRetryAfterMs("soon", now), null);
});

test("readPercentCandidate and readLimitPercent normalize values", () => {
	assert.equal(readPercentCandidate("5"), null);
	assert.equal(readPercentCandidate(Number.NaN), null);
	assert.equal(readPercentCandidate(1), 1);
	assert.equal(readPercentCandidate(0.5), 50);
	assert.equal(readPercentCandidate(40), 40);
	assert.equal(readPercentCandidate(140), null);

	assert.equal(readLimitPercent({ percentage: 10 }), 10);
	assert.equal(readLimitPercent({ utilization: 0.25 }), 25);
	assert.equal(readLimitPercent({ used_percent: 3 }), 3);
	assert.equal(readLimitPercent({ usedPercent: 4 }), 4);
	assert.equal(readLimitPercent({ usagePercent: 5 }), 5);
	assert.equal(readLimitPercent({ usage_percent: 6 }), 6);
	assert.equal(readLimitPercent({ currentValue: 30, remaining: 70 }), 30);
	assert.equal(readLimitPercent({ currentValue: 0, remaining: 0 }), null);
	assert.equal(readLimitPercent({ currentValue: 1 }), null);
	assert.equal(readLimitPercent(null), null);
});

test("extractUsageFromPayload reads limit arrays and fallback candidates", () => {
	assert.deepEqual(extractUsageFromPayload({}), null);
	assert.deepEqual(
		extractUsageFromPayload({
			data: { limits: [{ type: "TIME_LIMIT", percentage: 30 }, { type: "TOKENS_LIMIT", utilization: 0.4 }] },
		}),
		{ session: 30, weekly: 40 },
	);
	assert.deepEqual(extractUsageFromPayload({ limits: [{ type: "RPMLIMIT", percentage: 2 }, { type: "WEEK_LIMIT", percentage: 3 }] }), null);
	assert.deepEqual(
		extractUsageFromPayload({ quota: { limits: [] }, session: 10, seven_day: { utilization: 0.2 } }),
		{ session: 10, weekly: 20 },
	);
	assert.deepEqual(
		extractUsageFromPayload({ five_hour: { utilization: 15 }, quota: { daily: { percentage: 25 } } }),
		{ session: 15, weekly: 25 },
	);
	assert.deepEqual(extractUsageFromPayload({ session: 10 }), null);
});

test("pickGaugeModel keeps the selected model unless unresolved", () => {
	assert.equal(pickGaugeModel("current", true, "dispatched"), "current");
	assert.equal(pickGaugeModel("current", false, "dispatched"), "dispatched");
	assert.equal(pickGaugeModel("current", false, null), "current");
	assert.equal(pickGaugeModel<string>(null, false, null), null);
});

test("lastDispatchedModel skips non-assistant and malformed entries", () => {
	assert.equal(lastDispatchedModel([]), null);
	assert.equal(lastDispatchedModel([null, { type: "other" }, { type: "message", message: { role: "user", provider: "p", model: "m" } }]), null);
	assert.equal(lastDispatchedModel([{ type: "message", message: { role: "assistant", provider: "p" } }]), null);
	assert.equal(lastDispatchedModel([{ type: "message", message: { role: "assistant", model: "m" } }]), null);
	assert.deepEqual(
		lastDispatchedModel([
			{ type: "message", message: { role: "assistant", provider: "a", model: "one" } },
			{ type: "message", message: { role: "assistant", provider: "b", model: "two" } },
		]),
		{ provider: "b", model: "two" },
	);
});

test("windowLabel covers days, hours, minutes and invalid inputs", () => {
	assert.equal(windowLabel(86_400), "1d");
	assert.equal(windowLabel(3_600), "1h");
	assert.equal(windowLabel(5_400), "90m");
	assert.equal(windowLabel(0), undefined);
	assert.equal(windowLabel(Number.POSITIVE_INFINITY), undefined);
});
