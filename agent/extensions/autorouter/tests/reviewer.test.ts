import assert from "node:assert/strict";
import { test } from "node:test";
import { pickReviewer } from "../src/reviewer.ts";
import type { RoleModel } from "../src/types.ts";

const boss: RoleModel = { provider: "p", modelId: "boss" };
const reviewer: RoleModel = { provider: "p", modelId: "cheap-reviewer" };

const resolveTo =
  (model: RoleModel | null) =>
  (role: "boss" | "reviewer"): RoleModel | null =>
    role === "reviewer" ? (model === reviewer ? reviewer : null) : model === boss ? boss : null;

test("no reviewer configured: the boss reviews, as before", () => {
  const choice = pickReviewer({}, resolveTo(boss));
  assert.deepEqual(choice, { model: boss, configured: false });
});

test("an empty reviewer list is not a configured reviewer", () => {
  // A key with no models cannot mean "review somewhere else", so it reads as
  // absent rather than as an unavailable reviewer that would block the review.
  assert.deepEqual(pickReviewer({ reviewer: { models: [] } }, resolveTo(boss)), {
    model: boss,
    configured: false,
  });
  assert.deepEqual(pickReviewer({ reviewer: {} }, resolveTo(boss)), { model: boss, configured: false });
});

test("a configured reviewer takes the review turn", () => {
  const choice = pickReviewer({ reviewer: { models: [{ provider: "p", model: "cheap-reviewer" }] } }, resolveTo(reviewer));
  assert.deepEqual(choice, { model: reviewer, configured: true });
});

test("a configured reviewer with nothing usable never falls back to the boss", () => {
  // The whole point: reviewing on the model the user excluded is worse than
  // reporting that the review did not happen.
  const choice = pickReviewer({ reviewer: { models: [{ provider: "p", model: "dead" }] } }, resolveTo(null));
  assert.deepEqual(choice, { model: null, configured: true });
});
