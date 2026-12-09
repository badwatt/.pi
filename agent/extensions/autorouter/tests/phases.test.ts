import assert from "node:assert/strict";
import { roleForPhase } from "../src/router.ts";
import { test } from "node:test";
import {
  awaitUser,
  createState,
  correctionIsUnresolved,
  finish,
  handoffToWork,
  markAnswered,
  needsReview,
  phaseForEffort,
  isBossPhase,
  parseSteps,
  recordDoneSteps,
  recordPartial,
  recordTask,
  recordToolResult,
  startBossQuestion,
  startChangeReview,
  startPartialReview,
  startAnswer,
  startPlan,
  startReview,
  startWork,
  stepsProgress,
  unfinishedSteps,
} from "../src/phases.ts";

const boss = { provider: "p", modelId: "boss" };
const worker = { provider: "p", modelId: "worker" };

test("a simple task starts on the worker, a planned one on the boss", () => {
  assert.equal(phaseForEffort("direct"), "work");
  assert.equal(phaseForEffort("plan"), "plan");
});

test("the boss hands the task to the worker with the plan attached", () => {
  const s = createState(2);
  startPlan(s, boss);
  assert.equal(s.phase, "plan");
  assert.equal(handoffToWork(s, worker, "fix the parser"), true);
  assert.equal(s.phase, "work");
  assert.equal(s.plan, "fix the parser");
  assert.equal(s.worker?.modelId, "worker");
});

test("a no-progress correction after change review stays unresolved", () => {
  const s = createState(2);
  startWork(s, worker);
  assert.equal(startChangeReview(s, boss, "reviewed diff"), true);
  assert.equal(handoffToWork(s, worker, "fix the rejected change"), true);
  assert.equal(correctionIsUnresolved(s, "tree-a", "tree-a"), true);
  assert.equal(correctionIsUnresolved(s, "tree-b", "tree-a"), false);
});

test("ordinary delegation is not marked as a correction", () => {
  const s = createState(2);
  startPlan(s, boss);
  assert.equal(handoffToWork(s, worker, "implement"), true);
  assert.equal(correctionIsUnresolved(s, "tree-a", "tree-a"), false);
});

test("only a boss phase may delegate", () => {
  const s = createState(2);
  startWork(s, worker);
  assert.equal(handoffToWork(s, worker, "x"), false);
  assert.equal(s.phase, "work");
  finish(s);
  assert.equal(handoffToWork(s, worker, "x"), false);
});

test("a later successful tool result clears the failure flag", () => {
  const s = createState(2);
  startWork(s, worker);
  recordToolResult(s, true, "edit: edits missing");
  assert.equal(needsReview(s), true);
  recordToolResult(s, false);
  assert.equal(needsReview(s), false);
  assert.equal(s.failedInWork, false);
});

test("review happens only on failure and is capped by maxRounds", () => {
  const s = createState(1);
  startPlan(s, boss);
  handoffToWork(s, worker, "task");
  // A healthy worker run never reaches the boss.
  recordToolResult(s, false);
  assert.equal(startReview(s, boss), false);

  recordToolResult(s, true, "boom");
  assert.equal(startReview(s, boss), true);
  assert.equal(s.phase, "review");
  assert.equal(s.rounds, 1);
  // Cap reached: a second failure cannot start another review.
  handoffToWork(s, worker, "task again");
  recordToolResult(s, true, "boom again");
  assert.equal(startReview(s, boss), false);
  assert.equal(s.rounds, 1);
});

test("finish resets the phase but keeps the round count for the log", () => {
  const s = createState(2);
  startPlan(s, boss);
  handoffToWork(s, worker);
  recordToolResult(s, true, "x");
  startReview(s, boss);
  finish(s);
  assert.equal(s.phase, "idle");
  assert.equal(s.failedInWork, false);
  assert.equal(s.rounds, 1);
});

test("answered distinguishes \"needs no code\" from \"forgot to delegate\"", () => {
  const s = createState(2);
  assert.equal(s.answered, false);
  startPlan(s, boss);
  markAnswered(s);
  assert.equal(s.answered, true);
});

test("a new phase clears the answered flag", () => {
  const s = createState(2);
  startPlan(s, boss);
  markAnswered(s);
  // Handing over to the worker: the boss's answer no longer describes the run.
  handoffToWork(s, worker, "task");
  assert.equal(s.answered, false);

  markAnswered(s);
  startWork(s, worker);
  assert.equal(s.answered, false);

  const r = createState(2);
  startPlan(r, boss);
  handoffToWork(r, worker, "task");
  r.failedInWork = true;
  markAnswered(r);
  startReview(r, boss);
  assert.equal(r.answered, false);
});

test("pendingTask defaults to null and is set only by awaitUser", () => {
  const s = createState(2);
  assert.equal(s.pendingTask, null);
  startPlan(s, boss);
  assert.equal(s.pendingTask, null);
  awaitUser(s, "Si quieres, lo implemento.");
  assert.equal(s.pendingTask, "Si quieres, lo implemento.");
  assert.equal(s.phase, "idle");
});

test("starting a phase or finishing clears the parked task", () => {
  const a = createState(2);
  awaitUser(a, "plan");
  startWork(a, worker);
  assert.equal(a.pendingTask, null);

  const b = createState(2);
  awaitUser(b, "plan");
  startPlan(b, boss);
  assert.equal(b.pendingTask, null);

  const c = createState(2);
  awaitUser(c, "plan");
  finish(c);
  assert.equal(c.pendingTask, null);
});

test("the worker may ask the boss, up to the per-task budget", () => {
  const s = createState(2, null, 2);
  startWork(s, worker);
  assert.equal(startBossQuestion(s, boss, "which env?"), true);
  assert.equal(s.phase, "review");
  assert.equal(s.reviewReason, "question");
  assert.equal(s.bossQuestion, "which env?");
  assert.equal(s.askedBoss, 1);
  handoffToWork(s, worker, "use staging");
  assert.equal(s.bossQuestion, null);
  assert.equal(startBossQuestion(s, boss, "and the region?"), true);
  assert.equal(s.askedBoss, 2);
  handoffToWork(s, worker, "eu-west");
  // Budget spent: the worker decides on its own.
  assert.equal(startBossQuestion(s, boss, "one more?"), false);
  assert.equal(s.askedBoss, 2);
});

test("only a worker phase may ask the boss, and a new task resets the budget", () => {
  const s = createState(2, null, 1);
  assert.equal(startBossQuestion(s, boss, "x"), false);
  startWork(s, worker);
  assert.equal(startBossQuestion(s, boss, "x"), true);
  recordTask(s, "a new request");
  assert.equal(s.askedBoss, 0);
});

test("a question does not linger into the next review", () => {
  const s = createState(2, null, 2);
  startWork(s, worker);
  startBossQuestion(s, boss, "q");
  // The answer goes back as a task: the worker phase drops the question.
  handoffToWork(s, worker, "answer");
  assert.equal(s.bossQuestion, null);
  recordToolResult(s, true, "boom");
  assert.equal(startReview(s, boss), true);
  assert.equal(s.reviewReason, "failure");
  assert.equal(s.bossQuestion, null);
});

test("a numbered plan is parsed, headers and markdown and all", () => {
  const steps = parseSteps("Plan:\n1. **Read** the `config`\n2) Edit it\n3. Run the tests");
  assert.deepEqual(steps, [
    { n: 1, text: "Read the config" },
    { n: 2, text: "Edit it" },
    { n: 3, text: "Run the tests" },
  ]);
});

test("a repeated number keeps the last text, and the result is sorted", () => {
  assert.deepEqual(parseSteps("2. second\n1. first\n2. second, better"), [
    { n: 1, text: "first" },
    { n: 2, text: "second, better" },
  ]);
});

test("a free-text task has no steps at all", () => {
  assert.deepEqual(parseSteps("just do the thing"), []);
  assert.deepEqual(parseSteps(""), []);
  assert.deepEqual(parseSteps(null), []);
  assert.deepEqual(parseSteps(undefined), []);
  // A date or a decimal is not a step.
  assert.deepEqual(parseSteps("in 2026 we ship it"), []);
});

test("done markers are read in the tolerated spellings, once each", () => {
  const s = createState(2);
  startPlan(s, boss);
  handoffToWork(s, worker, "1. a\n2. b\n3. c");
  assert.equal(s.steps.length, 3);
  assert.deepEqual(recordDoneSteps(s, "[DONE:1]"), [1]);
  assert.deepEqual(recordDoneSteps(s, "[done 2] again [DONE:1]"), [2]);
  assert.deepEqual(s.doneSteps, [1, 2]);
  // A number the plan does not have cannot invent a step.
  assert.deepEqual(recordDoneSteps(s, "[DONE:9]"), []);
  assert.deepEqual(s.doneSteps, [1, 2]);
});

test("markers are only read when there is a plan, and text may be empty", () => {
  const s = createState(2);
  startWork(s, worker);
  // A direct task has no plan, so the worker was never told to mark anything.
  assert.deepEqual(recordDoneSteps(s, "[DONE:1]"), []);
  startPlan(s, boss);
  handoffToWork(s, worker, "1. a");
  assert.deepEqual(recordDoneSteps(s, null), []);
});

test("progress and the unfinished steps follow the markers", () => {
  const s = createState(2);
  startPlan(s, boss);
  handoffToWork(s, worker, "1. a\n2. b\n3. c");
  assert.deepEqual(stepsProgress(s), { done: 0, total: 3 });
  assert.deepEqual(unfinishedSteps(s).map((step) => step.n), [1, 2, 3]);
  recordDoneSteps(s, "[DONE:2]");
  assert.deepEqual(stepsProgress(s), { done: 1, total: 3 });
  assert.deepEqual(unfinishedSteps(s).map((step) => step.n), [1, 3]);
});

test("starting the worker on a plan parses it and resets the marks", () => {
  const s = createState(2);
  startPlan(s, boss);
  handoffToWork(s, worker, "1. a\n2. b");
  recordDoneSteps(s, "[DONE:1]");
  assert.deepEqual(s.doneSteps, [1]);
  // The boss re-delegates after a failure: the marks belong to the run that
  // reported them, not to the plan.
  recordToolResult(s, true, "boom");
  assert.equal(startReview(s, boss), true);
  handoffToWork(s, worker, "1. a\n2. b");
  assert.deepEqual(s.steps.map((step) => step.n), [1, 2]);
  assert.deepEqual(s.doneSteps, []);
});

test("a new task carries neither the previous plan nor its steps", () => {
  const s = createState(2);
  startPlan(s, boss);
  handoffToWork(s, worker, "1. a\n2. b");
  recordDoneSteps(s, "[DONE:1]");
  recordTask(s, "a brand new request");
  assert.equal(s.plan, null);
  assert.deepEqual(s.steps, []);
  assert.deepEqual(s.doneSteps, []);
});

test("planning again clears any steps from before", () => {
  const s = createState(2);
  startPlan(s, boss);
  handoffToWork(s, worker, "1. a");
  assert.equal(s.steps.length, 1);
  startPlan(s, boss);
  assert.equal(s.plan, null);
  assert.deepEqual(s.steps, []);
});

test("a skipped review is not carried into the next task", () => {
  const s = createState(2);
  assert.equal(s.reviewSkipped, false);
  s.reviewSkipped = true;
  finish(s);
  assert.equal(s.reviewSkipped, false);
});

test("a numeric config that is not a number cannot disable its cap", () => {
  // `rounds >= NaN` is always false: a typo in config.json used to make
  // maxRounds unbounded. Anything unusable falls back to the default.
  for (const bad of ["two", NaN, undefined, null, Infinity]) {
    const s = createState(bad as unknown as number, null, bad as unknown as number);
    assert.equal(s.maxRounds, 2, `maxRounds for ${String(bad)}`);
    assert.equal(s.maxAskBoss, 0, `maxAskBoss for ${String(bad)}`);
  }
  // Valid values are still honoured and floored.
  const ok = createState(3.9, null, 1.8);
  assert.equal(ok.maxRounds, 3);
  assert.equal(ok.maxAskBoss, 1);
  // Zero rounds is still a cap of at least one.
  assert.equal(createState(0).maxRounds, 1);
});

test("unverified work goes to a review and is cleared with the task", () => {
  const s = createState(2);
  startWork(s, worker, "do it");
  const report = { reason: "npm is not installed", unverified: ["npm test"] };
  recordPartial(s, report);
  assert.deepEqual(s.partial, report);
  assert.equal(startPartialReview(s, boss, report, "files: a.ts"), true);
  assert.equal(s.phase, "review");
  assert.equal(s.reviewReason, "partial");
  assert.deepEqual(s.partial, report);
  finish(s);
  assert.equal(s.partial, null);
});

test("a partial review still counts against the round cap", () => {
  const s = createState(1);
  startWork(s, worker, "do it");
  assert.equal(startPartialReview(s, boss, { reason: "no network", unverified: [] }, null), true);
  // One round is the cap: a second review of any kind is refused.
  s.phase = "work";
  assert.equal(startPartialReview(s, boss, { reason: "again", unverified: [] }, null), false);
});

test("a reported gap does not leak into the corrected run", () => {
  const s = createState(2);
  startWork(s, worker, "do it");
  recordPartial(s, { reason: "npm is not installed", unverified: ["npm test"] });
  assert.equal(startPartialReview(s, boss, s.partial!, "files: a.ts"), true);
  // The boss delegates a correction: the next run has no report of its own yet.
  assert.equal(handoffToWork(s, worker, "1. install npm and rerun the tests"), true);
  assert.equal(s.partial, null);
});

test("an answer turn is a boss phase, and never a work turn", () => {
  const s = createState(2);
  startAnswer(s, boss);
  assert.equal(s.phase, "answer");
  assert.equal(isBossPhase(s), true);
  // The read-only gate keys off this: an answer turn must not gain write tools.
  assert.equal(roleForPhase("answer"), "boss");
});

test("planning from an answer turn is possible, but the turn itself delegates nothing", () => {
  const s = createState(2);
  startAnswer(s, boss);
  // The boss may still hand over work if it turns out there is some, but that is
  // an explicit delegation, not the default path of the phase.
  assert.equal(handoffToWork(s, worker, "1. do it"), true);
  assert.equal(s.phase, "work");
});
