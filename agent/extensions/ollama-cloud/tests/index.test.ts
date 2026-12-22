import assert from "node:assert/strict";
import { test } from "node:test";
import register from "../index.ts";
import { clearModelDetailsCache } from "../models.ts";

const modelRef = { api: "ollama-system-one", provider: "ollama-cloud", id: "decider:1b", baseUrl: "https://ollama.com/v1/" };
const SHOW_CHAT = { capabilities: ["tools"], model_info: {} };
const SHOW_DECISION_TEXT = { capabilities: ["decision"], model_info: {} };
const SHOW_DECISION_VISION = { capabilities: ["decision", "vision"], model_info: {} };

const showFor = (id: string) => {
	if (id === "vision-decider:2b") return SHOW_DECISION_VISION;
	if (id === "text-decider:3b") return SHOW_DECISION_TEXT;
	if (id === "beam") return SHOW_CHAT;
	return { capabilities: [], model_info: {} };
};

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
	clearModelDetailsCache();
	globalThis.fetch = impl;
	try { await fn(); } finally { globalThis.fetch = original; clearModelDetailsCache(); }
};

const jsonResponse = (status: number, body: unknown) => ({
	ok: status >= 200 && status < 300,
	status,
	json: async () => body,
	text: async () => JSON.stringify(body),
}) as Response;

test("registers the merged provider with chat models and the decision classifier", async () => {
	const harness = makePi();
	await register(harness.pi as never);
	assert.deepEqual(harness.unregistered, ["ollama-cloud-decisions", "ollama-cloud"]);
	assert.equal(harness.providers.length, 1);
	assert.equal(harness.providers[0]?.id, "ollama-cloud");
	const config = harness.providers[0]!.config;
	assert.ok(config.models.some((m: any) => m.id === "beam"));
	assert.equal(typeof config.classifiers["ollama-system-one"].classify, "function");
	assert.equal(typeof config.refreshModels, "function");
});

test("classifyDecision maps answers, images, usage and errors", async () => {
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
				c: { type: "choice", choice: "a", probabilities: { a: 0.9 }, confidence: 0.9 },
				s: { type: "score", score: 0.5, confidence: 0.7 },
				b: { type: "noul", noul: 0.8 },
			},
			usage: { input_tokens: 1000, output_tokens: 10 },
		});
	}) as unknown as typeof fetch, async () => {
		const result: any = await classify({ ...modelRef, cost: { input: 0.24 } }, context, { apiKey: "key", headers: { x: "1" } });
		assert.equal(result.stopReason, "stop");
		assert.deepEqual(result.answers.c, { type: "choice", choice: "a", probabilities: { a: 0.9 }, confidence: 0.9 });
		assert.deepEqual(result.answers.s, { type: "score", score: 0.5, confidence: 0.7 });
		assert.deepEqual(result.answers.b, { type: "bool", probability: 0.8 });
		assert.equal(result.usage.input, 1000);
		assert.equal(result.usage.output, 10);
		assert.equal(result.usage.totalTokens, 1010);
		assert.equal(result.usage.cost.input, (1000 * 0.24) / 1e6);
	});

	// No usage is allowed when answers are present.
	await withFetch((async () => jsonResponse(200, { answers: { c: { type: "choice", choice: "a", probabilities: { a: 1 }, confidence: 1 } } })) as unknown as typeof fetch, async () => {
		const result: any = await classify(modelRef, { state: null, questions: { c: { type: "choice" } } }, { apiKey: "key" });
		assert.equal(result.stopReason, "stop");
		assert.equal(result.usage, undefined);
	});

	// Invalid answers fail instead of producing undefined fields.
	const validChoice = { type: "choice", choice: "a", probabilities: { a: 1 }, confidence: 1 };
	const validScore = { type: "score", score: 0.5, confidence: 0.7 };
	for (const [answers, pattern] of [
		[{}, /did not return an answer for c/],
		[{ c: [] }, /did not return an answer for c/],
		[{ c: { type: "score" } }, /did not return a choice answer for c/],
		[{ c: { type: "choice", choice: "a", probabilities: "no", confidence: 1 } }, /invalid probabilities for c/],
		[{ c: { type: "choice", choice: "a", probabilities: { a: "x" }, confidence: 1 } }, /invalid probability for c\.a/],
		[{ c: { type: "choice", choice: "a", probabilities: { a: 1 }, confidence: "x" } }, /invalid confidence for c/],
		[{ c: validChoice, s: { type: "choice" } }, /did not return a score answer for s/],
		[{ c: validChoice, s: { type: "score", score: "x", confidence: 1 } }, /invalid score for s/],
		[{ c: validChoice, s: validScore, b: { type: "choice" } }, /did not return a bool answer for b/],
		[{ c: validChoice, s: validScore, b: { type: "noul", noul: "x" } }, /invalid probability for b/],
	] as const) {
		await withFetch((async () => jsonResponse(200, { answers })) as unknown as typeof fetch, async () => {
			const result: any = await classify(modelRef, context, { apiKey: "key" });
			assert.equal(result.stopReason, "error");
			assert.match(result.errorMessage, pattern);
		});
	}

	// Images are sent as raw base64 in Ollama's `images` array.
	await withFetch((async (_url: string, init: any) => {
		const sent = JSON.parse(init.body);
		assert.deepEqual(sent.images, ["AAAA", "BBBB"]);
		return jsonResponse(200, { answers: { c: { type: "choice", choice: "a", probabilities: { a: 1 }, confidence: 1 } }, usage: { input_tokens: 2, output_tokens: 0 } });
	}) as unknown as typeof fetch, async () => {
		const result: any = await classify(
			{ ...modelRef, inputLimits: { images: { maxPerRequest: 4 } }, cost: { input: 1 } },
			{ state: "s", questions: { c: { type: "choice" } }, images: [{ data: "AAAA", mimeType: "image/png" }, { data: "BBBB", mimeType: "image/jpeg" }] },
			{ apiKey: "key" },
		);
		assert.equal(result.stopReason, "stop");
		assert.equal(result.usage.cost.input, 2 / 1e6);
	});

	// Ollama cloud limits images to 4 per request and PNG/JPEG/WebP mime types.
	await withFetch((async () => { throw new Error("should not fetch"); }) as unknown as typeof fetch, async () => {
		const many = Array.from({ length: 5 }, () => ({ data: "A", mimeType: "image/png" }));
		const result: any = await classify(modelRef, { ...context, images: many }, { apiKey: "key" });
		assert.match(result.errorMessage, /at most 4 images, got 5/);
		const badType: any = await classify(modelRef, { ...context, images: [{ data: "A", mimeType: "image/gif" }] }, { apiKey: "key" });
		assert.match(badType.errorMessage, /PNG, JPEG, and WebP images, got image\/gif/);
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

test("refreshModels returns stored models and discovers chat and decision models from capabilities", async () => {
	const harness = makePi();
	await register(harness.pi as never);
	const refresh = harness.providers[0]!.config.refreshModels;
	const signal = new AbortController().signal;

	// Fresh stored snapshot: no network at all; chat and decision models are kept.
	const stored = [
		{ id: "beam", provider: "ollama-cloud", api: "openai-completions", baseUrl: "x" },
		{ type: "classifier", id: "vision-decider:2b", provider: "ollama-cloud", api: "ollama-system-one", baseUrl: "x" },
	];
	const fresh = await refresh({
		allowNetwork: true, force: false, signal,
		stored: { checkedAt: Date.now(), models: stored },
		publish: async () => true,
	});
	assert.deepEqual(fresh.map((m: any) => m.id), ["beam", "vision-decider:2b"]);
	assert.equal(fresh[0].api, "openai-completions");
	assert.equal(fresh[1].api, "ollama-system-one");

	// Stale/absent snapshot: fetch the full catalog and split it by /api/show capabilities.
	await withFetch((async (url: string, init: any) => {
		if (url.endsWith("/v1/models")) return jsonResponse(200, { data: [{ id: "beam" }, { id: "vision-decider:2b" }, { id: "text-decider:3b" }, { id: "other" }] });
		return jsonResponse(200, showFor(JSON.parse(init.body).model));
	}) as unknown as typeof fetch, async () => {
		const models = await refresh({
			allowNetwork: true, force: true, signal,
			publish: async () => true,
		});
		assert.deepEqual(models.map((m: any) => m.id), ["beam", "vision-decider:2b", "text-decider:3b"]);
		assert.equal(models[0].api, "openai-completions");
		assert.equal(models[1].type, "classifier");
		assert.deepEqual(models[1].input, ["text", "image"]);
		assert.deepEqual(models[1].inputLimits, { images: { maxPerRequest: 4 } });
		assert.equal(models[2].type, "classifier");
		assert.deepEqual(models[2].input, ["text"]);
		assert.equal(models[2].inputLimits, undefined);
	});
});

test("session_start reuses registry decision models without network", async () => {
	const harness = makePi();
	await register(harness.pi as never);
	const sessionStart = harness.getSessionStart();
	const ctx = {
		signal: new AbortController().signal,
		modelRegistry: {
			getModelsOfType: (type: string, provider: string) => {
				assert.equal(type, "classifier");
				assert.equal(provider, "ollama-cloud");
				return [{ type: "classifier", id: "known-decider", api: "ollama-system-one", input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }];
			},
		},
	};
	await sessionStart!({}, ctx);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(harness.providers.length, 2);
	assert.ok(harness.providers.at(-1)!.config.models.some((m: any) => m.id === "known-decider"));
});

test("session_start re-registers the provider and refines decision models in the background", async () => {
	const harness = makePi();
	await register(harness.pi as never);
	const sessionStart = harness.getSessionStart();
	assert.ok(sessionStart);
	const ctx = { signal: new AbortController().signal };

	await withFetch((async (url: string, init: any) => {
		if (url.endsWith("/v1/models")) return jsonResponse(200, { data: [{ id: "beam" }, { id: "vision-decider:2b" }] });
		return jsonResponse(200, showFor(JSON.parse(init.body).model));
	}) as unknown as typeof fetch, async () => {
		await sessionStart!({}, ctx);
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
	assert.equal(harness.providers.length, 3);
	const latest = harness.providers.at(-1)!.config;
	assert.ok(latest.models.some((m: any) => m.id === "vision-decider:2b" && m.type === "classifier"));

	// A failed decision discovery does not trigger a second registration; only the
	// provider registration done by session_start itself is added.
	const before = harness.providers.length;
	await withFetch((async () => jsonResponse(500, {})) as unknown as typeof fetch, async () => {
		await sessionStart!({}, ctx);
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
	assert.equal(harness.providers.length, before + 1);
	assert.ok(!harness.providers.at(-1)!.config.models.some((m: any) => m.type === "classifier"));
});
