/**
 * Window labels come from the duration the provider reports, not from a constant.
 *
 * Codex publishes `limit_window_seconds` with each window. Reading it is what makes the
 * lane say `5h` because the window *is* five hours, and what would make an account with a
 * different window say something else without a code change.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCodexRateLimit, windowLabel } from "../core.ts";

test("a duration is named by the largest unit that fits", () => {
  assert.equal(windowLabel(18_000), "5h");
  assert.equal(windowLabel(604_800), "7d", "a week is `7d`, not `168h`");
  assert.equal(windowLabel(3_600), "1h");
  assert.equal(windowLabel(5_400), "90m");
  assert.equal(windowLabel(86_400), "1d");
  // Nothing readable: no label at all, rather than a wrong one.
  assert.equal(windowLabel(undefined), undefined);
  assert.equal(windowLabel(null), undefined);
  assert.equal(windowLabel(0), undefined);
  assert.equal(windowLabel(Number.NaN), undefined);
});

test("Codex lanes are labelled from the payload", () => {
  const usage = parseCodexRateLimit({
    rate_limit: {
      primary_window: { used_percent: 13, limit_window_seconds: 18_000 },
      secondary_window: { used_percent: 2, limit_window_seconds: 604_800 },
    },
  });
  assert.equal(usage.sessionLabel, "5h", "what the footer prints, and what the window is");
  assert.equal(usage.weeklyLabel, "7d");
  assert.equal(usage.session, 13);
  assert.equal(usage.weekly, 2);
});

test("an unusual window length is named by its own length", () => {
  // The point of reading the duration: nothing is assumed about Codex's windows.
  const usage = parseCodexRateLimit({
    rate_limit: {
      primary_window: { used_percent: 50, limit_window_seconds: 10_800 },
      secondary_window: { used_percent: 5, limit_window_seconds: 2_592_000 },
    },
  });
  assert.equal(usage.sessionLabel, "3h");
  assert.equal(usage.weeklyLabel, "30d");
});

test("a payload with no duration keeps the lane unlabelled rather than wrong", () => {
  const usage = parseCodexRateLimit({ rate_limit: { primary_window: { used_percent: 20 } } });
  assert.equal(usage.sessionLabel, undefined);
  assert.equal(usage.session, 20);
});
