import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	DASHBOARD_MAX_TASK_ROWS,
	DEFAULT_GOAL_KEYBINDINGS,
	DEFAULT_NETWORK_RECOVERY_MAX_DELAY_MS,
	GOAL_THINKING_LEVELS,
	INSTRUCTION_MAX_CHARS,
	TEXT_MAX_CHARS,
	TEXTS_MAX_ENTRIES,
	asNonNegativeInt,
	formatGoalKeybinding,
	parseSettingsLayer,
} from "../extensions/settings/schema.ts";
import {
	invalidateGoalSettingsCache,
	invalidateSettingsCachePath,
	loadGoalSettingsFileConfig,
	readSettingsLayer,
	readSettingsLayerFresh,
} from "../extensions/settings/files.ts";
import {
	effectiveSettingsReport,
	envOverrideFor,
	loadGoalSettings,
	loadSettingsSnapshot,
} from "../extensions/settings/resolve.ts";
import { SettingsMutationError, mutateSettingsLayer } from "../extensions/settings/mutate.ts";

const parse = (raw: unknown, scope: "global" | "project" = "global") => parseSettingsLayer(raw, scope, "/tmp/settings.json");

test("schema formatting and numeric helpers", () => {
	assert.equal(formatGoalKeybinding(undefined), "Unbound");
	assert.equal(formatGoalKeybinding([]), "Unbound");
	assert.equal(formatGoalKeybinding(["tab", "right"]), "TAB / →");
	assert.equal(formatGoalKeybinding("ctrl+shift+t"), "Ctrl+Shift+T");
	assert.equal(formatGoalKeybinding("control+alt+up"), "Ctrl+Alt+↑");
	assert.equal(formatGoalKeybinding("pageup"), "PageUp");
	assert.equal(formatGoalKeybinding("escape"), "Esc");
	assert.equal(formatGoalKeybinding("f5"), "F5");
	assert.equal(asNonNegativeInt(0), 0);
	assert.equal(asNonNegativeInt(5), 5);
	assert.equal(asNonNegativeInt("7"), 7);
	assert.equal(asNonNegativeInt(-1), undefined);
	assert.equal(asNonNegativeInt(1.5), undefined);
	assert.equal(asNonNegativeInt("abc"), undefined);
	assert.equal(asNonNegativeInt(true), undefined);
	assert.deepEqual(DEFAULT_GOAL_KEYBINDINGS, { dashboard: { toggleExpand: "ctrl+shift+t", scrollUp: "ctrl+shift+up", scrollDown: "ctrl+shift+down" } });
	assert.equal(DEFAULT_NETWORK_RECOVERY_MAX_DELAY_MS, 80_000);
	assert.ok(GOAL_THINKING_LEVELS.includes("max"));
});

test("parseSettingsLayer handles non-objects and all scalar keys", () => {
	assert.deepEqual(parse(null), { layer: {}, diagnostics: [] });
	assert.deepEqual(parse(undefined), { layer: {}, diagnostics: [] });
	assert.equal(parse([]).diagnostics[0]?.code, "not_object");
	assert.equal(parse("value").diagnostics[0]?.code, "not_object");
	assert.equal(parse(0).diagnostics[0]?.code, "not_object");

	const all = parse({
		idleContinuationBackoff: true,
		strictExecutionContract: "false",
		disableTasks: "true",
		disableContracts: false,
		disabled: true,
		autoSelectSingleGoal: false,
		auditorProjectResources: true,
		hideUnfocusedBanner: true,
		showAutonomousRuns: false,
		showContextUsage: true,
		hideUnfocusedPrompt: true,
		goalsInProject: true,
		subtaskDepth: "2",
		maxAutonomousRuns: "10",
		stallTimeoutMinutes: 5,
		maxIdleTurns: "6",
		maxGoalMinutes: 0,
		auditorTimeoutMinutes: 7,
		auditorMaxToolCalls: "8",
		objectiveMaxChars: 100,
		draftStyle: "propose",
		goalsRoot: "~/goals",
		locale: "en",
		provider: "p",
		model: "m",
		thinking_level: "high",
		pauseOrder: "goal-first",
		$schema: "schema.json",
	});
	assert.deepEqual(all.diagnostics, []);
	assert.equal(all.layer.idleContinuationBackoff, true);
	assert.equal(all.layer.strictExecutionContract, false);
	assert.equal(all.layer.subtaskDepth, 2);
	assert.equal(all.layer.maxAutonomousRuns, 10);
	assert.equal(all.layer.thinkingLevel, "high");
	assert.equal(all.layer.$schema, "schema.json");

	const bad = parse({
		idleContinuationBackoff: "maybe",
		subtaskDepth: 0,
		maxAutonomousRuns: -1,
		maxAutonomousRuns2: 1,
		stallTimeoutMinutes: -2,
		draftStyle: "nope",
		goalsRoot: "  ",
		thinkingLevel: "nope",
		pauseOrder: "nope",
		$schema: 5,
		module: " ",
		unknownSetting: 1,
	});
	const codes = bad.diagnostics.map((d) => `${d.settingPath}:${d.code}`);
	assert.ok(codes.includes("idleContinuationBackoff:invalid_value"));
	assert.ok(codes.includes("subtaskDepth:invalid_value"));
	assert.ok(codes.includes("maxAutonomousRuns:invalid_value"));
	assert.ok(codes.includes("stallTimeoutMinutes:invalid_value"));
	assert.ok(codes.includes("draftStyle:invalid_value"));
	assert.ok(codes.includes("goalsRoot:invalid_value"));
	assert.ok(codes.includes("thinkingLevel:invalid_value"));
	assert.ok(codes.includes("pauseOrder:invalid_value"));
	assert.ok(codes.includes("$schema:invalid_value"));
	assert.ok(codes.includes("module:invalid_value"));
	assert.ok(codes.includes("unknownSetting:unknown_key"));
	assert.ok(bad.diagnostics.some((d) => d.message.includes("maxAutonomousRuns must be a nonnegative safe integer")));

	// Safe-integer check for numeric maxAutonomousRuns and string form invalid.
	assert.equal(parse({ maxAutonomousRuns: 1.5 }).diagnostics[0]?.code, "invalid_value");
	assert.equal(parse({ maxAutonomousRuns: "1.5" }).diagnostics[0]?.code, "invalid_value");
	assert.equal(parse({ maxAutonomousRuns: 0 }).layer.maxAutonomousRuns, 0);

	// thinkingLevel accepted on read.
	assert.equal(parse({ thinkingLevel: "low" }).layer.thinkingLevel, "low");
	// module only from global scope.
	assert.equal(parse({ module: "custom.mjs" }, "project").diagnostics[0]?.message.includes("only read from the global"), true);
	assert.equal(parse({ module: "custom.mjs" }, "global").layer.module, "custom.mjs");
});

test("parseSettingsLayer parses commands and keybindings", () => {
	assert.equal(parse({ commands: "no" }).diagnostics[0]?.code, "invalid_nested_key");
	assert.equal(parse({ commands: [] }).diagnostics[0]?.code, "invalid_nested_key");
	const commands = parse({ commands: { goal: ["g"], "goal-list": [], "goal-cancel": ["Bad Upper"], bogus: ["x"] } });
	assert.deepEqual(commands.layer.commands?.goal, ["g"]);
	assert.deepEqual(commands.layer.commands?.["goal-list"], []);
	assert.equal(commands.diagnostics.some((d) => d.settingPath === "commands.goal-cancel" && d.code === "invalid_value"), true);
	assert.equal(commands.diagnostics.some((d) => d.settingPath === "commands.bogus" && d.code === "unknown_key"), true);

	assert.deepEqual(parse({ keybindings: { pause: "f2", dialog: { next: ["tab"] } } }).layer.keybindings, { pause: "f2", dialog: { next: ["tab"] } });
	const badKeys = parse({ keybindings: { pause: "not-a-key", dialog: { next: ["also-bad"] }, bogus: "f1", dashboard: "nope", toggleAuditor: [] } });
	assert.ok(badKeys.diagnostics.some((d) => d.settingPath === "keybindings.pause" && d.code === "invalid_value"));
	assert.ok(badKeys.diagnostics.some((d) => d.settingPath === "keybindings.dialog.next" && d.code === "invalid_value"));
	assert.ok(badKeys.diagnostics.some((d) => d.settingPath === "keybindings.bogus" && d.code === "unknown_key"));
	assert.ok(badKeys.diagnostics.some((d) => d.settingPath === "keybindings.dashboard" && d.code === "invalid_nested_key"));
	assert.deepEqual(badKeys.layer.keybindings?.toggleAuditor, []);
	// Non-object keybindings nested value fails.
	const notObject = parse({ keybindings: "pause" });
	assert.equal(notObject.diagnostics[0]?.code, "invalid_nested_key");
	assert.deepEqual(notObject.layer.keybindings, {});
});

test("parseSettingsLayer parses oracle, networkRecovery and dashboard", () => {
	assert.equal(parse({ oracle: "x" }).diagnostics[0]?.code, "invalid_nested_key");
	const oracle = parse({
		oracle: {
			enabled: "true",
			provider: "p",
			model: "m",
			thinking_level: "medium",
			projectResources: false,
			maxFailedAttemptsPerBlocker: 3,
			bogus: 1,
		},
	});
	assert.deepEqual(oracle.layer.oracle, { enabled: true, provider: "p", model: "m", thinkingLevel: "medium", projectResources: false, maxFailedAttemptsPerBlocker: 3 });
	assert.ok(oracle.diagnostics.some((d) => d.settingPath === "oracle.bogus" && d.code === "unknown_key"));
	const badOracle = parse({
		oracle: { enabled: "maybe", provider: "", model: 5, thinkingLevel: "bad", maxFailedAttemptsPerBlocker: 4, projectResources: 3 },
	});
	assert.equal(badOracle.diagnostics.length, 6);
	assert.deepEqual(badOracle.layer.oracle, {});
	assert.equal(parse({ oracle: { enabled: false, maxFailedAttemptsPerBlocker: "2" } }).layer.oracle?.maxFailedAttemptsPerBlocker, 2);

	assert.equal(parse({ networkRecovery: 5 }).diagnostics[0]?.code, "invalid_nested_key");
	const net = parse({ networkRecovery: { maxAttempts: "0", maxDelayMs: 1000 } });
	assert.deepEqual(net.layer.networkRecovery, { maxAttempts: 0, maxDelayMs: 1000 });
	const badNet = parse({ networkRecovery: { maxAttempts: -1, maxDelayMs: 999, bogus: 1 } });
	assert.equal(badNet.layer.networkRecovery, undefined);
	assert.equal(badNet.diagnostics.length, 3);
	assert.equal(badNet.diagnostics[0]?.settingPath, "networkRecovery.maxAttempts");
	assert.equal(badNet.diagnostics[1]?.settingPath, "networkRecovery.maxDelayMs");
	assert.equal(badNet.diagnostics[2]?.settingPath, "networkRecovery.bogus");
	assert.equal(parse({ networkRecovery: {} }).layer.networkRecovery, undefined);

	assert.equal(parse({ dashboard: "x" }).diagnostics[0]?.code, "invalid_nested_key");
	const dash = parse({
		dashboard: { mode: "line", borders: false, maxTaskRows: 12, hideCompleted: true, rows: { status: false, footer: true } },
	});
	assert.deepEqual(dash.layer.dashboard, { mode: "line", borders: false, maxTaskRows: 12, hideCompleted: true, rows: { status: false, footer: true } });
	const badDash = parse({
		dashboard: { mode: "x", borders: "maybe", maxTaskRows: DASHBOARD_MAX_TASK_ROWS + 1, hideCompleted: 1, rows: "no", bogus: true },
	});
	assert.ok(badDash.diagnostics.some((d) => d.settingPath === "dashboard.mode"));
	assert.ok(badDash.diagnostics.some((d) => d.settingPath === "dashboard.borders"));
	assert.ok(badDash.diagnostics.some((d) => d.settingPath === "dashboard.maxTaskRows"));
	assert.ok(badDash.diagnostics.some((d) => d.settingPath === "dashboard.hideCompleted"));
	assert.ok(badDash.diagnostics.some((d) => d.settingPath === "dashboard.rows" && d.code === "invalid_value"));
	assert.ok(badDash.diagnostics.some((d) => d.settingPath === "dashboard.bogus" && d.code === "unknown_key"));
	const badRows = parse({ dashboard: { rows: { bogus: true, status: "maybe" } } });
	assert.equal(badRows.diagnostics.some((d) => d.settingPath === "dashboard.rows.bogus" && d.code === "unknown_key"), true);
	assert.equal(badRows.diagnostics.some((d) => d.settingPath === "dashboard.rows.status" && d.code === "invalid_value"), true);
	assert.equal(parse({ dashboard: {} }).layer.dashboard, undefined);
});

test("parseSettingsLayer parses texts and instructions with bounds", () => {
	assert.equal(parse({ texts: "x" }).diagnostics[0]?.code, "invalid_nested_key");
	const texts = parse({ texts: { "Goal paused.": "Stopped", "  ": "blank", bad: 5, long: "x".repeat(TEXT_MAX_CHARS + 1), newline: "a\nb" } });
	assert.deepEqual(texts.layer.texts, { "Goal paused.": "Stopped", "  ": "blank" });
	assert.equal(texts.diagnostics.some((d) => d.settingPath === "texts.bad"), true);
	assert.equal(texts.diagnostics.some((d) => d.settingPath === "texts.long"), true);
	assert.equal(texts.diagnostics.some((d) => d.settingPath === "texts.newline"), true);
	const tooMany = Object.fromEntries(Array.from({ length: TEXTS_MAX_ENTRIES + 1 }, (_, i) => [`k${i}`, "v"]));
	const tooManyParsed = parse({ texts: tooMany });
	assert.equal(tooManyParsed.layer.texts, undefined);
	assert.ok(tooManyParsed.diagnostics[0]?.message.includes("at most"));
	// Constructor key is just a key (null prototype).
	const constructorParsed = parse({ texts: { constructor: "mine" } });
	assert.deepEqual(constructorParsed.layer.texts, { constructor: "mine" });
	assert.equal(parse({ texts: {} }).layer.texts, undefined);

	const instructions = parse({
		instructions: {
			goal: "  Be careful  ",
			auditor: "check [PI GOAL ACTIVE] x",
			draft: "<approved/>",
			extra: "no",
			num: 5,
			blank: "   ",
		},
	});
	assert.deepEqual(instructions.layer.instructions, { goal: "Be careful" });
	assert.equal(instructions.diagnostics.some((d) => d.settingPath === "instructions.auditor" && d.message.includes("must not contain")), true);
	assert.equal(instructions.diagnostics.some((d) => d.settingPath === "instructions.draft" && d.message.includes("must not contain")), true);
	assert.equal(instructions.diagnostics.some((d) => d.settingPath === "instructions.extra" && d.code === "unknown_key"), true);
	assert.equal(instructions.diagnostics.some((d) => d.settingPath === "instructions.num" && d.code === "unknown_key"), true);
	const longInstruction = parse({ instructions: { draft: "y".repeat(INSTRUCTION_MAX_CHARS + 1) } });
	assert.equal(longInstruction.diagnostics.some((d) => d.settingPath === "instructions.draft" && d.code === "invalid_value"), true);
	assert.equal(parse({ instructions: {} }).layer.instructions, undefined);
});

test("settings files read, cache, fingerprint and invalidate", () => {
	const base = mkdtempSync(join(tmpdir(), "goal-settings-files-"));
	const previousAgent = process.env.PI_CODING_AGENT_DIR;
	const previousFile = process.env.PI_GOAL_SETTINGS_FILE;
	try {
		process.env.PI_CODING_AGENT_DIR = join(base, "agent");
		delete process.env.PI_GOAL_SETTINGS_FILE;
		const cwd = join(base, "project");
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		const file = join(cwd, ".pi", "goal-settings.json");

		// Missing file read.
		const missing = readSettingsLayerFresh(file, "project");
		assert.equal(missing.status, "missing");
		assert.equal(missing.fingerprint, "missing");
		assert.deepEqual(missing.layer, {});

		// Cached read returns the same object until invalidated.
		const cached = readSettingsLayer(file, "project");
		assert.equal(cached, missing);
		writeFileSync(file, JSON.stringify({ disableTasks: true }));
		assert.equal(readSettingsLayer(file, "project"), missing);
		invalidateSettingsCachePath(file);
		const fresh = readSettingsLayer(file, "project");
		assert.equal(fresh.status, "ok");
		assert.equal(fresh.layer.disableTasks, true);
		assert.match(fresh.fingerprint, /^\d+:[0-9a-f]+$/);
		assert.equal(loadGoalSettingsFileConfig(cwd)?.disableTasks, true);

		// Invalid JSON.
		writeFileSync(file, "{not json");
		invalidateSettingsCachePath(file);
		const invalidJson = readSettingsLayerFresh(file, "project");
		assert.equal(invalidJson.status, "invalid");
		assert.equal(invalidJson.diagnostics[0]?.code, "invalid_json");

		// Non-object JSON.
		writeFileSync(file, "[]");
		invalidateSettingsCachePath(file);
		const notObject = readSettingsLayerFresh(file, "project");
		assert.equal(notObject.status, "invalid");
		assert.equal(notObject.diagnostics[0]?.code, "not_object");

		// Valid JSON with diagnostics -> invalid status, layer retained.
		writeFileSync(file, JSON.stringify({ disableTasks: true, bogus: 1 }));
		invalidateSettingsCachePath(file);
		const withDiagnostics = readSettingsLayerFresh(file, "project");
		assert.equal(withDiagnostics.status, "invalid");
		assert.equal(withDiagnostics.layer.disableTasks, true);

		// Empty object -> ok with no diagnostics.
		writeFileSync(file, "{}");
		invalidateSettingsCachePath(file);
		assert.equal(readSettingsLayerFresh(file, "project").status, "ok");

		// Whole-cache invalidation.
		invalidateGoalSettingsCache();
		assert.equal(readSettingsLayer(file, "project").status, "ok");
	} finally {
		if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgent;
		if (previousFile === undefined) delete process.env.PI_GOAL_SETTINGS_FILE;
		else process.env.PI_GOAL_SETTINGS_FILE = previousFile;
		invalidateGoalSettingsCache();
	}
});

test("resolved settings merge project, global, environment and provenance", () => {
	const base = mkdtempSync(join(tmpdir(), "goal-settings-resolve-"));
	const previousAgent = process.env.PI_CODING_AGENT_DIR;
	const savedEnv = { ...process.env };
	try {
		const agent = join(base, "agent");
		const cwd = join(base, "project");
		process.env.PI_CODING_AGENT_DIR = agent;
		mkdirSync(agent, { recursive: true });
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		invalidateGoalSettingsCache();
		delete process.env.PI_GOAL_ROOT;
		delete process.env.PI_GOAL_LOCALE;
		delete process.env.PI_GOAL_DISABLE_TASKS;
		delete process.env.PI_GOAL_DISABLE_CONTRACTS;
		delete process.env.PI_GOAL_OBJECTIVE_MAX_CHARS;
		delete process.env.PI_GOAL_NETWORK_RECOVERY_MAX_ATTEMPTS;
		delete process.env.PI_GOAL_NETWORK_RECOVERY_MAX_DELAY_MS;

		writeFileSync(join(agent, "goal-settings.json"), JSON.stringify({
			disableTasks: true,
			provider: "global-provider",
			model: "global-model",
			thinkingLevel: "low",
			autoSelectSingleGoal: true,
			maxAutonomousRuns: 5,
			locale: "global-locale",
			goalsRoot: "/global/goals",
			keybindings: { pause: "f2", dashboard: { toggleExpand: "f3" } },
			dashboard: { mode: "line", rows: { status: false } },
			texts: { "Goal paused.": "Global stop", "Global only": "yes" },
			instructions: { goal: "global goal", auditor: "global auditor" },
			oracle: { enabled: true, provider: "oracle-p", maxFailedAttemptsPerBlocker: 1 },
			networkRecovery: { maxAttempts: 3, maxDelayMs: 5000 },
			commands: { goal: ["g"] },
			module: "~/mod.mjs",
		}));
		writeFileSync(join(cwd, ".pi", "goal-settings.json"), JSON.stringify({
			disableContracts: true,
			provider: "project-provider",
			auditorProjectResources: true,
			keybindings: { dashboard: { scrollUp: "f4" } },
			dashboard: { maxTaskRows: 9, rows: { status: true, footer: false } },
			texts: { "Goal paused.": "Project stop" },
			instructions: { draft: "project draft" },
			oracle: { model: "oracle-m" },
			networkRecovery: { maxAttempts: 2 },
		}));
		invalidateGoalSettingsCache();

		const snapshot = loadSettingsSnapshot(cwd);
		assert.equal(snapshot.value.disableTasks, true);
		assert.equal(snapshot.value.disableContracts, true);
		assert.equal(snapshot.value.provider, "project-provider");
		assert.equal(snapshot.value.model, "global-model");
		assert.equal(snapshot.value.thinkingLevel, "low");
		assert.equal(snapshot.value.auditorProjectResources, true);
		assert.equal(snapshot.value.maxAutonomousRuns, 5);
		assert.equal(snapshot.value.goalsRoot, "/global/goals");
		assert.equal(snapshot.value.locale, "global-locale");
		assert.equal(snapshot.value.module, "~/mod.mjs");
		assert.equal(snapshot.value.pauseOrder, "together");
		assert.equal(snapshot.value.draftStyle, "ask");
		assert.equal(snapshot.value.maxIdleTurns, 4);
		assert.equal(snapshot.value.networkRecovery?.maxAttempts, 2);
		assert.equal(snapshot.value.networkRecovery?.maxDelayMs, 5000);
		assert.equal(snapshot.value.oracle?.enabled, true);
		assert.equal(snapshot.value.oracle?.provider, "oracle-p");
		assert.equal(snapshot.value.oracle?.model, "oracle-m");
		assert.equal(snapshot.value.oracle?.maxFailedAttemptsPerBlocker, 1);
		assert.deepEqual(snapshot.value.commands?.goal, ["g"]);
		assert.deepEqual(snapshot.value.dashboard, { mode: "line", maxTaskRows: 9, rows: { status: true, footer: false } });
		assert.deepEqual(snapshot.value.texts, { "Goal paused.": "Project stop", "Global only": "yes" });
		assert.deepEqual(snapshot.value.instructions, { goal: "global goal", auditor: "global auditor", draft: "project draft" });
		const keys = snapshot.value.keybindings as any;
		assert.equal(keys.pause, "f2");
		assert.equal(keys.dashboard.toggleExpand, "f3");
		assert.equal(keys.dashboard.scrollUp, "f4");
		assert.equal(keys.dashboard.scrollDown, "ctrl+shift+down");
		assert.equal(snapshot.provenance.get("provider")?.source, "project");
		assert.equal(snapshot.provenance.get("model")?.source, "global");
		assert.equal(snapshot.provenance.get("commands.goal")?.source, "global");
		assert.equal(snapshot.provenance.get("dashboard.maxTaskRows")?.source, "project");

		// Returned snapshot is caller-owned: mutating it does not affect later loads.
		snapshot.value.commands!.goal!.push("mutated");
		snapshot.value.texts!["Goal paused."] = "mutated";
		snapshot.provenance.get("commands.goal")!.value = ["mutated"];
		const again = loadSettingsSnapshot(cwd);
		assert.deepEqual(again.value.commands?.goal, ["g"]);
		assert.equal(again.value.texts?.["Goal paused."], "Project stop");
		assert.deepEqual(again.provenance.get("commands.goal")?.value, ["g"]);

		// Cache hit on second call (same snapshot returned internally, copies equal).
		assert.deepEqual(loadGoalSettings(cwd), loadGoalSettings(cwd));

		// Environment overrides everything.
		const env = {
			PI_CODING_AGENT_DIR: agent,
			PI_GOAL_ROOT: "/env/goals",
			PI_GOAL_LOCALE: "fr",
			PI_GOAL_DISABLE_TASKS: "false",
			PI_GOAL_DISABLE_CONTRACTS: "false",
			PI_GOAL_OBJECTIVE_MAX_CHARS: "77",
			PI_GOAL_NETWORK_RECOVERY_MAX_ATTEMPTS: "9",
			PI_GOAL_NETWORK_RECOVERY_MAX_DELAY_MS: "1200",
			PI_GOAL_SETTINGS_FILE: join(cwd, ".pi", "goal-settings.json"),
		};
		const envSnap = loadSettingsSnapshot(cwd, env as NodeJS.ProcessEnv);
		assert.equal(envSnap.value.goalsRoot, "/env/goals");
		assert.equal(envSnap.value.locale, "fr");
		assert.equal(envSnap.value.disableTasks, false);
		assert.equal(envSnap.value.disableContracts, false);
		assert.equal(envSnap.value.objectiveMaxChars, 77);
		assert.equal(envSnap.value.networkRecovery?.maxAttempts, 9);
		assert.equal(envSnap.value.networkRecovery?.maxDelayMs, 1200);
		assert.equal(envSnap.provenance.get("goalsRoot")?.source, "environment");
		assert.equal(envSnap.provenance.get("goalsRoot")?.envVar, "PI_GOAL_ROOT");
		assert.equal(envSnap.provenance.get("networkRecovery.maxAttempts")?.envVar, "PI_GOAL_NETWORK_RECOVERY_MAX_ATTEMPTS");

		// envOverrideFor reports each override.
		assert.equal(envOverrideFor("goalsRoot", env as NodeJS.ProcessEnv), "PI_GOAL_ROOT");
		assert.equal(envOverrideFor("locale", env as NodeJS.ProcessEnv), "PI_GOAL_LOCALE");
		assert.equal(envOverrideFor("disableTasks", env as NodeJS.ProcessEnv), "PI_GOAL_DISABLE_TASKS");
		assert.equal(envOverrideFor("disableContracts", env as NodeJS.ProcessEnv), "PI_GOAL_DISABLE_CONTRACTS");
		assert.equal(envOverrideFor("objectiveMaxChars", env as NodeJS.ProcessEnv), "PI_GOAL_OBJECTIVE_MAX_CHARS");
		assert.equal(envOverrideFor("networkRecovery", env as NodeJS.ProcessEnv), "PI_GOAL_NETWORK_RECOVERY_MAX_ATTEMPTS");
		assert.equal(envOverrideFor("networkRecovery", { PI_GOAL_NETWORK_RECOVERY_MAX_DELAY_MS: "1" }), "PI_GOAL_NETWORK_RECOVERY_MAX_DELAY_MS");
		assert.equal(envOverrideFor("settingsFile", env as NodeJS.ProcessEnv), "PI_GOAL_SETTINGS_FILE");
		assert.equal(envOverrideFor("provider", env as NodeJS.ProcessEnv), null);

		// Effective settings report includes rows, commands, keybindings, dashboard and module lines.
		const report = effectiveSettingsReport(cwd, env as NodeJS.ProcessEnv);
		assert.equal(report[0], "Settings (provenance):");
		assert.ok(report.some((line) => line.includes("disableTasks: false") && line.includes("env (PI_GOAL_DISABLE_TASKS)")));
		assert.ok(report.some((line) => line.includes("goals root (reload to change): /env/goals")));
		assert.ok(report.some((line) => line.includes("goal: /g (global)")));
		assert.ok(report.some((line) => line.includes("settings file overridden by PI_GOAL_SETTINGS_FILE")));
		assert.ok(report.some((line) => line.includes("global settings file:")));
		assert.ok(report.some((line) => line.includes("project settings file:")));
		assert.ok(report.some((line) => line.includes("dashboard.")));
		assert.ok(report.some((line) => line.includes("module:")));
		assert.ok(report.some((line) => line.includes("Pause / interrupt: F2 (global)")));
		assert.ok(report.some((line) => line.includes("autonomous run allowance: 5 (global)")));

		// Empty layers: defaults with no dashboard/commands/texts objects.
		const emptyCwd = join(base, "empty");
		mkdirSync(join(emptyCwd, ".pi"), { recursive: true });
		process.env.PI_CODING_AGENT_DIR = join(base, "empty-agent");
		invalidateGoalSettingsCache();
		const fresh = loadGoalSettings(emptyCwd);
		assert.equal(fresh.dashboard, undefined);
		assert.equal(fresh.commands, undefined);
		assert.equal(fresh.texts, undefined);
		assert.equal(fresh.instructions, undefined);
		assert.equal(fresh.oracle?.enabled, false);
		assert.equal(fresh.oracle?.maxFailedAttemptsPerBlocker, 2);
		assert.equal(fresh.networkRecovery?.maxAttempts, 0);
		assert.equal(fresh.networkRecovery?.maxDelayMs, 80_000);
		assert.equal(fresh.maxAutonomousRuns, undefined);
		assert.equal(fresh.showAutonomousRuns, true);
		assert.equal(fresh.locale, undefined);
		assert.equal(fresh.goalsRoot, undefined);
		const emptyReport = effectiveSettingsReport(emptyCwd);
		assert.ok(emptyReport.some((line) => line.includes("(default)")));
		assert.ok(emptyReport.some((line) => line.includes("autonomous run allowance: unlimited (default)")));
		assert.ok(emptyReport.some((line) => line.includes("(default)")));

		// An invalid goalsRoot diagnostic is carried in snapshot diagnostics.
		writeFileSync(join(emptyCwd, ".pi", "goal-settings.json"), JSON.stringify({ goalsRoot: 5 }));
		invalidateGoalSettingsCache();
		assert.equal(loadSettingsSnapshot(emptyCwd).diagnostics.some((d) => d.settingPath === "goalsRoot"), true);
		assert.equal(loadSettingsSnapshot(emptyCwd).value.networkRecovery?.maxAttempts, 0);
		// restore env
		process.env.PI_CODING_AGENT_DIR = previousAgent ?? "";
	} finally {
		Object.keys(process.env).forEach((key) => { if (!(key in savedEnv)) delete process.env[key]; });
		Object.assign(process.env, savedEnv);
		if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgent;
		invalidateGoalSettingsCache();
	}
});

test("mutateSettingsLayer sets, unsets, validates, prunes and refuses bad targets", () => {
	const base = mkdtempSync(join(tmpdir(), "goal-settings-mutate-"));
	const previousAgent = process.env.PI_CODING_AGENT_DIR;
	const previousFile = process.env.PI_GOAL_SETTINGS_FILE;
	delete process.env.PI_GOAL_SETTINGS_FILE;
	try {
		const agent = join(base, "agent");
		const cwd = join(base, "project");
		process.env.PI_CODING_AGENT_DIR = agent;
		mkdirSync(agent, { recursive: true });
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		const globalFile = join(agent, "goal-settings.json");
		const projectFile = join(cwd, ".pi", "goal-settings.json");
		invalidateGoalSettingsCache();

		// Set a nested value creates objects and canonicalizes thinkingLevel alias.
		const snap = mutateSettingsLayer({
			scope: "global",
			cwd,
			mutation: { op: "set", path: ["keybindings", "dashboard", "toggleExpand"], value: "f9" },
		});
		const written = JSON.parse(readFileSync(globalFile, "utf8"));
		assert.equal(written.keybindings.dashboard.toggleExpand, "f9");
		assert.equal(snap.value.keybindings?.dashboard.toggleExpand, "f9");
		assert.equal(existsSync(globalFile), true);

		// thinkingLevel is persisted as thinking_level.
		mutateSettingsLayer({ scope: "global", cwd, mutation: { op: "set", path: ["thinkingLevel"], value: "high" } });
		let disk = JSON.parse(readFileSync(globalFile, "utf8"));
		assert.equal(disk.thinking_level, "high");
		assert.equal(disk.thinkingLevel, undefined);
		// Unset removes both spellings.
		mutateSettingsLayer({ scope: "global", cwd, mutation: { op: "set", path: ["thinking_level"], value: "low" } });
		mutateSettingsLayer({ scope: "global", cwd, mutation: { op: "unset", path: ["thinkingLevel"] } });
		disk = JSON.parse(readFileSync(globalFile, "utf8"));
		assert.equal(disk.thinking_level, undefined);
		assert.equal(disk.thinkingLevel, undefined);

		// Empty objects are pruned after unset.
		mutateSettingsLayer({ scope: "global", cwd, mutation: { op: "set", path: ["oracle", "enabled"], value: true } });
		mutateSettingsLayer({ scope: "global", cwd, mutation: { op: "unset", path: ["oracle", "enabled"] } });
		disk = JSON.parse(readFileSync(globalFile, "utf8"));
		assert.equal(disk.oracle, undefined);

		// Unset of a missing parent is a no-op.
		mutateSettingsLayer({ scope: "global", cwd, mutation: { op: "unset", path: ["missing", "deep", "value"] } });

		// Empty path is refused before writing.
		assert.throws(() => mutateSettingsLayer({ scope: "global", cwd, mutation: { op: "set", path: [], value: 1 } }), SettingsMutationError);

		// Invalid value from mutation refused, and validate callback throwing propagates.
		assert.throws(
			() => mutateSettingsLayer({ scope: "global", cwd, mutation: { op: "set", path: ["subtaskDepth"], value: 0 } }),
			(err: unknown) => err instanceof SettingsMutationError && /Mutation produced invalid/.test(err.message),
		);
		assert.throws(
			() => mutateSettingsLayer({ scope: "global", cwd, mutation: { op: "set", path: ["provider"], value: "x" }, validate: () => { throw new Error("ui said no"); } }),
			/ui said no/,
		);
		const validated: string[] = [];
		mutateSettingsLayer({
			scope: "project",
			cwd,
			mutation: { op: "set", path: ["provider"], value: "p" },
			validate: (next, current) => { validated.push(`${next.provider ?? ""}/${current.provider ?? ""}`); },
		});
		assert.deepEqual(validated, ["p/"]);
		assert.equal(JSON.parse(readFileSync(projectFile, "utf8")).provider, "p");

		// Invalid existing layer is not overwritten.
		writeFileSync(projectFile, "{broken");
		invalidateSettingsCachePath(projectFile);
		assert.throws(
			() => mutateSettingsLayer({ scope: "project", cwd, mutation: { op: "set", path: ["provider"], value: "q" } }),
			(err: unknown) => err instanceof SettingsMutationError && /Refusing to overwrite invalid/.test(err.message) && Array.isArray(err.diagnostics),
		);
		writeFileSync(projectFile, "{}");
		invalidateSettingsCachePath(projectFile);

		// Symlink target is refused.
		const link = join(cwd, ".pi", "link-settings.json");
		symlinkSync(projectFile, link);
		process.env.PI_GOAL_SETTINGS_FILE = link;
		invalidateGoalSettingsCache();
		assert.throws(
			() => mutateSettingsLayer({ scope: "project", cwd, mutation: { op: "set", path: ["provider"], value: "q" } }),
			(err: unknown) => err instanceof SettingsMutationError && /refusing symlink/.test(err.message),
		);
	} finally {
		if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgent;
		if (previousFile === undefined) delete process.env.PI_GOAL_SETTINGS_FILE;
		else process.env.PI_GOAL_SETTINGS_FILE = previousFile;
		invalidateGoalSettingsCache();
	}
});
