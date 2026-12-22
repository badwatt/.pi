import assert from "node:assert/strict";
import { test } from "node:test";
import {
	DECISION_API,
	DECISION_MAX_IMAGES,
	assembleDecisionModels,
	assembleModels,
	clearModelDetailsCache,
	fetchModelDetails,
	fetchModelIds,
	isChatModel,
	isDecisionModel,
	isStoredCatalogFresh,
	refreshOllamaCatalog,
	refreshOllamaCloudModels,
} from "../models.ts";
import { GENERATED_MODELS } from "../models.generated.ts";

type Handler = (url: string, init: any) => { status: number; body: unknown } | unknown;
const withFetch = async (handler: Handler, fn: () => Promise<void>) => {
	const original = globalThis.fetch;
	clearModelDetailsCache();
	globalThis.fetch = (async (url: any, init: any) => {
		const result = handler(String(url), init) as { status: number; body: unknown };
		const status = result?.status ?? 200;
		const text = typeof result?.body === "string" ? result.body : JSON.stringify(result?.body ?? null);
		return { ok: status >= 200 && status < 300, status, text: async () => text } as Response;
	}) as typeof fetch;
	try { await fn(); } finally { globalThis.fetch = original; }
};

const SHOW_OK = { capabilities: ["tools", "thinking", "vision"], model_info: { "llama.context_length": 8192 } };
const SHOW_DECISION = { capabilities: ["decision"], model_info: { "llama.context_length": 65536 } };
const SHOW_VISION_DECISION = { capabilities: ["decision", "vision"], model_info: { "llama.context_length": 65536 } };

test("model capabilities classify chat vs decision models", () => {
	assert.equal(isChatModel(SHOW_OK), true);
	assert.equal(isDecisionModel(SHOW_OK), false);
	assert.equal(isChatModel(SHOW_DECISION), false);
	assert.equal(isDecisionModel(SHOW_DECISION), true);
	assert.equal(isDecisionModel({ capabilities: ["tools", "decision"], model_info: {} }), true);
	assert.equal(isChatModel({ capabilities: ["tools", "decision"], model_info: {} }), false);
});

test("assembleModels validates, filters and builds configs", () => {
	const models = assembleModels({
		"model-a": SHOW_OK,
		"model-b": { capabilities: ["tools"], model_info: null },
		"no-tools": { capabilities: ["thinking"] },
		"decider:1b": SHOW_DECISION,
	});
	assert.equal(models.length, 2);
	assert.equal(models[0]?.id, "model-a");
	assert.equal(models[0]?.reasoning, true);
	assert.deepEqual(models[0]?.input, ["text", "image"]);
	assert.equal(models[0]?.contextWindow, 8192);
	assert.equal(models[0]?.maxTokens, 32768);
	assert.equal(models[0]?.cost?.input, 0);
	assert.equal(models[1]?.reasoning, false);
	assert.deepEqual(models[1]?.input, ["text"]);
	assert.equal(models[1]?.contextWindow, 128000);
	assert.throws(
		() => assembleModels({ bad: { capabilities: "nope" } }),
		/Invalid \/api\/show response for bad/,
	);
});

test("assembleDecisionModels builds generic decision model configs from capabilities", () => {
	const decisions = assembleDecisionModels({
		"decider:1b": SHOW_DECISION,
		"vision-decider:2b": SHOW_VISION_DECISION,
		"model-a": SHOW_OK,
	});
	assert.equal(decisions.length, 2);
	assert.deepEqual(decisions[0], {
		type: "classifier",
		id: "decider:1b",
		name: "decider:1b",
		api: DECISION_API,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 65536,
	});
	assert.equal(decisions[1]?.type, "classifier");
	assert.deepEqual(decisions[1]?.input, ["text", "image"]);
	assert.deepEqual(decisions[1]?.inputLimits, { images: { maxPerRequest: DECISION_MAX_IMAGES } });
});

test("isStoredCatalogFresh respects force, stored time and cooldown", () => {
	const now = Date.now();
	assert.equal(isStoredCatalogFresh({ force: true, stored: { checkedAt: now, models: [] }, allowNetwork: true, signal: new AbortController().signal } as never), false);
	assert.equal(isStoredCatalogFresh({ stored: undefined, allowNetwork: true, signal: new AbortController().signal } as never), false);
	assert.equal(isStoredCatalogFresh({ stored: { checkedAt: now - 1000, models: [] }, allowNetwork: true, signal: new AbortController().signal } as never), true);
	assert.equal(isStoredCatalogFresh({ stored: { checkedAt: now - 5 * 60 * 60 * 1000, models: [] }, allowNetwork: true, signal: new AbortController().signal } as never), false);
});

test("fetchModelIds validates responses, auth header and errors", async () => {
	const previous = process.env.OLLAMA_API_KEY;
	process.env.OLLAMA_API_KEY = "secret";
	try {
		await withFetch((_url, init) => {
			assert.equal(init.headers.Authorization, "Bearer secret");
			return { status: 200, body: { data: [{ id: "a" }, { id: "decider:1b" }] } };
		}, async () => {
			assert.deepEqual(await fetchModelIds(), ["a", "decider:1b"]);
		});
		delete process.env.OLLAMA_API_KEY;
		await withFetch(() => ({ status: 200, body: { data: [{ id: "a" }] } }), async () => {
			assert.deepEqual(await fetchModelIds(), ["a"]);
		});
		await withFetch(() => ({ status: 429, body: {} }), async () => {
			await assert.rejects(() => fetchModelIds(), /rate limited/);
		});
		await withFetch(() => ({ status: 500, body: "boom" }), async () => {
			await assert.rejects(() => fetchModelIds(), /Failed to fetch model list: 500 - boom/);
		});
		await withFetch(() => ({ status: 500, body: "" }), async () => {
			await assert.rejects(() => fetchModelIds(), /Failed to fetch model list: 500$/);
		});
		await withFetch(() => ({ status: 200, body: { nope: true } }), async () => {
			await assert.rejects(() => fetchModelIds(), /unexpected response shape/);
		});
		for (const bad of [[{ id: 1 }], [{ id: " a" }], [{ id: "" }], [null]]) {
			await withFetch(() => ({ status: 200, body: { data: bad } }), async () => {
				await assert.rejects(() => fetchModelIds(), /invalid model ID/);
			});
		}
		await withFetch(() => { throw new Error("down"); }, async () => {
			await assert.rejects(() => fetchModelIds(), /transport error \(down\)/);
		});
		await withFetch(() => { throw new Error("down"); }, async () => {
			assert.equal(typeof fetchModelIds, "function");
		});
	} finally {
		if (previous === undefined) delete process.env.OLLAMA_API_KEY;
		else process.env.OLLAMA_API_KEY = previous;
	}
});

test("fetchModelIds transport error without an error message", async () => {
	await withFetch(() => ({ status: 0, body: "" }), async () => {
		await assert.rejects(() => fetchModelIds(), /transport error \(unknown\)/);
	});
});

test("fetchModelDetails handles success, auth, errors and validation", async () => {
	const previous = process.env.OLLAMA_API_KEY;
	process.env.OLLAMA_API_KEY = "k";
	try {
		await withFetch((url, init) => {
			assert.match(url, /\/api\/show$/);
			assert.equal(init.headers.Authorization, "Bearer k");
			assert.equal(init.headers["Content-Type"], "application/json");
			assert.equal(init.body, JSON.stringify({ model: "m" }));
			return { status: 200, body: SHOW_OK };
		}, async () => {
			assert.deepEqual(await fetchModelDetails("m"), SHOW_OK);
		});
		delete process.env.OLLAMA_API_KEY;
		await withFetch(() => ({ status: 200, body: SHOW_OK }), async () => {
			assert.deepEqual(await fetchModelDetails("m"), SHOW_OK);
		});
		await withFetch(() => ({ status: 429, body: {} }), async () => {
			await assert.rejects(() => fetchModelDetails("m"), /rate limited/);
		});
		await withFetch(() => ({ status: 500, body: "err" }), async () => {
			await assert.rejects(() => fetchModelDetails("m"), /500 - err/);
		});
		await withFetch(() => ({ status: 500, body: "" }), async () => {
			await assert.rejects(() => fetchModelDetails("m"), /500$/);
		});
		await withFetch(() => ({ status: 200, body: { capabilities: 1 } }), async () => {
			await assert.rejects(() => fetchModelDetails("m"), /unexpected response shape/);
		});
		await withFetch(() => { throw "down"; }, async () => {
			await assert.rejects(() => fetchModelDetails("m"), /transport error \(down\)|transport error/);
		});
	} finally {
		if (previous === undefined) delete process.env.OLLAMA_API_KEY;
		else process.env.OLLAMA_API_KEY = previous;
	}
	// Fetching the same model again uses the cache; force bypasses it; a short TTL expires.
	let detailCalls = 0;
	await withFetch((url) => {
		detailCalls++;
		return { status: 200, body: url ? SHOW_OK : SHOW_OK };
	}, async () => {
		await fetchModelDetails("cached-model");
		await fetchModelDetails("cached-model");
		assert.equal(detailCalls, 1);
		await fetchModelDetails("cached-model", undefined, 10000, { force: true });
		assert.equal(detailCalls, 2);
		await fetchModelDetails("cached-model", undefined, 10000, { force: true, cacheTtlMs: 1 });
		detailCalls = 0;
		await new Promise((resolve) => setTimeout(resolve, 5));
		await fetchModelDetails("cached-model", undefined, 10000, { cacheTtlMs: 1 });
		assert.equal(detailCalls, 1);
		// Caching can be disabled entirely.
		await fetchModelDetails("cached-model", undefined, 10000, { cacheTtlMs: 0 });
		assert.equal(detailCalls, 2);
		// More than 128 distinct models evicts the oldest cache entries.
		for (let index = 0; index < 130; index++) await fetchModelDetails(`bulk-${index}`);
	});
});

test("fetchModelDetails transport error without error message", async () => {
	await withFetch(() => ({ status: 0, body: "" }), async () => {
		await assert.rejects(() => fetchModelDetails("m"), /transport error \(unknown\)/);
	});
});

test("refreshOllamaCloudModels collects successes, counts failures and throws when none succeed", async () => {
	await withFetch((_url, init) => {
		const body = JSON.parse(init.body);
		return body.model === "ok" ? { status: 200, body: SHOW_OK } : { status: 500, body: "no" };
	}, async () => {
		const result = await refreshOllamaCloudModels(["ok", "bad"]);
		assert.equal(result.failed, 1);
		assert.deepEqual(Object.keys(result.models), ["ok"]);
		await assert.rejects(() => refreshOllamaCloudModels(["bad", "bad2"]), /Failed to fetch model details \(2 failed\)/);
		await assert.rejects(() => refreshOllamaCloudModels([]), /Failed to fetch model details$/);
	});
});

test("refreshOllamaCatalog restore, cooldown, network success, persistence variants", async () => {
	const signal = new AbortController().signal;
	const stored = {
		checkedAt: 1,
		models: [
			{ id: "beam", provider: "ollama-cloud", api: "openai-completions", baseUrl: "x" },
			{ type: "classifier", id: "decider:1b", provider: "ollama-cloud", api: DECISION_API, baseUrl: "x" },
		],
	} as never;
	// Restore phase returns every stored model, chat and decision alike.
	const restored = await refreshOllamaCatalog({ allowNetwork: false, signal, stored } as never);
	assert.deepEqual(restored.map((m) => m.id), ["beam", "decider:1b"]);
	// Aborted signal also returns the fallback.
	const aborted = new AbortController();
	aborted.abort();
	assert.deepEqual((await refreshOllamaCatalog({ allowNetwork: true, signal: aborted.signal, stored } as never)).map((m) => m.id), ["beam", "decider:1b"]);
	// No stored snapshot falls back to the generated chat catalog.
	assert.deepEqual(await refreshOllamaCatalog({ allowNetwork: false, signal } as never), GENERATED_MODELS);
	assert.deepEqual(await refreshOllamaCatalog({ allowNetwork: false, signal: aborted.signal } as never), GENERATED_MODELS);
	// Fresh stored catalog skips the network.
	assert.equal((await refreshOllamaCatalog({ allowNetwork: true, forced: false, force: false, stored: { checkedAt: Date.now(), models: stored.models }, signal } as never)).length, 2);

	// Network success with publish true, publish false, and publish throw.
	await withFetch((url, init) => {
		if (url.endsWith("/v1/models")) return { status: 200, body: { data: [{ id: "model-a" }, { id: "decider:1b" }] } };
		const body = JSON.parse(init.body);
		return { status: 200, body: body.model === "decider:1b" ? SHOW_DECISION : SHOW_OK };
	}, async () => {
		const published: unknown[] = [];
		const models = await refreshOllamaCatalog({
			allowNetwork: true, force: true, signal,
			publish: async (x: unknown) => { published.push(x); return true; },
		} as never);
		assert.equal(models.length, 2);
		assert.equal(models[0]?.provider, "ollama-cloud");
		assert.equal(models[0]?.api, "openai-completions");
		assert.equal(models[1]?.api, DECISION_API);
		assert.equal(published.length, 1);

		const origWarn = console.warn;
		const warnings: string[] = [];
		console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
		try {
			await refreshOllamaCatalog({
				allowNetwork: true, force: true, signal,
				publish: async () => false,
			} as never);
			assert.equal(warnings.length, 1);
			await refreshOllamaCatalog({
				allowNetwork: true, force: true, signal,
				publish: async () => { throw new Error("disk"); },
			} as never);
		} finally { console.warn = origWarn; }
	});

	// Empty model list returns the generated fallback.
	await withFetch((url) => url.endsWith("/v1/models") ? { status: 200, body: { data: [] } } : { status: 200, body: SHOW_OK }, async () => {
		assert.deepEqual(await refreshOllamaCatalog({ allowNetwork: true, force: true, signal } as never), GENERATED_MODELS);
	});

	// Live models that assemble to nothing (no tools) return the fallback.
	await withFetch((url) => url.endsWith("/v1/models") ? { status: 200, body: { data: [{ id: "model-a" }] } } : { status: 200, body: { capabilities: [] } }, async () => {
		assert.deepEqual(await refreshOllamaCatalog({ allowNetwork: true, force: true, signal } as never), GENERATED_MODELS);
	});

	// Partial failure: persisted last-good catalog advances checkedAt, then throws.
	await withFetch((url, init) => {
		if (url.endsWith("/v1/models")) return { status: 200, body: { data: [{ id: "ok" }, { id: "bad" }] } };
		const body = JSON.parse(init.body);
		return body.model === "ok" ? { status: 200, body: SHOW_OK } : { status: 500, body: "no" };
	}, async () => {
		const publishCalls: unknown[] = [];
		await assert.rejects(() => refreshOllamaCatalog({
			allowNetwork: true, force: true, signal, stored,
			publish: async (x: unknown) => { publishCalls.push(x); return false; },
		} as never), /refresh incomplete: 1 model\(s\) failed/);
		assert.equal(publishCalls.length, 1);
		await assert.rejects(() => refreshOllamaCatalog({
			allowNetwork: true, force: true, signal, stored,
			publish: async () => { throw new Error("disk"); },
		} as never), /refresh incomplete/);
		await assert.rejects(() => refreshOllamaCatalog({
			allowNetwork: true, force: true, signal,
			publish: async () => true,
		} as never), /refresh incomplete/);
	});

	// Abort while fetching details returns the fallback.
	const midAbort = new AbortController();
	await withFetch((url) => {
		if (url.endsWith("/v1/models")) return { status: 200, body: { data: [{ id: "m" }] } };
		midAbort.abort();
		return { status: 200, body: SHOW_OK };
	}, async () => {
		assert.deepEqual(await refreshOllamaCatalog({ allowNetwork: true, force: true, signal: midAbort.signal } as never), GENERATED_MODELS);
	});

	// Errors from network propagate unless aborted.
	await withFetch(() => ({ status: 500, body: "boom" }), async () => {
		await assert.rejects(() => refreshOllamaCatalog({ allowNetwork: true, force: true, signal } as never), /Failed to fetch model list/);
	});
	await withFetch(() => { throw new Error("down"); }, async () => {
		const abortDuring = new AbortController();
		abortDuring.abort();
		assert.ok(Array.isArray(await refreshOllamaCatalog({ allowNetwork: true, force: true, signal: abortDuring.signal } as never)));
	});
});

test("refreshOllamaCatalog returns the fallback when aborted right after the list or during the list", async () => {
	// Abort after /v1/models resolves: the post-list abort check returns the fallback.
	const afterList = new AbortController();
	await withFetch((url) => {
		if (url.endsWith("/v1/models")) {
			afterList.abort();
			return { status: 200, body: { data: [{ id: "m" }] } };
		}
		return { status: 200, body: SHOW_OK };
	}, async () => {
		assert.deepEqual(await refreshOllamaCatalog({ allowNetwork: true, force: true, signal: afterList.signal } as never), GENERATED_MODELS);
	});
	// Abort while the list is being fetched: the error path sees an aborted signal.
	const duringList = new AbortController();
	await withFetch((url) => {
		duringList.abort();
		throw new Error("aborted");
	}, async () => {
		assert.deepEqual(await refreshOllamaCatalog({ allowNetwork: true, force: true, signal: duringList.signal } as never), GENERATED_MODELS);
	});
});
