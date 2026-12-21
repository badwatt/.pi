import assert from "node:assert/strict";
import { test } from "node:test";
import register from "../index.ts";
import { askAnswerHandle } from "../lib/desktop-feed-answers.ts";

const theme = {
	fg: (_color: string, text: string) => `<${_color}>${text}</${_color}>`,
	bold: (text: string) => `*${text}*`,
};

const question = {
	question: "Which colour?",
	header: "Colour",
	options: [
		{ label: "red", description: "warm", preview: "red preview" },
		{ label: "blue", description: "cool" },
	],
};

const makePi = () => {
	let tool: any;
	const emitted: Array<[string, unknown]> = [];
	const pi = {
		registerTool: (definition: any) => { tool = definition; },
		events: { emit: (name: string, data: unknown) => emitted.push([name, data]) },
	};
	return { pi, emitted, tool: () => tool };
};

const tui = { requestRender: () => {}, terminal: { rows: 30 } };
const keybindings = { matches: () => false };

test("registers the tool with metadata and renders calls and results", () => {
	const harness = makePi();
	register(harness.pi as never);
	const tool = harness.tool();
	assert.equal(tool.name, "ask_user_question");
	assert.equal(tool.renderShell, "self");
	assert.equal(tool.executionMode, "sequential");
	assert.ok(Array.isArray(tool.promptGuidelines));
	assert.ok(tool.parameters);

	const call = tool.renderCall({ questions: [question] }, theme).render(200).join("\n");
	assert.match(call, /ask_user_question/);
	assert.match(call, /Colour/);
	assert.match(call, /red, blue/);

	// Malformed question summaries and truncation.
	const malformed = tool.renderCall({ questions: [null, { header: 1, options: [null, { label: 2 }, { label: "ok" }] }] }, theme).render(200).join("\n");
	assert.match(malformed, /1\. /);
	assert.match(malformed, /\(ok\)/);
	const many = {
		questions: [{
			header: "Header",
			options: [{ label: "x".repeat(130), description: "" }],
		}],
	};
	const long = tool.renderCall(many, theme).render(200).join("\n");
	assert.match(long, /…/);
	const noQuestions = tool.renderCall({ questions: null }, theme).render(200).join("\n");
	assert.match(noQuestions, /ask_user_question/);

	// Results.
	const cancelled = tool.renderResult({ details: { cancelled: true } }, {}, theme).render(200).join("\n");
	assert.match(cancelled, /Cancelled/);
	const noAnswers = tool.renderResult({ details: {} }, {}, theme).render(200).join("\n");
	assert.match(noAnswers, /No answers/);
	const emptyDetails = tool.renderResult({}, {}, theme).render(200).join("\n");
	assert.match(emptyDetails, /No answers/);
	const answers = tool.renderResult({
		details: {
			answers: [
				{ questionIndex: 0, question: "Pick", kind: "option", answer: "red" },
				{ questionIndex: 1, question: "Multi", kind: "multi", selected: ["a", "b"], answer: null },
				{ questionIndex: 2, question: "Custom", kind: "custom", answer: "mine", selected: ["one"] },
				{ questionIndex: 3, question: "Custom", kind: "custom", answer: "plain" },
			],
		},
	}, {}, theme).render(200).join("\n");
	assert.match(answers, /Pick — red/);
	assert.match(answers, /Multi — a, b/);
	assert.match(answers, /Custom — \(custom\) mine — selected: one/);
	assert.match(answers, /Custom — \(custom\) plain/);
});

test("execute rejects invalid params and is unavailable outside interactive hosts", async () => {
	const harness = makePi();
	register(harness.pi as never);
	const tool = harness.tool();
	const ctx = { mode: "print", ui: {} };
	const invalid = await tool.execute("c0", { questions: [] }, undefined, undefined, ctx);
	assert.match(invalid.content[0].text, /Invalid questionnaire/);
	assert.equal(invalid.details.errorKind, "no_questions");
	assert.ok(invalid.details.error.code);
	assert.equal(harness.emitted.length, 0);

	const unavailable = await tool.execute("c1", { questions: [question] }, undefined, undefined, ctx);
	assert.match(unavailable.content[0].text, /outside the interactive TUI/);
	assert.equal(unavailable.details.errorKind, "unavailable_outside_tui");
});

test("execute uses native dialogs for interactive RPC hosts", async () => {
	const previous = process.env.GENTLE_SHELL_INTERACTIVE_HOST;
	process.env.GENTLE_SHELL_INTERACTIVE_HOST = "1";
	try {
		const harness = makePi();
		register(harness.pi as never);
		const tool = harness.tool();
		const picks = ["red"];
		const ctx = {
			mode: "rpc",
			hasUI: true,
			sessionManager: { getSessionId: () => "s1", getLeafId: () => "leaf" },
			cwd: "/w",
			ui: {
				select: async () => picks.shift(),
				input: async () => undefined,
			},
		};
		const result = await tool.execute("c-rpc", { questions: [question] }, undefined, undefined, ctx);
		assert.match(result.content[0].text, /1\. Which colour\? — red/);
		assert.match(result.content[0].text, /selected preview: red preview/);
		assert.deepEqual(result.details.answers[0], {
			questionIndex: 0,
			question: "Which colour?",
			kind: "option",
			answer: "red",
			preview: "red preview",
		});
		assert.deepEqual(harness.emitted, [
			["gentle-pi:ask-user-question:blocked", { active: true }],
			["gentle-pi:ask-user-question:blocked", { active: false }],
		]);

		const cancelCtx = { ...ctx, ui: { select: async () => undefined, input: async () => undefined } };
		const cancelled = await tool.execute("c-rpc-cancel", { questions: [question] }, undefined, undefined, cancelCtx);
		assert.match(cancelled.content[0].text, /User cancelled/);
		assert.equal(cancelled.details.cancelled, true);
	} finally {
		if (previous === undefined) delete process.env.GENTLE_SHELL_INTERACTIVE_HOST;
		else process.env.GENTLE_SHELL_INTERACTIVE_HOST = previous;
	}
});

test("execute renders the TUI component and formats option, multi and custom answers", async () => {
	const harness = makePi();
	register(harness.pi as never);
	const tool = harness.tool();
	let customOptions: any;
	const doneContext = {
		mode: "tui",
		hasUI: true,
		ui: {
			custom: async (factory: any, options: any) => {
				customOptions = options;
				return new Promise<any>((resolve) => {
					const component = factory(tui, theme, keybindings, (value: any) => resolve(value));
					assert.equal(typeof component.render, "function");
					const handle = askAnswerHandle("call-answer");
					assert.ok(handle);
					handle!.answer({ option: 0 });
				});
			},
		},
	};
	const singleParams = { questions: [question] };
	const answered = await tool.execute("call-answer", singleParams, undefined, undefined, doneContext);
	assert.equal(customOptions.blocked.kind, "question");
	assert.match(answered.content[0].text, /1\. Which colour\? — red/);
	assert.match(answered.content[0].text, /selected preview: red preview/);

	const doneContextCustom = {
		mode: "tui",
		hasUI: true,
		ui: {
			custom: async (factory: any) => new Promise<any>((resolve) => {
				const component = factory(tui, theme, keybindings, (value: any) => resolve(value));
				assert.equal(typeof component.render, "function");
				const handle = askAnswerHandle("call-custom");
				assert.ok(handle);
				handle!.answer({ text: "typed" });
			}),
		},
	};
	const custom = await tool.execute("call-custom", singleParams, undefined, undefined, doneContextCustom);
	assert.match(custom.content[0].text, /\(custom\) typed/);

	// Direct completion covers multi, custom-with-selection and empty answers text.
	const manualCtx = {
		mode: "tui",
		hasUI: true,
		ui: {
			custom: async (factory: any) => {
				let finish: any;
				const done = (value: any) => { finish = value; };
				factory(tui, theme, keybindings, done);
				done({
					cancelled: false,
					answers: [
						{ questionIndex: 0, question: "Multi", kind: "multi", selected: ["a"], answer: null },
						{ questionIndex: 1, question: "Custom", kind: "custom", answer: "why", selected: ["b"] },
					],
				});
				return finish;
			},
		},
	};
	const multi = await tool.execute("call-multi", { questions: [question] }, undefined, undefined, manualCtx);
	assert.match(multi.content[0].text, /selected: a/);
	assert.match(multi.content[0].text, /selected: b/);

	// Empty answers list has the default sentence.
	const emptyCtx = {
		mode: "tui",
		hasUI: true,
		ui: {
			custom: async (factory: any) => {
				factory(tui, theme, keybindings, () => {});
				return { cancelled: false, answers: [] };
			},
		},
	};
	const empty = await tool.execute("call-empty", { questions: [question] }, undefined, undefined, emptyCtx);
	assert.equal(empty.content[0].text, "The user answered the questionnaire.");

	// Undefined and cancelled selections both return cancelled.
	for (const selection of [undefined, { cancelled: true, answers: [] }] as const) {
		const cancelCtx = {
			mode: "tui",
			hasUI: true,
			ui: {
				custom: async (factory: any) => {
					factory(tui, theme, keybindings, () => {});
					return selection;
				},
			},
		};
		const cancelled = await tool.execute("call-cancel", { questions: [question] }, undefined, undefined, cancelCtx);
		assert.equal(cancelled.details.cancelled, true);
	}
});
