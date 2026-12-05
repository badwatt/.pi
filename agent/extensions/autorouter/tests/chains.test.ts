import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BILLING_COOLDOWN_MS,
  detectFailoverError,
  firstInChain,
  isContextOverflow,
  isCooling,
  markFailed,
  modelKey,
  nextInChain,
  resolveChain,
} from "../src/chains.ts";

const chain = [
  { provider: "a", model: "one", priority: 3 },
  { provider: "a", model: "two", priority: 1 },
  { provider: "b", model: "three", priority: 2 },
];

test("chains resolve by priority, skipping models pi does not know", () => {
  const known = new Set(["a/one", "b/three"]);
  const found = resolveChain(chain, {
    find: (p: string, m: string) => (known.has(modelKey(p, m)) ? { provider: p, id: m } : undefined),
    now: 1_000,
  });
  assert.deepEqual(found.map((r) => r.modelId), ["three", "one"]);
});

test("a cooled model leaves the rotation until it expires", () => {
  const cooldowns = new Map();
  markFailed(cooldowns, "a", "one", 1_000, "429");
  assert.equal(isCooling(cooldowns, "a", "one", 1_500), true);
  assert.equal(isCooling(cooldowns, "a", "one", 1_000 + 2 * 60_000), false);
  const deps = { find: () => ({}), cooldowns, now: 1_500 };
  assert.deepEqual(resolveChain(chain, deps).map((r) => r.modelId), ["two", "three"]);
});

test("credit exhaustion holds the model for the billing horizon", () => {
  const cooldowns = new Map();
  markFailed(cooldowns, "a", "one", 0, "402");
  assert.equal(isCooling(cooldowns, "a", "one", BILLING_COOLDOWN_MS - 1), true);
  assert.equal(isCooling(cooldowns, "a", "one", BILLING_COOLDOWN_MS), false);
});

test("nextInChain skips the model that just failed", () => {
  const deps = { find: () => ({}), now: 0 };
  assert.equal(firstInChain(chain, deps)?.modelId, "two");
  assert.equal(nextInChain(chain, "a/two", deps)?.modelId, "three");
  assert.equal(nextInChain(chain, "a/two", deps)?.provider, "b");
});

test("failover signatures are read from provider text, not assumed", () => {
  assert.equal(detectFailoverError("Insufficient Balance"), "402");
  assert.equal(detectFailoverError("rate_limit_error: slow down"), "429");
  assert.equal(detectFailoverError("model_not_found"), "unsupported_model");
  assert.equal(detectFailoverError("Error: HTTP 503"), "503");
  assert.equal(detectFailoverError("connection reset by peer"), null);
  assert.equal(detectFailoverError(undefined), null);
});

test("a context-length rejection is recognised and not mistaken for a rate limit", () => {
  const real =
    '400: {"error":{"type":"invalid_request_error","code":"context_length_exceeded",' +
    '"message":"This model\'s maximum context length is 1048576 tokens"}}';
  assert.equal(isContextOverflow(real), true);
  assert.equal(isContextOverflow("maximum context length exceeded"), true);
  assert.equal(isContextOverflow("too many tokens for this model"), true);
  assert.equal(isContextOverflow("rate limit reached: too many requests"), false);
  assert.equal(isContextOverflow("connection reset by peer"), false);
  assert.equal(isContextOverflow(undefined), false);
});
