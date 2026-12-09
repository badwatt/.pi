import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyAccuracy, formatAccuracy, noteEffort, noteOutcome } from "../src/accuracy.ts";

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

test("a decision the worker had to ask for is a routing miss", () => {
  const accuracy = emptyAccuracy();
  for (let i = 0; i < 4; i += 1) noteEffort(accuracy, "direct");
  noteOutcome(accuracy, "direct", "asked");
  assert.equal(formatAccuracy(accuracy), "effort direct 4 (1 asked)");
});

test("a review is reported apart from a misrouting, not mixed with it", () => {
  const accuracy = emptyAccuracy();
  for (let i = 0; i < 5; i += 1) noteEffort(accuracy, "direct");
  noteOutcome(accuracy, "direct", "asked");
  noteOutcome(accuracy, "direct", "reviewed");
  noteOutcome(accuracy, "direct", "reviewed");
  assert.equal(formatAccuracy(accuracy), "effort direct 5 (1 asked, 2 reviewed)");
});

test("plan never reports outcomes: it already started with the boss", () => {
  const accuracy = emptyAccuracy();
  noteEffort(accuracy, "plan");
  noteOutcome(accuracy, "plan", "asked");
  noteOutcome(accuracy, "plan", "reviewed");
  assert.equal(formatAccuracy(accuracy), "effort plan 1");
});
