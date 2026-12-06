import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyLedger, formatLedger, noteDecision, noteSwitch, recordUsage } from "../src/ledger.ts";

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

test("multiple responses of the same role add up", () => {
  const ledger = emptyLedger();
  recordUsage(ledger, "worker", { input: 1000, output: 500 });
  recordUsage(ledger, "worker", { input: 2000, output: 300 });
  assert.equal(ledger.roles.worker.input, 3000);
  assert.equal(ledger.roles.worker.output, 800);
  assert.equal(ledger.roles.worker.messages, 2);
});
