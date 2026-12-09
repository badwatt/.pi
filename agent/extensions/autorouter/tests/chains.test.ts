import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BILLING_COOLDOWN_MS,
  capOutputTokens,
  clearFailure,
  COOLDOWN_MAX_MS,
  detectFailoverError,
  explainDeadEnd,
  firstInChain,
  isContextOverflow,
  isCooling,
  markFailed,
  modelKey,
  nextInChain,
  nextToRecover,
  OUTPUT_FLOOR_TOKENS,
  resolveChain,
  retryFailoverCode,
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

test("same physical identity can resolve with different role-specific effort", () => {
  const model = { provider: "a", model: "shared", priority: 1 };
  const resolve = (thinkingLevel: "low" | "high") => resolveChain(
    [{ ...model, thinkingLevel }],
    { find: () => ({}), now: 0 },
  )[0];
  assert.deepEqual(resolve("low"), { provider: "a", modelId: "shared", thinkingLevel: "low" });
  assert.deepEqual(resolve("high"), { provider: "a", modelId: "shared", thinkingLevel: "high" });
});

test("a cooled model leaves the rotation until it expires", () => {
  const cooldowns = new Map();
  markFailed(cooldowns, "a", "one", 1_000, "503");
  assert.equal(isCooling(cooldowns, "a", "one", 1_500), true);
  assert.equal(isCooling(cooldowns, "a", "one", 1_000 + 2 * 60_000), false);
  const deps = { find: () => ({}), cooldowns, now: 1_500 };
  assert.deepEqual(resolveChain(chain, deps).map((r) => r.modelId), ["two", "three"]);
});

test("a rate limit waits out the window, a server blip does not", () => {
  const cooldowns = new Map();
  // 429: a client-side window outlives a minute, so it starts at the 16 min rung.
  markFailed(cooldowns, "a", "one", 0, "429");
  assert.equal(isCooling(cooldowns, "a", "one", 15 * 60_000), true);
  assert.equal(isCooling(cooldowns, "a", "one", 16 * 60_000), false);
  // 5xx: a server blip may be gone in a minute, so it starts at the bottom.
  const transient = new Map();
  markFailed(transient, "a", "one", 0, "503");
  assert.equal(isCooling(transient, "a", "one", 59_000), true);
  assert.equal(isCooling(transient, "a", "one", 60_000), false);
});

test("each repeat failure climbs the ladder, capped at six hours", () => {
  const cooldowns = new Map();
  markFailed(cooldowns, "a", "one", 0, "503");
  markFailed(cooldowns, "a", "one", 0, "503");
  assert.equal(isCooling(cooldowns, "a", "one", 3 * 60_000), true);
  assert.equal(isCooling(cooldowns, "a", "one", 4 * 60_000), false);
  const capped = new Map();
  for (let i = 0; i < 12; i++) markFailed(capped, "a", "one", 0, "429");
  assert.equal(isCooling(capped, "a", "one", COOLDOWN_MAX_MS - 1), true);
  assert.equal(isCooling(capped, "a", "one", COOLDOWN_MAX_MS), false);
});

test("a model that answers is taken off the bench", () => {
  const cooldowns = new Map();
  markFailed(cooldowns, "a", "one", 0, "429");
  assert.equal(clearFailure(cooldowns, "a", "one"), true);
  assert.equal(isCooling(cooldowns, "a", "one", 1), false);
  // Nothing to clear: reported so the caller does not log a false recovery.
  assert.equal(clearFailure(cooldowns, "a", "one"), false);
});

test("an entirely benched chain is probed once, soonest recovery first", () => {
  const cooldowns = new Map();
  markFailed(cooldowns, "a", "one", 0, "503"); // 1 min rung
  markFailed(cooldowns, "a", "two", 0, "429"); // 16 min rung
  const refs = [{ provider: "a", model: "one", priority: 1 }, { provider: "a", model: "two", priority: 2 }];
  const deps = { find: () => ({}), cooldowns, now: 1_000 };
  // Neither is usable through the ordinary chain, so the earlier one is probed.
  assert.deepEqual(resolveChain(refs, deps), []);
  assert.equal(nextToRecover(refs, deps)?.modelId, "one");
});

test("an empty account is never probed, and neither is the model that just failed", () => {
  const cooldowns = new Map();
  markFailed(cooldowns, "a", "one", 0, "402");
  markFailed(cooldowns, "a", "two", 0, "429");
  const refs = [{ provider: "a", model: "one", priority: 1 }, { provider: "a", model: "two", priority: 2 }];
  const deps = { find: () => ({}), cooldowns, now: 1_000 };
  // A billing wall does not refill because someone asked again.
  assert.equal(nextToRecover(refs, deps)?.modelId, "two");
  // The request that just failed is not its own probe.
  assert.equal(nextToRecover(refs, { ...deps, skip: "a/two" }), null);
  // A model pi cannot resolve, or an empty chain, is not a probe either.
  assert.equal(nextToRecover(refs, { ...deps, find: () => undefined }), null);
  assert.equal(nextToRecover([], deps), null);
});

test("nothing is probed when nothing is benched", () => {
  assert.equal(nextToRecover(chain, { find: () => ({}), cooldowns: new Map(), now: 0 }), null);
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

test("failover selects the fallback entry together with that entry's effort", () => {
  const models = [
    { provider: "fake", model: "primary", priority: 1, thinkingLevel: "high" as const },
    { provider: "fake", model: "fallback", priority: 2, thinkingLevel: "low" as const },
  ];
  assert.deepEqual(nextInChain(models, "fake/primary", { find: () => ({}), now: 0 }), {
    provider: "fake",
    modelId: "fallback",
    thinkingLevel: "low",
  });
});

test("failover signatures are read from provider text, not assumed", () => {
  assert.equal(detectFailoverError("Insufficient Balance"), "402");
  assert.equal(detectFailoverError("rate_limit_error: slow down"), "429");
  assert.equal(detectFailoverError("model_not_found"), "unsupported_model");
  assert.equal(detectFailoverError("Error: HTTP 503"), "503");
  assert.equal(detectFailoverError("connection reset by peer"), null);
  assert.equal(detectFailoverError(undefined), null);
});

test("a retry keeps its model on an overflow, but not on a rate or server wall", () => {
  assert.equal(retryFailoverCode("429 rate_limit reached"), "429");
  assert.equal(retryFailoverCode("insufficient balance"), "402");
  assert.equal(retryFailoverCode("Error: HTTP 503"), "503");
  assert.equal(retryFailoverCode("Error: HTTP 502"), "502");
  // An overflow is not the model's fault: pi's compact-and-retry keeps it.
  assert.equal(retryFailoverCode("context_length_exceeded"), null);
  // An unsupported model is left to the review path, not read as a wall.
  assert.equal(retryFailoverCode("unsupported model"), null);
  assert.equal(retryFailoverCode("connection reset by peer"), null);
  assert.equal(retryFailoverCode(undefined), null);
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

test("the output limit is trimmed so input plus output leaves the margin", () => {
  const payload = { model: "m", max_tokens: 943_718 };
  const capped = capOutputTokens(payload, {
    contextWindow: 1_048_576,
    estimatedInput: 265_148,
    margin: 65_536,
    floor: OUTPUT_FLOOR_TOKENS,
  });
  // 1_048_576 - 265_148 - 65_536 = 717_892
  assert.equal(capped.max_tokens, 717_892);
  // A new object: the caller's payload must not be mutated.
  assert.notEqual(capped, payload);
  assert.equal(payload.max_tokens, 943_718);
});

test("max_completion_tokens is capped too, and wins only when max_tokens is absent", () => {
  const options = { contextWindow: 100_000, estimatedInput: 20_000, margin: 10_000, floor: 1024 };
  assert.equal(capOutputTokens({ max_completion_tokens: 90_000 }, options).max_completion_tokens, 70_000);
  const both = capOutputTokens({ max_tokens: 90_000, max_completion_tokens: 90_000 }, options);
  assert.equal(both.max_tokens, 70_000);
  assert.equal(both.max_completion_tokens, 90_000);
});

test("a request that already fits is left untouched", () => {
  const payload = { max_tokens: 4096 };
  assert.equal(
    capOutputTokens(payload, { contextWindow: 100_000, estimatedInput: 1000, margin: 65_536, floor: 1024 }),
    payload,
  );
});

test("nothing to cap: no field, no window, no estimate, or no margin", () => {
  const full = { contextWindow: 100_000, estimatedInput: 90_000, margin: 65_536, floor: 1024 };
  const bare = { model: "m" };
  assert.equal(capOutputTokens(bare, full), bare);
  const zero = { max_tokens: 0 };
  assert.equal(capOutputTokens(zero, full), zero);
  const payload = { max_tokens: 50_000 };
  assert.equal(capOutputTokens(payload, { ...full, contextWindow: undefined }), payload);
  assert.equal(capOutputTokens(payload, { ...full, contextWindow: 0 }), payload);
  assert.equal(capOutputTokens(payload, { ...full, contextWindow: Number.NaN }), payload);
  assert.equal(capOutputTokens(payload, { ...full, estimatedInput: undefined }), payload);
  assert.equal(capOutputTokens(payload, { ...full, estimatedInput: Number.POSITIVE_INFINITY }), payload);
  assert.equal(capOutputTokens(payload, { ...full, margin: 0 }), payload);
  assert.equal(capOutputTokens(payload, { ...full, margin: -1 }), payload);
});

test("a cap below the floor is abandoned for pi's compaction", () => {
  const payload = { max_tokens: 50_000 };
  // 100_000 - 99_000 - 500 = 500 < 1024
  assert.equal(capOutputTokens(payload, { contextWindow: 100_000, estimatedInput: 99_000, margin: 500, floor: 1024 }), payload);
  // 100_000 - 98_000 - 500 = 1500 >= 1024, so it caps to 1500.
  assert.equal(
    capOutputTokens(payload, { contextWindow: 100_000, estimatedInput: 98_000, margin: 500, floor: 1024 }).max_tokens,
    1500,
  );
});

test("a limit is never increased", () => {
  const payload = { max_tokens: 100 };
  const capped = capOutputTokens(payload, { contextWindow: 1_000_000, estimatedInput: 1000, margin: 65_536, floor: 1024 });
  assert.equal(capped, payload);
});

test("a bare status code is a status code, whichever way round it is written", () => {
  // pi reports a provider error with an empty body as "<code> status code (no body)".
  // That form was missed, so a bare 429 never failed over and pi spent its own
  // retries on the same model.
  assert.equal(detectFailoverError("429 status code (no body)"), "429");
  assert.equal(detectFailoverError("503 status code (no body)"), "503");
  assert.equal(detectFailoverError("Request failed with status code 429"), "429");
  // The leading-number form must not turn ordinary text into a wall: a token
  // count or a line number is not a status.
  assert.equal(detectFailoverError("429 tokens remaining"), null);
  assert.equal(detectFailoverError("line 429 failed"), null);
  // Context overflow still owns its own path.
  assert.equal(retryFailoverCode("429 status code (no body)"), "429");
  assert.equal(retryFailoverCode("maximum context length is 8192 tokens"), null);
});

const knownAll = (p: string, m: string) => ({ provider: p, id: m });

test("a role with nowhere to go says why, and the reason names the fix", () => {
  const now = 1_000_000;
  const single = [{ provider: "a", model: "one", priority: 1 }];
  assert.deepEqual(
    explainDeadEnd(single, "a/one", "worker", { find: knownAll, now }),
    { reason: "single", text: "no other model is in the worker chain — add one with /autorouter worker" },
  );

  // Two entries, but the other one is cooling: the fix is to wait, and saying
  // how long is the difference between a wait and a mystery.
  const pair = [...single, { provider: "b", model: "two", priority: 2 }];
  const cooldowns = new Map();
  markFailed(cooldowns, "b", "two", now, "429");
  const cooling = explainDeadEnd(pair, "a/one", "worker", { find: knownAll, now, cooldowns });
  assert.equal(cooling?.reason, "cooling");
  assert.match(cooling!.text, /^every other worker model is cooling down — b\/two recovers in 16 min$/);

  // A billing wall is not a timer: it needs a top-up, so it is not reported as a wait.
  const billing = new Map();
  markFailed(billing, "b", "two", now, "402");
  const out = explainDeadEnd(pair, "a/one", "worker", { find: knownAll, now, cooldowns: billing });
  assert.equal(out?.reason, "billing");
  assert.match(out!.text, /out of credit \(402\): b\/two$/);

  // Nothing is benched, so the entries simply are not models pi can switch to.
  const missing = explainDeadEnd(pair, "a/one", "worker", {
    find: (p: string, m: string) => (m === "one" ? { provider: p, id: m } : undefined),
    now,
  });
  assert.equal(missing?.reason, "uncatalogued");
  assert.match(missing!.text, /not in pi's model catalog: b\/two$/);
});

test("no dead end when failover does have somewhere to go", () => {
  const now = 1_000_000;
  const pair = [
    { provider: "a", model: "one", priority: 1 },
    { provider: "b", model: "two", priority: 2 },
  ];
  assert.equal(explainDeadEnd(pair, "a/one", "worker", { find: knownAll, now }), null);
  // The failing model itself is never offered as its own fallback.
  assert.equal(explainDeadEnd(pair, "b/two", "worker", { find: knownAll, now, skip: "b/two" }), null);
  // Without a registry there is no way to know what is usable, so nothing is claimed.
  assert.equal(explainDeadEnd(pair, "a/one", "worker", { now }), null);
  assert.equal(explainDeadEnd([], "a/one", "worker", { find: knownAll, now })?.reason, "single");
});

test("a model dropped for the session is not chosen when its cooldown expires", () => {
  const now = 1_000_000;
  const pair = [
    { provider: "a", model: "one", priority: 1 },
    { provider: "b", model: "two", priority: 2 },
  ];
  const cooldowns = new Map();
  const discarded = new Set(["a/one"]);
  // Its bench has long expired: a cooldown alone would let it back in.
  markFailed(cooldowns, "a", "one", now - 10 * 60 * 60_000, "429");
  const picked = resolveChain(pair, { find: knownAll, cooldowns, discarded, now });
  assert.deepEqual(picked.map((m) => m.modelId), ["two"], "the dropped head must stay out");

  // With nothing healthy left, the probe may still reach it: one request that
  // might recover beats refusing to work at all.
  const all = resolveChain(pair, { find: knownAll, cooldowns, discarded: new Set(["a/one", "b/two"]), now });
  assert.deepEqual(all, []);
  const probe = nextToRecover(pair, { find: knownAll, cooldowns, discarded: new Set(["a/one", "b/two"]), now });
  assert.equal(probe?.modelId, "one", "the soonest-recovering entry is worth one probe");
});

test("a dead end caused by dropped models names the way back", () => {
  const now = 1_000_000;
  const pair = [
    { provider: "a", model: "one", priority: 1 },
    { provider: "b", model: "two", priority: 2 },
  ];
  // No cooldown at all: the only reason there is nowhere to go is the drop.
  const dead = explainDeadEnd(pair, "a/one", "worker", { find: knownAll, now, discarded: new Set(["b/two"]) });
  assert.equal(dead?.reason, "discarded");
  assert.match(dead!.text, /were dropped after failing this session: b\/two — \/autorouter reset brings them back$/);
});

test("a dropped model is never described as recovering on a timer", () => {
  const now = 1_000_000;
  const pair = [
    { provider: "a", model: "one", priority: 1 },
    { provider: "b", model: "two", priority: 2 },
  ];
  // The ordinary case after a failover: markFailed sets a cooldown AND the drop,
  // so the entry is both cooling and dropped. Telling the user it "recovers in N
  // min" promises something the drop does not allow.
  const cooldowns = new Map();
  markFailed(cooldowns, "b", "two", now, "429");
  const dead = explainDeadEnd(pair, "a/one", "worker", {
    find: knownAll,
    now,
    cooldowns,
    discarded: new Set(["b/two"]),
  });
  assert.equal(dead?.reason, "discarded");
  assert.doesNotMatch(dead!.text, /recovers in/);
  assert.match(dead!.text, /\/autorouter reset brings them back$/);

  // A cooling model that was not dropped is still described as cooling.
  const mixed = [{ provider: "a", model: "one", priority: 1 },
                 { provider: "b", model: "two", priority: 2 },
                 { provider: "c", model: "three", priority: 3 }];
  const coolingTwo = new Map();
  markFailed(coolingTwo, "b", "two", now, "429");
  markFailed(coolingTwo, "c", "three", now, "429");
  const out = explainDeadEnd(mixed, "a/one", "worker", {
    find: knownAll,
    now,
    cooldowns: coolingTwo,
    discarded: new Set(["c/three"]),
  });
  assert.equal(out?.reason, "cooling");
  assert.match(out!.text, /b\/two recovers in/);
  assert.doesNotMatch(out!.text, /c\/three/);
});
