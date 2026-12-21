import {
	Container,
	Input,
	isKeyRelease,
	Key,
	matchesKey,
	stripTerminalSequences,
	Text,
	visibleWidth,
	type Focusable,
	type KeybindingsManager,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { appendFileSync } from "node:fs";
import { NativePointerScope } from "../native-pointer-region.ts";
import { paintHoverable } from "../shell-hover.ts";
import { CUSTOM_ROW_LABEL, type QuestionData } from "./schema.ts";

/** Minimum terminal width at which the preview pane splits beside the list. */
export const MIN_PREVIEW_WIDTH = 80;

/** Fraction of the width given to the option column when a preview pane is shown. */
const PREVIEW_SPLIT = 0.45;

/** Two-space gutter between the option column and the preview pane. No divider frame. */
const PREVIEW_GAP = "  ";

/**
 * Rows the side preview pane may take before it scrolls. A long preview (a
 * goal proposal, a document) must not stretch the dialog to the whole
 * terminal; PgUp/PgDn scroll the rest. */
const PREVIEW_MAX_ROWS = 12;

/** Theme surface used by the questionnaire, compatible with the Pi TUI theme. */
export interface QuestionnaireTheme {
	fg(color: string, text: string): string;
	bg?(color: string, text: string): string;
	bold?(text: string): string;
}

/** One committed answer for a question. */
export interface AnswerRow {
	questionIndex: number;
	question: string;
	kind: "option" | "custom" | "multi";
	answer: string | null;
	selected?: string[];
	preview?: string;
}

/** Final questionnaire outcome handed to the caller. */
export interface QuestionnaireResult {
	cancelled: boolean;
	answers: AnswerRow[];
}

/** Construction options for {@link QuestionnaireView}. */
export interface QuestionnaireViewOptions {
	questions: QuestionData[];
	theme: QuestionnaireTheme;
	keybindings?: KeybindingsManager;
	onComplete?: (result: QuestionnaireResult) => void;
	rows?: number | (() => number);
}

interface QuestionState {
	cursor: number;
	toggled: Set<number>;
	answer: AnswerRow | undefined;
	customDraft: string;
}

interface LineOwner {
	questionIndex: number;
	rowIndex: number;
}

interface HoverTarget {
	owner: LineOwner;
	endX: number;
}

interface PressTarget {
	owner: LineOwner;
	x: number;
	y: number;
	width: number;
	rows: number;
}

/** Small inline text editor for the free-text row; owns an {@link Input}. */
class CustomTextEditor extends Container {
	private readonly input = new Input({ prompt: "> ", placeholder: "Type your response" });
	private readonly keybindings: KeybindingsManager | undefined;
	private readonly onSubmit: (value: string) => void;
	private readonly onCancel: () => void;

	constructor(
		keybindings: KeybindingsManager | undefined,
		onSubmit: (value: string) => void,
		onCancel: () => void,
	) {
		super();
		this.keybindings = keybindings;
		this.onSubmit = onSubmit;
		this.onCancel = onCancel;
		this.input.focused = false;
		this.addChild(new Text("Custom response", 1, 0));
		this.addChild(this.input);
		this.addChild(new Text("Enter to submit • Esc to return to choices", 1, 0));
	}

	setFocused(focused: boolean): void {
		this.input.focused = focused;
	}

	getValue(): string {
		return this.input.getValue();
	}

	setValue(value: string): void {
		this.input.setValue(value);
		// Place the caret at the end of a restored draft so typing appends to it.
		this.input.handleInput("\x1b[F");
		this.invalidate();
	}

	handleInput(data: string): void {
		if (isKeyRelease(data)) return;
		if (this.matches(data, "tui.select.cancel")) {
			this.onCancel();
			return;
		}
		if (this.matches(data, "tui.input.submit")) {
			this.onSubmit(this.input.getValue());
			return;
		}
		this.input.handleInput(data);
		this.invalidate();
	}

	private matches(data: string, binding: "tui.select.cancel" | "tui.input.submit"): boolean {
		if (this.keybindings?.matches) return this.keybindings.matches(data, binding);
		const key = binding === "tui.select.cancel" ? "escape" : "enter";
		return matchesKey(data, key);
	}
}

/**
 * One-question-at-a-time questionnaire.
 *
 * The whole questionnaire is represented as a compact tab strip: exactly one
 * question body is rendered at a time, and Tab/Shift-Tab switches the active
 * question while each question keeps its own cursor, toggles, and custom-text
 * draft. This keeps the component's height bounded for one to four questions
 * so it fits the native dock area instead of overflowing the viewport.
 *
 * Native dock-swap component: it is a {@link Container}, never an overlay, so
 * the transcript stays scrollable while it is focused. Keyboard handling uses
 * the public Pi TUI input protocol (`matchesKey()` and the injected
 * `KeybindingsManager`), matching how the shipped agent views read input.
 */
export class QuestionnaireView extends Container implements Focusable {
	private readonly questions: QuestionData[];
	private readonly theme: QuestionnaireTheme;
	private readonly keybindings: KeybindingsManager | undefined;
	private readonly onComplete: ((result: QuestionnaireResult) => void) | undefined;
	private readonly rows: () => number;
	private readonly states: QuestionState[];
	private readonly editor: CustomTextEditor;
	private focusedQuestion = 0;
	private editingQuestion: number | undefined;
	private completed = false;
	private result: QuestionnaireResult | undefined;
	private lineOwners: Array<LineOwner | undefined> = [];
	private hoverTargets: Array<HoverTarget | undefined> = [];
	private hovered: LineOwner | undefined;
	private pressed: PressTarget | undefined;
	private readonly pointerScope = new NativePointerScope();
	// The view builds its own rows, so one region tracks motion over its rendered label targets.
	private readonly hoverRegion = this.pointerScope.wrap({ render: () => [], invalidate: () => {} }, {
		onHover: (event) => this.hoverLabel(event),
		onLeave: () => { this.hovered = undefined; },
	});
	private renderedWidth: number | undefined;
	private renderedRows: number | undefined;
	private disposed = false;
	private _focused = false;
	private previewScroll = 0;
	private previewScrollable = false;
	private visiblePreviewRows = 0;

	constructor(options: QuestionnaireViewOptions) {
		super();
		this.questions = options.questions;
		this.theme = options.theme;
		this.keybindings = options.keybindings;
		this.onComplete = options.onComplete;
		const rowsOption = options.rows;
		this.rows = typeof rowsOption === "function" ? rowsOption : typeof rowsOption === "number" ? () => rowsOption : () => 24;
		this.states = options.questions.map((question) => ({
			cursor: Math.max(0, Math.min(question.options.length, question.recommended ?? 0)),
			toggled: new Set<number>(),
			answer: undefined,
			customDraft: "",
		}));
		this.editor = new CustomTextEditor(
			options.keybindings,
			(value) => this.submitCustom(value),
			() => this.closeEditor(),
		);
	}

	/** Focusable: propagate focus so the free-text input gets the IME cursor. */
	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.editor.setFocused(value);
		if (this.editingQuestion !== undefined) this.invalidate();
	}

	/** Current committed result. Safe to call before completion. */
	getResult(): QuestionnaireResult {
		return this.result ?? { cancelled: false, answers: this.collectedAnswers() };
	}

	/** Active question index; exposed for tests and for callers that drive the view. */
	get activeQuestion(): number {
		return this.focusedQuestion;
	}

	handleInput(data: string): void {
		if (this.disposed || this.completed || isKeyRelease(data)) return;
		// Opt-in, because the same report twice means the guess is wrong: with
		// ASK_USER_QUESTION_KEYLOG set, every keystroke is appended (escaped) to that file, so
		// "ctrl+h does nothing" becomes a byte string instead of a mystery. Never enabled by
		// default: this sees every key the questionnaire receives.
		const keylog = process.env.ASK_USER_QUESTION_KEYLOG;
		if (keylog) {
			try {
				appendFileSync(keylog, `${JSON.stringify(data)}\n`);
			} catch {
				// A logger that cannot write must not take the questionnaire down.
			}
		}

		if (this.editingQuestion !== undefined) {
			// Tab still switches questions while editing; the draft is preserved.
			if (this.matchesTab(data, false)) {
				this.closeEditor();
				this.moveFocus(1);
				return;
			}
			if (this.matchesTab(data, true)) {
				this.closeEditor();
				this.moveFocus(-1);
				return;
			}
			this.editor.handleInput(data);
			return;
		}

		if (this.matches(data, "tui.select.cancel")) {
			this.finish({ cancelled: true, answers: this.collectedAnswers() });
			return;
		}

		// Tab/Shift-Tab always switch questions; so do the horizontal select bindings,
		// which is how Ctrl+H/Ctrl+L reach this view when the session maps them to
		// tui.select.left/right. Asking the bindings instead of hardcoding the keys keeps
		// the two in step, and leaves Ctrl+H alone while the free-text editor is open —
		// there it is still delete-backward.
		if (this.matchesTab(data, false) || this.matches(data, "tui.select.right")) {
			this.moveFocus(1);
			return;
		}

		if (this.matchesTab(data, true) || this.matches(data, "tui.select.left")) {
			this.moveFocus(-1);
			return;
		}

		// Ctrl+H and Ctrl+L mean "another question", and a terminal can deliver them in four
		// shapes. Getting one of them right was not enough: the keybindings alone never see
		// them, because Pi decodes the legacy bytes as backspace and clear before any binding
		// lookup, and each terminal family then picks its own encoding for the rest.
		//
		//   \x08            legacy BS (most terminals, including kitty in legacy mode)
		//   \x7f            DEL, what some terminals send after normalising backspace
		//   \x1b[104;5u     Kitty CSI-u for ctrl+h (108 for ctrl+l)
		//   \x1b[27;5;104~  xterm modifyOtherKeys
		//
		// The editor branch above returns before this point, so backspace still deletes while
		// the free-text row is open.
		if (this.isPrevQuestion(data)) {
			this.moveFocus(-1);
			return;
		}

		if (this.isNextQuestion(data)) {
			this.moveFocus(1);
			return;
		}

		// Only the explicit paging keys scroll the preview. Ctrl+J/Ctrl+K used to be
		// swallowed here, before the keybinding lookup below — so a user who binds them to
		// tui.select.down/up (the common vim pairing) pressed Ctrl+J and the preview
		// scrolled instead of the cursor moving. Preview paging stays on PageUp/PageDown.
		if (matchesKey(data, Key.pageDown)) {
			this.scrollPreview(this.previewPageSize());
			return;
		}

		if (matchesKey(data, Key.pageUp)) {
			this.scrollPreview(-this.previewPageSize());
			return;
		}

		if (this.matches(data, "tui.select.up")) {
			this.moveCursor(-1);
			return;
		}

		if (this.matches(data, "tui.select.down")) {
			this.moveCursor(1);
			return;
		}

		if (matchesKey(data, "space")) {
			const question = this.questions[this.focusedQuestion];
			if (question?.multiSelect) {
				this.toggleCursor();
				return;
			}
		}

		if (this.matches(data, "tui.select.confirm")) {
			this.commit();
		}
	}

	createMouseObserver(requestRender: () => void) {
		return this.pointerScope.createMouseObserver(requestRender);
	}

	override handleMouse(event: TuiMouseEvent) {
		if (this.disposed || this.completed) return undefined;
		const rows = this.terminalRows();
		const pressed = event.type === "click" && this.pressed && this.pressed.width === event.width &&
			this.pressed.rows === rows && this.pressed.x === event.x && this.pressed.y === event.y
			? this.pressed.owner : undefined;
		if (!pressed && (this.renderedWidth !== event.width || this.renderedRows !== rows)) return undefined;
		if (!Number.isFinite(event.x) || !Number.isFinite(event.y) ||
			event.x < 0 || event.x >= event.width || event.y < 0 || event.y >= event.height) return undefined;
		if (this.editingQuestion !== undefined) return this.editor.handleMouse(event);

		if (event.type === "move" && event.button === "none") {
			const target = this.hoverTargets[event.y];
			if (target && event.x < target.endX) {
				const result = this.hoverRegion.handleMouse(event);
				return result ? { ...result, handled: true as const, target: this.mouseTarget(event) } : undefined;
			}
			const changed = this.hoverRegion.clearHover(event);
			return changed ? { handled: true as const, render: true, target: this.mouseTarget(event) } : undefined;
		}

		if (event.type === "wheel") {
			const delta = event.wheelDelta ?? 0;
			if (delta !== 0 && this.previewScrollable) {
				this.scrollPreview(delta > 0 ? 1 : -1);
				return { handled: true as const, render: true, target: this.mouseTarget(event) };
			}
		}

		const owner = pressed ?? this.lineOwners[event.y];
		if (!owner || owner.rowIndex < 0 || event.button !== "left") return undefined;

		if (event.type === "press") {
			const changed = this.focusRow(owner.questionIndex, owner.rowIndex);
			this.pressed = { owner, x: event.x, y: event.y, width: event.width, rows };
			return { handled: true as const, focus: true, render: changed, target: this.mouseTarget(event) };
		}

		if (event.type === "click") {
			this.pressed = undefined;
			const question = this.questions[owner.questionIndex];
			this.focusRow(owner.questionIndex, owner.rowIndex);
			// A multiSelect option toggles in place; only single-select (or the
			// custom row, which opens the editor) commits on click.
			if (question?.multiSelect && owner.rowIndex < question.options.length) {
				this.toggleCursor();
			}
			else {
				this.commit();
			}
			return { handled: true as const, render: true, target: this.mouseTarget(event) };
		}

		return undefined;
	}

	override render(width: number): string[] {
		const viewport = Math.max(1, width);
		const terminalRows = this.terminalRows();
		if (this.renderedWidth !== width || this.renderedRows !== terminalRows) this.pointerScope.invalidate();
		if (this.pressed && (this.pressed.width !== width || this.pressed.rows !== terminalRows)) this.pressed = undefined;
		const lines: string[] = [];
		const owners: Array<LineOwner | undefined> = [];
		const hoverTargets: Array<HoverTarget | undefined> = [];
		const push = (text: string, owner?: LineOwner) => {
			for (const line of this.wrap(text, viewport)) {
				lines.push(line);
				owners.push(owner);
				hoverTargets.push(undefined);
			}
		};

		if (this.questions.length === 0) {
			this.lineOwners = [];
			return [];
		}

		push(this.renderTabs());
		push("");

		const maxBodyRows = Math.max(6, terminalRows - 6);

		this.previewScrollable = false;
		this.visiblePreviewRows = 0;
		const preview = this.currentPreview();
		if (preview !== undefined && viewport >= MIN_PREVIEW_WIDTH) {
			const leftWidth = Math.max(1, Math.floor(viewport * PREVIEW_SPLIT));
			const rightWidth = Math.max(1, viewport - leftWidth - PREVIEW_GAP.length);
			const left = this.renderBody(leftWidth, false);
			const right = this.wrap(this.theme.fg("dim", preview), rightWidth);

			const previewCap = Math.max(4, Math.min(PREVIEW_MAX_ROWS, Math.floor(terminalRows * 0.4)));
			const targetRows = Math.min(maxBodyRows, Math.max(left.lines.length, Math.min(right.length, previewCap)));
			const isScrollable = right.length > targetRows;
			this.previewScrollable = isScrollable;

			let visibleRight: string[];
			if (isScrollable) {
				const contentRows = Math.max(1, targetRows - 1);
				this.visiblePreviewRows = contentRows;
				const maxScroll = Math.max(0, right.length - contentRows);
				this.previewScroll = Math.max(0, Math.min(maxScroll, this.previewScroll));
				visibleRight = right.slice(this.previewScroll, this.previewScroll + contentRows);
				const start = this.previewScroll + 1;
				const end = Math.min(right.length, this.previewScroll + contentRows);
				visibleRight.push(this.theme.fg("dim", `[${start}–${end} of ${right.length}]`));
			} else {
				this.previewScroll = 0;
				this.visiblePreviewRows = 0;
				visibleRight = right;
			}

			const rows = Math.max(left.lines.length, visibleRight.length);
			for (let index = 0; index < rows; index++) {
				lines.push(`${padTo(left.lines[index] ?? "", leftWidth)}${PREVIEW_GAP}${visibleRight[index] ?? ""}`);
				owners.push(left.owners[index]);
				hoverTargets.push(left.hoverTargets[index]);
			}
		}
		else {
			const body = this.renderBody(viewport, preview !== undefined);
			lines.push(...body.lines);
			owners.push(...body.owners);
			hoverTargets.push(...body.hoverTargets);
		}

		push("");
		push(this.hint());

		this.lineOwners = owners;
		this.hoverTargets = hoverTargets;
		this.renderedWidth = width;
		this.renderedRows = terminalRows;
		return lines;
	}

	override invalidate(): void {
		this.lineOwners = [];
		this.hoverTargets = [];
		this.pointerScope.invalidate();
		this.pressed = undefined;
		this.renderedWidth = undefined;
		this.renderedRows = undefined;
		super.invalidate();
		this.editor.setFocused(this._focused);
	}

	dispose(): void {
		this.disposed = true;
		this.pointerScope.dispose();
		this.invalidate();
	}

	/** Compact tab strip: every question is a chip, exactly one is active. */
	private renderTabs(): string {
		const total = this.questions.length;
		const progress = this.theme.fg("dim", `[${this.focusedQuestion + 1}/${total}]`);
		const chips = this.questions.map((question, index) => {
			const answered = this.states[index]?.answer !== undefined;
			// Three states, three colours: where you are, what is settled, what is left.
			const label = answered ? `${this.ok("✓")} ${question.header}` : question.header;
			if (index === this.focusedQuestion) return this.accent(`▸ ${label}`);
			return answered
				? `  ${this.ok(label)}`
				: `  ${this.theme.fg("muted", label)}`;
		});
		const separator = this.theme.fg("borderMuted", " · ");
		return `${progress}${separator}${chips.join(separator)}`;
	}

	/** Body for the active question only. */
	private renderBody(width: number, inlinePreview: boolean): {
		lines: string[];
		owners: Array<LineOwner | undefined>;
		hoverTargets: Array<HoverTarget | undefined>;
	} {
		const lines: string[] = [];
		const owners: Array<LineOwner | undefined> = [];
		const hoverTargets: Array<HoverTarget | undefined> = [];
		const push = (text: string, owner?: LineOwner, hoverable = false) => {
			for (const line of this.wrap(text, width)) {
				lines.push(line);
				owners.push(owner);
				const visible = stripTerminalSequences(line).trimEnd();
				hoverTargets.push(hoverable && owner && visible.trim() ? { owner, endX: visibleWidth(visible) } : undefined);
			}
		};

		const question = this.questions[this.focusedQuestion];
		const state = this.states[this.focusedQuestion];
		if (!question || !state) return { lines, owners, hoverTargets };

		const headerOwner: LineOwner = { questionIndex: this.focusedQuestion, rowIndex: -1 };
		push(this.accent(question.question), headerOwner);

		if (this.editingQuestion === this.focusedQuestion) {
			for (const line of this.editor.render(width)) {
				lines.push(line);
				owners.push(headerOwner);
				hoverTargets.push(undefined);
			}
			return { lines, owners, hoverTargets };
		}

		const customIndex = question.options.length;
		const terminalRows = this.terminalRows();
		let maxInlinePreviewRows = Math.max(4, Math.min(10, Math.floor(terminalRows * 0.4)));
		if (inlinePreview) {
			const chromeRows = this.wrap(this.renderTabs(), width).length + 2 + this.wrap(this.hint(), width).length;
			let baseBodyRows = this.wrap(this.accent(question.question), width).length + 1;
			for (const [optionIndex, option] of question.options.entries()) {
				const marker = question.multiSelect ? "● " : "";
				baseBodyRows += this.wrap(`▌ ${marker}${option.label}`, width).length;
				if (option.description.length > 0) baseBodyRows += this.wrap(`│   ${option.description}`, width).length;
			}
			const availableRows = Math.max(4, terminalRows - chromeRows - baseBodyRows);
			maxInlinePreviewRows = Math.min(maxInlinePreviewRows, availableRows);
		}

		for (const [optionIndex, option] of question.options.entries()) {
			const owner: LineOwner = { questionIndex: this.focusedQuestion, rowIndex: optionIndex };
			const selected = state.cursor === optionIndex;
			const marker = question.multiSelect ? `${this.toggleMark(state.toggled.has(optionIndex))}` : "";
			// The focused label carries the warning colour and the bold, so the eye lands on
			// one row without sharing the accent hue with the rest of the screen; its
			// description loses the dim, because a dim grey under a highlighted label was
			// the least readable line on screen — it is the explanation of the choice being
			// considered.
			const hovered = this.isHovered(owner);
			const answered = state.answer?.kind === "option" && state.answer.answer === option.label;
			const plain = answered
				? this.ok(option.label)
				: selected
					? this.theme.fg("warning", this.theme.bold(option.label))
					: this.theme.fg("muted", option.label);
			const label = paintHoverable(this.theme, plain, hovered);
			const recommended = question.recommended === optionIndex ? ` ${this.ok("★")}` : "";
			push(`${this.gutter(selected)}${marker}${label}${recommended}`, owner, true);
			if (option.description.length > 0) {
				push(
					`${this.gutter(false)}  ${selected ? this.theme.fg("text", option.description) : this.weak(option.description)}`,
					owner,
				);
			}
			if (inlinePreview && state.cursor === optionIndex && option.preview !== undefined) {
				const wrapped = this.wrap(this.theme.fg("muted", option.preview), Math.max(1, width - 4));
				if (wrapped.length > maxInlinePreviewRows) {
					this.previewScrollable = true;
					const contentRows = Math.max(1, maxInlinePreviewRows - 1);
					this.visiblePreviewRows = contentRows;
					const maxScroll = Math.max(0, wrapped.length - contentRows);
					this.previewScroll = Math.max(0, Math.min(maxScroll, this.previewScroll));
					const slice = wrapped.slice(this.previewScroll, this.previewScroll + contentRows);
					for (const line of slice) push(`    ${line}`, owner);
					const start = this.previewScroll + 1;
					const end = Math.min(wrapped.length, this.previewScroll + contentRows);
					push(`    ${this.theme.fg("borderAccent", `[${start}–${end} of ${wrapped.length}]`)}`, owner);
				} else {
					this.previewScroll = 0;
					this.previewScrollable = false;
					this.visiblePreviewRows = 0;
					for (const line of wrapped) {
						push(`    ${line}`, owner);
					}
				}
			}
		}

		const customOwner: LineOwner = { questionIndex: this.focusedQuestion, rowIndex: customIndex };
		const customSelected = state.cursor === customIndex;
		const customAnswered = state.answer?.kind === "custom";
		const customDone = customAnswered ? this.ok("✓ ") : "";
		const customPlain = customAnswered
			? this.ok(CUSTOM_ROW_LABEL)
			: customSelected
				? this.theme.fg("warning", CUSTOM_ROW_LABEL)
				: this.weak(CUSTOM_ROW_LABEL);
		const customLabel = paintHoverable(this.theme, customPlain, this.isHovered(customOwner));
		push(`${this.gutter(customSelected)}${customDone}${customLabel}`, customOwner, true);

		return { lines, owners, hoverTargets };
	}

	private hoverLabel(event: TuiMouseEvent) {
		const owner = this.hoverTargets[event.y]?.owner;
		if (!owner) return undefined;
		const changed = this.hovered?.questionIndex !== owner.questionIndex || this.hovered?.rowIndex !== owner.rowIndex;
		this.hovered = owner;
		return { handled: true as const, render: changed };
	}

	private isHovered(owner: LineOwner): boolean {
		return this.hovered?.questionIndex === owner.questionIndex && this.hovered.rowIndex === owner.rowIndex;
	}

	/** Bottom hint for the active question's interaction model. */
	private hint(): string {
		const question = this.questions[this.focusedQuestion];
		// Ctrl+J/Ctrl+K are shown only when the session binds them to movement: the hint is
		// generated from the live keybindings rather than assumed, so it never advertises a
		// key that does nothing here.
		// Ctrl+J/Ctrl+K are only advertised when the session binds them: unlike Ctrl+H/Ctrl+L,
		// the view does not handle those bytes itself, because 0x0a/0x0b are ordinary
		// newline/vtab bytes a terminal may use for other things.
		const ctrlMoves =
			(this.matches("\n", "tui.select.down") || this.matches("\x1b[106;5u", "tui.select.down")) &&
			(this.matches("\x0b", "tui.select.up") || this.matches("\x1b[107;5u", "tui.select.up"));
		// Ctrl+H/Ctrl+L are handled by the view itself now (see the raw bytes below), so they
		// work whether or not the session binds them.
		const ctrlSwitches = true;
		const parts = [ctrlMoves ? "↑↓ or ctrl+j/k move" : "↑↓ move"];
		if (question?.multiSelect) parts.push("space toggle");
		if (this.previewScrollable) parts.push("pgup/pgdn scroll");
		parts.push("enter select", ctrlSwitches ? "tab or ctrl+h/l switch" : "tab switch", "esc cancel");
		// The keys carry the colour, the prose stays quiet, so the line can be skimmed for
		// "what do I press" without reading it.
		const painted = parts.map((part) => {
			const [keys, ...rest] = part.split(" ");
			const prose = rest.join(" ");
			return prose ? `${this.keycap(keys)} ${this.weak(prose)}` : this.keycap(keys);
		});
		return painted.join(this.theme.fg("borderMuted", " · "));
	}

	private terminalRows(): number {
		const count = this.rows();
		return typeof count === "number" && Number.isFinite(count) && count > 0 ? Math.floor(count) : 24;
	}

	private previewPageSize(): number {
		if (this.visiblePreviewRows > 0) {
			return this.visiblePreviewRows;
		}
		const available = Math.max(4, this.terminalRows() - 8);
		return Math.max(1, available);
	}

	private scrollPreview(delta: number): void {
		const preview = this.currentPreview();
		if (!preview) return;
		this.previewScroll += delta;
		this.invalidate();
	}

	private wrap(text: string, width: number): string[] {
		return [...new Text(text, 0, 0).render(Math.max(1, width))];
	}

	/**
	 * The left rail of the option list: solid for the focused row, hairline for the rest.
	 *
	 * A cursor glyph alone made the options read as loose lines, and the description under
	 * each one floated without an owner. One rail column groups label and description per
	 * option, and the solid/hairline pair says which one has focus without relying on the
	 * accent colour being visible on every theme.
	 */
	private gutter(selected: boolean): string {
		return selected ? this.theme.fg("accent", "▌ ") : this.theme.fg("borderMuted", "│ ");
	}

	/**
	 * Colour carries the state, not the brand.
	 *
	 * One hue for everything made the list a wall of blue: the focused row, the labels,
	 * the chips and the marks all read the same. Each token now answers a different
	 * question — where the cursor is (accent), what is already settled (success), what can
	 * be toggled (border), what is secondary text (dim), what is a key (muted) — so the eye
	 * sorts the rows without reading them.
	 */
	private ok(text: string): string {
		return this.theme.fg("success", text);
	}

	private weak(text: string): string {
		return this.theme.fg("dim", text);
	}

	private keycap(text: string): string {
		return this.theme.fg("muted", text);
	}

	/** A filled marker for a toggled option, a hairline one for the rest. */
	private toggleMark(on: boolean): string {
		return on ? this.ok("● ") : this.theme.fg("border", "○ ");
	}

	private accent(text: string): string {
		const bold = this.theme.bold ? this.theme.bold(text) : text;
		return this.theme.fg("accent", bold);
	}

	private currentPreview(): string | undefined {
		if (this.completed || this.editingQuestion !== undefined) return undefined;
		const question = this.questions[this.focusedQuestion];
		const state = this.states[this.focusedQuestion];
		if (!question || !state) return undefined;
		if (state.cursor < 0 || state.cursor >= question.options.length) return undefined;
		return question.options[state.cursor]?.preview;
	}

	/** Ctrl+H in any shape a terminal sends it. */
	private isPrevQuestion(data: string): boolean {
		if (matchesKey(data, "ctrl+h")) return true;
		if (data === "\x08" || data === "\x7f") return true;
		return /^\x1b\[(?:104;5u|27;5;104~|104;5:\d+u|27;5;104;\d+~)$/.test(data);
	}

	/** Ctrl+L in any shape a terminal sends it. */
	private isNextQuestion(data: string): boolean {
		if (matchesKey(data, "ctrl+l")) return true;
		if (data === "\x0c") return true;
		return /^\x1b\[(?:108;5u|27;5;108~|108;5:\d+u|27;5;108;\d+~)$/.test(data);
	}

	private moveFocus(delta: number): void {
		const total = this.questions.length;
		if (total === 0) return;
		this.focusedQuestion = (this.focusedQuestion + delta + total) % total;
		this.previewScroll = 0;
		this.invalidate();
	}

	private moveCursor(delta: number): void {
		const question = this.questions[this.focusedQuestion];
		const state = this.states[this.focusedQuestion];
		if (!question || !state) return;
		const total = question.options.length + 1;
		const next = Math.max(0, Math.min(total - 1, state.cursor + delta));
		if (next !== state.cursor) {
			state.cursor = next;
			this.previewScroll = 0;
			this.invalidate();
		}
	}

	private toggleCursor(): void {
		const question = this.questions[this.focusedQuestion];
		const state = this.states[this.focusedQuestion];
		if (!question || !state) return;
		if (state.cursor === question.options.length) {
			this.openEditor(this.focusedQuestion);
			return;
		}
		if (state.toggled.has(state.cursor)) state.toggled.delete(state.cursor);
		else state.toggled.add(state.cursor);
		this.invalidate();
	}

	private focusRow(questionIndex: number, rowIndex: number): boolean {
		const question = this.questions[questionIndex];
		const state = this.states[questionIndex];
		if (!question || !state) return false;
		const changed = this.focusedQuestion !== questionIndex || state.cursor !== rowIndex;
		this.focusedQuestion = questionIndex;
		state.cursor = Math.max(0, Math.min(question.options.length, rowIndex));
		if (changed) this.previewScroll = 0;
		this.invalidate();
		return changed;
	}

	private commit(): void {
		const question = this.questions[this.focusedQuestion];
		const state = this.states[this.focusedQuestion];
		if (!question || !state) return;
		const customIndex = question.options.length;

		if (state.cursor === customIndex) {
			this.openEditor(this.focusedQuestion);
			return;
		}

		if (question.multiSelect) {
			const toggled = [...state.toggled]
				.filter((index) => index < customIndex)
				.sort((a, b) => a - b);
			if (toggled.length === 0) return;
			state.answer = {
				questionIndex: this.focusedQuestion,
				question: question.question,
				kind: "multi",
				answer: null,
				selected: toggled.map((index) => question.options[index]!.label),
			};
			this.afterCommit(this.focusedQuestion);
			return;
		}

		const option = question.options[state.cursor];
		if (!option) return;
		state.answer = {
			questionIndex: this.focusedQuestion,
			question: question.question,
			kind: "option",
			answer: option.label,
			...(option.preview !== undefined ? { preview: option.preview } : {}),
		};
		this.afterCommit(this.focusedQuestion);
	}

	private openEditor(questionIndex: number): void {
		const state = this.states[questionIndex];
		if (!state) return;
		this.editingQuestion = questionIndex;
		this.editor.setValue(state.customDraft);
		this.editor.setFocused(this._focused);
		this.invalidate();
	}

	private closeEditor(): void {
		if (this.editingQuestion === undefined) return;
		const state = this.states[this.editingQuestion];
		if (state) state.customDraft = this.editor.getValue();
		this.editingQuestion = undefined;
		this.editor.setValue("");
		this.editor.setFocused(false);
		this.invalidate();
	}

	private submitCustom(value: string): void {
		const questionIndex = this.editingQuestion;
		if (questionIndex === undefined) return;
		const question = this.questions[questionIndex];
		const state = this.states[questionIndex];
		if (!question || !state) {
			this.closeEditor();
			return;
		}
		if (value.trim().length === 0) {
			// Whitespace-only is treated as empty: discard it so reopening is clean.
			this.editor.setValue("");
			this.closeEditor();
			return;
		}
		const customIndex = question.options.length;
		const selected = [...state.toggled]
			.filter((index) => index < customIndex)
			.sort((a, b) => a - b)
			.map((index) => question.options[index]!.label);
		state.customDraft = value;
		state.answer = {
			questionIndex,
			question: question.question,
			kind: "custom",
			answer: value,
			...(question.multiSelect && selected.length > 0 ? { selected } : {}),
		};
		this.closeEditor();
		this.afterCommit(questionIndex);
	}

	private afterCommit(questionIndex: number): void {
		if (this.states.every((state) => state.answer !== undefined)) {
			this.finish({ cancelled: false, answers: this.collectedAnswers() });
			return;
		}
		// Advance to the first unanswered question so a commit is visible and the
		// tab strip keeps moving; committed answers stay reachable with Tab.
		const next = this.states.findIndex((state) => state.answer === undefined);
		if (next !== -1 && next !== questionIndex) {
			this.focusedQuestion = next;
			this.previewScroll = 0;
		}
		this.invalidate();
	}

	private collectedAnswers(): AnswerRow[] {
		return this.states
			.map((state) => state.answer)
			.filter((answer): answer is AnswerRow => answer !== undefined);
	}

	private finish(result: QuestionnaireResult): void {
		if (this.completed) return;
		this.completed = true;
		this.result = result;
		this.onComplete?.(result);
		this.invalidate();
	}

	private matches(
		data: string,
		binding:
			| "tui.select.up"
			| "tui.select.down"
			| "tui.select.left"
			| "tui.select.right"
			| "tui.select.confirm"
			| "tui.select.cancel",
	): boolean {
		if (this.keybindings?.matches) return this.keybindings.matches(data, binding);
		const key = binding === "tui.select.up" ? "up"
			: binding === "tui.select.down" ? "down"
			: binding === "tui.select.left" ? "left"
			: binding === "tui.select.right" ? "right"
			: binding === "tui.select.confirm" ? "enter"
			: "escape";
		return matchesKey(data, key);
	}

	private matchesTab(data: string, shift: boolean): boolean {
		if (!shift && this.keybindings?.matches) return this.keybindings.matches(data, "tui.input.tab");
		return matchesKey(data, shift ? "shift+tab" : "tab");
	}

	private mouseTarget(event: TuiMouseEvent) {
		return {
			component: this,
			originX: event.screenX - event.x,
			originY: event.screenY - event.y,
			width: event.width,
			height: event.height,
		};
	}
}

function padTo(line: string, width: number): string {
	const padding = width - visibleWidth(line);
	return padding > 0 ? `${line}${" ".repeat(padding)}` : line;
}
