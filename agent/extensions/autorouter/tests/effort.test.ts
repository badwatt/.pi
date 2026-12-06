import assert from "node:assert/strict";
import { test } from "node:test";
import { effectiveThinkingLevel, supportedThinkingLevels } from "../src/effort.ts";

const model = {
  provider: "fake",
  id: "reasoner",
  reasoning: true,
  thinkingLevelMap: { off: null, minimal: "low", xhigh: "xhigh" },
};

test("known models expose only levels their catalog metadata supports", () => {
  assert.deepEqual(supportedThinkingLevels(model), ["minimal", "low", "medium", "high", "xhigh"]);
  assert.deepEqual(supportedThinkingLevels({ provider: "fake", id: "plain", reasoning: false }), ["off"]);
  assert.equal(supportedThinkingLevels(undefined), null);
});

test("a per-entry effort overrides the request only when supported", () => {
  assert.equal(effectiveThinkingLevel("medium", "xhigh", model), "xhigh");
  assert.equal(effectiveThinkingLevel("medium", "max", model), "medium");
  assert.equal(effectiveThinkingLevel("medium", undefined, model), "medium");
});
