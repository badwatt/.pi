import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DECISION_COOLDOWN_MS,
  DECISION_TIMEOUT_FLOOR_MS,
  askDecision,
  decisionAvailable,
} from "../src/decision.ts";

const model = (id: string) => ({ provider: "p", id });

test("no registry, no classify, or no endpoints yields null", async () => {
  const ctx = {};
  assert.equal(await askDecision(undefined, [model("m")], ctx, { timeoutMs: 500, cooldowns: new Map() }, () => "x"), null);
  assert.equal(await askDecision({} as never, [model("m")], ctx, { timeoutMs: 500, cooldowns: new Map() }, () => "x"), null);
  assert.equal(
    await askDecision({ classify: async () => ({ stopReason: "stop", answers: {} }) }, [], ctx, { timeoutMs: 500, cooldowns: new Map() }, () => "x"),
    null,
  );
});

test("a mapped result is returned to the caller", async () => {
  const out = await askDecision(
    { classify: async () => ({ stopReason: "stop", answers: { x: 7 } }) },
    [model("m")],
    {},
    { timeoutMs: 500, cooldowns: new Map() },
    (raw: any) => raw.answers.x,
  );
  assert.equal(out, 7);
});

test("a classifier that never answers is aborted at the timeout, not the old floor", async () => {
  const cooldowns = new Map<string, number>();
  let aborted = false;
  const classify = (_m: any, _c: any, opts: any): Promise<any> =>
    new Promise((_resolve, reject) => {
      opts.signal.addEventListener("abort", () => {
        aborted = true;
        reject(new Error("aborted"));
      });
    });
  const started = Date.now();
  const out = await askDecision({ classify }, [model("m")], {}, { timeoutMs: 100, cooldowns }, () => "x");
  const took = Date.now() - started;
  assert.equal(out, null);
  assert.equal(aborted, true);
  // The floor (2s) wins over the 100ms config, and is far below the old 15s.
  assert.ok(took >= DECISION_TIMEOUT_FLOOR_MS - 200, `floor not applied: ${took}ms`);
  assert.ok(took < 3_000, `took ${took}ms`);
  assert.ok((cooldowns.get("p/m") ?? 0) > Date.now());
});

test("a cooled-down endpoint is skipped before it is called", async () => {
  const cooldowns = new Map([["p/a", Date.now() + DECISION_COOLDOWN_MS]]);
  const calls: string[] = [];
  const out = await askDecision(
    {
      classify: async (m: any) => {
        calls.push(m.id);
        return { stopReason: "stop", answers: { x: m.id } };
      },
    },
    [model("a"), model("b")],
    {},
    { timeoutMs: 500, cooldowns },
    (raw: any) => raw.answers.x,
  );
  assert.equal(out, "b");
  assert.deepEqual(calls, ["b"]);
});

test("a throwing endpoint cools down and the next is tried in the same call", async () => {
  const cooldowns = new Map<string, number>();
  const calls: string[] = [];
  const out = await askDecision(
    {
      classify: async (m: any) => {
        calls.push(m.id);
        if (m.id === "a") throw new Error("dead");
        return { stopReason: "stop", answers: { x: "ok" } };
      },
    },
    [model("a"), model("b")],
    {},
    { timeoutMs: 500, cooldowns },
    (raw: any) => raw.answers.x,
  );
  assert.equal(out, "ok");
  assert.deepEqual(calls, ["a", "b"]);
  assert.ok((cooldowns.get("p/a") ?? 0) > Date.now());
  assert.equal(cooldowns.get("p/b"), undefined);
});

test("a valid stop whose answer the mapper rejects does not cool the model down", async () => {
  const cooldowns = new Map<string, number>();
  const out = await askDecision(
    { classify: async () => ({ stopReason: "stop", answers: {} }) },
    [model("m")],
    {},
    { timeoutMs: 500, cooldowns },
    () => null,
  );
  assert.equal(out, null);
  assert.equal(cooldowns.get("p/m"), undefined);
});

test("a classifier that is off, or every one cooling, is reported unavailable", () => {
  const now = 1_000_000;
  const endpoints = [model("a"), model("b")];
  assert.equal(decisionAvailable([], new Map(), now), false);
  assert.equal(decisionAvailable(endpoints, new Map(), now), true);
  // One cooling, one healthy: still available. This is the case that must not
  // turn every clean task into a review.
  assert.equal(decisionAvailable(endpoints, new Map([["p/a", now + 1_000]]), now), true);
  assert.equal(decisionAvailable(endpoints, new Map([["p/a", now + 1_000], ["p/b", now + 1_000]]), now), false);
  // A cooldown that just expired is available again.
  assert.equal(decisionAvailable(endpoints, new Map([["p/a", now], ["p/b", now]]), now), true);
});
