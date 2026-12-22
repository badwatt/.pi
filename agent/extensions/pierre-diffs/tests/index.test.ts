import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { settingsLists } from "./pi-stub.mjs";

const agentDir = mkdtempSync(join(tmpdir(), "pierre-diffs-agent-"));
process.env.PIERRE_TEST_AGENT_DIR = agentDir;
writeFileSync(join(agentDir, "settings.json"), "{}");
const { default: register } = await import("../index.ts");
const { setExtSetting } = await import("../../extension-settings/index.ts");

const theme = {
	fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
	bold: (text: string) => `*${text}*`,
	colors: {
		toolSuccessBg: "bg",
		toolDiffAdded: "added",
		toolDiffRemoved: "removed",
	},
};

const PATCH = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,3 @@
 line1
 
-old
+new
+extra
`;

const makeContext = (overrides: Record<string, any> = {}) => ({
	isError: false,
	args: { path: "src/a.ts", content: "one\ntwo\n" },
	toolCallId: "call-1",
	signal: new AbortController().signal,
	cwd: "/repo",
	keyHint: (key: string, hint: string) => `${key}:${hint}`,
	...overrides,
});

const makePi = () => {
	const handlers = new Map<string, (event: any, ctx: any) => any>();
	const tools = new Map<string, any>();
	const entries = new Map<string, any>();
	let command: any;
	const appended: Array<[string, any]> = [];
	const snapshots = { reset: 0 };
	const patches: Array<string | undefined> = [];
	let treeCounter = 0;
	const pi = {
		on: (name: string, handler: any) => { handlers.set(name, handler); },
		registerTool: (def: any) => { tools.set(def.name, def); },
		registerEntryRenderer: (type: string, renderer: any) => { entries.set(type, renderer); },
		registerCommand: (name: string, def: any) => { command = def; },
		appendEntry: (type: string, data: any) => { appended.push([type, data]); },
		exec: async (commandName: string, args: string[]) => {
			if (commandName === "git") {
				if (args.includes("--show-toplevel")) return { stdout: "/repo\n", stderr: "", code: 0 };
				if (args.includes("--is-inside-work-tree")) return { stdout: "true\n", stderr: "", code: 0 };
				if (args.includes("--git-dir")) return { stdout: ".git\n", stderr: "", code: 0 };
				if (args.includes("diff-tree")) return { stdout: patches.shift() ?? "", stderr: "", code: 0 };
			}
			if (commandName === "env") {
				if (args.includes("write-tree")) return { stdout: `tree-${++treeCounter}\n`, stderr: "", code: 0 };
				if (args.includes("add")) return { stdout: "", stderr: "", code: 0 };
			}
			return { stdout: "", stderr: "", code: 0 };
		},
	};
	return {
		pi, handlers, tools, entries,
		getCommand: () => command,
		appended,
		patches,
		snapshots,
	};
};

test("edit and write tool renderers cover call, error, plain, disabled and cached diff paths", async () => {
	const harness = makePi();
	register(harness.pi as never);
	const edit = harness.tools.get("edit");
	const write = harness.tools.get("write");
	assert.equal(edit.name, "edit");
	assert.equal(write.name, "write");

	// renderCall
	assert.match(edit.renderCall({ path: "src/a.ts" }, theme).render()[0]!, /edit/);
	assert.match(write.renderCall({ path: "a.txt", content: "one\ntwo" }, theme).render()[0]!, /2 lines/);
	assert.match(write.renderCall({ path: "a.txt", content: "one\ntwo\n" }, theme).render()[0]!, /2 lines/);
	assert.match(write.renderCall({ path: "a.txt", content: "" }, theme).render()[0]!, /0 lines/);

	// Errors, including fallback text when content is missing.
	const errorCtx = makeContext({ isError: true });
	assert.match(edit.renderResult({ content: [{ type: "text", text: "bad\nmore" }] }, { expanded: false }, theme, errorCtx).render()[0]!, /bad/);
	assert.match(edit.renderResult({ content: [] }, { expanded: false }, theme, errorCtx).render()[0]!, /edit failed/);
	assert.match(write.renderResult({ content: [{ type: "text", text: "nope\nmore" }] }, { expanded: false }, theme, errorCtx).render()[0]!, /nope/);
	assert.match(write.renderResult({ content: [] }, { expanded: false }, theme, errorCtx).render()[0]!, /write failed/);

	// Plain fallbacks: details.diff, no details, no patch.
	assert.match(edit.renderResult({ content: [], details: { diff: "+a\n-b\n c" } }, { expanded: false }, theme, makeContext()).render().join("\n"), /toolDiffAdded/);
	assert.match(edit.renderResult({ content: [], details: {} }, { expanded: false }, theme, makeContext()).render()[0]!, /Applied/);
	assert.match(edit.renderResult({ content: [], details: { diff: "+a" } }, { expanded: false }, theme, makeContext()).render()[0]!, /toolDiffAdded/);

	// Enabled edit diff; second render hits the cache, a new width misses it.
	const editResult = { content: [], details: { patch: PATCH } };
	const component = edit.renderResult(editResult, { expanded: false }, theme, makeContext());
	const first = component.render(80);
	assert.ok(first.length > 0);
	assert.match(first.join("\n"), /new/);
	assert.deepEqual(component.render(80), first);
	const resized = component.render(100);
	assert.ok(resized.length > 0);
	component.invalidate();
	const expanded = edit.renderResult(editResult, { expanded: true }, theme, makeContext({ toolCallId: "call-expanded" }));
	assert.match(expanded.render(80).join("\n"), /new/);

	// Write preview and expanded write; content ending with newline and long line paths.
	const writeResult = { content: [], details: {} };
	const writeComp = write.renderResult(writeResult, { expanded: false }, theme, makeContext({ toolCallId: "write-1", args: { path: "src/new.ts", content: "a\nb\n" } }));
	assert.ok(writeComp.render(80).length > 0);
	const writeExpanded = write.renderResult(writeResult, { expanded: true }, theme, makeContext({ toolCallId: "write-2", args: { path: "src/new.ts", content: "a\nb" } }));
	assert.ok(writeExpanded.render(80).length > 0);

	// Unsupported language falls back to plain highlight and long lines skip highlighting.
	const badPatch = `diff --git a/a.bad b/a.bad
--- a/a.bad
+++ a/a.bad
@@ -1 +1 @@
-old
+${"x".repeat(1001)}
`;
	const bad = edit.renderResult({ content: [], details: { patch: badPatch } }, { expanded: false }, theme, makeContext({ toolCallId: "bad-1", args: { path: "a.bad" } }));
	assert.ok(bad.render(80).length > 0);
	const badAgain = edit.renderResult({ content: [], details: { patch: badPatch } }, { expanded: false }, theme, makeContext({ toolCallId: "bad-2", args: { path: "a.bad" } }));
	assert.ok(badAgain.render(80).length > 0);

	// Renderer disabled: plain patch output for edit and "Written" for write.
	setExtSetting("pierre-diffs", { enabled: false });
	harness.handlers.get("session_start")!({});
	const disabledEdit = edit.renderResult({ content: [], details: { patch: PATCH } }, { expanded: false }, theme, makeContext());
	assert.match(disabledEdit.render().join("\n"), /toolDiffAdded/);
	const disabledWrite = write.renderResult(writeResult, { expanded: false }, theme, makeContext());
	assert.match(disabledWrite.render()[0]!, /Written/);
	setExtSetting("pierre-diffs", {});
	harness.handlers.get("session_start")!({});

	// Cache churn: more than CACHE_LIMIT distinct calls evicts the oldest entry.
	for (let index = 0; index < 66; index += 1) {
		const comp = edit.renderResult(editResult, { expanded: false }, theme, makeContext({ toolCallId: `evict-${index}` }));
		assert.ok(comp.render(60).length > 0);
	}

	// Highlight cache churn to cover eviction in highlightLine.
	for (let index = 0; index < 1502; index += 1) {
		const patch = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ a.ts
@@ -1 +1 @@
-old
+line-${index}
`;
		const comp = edit.renderResult({ content: [], details: { patch } }, { expanded: false }, theme, makeContext({ toolCallId: `hl-${index}` }));
		assert.ok(comp.render(80).length > 0);
	}
});

test("edit and write renderCall shows pending previews while streaming", async () => {
	const harness = makePi();
	register(harness.pi as never);
	const edit = harness.tools.get("edit");
	const write = harness.tools.get("write");
	const dir = mkdtempSync(join(tmpdir(), "pierre-call-"));
	try {
		writeFileSync(join(dir, "code.ts"), "const value = 1;\nconst keep = 2;\n");
		const keyHint = (key: string, hint: string) => `${key}:${hint}`;
		const streaming = (overrides: Record<string, any> = {}) => ({
			cwd: dir,
			isPartial: true,
			toolCallId: "pending-1",
			expanded: false,
			keyHint,
			...overrides,
		});

		// Edit preview while args stream, cached across frames and invalidated by width.
		const editArgs = { path: "code.ts", edits: [{ oldText: "const value = 1;", newText: "const value = 42;" }] };
		const editComponent = edit.renderCall(editArgs, theme, streaming());
		const editLines = editComponent.render(80);
		assert.match(editLines.join("\n"), /pending edit/);
		assert.match(editLines.join("\n"), /const value = 1;/);
		assert.match(editLines.join("\n"), /const value = 42;/);
		assert.deepEqual(editComponent.render(80), editLines);
		assert.ok(editComponent.render(100).length > 0);
		const expandedEdit = edit.renderCall(editArgs, theme, streaming({ toolCallId: "pending-expanded", expanded: true }));
		assert.match(expandedEdit.render(80).join("\n"), /pending edit/);

		// Unmatched edit and partial write without content stay headers.
		const unmatched = edit.renderCall({ path: "code.ts", edits: [{ oldText: "nope", newText: "x" }] }, theme, streaming({ toolCallId: "pending-none" }));
		assert.match(unmatched.render(80)[0]!, /edit/);
		assert.doesNotMatch(unmatched.render(80).join("\n"), /pending/);
		const partialWrite = write.renderCall({ path: "brand.ts" }, theme, streaming({ toolCallId: "pending-partial" }));
		assert.match(partialWrite.render(80)[0]!, /0 lines/);
		assert.doesNotMatch(partialWrite.render(80).join("\n"), /pending/);

		// Write overwrite and create previews.
		const overwrite = write.renderCall({ path: "code.ts", content: "const value = 9;\nconst keep = 2;\n" }, theme, streaming({ toolCallId: "pending-overwrite" }));
		const overwriteLines = overwrite.render(200).join("\n");
		assert.match(overwriteLines, /pending overwrite/);
		assert.match(overwriteLines, /const value = 1;/);
		assert.match(overwriteLines, /const value = 9;/);
		const create = write.renderCall({ path: "brand.ts", content: "alpha\nbeta\n" }, theme, streaming({ toolCallId: "pending-create" }));
		const createLines = create.render(200).join("\n");
		assert.match(createLines, /pending create/);
		assert.match(createLines, /alpha/);
		const expandedWrite = write.renderCall({ path: "brand.ts", content: "alpha\nbeta\n" }, theme, streaming({ toolCallId: "pending-write-expanded", expanded: true }));
		assert.match(expandedWrite.render(200).join("\n"), /pending create/);

		// Once streaming ends (or without a workspace) only the header is rendered.
		const settled = write.renderCall({ path: "brand.ts", content: "alpha\n" }, theme, streaming({ isPartial: false }));
		assert.doesNotMatch(settled.render(80).join("\n"), /pending/);
		const noWorkspace = write.renderCall({ path: "brand.ts", content: "alpha\n" }, theme, { isPartial: true, toolCallId: "pending-nowhere" });
		assert.doesNotMatch(noWorkspace.render(80).join("\n"), /pending/);
		const noPath = write.renderCall({}, theme, streaming({ toolCallId: "pending-nopath" }));
		assert.match(noPath.render(80)[0]!, /write/);

		// Disabled renderer keeps the plain header.
		setExtSetting("pierre-diffs", { enabled: false });
		harness.handlers.get("session_start")!({});
		const disabled = write.renderCall({ path: "brand.ts", content: "alpha\n" }, theme, streaming({ toolCallId: "pending-disabled" }));
		assert.doesNotMatch(disabled.render(80).join("\n"), /pending/);
		setExtSetting("pierre-diffs", {});
		harness.handlers.get("session_start")!({});
	} finally {
		// Keep the temp directory cleanup best-effort.
		const { rmSync } = await import("node:fs");
		rmSync(dir, { recursive: true, force: true });
	}
});

test("live worktree widget updates while a mutating tool runs", async () => {
	const harness = makePi();
	register(harness.pi as never);
	const call = harness.handlers.get("tool_call")!;
	const result = harness.handlers.get("tool_result")!;
	const end = harness.handlers.get("tool_execution_end")!;
	const shutdown = harness.handlers.get("session_shutdown")!;
	const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

	const widgets = new Map<string, any>();
	const cleared: string[] = [];
	let renders = 0;
	const tui = { requestRender: () => { renders += 1; } };
	const ui = {
		setWidget: (id: string, content: any) => {
			if (content === undefined) {
				cleared.push(id);
				widgets.delete(id);
			} else widgets.set(id, content);
		},
	};
	const ctx = { cwd: "/repo", signal: new AbortController().signal, ui };

	// Inline edit/write never start a live worktree widget.
	await call({ toolName: "edit", toolCallId: "inline-1" }, ctx);
	assert.equal(widgets.size, 0);

	await call({ toolName: "bash", toolCallId: "live-1" }, ctx);
	const factory = widgets.get("pierre-diffs-live:live-1");
	assert.equal(typeof factory, "function");
	const component = factory(tui, theme);
	assert.deepEqual(component.render(80), []);
	component.invalidate();

	harness.patches.push(PATCH);
	await sleep(320);
	assert.ok(renders >= 1);
	const lines = component.render(80).join("\n");
	assert.match(lines, /live diff/);
	assert.match(lines, /1 file/);
	assert.match(lines, /\+2 -1/);
	assert.match(lines, />new</);
	assert.deepEqual(component.render(80), component.render(80));

	// A later poll sees a new patch and repaints the same widget.
	const secondPatch = `diff --git a/bin.ts b/bin.ts\n--- a/bin.ts\n+++ b/bin.ts\n@@ -1 +1 @@\n-a\n+b\n`;
	harness.patches.push(secondPatch);
	await sleep(320);
	assert.ok(renders >= 2);
	assert.match(component.render(80).join("\n"), />b</);

	// tool_result clears the widget before appending the final entry.
	harness.patches.push(PATCH);
	await result({ toolName: "bash", toolCallId: "live-1" }, ctx);
	assert.ok(cleared.includes("pierre-diffs-live:live-1"));
	assert.equal(harness.appended.length, 1);

	// Textless live patches and disabled rendering.
	await call({ toolName: "bash", toolCallId: "live-2" }, ctx);
	const component2 = widgets.get("pierre-diffs-live:live-2")(tui, theme);
	harness.patches.push("diff --git a/bin b/bin\nBinary files differ\n");
	await sleep(320);
	assert.match(component2.render(80).join("\n"), /no text diff/);
	setExtSetting("pierre-diffs", { enabled: false });
	harness.handlers.get("session_start")!({});
	assert.deepEqual(component2.render(80), []);
	setExtSetting("pierre-diffs", {});
	harness.handlers.get("session_start")!({});

	// tool_execution_end clears a widget whose call never produced a result.
	end({ toolName: "bash", toolCallId: "live-2" }, ctx);
	assert.ok(cleared.includes("pierre-diffs-live:live-2"));
	end({ toolCallId: "unknown" }, ctx);

	// session_shutdown stops any remaining live widgets.
	await call({ toolName: "bash", toolCallId: "live-3" }, ctx);
	assert.ok(widgets.has("pierre-diffs-live:live-3"));
	await shutdown({}, ctx);
	assert.ok(cleared.includes("pierre-diffs-live:live-3"));
});

test("tool snapshots append entries for mutating tools and dispose cleanly", async () => {
	const harness = makePi();
	register(harness.pi as never);
	const ctx = { cwd: "/repo", signal: new AbortController().signal };
	const call = harness.handlers.get("tool_call")!;
	const result = harness.handlers.get("tool_result")!;

	// Read-only tools, child calls, and missing toolDiffs are ignored.
	await call({ toolName: "read" }, ctx);
	await call({ toolName: "bash", parentToolCallId: "parent" }, ctx);
	await result({ toolName: "read" }, ctx);
	await result({ toolName: "bash", parentToolCallId: "parent" }, ctx);

	// Mutating tool: prime then advance returns a patch and appends an entry.
	harness.patches.push(PATCH);
	await call({ toolName: "bash" }, ctx);
	await result({ toolName: "bash" }, ctx);
	assert.equal(harness.appended.length, 1);
	assert.equal(harness.appended[0]![0], "pierre-diff");
	assert.match(harness.appended[0]![1].patch, /diff --git/);
	assert.equal(harness.appended[0]![1].files, 1);
	assert.equal(harness.appended[0]![1].additions, 2);
	assert.equal(harness.appended[0]![1].deletions, 1);
	assert.equal(harness.appended[0]![1].textless, undefined);

	// Inline edit/write are skipped, and no patch produces no entry.
	harness.patches.push(PATCH);
	await call({ toolName: "edit" }, ctx);
	await result({ toolName: "edit" }, ctx);
	assert.equal(harness.appended.length, 1);
	harness.patches.push(undefined);
	await call({ toolName: "bash" }, ctx);
	await result({ toolName: "bash" }, ctx);
	assert.equal(harness.appended.length, 1);

	// Textless patch (mode/binary) records textless.
	harness.patches.push("diff --git a/bin b/bin\nBinary files differ\n");
	await call({ toolName: "bash" }, ctx);
	await result({ toolName: "bash" }, ctx);
	assert.equal(harness.appended.length, 2);
	assert.equal(harness.appended[1]![1].textless, true);

	// Multiple files with headers count when no hunks parse.
	harness.patches.push("diff --git a/a b/a\ndiff --git a/b b/b\n");
	await call({ toolName: "bash" }, ctx);
	await result({ toolName: "bash" }, ctx);
	assert.equal(harness.appended[2]![1].files, 2);

	// toolDiffs disabled stops watching.
	setExtSetting("pierre-diffs", { toolDiffs: false });
	harness.handlers.get("session_start")!({});
	harness.patches.push(PATCH);
	await call({ toolName: "bash" }, ctx);
	await result({ toolName: "bash" }, ctx);
	assert.equal(harness.appended.length, 3);
	setExtSetting("pierre-diffs", {});
	harness.handlers.get("session_start")!({});

	await harness.handlers.get("session_shutdown")!({});
});

test("entry renderer covers missing data, disabled, textless, file headers and shared languages", async () => {
	const harness = makePi();
	register(harness.pi as never);
	const renderer = harness.entries.get("pierre-diff");
	assert.ok(renderer);

	const invalid = renderer({ id: "e0", data: null }, { expanded: false, keyHint: (key: string, hint: string) => `${key}:${hint}` }, theme);
	assert.deepEqual(invalid.render(), [""]);

	setExtSetting("pierre-diffs", { enabled: false });
	harness.handlers.get("session_start")!({});
	const disabled = renderer({ id: "e1", data: { patch: PATCH, files: 1, additions: 2, deletions: 1 } }, { expanded: false, keyHint: (k: string, h: string) => `${k}:${h}` }, theme);
	assert.match(disabled.render(80).join("\n"), /toolDiffAdded/);
	setExtSetting("pierre-diffs", {});
	harness.handlers.get("session_start")!({});

	const textless = renderer(
		{ id: "e2", data: { patch: "diff --git a/bin b/bin\nBinary files differ\n", files: 1, additions: 0, deletions: 0, textless: true } },
		{ expanded: false, keyHint: (k: string, h: string) => `${k}:${h}` },
		theme,
	);
	assert.match(textless.render(80).join("\n"), /no text diff/);

	const normal = renderer(
		{ id: "e3", data: { patch: PATCH, files: 1, additions: 2, deletions: 1 } },
		{ expanded: false, keyHint: (k: string, h: string) => `${k}:${h}` },
		theme,
	);
	const normalLines = normal.render(80);
	assert.ok(normalLines.length > 1);
	assert.match(normalLines.join("\n"), /1 file/);
	assert.match(normalLines.join("\n"), /\+2 -1/);
	// Second render hits the cache for the entry.
	assert.deepEqual(normal.render(80), normalLines);

	// Multi-file patch with mixed languages and added/deleted/renamed headers.
	const multiPatch = `diff --git a/new.ts b/new.ts
new file mode 100644
--- /dev/null
+++ b/new.ts
@@ -0,0 +1,2 @@
+one
+two
diff --git a/old.md b/old.md
deleted file mode 100644
--- a/old.md
+++ /dev/null
@@ -1,2 +0,0 @@
-one
-two
diff --git a/old.ts b/renamed.ts
similarity index 90%
rename from old.ts
rename to renamed.ts
--- a/old.ts
+++ b/renamed.ts
@@ -1 +1 @@
-a
+b
`;
	const multi = renderer(
		{ id: "e4", data: { patch: multiPatch, files: 3, additions: 3, deletions: 4 } },
		{ expanded: true, keyHint: (k: string, h: string) => `${k}:${h}` },
		theme,
	);
	const multiLines = multi.render(120).join("\n");
	assert.match(multiLines, /3 files/);
	assert.match(multiLines, /\+3 -4/);

	// A patch with a file lacking a language extension exercises the undefined language path.
	const unknownPatch = `diff --git a/a.bin b/a.bin
--- a/a.bin
+++ b/a.bin
@@ -1 +1 @@
-a
+b
`;
	const unknown = renderer(
		{ id: "e5", data: { patch: unknownPatch, files: 1, additions: 1, deletions: 1 } },
		{ expanded: false, keyHint: (k: string, h: string) => `${k}:${h}` },
		theme,
	);
	assert.ok(unknown.render(80).length > 0);
});

test("/diffs command covers non-tui, saved, unchanged and settings changes", async () => {
	const harness = makePi();
	register(harness.pi as never);
	const command = harness.getCommand();
	assert.ok(command);

	const notes: Array<[string, string]> = [];
	const nonTui = { mode: "print", ui: { notify: (text: string, level: string) => notes.push([text, level]) } };
	await command.handler("", nonTui);
	assert.match(notes[0]![0], /interactive mode/);

	const tui = { requestRender: () => {} };
	const keybindings = {};
	let doneCount = 0;
	let renderedComponent: any;
	let changeOnOpen: Array<[string, string]> | undefined;
	let cancelOnOpen = false;
	const ctx: any = {
		mode: "tui",
		ui: {
			notify: (text: string, level: string) => notes.push([text, level]),
			custom: async (factory: any) => {
				renderedComponent = factory(tui, theme, keybindings, () => { doneCount += 1; });
				if (changeOnOpen) {
					const list = settingsLists.at(-1)!;
					for (const [id, value] of changeOnOpen) list.onChange(id, value);
				}
				if (cancelOnOpen) settingsLists.at(-1)!.onCancel();
				return undefined;
			},
		},
	};
	await command.handler("", ctx);
	assert.ok(renderedComponent);
	assert.equal(renderedComponent.capturesViewportInput, true);
	assert.ok(renderedComponent.render(80).length > 0);
	renderedComponent.invalidate();
	renderedComponent.handleInput("x");
	assert.equal(doneCount, 0);
	assert.match(notes.at(-1)![0], /unchanged/);

	// Change an option through the SettingsList callback and check it is saved.
	changeOnOpen = [["enabled", "false"]];
	await command.handler("", ctx);
	assert.match(notes.at(-1)![0], /saved/);

	// Toggling toolDiffs on resets snapshots; turning off then on exercises dirty paths.
	changeOnOpen = [["toolDiffs", "false"], ["toolDiffs", "true"]];
	await command.handler("", ctx);
	assert.match(notes.at(-1)![0], /saved/);

	// Cancel callback closes the dialog; list input and component input both repaint.
	cancelOnOpen = true;
	changeOnOpen = undefined;
	await command.handler("", ctx);
	assert.equal(doneCount, 1);
	const list = settingsLists.at(-1)!;
	list.handleInput("done");
	assert.equal(doneCount, 2);
	renderedComponent.handleInput("y");
	assert.ok(list.handled.includes("y"));
});
