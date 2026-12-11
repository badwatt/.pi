import assert from "node:assert/strict";
import { test } from "node:test";
import { createState } from "../src/phases.ts";
import { phaseInstruction } from "../src/prompts.ts";
import { withSystemInstruction } from "../src/system-prompt.ts";
import { clip } from "../src/truncate.ts";

test("the request transcript carries the active role and delegated task", () => {
  const base = [{ role: "system", content: "base instructions", metadata: "preserved" }];
  const bossMessages = withSystemInstruction(base, "## Role: BOSS");
  assert.match(bossMessages?.[0]?.content ?? "", /base instructions/);
  assert.match(bossMessages?.[0]?.content ?? "", /Role: BOSS/);
  assert.equal(bossMessages?.[0]?.metadata, "preserved");

  const workerMessages = withSystemInstruction(base, "## Role: WORKER\nTask: fix the provider handoff");
  assert.match(workerMessages?.[0]?.content ?? "", /Role: WORKER/);
  assert.match(workerMessages?.[0]?.content ?? "", /fix the provider handoff/);
  assert.doesNotMatch(workerMessages?.[0]?.content ?? "", /Role: BOSS/);
  assert.equal(withSystemInstruction(base, undefined), undefined);
  assert.equal(withSystemInstruction([{ role: "user", content: "request" }], "instruction"), undefined);
});

/**
 * Ceilings: measured with the fixed state below, then rounded up ~5% — tight
 * enough that a careless +100-byte addition to a rule is caught, loose enough
 * for a rewording that keeps the length. Measured 1653 / 855 / 1130 / 926 / 518 /
 * 746 / 390 / 883 / 495 bytes (plan, workPlain, workPlan, workNoAskBoss, reviewFailure,
 * reviewChanges, reviewQuestion, reviewPartial, answer).
 */
const BUDGET = {
  plan: 1_740,
  workPlain: 900,
  workPlan: 1_190,
  workNoAskBoss: 975,
  reviewFailure: 545,
  reviewChanges: 785,
  reviewQuestion: 410,
  reviewPartial: 930,
  answer: 520,
} as const;

const fixedState = () => {
  const state = createState(2, null, 2);
  state.task = "fix the login redirect";
  state.plan = "1. Read the handler.\n2. Fix the loop.\n3. Run the tests.";
  state.steps = [
    { n: 1, text: "Read the handler." },
    { n: 2, text: "Fix the loop." },
    { n: 3, text: "Run the tests." },
  ];
  state.doneSteps = [1, 2];
  state.lastError = "tool error: tests failed";
  state.bossQuestion = "postgres or sqlite?";
  return state;
};

/** One rendered instruction and its ceiling, so a failure names the case. */
const rendered = (name: keyof typeof BUDGET, build: (state: ReturnType<typeof fixedState>) => void): void => {
  const state = fixedState();
  build(state);
  // Rendered with the longer tool name: that is what a session with the ask-user-question
  // extension gets, and the budget is only worth something if it guards the real text.
  const text = phaseInstruction(state, "ask_user_question") ?? "";
  const bytes = Buffer.byteLength(text, "utf8");
  assert.ok(bytes <= BUDGET[name], `${name}: ${bytes} bytes exceed the ${BUDGET[name]}-byte budget`);
};

/**
 * The instruction is appended to pi's system prompt on EVERY request of a router
 * phase, so every boss and worker turn pays these bytes. A rule that grows has to
 * earn it.
 */
test("phase instructions stay under their byte budget", () => {
  rendered("plan", (state) => { state.phase = "plan"; });
  rendered("workPlain", (state) => { state.phase = "work"; state.plan = null; state.steps = []; });
  rendered("workPlan", (state) => { state.phase = "work"; });
  rendered("workNoAskBoss", (state) => { state.phase = "work"; state.maxAskBoss = 0; });
  rendered("reviewFailure", (state) => { state.phase = "review"; state.reviewReason = "failure"; });
  rendered("reviewChanges", (state) => {
    state.phase = "review";
    state.reviewReason = "changes";
    state.changeSummary = "files: a.ts";
  });
  rendered("reviewQuestion", (state) => { state.phase = "review"; state.reviewReason = "question"; });
  rendered("answer", (state) => { state.phase = "answer"; });
  rendered("reviewPartial", (state) => {
    state.phase = "review";
    state.reviewReason = "partial";
    state.changeSummary = "files: a.ts";
    state.partial = { reason: "npm is not installed", unverified: ["npm test", "npm run build"] };
  });
});

test("a cut change summary says how much was left out", () => {
  const state = createState(2, null, 2);
  state.phase = "review";
  state.reviewReason = "changes";
  state.changeSummary = "x".repeat(20_000);
  const out = phaseInstruction(state) ?? "";
  assert.match(out, /truncated\)/);
  assert.match(out, /\(12000 more characters/);
  assert.ok(Buffer.byteLength(out, "utf8") < 20_000, "the cut prompt must be smaller than the input");
});

test("a short change summary is delivered untouched", () => {
  const state = createState(2, null, 2);
  state.phase = "review";
  state.reviewReason = "changes";
  state.changeSummary = "files: a.ts";
  const out = phaseInstruction(state) ?? "";
  assert.doesNotMatch(out, /truncated/);
});

test("a cut failure message tells the reviewer it was cut", () => {
  const state = createState(2, null, 2);
  state.phase = "review";
  state.reviewReason = "failure";
  // The router stores the error already clipped at 500, so the prompt shows a
  // partial error only when the marker survived that first cut.
  state.lastError = clip("boom: ".repeat(400), 500);
  const out = phaseInstruction(state) ?? "";
  assert.match(out, /truncated\)/);
  assert.match(out, /more characters/);
});

test("a short failure message reaches the reviewer untouched", () => {
  const state = createState(2, null, 2);
  state.phase = "review";
  state.reviewReason = "failure";
  state.lastError = "tool error: tests failed";
  const out = phaseInstruction(state) ?? "";
  assert.doesNotMatch(out, /truncated/);
  assert.match(out, /tests failed/);
});
