import assert from "node:assert/strict";
import { test } from "node:test";
import { bindMatches, isCancelKey, menuKey } from "../src/tui/keys.ts";
import { looksLikeQuestion } from "../src/text.ts";

test("Ctrl+hjkl drive the menu", () => {
  assert.equal(menuKey("\x0b"), "up"); // Ctrl+k
  assert.equal(menuKey("\n"), "down"); // Ctrl+j
  assert.equal(menuKey("\x0c"), "right"); // Ctrl+l
  assert.equal(menuKey("\x08"), "left"); // Ctrl+h
});

test("arrows and Enter stay as aliases", () => {
  assert.equal(menuKey("\x1b[A"), "up");
  assert.equal(menuKey("\x1b[B"), "down");
  assert.equal(menuKey("\x1b[C"), "right");
  assert.equal(menuKey("\x1b[D"), "left");
  assert.equal(menuKey("\r"), "confirm");
  assert.equal(menuKey("\x7f"), "left"); // backspace, when there is no text field
});

test("editing keys are distinct from movement", () => {
  assert.equal(menuKey("x"), "remove");
  assert.equal(menuKey("J"), "reorderDown");
  assert.equal(menuKey("K"), "reorderUp");
  assert.equal(menuKey("+"), "increment");
  assert.equal(menuKey("-"), "decrement");
  assert.equal(menuKey("z"), "none");
});

test("Esc cancels, but an arrow sequence is not mistaken for it", () => {
  assert.equal(isCancelKey("\x1b"), true);
  assert.equal(isCancelKey("\x1b[A"), false);
});

test("a stateful keybinding manager keeps its receiver", () => {
  // Same shape as pi's KeybindingsManager: `matches` reads its own state.
  class Manager {
    private ids = new Set(["tui.select.cancel"]);
    matches(data: string, key: string): boolean {
      return this.ids.has(key) && data === "\x1b";
    }
  }
  const matches = bindMatches(new Manager());
  assert.equal(matches("\x1b", "tui.select.cancel"), true);
  assert.equal(matches("x", "tui.select.up"), false);
});

test("a throwing manager is swallowed, not propagated", () => {
  const matches = bindMatches({
    matches() {
      throw new Error("boom");
    },
  });
  assert.equal(matches("\x1b", "tui.select.cancel"), false);
  assert.equal(bindMatches(undefined)("\x1b", "tui.select.cancel"), false);
});

test("a boss waiting for an answer is recognised, so it is not handed to the worker", () => {
  assert.equal(looksLikeQuestion("Which environment: staging or production?"), true);
  assert.equal(looksLikeQuestion("Which environment: staging or production?\n"), true);
  assert.equal(looksLikeQuestion("请问用哪个环境？"), true);
  // The deciding line is the LAST one: a plan may mention a question mid-way.
  assert.equal(
    looksLikeQuestion("Should I use Redis? I checked: no.\n\nPlan:\n1) read\n2) edit\n3) test"),
    false,
  );
});

test("a plan is not mistaken for a question", () => {
  assert.equal(looksLikeQuestion("Plan: 1) read parser.ts 2) extract the tokenizer 3) add a test"), false);
  assert.equal(looksLikeQuestion(""), false);
  assert.equal(looksLikeQuestion("   \n  "), false);
});
