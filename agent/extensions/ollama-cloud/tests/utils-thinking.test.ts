import assert from "node:assert/strict";
import { test } from "node:test";
import { concurrentMap, fetchJsonWithTimeout, getContextLength } from "../utils.ts";
import { DEFAULT, resolve } from "../thinking-levels.ts";

const withFetch = async (impl: typeof fetch, fn: () => Promise<void>) => {
	const original = globalThis.fetch;
	globalThis.fetch = impl;
	try { await fn(); } finally { globalThis.fetch = original; }
};

const response = (status: number, text: string) => ({
	ok: status >= 200 && status < 300,
	status,
	text: async () => text,
}) as unknown as Response;

test("fetchJsonWithTimeout parses JSON and non-ok error bodies", async () => {
	await withFetch((async () => response(200, '{"a":1}')) as typeof fetch, async () => {
		const ok = await fetchJsonWithTimeout<{ a: number }>("http://x", {}, 100);
		assert.deepEqual(ok, { ok: true, status: 200, data: { a: 1 }, error: undefined });
	});
	await withFetch((async () => response(500, '{"error":{"code":7}}')) as typeof fetch, async () => {
		const res = await fetchJsonWithTimeout("http://x", {}, 100);
		assert.equal(res.ok, false);
		assert.equal(res.error, '{"code":7}');
	});
	await withFetch((async () => response(404, '{"error":"bad"}')) as typeof fetch, async () => {
		const res = await fetchJsonWithTimeout("http://x", {}, 100);
		assert.equal(res.error, "bad");
	});
	await withFetch((async () => response(200, "")) as typeof fetch, async () => {
		const res = await fetchJsonWithTimeout("http://x", {}, 100);
		assert.equal(res.data, null);
	});
	await withFetch((async () => response(500, "plain text")) as typeof fetch, async () => {
		const res = await fetchJsonWithTimeout("http://x", {}, 100);
		assert.equal(res.data, null);
		assert.equal(res.error, "plain text");
	});
});

test("fetchJsonWithTimeout reports network errors and links external aborts", async () => {
	await withFetch((async () => { throw new Error("net down"); }) as typeof fetch, async () => {
		const res = await fetchJsonWithTimeout("http://x", {}, 100);
		assert.deepEqual(res, { ok: false, status: 0, data: null, error: "net down" });
	});
	await withFetch((async () => { throw "plain failure"; }) as typeof fetch, async () => {
		const res = await fetchJsonWithTimeout("http://x", {}, 100);
		assert.equal(res.error, "plain failure");
	});
	// Already-aborted external signal.
	const aborted = new AbortController();
	aborted.abort();
	await withFetch(((url: any, init: any) => {
		assert.equal(init.signal.aborted, true);
		return Promise.resolve(response(200, "{}"));
	}) as typeof fetch, async () => {
		const res = await fetchJsonWithTimeout("http://x", {}, 100, aborted.signal);
		assert.equal(res.ok, true);
	});
	// A non-aborted external signal has its listener removed in finally.
	const linked = new AbortController();
	await withFetch((async () => response(200, "{}")) as typeof fetch, async () => {
		const res = await fetchJsonWithTimeout("http://x", {}, 100, linked.signal);
		assert.equal(res.ok, true);
	});
	// Aborted mid-flight: the listener fires and is removed in finally.
	const controller = new AbortController();
	await withFetch(((url: any, init: any) => new Promise((_resolve, reject) => {
		init.signal.addEventListener("abort", () => reject(new Error("aborted")));
		setTimeout(() => controller.abort(), 5);
	})) as typeof fetch, async () => {
		const res = await fetchJsonWithTimeout("http://x", {}, 100, controller.signal);
		assert.equal(res.ok, false);
		assert.equal(res.status, 0);
	});
	// Timeout aborts the internal controller.
	await withFetch(((url: any, init: any) => new Promise((_resolve, reject) => {
		init.signal.addEventListener("abort", () => reject(new Error("timed out")));
	})) as typeof fetch, async () => {
		const res = await fetchJsonWithTimeout("http://x", {}, 5);
		assert.equal(res.ok, false);
	});
});

test("concurrentMap runs workers, collects rejections and clamps workers", async () => {
	const results = await concurrentMap([1, 2, 3, 4], 2, async (n) => {
		if (n === 2) throw new Error("bad");
		return n * 2;
	});
	assert.deepEqual(results, [
		{ status: "fulfilled", value: 2 },
		{ status: "rejected", reason: new Error("bad") },
		{ status: "fulfilled", value: 6 },
		{ status: "fulfilled", value: 8 },
	]);
	assert.deepEqual(await concurrentMap([1], 0, async (n) => n), [{ status: "fulfilled", value: 1 }]);
	assert.deepEqual(await concurrentMap([], 3, async (n) => n), []);
});

test("getContextLength finds the context length key or defaults", () => {
	assert.equal(getContextLength({ "llama.context_length": 42 }), 42);
	assert.equal(getContextLength({ "llama.context_length": 1.5 }), 128000);
	assert.equal(getContextLength({ "llama.context_length": 0 }), 128000);
	assert.equal(getContextLength({ other: 10 }), 128000);
});

test("resolve returns undefined without thinking and maps options or default", () => {
	assert.equal(resolve("glm-5.3", []), undefined);
	// Empty options array falls back to DEFAULT.
	assert.deepEqual(resolve("minimax-m2.5", ["thinking"]), DEFAULT);
	// Toggle-only model becomes a single medium level.
	assert.deepEqual(resolve("glm-5.3-flash", ["thinking"]), {
		off: "none", minimal: null, low: "low", medium: null, high: "high", xhigh: "max",
	});
	// Unknown model falls back to DEFAULT.
	assert.deepEqual(resolve("unknown:tag", ["thinking"]), DEFAULT);
	// Tagged id resolves through its family and off is hidden for gpt-oss.
	assert.equal(resolve("gpt-oss:20b", ["thinking"])?.off, null);
	// Exact off-null model.
	assert.equal(resolve("minimax-m2.7", ["thinking"])?.off, null);
	// Effort values map: high, max, ultra, default/null ignored.
	assert.deepEqual(resolve("beam", ["thinking"]), {
		off: "none", minimal: null, low: "low", medium: "medium", high: "high", xhigh: "max",
	});
	assert.deepEqual(resolve("glm-5.2", ["thinking"]), {
		off: "none", minimal: null, low: null, medium: null, high: "high", xhigh: "max",
	});
	assert.deepEqual(resolve("mistral-large-4", ["thinking"]), {
		off: "none", minimal: null, low: null, medium: null, high: "high", xhigh: null,
	});
	assert.deepEqual(resolve("deepseek-v4.1-flash", ["thinking"]), {
		off: "none", minimal: null, low: "low", medium: null, high: "high", xhigh: "max",
	});
});
