import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const BASE_ENV = { ...process.env };
let importCounter = 0;

/** Load a fresh bundle instance so module-level getBaseUrl is read with current env. */
const loadBundle = async () => {
	importCounter += 1;
	return import("../agentmemory.mjs");
};

const response = (status, body) => ({
	status,
	json: async () => body,
});

const setupEnv = (overrides = {}) => {
	process.env.AGENTMEMORY_URL = "http://127.0.0.1:3111";
	delete process.env.AGENTMEMORY_SECRET;
	process.env.AGENTMEMORY_CREDENTIAL_MODE = "explicit";
	process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR = mkdtempSync(join(tmpdir(), "agentmemory-spool-"));
	process.env.AGENTMEMORY_PROJECT_NAME = "test-project";
	process.env.AGENTMEMORY_TOOL_OBSERVE = "1";
	delete process.env.AGENTMEMORY_CAPTURE_ALLOW;
	delete process.env.AGENTMEMORY_CAPTURE_DENY;
	delete process.env.AGENTMEMORY_CAPTURE_OUTPUT_MAX;
	delete process.env.AGENTMEMORY_PRE_COMPACT_BUDGET;
	delete process.env.AGENTMEMORY_INJECT_CONTEXT;
	process.env.HOME = mkdtempSync(join(tmpdir(), "agentmemory-home-"));
	Object.assign(process.env, overrides);
};

const makePi = (extension) => {
	const commands = new Map();
	const tools = new Map();
	const handlers = new Map();
	const pi = {
		registerCommand: (name, definition) => commands.set(name, definition),
		registerTool: (definition) => tools.set(definition.name, definition),
		on: (name, handler) => handlers.set(name, handler),
	};
	extension(pi);
	return { pi, commands, tools, handlers };
};

const makeCtx = () => {
	const statuses = [];
	const notifications = [];
	return {
		ctx: {
			mode: "tui",
			cwd: "/tmp/project",
			ui: {
				setStatus: (key, value) => statuses.push([key, value]),
				notify: (message, level) => notifications.push([message, level]),
			},
			sessionManager: { getSessionId: () => "session-1" },
		},
		statuses,
		notifications,
	};
};

const calls = [];
const mockFetch = (handler) => {
	calls.length = 0;
	globalThis.fetch = async (url, init) => {
		calls.push({ url: String(url), init });
		return handler(String(url), init);
	};
};

test.afterEach(() => {
	Object.keys(process.env).forEach((key) => {
		if (!(key in BASE_ENV)) delete process.env[key];
	});
	Object.assign(process.env, BASE_ENV);
});

test("registering exposes the command and tools", async () => {
	setupEnv();
	mockFetch(async () => response(200, {}));
	const { default: extension } = await loadBundle();
	const { commands, tools } = makePi(extension);
	assert.ok(commands.has("agentmemory-status"));
	assert.deepEqual([...tools.keys()].sort(), ["memory_get_lesson", "memory_health", "memory_save", "memory_search"]);
	for (const tool of tools.values()) {
		assert.equal(typeof tool.execute, "function");
		assert.ok(tool.parameters);
	}
});

test("guardPlaintextBearerAuth refuses remote plaintext with a secret", async () => {
	setupEnv({
		AGENTMEMORY_URL: "http://example.com:3111",
		AGENTMEMORY_SECRET: "supersecret",
		AGENTMEMORY_CREDENTIAL_MODE: "env",
	});
	const { default: extension } = await loadBundle();
	assert.throws(() => makePi(extension), /refusing to send AGENTMEMORY_SECRET over remote HTTP/);
});

test("memory health and search tools handle ok, failures and formatted results", async () => {
	setupEnv();
	mockFetch(async (url) => {
		if (url.endsWith("/agentmemory/health")) return response(200, { status: "ok", version: "1.2.3" });
		if (url.endsWith("/agentmemory/smart-search")) {
			return response(200, {
				results: [
					{ observation: { title: "Title", narrative: "Narrative", type: "fact" }, combinedScore: 0.9123 },
					{ title: "Plain", score: 0.5, narrative: "" },
					{ observation: { title: "  ", type: "" } },
				],
				lessons: [{ content: "Lesson text", lessonId: "l1" }],
			});
		}
		if (url.endsWith("/agentmemory/remember")) return response(200, { saved: true });
		if (url.endsWith("/agentmemory/lessons/get")) {
			const body = JSON.parse(calls.at(-1).init.body);
			if (body.lessonId === "missing") return response(404, {});
			if (body.lessonId === "down") return response(500, {});
			if (body.lessonId === "empty") return response(200, { lesson: {} });
			return response(200, { lesson: { content: "Full lesson content" } });
		}
		return response(404, {});
	});
	const { default: extension } = await loadBundle();
	const { tools } = makePi(extension);

	const health = await tools.get("memory_health").execute();
	assert.match(health.content[0].text, /status: ok/);
	assert.match(health.content[0].text, /v1\.2\.3/);

	const search = await tools.get("memory_search").execute("call-1", { query: "q", limit: 2 });
	assert.match(search.content[0].text, /Title \(fact\) \[score=0\.912\]/);
	assert.match(search.content[0].text, /Lessons Learned/);
	assert.match(search.content[0].text, /Lesson text/);
	assert.equal(search.details.results.length, 2);
	assert.equal(search.details.lessons.length, 1);

	const defaultSearch = await tools.get("memory_search").execute("call-2", { query: "q" });
	assert.equal(defaultSearch.details.results.length, 3);

	const lesson = await tools.get("memory_get_lesson").execute("call-3", { lessonId: "l1" });
	assert.equal(lesson.content[0].text, "Full lesson content");
	const missing = await tools.get("memory_get_lesson").execute("call-4", { lessonId: "missing" });
	assert.match(missing.content[0].text, /No lesson missing in project test-project/);
	const down = await tools.get("memory_get_lesson").execute("call-5", { lessonId: "down" });
	assert.match(down.content[0].text, /HTTP 500/);
	const emptyLesson = await tools.get("memory_get_lesson").execute("call-6", { lessonId: "empty" });
	assert.match(emptyLesson.content[0].text, /Could not retrieve lesson empty: HTTP 200/);

	const saved = await tools.get("memory_save").execute("call-7", { content: "fact" });
	assert.match(saved.content[0].text, /Saved memory \(fact\)/);
	const savedTyped = await tools.get("memory_save").execute("call-8", { content: "fact", type: "preference" });
	assert.match(savedTyped.content[0].text, /Saved memory \(preference\)/);

	// Server unreachable: every tool reports its failure text.
	mockFetch(async () => response(500, {}));
	const failedSearch = await tools.get("memory_search").execute("c", { query: "q" });
	assert.match(failedSearch.content[0].text, /Failed to search/);
	const failedSave = await tools.get("memory_save").execute("c", { content: "x" });
	assert.match(failedSave.content[0].text, /Failed to save/);
	const failedLesson = await tools.get("memory_get_lesson").execute("c", { lessonId: "x" });
	assert.match(failedLesson.content[0].text, /HTTP 500/);
	const failedHealth = await tools.get("memory_health").execute();
	assert.match(failedHealth.content[0].text, /unreachable/);

	// Network exception maps to status 0 with no body.
	globalThis.fetch = async () => { throw new Error("offline"); };
	const offlineLesson = await tools.get("memory_get_lesson").execute("c", { lessonId: "x" });
	assert.match(offlineLesson.content[0].text, /no response from agentmemory/);
	const offlineHealth = await tools.get("memory_health").execute();
	assert.match(offlineHealth.content[0].text, /unreachable/);
});

test("agentmemory-status command reports queue and server state", async () => {
	setupEnv();
	mockFetch(async (url) => {
		if (url.endsWith("/agentmemory/health")) return response(200, { status: "healthy", version: "9" });
		if (url.endsWith("/agentmemory/observe")) return response(200, {});
		return response(404, {});
	});
	const { default: extension } = await loadBundle();
	const { commands } = makePi(extension);
	const { ctx, notifications } = makeCtx();
	await commands.get("agentmemory-status").handler("", ctx);
	assert.match(notifications[0][0], /Capture queue: 0 pending/);
	assert.equal(notifications[0][1], "info");
	assert.match(notifications[1][0], /agentmemory healthy v9/);

	// Dropped/rejected stats flip the level to warning; unreachable server warns.
	globalThis.fetch = async () => response(500, {});
	await commands.get("agentmemory-status").handler("", ctx);
	assert.match(notifications.at(-1)[0], /unreachable/);
	assert.equal(notifications.at(-1)[1], "warning");
});

test("session_start and session_shutdown track health and session endpoints", async () => {
	setupEnv();
	mockFetch(async (url) => {
		if (url.endsWith("/agentmemory/health")) return response(200, { status: "degraded" });
		return response(200, {});
	});
	const { default: extension } = await loadBundle();
	const { handlers } = makePi(extension);
	const { ctx, statuses } = makeCtx();

	await handlers.get("session_start")({}, ctx);
	assert.deepEqual(statuses.at(-1), ["agentmemory", "🧠 agentmemory"]);
	assert.ok(calls.some((c) => c.url.endsWith("/agentmemory/session/start")));

	await handlers.get("session_shutdown")({ reason: "exit" }, ctx);
	assert.ok(calls.some((c) => c.url.endsWith("/agentmemory/session/end")));

	// reload skips session/end.
	mockFetch(async (url) => url.endsWith("/agentmemory/health") ? response(200, { status: "ok" }) : response(200, {}));
	await handlers.get("session_start")({}, ctx);
	mockFetch(async () => response(200, {}));
	await handlers.get("session_shutdown")({ reason: "reload" }, ctx);
	assert.equal(calls.filter((c) => c.url.endsWith("/session/end")).length, 0);

	// Unhealthy server paints "off" and skips session/start.
	mockFetch(async (url) => url.endsWith("/agentmemory/health") ? response(503, {}) : response(200, {}));
	await handlers.get("session_start")({}, ctx);
	assert.deepEqual(statuses.at(-1), ["agentmemory", "🧠 agentmemory off"]);
	assert.equal(calls.filter((c) => c.url.endsWith("/session/start")).length, 0);
	await handlers.get("session_shutdown")({ reason: "exit" }, ctx);

	// Missing ui must not throw.
	const bareCtx = { sessionManager: { getSessionId: () => "s" }, cwd: "/tmp/project" };
	await handlers.get("session_start")({}, bareCtx);
	await handlers.get("session_shutdown")({ reason: "exit" }, bareCtx);
});

const wait = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

test("before_agent_start injects guidance and recall, and skips empty prompts", async () => {
	setupEnv();
	mockFetch(async (url, init) => {
		if (url.endsWith("/agentmemory/smart-search")) return response(200, {
			results: [{ observation: { title: "Decision", narrative: "Use X", type: "decision" }, combinedScore: 0.8 }],
			lessons: [{ content: "Know this", lessonId: "l9" }],
		});
		if (url.endsWith("/agentmemory/observe")) return response(200, {});
		return response(404, {});
	});
	const { default: extension } = await loadBundle();
	const { handlers } = makePi(extension);
	const { ctx } = makeCtx();
	await handlers.get("session_start")({}, ctx);

	const result = await handlers.get("before_agent_start")({ prompt: "  what did we decide?  ", systemPrompt: "base" }, ctx);
	assert.match(result.systemPrompt, /^base\n\nUse memory_search/);
	assert.match(result.message.content, /Reference data from agentmemory/);
	assert.match(result.message.content, /Decision \(decision\) \[score=0\.800\]/);
	assert.match(result.message.content, /Know this/);
	assert.equal(result.message.display, false);
	assert.equal(result.message.customType, "agentmemory-recall");

	// Empty prompt returns undefined before any request.
	mockFetch(async () => response(200, {}));
	const empty = await handlers.get("before_agent_start")({ prompt: "   " }, ctx);
	assert.equal(empty, undefined);
	// Missing prompt key also treated as empty.
	const missing = await handlers.get("before_agent_start")({}, ctx);
	assert.equal(missing, undefined);

	// A failing search still returns guidance without recall.
	globalThis.fetch = async () => response(500, {});
	const noRecall = await handlers.get("before_agent_start")({ prompt: "hello" }, ctx);
	assert.ok(noRecall.systemPrompt);
	assert.equal(noRecall.message, undefined);
	await handlers.get("session_shutdown")({ reason: "exit" }, ctx);
});

test("tool_result capture filters tools, truncates output and observes errors", async () => {
	setupEnv();
	const observed = [];
	mockFetch(async (url, init) => {
		if (url.endsWith("/agentmemory/observe")) {
			observed.push(JSON.parse(init.body));
			return response(200, {});
		}
		return response(200, {});
	});
	const { default: extension } = await loadBundle();
	const { handlers } = makePi(extension);
	const { ctx } = makeCtx();
	await handlers.get("session_start")({}, ctx);
	observed.length = 0;

	// Denied default pattern memory_* is skipped.
	handlers.get("tool_result")({ toolName: "memory_search", content: [], isError: false });
	await wait();
	assert.equal(observed.length, 0);

	// Allowed tool captured; image data removed from output.
	handlers.get("tool_result")({
		toolName: "bash",
		toolCallId: "call-a",
		input: { command: "echo token=secret12345678901234567890" },
		content: [{ type: "text", text: "hello\ndata:image/png;base64,AAAA" }],
		isError: false,
	});
	await wait();
	assert.equal(observed.length, 1);
	assert.equal(observed[0].data.tool_name, "bash");
	assert.match(observed[0].data.tool_output, /\[image data\]/);
	assert.match(observed[0].data.tool_input, /\[REDACTED_SECRET\]/);

	// Error results report post_tool_failure.
	handlers.get("tool_result")({ toolName: "bash", content: [], isError: true });
	await wait();
	assert.equal(observed[1].data.is_error, true);

	// AGENTMEMORY_TOOL_OBSERVE=0 disables capture entirely.
	process.env.AGENTMEMORY_TOOL_OBSERVE = "0";
	handlers.get("tool_result")({ toolName: "bash", content: [], isError: false });
	await wait();
	assert.equal(observed.length, 2);
	process.env.AGENTMEMORY_TOOL_OBSERVE = "1";

	// AGENTMEMORY_CAPTURE_ALLOW restricts to matching bare names; deny adds patterns.
	process.env.AGENTMEMORY_CAPTURE_ALLOW = "read, mcp__server__write*";
	handlers.get("tool_result")({ toolName: "bash", content: [] });
	handlers.get("tool_result")({ toolName: "read", content: [] });
	handlers.get("tool_result")({ toolName: "mcp__server__write_file", content: [] });
	await wait();
	assert.equal(observed.length, 4);
	delete process.env.AGENTMEMORY_CAPTURE_ALLOW;

	process.env.AGENTMEMORY_CAPTURE_DENY = "read";
	handlers.get("tool_result")({ toolName: "read", content: [] });
	handlers.get("tool_result")({ toolName: "edit", content: [] });
	await wait();
	assert.equal(observed.length, 5);
	delete process.env.AGENTMEMORY_CAPTURE_DENY;

	// Output truncation respects AGENTMEMORY_CAPTURE_OUTPUT_MAX.
	process.env.AGENTMEMORY_CAPTURE_OUTPUT_MAX = "20";
	handlers.get("tool_result")({ toolName: "bash", content: "x".repeat(100) });
	await wait();
	assert.ok(observed.at(-1).data.tool_output.endsWith("[...truncated]"));
	delete process.env.AGENTMEMORY_CAPTURE_OUTPUT_MAX;

	// Empty tool names are captured (shouldCaptureTool returns true).
	handlers.get("tool_result")({ toolName: "  ", content: [] });
	await wait();
	assert.equal(observed.length, 7);

	await handlers.get("session_shutdown")({ reason: "exit" }, ctx);
});

test("tool_call stashes files only for read/write/edit when inject context is on", async () => {
	setupEnv({ AGENTMEMORY_INJECT_CONTEXT: "1" });
	mockFetch(async (url) => {
		if (url.endsWith("/agentmemory/enrich")) return response(200, { context: "enriched context" });
		return response(200, {});
	});
	const { default: extension } = await loadBundle();
	const { handlers } = makePi(extension);
	const { ctx } = makeCtx();
	await handlers.get("session_start")({}, ctx);

	// Ignored when env off.
	process.env.AGENTMEMORY_INJECT_CONTEXT = "0";
	handlers.get("tool_call")({ toolName: "read", input: { path: "/a" } });
	handlers.get("tool_call")({ toolName: "write", input: { file_path: "/b" } });
	process.env.AGENTMEMORY_INJECT_CONTEXT = "1";
	handlers.get("tool_call")({ toolName: "bash", input: { path: "/ignored" } });
	handlers.get("tool_call")({ toolName: "read", input: { path: "/a" } });
	handlers.get("tool_call")({ toolName: "write", input: { file_path: "/b" } });
	handlers.get("tool_call")({ toolName: "edit", input: { path: 5 } });
	// Cap at 20 files.
	for (let i = 0; i < 25; i += 1) handlers.get("tool_call")({ toolName: "read", input: { path: `/f${i}` } });

	const result = await handlers.get("context")({ messages: [{ role: "user", content: "hi" }] }, ctx);
	assert.equal(result.messages.length, 2);
	assert.equal(result.messages[1].customType, "agentmemory-context");
	assert.match(result.messages[1].content, /enriched context/);
	assert.equal(result.messages[1].display, false);
	// Second call has no stashed files, so no injection.
	const second = await handlers.get("context")({ messages: [] }, ctx);
	assert.equal(second, undefined);
	await handlers.get("session_shutdown")({ reason: "exit" }, ctx);
});

test("context hook fetches pre-compact context after session_compact with budget controls", async () => {
	setupEnv();
	const contextBodies = [];
	mockFetch(async (url, init) => {
		if (url.endsWith("/agentmemory/context")) {
			contextBodies.push(JSON.parse(init.body));
			return response(200, { context: "compacted summary" });
		}
		return response(200, {});
	});
	const { default: extension } = await loadBundle();
	const { handlers } = makePi(extension);
	const { ctx } = makeCtx();
	await handlers.get("session_start")({}, ctx);
	handlers.get("session_compact")({}, ctx);
	const first = await handlers.get("context")({ messages: [] }, ctx);
	assert.match(first.messages[0].content, /compacted summary/);
	assert.equal(contextBodies[0].budget, 1500);

	// Budget 0 disables context retrieval.
	process.env.AGENTMEMORY_PRE_COMPACT_BUDGET = "0";
	handlers.get("session_compact")({}, ctx);
	const second = await handlers.get("context")({ messages: [] }, ctx);
	assert.equal(second, undefined);

	// Custom budget is parsed; invalid budget falls back to 1500.
	process.env.AGENTMEMORY_PRE_COMPACT_BUDGET = "250";
	handlers.get("session_compact")({}, ctx);
	await handlers.get("context")({ messages: [] }, ctx);
	assert.equal(contextBodies.at(-1).budget, 250);
	process.env.AGENTMEMORY_PRE_COMPACT_BUDGET = "abc";
	handlers.get("session_compact")({}, ctx);
	await handlers.get("context")({ messages: [] }, ctx);
	assert.equal(contextBodies.at(-1).budget, 1500);
	await handlers.get("session_shutdown")({ reason: "exit" }, ctx);
});

test("agent_end observes the conversation turn and skips empty prompts or replies", async () => {
	setupEnv();
	const observed = [];
	mockFetch(async (url, init) => {
		if (url.endsWith("/agentmemory/observe")) {
			observed.push(JSON.parse(init.body));
			return response(200, {});
		}
		return response(200, {});
	});
	const { default: extension } = await loadBundle();
	const { handlers } = makePi(extension);
	const { ctx } = makeCtx();
	await handlers.get("session_start")({}, ctx);

	// No prompt yet: ignored.
	handlers.get("agent_end")({ messages: [{ role: "assistant", content: "hi" }] });
	// With prompt but no assistant text: ignored.
	await handlers.get("before_agent_start")({ prompt: "question" }, ctx);
	await wait();
	observed.length = 0;
	handlers.get("agent_end")({ messages: [{ role: "user", content: "x" }] });
	await wait();
	assert.equal(observed.length, 0);
	// String content and array content both read.
	handlers.get("agent_end")({ messages: [
		{ role: "assistant", content: "plain reply" },
		{ role: "user", content: [{ type: "text", text: "ignored" }] },
	] });
	await wait();
	assert.equal(observed.length, 1);
	assert.equal(observed[0].data.tool_name, "conversation");
	assert.match(observed[0].data.tool_output, /plain reply/);

	await handlers.get("before_agent_start")({ prompt: "second" }, ctx);
	await wait();
	observed.length = 0;
	handlers.get("agent_end")({ messages: [{ role: "assistant", content: [{ type: "text", text: "structured" }] }] });
	await wait();
	assert.match(observed[0].data.tool_output, /structured/);
	await handlers.get("session_shutdown")({ reason: "exit" }, ctx);
});
