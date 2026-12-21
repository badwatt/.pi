import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { askThroughDialogs, supportsQuestionDialogs } from "../../questionnaire/lib/questionnaire/dialogs.ts";
import { createQuestionnaireComponent } from "../../questionnaire/lib/questionnaire/present.ts";
import type { QuestionnaireResult } from "../../questionnaire/lib/questionnaire/questionnaire-view.ts";
import {
	fromQuestionnaireResult,
	toQuestionnaireQuestions,
	type GoalDraftingFocus,
	type GoalQuestionnaireAnswer,
	type GoalQuestionnaireQuestion,
	type GoalQuestionnaireResult,
	type ProposalDecision,
} from "./goal-questionnaire-adapter.ts";
import { loadGoalSettings } from "./settings/resolve.ts";
import { t } from "./i18n/index.ts";

export type {
	GoalDraftingFocus,
	GoalQuestionnaireAnswer,
	GoalQuestionnaireQuestion,
	GoalQuestionnaireResult,
	ProposalDecision,
} from "./goal-questionnaire-adapter.ts";

export function normalizeQuestionnaireQuestions(rawQuestions: GoalQuestionnaireQuestion[]): GoalQuestionnaireQuestion[] {
	const seenIds = new Set<string>();
	return rawQuestions.map((q, i) => {
		let id = q.id.trim() || `q${i + 1}`;
		if (seenIds.has(id)) id = `${id}-${i + 1}`;
		seenIds.add(id);
		const options = q.options.filter((option) => option.trim().length > 0);
		const recommended = q.recommended !== undefined && q.recommended >= 0 && q.recommended < options.length
			? q.recommended
			: undefined;
		return { ...q, id, options, recommended, allowCustom: q.allowCustom ?? true };
	});
}

export function formatQuestionnaireAnswers(result: GoalQuestionnaireResult): string {
	return result.answers.map((answer) => {
		const question = result.questions.find((q) => q.id === answer.id);
		const lines = [`**Q:** ${answer.question}`];
		if (question?.context) lines.push(`\n${question.context}`);
		if (question && question.options.length > 0) lines.push(`\nOptions: ${question.options.join(" / ")}`);
		lines.push(`\n**A:** ${answer.answer}`);
		return lines.join("");
	}).join("\n\n---\n\n");
}

export function shouldAutoConfirmProposal(args: { hasUI: boolean; autoConfirmEnv?: string }): boolean {
	if (args.autoConfirmEnv === "0") return false; // explicit opt-out (benchmarking)
	return !args.hasUI || args.autoConfirmEnv === "1";
}

export function proposalDecisionFromQuestionnaireResult(args: { cancelled: boolean; answer?: string }): ProposalDecision {
	if (args.cancelled) return "continue"; // never trapped; escape keeps refining
	if ((args.answer ?? "").startsWith("Confirm")) return "confirm";
	if ((args.answer ?? "").startsWith("Cancel")) return "cancel";
	return "continue";
}

export const DIALOG_UNAVAILABLE_HINT = "This host cannot display the required goal-drafting dialogs. Use a host with select/input support or the pi TUI, or explicitly restart with PI_GOAL_AUTO_CONFIRM=1 to confirm proposals without a dialog.";

export function proposalDialogFailureMessage(error: unknown): string {
	const detail = error instanceof Error ? error.message : String(error);
	return `Goal draft confirmation failed: ${detail}. The goal was NOT created; drafting remains active.`;
}

const AUDITOR_QUESTION_ID = "auditor";

/** The auditor toggle as a second question, since the shared view has no inline switch. */
function auditorQuestion(defaultEnabled: boolean): GoalQuestionnaireQuestion {
	return {
		id: AUDITOR_QUESTION_ID,
		question: t("Completion auditor"),
		options: [
			t("Enabled — require independent approval"),
			t("Disabled — skip the completion audit"),
		],
		recommended: defaultEnabled ? 0 : 1,
		allowCustom: false,
	};
}

function parseAuditorAnswer(answer: string | undefined, fallback: boolean): boolean {
	if (answer === t("Enabled — require independent approval")) return true;
	if (answer === t("Disabled — skip the completion audit")) return false;
	return fallback;
}

/**
 * Shared question UI used by both the agent-callable goal_questionnaire tool and
 * the internal draft-confirm prompt. The dialog is ask-user-question's
 * QuestionnaireView (tabs, ctrl+h/l switching, preview pane) instead of
 * goal's own questionnaire module.
 */
export async function runGoalQuestionnaire(
	ctx: ExtensionContext,
	rawQuestions: GoalQuestionnaireQuestion[],
	auditorToggleInit?: { defaultEnabled: boolean },
): Promise<GoalQuestionnaireResult> {
	if (!ctx.hasUI) {
		return { questions: [], answers: [], cancelled: true };
	}

	const base = normalizeQuestionnaireQuestions(rawQuestions);
	const questions = auditorToggleInit ? [...base, auditorQuestion(auditorToggleInit.defaultEnabled)] : base;
	const mapped = toQuestionnaireQuestions(questions);

	let result: QuestionnaireResult | undefined;
	if (typeof ctx.ui.custom === "function") {
		const showDialog = async () => await ctx.ui.custom<QuestionnaireResult | undefined>((tui, theme, keybindings, done) => {
			// Some web hosts invoke the factory with a render callback in place of a TUI.
			if (!tui || typeof tui.requestRender !== "function") {
				done(undefined);
				return { render: () => [], invalidate: () => {} };
			}
			let completed = false;
			const complete = (value: QuestionnaireResult) => {
				if (!completed) {
					completed = true;
					done(value);
				}
			};
			return createQuestionnaireComponent({
				questions: mapped,
				theme,
				keybindings,
				tui,
				onComplete: complete,
			}).container;
		}, { blocked: { kind: "question", message: "Questionnaire awaiting input" } });
		// RPC hosts historically keep a safety net: a host that advertises `custom` yet throws
		// while building or rendering degrades to per-question dialogs.
		result = ctx.mode === "rpc"
			? await showDialog().catch((error) => {
				ctx.ui.notify(
					t("Goal dialog could not be rendered by this host ({error}); falling back to one dialog per question.", { error: error instanceof Error ? error.message : String(error) }),
					"warning",
				);
				return undefined;
			})
			: await showDialog();
	}

	if (result === undefined) {
		if (!supportsQuestionDialogs(ctx)) {
			return {
				questions: [],
				answers: [],
				cancelled: true,
				unavailable: true,
				...(auditorToggleInit ? { auditorEnabled: auditorToggleInit.defaultEnabled } : {}),
			};
		}
		result = await askThroughDialogs(ctx, { questions: mapped });
	}

	const full = fromQuestionnaireResult(questions, result, auditorToggleInit?.defaultEnabled);
	const auditorEnabled = auditorToggleInit
		? parseAuditorAnswer(full.answers.find((answer) => answer.id === AUDITOR_QUESTION_ID)?.answer, auditorToggleInit.defaultEnabled)
		: undefined;
	const baseIds = new Set(base.map((q) => q.id));
	return {
		questions: base,
		answers: full.answers.filter((answer) => baseIds.has(answer.id)),
		cancelled: full.cancelled,
		...(auditorEnabled !== undefined ? { auditorEnabled } : {}),
	};
}

/**
 * Confirm a proposed draft through the shared questionnaire UI. Escape / cancel
 * maps to "continue" so the user is never trapped.
 */
export async function showProposalDialog(
	ctx: ExtensionContext,
	confirmationText: string,
	focus: GoalDraftingFocus,
	defaultAuditorEnabled?: boolean,
): Promise<{ decision: ProposalDecision; auditorEnabled: boolean; unavailable: boolean; goalsInProject?: boolean }> {
	const headerTitle = focus === "sisyphus" ? t("Confirm Sisyphus Goal Draft") : t("Confirm Goal Draft");
	const englishOptions = ["Confirm — create this goal now", "Continue chatting — keep refining", "Cancel — discard this draft"];
	const options = [t("Confirm — create this goal now"), t("Continue chatting — keep refining"), t("Cancel — discard this draft")];
	const storeInProject = loadGoalSettings(ctx.cwd).goalsInProject === true;
	const storageOptions = [t("No — keep it in this session"), t("Yes — save it in this project (.pi/goals)")];
	const result = await runGoalQuestionnaire(ctx, [{
		id: "confirm",
		question: headerTitle,
		context: confirmationText,
		options,
		recommended: 0,
		allowCustom: false,
	}, {
		id: "storage",
		question: t("Save this goal in the project folder (.pi/goals)?"),
		options: storageOptions,
		recommended: storeInProject ? 1 : 0,
		allowCustom: false,
	}], defaultAuditorEnabled !== undefined ? { defaultEnabled: defaultAuditorEnabled } : undefined);
	const decision = proposalDecisionFromQuestionnaireResult({
		cancelled: result.cancelled,
		// Decide on the English option text, whatever language the dialog showed.
		answer: englishOptions[options.indexOf(result.answers[0]?.answer ?? "")] ?? result.answers[0]?.answer,
	});
	const storageAnswer = result.answers.find((answer) => answer.id === "storage")?.answer;
	const storageIndex = storageOptions.indexOf(storageAnswer ?? "");
	const goalsInProject = result.cancelled ? undefined : storageIndex === -1 ? storeInProject : storageIndex === 1;
	return { decision, auditorEnabled: result.auditorEnabled ?? true, unavailable: result.unavailable === true, goalsInProject };
}
