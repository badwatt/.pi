import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildFailoverContext,
  createCooldowns,
  listFailoverCandidates,
  mapFailoverChoice,
  markModelFailed,
  modelKey,
  remainingCooldownMs,
} from "../src/failover.ts";

const config = {
  tiers: {
    fast: { label: "Fast", description: "", models: [
      { provider: "a", model: "one", priority: 3 },
      { provider: "a", model: "two", priority: 1 },
      { provider: "b", model: "three", priority: 2 },
    ] },
    smart: { label: "Smart", description: "", models: [] },
  },
} as any;

const registry = (known: string[]) => ({
  find: (provider: string, model: string) => (known.includes(modelKey(provider, model)) ? { provider, model } : undefined),
});

test("a credit failure cools on the billing horizon, a rate limit keeps the ladder", () => {
  const now = 1_000_000;
  const billing = createCooldowns();
  markModelFailed(billing, "p", "m", now, "402", 6 * 60 * 60_000);
  assert.equal(remainingCooldownMs(billing, "p", "m", now), 6 * 60 * 60_000);

  const rate = createCooldowns();
  markModelFailed(rate, "p", "m", now, "429");
  assert.equal(remainingCooldownMs(rate, "p", "m", now), 16 * 60_000);
});

test("candidates come back in priority order, minus the failed model and cooled ones", () => {
  const now = 1_000_000;
  const cooldowns = createCooldowns();
  const known = registry(["a/one", "a/two", "b/three"]);
  assert.deepEqual(
    listFailoverCandidates("fast", config, known, cooldowns, now, "a/two").map((c) => c.modelId),
    ["three", "one"],
  );
  markModelFailed(cooldowns, "b", "three", now, "429");
  assert.deepEqual(
    listFailoverCandidates("fast", config, known, cooldowns, now, "a/two").map((c) => c.modelId),
    ["one"],
  );
  // A model the registry does not know is never offered.
  assert.deepEqual(listFailoverCandidates("fast", config, registry(["a/one"]), createCooldowns(), now).map((c) => c.modelId), ["one"]);
});

test("the failover question keys on provider/model and rejects answers outside the list", () => {
  const candidates = [
    { provider: "a", modelId: "one", cost: 0.24, contextWindow: 65_536 },
    { provider: "b", modelId: "three" },
  ];
  const context = buildFailoverContext("fix the parser", { provider: "a", model: "two", code: "402" }, candidates);
  assert.deepEqual(Object.keys(context.questions.next_model.criteria), ["a/one", "b/three"]);
  assert.match(context.questions.next_model.criteria["a/one"]!, /\$0\.24.*65k context/);
  assert.match(context.questions.next_model.criteria["b/three"]!, /price unknown/);
  assert.equal(context.state.failed_model, "a/two");

  const keys = ["a/one", "b/three"];
  const answer = (choice: string) => ({ stopReason: "stop", answers: { next_model: { type: "choice", choice } } });
  assert.equal(mapFailoverChoice(answer("b/three"), keys), "b/three");
  assert.equal(mapFailoverChoice(answer("z/nope"), keys), null);
  assert.equal(mapFailoverChoice({ stopReason: "error", answers: {} }, keys), null);
  assert.equal(mapFailoverChoice(null, keys), null);
});
