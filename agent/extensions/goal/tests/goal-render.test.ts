import assert from "node:assert/strict";
import { test } from "node:test";
import { oneLineSummary, renderGoalResult } from "../extensions/goal-render.ts";

const theme = {
	fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
};

test("oneLineSummary renders status, token tail and truncated objective", () => {
	assert.equal(oneLineSummary(null), "No goal is set.");
	const goal = {
		status: "active",
		objective: "A".repeat(200),
		usage: { tokensUsed: 1500, activeSeconds: 0 },
	} as never;
	const line = oneLineSummary(goal);
	assert.match(line, /^active \[1\.5K\] - /);
	assert.ok(line.length < 230);
	const noTokens = oneLineSummary({ status: "complete", objective: "done", usage: { tokensUsed: 0, activeSeconds: 1 } } as never);
	assert.match(noTokens, /^complete - /);
});

test("renderGoalResult covers expanded details, plain text and goal summaries", () => {
	const text = (value: string) => ({ content: [{ type: "text", text: value }], details: undefined });
	assert.deepEqual(
		renderGoalResult({ content: [], details: { resultDetail: "why", goal: null } }, { expanded: true }, theme as never).render(),
		["", "why"],
	);
	assert.deepEqual(
		renderGoalResult(text("plain"), undefined, theme as never).render(),
		["plain"],
	);
	assert.deepEqual(
		renderGoalResult({ content: [{ type: "image" }, { type: "text", text: "fallback" }], details: null }, undefined, theme as never).render(),
		["fallback"],
	);
	assert.deepEqual(renderGoalResult({ content: [], details: null }, undefined, theme as never).render(), [""]);
	for (const prefix of [
		"Goal audit ok",
		"Goal completion rejected: no",
		"Goal complete.",
		"Goal paused.",
		"Goal aborted.",
		"Goal confirmed and created.",
	]) {
		assert.deepEqual(
			renderGoalResult({ content: [{ type: "text", text: prefix }], details: { goal: null } }, undefined, theme as never).render(),
			[prefix],
		);
	}
	const summary = renderGoalResult(
		{ content: [{ type: "text", text: "ignored" }], details: { goal: { status: "active", objective: "Ship", usage: { tokensUsed: 0, activeSeconds: 0 } } } },
		undefined,
		theme as never,
	).render();
	assert.match(summary[0]!, /<accent>Goal <\/accent>/);
	assert.match(summary[0]!, /active - Ship/);
});
