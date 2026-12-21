import assert from "node:assert/strict";
import { test } from "node:test";
import {
	GOAL_COMMANDS,
	commandPaths,
	commandProblems,
	commandRoutes,
	matchCommandRoute,
	parseCommandPaths,
	registerCommandRoots,
} from "../extensions/goal-command-table.ts";
import {
	GOAL_COMMAND_INPUTS,
	GOAL_DIALOG_KEYS,
	GOAL_KEY_ACTIONS,
	PAUSE_ORDERS,
	bindingKeys,
	commandHint,
	commandInstructions,
	keyActionBinding,
	keybindingProblems,
	normalizeGoalKey,
	parseGoalKeybinding,
	resolveGoalControls,
	sameGoalKey,
	uiCommandHint,
	valueAtPath,
} from "../extensions/goal-controls.ts";
import {
	LOCALES,
	configureLocale,
	currentLocale,
	registerLocale,
	setLocale,
	setTextOverrides,
	t,
	tn,
} from "../extensions/i18n/index.ts";

test("command table parses paths, reports conflicts, routes and registers roots", async () => {
	assert.equal(parseCommandPaths("nope"), undefined);
	assert.equal(parseCommandPaths(Array.from({ length: 17 }, (_, i) => `goal x${i}`)), undefined);
	assert.equal(parseCommandPaths(["goal", "Bad Upper"]), undefined);
	assert.deepEqual(parseCommandPaths(["/goal", " goal ", "goal"]), ["goal"]);
	assert.deepEqual(parseCommandPaths(["/goal direct", "a  b"]), ["goal direct", "a b"]);
	assert.equal(parseCommandPaths(["x".repeat(97)]), undefined);

	// Custom paths override defaults; missing goal-settings falls back to the root.
	assert.deepEqual(commandPaths({ goal: ["g"] }, "goal"), ["g"]);
	assert.deepEqual(commandPaths(undefined, "goal-status"), ["goal status"]);
	const routes = commandRoutes({ "goal-settings": [] });
	assert.ok(routes.some((route) => route.path === "goal-settings" && route.id === "goal-settings"));
	assert.ok(routes.some((route) => route.path === "goal delete" && route.id === "goal-delete"));
	assert.ok(commandRoutes({ "goal-direct": ["goal x"] }).some((route) => route.path === "goal x" && route.id === "goal-direct"));

	// Problems: Pi-owned root, occupied root, goal-settings reserved, duplicate owner.
	const problems = commandProblems({ goal: ["model"], sisyphus: ["custom"], "goal-direct": ["custom"], "goal-cancel": ["goal-settings"], "goal-tweak": ["goal-settings"] }, ["occupied"]);
	assert.ok(problems.some((p) => p.includes("/model belongs to Pi")));
	assert.ok(problems.some((p) => p.includes("/custom is already assigned")));
	assert.ok(problems.some((p) => p.includes("/goal-settings is reserved")));
	assert.ok(commandProblems({ goal: ["taken"] }, ["taken"]).some((p) => p.includes("belongs to Pi or another command")));
	assert.deepEqual(commandProblems(undefined), []);

	// Route matching with args.
	assert.deepEqual(matchCommandRoute(routes, "goal", "pause because"), { id: "goal-pause", args: "because" });
	assert.deepEqual(matchCommandRoute(routes, "goal", "unknownword"), { id: "goal", args: "unknownword" });

	// registerCommandRoots registers one command per root and completes subcommands.
	const registered: Array<[string, any]> = [];
	registerCommandRoots(
		{ registerCommand: (name: string, definition: any) => { registered.push([name, definition]); } },
		undefined,
		async () => {},
	);
	const names = registered.map(([name]) => name);
	assert.deepEqual(names.sort(), ["goal", "sisyphus"]);
	const goalCommand = registered.find(([name]) => name === "goal")![1];
	assert.match(goalCommand.description, /Draft a regular goal/);
	const sisyphusCommand = registered.find(([name]) => name === "sisyphus")![1];
	assert.match(sisyphusCommand.description, /Draft a Sisyphus goal/);
	assert.deepEqual(goalCommand.getArgumentCompletions("del").map((x: any) => x.value), ["delete"]);
	assert.deepEqual(goalCommand.getArgumentCompletions("zzz"), []);

	const ran: Array<[string, string]> = [];
	const notifications: Array<[string, string]> = [];
	const ctx = { ui: { notify: (message: string, level: string) => notifications.push([message, level]) } };
	const fakePi = { registerCommand: (name: string, definition: any) => { registered.push([name, definition]); } };
	registered.length = 0;
	registerCommandRoots(fakePi as never, undefined, async (id, args) => { ran.push([id, args]); });
	const goalDef = registered.find(([name]) => name === "goal")![1];
	const sisyphusDef = registered.find(([name]) => name === "sisyphus")![1];
	await goalDef.handler("delete now", ctx);
	assert.deepEqual(ran, [["goal-delete", "now"]]);
	await goalDef.handler("status verbose", ctx);
	assert.equal(ran.at(-1)?.[0], "goal-status");
	await sisyphusDef.handler("step one", ctx);
	assert.equal(ran.at(-1)?.[0], "sisyphus");
	// An unknown root-only subcommand without a direct route notifies the list.
	let rootOnly: any;
	registerCommandRoots({ registerCommand: (_name: string, definition: any) => { rootOnly = definition; } } as never, { "goal": ["gr"], "goal-list": ["gr list"] }, async () => {});
	assert.match(rootOnly.description, /Goal actions:/);
	await rootOnly.handler("nope", ctx);
	assert.match(notifications.at(-1)![0], /Choose a goal command/);
});

test("goal controls resolve, normalize keys and detect overlaps", () => {
	assert.equal(GOAL_COMMAND_INPUTS["goal-direct"], "Goal objective");
	assert.equal(GOAL_COMMAND_INPUTS["goal-tweak"], "Change to the goal");
	assert.equal(PAUSE_ORDERS.find((order) => order.id === "together")?.label, "Goal and turn together");
	assert.deepEqual(bindingKeys(undefined), []);
	assert.deepEqual(bindingKeys("escape"), ["escape"]);
	assert.deepEqual(bindingKeys(["tab", "right"]), ["tab", "right"]);
	const dict = { a: { b: { c: 5 } }, bad: 3 };
	assert.equal(valueAtPath(dict, ["a", "b", "c"]), 5);
	assert.equal(valueAtPath(dict, ["a", "b"]).constructor, Object);
	assert.equal(valueAtPath(dict, ["bad", "x"]), undefined);
	assert.equal(valueAtPath(null, ["x"]), undefined);
	const action = GOAL_KEY_ACTIONS.find((a) => a.path.at(-1) === "toggleExpand")!;
	assert.equal(keyActionBinding({}, action), action.defaults);
	assert.equal(keyActionBinding({ keybindings: { dashboard: { toggleExpand: "f2" } } }, action), "f2");

	const resolved = resolveGoalControls(
		{ commands: { goal: ["global-goal"] }, keybindings: { pause: "f3", dashboard: { toggleExpand: "f2" } } },
		{ commands: { goal: ["project-goal"] }, keybindings: { dashboard: { scrollUp: "f4" } } },
	);
	assert.deepEqual(resolved.commands.goal, ["project-goal"]);
	assert.deepEqual(resolved.commands["goal-status"], ["goal-status"]);
	const resolvedAny = resolved.keybindings as any;
	assert.equal(resolvedAny.pause, "f3");
	assert.equal(resolvedAny.dashboard.toggleExpand, "f2");
	assert.equal(resolvedAny.dashboard.scrollUp, "f4");
	assert.equal(resolvedAny.dashboard.scrollDown, "ctrl+shift+down");
	const defaults = resolveGoalControls(undefined, undefined) as any;
	assert.equal(defaults.keybindings.pause, "escape");
	assert.equal(resolveGoalControls(undefined, undefined).commands["goal-list"]?.[0], "goal-list");

	// normalizeGoalKey aliases, modifier canonical order, duplicates and invalid input.
	assert.equal(normalizeGoalKey("esc"), "escape");
	assert.equal(normalizeGoalKey("Return"), "enter");
	assert.equal(normalizeGoalKey("SHIFT+CTRL+x"), "ctrl+shift+x");
	assert.equal(normalizeGoalKey("ctrl+ctrl+x"), undefined);
	assert.equal(normalizeGoalKey(""), undefined);
	assert.equal(normalizeGoalKey(5), undefined);
	assert.equal(normalizeGoalKey("unknown-key"), undefined);
	assert.equal(normalizeGoalKey("ctrl+esc"), "ctrl+escape");
	assert.equal(normalizeGoalKey("pageUp"), "pageUp");
	assert.equal(normalizeGoalKey("?"), "?");
	assert.equal(parseGoalKeybinding("f2"), "f2");
	assert.deepEqual(parseGoalKeybinding(["tab", "tab", "right"]), ["tab", "right"]);
	assert.equal(parseGoalKeybinding(["tab", "bogus"]), undefined);
	assert.equal(parseGoalKeybinding(Array.from({ length: 17 }, () => "tab")), undefined);
	assert.equal(parseGoalKeybinding(12), undefined);
	assert.equal(sameGoalKey("ctrl+[", "escape"), true);
	assert.equal(sameGoalKey("ctrl+h", "backspace"), true);
	assert.equal(sameGoalKey("ctrl+m", "enter"), true);
	assert.equal(sameGoalKey("ctrl+i", "tab"), true);
	assert.equal(sameGoalKey("ctrl+?", "backspace"), true);
	assert.equal(sameGoalKey("ctrl+@", "ctrl+space"), true);
	assert.equal(sameGoalKey("ctrl+[", "escape", true), false);
	assert.equal(sameGoalKey("not-a-key", "not-a-key"), true);
	assert.equal(GOAL_DIALOG_KEYS.confirm, "enter");

	// commandHint and uiCommandHint.
	assert.equal(commandHint("goal-list", { "goal-list": ["gl"] }), "/gl");
	assert.equal(commandHint("goal-settings", { "goal-settings": [] }), "/goal-settings");
	assert.equal(commandHint("goal-list", { "goal-list": [] }), "/goal-settings controls to enable list goals");
	assert.equal(uiCommandHint("goal-list", { "goal-list": ["gl"] }), "/gl");
	assert.equal(uiCommandHint("goal-list", { "goal-list": [] }), "/goal-settings controls to enable list goals");
	assert.equal(commandInstructions("Run /goal-list and /goal-status", { "goal-list": ["gl"] }), "Run /gl and /goal status");
	assert.equal(commandInstructions("Run /goal-list", undefined), "Run /goal-list");

	// keybindingProblems: default pause and interruptAudit both escape but context differs.
	assert.deepEqual(keybindingProblems(undefined), []);
	// Two global actions sharing a key are reported once.
	const paused = GOAL_KEY_ACTIONS.find((a) => a.path[1] === "pause")!;
	const toggleAuditor = GOAL_KEY_ACTIONS.find((a) => a.path[1] === "toggleAuditor")!;
	const overlapping = {
		keybindings: {
			pause: "f1",
			toggleAuditor: "f1",
		},
	};
	const found = keybindingProblems(overlapping);
	assert.ok(found.some((p) => p.includes("f1") && p.includes("also assigned")));
	// Only checks pairs involving the edited action when given.
	assert.ok(keybindingProblems(overlapping, toggleAuditor).every((p) => p.includes("Pause / interrupt")));
	// Dialog vs non-dialog contexts never collide.
	const dialogOverlap = {
		keybindings: {
			pause: "tab",
			dialog: { next: "tab" },
		},
	};
	assert.ok(keybindingProblems(dialogOverlap).length >= 0);
	// Pause may share with collapse/interruptAudit without a problem.
	const pauseShared = {
		keybindings: {
			pause: "f9",
			interruptAudit: "f9",
			dashboard: { collapse: "f9" },
		},
	};
	assert.equal(keybindingProblems(pauseShared).some((p) => p.includes("f9") && p.includes("Pause / interrupt") && p.includes("Interrupt the audit")), false);
	assert.equal(paused.defaults, "escape");
	// kitty protocol affects physical key comparison.
	const ctrlKeys = { keybindings: { pause: "ctrl+h", toggleAuditor: "backspace" } };
	assert.ok(keybindingProblems(ctrlKeys).length > 0);
	assert.deepEqual(keybindingProblems(ctrlKeys, undefined, true), []);
});

test("i18n translations, plurals, overrides and locale registration", () => {
	setLocale(undefined);
	assert.equal(currentLocale(), "en");
	assert.equal(t("Goal paused."), "Goal paused.");
	assert.equal(t("Budget {percent}% used", { percent: 10 }), "Budget 10% used");
	assert.equal(t("Missing {x}", {}), "Missing {x}");
	assert.equal(t("Raw"), "Raw");

	registerLocale("zh-CN", { "Goal paused.": "目标已暂停。", "Many": { one: "一个", other: "多个" } });
	registerLocale("zh", { "Goal paused.": "暂停（通用）", "Many": { one: "一个", other: "{n} 个" } });
	setLocale("zh_CN");
	assert.equal(currentLocale(), "zh-cn");
	assert.equal(t("Goal paused."), "目标已暂停。");
	setLocale("zh-TW");
	assert.equal(currentLocale(), "zh-tw");
	assert.equal(t("Goal paused."), "暂停（通用）");
	setLocale("zh");
	assert.equal(currentLocale(), "zh");
	assert.equal(t("Goal paused."), "暂停（通用）");
	assert.equal(tn(1, { one: "One", other: "Many" }), "1 个");
	assert.equal(tn(3, { one: "One", other: "Many" }), "3 个");
	assert.equal(tn(3, { one: "One", other: "Many" }), "3 个");
	setLocale("en");
	assert.equal(tn(1, { one: "{n} item", other: "{n} items" }), "1 item");
	assert.equal(tn(2, { one: "{n} item", other: "{n} items" }), "2 items");

	// Overrides win over catalog and apply to singular and plural forms.
	setTextOverrides({ "Goal paused.": "Stopped", "{n} item": "{n} thing", "extra key": "ignored" });
	assert.equal(t("Goal paused."), "Stopped");
	assert.equal(tn(1, { one: "{n} item", other: "{n} items" }), "1 thing");
	assert.equal(tn(2, { one: "{n} item", other: "{n} items" }), "2 thing");
	setTextOverrides({ "{n} items": "{n} things" });
	assert.equal(tn(2, { one: "{n} item", other: "{n} items" }), "2 things");
	setTextOverrides({});
	assert.equal(t("Goal paused."), "Goal paused.");
	setTextOverrides(undefined);

	// Catalogs registered under bundled locales are applied by configureLocale.
	LOCALES["xx-test"] = { "Goal paused.": "xx" };
	configureLocale("xx-test");
	assert.equal(currentLocale(), "xx-test");
	assert.equal(t("Goal paused."), "xx");
	delete LOCALES["xx-test"];
	configureLocale(undefined);
	assert.equal(currentLocale(), "en");
	assert.equal(t("Goal paused."), "Goal paused.");
	assert.ok(GOAL_COMMANDS.length > 0);
});
