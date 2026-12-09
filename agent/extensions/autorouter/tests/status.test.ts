import assert from "node:assert/strict";
import { test } from "node:test";
import { describeState, statusLabel } from "../src/status.ts";
import { createState, finish, handoffToWork, recordDoneSteps, recordTask, startBossQuestion, startChangeReview, startPlan, startReview, startWork } from "../src/phases.ts";

const boss = { provider: "prov", modelId: "boss" };
const worker = { provider: "prov", modelId: "worker" };

test("idle shows nothing, whether or not the router is enabled", () => {
  const s = createState(2);
  assert.equal(statusLabel(s, true), undefined);
  assert.equal(statusLabel(s, false), undefined);
});

test("planning and review name the boss, with the round count", () => {
  const s = createState(2);
  startPlan(s, boss);
  assert.equal(statusLabel(s, true), "[🧠 plan · prov/boss]");
  handoffToWork(s, worker, "1. a");
  s.failedInWork = true;
  startReview(s, boss);
  assert.equal(statusLabel(s, true), "[🧐 review · prov/boss · 1/2]");
});

test("status separates worker consultations from automatic reviews and resets per task", () => {
  const s = createState(2, null, 2);
  startWork(s, worker);
  assert.equal(startBossQuestion(s, boss, "which option?"), true);
  assert.match(describeState(s), /rounds=0\/2 ask_boss=1\/2 automatic_reviews=0/);

  const review = createState(2, null, 2);
  startWork(review, worker);
  assert.equal(startChangeReview(review, boss, "changed files"), true);
  assert.match(describeState(review), /rounds=1\/2 ask_boss=0\/2 automatic_reviews=1/);
  finish(review);
  assert.match(describeState(review), /automatic_reviews=1/);
  recordTask(review, "next task");
  assert.match(describeState(review), /rounds=0\/2 ask_boss=0\/2 automatic_reviews=0/);

  const disabled = createState(2);
  assert.match(describeState(disabled), /ask_boss=disabled automatic_reviews=0/);
});

test("a work phase without steps has no counter", () => {
  const s = createState(2);
  startWork(s, worker);
  assert.equal(statusLabel(s, true), "[🦾 work · prov/worker]");
});

test("a work phase with steps shows how many are done", () => {
  const s = createState(2);
  startPlan(s, boss);
  handoffToWork(s, worker, "1. a\n2. b\n3. c");
  assert.equal(statusLabel(s, true), "[🦾 work · prov/worker · 0/3]");
  recordDoneSteps(s, "[DONE:1]");
  assert.equal(statusLabel(s, true), "[🦾 work · prov/worker · 1/3]");
  recordDoneSteps(s, "[DONE:2] [DONE:3]");
  assert.equal(statusLabel(s, true), "[🦾 work · prov/worker · 3/3]");
});

test("the status line reports plan-step progress, and only for a planned task", () => {
  const s = createState(2);
  // A direct task has no plan: no counter, not `steps=0/0`.
  startWork(s, worker);
  assert.doesNotMatch(describeState(s), /steps=/);

  const planned = createState(2);
  startPlan(planned, boss);
  handoffToWork(planned, worker, "1. a\n2. b");
  assert.match(describeState(planned), / steps=0\/2$/);
  recordDoneSteps(planned, "[DONE:1]");
  // This is the only place the worker's marks are visible without the log.
  assert.match(describeState(planned), / steps=1\/2$/);
});
