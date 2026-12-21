import assert from "node:assert/strict";
import { test } from "node:test";
import register from "../index.ts";

const modelRef = { api: "ollama-system-one", provider: "ollama-cloud", id: "clef:27b", baseUrl: "https://ollama.com/v1/" };
const SHOW = { capabilities: ["tools"], model_info: {} };

const makePi = () => {
	const unregistered: string[] = [];
	const providers: Array<{ id: string; config: any }> = [];
	let sessionStart: ((event: any, ctx: any) => Promise<void>) | undefined;
	const pi = {
		unregisterProvider: (id: string) => unregistered.push(id),
		registerProvider: (id: string, config: any) => providers.push({ id, config }),
		on: (name: string, handler: any) => { if (name === "session_start") sessionStart = handler; },
	};
	return { pi, providers, unregistered, getSessionStart: () => sessionStart };
};

const withFetch = async (impl: typeof fetch, fn: () => Promise<void>) => {
	const original = globalThis.fetch;
	globalThis.fetch = impl;
	try { await fn(); } finally { globalThis.fetch = original; }
};

const jsonResponse = (status: number, body: unknown) => ({
	ok: status >= 200 && status < 300,
	status,
	json: async () => body,
	text: async () => JSON.stringify(body),
}) as Response;

test("registers the merged provider with chat models and the clef classifier", async () => {
	const harness = makePi();
	await register(harness.pi as never);
	assert.deepEqual(harness.unregistered, ["ollama-cloud-decisions", "ollama-cloud"]);
	assert.equal(harness.providers.length, 1);
	assert.equal(harness.providers[0]?.id, "ollama-cloud");
	const config = harness.providers[0]!.config;
	assert.ok(config.models.some((m: any) => m.id === "beam"));
	assert.ok(config.models.some((m: any) => m.id === "clef:27b"));
	assert.equal(typeof config.classifiers["ollama-system-one"].classify, "function");
	assert.equal(typeof config.refreshModels, "function");
});

test("classifyClef maps answers, usage and errors", async () => {
	const harness = makePi();
	await register(harness.pi as never);
	const classify = harness.providers[0]!.config.classifiers["ollama-system-one"].classify;
	const context = {
		state: { s: 1 },
		questions: {
			c: { type: "choice" },
			s: { type: "score" },
			b: { type: "bool" },
		},
	};

	await withFetch((async (url: string, init: any) => {
		assert.match(url, /\/systemone$/);
		assert.equal(init.headers.authorization, "Bearer key");
		assert.equal(init.headers["content-type"], "application/json");
		const sent = JSON.parse(init.body);
		assert.equal(sent.questions.b.type, "noul");
		return jsonResponse(200, {
			answers: {
				c: { choice: "a", probabilities: { a: 0.9 }, confidence: 0.9 },
				s: { score: 0.5, confidence: 0.7 },
				b: { noul: 0.8 },
			},
			usage: { input_tokens: 1000, output_tokens: 10 },
		});
	}) as unknown as typeof fetch, async () => {
		const result: any = await classify(modelRef, context, { apiKey: "key", headers: { x: "1" } });
		assert.equal(result.stopReason, "stop");
		assert.deepEqual(result.answers.c, { type: "choice", choice: "a", probabilities: { a: 0.9 }, confidence: 0.9 });
		assert.deepEqual(result.answers.s, { type: "score", score: 0.5, confidence: 0.7 });
		assert.deepEqual(result.answers.b, { type: "bool", probability: 0.8 });
		assert.equal(result.usage.input, 1000);
		assert.equal(result.usage.output, 10);
		assert.equal(result.usage.totalTokens, 1010);
		assert.equal(result.usage.cost.input, (1000 * 0.24) / 1e6);
	});

	// No usage and missing answers default to empty objects.
	await withFetch((async () => jsonResponse(200, {})) as unknown as typeof fetch, async () => {
		const result: any = await classify(modelRef, { state: null, questions: { c: { type: "choice" } } }, { apiKey: "key" });
		assert.equal(result.stopReason, "stop");
		assert.equal(result.usage, undefined);
		assert.equal(result.answers.c.confidence, undefined);
	});

	// Images are rejected before calling fetch.
	await withFetch((async () => { throw new Error("should not fetch"); }) as unknown as typeof fetch, async () => {
		const result: any = await classify(modelRef, { ...context, images: ["x"] }, { apiKey: "key" });
		assert.equal(result.stopReason, "error");
		assert.match(result.errorMessage, /accepts text only/);
	});

	// Missing api key.
	await withFetch((async () => { throw new Error("should not fetch"); }) as unknown as typeof fetch, async () => {
		const result: any = await classify(modelRef, context, {});
		assert.match(result.errorMessage, /No OLLAMA_API_KEY/);
	});

	// Non-OK response reports the status and body.
	await withFetch((async () => jsonResponse(500, { error: "bad" })) as unknown as typeof fetch, async () => {
		const result: any = await classify(modelRef, context, { apiKey: "key" });
		assert.equal(result.stopReason, "error");
		assert.match(result.errorMessage, /Ollama System One error \(500\)/);
	});

	// Non-Error throw string.
	await withFetch((async () => { throw "string failure"; }) as unknown as typeof fetch, async () => {
		const result: any = await classify(modelRef, context, { apiKey: "key" });
		assert.equal(result.errorMessage, "string failure");
	});

	// Aborted signal yields stopReason aborted.
	const controller = new AbortController();
	controller.abort();
	await withFetch((async () => { throw new Error("aborted"); }) as unknown as typeof fetch, async () => {
		const result: any = await classify(modelRef, context, { apiKey: "key", signal: controller.signal });
		assert.equal(result.stopReason, "aborted");
	});
});

test("refreshModels appends decision models and falls back when the decision fetch fails", async () => {
	const harness = makePi();
	await register(harness.pi as never);
	const refresh = harness.providers[0]!.config.refreshModels;
	const signal = new AbortController().signal;

	// Fresh stored snapshot: no network at all, fallback decision model is appended.
	const fresh = await refresh({
		allowNetwork: true, force: false, signal,
		stored: { checkedAt: Date.now(), models: [{ id: "beam", provider: "ollama-cloud", api: "openai-completions", baseUrl: "x" }] },
		publish: async () => true,
	});
	assert.deepEqual(fresh.map((m: any) => m.id), ["beam", "clef:27b"]);
	assert.equal(fresh[0].api, "openai-completions");

	// Stale/absent snapshot: refresh the chat catalog, then fetch the live decision list.
	let gets = 0;
	await withFetch((async (url: string, init: any) => {
		if (url.endsWith("/v1/models")) {
			gets++;
			if (gets === 1) return jsonResponse(200, { data: [{ id: "beam" }] });
			return jsonResponse(200, { data: [{ id: "clef:27b" }, { id: "clef-flash:8b" }, { id: "other" }] });
		}
		return jsonResponse(200, SHOW);
	}) as unknown as typeof fetch, async () => {
		const models = await refresh({
			allowNetwork: true, force: true, signal,
			publish: async () => true,
		});
		assert.deepEqual(models.map((m: any) => m.id), ["beam", "clef:27b", "clef-flash:8b"]);
	});

	// Decision list failures fall back to clef:27b.
	for (const bad of [
		async () => jsonResponse(500, {}),
		async () => jsonResponse(200, { data: [] }),
		async () => { throw new Error("down"); },
	]) {
		let call = 0;
		await withFetch((async (url: string) => {
			if (url.endsWith("/v1/models")) {
				call++;
				if (call === 1) return jsonResponse(200, { data: [{ id: "beam" }] });
				return bad();
			}
			return jsonResponse(200, SHOW);
		}) as unknown as typeof fetch, async () => {
			const models = await refresh({ allowNetwork: true, force: true, signal, publish: async () => true });
			assert.deepEqual(models.map((m: any) => m.id), ["beam", "clef:27b"]);
		});
	}
});

test("session_start re-registers the provider and refines decision models in the background", async () => {
	const harness = makePi();
	await register(harness.pi as never);
	const sessionStart = harness.getSessionStart();
	assert.ok(sessionStart);
	const ctx = { signal: new AbortController().signal };

	await withFetch((async () => jsonResponse(200, { data: [{ id: "clef:27b" }, { id: "clef-flash:8b" }] })) as unknown as typeof fetch, async () => {
		await sessionStart!({}, ctx);
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
	assert.equal(harness.providers.length, 3);
	const latest = harness.providers.at(-1)!.config;
	assert.ok(latest.models.some((m: any) => m.id === "clef-flash:8b"));

	// A fallback-only fetch does not trigger the background refinement registration; only
	// the provider registration done by session_start itself is added.
	const before = harness.providers.length;
	await withFetch((async () => jsonResponse(500, {})) as unknown as typeof fetch, async () => {
		await sessionStart!({}, ctx);
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
	assert.equal(harness.providers.length, before + 1);
	assert.ok(!harness.providers.at(-1)!.config.models.some((m: any) => m.id === "clef-flash:8b"));
});
