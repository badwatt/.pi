/**
 * Which model the usage gauges answer for.
 *
 * The rule the user asked for: the bars belong to the model that is selected.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { pickGaugeModel } from "../core.ts";

const ollama = { provider: "ollama-cloud", id: "glm-5.4" };
const opencode = { provider: "opencode-go", id: "minimax-m4" };

test("the selected model wins over the one that answered last", () => {
  // The reported bug: selection back on ollama-cloud, transcript remembering the
  // opencode-go worker, and the bar showing opencode\u2019s quota.
  assert.equal(pickGaugeModel(ollama, true, opencode), ollama);
  assert.equal(pickGaugeModel(opencode, true, ollama), opencode);
});

test("a selector without a provider falls back to the model that answered", () => {
  // The router\u2019s virtual model is a selector: it owns no quota, so the last
  // dispatched model is the only honest answer.
  const router = { provider: "autorouter", id: "auto" };
  assert.equal(pickGaugeModel(router, false, opencode), opencode);
  assert.equal(pickGaugeModel(router, false, null), router);
  assert.equal(pickGaugeModel(null, false, opencode), opencode);
});

test("nothing known is null, not invented", () => {
  assert.equal(pickGaugeModel(null, false, null), null);
});
