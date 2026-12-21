import assert from "node:assert/strict";
import { test } from "node:test";
import { fromQuestionnaireResult, toQuestionnaireQuestions } from "../extensions/goal-questionnaire-adapter.ts";

test("goal questions map to the shared questionnaire shape", () => {
	const mapped = toQuestionnaireQuestions([
		{
			id: "confirm",
			question: "Confirm Goal Draft",
			context: "Objective: ship the thing\nTasks: 1. do it",
			options: ["Confirm — create this goal now", "Continue chatting — keep refining"],
			recommended: 0,
			allowCustom: false,
		},
		{
			id: "notes",
			question: "Anything to add?",
			context: "Context for a free-text question",
			options: [],
		},
	]);

	assert.equal(mapped.length, 2);
	assert.equal(mapped[0]?.header, "confirm");
	assert.equal(mapped[0]?.question, "Confirm Goal Draft");
	assert.equal(mapped[0]?.recommended, 0);
	assert.deepEqual(mapped[0]?.options.map((option) => option.label), [
		"Confirm — create this goal now",
		"Continue chatting — keep refining",
	]);
	// The context rides as the preview so the view shows it in its scrollable pane.
	assert.equal(mapped[0]?.options[0]?.preview, "Objective: ship the thing\nTasks: 1. do it");
	assert.equal(mapped[0]?.options[0]?.description, "");
	// No options to attach a preview to: the context joins the question text instead.
	assert.equal(mapped[1]?.question, "Anything to add?\n\nContext for a free-text question");
	assert.equal(mapped[1]?.options.length, 0);
});

test("shared questionnaire results map back to goal answers", () => {
	const questions = [
		{ id: "q1", question: "Which?", options: ["A", "B"] },
		{ id: "q2", question: "Why?", options: [] },
	];
	const ok = fromQuestionnaireResult(questions, {
		cancelled: false,
		answers: [
			{ questionIndex: 0, question: "Which?", kind: "option", answer: "B" },
			{ questionIndex: 1, question: "Why?", kind: "custom", answer: "because" },
		],
	}, true);
	assert.deepEqual(ok.answers, [
		{ id: "q1", question: "Which?", answer: "B", wasCustom: false },
		{ id: "q2", question: "Why?", answer: "because", wasCustom: true },
	]);
	assert.equal(ok.cancelled, false);
	assert.equal(ok.auditorEnabled, true);

	const cancelled = fromQuestionnaireResult(questions, {
		cancelled: true,
		answers: [{ questionIndex: 0, question: "Which?", kind: "option", answer: "A" }],
	}, false);
	assert.equal(cancelled.cancelled, true);
	assert.deepEqual(cancelled.answers, []);
	assert.equal(cancelled.auditorEnabled, false);
});
