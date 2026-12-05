import assert from "node:assert/strict";
import { test } from "node:test";
import {
  awaitUser,
  createState,
  finish,
  handoffToWork,
  markAnswered,
  needsReview,
  phaseForEffort,
  recordTask,
  recordToolResult,
  startBossQuestion,
  startPlan,
  startReview,
  startWork,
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
