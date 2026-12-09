import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewerConflicts, sharedModels, unresolvedModels } from "../src/validate.ts";

const cfg = (boss: string[], worker: string[]) => ({
  boss: { models: boss.map((k, i) => ({ provider: k.split("/")[0]!, model: k.split("/").slice(1).join("/"), priority: i + 1 })) },
  worker: { models: worker.map((k, i) => ({ provider: k.split("/")[0]!, model: k.split("/").slice(1).join("/"), priority: i + 1 })) },
}) as never;

test("the intersection is reported once, sorted, deduplicated", () => {
  assert.deepEqual(
    sharedModels(cfg(["b/z", "a/one", "a/one"], ["a/one", "b/z", "c/two"])),
    ["a/one", "b/z"],
  );
});

test("disjoint chains report nothing", () => {
  assert.deepEqual(sharedModels(cfg(["a/one"], ["b/two"])), []);
});

test("an empty chain reports nothing, whichever side is empty", () => {
  assert.deepEqual(sharedModels(cfg([], ["b/two"])), []);
  assert.deepEqual(sharedModels(cfg(["a/one"], [])), []);
  assert.deepEqual(sharedModels(cfg([], [])), []);
});

test("a model id carrying its provider is matched as written", () => {
  // openrouter ids look like `openrouter/auto` under provider `openrouter`.
  assert.deepEqual(sharedModels(cfg(["openrouter/openrouter/auto"], ["openrouter/openrouter/auto"])), [
    "openrouter/openrouter/auto",
  ]);
});

test("unknown chain entries are reported, the pi alias is not", () => {
  const known = new Set(["a/one", "b/two"]);
  const find = (p: string, m: string) => (known.has(`${p}/${m}`) ? { provider: p, id: m } : undefined);
  assert.deepEqual(
    unresolvedModels(
      [
        { provider: "a", model: "one" },
        { provider: "x", model: "gone" },
        { provider: "pi", model: "defaultModel" },
      ],
      find,
    ),
    ["x/gone"],
  );
});

test("no registry means nothing to check, not everything unresolved", () => {
  assert.deepEqual(unresolvedModels([{ provider: "x", model: "gone" }], undefined), []);
});

test("a throwing registry does not take the check down", () => {
  const boom = () => {
    throw new Error("nope");
  };
  assert.deepEqual(unresolvedModels([{ provider: "x", model: "gone" }], boom), ["x/gone"]);
});

test("a reviewer sharing a model with boss or worker is reported as self-review", () => {
  const withReviewer = (boss: string[], worker: string[], reviewer: string[]) =>
    ({
      ...cfg(boss, worker),
      reviewer: {
        models: reviewer.map((k, i) => ({
          provider: k.split("/")[0]!,
          model: k.split("/").slice(1).join("/"),
          priority: i + 1,
        })),
      },
    }) as never;

  // Reviewer == worker is the case that matters: it reviews its own code.
  assert.deepEqual(reviewerConflicts(withReviewer(["b/boss"], ["w/worker"], ["w/worker"])), ["w/worker"]);
  // Reviewer == boss is pointless but not dangerous, and still worth saying.
  assert.deepEqual(reviewerConflicts(withReviewer(["b/boss"], ["w/worker"], ["b/boss", "r/cheap"])), ["b/boss"]);
  // A distinct reviewer is the point of configuring one.
  assert.deepEqual(reviewerConflicts(withReviewer(["b/boss"], ["w/worker"], ["r/cheap"])), []);
  // No reviewer configured: nothing to report.
  assert.deepEqual(reviewerConflicts(cfg(["b/boss"], ["w/worker"])), []);
});
