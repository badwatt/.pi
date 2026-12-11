/**
 * MiniMax labels its plan interval as five hours.
 *
 * Codex reads its window length from `limit_window_seconds`; MiniMax publishes only
 * `window_type: "interval"` and the next reset, so its label is fixed. This pins the choice
 * so it cannot drift back to the uninformative "Interval" by accident.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { extractMiniMaxUsageFromPayload } from "../core.ts";

const payload = {
  data: {
    services: [
      { window_type: "interval", percent: 20, end_time: "2026-12-11T12:00:00Z" },
      { window_type: "weekly", percent: 40, end_time: "2026-12-15T00:00:00Z" },
    ],
  },
};

test("the interval lane is named five hours, the weekly one a week", () => {
  const usage = extractMiniMaxUsageFromPayload(payload, Date.parse("2026-12-11T09:00:00Z"));
  assert.ok(usage);
  assert.equal(usage.session, 20);
  assert.equal(usage.weekly, 40);
  assert.equal(usage.sessionLabel, "5-hour", "the footer prints `5h` from this");
  assert.equal(usage.weeklyLabel, "Weekly");
});
