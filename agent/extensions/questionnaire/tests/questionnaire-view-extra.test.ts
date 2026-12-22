import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { QuestionnaireView } from "../lib/questionnaire/questionnaire-view.ts";

const theme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
};

const bindings = (map: Record<string, string[]>) => ({
	matches: (data: string, action: string) => (map[action] ?? []).includes(data),
});

const baseQuestions = () => [
	{
		question: "Which colour?",
		header: "Colour",
		options: [
			{ label: "red", description: "warm", preview: "red preview" },
			{ label: "blue", description: "cool" },
		],
	},
	{
		question: "Pick many",
		header: "Many",
		multiSelect: true,
		options: [
			{ label: "a", description: "first" },
			{ label: "b", description: "" },
		],
	},
];

const make = (options: Record<string, unknown> = {}) =>
	new QuestionnaireView({
		questions: baseQuestions() as never,
		theme: theme as never,
		keybindings: bindings({
			"tui.select.up": ["\x1b[A"],
			"tui.select.down": ["\x1b[B"],
			"tui.select.left": ["\x1b[D"],
			"tui.select.right": ["\x1b[C"],
			"tui.select.confirm": ["\r"],
			"tui.select.cancel": ["\x1b"],
			"tui.input.tab": ["\t"],
			"tui.input.submit": ["\r"],
		}) as never,
		rows: 30,
		...options,
	});

test("custom editor lifecycle: open, type, tab switch, cancel, submit and drafts", () => {
	const results: any[] = [];
	const view = make({ onComplete: (r: any) => results.push(r) });
	view.focused = true;
	assert.equal(view.focused, true);
	view.render(80);

	// Move to custom row (index 2) and open editor with Enter.
	view.handleInput("\x1b[B");
	view.handleInput("\x1b[B");
	view.handleInput("\r");
	view.render(80);
	// Type, then tab away: draft is kept and editor closes.
	view.handleInput("x");
	view.handleInput("y");
	view.handleInput("\t");
	assert.equal(view.activeQuestion, 1);
	// Tab backwards returns to question 0; reopen custom row to verify the draft.
	view.handleInput("\x1b[Z");
	view.handleInput("\r");
	const rendered = view.render(80).join("\n");
	assert.match(rendered, /Custom response/);
	// Backspace editing, escape returns to choices keeping the draft; reopen shows draft.
	view.handleInput("\x7f");
	view.handleInput("\x1b");
	assert.doesNotMatch(view.render(80).join("\n"), /Custom response/);
	view.handleInput("\r");
	assert.match(view.render(80).join("\n"), /x/);
	// Whitespace-only submit clears draft and closes editor without committing.
	view.handleInput("\x7f");
	view.handleInput(" ");
	view.handleInput("\r");
	assert.doesNotMatch(view.render(80).join("\n"), /Custom response/);
	// Reopen, type valid answer and submit -> commits custom and advances to Q2.
	view.handleInput("\r");
	view.handleInput("z");
	view.handleInput("\r");
	assert.equal(view.activeQuestion, 1);
	// Finish Q2 with space toggles and Enter.
	view.handleInput(" ");
	view.handleInput("\r");
	assert.equal(results.length, 1);
	assert.equal(results[0].cancelled, false);
	assert.equal(results[0].answers.length, 2);
	assert.equal(results[0].answers[0].kind, "custom");
	assert.equal(results[0].answers[0].answer, "z");
	assert.equal(results[0].answers[1].kind, "multi");
	assert.deepEqual(results[0].answers[1].selected, ["a"]);
});

test("keylog writes escaped key data and tolerates unwritable paths", () => {
	const dir = mkdtempSync(join(tmpdir(), "questionnaire-keylog-"));
	const log = join(dir, "keys.log");
	const previous = process.env.ASK_USER_QUESTION_KEYLOG;
	process.env.ASK_USER_QUESTION_KEYLOG = log;
	try {
		const view = make();
		view.handleInput("x");
		view.handleInput("\x1b");
		const content = readFileSync(log, "utf8");
		assert.match(content, /"x"/);
		process.env.ASK_USER_QUESTION_KEYLOG = join(dir, "missing", "nested", "keys.log");
		const second = make();
		second.handleInput("x");
	} finally {
		if (previous === undefined) delete process.env.ASK_USER_QUESTION_KEYLOG;
		else process.env.ASK_USER_QUESTION_KEYLOG = previous;
	}
});

test("editor fallback keybindings and empty custom submit paths", () => {
	// No keybindings at all -> matchesKey fallbacks drive editor and view.
	const noBindings = make({ keybindings: undefined });
	noBindings.render(80);
	for (const key of ["\x1b[B", "\x1b[B"]) noBindings.handleInput(key);
	noBindings.handleInput("\r");
	for (const char of "abc") noBindings.handleInput(char);
	noBindings.handleInput("\r");
	assert.equal(noBindings.getResult().answers[0]?.answer, "abc");

	// Editor cancel with fallback keybinding.
	const cancelled = make({ keybindings: undefined });
	cancelled.render(80);
	cancelled.handleInput("\x1b[B");
	cancelled.handleInput("\x1b[B");
	cancelled.handleInput("\r");
	cancelled.handleInput("\x1b");
	assert.doesNotMatch(cancelled.render(80).join("\n"), /Custom response/);

	// Editor setValue/getValue and cancel via keybindings manager.
	const custom = make({ keybindings: undefined });
	custom.render(80);
	// Shift-tab from editor in fallback mode.
	for (let i = 0; i < 2; i += 1) custom.handleInput("\x1b[B");
	custom.handleInput("\r");
	custom.handleInput("q");
	custom.handleInput("\x1b[Z");
	assert.equal(custom.activeQuestion, 1);
});

test("mouse interactions: hover, press, click, wheel scrolling and guards", () => {
	const view = make({ rows: 40 });
	view.render(80);
	const rows = view.render(80);
	// Find a row index that belongs to an option (contains "red").
	const optionRow = rows.findIndex((line) => line.includes("▌ red"));
	assert.ok(optionRow > 0);
	const base = { type: "move", button: "none", x: 2, y: optionRow, width: 80, height: 40, screenX: 2, screenY: optionRow, wheelDelta: 0 };

	// Mismatched geometry is ignored.
	assert.equal(view.handleMouse({ ...base, width: 90 } as never), undefined);
	assert.equal(view.handleMouse({ ...base, x: Number.NaN } as never), undefined);
	// Hover over an option label.
	const hover = view.handleMouse(base as never);
	assert.ok(hover?.handled);
	// Moving to a line with no target clears hover.
	const changed = view.handleMouse({ ...base, y: 0 } as never);
	assert.equal(changed?.handled, true);
	// Hovering over a non-target row with nothing hovered returns undefined.
	assert.equal(view.handleMouse({ ...base, y: rows.findIndex((l) => l.trim() === "") } as never), undefined);

	// Press and click on an option row selects it.
	const press = view.handleMouse({ ...base, type: "press", button: "left", x: 3 } as never);
	assert.ok(press?.handled);
	const click = view.handleMouse({ ...base, type: "click", button: "left", x: 3 } as never);
	assert.ok(click?.handled);
	assert.equal(view.getResult().answers[0]?.answer, "red");

	// Right button on an option does nothing.
	assert.equal(view.handleMouse({ ...base, type: "press", button: "right" } as never), undefined);
	// Click on the header row (owner rowIndex -1) does nothing.
	const headerRow = rows.findIndex((line) => line.includes("Which colour?"));
	assert.equal(view.handleMouse({ ...base, type: "click", button: "left", y: headerRow } as never), undefined);

	// Clicking the committed answer advanced to the multi-select question; toggle by click.
	view.render(80);
	const multiRows = view.render(80);
	const multiRow = multiRows.findIndex((line) => line.includes("○ a"));
	view.handleMouse({ ...base, y: multiRow, type: "press", button: "left" } as never);
	view.handleMouse({ ...base, y: multiRow, type: "click", button: "left" } as never);
	assert.match(view.render(80).join("\n"), /●/);

	// Click on the custom row opens the editor.
	const customRow = multiRows.findIndex((line) => line.includes("Type something."));
	view.handleMouse({ ...base, y: customRow, type: "press", button: "left" } as never);
	view.handleMouse({ ...base, y: customRow, type: "click", button: "left" } as never);
	assert.match(view.render(80).join("\n"), /Custom response/);
	// Mouse while editing delegates to the editor.
	view.handleMouse({ ...base, y: customRow, width: 80, type: "click", button: "left" } as never);
	view.handleInput("\x1b");
	assert.doesNotMatch(view.render(80).join("\n"), /Custom response/);

	// Wheel scrolls a long preview when scrollable and ignores when not.
	const long = Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n");
	const previewView = make({
		rows: 20,
		questions: [{
			question: "Preview?",
			header: "Preview",
			options: [{ label: "one", description: "d", preview: long }, { label: "two", description: "d" }],
		}] as never,
	});
	previewView.render(100);
	const wheel = previewView.handleMouse({ ...base, width: 100, height: 20, type: "wheel", wheelDelta: 1, y: 5 } as never);
	assert.equal(wheel?.handled, true);
	assert.equal(previewView.handleMouse({ ...base, width: 100, height: 20, type: "wheel", wheelDelta: 0 } as never), undefined);
	// Non-mouse event types are ignored on option rows.
	previewView.render(100);
	const releaseRows = previewView.render(100);
	const releaseRow = releaseRows.findIndex((line) => line.includes("▌ one"));
	assert.ok(releaseRow > 0);
	assert.equal(previewView.handleMouse({ ...base, width: 100, height: 20, y: releaseRow, type: "release", button: "left" } as never), undefined);
});

test("preview paging, inline preview, wrapping and tiny rows", () => {
	// Side preview with a long body and paging through PgDn/PgUp.
	const long = Array.from({ length: 80 }, (_, i) => `line ${i}`).join("\n");
	const view = make({
		rows: 20,
		questions: [{
			question: "Q",
			header: "H",
			options: [
				{ label: "one", description: "d", preview: long },
				{ label: "two", description: "d" },
			],
		}] as never,
	});
	const wide = view.render(100).join("\n");
	assert.match(wide, /\[1–\d+ of 80\]/);
	view.handleInput("\x1b[6~");
	view.handleInput("\x1b[6~");
	const scrolled = view.render(100).join("\n");
	assert.match(scrolled, /\[\d+–\d+ of 80\]/);
	assert.doesNotMatch(scrolled, /\[1–/);
	view.handleInput("\x1b[5~");
	// Narrow width: inline preview under the focused option.
	const narrow = view.render(70).join("\n");
	assert.match(narrow, /line \d+/);
	view.handleInput("\x1b[5~");
	view.handleInput("\x1b[6~");
	// Custom row has no preview; paging is a no-op, and previewPageSize falls back without visible rows.
	view.handleInput("\x1b[B");
	view.handleInput("\x1b[6~");
	view.handleInput("\x1b[5~");
	const noPreview = make({
		rows: 30,
		questions: [{ question: "Q", header: "H", options: [{ label: "a", description: "" }, { label: "b", description: "" }] }] as never,
	});
	noPreview.render(80);
	noPreview.handleInput("\x1b[6~");
	noPreview.handleInput("\x1b[5~");

	// Tiny terminal rows and invalid rows values fall back to 24.
	const tiny = new QuestionnaireView({
		questions: baseQuestions() as never,
		theme: theme as never,
		keybindings: bindings({}) as never,
		rows: () => Number.NaN,
	});
	assert.ok(tiny.render(40).length > 0);
	assert.ok(tiny.render(10).length > 0);

	// Empty questions render nothing and ignore navigation.
	const empty = new QuestionnaireView({ questions: [] as never, theme: theme as never });
	assert.deepEqual(empty.render(80), []);
	empty.handleInput("\r");
	empty.handleInput("\t");
	empty.handleInput(" ");
	assert.deepEqual(empty.getResult(), { cancelled: false, answers: [] });
	empty.handleInput("\x1b");
	assert.deepEqual(empty.getResult(), { cancelled: true, answers: [] });

	// Recommended option pre-focuses.
	const recommended = new QuestionnaireView({
		questions: [{ question: "Q", header: "H", recommended: 1, options: [{ label: "a", description: "" }, { label: "b", description: "" }] }] as never,
		theme: theme as never,
		keybindings: bindings({ "tui.select.confirm": ["\r"] }) as never,
		rows: 30,
	});
	recommended.handleInput("\r");
	assert.equal(recommended.getResult().answers[0]?.answer, "b");

	// A custom answer on a multi-select keeps its toggles.
	const multi = new QuestionnaireView({
		questions: [{
			question: "Q",
			header: "H",
			multiSelect: true,
			options: [{ label: "a", description: "" }, { label: "b", description: "" }],
		}] as never,
		theme: theme as never,
		keybindings: bindings({ "tui.select.confirm": ["\r"], "tui.input.submit": ["\r"], "tui.select.down": ["\x1b[B"] }) as never,
		rows: 30,
	});
	multi.handleInput(" ");
	multi.handleInput("\x1b[B");
	multi.handleInput("\x1b[B");
	multi.handleInput("\x1b[B");
	multi.handleInput("\r");
	for (const char of "why") multi.handleInput(char);
	multi.handleInput("\r");
	assert.deepEqual(multi.getResult().answers[0]?.selected, ["a"]);
	assert.equal(multi.getResult().answers[0]?.answer, "why");

	// Multi-select commit with nothing toggled stays on the question.
	const emptyMulti = new QuestionnaireView({
		questions: [{ question: "Q", header: "H", multiSelect: true, options: [{ label: "a", description: "" }, { label: "b", description: "" }] }] as never,
		theme: theme as never,
		keybindings: bindings({ "tui.select.confirm": ["\r"] }) as never,
		rows: 30,
	});
	emptyMulti.handleInput("\r");
	assert.deepEqual(emptyMulti.getResult().answers, []);

	// Space on the custom row of a multi-select question opens the editor.
	const spaceMulti = new QuestionnaireView({
		questions: [{ question: "Q", header: "H", multiSelect: true, options: [{ label: "a", description: "" }, { label: "b", description: "" }] }] as never,
		theme: theme as never,
		keybindings: bindings({ "tui.select.down": ["\x1b[B"], "tui.input.submit": ["\r"] }) as never,
		rows: 30,
	});
	spaceMulti.render(80);
	spaceMulti.handleInput("\x1b[B");
	spaceMulti.handleInput("\x1b[B");
	spaceMulti.handleInput(" ");
	assert.match(spaceMulti.render(80).join("\n"), /Custom response/);
});

test("invalidate, dispose and completed view ignore input", () => {
	let done = 0;
	const view = make({ onComplete: () => { done += 1; } });
	view.render(80);
	view.invalidate();
	view.render(80);
	view.dispose();
	view.dispose();
	// After dispose input is ignored.
	view.handleInput("\x1b");
	assert.equal(done, 0);
	assert.equal(view.handleMouse({ type: "move", button: "none", x: 1, y: 1, width: 80, height: 30 } as never), undefined);

	const completed = make({ onComplete: () => { done += 1; } });
	completed.render(80);
	completed.handleInput("\x1b");
	assert.equal(done, 1);
	completed.handleInput("\x1b");
	assert.equal(done, 1);
	// A completed view's mouse is ignored too.
	assert.equal(completed.handleMouse({ type: "move", button: "none", x: 1, y: 1, width: 80, height: 30 } as never), undefined);

	// Real timer-style resize invalidates press tracking.
	const pressed = make({ rows: 30 });
	pressed.render(80);
	const lines = pressed.render(80);
	const row = lines.findIndex((l) => l.includes("▌ red"));
	pressed.handleMouse({ type: "press", button: "left", x: 2, y: row, width: 80, height: 30, screenX: 2, screenY: row } as never);
	// Render at a different width drops the press so click is ignored.
	pressed.render(90);
	assert.equal(pressed.handleMouse({ type: "click", button: "left", x: 2, y: row, width: 80, height: 30, screenX: 2, screenY: row } as never), undefined);

	// A stale editingQuestion/state pair closes the editor without writing an answer.
	const stale = make({ rows: 30 });
	stale.render(80);
	(stale as any).editingQuestion = 99;
	assert.doesNotThrow(() => (stale as any).submitCustom("late"));
	assert.equal((stale as any).editingQuestion, undefined);
});
