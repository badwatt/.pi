import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ADD_CLASSIFIER_ROW,
  ADD_ROW,
  SECTIONS,
  addRef,
  chainModels,
  isChainSection,
  cycleThinkingLevel,
  moveRef,
  promoteRef,
  pickableModels,
  cursorAfterMove,
  removeRef,
  sectionRows,
  sectionNote,
  sectionSummary,
  setChainModels,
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

test("routing rows omit the +/- hint while retaining the adjustable values", () => {
  const rows = sectionRows("routing", cfg());
  assert.deepEqual(rows, ["min confidence   0.50", "max rounds       2"]);
  assert.ok(rows.every((row) => !row.includes("+/-")));
});

test("rows reflect the edited config", () => {
  const c = cfg();
  c.worker.models = [{ provider: "p", model: "w1", priority: 1 }];
  assert.deepEqual(sectionRows("worker", c), [ADD_ROW, "1. p/w1 · effort inherit"]);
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

test("effort cycles through inherit and only levels supported by that model", () => {
  const model = { provider: "p", id: "m", thinkingLevels: ["minimal", "low", "medium", "high", "xhigh"] as const };
  const ref = { provider: "p", model: "m", priority: 1 };
  const first = cycleThinkingLevel(ref, model);
  assert.equal(first.thinkingLevel, "minimal");
  const next = cycleThinkingLevel(first, model);
  assert.equal(next.thinkingLevel, "low");
  assert.equal(cycleThinkingLevel(next, model).thinkingLevel, "medium");
  const unsupported = cycleThinkingLevel({ ...ref, thinkingLevel: "max" }, model);
  assert.equal(unsupported.thinkingLevel, undefined);
  assert.equal(cycleThinkingLevel(ref, undefined), ref);
});

test("the pi default alias uses resolved physical model capabilities without changing its identity", () => {
  const c = cfg();
  c.boss.models = [{ provider: "pi", model: "defaultModel", priority: 1 }];
  const aliasModel = { provider: "pi", id: "defaultModel", thinkingLevels: ["minimal", "low", "medium", "high"] as const };
  assert.deepEqual(sectionRows("boss", c, [aliasModel]), [ADD_ROW, "1. pi/defaultModel · effort inherit"]);
  let aliasRef = c.boss.models[0]!;
  for (let index = 0; index < 4; index++) aliasRef = cycleThinkingLevel(aliasRef, aliasModel);
  assert.equal(aliasRef.thinkingLevel, "high");
  assert.equal(c.boss.models[0]!.provider, "pi");
  assert.equal(c.boss.models[0]!.model, "defaultModel");
});

test("an unresolved alias offers no explicit levels but can clear its old override", () => {
  const alias = { provider: "pi", model: "defaultModel", priority: 1 };
  assert.equal(cycleThinkingLevel(alias, undefined), alias);
  const configured = { ...alias, thinkingLevel: "high" as const };
  assert.deepEqual(cycleThinkingLevel(configured, undefined), alias);
});

test("promotion preserves an existing entry's effort and renumbers the chain", () => {
  const refs = [
    { provider: "fake", model: "one", priority: 1 },
    { provider: "fake", model: "two", priority: 2, thinkingLevel: "high" as const },
  ];
  assert.deepEqual(promoteRef(refs, "fake", "two"), [
    { provider: "fake", model: "two", priority: 1, thinkingLevel: "high" },
    { provider: "fake", model: "one", priority: 2 },
  ]);
  assert.deepEqual(promoteRef(refs, "fake", "new"), [
    { provider: "fake", model: "new", priority: 1 },
    { provider: "fake", model: "one", priority: 2 },
    { provider: "fake", model: "two", priority: 3, thinkingLevel: "high" },
  ]);
});

test("a model id that already carries its provider is not doubled", () => {
  const c = cfg();
  c.worker.models = [{ provider: "openrouter", model: "openrouter/auto-beta", priority: 1 }];
  assert.deepEqual(sectionRows("worker", c), [ADD_ROW, "1. openrouter/auto-beta · effort inherit"]);
});

test("the reviewer chain is optional and rendering it does not create it", () => {
  const config = { ...cfg() } as never;
  assert.equal("reviewer" in (config as object), false);
  // Showing the section must not turn "no reviewer" into "an empty reviewer".
  assert.equal(sectionSummary("reviewer", config as never), "0");
  assert.deepEqual(sectionRows("reviewer", config as never), [ADD_ROW]);
  assert.equal("reviewer" in (config as object), false);
});

test("adding a reviewer creates the key, removing the last deletes it again", () => {
  const config = cfg() as never;
  setChainModels(config as never, "reviewer", addRef([], "fake", "cheap"));
  assert.deepEqual((config as never as { reviewer: { models: ModelRef[] } }).reviewer.models.map((m) => m.model), ["cheap"]);
  assert.equal(sectionSummary("reviewer", config as never), "1");
  assert.match(sectionRows("reviewer", config as never)[1] ?? "", /cheap/);
  // An empty reviewer list would read as "configured but unusable": delete the key.
  setChainModels(config as never, "reviewer", []);
  assert.equal("reviewer" in (config as object), false);
});

test("boss and worker chains are edited through the same helpers", () => {
  const config = cfg() as never;
  setChainModels(config as never, "worker", addRef(chainModels(config as never, "worker"), "fake", "w2"));
  assert.equal(chainModels(config as never, "worker").length, 1);
  assert.equal(sectionSummary("worker", config as never), "1");
});

test("only chain sections are chain sections", () => {
  assert.equal(isChainSection("boss"), true);
  assert.equal(isChainSection("worker"), true);
  assert.equal(isChainSection("reviewer"), true);
  assert.equal(isChainSection("routing"), false);
  assert.equal(isChainSection("classifier"), false);
  assert.equal(isChainSection("ux"), false);
});

test("the reviewer section says what an empty chain means", () => {
  const config = cfg();
  // Leaving it empty is not a mistake: the boss reviews.
  assert.equal(sectionNote("reviewer", config), "no model here: the boss chain reviews");
  setChainModels(config, "reviewer", addRef([], "fake", "cheap"));
  assert.equal(sectionNote("reviewer", config), "reviews run on this chain instead of the boss");
  // Deleting the last model is how you go back to the boss, not to "no review".
  setChainModels(config, "reviewer", []);
  assert.equal(sectionNote("reviewer", config), "no model here: the boss chain reviews");
});

test("no other section gets a note", () => {
  const config = cfg();
  for (const id of ["boss", "worker", "routing", "classifier", "ux", "save", "discard"] as const) {
    assert.equal(sectionNote(id, config), "", id);
  }
});

test("the router's own virtual model is never offered as a chain entry", () => {
  const listed = [
    { provider: "autorouter", id: "auto" },
    { provider: "opencode-go", id: "minimax-m4" },
    { provider: "ollama-cloud", id: "glm-5.4" },
    { provider: "autorouter", id: "auto" },
  ];
  // Filtered by provider: the catalog exposes nothing else about the virtual model.
  assert.deepEqual(pickableModels(listed), [
    { provider: "opencode-go", id: "minimax-m4" },
    { provider: "ollama-cloud", id: "glm-5.4" },
  ]);
  assert.equal(listed.length, 4, "the input is not mutated");
  assert.deepEqual(pickableModels([]), []);
});

test("the cursor follows the entry it moved, and never lands on a header row", () => {
  const refs = ["a", "b", "c"];
  // Classifier layout: `mode`, `+ add`, then three models — a move from row 4 up
  // leaves the cursor on row 3, still on the same entry.
  assert.equal(cursorAfterMove(refs, 1, -1, 4, 2, 5), 3);
  // Five rows (mode, add, three models), so the last row is 4, not 5.
  assert.equal(cursorAfterMove(refs, 1, 1, 3, 2, 5), 4);
  assert.equal(cursorAfterMove(refs, 1, 1, 4, 2, 5), 4);
  // At the edge of the list nothing moves, so the cursor stays where it is.
  assert.equal(cursorAfterMove(refs, 0, -1, 2, 2, 5), null);
  assert.equal(cursorAfterMove(refs, 2, 1, 4, 2, 5), null);
  // A cursor resting on `mode` or `+ add` is never dragged onto a model.
  assert.equal(cursorAfterMove(refs, 0, 1, 0, 2, 5), 2);
  assert.equal(cursorAfterMove(refs, 1, 1, 1, 2, 5), 2);
});
