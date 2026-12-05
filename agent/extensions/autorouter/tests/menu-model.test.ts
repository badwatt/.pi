import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ADD_CLASSIFIER_ROW,
  ADD_ROW,
  SECTIONS,
  addRef,
  moveRef,
  removeRef,
  sectionRows,
  sectionSummary,
} from "../src/tui/menu-model.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";

const cfg = () => JSON.parse(JSON.stringify(DEFAULT_CONFIG)) as typeof DEFAULT_CONFIG;

test("every section renders rows, and the chains always start with the add row", () => {
  const c = cfg();
  for (const section of SECTIONS) {
    assert.ok(sectionRows(section.id, c).length > 0, section.id);
  }
  assert.equal(sectionRows("boss", c)[0], ADD_ROW);
  assert.equal(sectionRows("worker", c)[0], ADD_ROW);
  assert.equal(sectionRows("classifier", c)[1], ADD_CLASSIFIER_ROW);
});

test("rows reflect the edited config", () => {
  const c = cfg();
  c.worker.models = [{ provider: "p", model: "w1", priority: 1 }];
  assert.deepEqual(sectionRows("worker", c), [ADD_ROW, "1. p/w1"]);
  assert.equal(sectionSummary("worker", c), "1");
  c.ux.log = true;
  assert.match(sectionRows("ux", c)[2]!, /on$/);
  assert.equal(sectionSummary("ux", c), "status toast log");
});

test("adding a model appends it and renumbers priorities", () => {
  const base = [{ provider: "p", model: "a", priority: 1 }];
  const added = addRef(base, "q", "b");
  assert.deepEqual(added, [
    { provider: "p", model: "a", priority: 1 },
    { provider: "q", model: "b", priority: 2 },
  ]);
  // The same model twice would blur which chain entry is live.
  assert.equal(addRef(added, "q", "b"), added);
});

test("removing and reordering keep priority equal to position", () => {
  const refs = [
    { provider: "p", model: "a", priority: 1 },
    { provider: "p", model: "b", priority: 2 },
    { provider: "p", model: "c", priority: 3 },
  ];
  assert.deepEqual(removeRef(refs, 1).map((r) => [r.model, r.priority]), [["a", 1], ["c", 2]]);
  assert.deepEqual(moveRef(refs, 0, 1).map((r) => [r.model, r.priority]), [["b", 1], ["a", 2], ["c", 3]]);
  // Out-of-range moves are no-ops, not crashes.
  assert.equal(moveRef(refs, 0, -1), refs);
  assert.equal(removeRef(refs, 9), refs);
});

test("a model id that already carries its provider is not doubled", () => {
  const c = cfg();
  c.worker.models = [{ provider: "openrouter", model: "openrouter/auto-beta", priority: 1 }];
  assert.deepEqual(sectionRows("worker", c), [ADD_ROW, "1. openrouter/auto-beta"]);
});
