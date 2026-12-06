import assert from "node:assert/strict";
import { test } from "node:test";
import { bindMatches, isCancelKey, menuKey } from "../src/tui/keys.ts";

test("hjkl and Ctrl+hjkl drive navigation", () => {
  assert.equal(menuKey("k"), "up");
  assert.equal(menuKey("j"), "down");
  assert.equal(menuKey("l"), "right");
  assert.equal(menuKey("h"), "left");
  assert.equal(menuKey("\x0b"), "up"); // Ctrl+k
  assert.equal(menuKey("\n"), "down"); // Ctrl+j
  assert.equal(menuKey("\x0c"), "right"); // Ctrl+l (raw terminal form)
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

test("editing keys stay distinct, and picker text preserves letters", () => {
  assert.equal(menuKey("d"), "remove");
  assert.equal(menuKey("x"), "none");
  assert.equal(menuKey("J"), "reorderDown");
  assert.equal(menuKey("K"), "reorderUp");
  assert.equal(menuKey("+"), "increment");
  assert.equal(menuKey("-"), "decrement");
  for (const letter of ["h", "j", "k", "l", "d", "J", "K"]) assert.equal(menuKey(letter, true), "none");
  for (const symbol of ["+", "-", "="]) assert.equal(menuKey(symbol, true), "none");
  assert.equal(menuKey("\x0c", true), "right");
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


