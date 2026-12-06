import assert from "node:assert/strict";
import { test } from "node:test";
import { statusLabel } from "../src/status.ts";
import { createState, handoffToWork, recordDoneSteps, startPlan, startReview, startWork } from "../src/phases.ts";

const boss = { provider: "p", modelId: "p/boss" };
const worker = { provider: "p", modelId: "p/worker" };

test("idle shows nothing, whether or not the router is enabled", () => {
  const s = createState(2);
  assert.equal(statusLabel(s, true), undefined);
  assert.equal(statusLabel(s, false), undefined);
});

test("planning and review name the boss, with the round count", () => {
  const s = createState(2);
  startPlan(s, boss);
  assert.equal(statusLabel(s, true), "[🧠 plan · boss]");
  handoffToWork(s, worker, "1. a");
  s.failedInWork = true;
  startReview(s, boss);
  assert.equal(statusLabel(s, true), "[🧐 review 1/2 · boss]");
});

test("a work phase without steps has no counter", () => {
  const s = createState(2);
  startWork(s, worker);
  assert.equal(statusLabel(s, true), "[🦾 work · worker]");
});

test("a work phase with steps shows how many are done", () => {
  const s = createState(2);
  startPlan(s, boss);
  handoffToWork(s, worker, "1. a\n2. b\n3. c");
  assert.equal(statusLabel(s, true), "[🦾 work · worker · 0/3]");
  recordDoneSteps(s, "[DONE:1]");
  assert.equal(statusLabel(s, true), "[🦾 work · worker · 1/3]");
  recordDoneSteps(s, "[DONE:2] [DONE:3]");
  assert.equal(statusLabel(s, true), "[🦾 work · worker · 3/3]");
});
