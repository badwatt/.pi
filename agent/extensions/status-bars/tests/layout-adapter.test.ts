import assert from "node:assert/strict";
import { test } from "node:test";
import {
	LAYOUT_ADAPTER_VERSION,
	LAYOUT_NODE,
	installLayoutTopRow,
	type LayoutComponent,
} from "../layout-adapter.ts";

const bar: LayoutComponent = { render: () => ["bar"], invalidate: () => {} };

test("layout adapter declares its protocol version and installs a top row", () => {
	assert.equal(LAYOUT_ADAPTER_VERSION, 1);
	const original = () => ({ type: "vstack", entries: [] });
	const root: any = { render: () => ["frame"], invalidate: () => {} };
	root[LAYOUT_NODE] = original;
	let renders = 0;
	const result = installLayoutTopRow(
		{ mode: "fullscreen", layoutRoot: root, requestRender: () => { renders += 1; } },
		bar,
	);
	assert.equal(result.installed, true);
	if (!result.installed) return;
	const node = root[LAYOUT_NODE]();
	assert.equal(node.type, "vstack");
	assert.equal(node.entries.length, 2);
	assert.equal(node.entries[0].component, bar);
	assert.deepEqual(node.entries[1].component[LAYOUT_NODE](), { type: "vstack", entries: [] });
	assert.equal(renders, 1);
	result.restore();
	assert.equal(root[LAYOUT_NODE], original);
	assert.equal(renders, 2);
	// Restoring after the root was replaced by someone else leaves it alone.
	const other = () => ({ type: "vstack", entries: [] });
	root[LAYOUT_NODE] = other;
	const second = installLayoutTopRow({ mode: "fullscreen", layoutRoot: root }, bar);
	assert.equal(second.installed, true);
	if (second.installed) {
		root[LAYOUT_NODE] = other;
		second.restore();
		assert.equal(root[LAYOUT_NODE], other);
	}
});

test("layout adapter falls back when the host or layout shape is unavailable", () => {
	assert.equal(installLayoutTopRow(null, bar).installed, false);
	assert.equal(installLayoutTopRow("tui", bar).installed, false);
	assert.equal(installLayoutTopRow({ mode: "inline", layoutRoot: {} }, bar).installed, false);
	assert.equal(installLayoutTopRow({ mode: "fullscreen", layoutRoot: null }, bar).installed, false);
	assert.equal(installLayoutTopRow({ mode: "fullscreen", layoutRoot: {} }, bar).installed, false);
	assert.equal(
		installLayoutTopRow({ mode: "fullscreen", layoutRoot: { [LAYOUT_NODE]: () => null } }, bar).installed,
		false,
	);
	assert.equal(
		installLayoutTopRow({ mode: "fullscreen", layoutRoot: { [LAYOUT_NODE]: () => ({ type: 1 }) } }, bar).installed,
		false,
	);
	assert.equal(
		installLayoutTopRow(
			{
				mode: "fullscreen",
				get layoutRoot() {
					throw new Error("boom");
				},
			},
			bar,
		).installed,
		false,
	);
});
