import assert from "node:assert/strict";
import { test } from "node:test";
import { gitShowsChange } from "../src/changes.ts";
import {
  buildReviewContext,
  mapReview,
  renderPlanSteps,
  reviewPolicy,
  stepOverride,
} from "../src/review.ts";

const policy = (over: Partial<Parameters<typeof reviewPolicy>[0]> = {}) =>
  reviewPolicy({
    edited: true,
    commandsOnly: false,
    treeChanged: true,
    complex: true,
    filesTouched: 2,
    simpleMinFiles: 0,
    onComplex: true,
    alreadyReviewed: false,
    ...over,
  });

test("the review line shows the plan with what the worker says it finished", () => {
  assert.equal(
    renderPlanSteps([
      { n: 1, text: "read the module", done: true },
      { n: 2, text: "edit it", done: true },
      { n: 3, text: "run the tests", done: false },
    ]),
    "Plan steps: [DONE] 1. read the module [DONE] 2. edit it [ ] 3. run the tests",
  );
});

test("no steps means no plan line at all", () => {
  assert.equal(renderPlanSteps([]), "");
  assert.equal(renderPlanSteps(undefined), "");
});

test("the review context carries the plan line only when there are steps", () => {
  const without = buildReviewContext("task", "plan", "changes");
  assert.equal("steps" in without.state, false);
  const withSteps = buildReviewContext("task", "plan", "changes", [
    { n: 1, text: "a", done: false },
  ]);
  assert.equal(withSteps.state.steps, "Plan steps: [ ] 1. a");
  // The rest of the context is unchanged.
  assert.equal(withSteps.state.task, "task");
  assert.equal(withSteps.state.changes, "changes");
});

test("an unfinished plan forces a review, a finished one leaves the policy alone", () => {
  assert.equal(stepOverride("skip", { done: 1, total: 3 }, true), "review-now");
  assert.equal(stepOverride("ask-model", { done: 2, total: 3 }, true), "review-now");
  // Every step marked: the ordinary policy decides.
  assert.equal(stepOverride("ask-model", { done: 3, total: 3 }, true), "ask-model");
  assert.equal(stepOverride("skip", { done: 3, total: 3 }, true), "skip");
});

test("a worker that ignored the protocol proves nothing, so the policy stands", () => {
  assert.equal(stepOverride("skip", { done: 0, total: 3 }, false), "skip");
  assert.equal(stepOverride("ask-model", { done: 0, total: 3 }, false), "ask-model");
  // No plan at all: nothing to be held to.
  assert.equal(stepOverride("skip", { done: 0, total: 0 }, true), "skip");
});

test("a worker that touched nothing at all is reviewed without asking anyone", () => {
  // No model can be consulted about work that does not exist.
  assert.equal(policy({ edited: false, commandsOnly: false, treeChanged: false }), "review-now");
  assert.equal(policy({ edited: false, commandsOnly: false, complex: false }), "review-now");
  assert.equal(policy({ edited: false, commandsOnly: false, onComplex: false }), "review-now");
});

test("commands alone are not a change: the tree decides", () => {
  // The false positive this rule exists for: a commit or a move runs git, edits
  // no file through a tool, and used to be sent off for a code review.
  assert.equal(policy({ edited: false, commandsOnly: true, treeChanged: false }), "skip");
  // `sed -i` and redirections DO change the tree, and that is a real change.
  assert.equal(policy({ edited: false, commandsOnly: true, treeChanged: true }), "ask-model");
});

test("an already-reviewed tree is never reviewed twice", () => {
  assert.equal(policy({ alreadyReviewed: true }), "skip");
  assert.equal(policy({ alreadyReviewed: true, edited: false, commandsOnly: false }), "skip");
  assert.equal(policy({ alreadyReviewed: true, treeChanged: true }), "skip");
});

test("a complex task with edited files asks the decision model", () => {
  assert.equal(policy(), "ask-model");
  assert.equal(policy({ complex: true }), "ask-model");
});

test("complex review can be turned off; nothing-changed still reviews", () => {
  assert.equal(policy({ onComplex: false }), "skip");
  assert.equal(policy({ onComplex: false, edited: false, commandsOnly: false }), "review-now");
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
  assert.deepEqual(Object.keys(ctx.questions.review.criteria), ["true", "false"]);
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

test("git shows a change only when an output has content", () => {
  assert.equal(gitShowsChange("", "", ""), false);
  assert.equal(gitShowsChange(null, undefined, "  \n"), false);
  assert.equal(gitShowsChange(" M a.ts", "", ""), true);
  assert.equal(gitShowsChange("", "", "diff --git a/x b/x"), true);
});
