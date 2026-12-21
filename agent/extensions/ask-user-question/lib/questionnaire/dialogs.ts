/**
 * Sequential native-dialog fallback for hosts that cannot render the TUI component
 * (interactive RPC mode). Each question is asked with `ctx.ui.select`; the free-text
 * row becomes `ctx.ui.input`. Reused by `ask_user_question` and by pi-goal-x.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CUSTOM_ROW_LABEL, type QuestionData } from "./schema.ts";
import type { AnswerRow, QuestionnaireResult } from "./questionnaire-view.ts";

/** Placeholder of the free-text input behind the CUSTOM_ROW_LABEL entry. */
const CUSTOM_INPUT_PLACEHOLDER = "Type your answer";

/** Label for the trailing "finish this question" entry in a multiSelect round. */
const MULTI_SELECT_DONE_LABEL = "Done";

/** One toggle round's select prompt: `[x] label` / `[ ] label` plus Done and the free-text row. */
function multiSelectRoundOptions(question: QuestionData, toggled: readonly boolean[]): string[] {
	return [
		...question.options.map((choiceOption, index) => `${toggled[index] ? "[x]" : "[ ]"} ${choiceOption.label}`),
		MULTI_SELECT_DONE_LABEL,
		CUSTOM_ROW_LABEL,
	];
}

/**
 * RPC-dialog equivalent of the TUI's always-available free-text row. A
 * cancelled or whitespace-only input cancels (the TUI discards it), so no
 * partial answer commits. A multiSelect custom answer keeps its toggles, as
 * in the TUI. Validation reserves CUSTOM_ROW_LABEL, so no option collides.
 */
async function askCustomAnswer(
	ctx: Pick<ExtensionContext, "ui">,
	question: QuestionData,
	selected: readonly string[] = [],
): Promise<AnswerRow | undefined> {
	const text = await ctx.ui.input(`${question.header}: ${question.question}`, CUSTOM_INPUT_PLACEHOLDER);
	if (text === undefined || text.trim().length === 0) return undefined;
	return {
		questionIndex: -1, // overwritten by the caller with the question's position
		question: question.question,
		kind: "custom",
		answer: text,
		...(question.multiSelect && selected.length > 0 ? { selected: [...selected] } : {}),
	};
}

/**
 * Floor for the toggle-round safety cap so a misbehaving or chatty host
 * cannot spin this loop forever, and every question -- however few options
 * it has -- still gets room to toggle, untoggle, and retoggle before Done.
 */
const MULTI_SELECT_ROUND_CAP_FLOOR = 32;

/**
 * Hard bound on toggle rounds for one question: every option must be
 * toggleable at least once, plus one round for the explicit Done and one
 * spare round for a single correction (an un-toggle), so the cap scales
 * with the option count (`options.length + 2`), floored at
 * `MULTI_SELECT_ROUND_CAP_FLOOR` for small questions.
 */
function multiSelectRoundCap(optionsLength: number): number {
	return Math.max(MULTI_SELECT_ROUND_CAP_FLOOR, optionsLength + 2);
}

/** Committed multiSelect answer from the current toggle state (explicit Done, or every option toggled on). */
function finishMultiSelect(question: QuestionData, toggled: readonly boolean[]): AnswerRow {
	return {
		questionIndex: -1, // overwritten by the caller with the question's position
		question: question.question,
		kind: "multi",
		answer: null,
		selected: question.options.filter((_choiceOption, index) => toggled[index]).map((choiceOption) => choiceOption.label),
	};
}

/**
 * Resolves one multiSelect question by looping `ctx.ui.select` over toggle
 * rounds, bounded by `multiSelectRoundCap`. Returns `undefined` on
 * cancellation, when the cap is hit without an explicit Done, and when the
 * host returns an answer that matches none of the current round's options:
 * a partial toggle state must never commit silently in either case.
 */
export async function askMultiSelect(
	ctx: Pick<ExtensionContext, "ui">,
	question: QuestionData,
): Promise<AnswerRow | undefined> {
	const toggled = question.options.map(() => false);
	const roundCap = multiSelectRoundCap(question.options.length);
	for (let round = 0; round < roundCap; round++) {
		const roundOptions = multiSelectRoundOptions(question, toggled);
		const picked = await ctx.ui.select(`${question.header}: ${question.question}`, roundOptions);
		if (picked === undefined) return undefined;
		const pickedIndex = roundOptions.indexOf(picked);
		if (pickedIndex === question.options.length) return finishMultiSelect(question, toggled); // explicit Done
		if (pickedIndex === question.options.length + 1) {
			return askCustomAnswer(ctx, question, question.options.filter((_choiceOption, index) => toggled[index]).map((choiceOption) => choiceOption.label));
		}
		if (pickedIndex === -1) return undefined; // unrecognised answer: never commit a partial state
		toggled[pickedIndex] = !toggled[pickedIndex];
		if (toggled.every(Boolean)) return finishMultiSelect(question, toggled);
	}
	// The safety cap was spent without an explicit Done: refuse to commit a
	// partial selection silently and cancel instead.
	return undefined;
}

/** Resolves one single-select question through `ctx.ui.select`. Returns `undefined` on cancellation. */
async function askSingleSelect(
	ctx: Pick<ExtensionContext, "ui">,
	question: QuestionData,
): Promise<AnswerRow | undefined> {
	const labels = question.options.map((choiceOption) => choiceOption.label);
	const picked = await ctx.ui.select(`${question.header}: ${question.question}`, [...labels, CUSTOM_ROW_LABEL]);
	if (picked === undefined) return undefined;
	if (picked === CUSTOM_ROW_LABEL) return askCustomAnswer(ctx, question);
	const chosen = question.options.find((choiceOption) => choiceOption.label === picked);
	return {
		questionIndex: -1, // overwritten by the caller with the question's position
		question: question.question,
		kind: "option",
		answer: picked,
		...(chosen?.preview !== undefined ? { preview: chosen.preview } : {}),
	};
}

/** Whether the host exposes the dialog primitives the fallback needs. */
export function supportsQuestionDialogs(ctx: Pick<ExtensionContext, "ui">): boolean {
	return typeof ctx.ui.select === "function" && typeof ctx.ui.input === "function";
}

/** Ask every question through native dialogs; any cancel cancels the whole questionnaire. */
export async function askThroughDialogs(
	ctx: Pick<ExtensionContext, "ui">,
	params: { questions: QuestionData[] },
): Promise<QuestionnaireResult> {
	const answers: AnswerRow[] = [];
	for (let questionIndex = 0; questionIndex < params.questions.length; questionIndex++) {
		const question = params.questions[questionIndex]!;
		const answer = question.multiSelect
			? await askMultiSelect(ctx, question)
			: await askSingleSelect(ctx, question);
		if (answer === undefined) return { cancelled: true, answers: [] };
		answers.push({ ...answer, questionIndex });
	}
	return { cancelled: false, answers };
}
