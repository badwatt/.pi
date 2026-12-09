import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyLedger, baselineCost, formatLedger, noteDecision, noteSwitch, recordUsage } from "../src/ledger.ts";

test("a fresh ledger is empty and says so", () => {
  const ledger = emptyLedger();
  assert.equal(formatLedger(ledger), "switches 0 · decisions 0");
  assert.deepEqual(ledger.roles.worker, {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: 0,
    messages: 0,
  });
});

test("a response is added to its role, cost included", () => {
  const ledger = emptyLedger();
  recordUsage(ledger, "worker", {
    input: 40_000,
    output: 2_000,
    cacheRead: 30_000,
    cacheWrite: 100,
    totalTokens: 42_100,
    cost: { total: 0.25 },
  });
  assert.deepEqual(ledger.roles.worker, {
    input: 40_000,
    output: 2_000,
    cacheRead: 30_000,
    cacheWrite: 100,
    totalTokens: 42_100,
    cost: 0.25,
    messages: 1,
  });
  // A role that never ran stays at zero.
  assert.equal(ledger.roles.boss.messages, 0);
});

test("missing, NaN and infinite fields are ignored, not added as zero-filled noise", () => {
  const ledger = emptyLedger();
  recordUsage(ledger, "boss", { input: 10, output: Number.NaN, cacheRead: Number.POSITIVE_INFINITY });
  const totals = ledger.roles.boss;
  assert.equal(totals.input, 10);
  assert.equal(totals.output, 0);
  assert.equal(totals.cacheRead, 0);
  // The response still counts: it happened, its numbers were just missing.
  assert.equal(totals.messages, 1);
});

test("a usage report that is not an object is ignored entirely", () => {
  const ledger = emptyLedger();
  recordUsage(ledger, "worker", null);
  recordUsage(ledger, "worker", undefined);
  recordUsage(ledger, "worker", 42);
  assert.equal(formatLedger(ledger), "switches 0 · decisions 0");
});

test("settings outside the known shape do not leak into the totals", () => {
  const ledger = emptyLedger();
  recordUsage(ledger, "worker", { input: 5, cost: { total: 0.1, other: 9 }, extra: 1000 });
  assert.deepEqual(ledger.roles.worker, {
    input: 5,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: 0.1,
    messages: 1,
  });
});

test("switches and decisions are counted", () => {
  const ledger = emptyLedger();
  noteSwitch(ledger);
  noteSwitch(ledger);
  noteDecision(ledger);
  assert.equal(ledger.switches, 2);
  assert.equal(ledger.decisions, 1);
});

test("only the roles that ran are printed, with a compact magnitude", () => {
  const ledger = emptyLedger();
  recordUsage(ledger, "boss", { input: 12_345, output: 1_100 });
  recordUsage(ledger, "worker", { input: 40_000, output: 2_000 });
  noteSwitch(ledger);
  noteSwitch(ledger);
  noteSwitch(ledger);
  noteDecision(ledger);
  noteDecision(ledger);
  assert.equal(
    formatLedger(ledger),
    "boss 12.3k in/1.1k out · worker 40k in/2k out · switches 3 · decisions 2",
  );
});

test("millions and small numbers keep one line", () => {
  const ledger = emptyLedger();
  recordUsage(ledger, "other", { input: 1_500_000, output: 999 });
  assert.equal(formatLedger(ledger), "other 1.5M in/999 out · switches 0 · decisions 0");
});

test("money is reported per role and against the model the task would have run on", () => {
  const ledger = emptyLedger();
  recordUsage(ledger, "worker", {
    input: 40_000,
    output: 2_000,
    cacheRead: 0,
    cacheWrite: 0,
    cost: { total: 0.02 },
  });
  // The boss would have billed the same tokens at $3/M in, $15/M out.
  const pricing = { input: 3, output: 15 };
  assert.equal(baselineCost(ledger, pricing), 0.15);
  assert.equal(
    formatLedger(ledger, pricing),
    "worker 40k in/2k out $0.020 · switches 0 · decisions 0 · cost $0.020 · baseline $0.150 · saved $0.130 (87%)",
  );
});

test("no price, no baseline — and no invented savings", () => {
  const ledger = emptyLedger();
  recordUsage(ledger, "worker", { input: 1000, output: 100, cost: { total: 0.01 } });
  assert.equal(baselineCost(ledger, null), null);
  assert.equal(baselineCost(ledger, undefined), null);
  assert.equal(formatLedger(ledger, null), "worker 1k in/100 out $0.010 · switches 0 · decisions 0 · cost $0.010");
  // A free model yields a zero baseline, which is not a saving to advertise.
  assert.equal(baselineCost(ledger, { input: 0, output: 0 }), 0);
  assert.equal(formatLedger(ledger, { input: 0, output: 0 }).includes("baseline"), false);
});

test("running everything on the costly model is reported honestly, not as a saving", () => {
  const ledger = emptyLedger();
  recordUsage(ledger, "boss", { input: 10_000, output: 1_000, cost: { total: 0.05 } });
  const line = formatLedger(ledger, { input: 1, output: 1 });
  assert.match(line, /baseline \$0\.011 · over baseline \$0\.039/);
});

test("multiple responses of the same role add up", () => {
  const ledger = emptyLedger();
  recordUsage(ledger, "worker", { input: 1000, output: 500 });
  recordUsage(ledger, "worker", { input: 2000, output: 300 });
  assert.equal(ledger.roles.worker.input, 3000);
  assert.equal(ledger.roles.worker.output, 800);
  assert.equal(ledger.roles.worker.messages, 2);
});

test("a review run on the reviewer chain is not billed to the boss", () => {
  const ledger = emptyLedger();
  // The same tokens: one attributed to the boss, one to a cheap reviewer.
  recordUsage(ledger, "boss", { input: 1000, output: 100, totalTokens: 1100, cost: { total: 0.5 } });
  recordUsage(ledger, "reviewer", { input: 1000, output: 100, totalTokens: 1100, cost: { total: 0.02 } });
  assert.equal(ledger.roles.boss.cost, 0.5);
  assert.equal(ledger.roles.reviewer.cost, 0.02);
  const line = formatLedger(ledger, { input: 1, output: 2 });
  assert.match(line, /reviewer 1k in\/100 out \$0\.02/);
  assert.match(line, /boss 1k in\/100 out \$0\.5/);
  // The baseline prices every role's tokens, reviewer included: 2000 input
  // tokens at $500/M is $1.
  assert.equal(baselineCost(ledger, { input: 500, output: 0 }), 1);
});
