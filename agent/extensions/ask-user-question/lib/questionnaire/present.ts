/**
 * The TUI presentation shared by every caller of the questionnaire: the view,
 * its keyboard/mouse interaction container, and the accent borders. Used by
 * `ask_user_question` and by pi-goal-x's drafting dialogs.
 */
import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import { createNativeFullscreenInteraction } from "../native-fullscreen-interaction.ts";
import type { QuestionData } from "./schema.ts";
import {
	QuestionnaireView,
	type QuestionnaireResult,
	type QuestionnaireTheme,
} from "./questionnaire-view.ts";

export interface QuestionnaireComponentOptions {
	questions: QuestionData[];
	theme: QuestionnaireTheme;
	keybindings?: any;
	tui: { requestRender(): void; terminal?: { rows?: number } };
	onComplete: (result: QuestionnaireResult) => void;
}

/** Build the dock-swapped component: accent borders around a focused QuestionnaireView. */
export function createQuestionnaireComponent(options: QuestionnaireComponentOptions): {
	view: QuestionnaireView;
	container: ReturnType<typeof createNativeFullscreenInteraction>;
} {
	const { tui, theme, keybindings, questions, onComplete } = options;
	const view = new QuestionnaireView({
		questions,
		theme,
		keybindings,
		onComplete,
		rows: () => tui?.terminal?.rows ?? 24,
	});
	const container = createNativeFullscreenInteraction({
		keyboardTarget: view,
		requestRender: () => tui.requestRender(),
		mouseObserver: view.createMouseObserver(() => tui.requestRender()),
	});
	container.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));
	container.addChild(view);
	container.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));
	return { view, container };
}
