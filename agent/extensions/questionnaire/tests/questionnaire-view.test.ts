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

/** A theme that records every colour it is asked for, so the palette can be asserted. */
const recording = () => {
  const used: string[] = [];
  return {
    used,
    theme: {
      fg: (color: string, text: string) => {
        used.push(color);
        return text;
      },
      bold: (text: string) => text,
    },
  };
};

test("a recommended option starts focused and carries a star", () => {
  let completed: { answers: Array<{ answer: string | null; kind: string }> } | undefined;
  const view = new QuestionnaireView({
    questions: [
      {
        question: "Confirm?",
        header: "confirm",
        recommended: 1,
        options: [
          { label: "First", description: "" },
          { label: "Second", description: "" },
        ],
      },
    ] as never,
    theme: theme as never,
    keybindings: bindings(USER_MAP) as never,
    rows: 30,
    onComplete: (result) => { completed = result; },
  });
  const rendered = view.render(80).join("\n");
  // The focused row is the recommended one, marked with a star; empty descriptions
  // draw no extra line.
  const focused = rendered.split("\n").find((line) => line.startsWith("▌"));
  assert.ok(focused?.includes("Second"), `expected Second focused, got ${JSON.stringify(focused)}`);
  assert.ok(focused?.includes("★"));
  assert.equal(rendered.split("\n").filter((line) => line.startsWith("│   ")).length, 0);
  view.handleInput("\r");
  assert.equal(completed?.answers[0]?.answer, "Second");
});

test("a long preview pane scrolls instead of stretching the dialog", () => {
  const preview = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
  const view = new QuestionnaireView({
    questions: [
      {
        question: "Pick",
        header: "Pick",
        options: [{ label: "a", description: "", preview }],
      },
    ] as never,
    theme: theme as never,
    keybindings: bindings(USER_MAP) as never,
    rows: 40,
  });
  const lines = view.render(100);
  // tabs + blank + capped preview (12 rows incl. the range marker) + blank + hint
  assert.ok(lines.length <= 18, `expected a compact dialog, got ${lines.length} lines`);
  const text = lines.join("\n");
  assert.match(text, /\[1–11 of 50\]/, "the capped pane reports its range");
});

test("the list uses colour by role, not one hue", () => {
  const { used, theme: rec } = recording();
  const questions = [
    {
      question: "Pick some",
      header: "Pick",
      multiSelect: true,
      options: [
        { label: "one", description: "first" },
        { label: "two", description: "second" },
      ],
    },
    { question: "And this?", header: "And", options: [{ label: "a", description: "x" }, { label: "b", description: "y" }] },
  ];
  const view = new QuestionnaireView({
    questions: questions as never,
    theme: rec as never,
    keybindings: bindings(USER_MAP) as never,
    rows: 30,
  });
  view.handleInput(" ");          // toggle the focused row: a settled mark
  view.handleInput("\n");         // move down: one accent rail, one quiet rail
  view.render(100);

  const distinct = [...new Set(used)];
  // The regression this guards is real: the whole list used to be accent, and a wall of
  // one blue made the rows hard to tell apart at a glance.
  assert.ok(distinct.length >= 5, `expected at least 5 colour tokens, got ${JSON.stringify(distinct)}`);
  for (const token of ["accent", "success", "warning", "dim", "muted", "borderMuted"]) {
    assert.ok(distinct.includes(token), `expected ${token} to be used, got ${JSON.stringify(distinct)}`);
  }
});

test("ctrl+h and ctrl+l switch question even with no bindings for them", () => {
  // A terminal without the Kitty protocol sends 0x08/0x0c, and Pi decodes those as
  // backspace and clear before any keybinding lookup — so relying on the bindings alone
  // meant the keys only ever worked on Kitty terminals.
  const view = new QuestionnaireView({
    questions: questions as never,
    theme: theme as never,
    keybindings: bindings({}) as never,
    rows: 30,
  });
  view.handleInput("\x0c");
  assert.equal(view.activeQuestion, 1);
  view.handleInput("\x08");
  assert.equal(view.activeQuestion, 0);
});

test("the editor keeps ctrl+h as delete-backward", () => {
  // The raw-byte fallback must not swallow backspace while the free-text row is open.
  const view = make();
  view.handleInput("\n");
  view.handleInput("\n");
  view.handleInput("\n");          // the "Type something." row
  view.handleInput("\r");          // open the editor
  const before = view.activeQuestion;
  view.handleInput("ab");
  view.handleInput("\x08");
  assert.equal(view.activeQuestion, before, "ctrl+h must not switch question while editing");
});

test("ctrl+h and ctrl+l work in every encoding a terminal uses", () => {
  // Each of these is what some terminal sends for the same key. Getting one right was
  // how the report came back: it worked in the pty probe and not in the real terminal.
  const encodings: Array<[string, string]> = [
    ["legacy BS", "\x08"],
    ["legacy DEL", "\x7f"],
    ["kitty CSI-u", "\x1b[104;5u"],
    ["xterm modifyOtherKeys", "\x1b[27;5;104~"],
  ];
  for (const [label, previous] of encodings) {
    const view = new QuestionnaireView({
      questions: questions as never,
      theme: theme as never,
      keybindings: bindings({}) as never,
      rows: 30,
    });
    view.handleInput("\x1b[108;5u");
    assert.equal(view.activeQuestion, 1, `next question with kitty form (${label} case)`);
    view.handleInput(previous);
    assert.equal(view.activeQuestion, 0, `previous question via ${label}`);
  }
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
