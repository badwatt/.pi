import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import extensionSettings, { getExtSetting, getExtSettingValidated, loadExtSettings, saveExtSettings, setExtSetting } from "../index.ts";

const withDir = async (fn: (dir: string) => void | Promise<void>) => {
	const dir = mkdtempSync(join(tmpdir(), "ext-settings-"));
	const previous = process.env.EXT_SETTINGS_TEST_AGENT_DIR;
	process.env.EXT_SETTINGS_TEST_AGENT_DIR = dir;
	try {
		await fn(dir);
	} finally {
		if (previous === undefined) delete process.env.EXT_SETTINGS_TEST_AGENT_DIR;
		else process.env.EXT_SETTINGS_TEST_AGENT_DIR = previous;
	}
};

test("loadExtSettings reads extensionSettings or returns an empty object", async () => {
	await withDir((dir) => {
		const origWarn = console.warn;
		const warnings: unknown[] = [];
		console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
		try {
			assert.deepEqual(loadExtSettings(), {});
			assert.equal(warnings.length, 1);
		} finally {
			console.warn = origWarn;
		}
		writeFileSync(join(dir, "settings.json"), JSON.stringify({ extensionSettings: { a: 1 } }));
		assert.deepEqual(loadExtSettings(), { a: 1 });
		writeFileSync(join(dir, "settings.json"), JSON.stringify({ theme: "x" }));
		assert.deepEqual(loadExtSettings(), {});
	});
});

test("setExtSetting merges into settings.json preserving other keys, getExtSetting returns values or default", async () => {
	await withDir((dir) => {
		writeFileSync(join(dir, "settings.json"), JSON.stringify({ theme: "x" }));
		setExtSetting("a", 1);
		setExtSetting("b", "two");
		assert.equal(getExtSetting("a", 0), 1);
		assert.equal(getExtSetting("b", "fallback"), "two");
		assert.equal(getExtSetting("missing", "fallback"), "fallback");
		assert.deepEqual(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")), {
			theme: "x",
			extensionSettings: { a: 1, b: "two" },
		});
		// setExtSetting creates extensionSettings when missing.
		writeFileSync(join(dir, "settings.json"), JSON.stringify({ theme: "y" }));
		setExtSetting("c", true);
		assert.deepEqual(loadExtSettings(), { c: true });
	});
});

test("saveExtSettings replaces extensionSettings and logs write failures", async () => {
	await withDir((dir) => {
		writeFileSync(join(dir, "settings.json"), JSON.stringify({ keep: true, extensionSettings: { old: 1 } }));
		saveExtSettings({ next: 2 });
		assert.deepEqual(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")), {
			keep: true,
			extensionSettings: { next: 2 },
		});

		rmSync(join(dir, "settings.json"), { recursive: true, force: true });
		mkdirSync(join(dir, "settings.json"));
		const origError = console.error;
		const errors: unknown[] = [];
		console.error = (...args: unknown[]) => errors.push(args.join(" "));
		try {
			saveExtSettings({ nope: true });
		} finally {
			console.error = origError;
		}
		assert.equal(errors.length, 1);
		assert.match(String(errors[0]), /Failed to write settings\.json/);
	});
});

test("getExtSettingValidated returns valid values and falls back on wrong types", async () => {
	await withDir(() => {
		writeFileSync(join(process.env.EXT_SETTINGS_TEST_AGENT_DIR!, "settings.json"), JSON.stringify({ extensionSettings: { flag: "yes", good: false } }));
		const isBool = (value: unknown): value is boolean => typeof value === "boolean";
		assert.equal(getExtSettingValidated("flag", true, isBool), true);
		assert.equal(getExtSettingValidated("good", true, isBool), false);
		assert.equal(getExtSettingValidated("missing", true, isBool), true);
	});
});

test("the default export is an inert extension factory", () => {
	assert.equal(extensionSettings(), undefined);
});
