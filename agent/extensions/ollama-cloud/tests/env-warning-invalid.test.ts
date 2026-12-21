import assert from "node:assert/strict";
import { test } from "node:test";

test("an unparsable OLLAMA_API_BASE warns (does not throw)", async () => {
	const origWarn = console.warn;
	const warnings: string[] = [];
	console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
	try {
		process.env.OLLAMA_API_BASE = "not a url";
		await import("../models.ts");
		assert.ok(warnings.some((w) => w.includes("Ignoring OLLAMA_API_BASE")));
	} finally {
		console.warn = origWarn;
		delete process.env.OLLAMA_API_BASE;
	}
});
