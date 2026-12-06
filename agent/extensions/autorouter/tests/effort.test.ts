import assert from "node:assert/strict";
import { test } from "node:test";
import { effectiveThinkingLevel, hasKnownReasoningMetadata } from "../src/effort.ts";

test("only an explicit reasoning flag is passed to Pi's support resolver", () => {
  assert.equal(hasKnownReasoningMetadata({ reasoning: true }), true);
  assert.equal(hasKnownReasoningMetadata({ reasoning: false }), true);
  assert.equal(hasKnownReasoningMetadata({}), false);
  assert.equal(hasKnownReasoningMetadata(undefined), false);
});

test("a per-entry effort overrides the request only when Pi marks it supported", () => {
  const supported = ["minimal", "low", "medium", "high", "xhigh"] as const;
  assert.equal(effectiveThinkingLevel("medium", "xhigh", supported), "xhigh");
  assert.equal(effectiveThinkingLevel("medium", "max", supported), "medium");
  assert.equal(effectiveThinkingLevel("medium", undefined, supported), "medium");
  assert.equal(effectiveThinkingLevel("medium", "high", undefined), "medium");
});
