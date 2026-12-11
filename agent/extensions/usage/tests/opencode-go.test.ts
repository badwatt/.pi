/**
 * OpenCode Go support: the usage payload, provider detection, and the fetch
 * error mapping.
 *
 * The endpoint is `GET https://opencode.ai/zen/go/v1/usage` (merged upstream in
 * anomalyco/opencode#16513) and returns three account-wide windows as
 * percentages. These tests use recorded shapes, never the network.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_OPENCODE_GO_USAGE_ENDPOINT,
  detectProvider,
  extractOpenCodeGoUsageFromPayload,
  fetchOpenCodeGoUsage,
  lastDispatchedModel,
  providerToPiProviderId,
  resolveUsageEndpoints,
} from "../core.ts";

const NOW = Date.parse("2026-12-09T18:00:00Z");

/** The documented shape: three windows, each a percent and a reset time. */
const payload = {
  usage: {
    rolling: { percent: 42, resetsAt: "2026-12-09T20:30:00Z" },
    weekly: { percent: 12, resetsAt: "2026-12-15T09:00:00Z" },
    monthly: { percent: 7, resetsAt: "2027-01-08T09:00:00Z" },
  },
};

test("the three windows land where the status bar can show them", () => {
  const usage = extractOpenCodeGoUsageFromPayload(payload, NOW);
  assert.ok(usage);
  // The status bar has two lanes; the rolling and weekly windows take them and
  // keep their own labels.
  assert.equal(usage.session, 42);
  assert.equal(usage.sessionLabel, "5-hour");
  assert.equal(usage.weekly, 12);
  assert.equal(usage.weeklyLabel, "Weekly");
  // The monthly window has a lane of its own: the status bar draws three.
  assert.equal(usage.monthly, 7);
  assert.equal(usage.monthlyLabel, "Monthly");
  assert.equal(usage.notice, undefined, "the monthly window is not a notice any more");
  // Resets are absolute in the payload and hydrated into "in N" text.
  assert.equal(usage.sessionResetsAt, "2026-12-09T20:30:00Z");
  assert.ok(usage.sessionResetsIn, "the 5-hour reset must become a countdown");
});

test("a window the payload does not carry is hidden, not shown as zero", () => {
  const usage = extractOpenCodeGoUsageFromPayload({ usage: { rolling: { percent: 5 } } }, NOW);
  assert.ok(usage);
  assert.equal(usage.session, 5);
  assert.equal(usage.weeklyHidden, true);
  // A zero weekly lane would read as "plenty left" rather than "not reported".
  assert.equal(usage.weekly, 0);
});

test("a payload is rejected only when it has no usable window at all", () => {
  assert.equal(extractOpenCodeGoUsageFromPayload({}, NOW), null);
  assert.equal(extractOpenCodeGoUsageFromPayload(null, NOW), null);
  assert.equal(extractOpenCodeGoUsageFromPayload({ usage: {} }, NOW), null);
  // Only the monthly window: the two lanes it could fill are missing.
  assert.equal(extractOpenCodeGoUsageFromPayload({ usage: { monthly: { percent: 9 } } }, NOW), null);
  // A window without a readable percent is dropped, not guessed.
  assert.equal(extractOpenCodeGoUsageFromPayload({ usage: { rolling: { percent: "lots" } } }, NOW), null);
});

test("detection requires the provider id and the real host", () => {
  // Pi registers opencode-go with an inference base URL on opencode.ai.
  assert.equal(
    detectProvider({ provider: "opencode-go", baseUrl: "https://opencode.ai/inference/go/openai/v1" }),
    "opencode-go",
  );
  // The same provider routed through a proxy does not spend OpenCode's quota, so
  // it must not show OpenCode's bars.
  assert.equal(detectProvider({ provider: "opencode-go", baseUrl: "https://proxy.internal/v1" }), null);
  // Another provider pointed at opencode.ai is not a supported gateway either.
  assert.equal(detectProvider({ provider: "deepseek", baseUrl: "https://opencode.ai/zen/go/v1" }), null);
  assert.equal(providerToPiProviderId("opencode-go"), "opencode-go");
});

test("the endpoint is OpenCode's own, and can be redirected for a mirror", () => {
  assert.equal(DEFAULT_OPENCODE_GO_USAGE_ENDPOINT, "https://opencode.ai/zen/go/v1/usage");
  assert.equal(resolveUsageEndpoints({}).opencodeGo, DEFAULT_OPENCODE_GO_USAGE_ENDPOINT);
  assert.equal(
    resolveUsageEndpoints({ PI_OPENCODE_GO_USAGE_ENDPOINT: "https://mirror.example/usage" }).opencodeGo,
    "https://mirror.example/usage",
  );
});

/** A fetchFn that answers once with the given status and payload. */
const respond = (status: number, body: unknown) => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchFn = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { calls, fetchFn };
};

test("a successful fetch sends the bearer token to the usage endpoint", async () => {
  const { calls, fetchFn } = respond(200, payload);
  const usage = await fetchOpenCodeGoUsage("sk-test", { fetchFn });
  assert.equal(usage.session, 42);
  assert.equal(calls[0]?.url, DEFAULT_OPENCODE_GO_USAGE_ENDPOINT);
  const headers = calls[0]?.init?.headers as Record<string, string>;
  assert.equal(headers.Authorization, "Bearer sk-test");
});

test("the plan-less errors are explained instead of shown as HTTP codes", async () => {
  // A key with no Go plan is 403 in one implementation and 401 in another; both
  // mean the same thing to the user, and "HTTP 403" says none of it.
  const forbidden = await fetchOpenCodeGoUsage("k", { fetchFn: respond(403, {}).fetchFn });
  assert.match(forbidden.error ?? "", /no OpenCode Go plan on this key/);
  const unauthorized = await fetchOpenCodeGoUsage("k", { fetchFn: respond(401, {}).fetchFn });
  assert.match(unauthorized.error ?? "", /key rejected/);
  // Anything else keeps the transport error.
  const down = await fetchOpenCodeGoUsage("k", { fetchFn: respond(503, {}).fetchFn });
  assert.equal(down.error, "HTTP 503");
});

test("a 2xx with an unreadable body is reported, not rendered as zeros", async () => {
  const usage = await fetchOpenCodeGoUsage("k", { fetchFn: respond(200, { unexpected: true }).fetchFn });
  assert.equal(usage.error, "unrecognized response shape");
});

test("the bar follows the model that answered, not the session's selection", () => {
  // The branch a virtual model leaves behind: the selection is the router, and
  // each assistant message names the physical model that spent the quota.
  const branch = [
    { type: "message", message: { role: "user", content: "hi" } },
    { type: "message", message: { role: "assistant", provider: "opencode-go", model: "oc-go" } },
    { type: "message", message: { role: "user", content: "again" } },
    { type: "message", message: { role: "assistant", provider: "ollama-cloud", model: "glm-5.4" } },
  ];
  assert.deepEqual(lastDispatchedModel(branch), { provider: "ollama-cloud", model: "glm-5.4" });
  // Entries that are not an answered assistant message are skipped, and a branch
  // with nothing usable answers null instead of guessing a provider.
  assert.equal(lastDispatchedModel([]), null);
  assert.equal(lastDispatchedModel([{ type: "message", message: { role: "user" } }]), null);
  assert.equal(
    lastDispatchedModel([{ type: "message", message: { role: "assistant", provider: "x" } }]),
    null,
    "a message without a model cannot identify a provider",
  );
  assert.equal(lastDispatchedModel([{ type: "model_change" }, null, "junk"]), null);
});
