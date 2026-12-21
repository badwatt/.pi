import assert from "node:assert/strict";
import { test } from "node:test";

test("OLLAMA_API_BASE warnings at module load", async () => {
	const origWarn = console.warn;
	const warnings: string[] = [];
	console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
	try {
		process.env.OLLAMA_API_BASE = "http://localhost:11434";
		await import("../models.ts");
		assert.ok(warnings.some((w) => w.includes("Ignoring OLLAMA_API_BASE")));
	} finally {
		console.warn = origWarn;
		delete process.env.OLLAMA_API_BASE;
	}
});
