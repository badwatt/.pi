import assert from "node:assert/strict";
import { test } from "node:test";

test("the cloud URL for OLLAMA_API_BASE does not warn", async () => {
	const origWarn = console.warn;
	const warnings: string[] = [];
	console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
	try {
		process.env.OLLAMA_API_BASE = "https://ollama.com";
		await import("../models.ts");
		assert.equal(warnings.length, 0);
	} finally {
		console.warn = origWarn;
		delete process.env.OLLAMA_API_BASE;
	}
});
