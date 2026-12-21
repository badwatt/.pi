import assert from "node:assert/strict";
import { test } from "node:test";
import {
	anchoredScrollOffset,
	clampScrollOffset,
	compactRowBudget,
	compactTaskList,
	compactTaskViewportRows,
	deriveTaskListViewport,
	expandedTaskViewportRows,
	latestCompletedNodeIndex,
	maxScrollOffset,
	taskViewportPageSize,
} from "../extensions/widgets/task-viewport.ts";
import { scrollBy, TaskScroll } from "../extensions/widgets/task-scroll.ts";
import { registerGoalContext } from "../extensions/goal-context.ts";

test("task viewport maths: anchoring, budgets, clamping and viewport windows", () => {
	// latestCompletedNodeIndex: last among equal timestamps; ignores non-complete/missing timestamps.
	assert.equal(latestCompletedNodeIndex([]), -1);
	assert.equal(latestCompletedNodeIndex([{ status: "pending" }, { status: "complete" }]), -1);
	assert.equal(latestCompletedNodeIndex([{ status: "complete", completedAt: "2026" }, { status: "complete", completedAt: "2025" }]), 0);
	assert.equal(latestCompletedNodeIndex([{ status: "complete", completedAt: "2025" }, { status: "complete", completedAt: "2025" }]), 1);
	assert.equal(latestCompletedNodeIndex([{ status: "skipped", completedAt: "2026" }]), -1);

	assert.equal(maxScrollOffset(10, 4), 6);
	assert.equal(maxScrollOffset(2, 4), 0);
	assert.equal(clampScrollOffset(-5, 10, 4), 0);
	assert.equal(clampScrollOffset(99, 10, 4), 6);
	assert.equal(clampScrollOffset(2.9, 10, 4), 2);

	// anchoredScrollOffset defaults to bottom-anchored to most recent completion.
	const nodes = [
		{ status: "complete", completedAt: "1" },
		{ status: "pending" },
		{ status: "pending" },
		{ status: "pending" },
		{ status: "complete", completedAt: "9" },
		{ status: "pending" },
	];
	assert.equal(anchoredScrollOffset(nodes, 4), 1);
	// No completed node or zero rows -> 0.
	assert.equal(anchoredScrollOffset([{ status: "pending" }], 4), 0);
	assert.equal(anchoredScrollOffset(nodes, 0), 0);

	// width-based budgets.
	assert.equal(compactTaskViewportRows(120), 5);
	assert.equal(compactTaskViewportRows(100), 5);
	assert.equal(compactTaskViewportRows(99), 4);
	assert.equal(compactTaskViewportRows(70), 4);
	assert.equal(compactTaskViewportRows(69), 3);
	assert.equal(compactTaskViewportRows(50), 3);
	assert.equal(compactTaskViewportRows(49), 2);
	assert.equal(compactRowBudget(120), 5);
	assert.equal(compactRowBudget(49, 0), 0);
	assert.equal(compactRowBudget(49, 9), 9);
	assert.equal(expandedTaskViewportRows(120), 20);
	assert.equal(expandedTaskViewportRows(70), 16);
	assert.equal(expandedTaskViewportRows(50), 12);
	assert.equal(expandedTaskViewportRows(49), 8);
	assert.equal(taskViewportPageSize(10), 10);
	assert.equal(taskViewportPageSize(0), 1);
	assert.equal(taskViewportPageSize(-3), 1);
	assert.equal(taskViewportPageSize(2.7), 2);

	// compactTaskList filters depth and optional hideCompleted (current stays).
	const list = [
		{ depth: 0, status: "complete", isCurrent: false, id: "a" },
		{ depth: 0, status: "complete", isCurrent: true, id: "b" },
		{ depth: 0, status: "pending", isCurrent: false, id: "c" },
		{ depth: 1, status: "pending", isCurrent: false, id: "d" },
		{ depth: 0, status: "skipped", isCurrent: false, id: "e" },
	];
	assert.deepEqual(compactTaskList(list).map((n) => n.id), ["a", "b", "c", "e"]);
	assert.deepEqual(compactTaskList(list, true).map((n) => n.id), ["b", "c"]);
	assert.deepEqual(compactTaskList(list, false).map((n) => n.id), ["a", "b", "c", "e"]);

	// deriveTaskListViewport clamps and reports hidden rows.
	const v = deriveTaskListViewport(10, 4, 3);
	assert.deepEqual(v, { totalRows: 10, rows: 4, offset: 3, maxOffset: 6, hiddenAbove: 3, hiddenBelow: 3 });
	const top = deriveTaskListViewport(10, 4, -5);
	assert.deepEqual(top, { totalRows: 10, rows: 4, offset: 0, maxOffset: 6, hiddenAbove: 0, hiddenBelow: 6 });
	const bottom = deriveTaskListViewport(10, 4, 99);
	assert.equal(bottom.offset, 6);
	assert.equal(bottom.hiddenBelow, 0);
	const fits = deriveTaskListViewport(2, 5, 0);
	assert.deepEqual(fits, { totalRows: 2, rows: 5, offset: 0, maxOffset: 0, hiddenAbove: 0, hiddenBelow: 0 });
	const negativeRows = deriveTaskListViewport(3, -1, 0);
	assert.equal(negativeRows.rows, 0);
	assert.equal(negativeRows.hiddenBelow, 3);
	const negativeTotal = deriveTaskListViewport(-2, 2, 0);
	assert.equal(negativeTotal.hiddenBelow, 0);
});

test("scrollBy moves by keys and clamps; TaskScroll re-anchors and consumes keys appropriately", () => {
	assert.equal(scrollBy("up", 2, 10, 4), 1);
	assert.equal(scrollBy("up", 0, 10, 4), 0);
	assert.equal(scrollBy("down", 2, 10, 4), 3);
	assert.equal(scrollBy("down", 99, 10, 4), 6);
	assert.equal(scrollBy("pageUp", 5, 10, 4), 1);
	assert.equal(scrollBy("pageDown", 1, 10, 4), 5);
	assert.equal(scrollBy("home", 5, 10, 4), 0);
	assert.equal(scrollBy("end", 0, 10, 4), 6);
	assert.equal(scrollBy("pageDown", 0, 2, 4), 0);

	const scroll = new TaskScroll();
	const tree = Array.from({ length: 10 }, (_, i) => ({
		id: `t${i}`,
		depth: 0,
		status: i === 4 ? "complete" : "pending",
		completedAt: i === 4 ? "2026" : undefined,
		isCurrent: false,
	})) as any[];
	const model = { goalId: "g1", taskTree: tree } as any;
	// First reanchor positions at the anchored default.
	scroll.reanchor(model, 120);
	assert.equal(scroll.compactOffset, Math.max(0, 4 - (5 - 1)));
	assert.equal(scroll.expandedOffset, Math.max(0, 4 - (20 - 1)));
	// Edits scroll offsets; same model keeps them.
	scroll.compactOffset = 2;
	scroll.expandedOffset = 3;
	scroll.reanchor(model, 120);
	assert.equal(scroll.compactOffset, 2);
	assert.equal(scroll.expandedOffset, 3);
	// New completion moves latestAt and reanchors.
	const tree2 = tree.map((n, i) => (i === 8 ? { ...n, status: "complete", completedAt: "2027" } : n));
	scroll.reanchor({ goalId: "g1", taskTree: tree2 } as any, 120);
	assert.equal(scroll.compactOffset, 4);
	// Goal change resets to anchor.
	scroll.reanchor({ goalId: "g2", taskTree: tree } as any, 120);
	assert.equal(scroll.compactOffset, 0);
	// Empty model resets offsets to 0.
	scroll.compactOffset = 3;
	scroll.expandedOffset = 2;
	scroll.reanchor(null, 120);
	assert.equal(scroll.compactOffset, 0);
	assert.equal(scroll.expandedOffset, 0);
	// Missing goalId/tree with empty tree resets.
	scroll.compactOffset = 5;
	scroll.reanchor({ goalId: "g3" } as any, 120);
	assert.equal(scroll.compactOffset, 0);

	// scrollCompact: false when list fits; scrolls when overflowing; honours hideCompleted and maxTaskRows.
	assert.equal(scroll.scrollCompact("down", { taskTree: tree.slice(0, 2) } as any, 120), false);
	scroll.compactOffset = 0;
	const overflow = { taskTree: Array.from({ length: 10 }, (_, i) => ({ id: `t${i}`, depth: 0, status: "pending", isCurrent: false })) } as any;
	assert.equal(scroll.scrollCompact("down", overflow, 120), true);
	assert.equal(scroll.compactOffset, 1);
	assert.equal(scroll.scrollCompact("end", overflow, 120), true);
	assert.equal(scroll.scrollOffset ?? scroll.compactOffset, 10 - 5);
	// hideCompleted with only 2 remaining fits.
	const hidden = { taskTree: Array.from({ length: 10 }, (_, i) => ({ id: `t${i}`, depth: 0, status: i < 8 ? "complete" : "pending", isCurrent: false })) } as any;
	assert.equal(scroll.scrollCompact("down", hidden, 120, { hideCompleted: true }), false);

	// scrollExpanded: ignored on empty, held when fits, scrolled otherwise.
	assert.equal(scroll.scrollExpanded("down", null, 120), "ignored");
	assert.equal(scroll.scrollExpanded("down", { taskTree: tree.slice(0, 3) } as any, 120), "held");
	const bigTree = Array.from({ length: 30 }, (_, i) => ({ id: `t${i}`, depth: 0, status: "pending", isCurrent: false })) as any[];
	scroll.expandedOffset = 0;
	assert.equal(scroll.scrollExpanded("pageDown", { taskTree: bigTree } as any, 120), "scrolled");
	assert.equal(scroll.expandedOffset, 10);
	assert.equal(scroll.scrollExpanded("end", { taskTree: bigTree } as any, 120), "scrolled");
	assert.equal(scroll.expandedOffset, 10);
});

test("registerGoalContext maps transform results to context_with_system payload", () => {
	const handlers = new Map<string, (event: any, ctx: any) => any>();
	const pi = { on: (name: string, handler: any) => { handlers.set(name, handler); } };
	const ctx = { cwd: "/w" };
	let mode: "null" | "array" = "array";
	registerGoalContext(pi as never, (messages, receivedCtx) => {
		assert.equal(receivedCtx, ctx);
		return mode === "null" ? null : [...messages, { role: "extra" }];
	});
	const handler = handlers.get("context_with_system")!;
	assert.deepEqual(handler({ messages: [{ role: "user" }] }, ctx), { messages: [{ role: "user" }, { role: "extra" }] });
	mode = "null";
	assert.equal(handler({ messages: [] }, ctx), undefined);
});
