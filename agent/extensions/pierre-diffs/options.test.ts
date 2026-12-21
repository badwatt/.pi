import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_OPTIONS, configSignature, normalizeOptions, parseValue, resolveConfig, valuesFor } from "./options.ts";

test("normalizeOptions drops unknown keys and invalid values", () => {
	assert.deepEqual(normalizeOptions(undefined), DEFAULT_OPTIONS);
	assert.deepEqual(normalizeOptions("bogus"), DEFAULT_OPTIONS);
	assert.deepEqual(normalizeOptions({ diffStyle: "nope", notifications: true } as never), DEFAULT_OPTIONS);
	const normalized = normalizeOptions({
		diffStyle: "split",
		diffIndicators: "classic",
		lineDiffType: "char",
		overflow: "wrap",
		hunkSeparators: "line-info",
		pierreDiffs: { enabled: true },
		enabled: false,
		lineNumbers: false,
		backgrounds: true,
		syntaxHighlight: false,
	} as never);
	assert.equal(normalized.diffStyle, "split");
	assert.equal(normalized.diffIndicators, "classic");
	assert.equal(normalized.lineDiffType, "char");
	assert.equal(normalized.overflow, "wrap");
	assert.equal(normalized.enabled, false);
});

test("valuesFor and parseValue handle choice and boolean options", () => {
	assert.ok(valuesFor("diffStyle").includes("split"));
	assert.deepEqual(valuesFor("lineNumbers"), ["true", "false"]);
	assert.equal(parseValue("diffStyle", "split"), "split");
	assert.equal(parseValue("lineNumbers", "false"), false);
	assert.equal(parseValue("lineNumbers", "true"), true);
});

test("resolveConfig and configSignature mirror the option values", () => {
	const config = resolveConfig(DEFAULT_OPTIONS);
	assert.equal(config.wrap, DEFAULT_OPTIONS.overflow === "wrap");
	const signature = configSignature(config);
	assert.match(signature, /wrap|scroll/);
	assert.match(signature, /syntax|plain/);
	const other = configSignature({
		...config,
		wrap: !config.wrap,
		lineNumbers: !config.lineNumbers,
		background: !config.background,
		syntax: !config.syntax,
	});
	assert.notEqual(signature, other);
});
