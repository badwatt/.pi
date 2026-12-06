import assert from "node:assert/strict";
import { test } from "node:test";
import { rehydrate, roleForPhase, sameRouteState, toRouteState, type RouteState } from "../src/router.ts";
import { createState } from "../src/phases.ts";

const worker = { provider: "fake", modelId: "fake-worker" };
const boss = { provider: "fake", modelId: "fake-boss" };

test("the boss drives planning and review, the worker everything else", () => {
  assert.equal(roleForPhase("plan"), "boss");
  assert.equal(roleForPhase("review"), "boss");
  assert.equal(roleForPhase("work"), "worker");
  // Outside a task the worker head is the cheap default.
  assert.equal(roleForPhase("idle"), "worker");
});

test("the branch snapshot mirrors the live phase and models", () => {
  const state = createState(3, null, 0);
  state.phase = "work";
  state.worker = worker;
  state.boss = boss;
  state.task = "fix the bug";
  state.plan = "step 1";
  state.rounds = 1;
  assert.deepEqual(toRouteState(state), {
    phase: "work",
    worker,
    boss,
    task: "fix the bug",
    plan: "step 1",
    rounds: 1,
    askedBoss: 0,
  });
});

const snapshot = (over: Partial<RouteState> = {}): RouteState => ({
  phase: "work",
  worker,
  boss,
  task: "t",
  plan: "p",
  rounds: 0,
  ...over,
});

test("a snapshot that did not move is reported the same", () => {
  assert.equal(sameRouteState(snapshot(), snapshot()), true);
});

test("task question counts survive a branch snapshot and rehydrate", () => {
  const saved = snapshot({ askedBoss: 1, rounds: 2 });
  assert.equal(sameRouteState(snapshot(), saved), false);
  const state = createState(2, null, 3);
  assert.equal(rehydrate(state, saved), true);
  assert.equal(state.askedBoss, 1);
  assert.equal(state.rounds, 2);
});

test("legacy branch snapshots default the missing question count safely", () => {
  const state = createState(2, null, 3);
  assert.equal(rehydrate(state, snapshot({ rounds: 1 })), true);
  assert.equal(state.askedBoss, 0);
});

test("any moved field makes the snapshot differ", () => {
  assert.equal(sameRouteState(snapshot(), snapshot({ phase: "review" })), false);
  assert.equal(sameRouteState(snapshot(), snapshot({ rounds: 1 })), false);
  assert.equal(sameRouteState(snapshot(), snapshot({ task: "other" })), false);
  assert.equal(sameRouteState(snapshot(), snapshot({ plan: null })), false);
  assert.equal(sameRouteState(snapshot(), snapshot({ worker: boss })), false);
  assert.equal(sameRouteState(snapshot(), snapshot({ boss: null })), false);
});

test("a missing snapshot is never 'the same'", () => {
  assert.equal(sameRouteState(snapshot(), undefined), false);
  assert.equal(sameRouteState(snapshot(), null), false);
});

test("a fresh session takes the branch's word for a task in flight", () => {
  const state = createState(2, null, 0);
  assert.equal(rehydrate(state, snapshot()), true);
  assert.equal(state.phase, "work");
  assert.deepEqual(state.worker, worker);
  assert.deepEqual(state.boss, boss);
  assert.equal(state.task, "t");
  assert.equal(state.plan, "p");
  assert.equal(state.askedBoss, 0);
});

test("a live phase is never overwritten by the branch", () => {
  const state = createState(2, null, 0);
  state.phase = "plan";
  assert.equal(rehydrate(state, snapshot()), false);
  assert.equal(state.phase, "plan");
});

test("there is nothing to adopt from an idle snapshot, no models, or nothing", () => {
  const state = createState(2, null, 0);
  assert.equal(rehydrate(state, snapshot({ phase: "idle" })), false);
  assert.equal(rehydrate(state, snapshot({ worker: null, boss: null })), false);
  assert.equal(rehydrate(state, undefined), false);
  assert.equal(rehydrate(state, null), false);
  assert.equal(state.phase, "idle");
});

test("a snapshot without counts rehydrates as zero rounds", () => {
  const state = createState(2, null, 0);
  const raw = { phase: "review", worker, boss } as unknown as RouteState;
  assert.equal(rehydrate(state, raw), true);
  assert.equal(state.rounds, 0);
  assert.equal(state.task, null);
  assert.equal(state.plan, null);
});
