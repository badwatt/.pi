/**
 * Pure mapping between pi-goal-x's drafting questions and the shared
 * QuestionnaireView shapes from ask-user-question. Kept free of runtime
 * imports so the mapping can be unit-tested without loading Pi.
 */
import type { QuestionData } from "../../ask-user-question/lib/questionnaire/schema.ts";
import type { QuestionnaireResult } from "../../ask-user-question/lib/questionnaire/questionnaire-view.ts";

export type GoalDraftingFocus = "goal" | "sisyphus";

export interface GoalQuestionnaireQuestion {
	id: string;
	question: string;
	context?: string;
	options: string[];
	recommended?: number;
	allowCustom?: boolean;
}

export interface GoalQuestionnaireAnswer {
	id: string;
	question: string;
	answer: string;
	wasCustom: boolean;
}

export interface GoalQuestionnaireResult {
	questions: GoalQuestionnaireQuestion[];
	answers: GoalQuestionnaireAnswer[];
	cancelled: boolean;
	auditorEnabled?: boolean;
	/**
	 * The host could not present the dialog at all, so `cancelled` reflects an
	 * absent UI rather than a decision the user made.
	 */
	unavailable?: boolean;
}

export type ProposalDecision = "confirm" | "continue" | "cancel";

/**
 * Translate goal questions to the shared view's shape.
 *
 * A question's `context` rides as the preview of every option so the view's
 * scrollable preview pane shows it; a question with no options has no preview
 * to attach to, so its context is appended to the question text instead.
 * Option descriptions are left empty (the view skips the description line).
 */
export function toQuestionnaireQuestions(questions: GoalQuestionnaireQuestion[]): QuestionData[] {
	return questions.map((q, index) => {
		const context = typeof q.context === "string" && q.context.trim().length > 0 ? q.context : undefined;
		const hasOptions = q.options.length > 0;
		const options = q.options.map((label) => ({
			label,
			description: "",
			...(context && hasOptions ? { preview: context } : {}),
		}));
		const question = !hasOptions && context ? `${q.question}\n\n${context}` : q.question;
		return {
			question,
			header: (q.id.trim() || `q${index + 1}`).slice(0, 16),
			options,
			...(q.recommended !== undefined ? { recommended: q.recommended } : {}),
		};
	});
}

/** Translate the shared view's result back to pi-goal-x's answer shape. */
export function fromQuestionnaireResult(
	questions: GoalQuestionnaireQuestion[],
	result: QuestionnaireResult,
	auditorEnabled?: boolean,
): GoalQuestionnaireResult {
	const auditor = auditorEnabled !== undefined ? { auditorEnabled } : {};
	if (result.cancelled) return { questions, answers: [], cancelled: true, ...auditor };
	const answers: GoalQuestionnaireAnswer[] = result.answers.flatMap((row) => {
		const source = questions[row.questionIndex];
		if (!source) return [];
		if (row.kind === "multi") {
			return [{ id: source.id, question: source.question, answer: (row.selected ?? []).join(", "), wasCustom: false }];
		}
		return [{
			id: source.id,
			question: source.question,
			answer: row.answer ?? "",
			wasCustom: row.kind === "custom",
		}];
	});
	return { questions, answers, cancelled: false, ...auditor };
}
