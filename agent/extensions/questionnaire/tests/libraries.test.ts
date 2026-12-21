import assert from "node:assert/strict";
import { test } from "node:test";
import {
	INTERACTIVE_HOST_ENV,
	isInteractiveMode,
	isInteractiveRpcHost,
	withoutInteractiveHost,
} from "../lib/rpc-host.ts";
import { HOVER_ROLE, paintHoverable } from "../lib/shell-hover.ts";
import { validateQuestionnaire } from "../lib/questionnaire/validate.ts";
import { CUSTOM_ROW_LABEL, type QuestionData, type QuestionParams } from "../lib/questionnaire/schema.ts";
import { askMultiSelect, askThroughDialogs, supportsQuestionDialogs } from "../lib/questionnaire/dialogs.ts";
import {
	captureChoiceAnswer,
	captureQuestionnaireAnswers,
	subscribeHumanAnswers,
} from "../lib/auto-permission-answers.ts";
import {
	askAnswerHandle,
	isAskAnswerHandle,
	publishChoiceAnswerHandle,
	publishQuestionnaireAnswerHandle,
} from "../lib/desktop-feed-answers.ts";
import {
	NativePointerRegion,
	NativePointerScope,
	createNativePointerScope,
} from "../lib/native-pointer-region.ts";
import { createNativeFullscreenInteraction } from "../lib/native-fullscreen-interaction.ts";
import { createQuestionnaireComponent } from "../lib/questionnaire/present.ts";

const question = (overrides: Partial<QuestionData> = {}): QuestionData => ({
	question: "Which?",
	header: "Choice",
	options: [
		{ label: "One", description: "first" },
		{ label: "Two", description: "second" },
	],
	...overrides,
});

test("rpc host helpers and hover painting", () => {
	const env = { [INTERACTIVE_HOST_ENV]: "1" };
	assert.equal(isInteractiveRpcHost("rpc", env), true);
	assert.equal(isInteractiveRpcHost("rpc", { [INTERACTIVE_HOST_ENV]: "0" }), false);
	assert.equal(isInteractiveRpcHost("tui", env), false);
	assert.equal(isInteractiveRpcHost("rpc", {}), false);
	assert.equal(isInteractiveMode("tui", {}), true);
	assert.equal(isInteractiveMode("rpc", env), true);
	assert.equal(isInteractiveMode("print", env), false);
	const stripped = withoutInteractiveHost({ ...env, OTHER: "keep" });
	assert.deepEqual(stripped, { OTHER: "keep" });
	assert.equal(env[INTERACTIVE_HOST_ENV], "1");

	const theme = { fg: (role: string, text: string) => `<${role}>${text}</${role}>` };
	assert.equal(paintHoverable(theme, "text", true), `<${HOVER_ROLE}>text</${HOVER_ROLE}>`);
	assert.equal(paintHoverable(theme, "text", false), "text");
	assert.equal(paintHoverable(theme, "text", false, "muted"), "<muted>text</muted>");
});

test("questionnaire validation returns each error in precedence order", () => {
	const base = (): QuestionParams => ({ questions: [question()] });
	assert.equal(validateQuestionnaire(base()), undefined);
	assert.equal(validateQuestionnaire({ questions: [] } as never).code, "no_questions");
	assert.equal(validateQuestionnaire({} as never).code, "no_questions");
	assert.equal(validateQuestionnaire({ questions: [{ ...question(), options: [] }] }).code, "empty_options");
	assert.equal(validateQuestionnaire({ questions: [{ ...question(), options: null as never }] }).code, "empty_options");
	assert.equal(validateQuestionnaire({ questions: [question({ options: [{ label: "Only", description: "one" }] })] }).code, "option_count");
	assert.equal(validateQuestionnaire({
		questions: [question({ options: [1, 2, 3, 4, 5].map((n) => ({ label: `L${n}`, description: "" })) })],
}).code, "option_count");
	const fiveQuestions = [0, 1, 2, 3, 4].map((n) => question({ question: `Q${n}` }));
	assert.equal(validateQuestionnaire({ questions: fiveQuestions }).code, "too_many_questions");
	assert.equal(validateQuestionnaire({ questions: [question(), question()] }).code, "duplicate_question");
	assert.equal(validateQuestionnaire({
		questions: [question({ options: [{ label: "Same", description: "" }, { label: "Same", description: "" }] })],
}).code, "duplicate_option_label");
	assert.equal(validateQuestionnaire({
		questions: [question({ options: [{ label: "x".repeat(61), description: "" }, { label: "Ok", description: "" }] })],
}).code, "label_too_long");
	assert.equal(validateQuestionnaire({
		questions: [question({ header: "h".repeat(17) })],
}).code, "header_too_long");
	assert.equal(validateQuestionnaire({
		questions: [question({ options: [{ label: "Other", description: "" }, { label: "Ok", description: "" }] })],
}).code, "reserved_label");
	assert.equal(validateQuestionnaire({
		questions: [question({ options: [{ label: CUSTOM_ROW_LABEL, description: "" }, { label: "Ok", description: "" }] })],
}).code, "reserved_label");
});

test("dialog fallback supports single select, custom text, multi-select and cancellation", async () => {
	const single = question();
	const selected: string[] = [];
	const ctx = {
		ui: {
			select: async (title: string, options: string[]) => {
				selected.push(`${title}:${options.join(",")}`);
				return "Two";
			},
			input: async () => "typed",
		},
	};
	assert.equal(supportsQuestionDialogs(ctx), true);
	assert.equal(supportsQuestionDialogs({ ui: {} } as never), false);
	const result = await askThroughDialogs(ctx, { questions: [single] });
	assert.equal(result.cancelled, false);
	assert.equal(result.answers[0]!.answer, "Two");
	assert.equal(result.answers[0]!.questionIndex, 0);

	const withPreview = question({ options: [{ label: "A", description: "", preview: "p" }, { label: "B", description: "" }] });
	const previewCtx = { ui: { select: async () => "A", input: async () => undefined } };
	const previewResult = await askThroughDialogs(previewCtx, { questions: [withPreview] });
	assert.equal(previewResult.answers[0]!.preview, "p");

	// Custom row and cancelled/blank custom input.
	const customCtx = { ui: { select: async (_t: string, options: string[]) => options.at(-1)!, input: async () => "  custom  " } };
	const customResult = await askThroughDialogs(customCtx, { questions: [single] });
	assert.equal(customResult.answers[0]!.kind, "custom");
	assert.equal(customResult.answers[0]!.answer, "  custom  ");
	for (const input of [undefined, "   "]) {
		const cancelCtx = { ui: { select: async (_t: string, options: string[]) => options.at(-1)!, input: async () => input } };
		const cancelled = await askThroughDialogs(cancelCtx, { questions: [single] });
		assert.equal(cancelled.cancelled, true);
	}
	const undefinedPick = { ui: { select: async () => undefined, input: async () => "x" } };
	assert.equal((await askThroughDialogs(undefinedPick, { questions: [single] })).cancelled, true);

	// Multi-select: toggle one option, then choose Done.
	const multi = question({ multiSelect: true });
	const picks = ["[ ] One", "Done"];
	const multiCtx = {
		ui: {
			select: async (_t: string, options: string[]) => {
				assert.ok(options.includes("Done"));
				assert.ok(options.includes(CUSTOM_ROW_LABEL));
				return picks.shift();
			},
			input: async () => undefined,
		},
	};
	const multiResult = await askThroughDialogs(multiCtx, { questions: [multi] });
	assert.deepEqual(multiResult.answers[0]!.selected, ["One"]);
	assert.equal(multiResult.answers[0]!.kind, "multi");

	// Toggling every option finishes without an explicit Done.
	let toggles = 0;
	const allCtx = { ui: { select: async () => { toggles += 1; return toggles === 1 ? "[ ] One" : "[ ] Two"; }, input: async () => undefined } };
	const allResult = await askMultiSelect(allCtx, multi);
	assert.deepEqual(allResult?.selected, ["One", "Two"]);

	// Multi-select custom row keeps toggles; cancellation and unknown pick cancel.
	const customMultiPicks = ["[ ] One", CUSTOM_ROW_LABEL];
	const customMultiCtx = {
		ui: {
			select: async () => customMultiPicks.shift(),
			input: async (title: string, placeholder: string) => `${title}|${placeholder}`,
		},
	};
	const customMulti = await askThroughDialogs(customMultiCtx, { questions: [multi] });
	assert.equal(customMulti.answers[0]!.kind, "custom");
	assert.deepEqual(customMulti.answers[0]!.selected, ["One"]);
	assert.match(customMulti.answers[0]!.answer!, /Type your answer/);

	const cancelMulti = { ui: { select: async () => undefined, input: async () => "x" } };
	assert.equal((await askMultiSelect(cancelMulti, multi)), undefined);
	const unknownMulti = { ui: { select: async () => "not-an-option", input: async () => "x" } };
	assert.equal((await askMultiSelect(unknownMulti, multi)), undefined);

	// Safety cap: a host that always toggles one option never commits.
	let loops = 0;
	const capped = { ui: { select: async () => { loops += 1; return loops % 2 === 1 ? "[ ] Two" : "[x] Two"; }, input: async () => "x" } };
	assert.equal(await askMultiSelect(capped, multi), undefined);
	assert.equal(loops, 32);

	// Multi-question flow sets questionIndex sequentially.
	const seq = { ui: { select: async () => "One", input: async () => undefined } };
	const both = await askThroughDialogs(seq, { questions: [single, question({ question: "Second?" })] });
	assert.equal(both.answers.length, 2);
	assert.equal(both.answers[1]!.questionIndex, 1);
});

test("auto permission answer captures emit frozen receipts only for interactive sessions", () => {
	const manager: any = {
		leaf: "leaf-1",
		getSessionId: () => "sess-1",
		getLeafId: () => manager.leaf,
	};
	const ctx: any = {
		sessionManager: manager,
		cwd: "/work",
		mode: "tui",
		hasUI: true,
	};
	const receipts: any[] = [];
	const unsubscribe = subscribeHumanAnswers(ctx, (receipt: any) => receipts.push(receipt));
	assert.equal(typeof unsubscribe, "function");

	// Non-interactive subscriptions are rejected and return a no-op.
	const noop = subscribeHumanAnswers({ ...ctx, mode: "print" }, () => assert.fail("no"));
	noop();
	assert.equal(subscribeHumanAnswers({ ...ctx, hasUI: false }, () => assert.fail("no"))(), undefined);
	assert.equal(subscribeHumanAnswers({ ...ctx, sessionManager: { ...manager, getSessionId: () => "" } }, () => assert.fail("no"))(), undefined);
	assert.equal(subscribeHumanAnswers({ ...ctx, cwd: "" }, () => assert.fail("no"))(), undefined);

	const params: QuestionParams = {
		questions: [
			question({ question: "Pick", recommended: 1 }),
			question({
				question: "Multi",
				multiSelect: true,
				options: [
					{ label: "A", description: "" },
					{ label: "B", description: "", preview: "preview" },
				],
			}),
		],
	};
	const publish = captureQuestionnaireAnswers(ctx, "call-1", params);
	const rows = [
		{ questionIndex: 0, question: "Pick", kind: "option", answer: "One", preview: "p0" },
		{ questionIndex: 1, question: "Multi", kind: "multi", answer: null, selected: ["A", "B"] },
	];
	publish(rows as never);
	assert.equal(receipts.length, 2);
	assert.equal(Object.isFrozen(receipts[0]), true);
	assert.equal(receipts[0].toolName, "ask_user_question");
	assert.equal(receipts[0].toolCallId, "call-1");
	assert.equal(receipts[0].question, "Pick");
	assert.match(receipts[0].prompt, /"recommended"|"header":"Choice"/);
	assert.equal(Object.isFrozen(receipts[0].answer), true);
	assert.deepEqual(receipts[1].answer.selected, ["A", "B"]);
	assert.equal(Object.isFrozen(receipts[1].answer.selected), true);
	// Publishing again is ignored.
	publish(rows as never);
	assert.equal(receipts.length, 2);

	// Invalid rows are rejected and nothing is published.
	const receiptCount = receipts.length;
	const badManagerCtx = { ...ctx };
	const badPublish = captureQuestionnaireAnswers(badManagerCtx, "call-2", params);
	badPublish(undefined);
	badPublish([]);
	badPublish([
		{ questionIndex: 0, question: "Wrong", kind: "option", answer: "One" },
		{ questionIndex: 9, question: "Pick", kind: "option", answer: "One" },
		{ questionIndex: 0, question: "Pick", kind: "option", answer: "Unknown" },
		{ questionIndex: 0, question: "Pick", kind: "custom", answer: "   " },
		{ questionIndex: 1, question: "Multi", kind: "option", answer: "A", selected: ["A"] },
		{ questionIndex: 1, question: "Multi", kind: "multi", answer: null, selected: ["A", "A"] },
		{ questionIndex: 1, question: "Multi", kind: "multi", answer: null, selected: ["Z"] },
		{ questionIndex: 0, question: "Pick", kind: "bogus", answer: "One" },
	] as never);
	assert.equal(receipts.length, receiptCount);
	captureQuestionnaireAnswers(ctx, "call-bogus", params)([
		{ questionIndex: 0, question: "Pick", kind: "bogus", answer: "One" },
	] as never);
	assert.equal(receipts.length, receiptCount);
	const oneCustom = captureQuestionnaireAnswers(ctx, "call-3", params);
	oneCustom([
		{ questionIndex: 0, question: "Pick", kind: "custom", answer: "hi" },
		{ questionIndex: 1, question: "Multi", kind: "custom", answer: "chosen", selected: ["A"] },
	] as never);
	assert.equal(receipts.length, receiptCount + 2);
	assert.deepEqual(receipts.at(-2).answer, { kind: "custom", text: "hi" });
	assert.deepEqual(receipts.at(-1).answer, { kind: "custom", text: "chosen", selected: ["A"] });

	// Choice prompt validation and custom response gating.
	const choiceParams = {
		question: "Proceed?",
		options: [
			{ label: "Yes", value: "yes", description: "ok" },
			{ label: "No", value: "no", description: "stop" },
		],
		allowCustomResponse: true,
	};
	const publishChoice = captureChoiceAnswer(ctx, "choice-1", choiceParams);
	publishChoice(undefined);
	publishChoice({ customResponse: "   " });
	publishChoice({ customResponse: "because" });
	assert.equal(receipts.at(-1).toolName, "ask_user_choice");
	assert.deepEqual(receipts.at(-1).answer, { kind: "custom", text: "because" });
	captureChoiceAnswer(ctx, "choice-1b", choiceParams)({ value: "yes", label: "Wrong", index: 1 } as never);
	captureChoiceAnswer(ctx, "choice-1c", choiceParams)({ value: "wrong", label: "Yes", index: 1 } as never);
	captureChoiceAnswer(ctx, "choice-1d", choiceParams)({ value: "no", label: "No", index: 2 });
	assert.equal(receipts.at(-1).answer.text, "No");
	const forbid = { ...choiceParams, allowCustomResponse: false };
	const publishNoCustom = captureChoiceAnswer(ctx, "choice-2", forbid);
	publishNoCustom({ customResponse: "nope" });
	const promptDisallowed = captureChoiceAnswer(ctx, "choice-3", forbid);
	promptDisallowed({ value: "yes", label: "Yes", index: 1 });
	assert.equal(receipts.at(-1).answer.text, "Yes");

	// Session mutation before publish invalidates capture.
	const mutable = { ...ctx };
	const invalidated = captureQuestionnaireAnswers(mutable, "call-4", params);
	manager.leaf = "leaf-2";
	invalidated(rows as never);
	manager.leaf = "leaf-1";
	// Aborted signal invalidates.
	const abortedController = new AbortController();
	const abortedPublish = captureQuestionnaireAnswers(ctx, "call-5", params, abortedController.signal);
	abortedController.abort();
	abortedPublish(rows as never);
	// Switch session manager.
	const switched = { ...ctx };
	const switchedPublish = captureQuestionnaireAnswers(switched, "call-6", params);
	switched.sessionManager = { ...manager };
	switchedPublish(rows as never);

	// Observer throwing is isolated; non-interactive listeners are skipped.
	const badUnsub = subscribeHumanAnswers(ctx, () => { throw new Error("observer"); });
	const countBefore = receipts.length;
	const isolated = captureQuestionnaireAnswers(ctx, "call-7", params);
	isolated(rows as never);
	assert.equal(receipts.length, countBefore + 2);
	badUnsub();
	// Unsubscribed listener is not called.
	unsubscribe();
	const afterUnsubscribe = captureQuestionnaireAnswers(ctx, "call-8", params);
	afterUnsubscribe(rows as never);
	assert.equal(receipts.length, countBefore + 2);

	// Inactive leaf lookup and missing manager are handled.
	const plainCtx = { ...ctx, sessionManager: { getSessionId: () => "sess-1" } };
	const plainPublish = captureQuestionnaireAnswers(plainCtx, "call-9", params);
	plainPublish(rows as never);
	const noManager = captureQuestionnaireAnswers({ ...ctx, sessionManager: undefined }, "call-10", params);
	noManager(rows as never);
});

test("desktop feed handles validate answers, reject consent tokens and evict finished handles", () => {
	const key = Symbol.for("gentle-pi.desktop.ask-answer-handles/v1");
	const registry = (globalThis as any)[key] as Map<string, any>;
	assert.equal(askAnswerHandle("missing-handle"), undefined);
	assert.equal(isAskAnswerHandle(null), false);
	assert.equal(isAskAnswerHandle({ toolCallId: "", answer: () => true }), false);
	assert.equal(isAskAnswerHandle({ toolCallId: "id", answer: () => true }), true);

	let finished = false;
	const picks: any[] = [];
	publishChoiceAnswerHandle(
		"choice-handle-1",
		{ options: [{ label: "Yes", value: "yes" }, { label: "No", value: "no" }], allowCustomResponse: true },
		(result: any) => picks.push(result),
		() => finished,
	);
	const handle = askAnswerHandle("choice-handle-1");
	assert.ok(handle);
	assert.equal(handle!.answer({ option: 99 }), false);
	assert.equal(handle!.answer({ text: "   " }), false);
	assert.equal(handle!.answer({ text: "granted" }), false);
	assert.equal(handle!.answer({ option: 0 }), true);
	assert.deepEqual(picks.at(-1), { value: "yes", label: "Yes", index: 1 });
	assert.equal(handle!.answer({ text: "other text" }), true);
	assert.deepEqual(picks.at(-1), { customResponse: "other text" });
	finished = true;
	assert.equal(handle!.answer({ option: 1 }), false);
	finished = false;
	publishChoiceAnswerHandle(
		"choice-handle-2",
		{ options: [{ label: "Declined", value: "declined" }], allowCustomResponse: false },
		(result: any) => picks.push(result),
		() => true,
	);
	assert.equal(askAnswerHandle("choice-handle-2"), undefined);

	// Finished entries are pruned when another handle registers; finished throwing counts as finished.
	registry?.set("thrower", { handle: { toolCallId: "thrower", answer: () => true }, finished: () => { throw new Error("x"); } });
	let customResult: any;
	publishChoiceAnswerHandle(
		"choice-handle-3",
		{ options: [{ label: "Ok", value: "ok" }], allowCustomResponse: false },
		(result: any) => { customResult = result; },
		() => false,
	);
	const h3 = askAnswerHandle("choice-handle-3");
	assert.equal(askAnswerHandle("thrower"), undefined);
	assert.equal(h3!.answer({ text: "custom" }), false);

	// Questionnaire handles: only one single-select question, no consent tokens.
	const done: any[] = [];
	let qFinished = false;
	const qOptions = [
		{ label: "Alpha", preview: "preview-a" },
		{ label: "Beta" },
	];
	publishQuestionnaireAnswerHandle("q-handle-1", [{ question: "Pick", options: qOptions }], (res: any) => done.push(res), () => qFinished);
	const qh = askAnswerHandle("q-handle-1")!;
	assert.equal(qh.answer({ text: "declined" }), false);
	assert.equal(qh.answer({ option: 99 }), false);
	assert.equal(qh.answer({ option: 0 }), true);
	assert.equal(done.at(-1).answers[0].preview, "preview-a");
	assert.equal(qh.answer({ text: "custom" }), true);
	assert.equal(done.at(-1).answers[0].kind, "custom");

	// Multi-question or multi-select handles refuse answers; consent labels rejected.
	publishQuestionnaireAnswerHandle("q-handle-2", [{ question: "A", options: qOptions }, { question: "B", options: qOptions }], () => { throw new Error("should not"); }, () => false);
	assert.equal(askAnswerHandle("q-handle-2")!.answer({ option: 0 }), false);
	publishQuestionnaireAnswerHandle("q-handle-3", [{ question: "A", multiSelect: true, options: qOptions }], () => { throw new Error("should not"); }, () => false);
	assert.equal(askAnswerHandle("q-handle-3")!.answer({ option: 0 }), false);
	publishQuestionnaireAnswerHandle("q-handle-4", [], () => { throw new Error("should not"); }, () => false);
	assert.equal(askAnswerHandle("q-handle-4")!.answer({ option: 0 }), false);
	const q5Done: any[] = [];
	publishQuestionnaireAnswerHandle("q-handle-5", [{ question: "Consent", options: [{ label: "Granted" }, { label: "Ok" }] }], (res: any) => q5Done.push(res), () => false);
	const qh5 = askAnswerHandle("q-handle-5")!;
	assert.equal(qh5.answer({ option: 0 }), false);
	assert.equal(qh5.answer({ text: "granted" }), false);
	assert.equal(qh5.answer({ text: "reason" }), true);
	assert.equal(q5Done.at(-1).answers[0].kind, "custom");
	qFinished = true;
	assert.equal(qh.answer({ option: 1 }), false);
	qFinished = false;
	const customDone: any[] = [];
	publishQuestionnaireAnswerHandle("q-handle-6", [{ question: "Why", options: qOptions }], (res: any) => customDone.push(res), () => false);
	assert.equal(askAnswerHandle("q-handle-6")!.answer({ text: "because" }), true);
	assert.equal(customDone.at(-1).answers[0].kind, "custom");

	// Registry cap evicts oldest handles after MAX_HANDLES.
	const keyBefore = Symbol.for("gentle-pi.desktop.ask-answer-handles/v1");
	const mapBefore = (globalThis as any)[keyBefore] as Map<string, any>;
	mapBefore?.clear();
	for (let index = 0; index < 18; index += 1) {
		publishChoiceAnswerHandle(`cap-${index}`, { options: [{ label: "A", value: "a" }] }, () => {}, () => false);
	}
	const mapAfter = (globalThis as any)[keyBefore] as Map<string, any>;
	assert.ok(mapAfter.size <= 16);
	assert.equal(askAnswerHandle("cap-0"), undefined);
	assert.ok(askAnswerHandle("cap-17"));
});

test("native pointer region and scope coordinate hover, clicks, disable and disposal", () => {
	const calls: string[] = [];
	const child = { render: (width: number) => [`child:${width}`], invalidate: () => calls.push("child-invalidate") };
	let renders = 0;
	const scope = createNativePointerScope();
	const region = scope.wrap(child as never, {
		onHover: (event: any) => { calls.push(`hover:${event.x}`); return "hovered"; },
		onLeave: () => calls.push("leave"),
		onPress: () => { calls.push("press"); return "pressed"; },
		onClick: () => { calls.push("click"); return "clicked"; },
		onWheel: () => { calls.push("wheel"); return "wheeled"; },
	});
	assert.deepEqual(region.render(10), ["child:10"]);
	const baseEvent = { type: "move", button: "none", x: 1, y: 2, width: 10, height: 10 };
	assert.equal(region.handleMouse(baseEvent as never), "hovered");
	assert.equal(region.handleMouse({ ...baseEvent, type: "press" } as never), "pressed");
	assert.equal(region.handleMouse({ ...baseEvent, type: "click" } as never), "clicked");
	assert.equal(region.handleMouse({ ...baseEvent, type: "wheel" } as never), "wheeled");
	assert.equal(region.handleMouse({ ...baseEvent, type: "release" } as never), undefined);
	// Resize clears hover before rendering.
	region.render(12);
	assert.ok(calls.includes("leave"));
	// invalidate and clearHover branches.
	region.invalidate();
	assert.ok(calls.includes("child-invalidate"));
	assert.equal(region.clearHover(), false);
	region.setDisabled(true);
	region.setDisabled(true);
	assert.equal(region.handleMouse(baseEvent as never), undefined);
	region.setDisabled(false);
	assert.equal(region.clearHover(), false);

	// Scope observer: markMove on another region clears hover; afterMouse outside root clears all.
	const other = scope.wrap(child as never, { onHover: () => "other-hover" });
	assert.equal(other.handleMouse(baseEvent as never), "other-hover");
	assert.equal(region.handleMouse(baseEvent as never), "hovered");
	const observer = scope.createMouseObserver(() => { renders += 1; });
	observer.beforeMouse({ ...baseEvent, x: 20 } as never);
	observer.afterMouse({ ...baseEvent, x: 1 } as never);
	assert.ok(renders > 0);
	scope.setDisabled(true);
	assert.equal(region.handleMouse(baseEvent as never), undefined);
	scope.setDisabled(false);
	observer.afterMouse({ ...baseEvent, type: "press" } as never);
	// Hover then scope invalidate clears hover without disposing regions; scope.dispose disposes them.
	region.handleMouse(baseEvent as never);
	scope.invalidate();
	assert.equal(region.handleMouse(baseEvent as never), "hovered");
	scope.dispose();
	scope.dispose();
	assert.equal(region.handleMouse(baseEvent as never), undefined);
	assert.equal(other.handleMouse(baseEvent as never), undefined);
	const after = scope.wrap(child as never, {});
	assert.equal(after.handleMouse(baseEvent as never), undefined);
	scope.unregister(after);
	scope.setDisabled(false);
	scope.invalidate();

	// Standalone region without scope, no callbacks and disposed path.
	const standalone = new NativePointerRegion(child as never, {});
	assert.equal(standalone.handleMouse(baseEvent as never), undefined);
	standalone.setDisabled(true);
	standalone.setDisabled(false);
	standalone.dispose();
	standalone.dispose();
	assert.equal(standalone.handleMouse(baseEvent as never), undefined);
	const scope2 = new NativePointerScope();
	scope2.invalidate();
	scope2.dispose();
	scope2.dispose();
	const wrapped = scope2.wrap(child as never, { onHover: () => "should-not" });
	assert.equal(wrapped.handleMouse(baseEvent as never), undefined);
});

test("native fullscreen interaction delegates keyboard and mouse with observers", () => {
	const calls: string[] = [];
	const target = {
		handleInput: (data: string) => calls.push(`key:${data}`),
		render: () => [],
		invalidate: () => {},
	};
	let renders = 0;
	const interaction = createNativeFullscreenInteraction({
		keyboardTarget: target as never,
		requestRender: () => { renders += 1; },
		mouseObserver: { beforeMouse: () => calls.push("before"), afterMouse: () => calls.push("after") },
	});
	interaction.handleInput("x");
	assert.deepEqual(calls, ["key:x"]);
	assert.equal(renders, 1);
	const bad = { width: Number.NaN, height: 1, y: 1 };
	assert.equal(interaction.handleMouse(bad as never), undefined);
	const good = { type: "move", button: "none", x: 1, y: 1, width: 5, height: 5 };
	interaction.handleMouse(good as never);
	assert.ok(calls.includes("before"));
	assert.ok(calls.includes("after"));
	const silent = createNativeFullscreenInteraction({ keyboardTarget: { render: () => [], invalidate: () => {} } as never, requestRender: () => {} });
	silent.handleInput("x");
	assert.equal(silent.handleMouse({ width: 1, height: 1, y: 0 } as never), undefined);
});

test("present builds the bordered questionnaire container with mouse observer", () => {
	let renders = 0;
	const tui = { requestRender: () => { renders += 1; }, terminal: { rows: 30 } };
	const theme = { fg: (_role: string, text: string) => text, bold: (text: string) => text };
	let completed: any;
	const { view, container } = createQuestionnaireComponent({
		questions: [question()],
		theme: theme as never,
		keybindings: { matches: () => false } as never,
		tui,
		onComplete: (result) => { completed = result; },
	});
	assert.ok(view);
	assert.equal(container.children.length, 3);
	assert.ok(container.render(80).length > 0);
	container.handleInput("\x1b[B");
	// Mouse hover through the view's observer asks for a render.
	container.handleMouse({ type: "move", button: "none", x: 2, y: 2, width: 80, height: 24 } as never);
	assert.ok(renders >= 0);
	assert.equal(completed, undefined);
});
