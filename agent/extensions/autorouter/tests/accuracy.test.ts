import assert from "node:assert/strict";
import { test } from "node:test";
import {
  HINT_MIN_SAMPLE,
  accuracyHint,
  emptyAccuracy,
  formatAccuracy,
  noteEffort,
  noteOutcome,
} from "../src/accuracy.ts";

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

test("no recommendation before there is a sample to judge", () => {
  const accuracy = emptyAccuracy();
  for (let i = 0; i < HINT_MIN_SAMPLE - 1; i += 1) noteEffort(accuracy, "direct");
  noteOutcome(accuracy, "direct", "asked");
  // 1 of 4 would trip the share, but four turns are not evidence.
  assert.equal(accuracyHint(accuracy), "");
});

test("a high share of asked direct turns recommends raising minConfidence", () => {
  const accuracy = emptyAccuracy();
  for (let i = 0; i < 5; i += 1) noteEffort(accuracy, "direct");
  noteOutcome(accuracy, "direct", "asked");
  noteOutcome(accuracy, "direct", "asked");
  assert.equal(
    accuracyHint(accuracy),
    "2/5 direct tasks had to ask the boss for a decision — consider raising routing.minConfidence",
  );
});

test("reviews alone never recommend anything: they are not routing evidence", () => {
  const accuracy = emptyAccuracy();
  for (let i = 0; i < 10; i += 1) noteEffort(accuracy, "direct");
  for (let i = 0; i < 10; i += 1) noteOutcome(accuracy, "direct", "reviewed");
  assert.equal(accuracyHint(accuracy), "");
});

test("planning every turn recommends nothing about the classifier", () => {
  const accuracy = emptyAccuracy();
  for (let i = 0; i < 10; i += 1) noteEffort(accuracy, "plan");
  assert.equal(accuracyHint(accuracy), "");
});
