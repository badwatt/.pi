/**
 * The questionnaire view, exercised directly: no pty, no model.
 *
 * Ctrl+J/Ctrl+K move the option cursor and Ctrl+H/Ctrl+L switch questions — but only when
 * the session binds them, and Ctrl+H/Ctrl+L only reach the view intact under the Kitty
 * keyboard protocol (legacy terminals send 0x08 and 0x0c, which Pi reports as backspace
 * and clear). Both encodings are covered here.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { QuestionnaireView } from "../lib/questionnaire/questionnaire-view.ts";

const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

/** A keybindings manager that maps the way the user maps: ctrl+j/k and ctrl+h/l. */
const bindings = (map: Record<string, string[]>) => ({
  matches: (data: string, action: string) => (map[action] ?? []).includes(data),
});

const USER_MAP = {
  "tui.select.down": ["\n", "\x1b[106;5u"],
  "tui.select.up": ["\x0b", "\x1b[107;5u"],
  "tui.select.left": ["\x1b[104;5u"],
  "tui.select.right": ["\x1b[108;5u"],
  "tui.select.confirm": ["\r"],
  "tui.select.cancel": ["\x1b"],
  "tui.input.tab": ["\t"],
};

const questions = [
  {
    question: "Which colour?",
    header: "Colour",
    options: [
      { label: "red", description: "warm" },
      { label: "blue", description: "cool" },
      { label: "green", description: "between" },
    ],
  },
  {
    question: "Which size?",
    header: "Size",
    options: [
      { label: "small", description: "fits" },
      { label: "large", description: "does not" },
    ],
  },
];

const make = () => new QuestionnaireView({ questions: questions as never, theme: theme as never, keybindings: bindings(USER_MAP) as never, rows: 30 });

test("ctrl+j and ctrl+k move the option cursor", () => {
  const view = make();
  assert.equal(view.activeQuestion, 0);
  view.handleInput("\n");
  const rendered = view.render(80).join("\n");
  // The rail marks the focused row; the second option is now the one with it.
  const focused = rendered.split("\n").find((line) => line.startsWith("▌"));
  assert.ok(focused?.includes("blue"), `expected blue focused, got ${JSON.stringify(focused)}`);
  view.handleInput("\n");
  assert.ok(view.render(80).join("\n").split("\n").find((l) => l.startsWith("▌"))?.includes("green"));
  // Ctrl+K goes back up, and the cursor does not wrap past the first row.
  view.handleInput("\x0b");
  view.handleInput("\x0b");
  const top = view.render(80).join("\n").split("\n").find((l) => l.startsWith("▌"));
  assert.ok(top?.includes("red"), `expected red focused, got ${JSON.stringify(top)}`);
});

test("ctrl+h and ctrl+l switch questions, in both encodings", () => {
  const view = make();
  view.handleInput("\x1b[108;5u");
  assert.equal(view.activeQuestion, 1);
  view.handleInput("\x1b[104;5u");
  assert.equal(view.activeQuestion, 0);
  // The legacy bytes are what an old terminal sends; they must work when the session
  // binds them to left/right rather than leaving them as backspace and clear.
  const legacy = new QuestionnaireView({
    questions: questions as never,
    theme: theme as never,
    keybindings: bindings({ ...USER_MAP, "tui.select.left": ["\x08"], "tui.select.right": ["\x0c"] }) as never,
    rows: 30,
  });
  legacy.handleInput("\x0c");
  assert.equal(legacy.activeQuestion, 1);
  legacy.handleInput("\x08");
  assert.equal(legacy.activeQuestion, 0);
});

test("ctrl+j is never read as preview paging", () => {
  // The regression: ctrl+j scrolled the preview before the bindings were consulted, so a
  // session that bound it to movement saw the wrong thing happen.
  const view = make();
  const before = view.getResult().answers;
  view.handleInput("\n");
  const focused = view.render(80).join("\n").split("\n").find((l) => l.startsWith("▌"));
  assert.ok(focused?.includes("blue"));
  assert.deepEqual(view.getResult().answers, before);
});
