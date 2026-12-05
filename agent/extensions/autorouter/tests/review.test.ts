import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildReviewContext,
  mapReview,
  reviewPolicy,
} from "../src/review.ts";

const policy = (over: Partial<Parameters<typeof reviewPolicy>[0]> = {}) =>
  reviewPolicy({ changed: true, complex: true, filesTouched: 2, simpleMinFiles: 0, onComplex: true, ...over });

test("a worker that changed nothing is reviewed without asking anyone", () => {
  // No model can be consulted about work that does not exist.
  assert.equal(policy({ changed: false }), "review-now");
  assert.equal(policy({ changed: false, complex: false }), "review-now");
  assert.equal(policy({ changed: false, onComplex: false }), "review-now");
});

test("a complex task asks the decision model", () => {
  assert.equal(policy(), "ask-model");
  assert.equal(policy({ complex: true }), "ask-model");
});

test("complex review can be turned off; nothing-changed still reviews", () => {
  assert.equal(policy({ onComplex: false }), "skip");
  assert.equal(policy({ onComplex: false, changed: false }), "review-now");
});

test("simple tasks are skipped by default", () => {
  assert.equal(policy({ complex: false }), "skip");
  assert.equal(policy({ complex: false, filesTouched: 40 }), "skip");
});

test("the simple-task threshold is opt-in and file-counted", () => {
  const th = { complex: false, simpleMinFiles: 5 };
  assert.equal(policy({ ...th, filesTouched: 4 }), "skip");
  assert.equal(policy({ ...th, filesTouched: 5 }), "ask-model");
  assert.equal(policy({ ...th, filesTouched: 40 }), "ask-model");
});

test("the question carries the task, the plan and the changes", () => {
  const ctx = buildReviewContext("harden the auth flow", "split token and session", "files: a.ts");
  assert.equal(ctx.questions.review.type, "bool");
  assert.deepEqual(Object.keys(ctx.questions.review.criteria), ["yes", "no"]);
  assert.equal(ctx.state.task, "harden the auth flow");
  assert.equal(ctx.state.plan, "split token and session");
  assert.equal(ctx.state.changes, "files: a.ts");
});

test("a confident yes reviews, a confident no does not", () => {
  const answer = (probability: number) => ({
    stopReason: "stop",
    answers: { review: { type: "bool", probability } },
  });
  assert.equal(mapReview(answer(0.9), 0.7)?.review, true);
  assert.equal(mapReview(answer(0.05), 0.7)?.review, false);
  // `confidence` is the decisiveness of the verdict, not the raw probability.
  assert.equal(mapReview(answer(0.05), 0.7)?.confidence, 0.95);
  assert.equal(mapReview(answer(0.9), 0.7)?.confidence, 0.9);
});

test("a doubtful no reviews anyway: looking costs a turn, not looking costs the result", () => {
  const answer = (probability: number) => ({
    stopReason: "stop",
    answers: { review: { type: "bool", probability } },
  });
  // 55% decisive at a 0.7 bar: not a no.
  assert.equal(mapReview(answer(0.45), 0.7)?.review, true);
  assert.equal(mapReview(answer(0.35), 0.7)?.review, true);
  // Clear enough at the same bar.
  assert.equal(mapReview(answer(0.1), 0.7)?.review, false);
  // A lenient bar accepts even a near coin flip; that is why the review has its
  // own, stricter default instead of reusing the effort threshold.
  assert.equal(mapReview(answer(0.45), 0.1)?.review, false);
});

test("a malformed or failed answer yields no verdict, which the caller treats as review", () => {
  assert.equal(mapReview(null, 0.5), null);
  assert.equal(mapReview({ stopReason: "error", answers: {} }, 0.5), null);
  assert.equal(mapReview({ stopReason: "stop", answers: {} }, 0.5), null);
  assert.equal(mapReview({ stopReason: "stop", answers: { review: { type: "refusal" } } }, 0.5), null);
  assert.equal(mapReview({ stopReason: "stop", answers: { review: { type: "bool" } } }, 0.5), null);
});
