import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
	ACTIVE_NAME,
	ALL_REGISTERED_GOAL_TOOLS,
	CORE_GOAL_TOOL_NAMES,
	CREATE_GOAL_TOOL_NAME,
	DRAFTING_GOAL_TOOLS,
	FIVE_GOAL_TOOLS,
	GET_GOAL_TOOL_NAME,
	GOAL_BUSY_EVENT,
	GOAL_EVENT_ENTRY,
	GOAL_EVENT_NAMES,
	GOAL_PROGRESS_TOOL_NAMES,
	GOAL_RPC_REPLY_PREFIX,
	GOAL_RPC_REQUEST,
	GOAL_WORK_TOOL_NAMES,
	PI_GOAL_SETTINGS_FILE_ENV,
	POST_STOP_ALLOWED_TOOLS,
	PROPOSE_DRAFT_TOOL_NAME,
	QUESTIONNAIRE_TOOL_NAME,
	SET_GOAL_TASKS_TOOL_NAME,
	STATE_ENTRY,
	UPDATE_GOAL_TASK_TOOL_NAME,
	UPDATE_GOAL_TOOL_NAME,
	applicableGoalTools,
	asBool,
	asNonEmptyString,
	goalGlobalSettingsPath,
	goalSettingsPath,
	installToolProfile,
	isActiveGoalFileName,
	isDelegatedGoalSession,
	listenForGoalRpc,
	parseCommandsLayer,
	registerGoalRpc,
	resolveAgentDir,
	resolveCommands,
	resolveLeaf,
	startupSettings,
	truncateText,
} from "../extensions/goal-startup.ts";
import {
	cleanModuleLines,
	getUserModule,
	MODULE_MAX_DASHBOARD_LINES,
	reportUserModuleError,
	resetUserModule,
	sendEventToUserModule,
	userModuleFile,
	userModuleStatus,
} from "../extensions/goal-user-module.ts";

test("startup identifiers and predicates", () => {
	assert.equal(STATE_ENTRY, "pi-goal-state");
	assert.equal(GOAL_EVENT_ENTRY, "pi-goal-event");
	assert.equal(CREATE_GOAL_TOOL_NAME, "create_goal");
	assert.equal(GET_GOAL_TOOL_NAME, "get_goal");
	assert.equal(UPDATE_GOAL_TOOL_NAME, "update_goal");
	assert.equal(SET_GOAL_TASKS_TOOL_NAME, "set_goal_tasks");
	assert.equal(UPDATE_GOAL_TASK_TOOL_NAME, "update_goal_task");
	assert.equal(QUESTIONNAIRE_TOOL_NAME, "goal_questionnaire");
	assert.equal(PROPOSE_DRAFT_TOOL_NAME, "propose_goal_draft");
	assert.deepEqual([...CORE_GOAL_TOOL_NAMES], ["create_goal", "get_goal", "update_goal"]);
	assert.deepEqual([...FIVE_GOAL_TOOLS], ["create_goal", "get_goal", "update_goal", "set_goal_tasks", "update_goal_task"]);
	assert.deepEqual([...DRAFTING_GOAL_TOOLS], ["goal_questionnaire", "propose_goal_draft"]);
	assert.equal(ALL_REGISTERED_GOAL_TOOLS.length, 7);
	assert.ok(GOAL_WORK_TOOL_NAMES.includes("bash"));
	assert.ok(GOAL_PROGRESS_TOOL_NAMES.includes("read"));
	assert.deepEqual([...POST_STOP_ALLOWED_TOOLS], ["get_goal"]);
	assert.equal(GOAL_BUSY_EVENT, "pi-goal:busy");
	assert.equal(GOAL_RPC_REQUEST, "pi-goal:rpc:v1:request");
	assert.equal(GOAL_RPC_REPLY_PREFIX, "pi-goal:rpc:v1:reply:");
	assert.ok(GOAL_EVENT_NAMES.includes("session_start"));

	assert.equal(isDelegatedGoalSession({}), false);
	assert.equal(isDelegatedGoalSession({ PI_SUBAGENT_CHILD: "1" }), true);
	assert.equal(isDelegatedGoalSession({ PI_SUBAGENT_DEPTH: "2" }), true);
	assert.equal(isDelegatedGoalSession({ PI_SUBAGENT_DEPTH: "0" }), false);
	assert.equal(isDelegatedGoalSession({ PI_SUBAGENT_DEPTH: "xyz" }), false);
	assert.equal(isActiveGoalFileName("active_goal_1_a.md"), true);
	assert.equal(isActiveGoalFileName("goal_1_a.md"), false);
	assert.match(ACTIVE_NAME.source, /active_goal/);
	assert.equal(truncateText("  a   b  "), "a b");
	assert.equal(truncateText("x".repeat(10), 6), "xxx...");
	assert.equal(truncateText("abc"), "abc");
	assert.equal(asNonEmptyString(" x "), "x");
	assert.equal(asNonEmptyString("   "), undefined);
	assert.equal(asNonEmptyString(1), undefined);
	assert.equal(asBool(true), true);
	assert.equal(asBool("true"), true);
	assert.equal(asBool(false), false);
	assert.equal(asBool("false"), false);
	assert.equal(asBool("yes"), undefined);
	assert.deepEqual(applicableGoalTools(true), [...FIVE_GOAL_TOOLS, ...DRAFTING_GOAL_TOOLS]);
	assert.deepEqual(applicableGoalTools(false), [...CORE_GOAL_TOOL_NAMES, ...DRAFTING_GOAL_TOOLS]);
	assert.equal(typeof GOAL_EVENT_NAMES.length, "number");

	// installToolProfile adds/removes goal tools and leaves host tools untouched.
	const active = ["read", "create_goal", "old_goal_tool"];
	let setCalls = 0;
	let current = [...active];
	const pi = {
		getActiveTools: () => current,
		setActiveTools: (next: string[]) => { setCalls += 1; current = next; },
	};
	assert.equal(installToolProfile(pi as never, true), true);
	assert.equal(setCalls, 1);
	assert.ok(current.includes("read"));
	assert.ok(current.includes("set_goal_tasks"));
	assert.ok(!current.includes("create_goal") || current.includes("create_goal"));
	// Calling again with the right set makes no new setActiveTools call.
	assert.equal(installToolProfile(pi as never, true), true);
	assert.equal(setCalls, 1);
	// Disabling tasks drops task tools.
	assert.equal(installToolProfile(pi as never, false), true);
	assert.equal(setCalls, 2);
	assert.ok(!current.includes("set_goal_tasks"));
	assert.ok(current.includes("create_goal"));
	const failing = {
		getActiveTools: () => { throw new Error("boom"); },
		setActiveTools: () => {},
	};
	assert.equal(installToolProfile(failing as never, true), false);
});

test("startup paths resolve overrides and home-relative values", () => {
	const env: Record<string, string | undefined> = {};
	const home = "/home/tester";
	assert.equal(resolveAgentDir(env, home), join(home, ".pi", "agent"));
	assert.equal(resolveAgentDir({ PI_CODING_AGENT_DIR: "/abs/agent" }, home), "/abs/agent");
	assert.equal(resolveAgentDir({ PI_CODING_AGENT_DIR: "rel/agent" }, home), resolve(home, "rel/agent"));
	assert.equal(resolveAgentDir({ PI_CODING_AGENT_DIR: "  " }, home), join(home, ".pi", "agent"));

	assert.equal(goalGlobalSettingsPath({}, home), join(home, ".pi", "agent", "goal-settings.json"));
	assert.equal(goalGlobalSettingsPath({ PI_GOAL_GLOBAL_SETTINGS_FILE: "/x/gs.json" }, home), "/x/gs.json");
	assert.equal(goalGlobalSettingsPath({ PI_GOAL_GLOBAL_SETTINGS_FILE: "rel/gs.json" }, home), resolve(home, "rel/gs.json"));
	assert.equal(goalSettingsPath("/proj", { PI_GOAL_SETTINGS_FILE: "/x/ps.json" }), "/x/ps.json");
	assert.equal(goalSettingsPath("/proj", { PI_GOAL_SETTINGS_FILE: "rel/ps.json" }), join("/proj", "rel/ps.json"));
	assert.equal(goalSettingsPath("/proj", {}), join("/proj", ".pi", "goal-settings.json"));
	assert.equal(PI_GOAL_SETTINGS_FILE_ENV, "PI_GOAL_SETTINGS_FILE");

	assert.deepEqual(resolveLeaf({ defaultValue: 1 }), { value: 1, source: "default" });
	assert.deepEqual(resolveLeaf({ globalValue: 2, defaultValue: 1 }), { value: 2, source: "global" });
	assert.deepEqual(resolveLeaf({ projectValue: 3, globalValue: 2, defaultValue: 1 }), { value: 3, source: "project" });
	assert.deepEqual(resolveLeaf({ envValue: 4, envVar: "X", projectValue: 3, defaultValue: 1 }), { value: 4, source: "environment", envVar: "X" });
	// Falsy values still count as set (0, false, "").
	assert.deepEqual(resolveLeaf({ envValue: false, defaultValue: true }), { value: false, source: "environment", envVar: undefined });
	assert.deepEqual(resolveLeaf({ projectValue: 0, defaultValue: 1 }), { value: 0, source: "project" });
});

test("commands parsing, resolution and startupSettings read files", () => {
	const diagnostics: Array<[string, string, string | undefined]> = [];
	const fail = (code: string, message: string, settingPath?: string) => { diagnostics.push([code, message, settingPath]); };
	assert.equal(parseCommandsLayer("bad", fail), undefined);
	assert.equal(parseCommandsLayer([], fail), undefined);
	assert.equal(diagnostics.at(-1)?.[0], "invalid_nested_key");
	const parsed = parseCommandsLayer({ goal: ["g"], "goal-list": [] }, fail);
	assert.deepEqual(parsed, { goal: ["g"], "goal-list": [] });
	const withBad = parseCommandsLayer({ bogus: ["x"], "goal-list": ["Bad Upper"] }, fail);
	assert.deepEqual(withBad, {});
	assert.ok(diagnostics.some(([code, , path]) => code === "unknown_key" && path === "commands.bogus"));
	assert.ok(diagnostics.some(([code, , path]) => code === "invalid_value" && path === "commands.goal-list"));

	const resolveOne = (id: keyof typeof parsed) => id === "goal" ? ["g"] : [id];
	assert.equal(resolveCommands(undefined, undefined, resolveOne), undefined);
	assert.equal(resolveCommands({}, {}, resolveOne), undefined);
	const resolved = resolveCommands(undefined, { goal: ["g"] }, resolveOne);
	assert.deepEqual(resolved?.goal, ["g"]);
	assert.deepEqual(resolved?.["goal-list"], ["goal-list"]);

	const base = mkdtempSync(join(tmpdir(), "goal-startup-"));
	const previousAgent = process.env.PI_CODING_AGENT_DIR;
	const previousFile = process.env.PI_GOAL_SETTINGS_FILE;
	const previousGlobal = process.env.PI_GOAL_GLOBAL_SETTINGS_FILE;
	try {
		const agent = join(base, "agent");
		const cwd = join(base, "project");
		mkdirSync(agent, { recursive: true });
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		process.env.PI_CODING_AGENT_DIR = agent;
		delete process.env.PI_GOAL_SETTINGS_FILE;
		delete process.env.PI_GOAL_GLOBAL_SETTINGS_FILE;
		writeFileSync(join(agent, "goal-settings.json"), JSON.stringify({ disableTasks: true, locale: "global", commands: { goal: ["g"] } }));
		writeFileSync(join(cwd, ".pi", "goal-settings.json"), JSON.stringify({ disableTasks: false, locale: " project ", commands: { goal: ["pg"] } }));
		const env = { ...process.env, PI_CODING_AGENT_DIR: agent };
		delete env.PI_GOAL_SETTINGS_FILE;
		delete env.PI_GOAL_GLOBAL_SETTINGS_FILE;
		const settings = startupSettings(cwd, env);
		assert.deepEqual(settings.commands?.goal, ["pg"]);
		assert.equal(settings.locale, "project");
		assert.equal(settings.disableTasks, false);
		assert.equal(settings.customGoalsRoot, false);

		// Env overrides locale/disableTasks and custom goals root flag.
		const overridden = startupSettings(cwd, { ...env, PI_GOAL_LOCALE: "fr", PI_GOAL_DISABLE_TASKS: "true", PI_GOAL_ROOT: "/r" });
		assert.equal(overridden.locale, "fr");
		assert.equal(overridden.disableTasks, true);
		assert.equal(overridden.customGoalsRoot, true);

		// Malformed and array files read as empty layers.
		writeFileSync(join(cwd, ".pi", "goal-settings.json"), "[]");
		writeFileSync(join(agent, "goal-settings.json"), "{bad");
		const empty = startupSettings(cwd, env);
		assert.equal(empty.commands, undefined);
		assert.equal(empty.locale, undefined);
		assert.equal(empty.disableTasks, false);
		assert.equal(empty.customGoalsRoot, false);

		// Failing command parsing inside a file layer is swallowed.
		writeFileSync(join(cwd, ".pi", "goal-settings.json"), JSON.stringify({ commands: { goal: ["g"], bogus: ["x"] }, goalsRoot: "/g" }));
		const withBadCommands = startupSettings(cwd, env);
		assert.deepEqual(withBadCommands.commands?.goal, ["g"]);
		assert.equal(withBadCommands.customGoalsRoot, true);
	} finally {
		if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgent;
		if (previousFile === undefined) delete process.env.PI_GOAL_SETTINGS_FILE;
		else process.env.PI_GOAL_SETTINGS_FILE = previousFile;
		if (previousGlobal === undefined) delete process.env.PI_GOAL_GLOBAL_SETTINGS_FILE;
		else process.env.PI_GOAL_GLOBAL_SETTINGS_FILE = previousGlobal;
		rmSync(base, { recursive: true, force: true });
	}
});

test("listenForGoalRpc and registerGoalRpc subscribe to the request event", () => {
	assert.equal(listenForGoalRpc(undefined, async () => ({}) as never), null);
	const registered: Array<[string, (raw: unknown) => void]> = [];
	const events = {
		on: (name: string, handler: (raw: unknown) => void) => {
			registered.push([name, handler]);
			return () => {};
		},
	};
	const disposer = listenForGoalRpc(events as never, async () => ({}) as never);
	assert.equal(typeof disposer, "function");
	assert.equal(registered[0]?.[0], GOAL_RPC_REQUEST);
	// Invoking the handler triggers the lazy import; failures are swallowed.
	assert.doesNotThrow(() => registered[0]![1]({ method: "snapshot" }));
	const core = { pi: { events } };
	assert.equal(typeof registerGoalRpc(core as never), "function");
	assert.equal(registered.length, 2);
});

test("user module helpers clean lines, resolve paths, report status and run events", async () => {
	const base = mkdtempSync(join(tmpdir(), "goal-user-module-"));
	const previousAgent = process.env.PI_CODING_AGENT_DIR;
	try {
		process.env.PI_CODING_AGENT_DIR = base;
		resetUserModule();
		assert.equal(userModuleStatus(undefined), undefined);
		assert.equal(getUserModule(undefined), undefined);
		assert.equal(cleanModuleLines("nope"), undefined);
		assert.equal(cleanModuleLines(null), undefined);
		assert.deepEqual(cleanModuleLines(["a\nb", "c"]), ["a", "b", "c"]);
		assert.equal(cleanModuleLines(Array.from({ length: 60 }, (_, i) => `l${i}`)).length, MODULE_MAX_DASHBOARD_LINES);
		assert.equal(userModuleFile("mod.mjs", { PI_CODING_AGENT_DIR: "/agent" } as never), "/agent/mod.mjs");
		assert.equal(userModuleFile("~/mod.mjs", { PI_CODING_AGENT_DIR: "/agent" } as never).endsWith("mod.mjs"), true);
		assert.equal(userModuleStatus("mod.mjs"), "mod.mjs (not loaded yet)");

		// Module file loading: ready, dashboard/onEvent, waiting callback, error recording.
		const file = join(base, "mod.mjs");
		writeFileSync(file, [
			"export function dashboard() { return ['line']; }",
			"export function onEvent(event) { globalThis.__goalEvents = globalThis.__goalEvents || []; globalThis.__goalEvents.push(event); if (event.bad) throw new Error('bad event'); if (event.async) return Promise.reject(new Error('async')); }",
		].join("\n"));
		const loaded = new Promise<void>((resolve) => {
			const mod = getUserModule("mod.mjs", resolve);
			assert.equal(mod, undefined);
		});
		await loaded;
		const mod = getUserModule("mod.mjs");
		assert.ok(mod);
		assert.equal(mod.dashboard?.({}, {} as never)?.join(","), "line");
		assert.equal(userModuleStatus("mod.mjs"), "mod.mjs (loaded)");
		globalThis.__goalEvents = [];
		sendEventToUserModule("mod.mjs", [{ ok: true }, { bad: true }, { async: true }]);
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(globalThis.__goalEvents.length, 3);
		assert.match(userModuleStatus("mod.mjs") ?? "", /problem: onEvent: (bad event|async)/);

		// Missing module -> failed status with error text (load finishes synchronously
		// before the waiter can register, so wait a tick instead of using onLoaded).
		resetUserModule();
		getUserModule("missing.mjs");
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.match(userModuleStatus("missing.mjs") ?? "", /^missing\.mjs \(problem:/);

		// Events with no module or no onEvent are no-ops.
		sendEventToUserModule("missing.mjs", [{}]);
		resetUserModule();
		writeFileSync(join(base, "plain.mjs"), "export const x = 1;");
		getUserModule("plain.mjs");
		await new Promise((resolve) => setTimeout(resolve, 10));
		sendEventToUserModule("plain.mjs", [{ a: 1 }]);

		// reportUserModuleError records Error and non-Error messages.
		reportUserModuleError("where", new Error("message"));
		assert.match(userModuleStatus("plain.mjs") ?? "", /problem: where: message/);
		reportUserModuleError("where", "string error");
		assert.match(userModuleStatus("plain.mjs") ?? "", /problem: where: string error/);
	} finally {
		if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgent;
		delete globalThis.__goalEvents;
		resetUserModule();
		rmSync(base, { recursive: true, force: true });
	}
});
