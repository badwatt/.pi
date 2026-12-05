import assert from "node:assert/strict";
import { test } from "node:test";
import { sharedModels } from "../src/validate.ts";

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
