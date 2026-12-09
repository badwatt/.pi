import assert from "node:assert/strict";
import { test } from "node:test";
import { buildEffortContext, effortWhenUnavailable, mapEffort } from "../src/classifier.ts";

const answer = (choice: string, probabilities?: Record<string, number>, confidence?: number) => ({
  stopReason: "stop",
  answers: { effort: { type: "choice", choice, ...(probabilities ? { probabilities } : {}), ...(confidence !== undefined ? { confidence } : {}) } },
});

test("the question asks for exactly one of three named criteria", () => {
  const ctx = buildEffortContext("refactor the parser");
  // A question is not a plan: `answer` is its own verdict, so the classifier is
  // never forced to call a question a plan.
  assert.deepEqual(Object.keys(ctx.questions.effort.criteria), ["answer", "direct", "plan"]);
  assert.equal(ctx.state.prompt, "refactor the parser");
});

test("the answer maps onto the verdict, and uncertainty plans", () => {
  assert.equal(mapEffort(answer("direct", { direct: 0.9 }), 0.5)?.effort, "direct");
  assert.equal(mapEffort(answer("plan", { plan: 0.7 }), 0.5)?.effort, "plan");
  // Below the bar the router does not gamble the expensive model.
  assert.equal(mapEffort(answer("direct", { direct: 0.3 }), 0.5)?.effort, "plan");
  assert.equal(mapEffort(answer("direct", { direct: 0.3 }), 0.5)?.confidence, 0.3);
});

test("a malformed or failed answer yields no verdict", () => {
  assert.equal(mapEffort(null, 0.5), null);
  assert.equal(mapEffort({ stopReason: "error", answers: {} }, 0.5), null);
  assert.equal(mapEffort(answer("maybe", { maybe: 1 }), 0.5), null);
  assert.equal(mapEffort({ stopReason: "stop", answers: { effort: { type: "bool", probability: 1 } } }, 0.5), null);
});

test("a broken classifier does not escalate every task to the boss", () => {
  // Configured but silent (every endpoint failed or is cooling): the worker
  // starts, because the user asked for routing, not for planning every turn.
  assert.equal(effortWhenUnavailable(true), "direct");
  // No classifier configured at all: planning every turn is the documented
  // behaviour and stays that way.
  assert.equal(effortWhenUnavailable(false), "plan");
});

test("a question is classified as answer, not as a plan", () => {
  const verdict = mapEffort(answer("answer", { answer: 0.9 }), 0.5);
  assert.equal(verdict?.effort, "answer");
});

test("a doubtful answer plans: swallowing work is worse than a cheap boss turn", () => {
  const verdict = mapEffort(answer("answer", { answer: 0.2 }), 0.5);
  assert.equal(verdict?.effort, "plan");
});

test("an unknown choice is still no verdict at all", () => {
  assert.equal(mapEffort(answer("chat" as never), 0.5), null);
});
