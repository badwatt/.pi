import assert from "node:assert/strict";
import { test } from "node:test";
import { PI_DEFAULT, expandPiDefault, isPiDefault } from "../src/pi-default.ts";

const alias = { ...PI_DEFAULT, priority: 1 };
const defaults = { provider: "openrouter", model: "deepseek/deepseek-v4.1-flash" };

test("the alias is recognised by provider and model", () => {
  assert.equal(isPiDefault({ provider: "pi", model: "defaultModel" }), true);
  assert.equal(isPiDefault({ provider: "pi", model: "other" }), false);
  assert.equal(isPiDefault({ provider: "openrouter", model: "defaultModel" }), false);
});

test("the alias expands to the configured default, keeping its priority", () => {
  const chain = [{ ...alias, priority: 3 }];
  assert.deepEqual(expandPiDefault(chain, defaults), [
    { provider: "openrouter", model: "deepseek/deepseek-v4.1-flash", priority: 3 },
  ]);
});

test("alias expansion preserves a per-entry effort override", () => {
  assert.deepEqual(expandPiDefault([{ ...alias, thinkingLevel: "high" }], defaults), [
    { provider: defaults.provider, model: defaults.model, priority: 1, thinkingLevel: "high" },
  ]);
});

test("an unresolvable alias is dropped, never guessed", () => {
  assert.deepEqual(expandPiDefault([alias], null), []);
  // The rest of the chain must survive it.
  assert.deepEqual(
    expandPiDefault([alias, { provider: "a", model: "b", priority: 2 }], null),
    [{ provider: "a", model: "b", priority: 2 }],
  );
});

test("plain refs pass through untouched and in order", () => {
  const chain = [
    { provider: "a", model: "one", priority: 2 },
    { provider: "b", model: "two", priority: 1 },
  ];
  assert.deepEqual(expandPiDefault(chain, defaults), chain);
});

test("duplicates collapse onto the first occurrence, priorities untouched", () => {
  const chain = [
    { provider: "pi", model: "defaultModel", priority: 1 },
    { provider: "openrouter", model: "deepseek/deepseek-v4.1-flash", priority: 2 },
    { provider: "a", model: "one", priority: 3 },
  ];
  // The alias resolves to the same model as entry 2, so entry 2 is the dup.
  assert.deepEqual(expandPiDefault(chain, defaults), [
    { provider: "openrouter", model: "deepseek/deepseek-v4.1-flash", priority: 1 },
    { provider: "a", model: "one", priority: 3 },
  ]);
});

test("an empty or missing chain returns an empty list", () => {
  assert.deepEqual(expandPiDefault([], defaults), []);
  assert.deepEqual(expandPiDefault(undefined, defaults), []);
});
