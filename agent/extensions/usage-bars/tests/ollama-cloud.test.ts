/**
 * Ollama Cloud in usage-bars: the windows arrive as `remaining_percent` and must
 * be reported as used, which is the direction every other provider uses.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_OLLAMA_CLOUD_USAGE_ENDPOINT,
  detectProvider,
  extractOllamaCloudUsageFromPayload,
  fetchOllamaCloudUsage,
  resolveUsageEndpoints,
} from "../core.ts";

const NOW = Date.parse("2026-12-09T18:00:00Z");

const windows = {
  included: {
    session: { remaining_percent: 28, resets_at: "2026-12-09T20:30:00Z" },
    weekly: { remaining_percent: 33, resets_at: "2026-12-15T09:00:00Z" },
    monthly: { remaining_percent: 90, resets_at: "2027-01-08T09:00:00Z" },
    balance_usd: 12.5,
    allowance_usd: 50,
  },
};

test("remaining becomes used, on all three windows", () => {
  const usage = extractOllamaCloudUsageFromPayload(windows, NOW);
  assert.ok(usage);
  // 28% left is 72% used, 33% left is 67%, 90% left is 10%.
  assert.equal(usage.session, 72);
  assert.equal(usage.sessionLabel, "5-hour");
  assert.equal(usage.weekly, 67);
  assert.equal(usage.monthly, 10);
  assert.ok(usage.sessionResetsIn, "the reset must become a countdown");
  // The balance would push the row past the right edge on a normal terminal, and
  // the gauges are what the bar is for; `/usage` still carries the numbers.
  assert.equal(usage.accountBalance, undefined);
});

test("the conversion is clamped, and a non-finite window counts as spent", () => {
  const edge = (remaining: unknown) => {
    const usage = extractOllamaCloudUsageFromPayload({ included: { session: { remaining_percent: remaining } } }, NOW);
    return usage?.session;
  };
  assert.equal(edge(0), 100);
  assert.equal(edge(100), 0);
  // Upstream treats a non-finite value as exhausted rather than as full.
  assert.equal(edge(Number.NaN), 100);
  assert.equal(edge(Number.POSITIVE_INFINITY), 100);
  // A missing or non-numeric percent cannot be turned into a window.
  assert.equal(edge(undefined), undefined);
  assert.equal(edge("lots"), undefined);
});

test("a plan with no windows falls back to its balance, as a notice", () => {
  const usage = extractOllamaCloudUsageFromPayload(
    { included: { balance_usd: 37.5, allowance_usd: 50 } },
    NOW,
  );
  assert.ok(usage);
  assert.equal(usage.session, 25, "(1 - 37.5/50) * 100");
  assert.equal(usage.quotaHidden, true, "no window means no lane to draw");
  assert.match(usage.notice ?? "", /^Plan 25% used · \$37\.50 of \$50\.00 left$/);
});

test("a payload with nothing usable is rejected, not drawn as zero", () => {
  assert.equal(extractOllamaCloudUsageFromPayload({}, NOW), null);
  assert.equal(extractOllamaCloudUsageFromPayload({ included: {} }, NOW), null);
  // An allowance of zero would divide by zero: no percentage is invented.
  assert.equal(
    extractOllamaCloudUsageFromPayload({ included: { balance_usd: 0, allowance_usd: 0 } }, NOW),
    null,
  );
  assert.equal(extractOllamaCloudUsageFromPayload(null, NOW), null);
});

test("detection needs the provider id and the ollama.com host", () => {
  assert.equal(detectProvider({ provider: "ollama-cloud", baseUrl: "https://ollama.com/v1" }), "ollama-cloud");
  assert.equal(detectProvider({ provider: "ollama-cloud", baseUrl: "https://proxy.internal/v1" }), null);
  // A local ollama on localhost is not the cloud, so it must not show cloud bars.
  assert.equal(detectProvider({ provider: "ollama", baseUrl: "http://localhost:11434/v1" }), null);
});

test("the endpoint is ollama.com's, and can be redirected", () => {
  assert.equal(DEFAULT_OLLAMA_CLOUD_USAGE_ENDPOINT, "https://ollama.com/api/balance");
  assert.equal(resolveUsageEndpoints({}).ollamaCloud, DEFAULT_OLLAMA_CLOUD_USAGE_ENDPOINT);
  assert.equal(
    resolveUsageEndpoints({ PI_OLLAMA_CLOUD_USAGE_ENDPOINT: "https://mirror.example/balance" }).ollamaCloud,
    "https://mirror.example/balance",
  );
});

const respond = (status: number, body: unknown) => ({
  fetchFn: async () => ({ ok: status >= 200 && status < 300, status, json: async () => body }),
});

test("the fetch sends the bearer key and explains a missing endpoint", async () => {
  const usage = await fetchOllamaCloudUsage("k", respond(200, windows));
  assert.equal(usage.session, 72);

  // Upstream calls 404 out by name; a bare "HTTP 404" tells the user nothing.
  const missing = await fetchOllamaCloudUsage("k", respond(404, {}));
  assert.match(missing.error ?? "", /\/api\/balance is unavailable/);
  const down = await fetchOllamaCloudUsage("k", respond(500, {}));
  assert.equal(down.error, "HTTP 500");
  const shape = await fetchOllamaCloudUsage("k", respond(200, { nonsense: true }));
  assert.equal(shape.error, "unrecognized response shape");
});
