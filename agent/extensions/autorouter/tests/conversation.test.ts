import assert from "node:assert/strict";
import { test } from "node:test";
import { buildConversation, CONVERSATION_BUDGET, dropCurrentPrompt } from "../src/conversation.ts";

const turns = (...items: [string, string][]) => items.map(([role, text]) => ({ role, text }));

test("no history is empty, not an empty section", () => {
  assert.equal(buildConversation([]), "");
  assert.equal(buildConversation(turns(["user", "   "], ["tool", "output"])), "");
});

test("the first user message is kept and the rest comes from the tail", () => {
  const history = buildConversation(
    turns(["user", "the task"], ["assistant", "done that"], ["user", "now add the test"]),
  );
  assert.match(history, /^User: the task/);
  assert.match(history, /User: now add the test$/);
  assert.match(history, /Assistant: done that/);
});

test("dropped messages are replaced by a marker, never silently lost", () => {
  // Enough short turns to overflow the default budget.
  const many: [string, string][] = [["user", "the task"]];
  for (let i = 0; i < 40; i += 1) many.push(["assistant", `step ${i} `.repeat(20)]);
  const history = buildConversation(turns(...many));
  assert.match(history, /earlier message\(s\) omitted/);
  assert.ok(history.length <= CONVERSATION_BUDGET, `${history.length} > ${CONVERSATION_BUDGET}`);
  // The task survives the truncation, the middle is what goes.
  assert.match(history, /^User: the task/);
});

test("a long message keeps its head and its tail, and says so", () => {
  const long = `START ${"x".repeat(2000)} END`;
  const history = buildConversation(turns(["user", long]));
  assert.match(history, /^User: START/);
  assert.match(history, /END$/);
  assert.match(history, /characters omitted/);
});

test("a tight budget still yields the task", () => {
  const history = buildConversation(
    turns(["user", "the task"], ["assistant", "a".repeat(900)], ["user", "again"]),
    200,
  );
  assert.match(history, /^User: the task/);
  assert.ok(history.length <= 600, `unexpected length ${history.length}`);
});

test("the message being classified is dropped by content, not by position", () => {
  const history = turns(["user", "first"], ["assistant", "done"], ["user", "now add the test"]);
  // The host recorded the prompt: it must not appear twice, once as history.
  assert.deepEqual(
    dropCurrentPrompt(history, "now add the test").map((t) => t.text),
    ["first", "done"],
  );
  // The host had not recorded it yet: removing the last turn would lose a real one.
  assert.deepEqual(
    dropCurrentPrompt(history, "something else entirely").map((t) => t.text),
    ["first", "done", "now add the test"],
  );
  // No prompt (a custom message): nothing to drop.
  assert.equal(dropCurrentPrompt(history, "").length, 3);
  assert.deepEqual(dropCurrentPrompt([], "x"), []);
});

test("whitespace around the prompt does not stop the match", () => {
  const history = turns(["user", "  now add the test  "]);
  assert.deepEqual(dropCurrentPrompt(history, "now add the test"), []);
});
