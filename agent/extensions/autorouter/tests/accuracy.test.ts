import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyAccuracy, formatAccuracy, noteEffort, noteEscalation } from "../src/accuracy.ts";

test("a fresh session reports nothing rather than zeros", () => {
  assert.equal(formatAccuracy(emptyAccuracy()), "");
});

test("only the verdicts that ran are listed", () => {
  const accuracy = emptyAccuracy();
  noteEffort(accuracy, "direct");
  noteEffort(accuracy, "direct");
  assert.equal(formatAccuracy(accuracy), "effort direct 2");
  noteEffort(accuracy, "plan");
  assert.equal(formatAccuracy(accuracy), "effort direct 2 · plan 1");
});

test("a direct that needed the boss is counted as an escalation", () => {
  const accuracy = emptyAccuracy();
  for (let i = 0; i < 4; i += 1) noteEffort(accuracy, "direct");
  noteEscalation(accuracy, "direct");
  noteEscalation(accuracy, "direct");
  assert.equal(formatAccuracy(accuracy), "effort direct 4 (2 escalated)");
});

test("plan never reports escalations: it already started with the boss", () => {
  const accuracy = emptyAccuracy();
  noteEffort(accuracy, "plan");
  // The caller guards this, but the formatter must not invent a column either.
  noteEscalation(accuracy, "plan");
  assert.equal(formatAccuracy(accuracy), "effort plan 1");
});
