import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";

const BASE_ENV = { ...process.env };
let counter = 0;
const loadBundle = async () => {
	counter += 1;
	return import("../agentmemory.mjs");
};
const wait = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));
const response = (status, body) => ({ status, json: async () => body });
let calls = [];
const mockFetch = (handler) => {
	calls = [];
	globalThis.fetch = async (url, init) => {
		calls.push({ url: String(url), init });
		return handler(String(url), init);
	};
};

const setupEnv = (overrides = {}) => {
	process.env.AGENTMEMORY_URL = "http://127.0.0.1:3111";
	delete process.env.AGENTMEMORY_SECRET;
	process.env.AGENTMEMORY_CREDENTIAL_MODE = "explicit";
	process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR = mkdtempSync(join(tmpdir(), "agentmemory-edge-"));
	process.env.AGENTMEMORY_PROJECT_NAME = "proj";
	delete process.env.AGENTMEMORY_TOOL_OBSERVE;
	delete process.env.AGENTMEMORY_CAPTURE_ALLOW;
	delete process.env.AGENTMEMORY_CAPTURE_DENY;
	delete process.env.AGENTMEMORY_CAPTURE_OUTPUT_MAX;
	delete process.env.AGENTMEMORY_CAPTURE_SPOOL;
	delete process.env.AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES;
	delete process.env.AGENTMEMORY_CAPTURE_SPOOL_MAX_AGE_HOURS;
	delete process.env.AGENTMEMORY_INJECT_CONTEXT;
	delete process.env.AGENTMEMORY_PRE_COMPACT_BUDGET;
	delete process.env.AGENTMEMORY_DATA_DIR;
	delete process.env.XDG_DATA_HOME;
	process.env.HOME = mkdtempSync(join(tmpdir(), "agentmemory-edge-home-"));
	Object.assign(process.env, overrides);
};

const makePi = (extension) => {
	const commands = new Map();
	const tools = new Map();
	const handlers = new Map();
	extension({
		registerCommand: (name, definition) => commands.set(name, definition),
		registerTool: (definition) => tools.set(definition.name, definition),
		on: (name, handler) => handlers.set(name, handler),
	});
	return { commands, tools, handlers };
};

const makeCtx = (cwd = "/tmp/project") => {
	const statuses = [];
	const notifications = [];
	return {
		statuses,
		notifications,
		ctx: {
			mode: "tui",
			cwd,
			ui: {
				setStatus: (key, value) => statuses.push([key, value]),
				notify: (message, level) => notifications.push([message, level]),
			},
			sessionManager: { getSessionId: () => "s1" },
		},
	};
};

test.afterEach(() => {
	Object.keys(process.env).forEach((key) => {
		if (!(key in BASE_ENV)) delete process.env[key];
	});
	Object.assign(process.env, BASE_ENV);
});

test("duplicate scrubbed keys are renamed and object truncation is not reached through hooks", async () => {
	setupEnv({ AGENTMEMORY_CAPTURE_OUTPUT_MAX: "1000000" });
	const bodies = [];
	mockFetch(async (url, init) => {
		if (url.endsWith("/agentmemory/observe")) {
			bodies.push(JSON.parse(init.body));
		}
		return response(200, {});
	});
	const { default: extension } = await loadBundle();
	const { handlers } = makePi(extension);
	const { ctx } = makeCtx();
	await handlers.get("session_start")({}, ctx);
	handlers.get("tool_result")({
		toolName: "bash",
		toolCallId: "dup-keys",
		input: {
			"password=aaaaaaaaaaaaaaaaaaaaaa": "v1",
			"password=bbbbbbbbbbbbbbbbbbbbbb": "v2",
			"[REDACTED_SECRET]_2": "v3",
		},
		content: "ok",
	});
	await wait();
	await handlers.get("session_shutdown")({ reason: "reload" }, ctx);
	const toolBody = bodies.find((body) => body.data?.tool_name === "bash");
	assert.ok(toolBody);
	const toolInput = toolBody.data.tool_input;
	assert.match(toolInput, /\[REDACTED_SECRET\]_3/);
	assert.doesNotMatch(toolInput, /aaaaaaaaaaaaaaaaaaaaaa/);
});

test("fresh lock forces withLock to wait, and append still writes unlocked", async () => {
	setupEnv();
	mockFetch(async () => response(500, {}));
	const { default: extension } = await loadBundle();
	const { handlers } = makePi(extension);
	const { ctx } = makeCtx();
	await handlers.get("session_start")({}, ctx);
	const dir = process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR;
	// Fresh lock file blocks tryLock until the wait window expires.
	writeFileSync(join(dir, "local-3111.lock"), String(process.pid));
	const started = Date.now();
	handlers.get("tool_result")({ toolName: "bash", toolCallId: "fresh-lock", content: "x" });
	await wait(650);
	assert.ok(Date.now() - started >= 450);
	assert.ok(existsSync(join(dir, "local-3111.jsonl")));
	await handlers.get("session_shutdown")({ reason: "reload" }, ctx);
});

test("oversized spool file prunes expired records and reports full", async () => {
	setupEnv({ AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES: "65536" });
	mockFetch(async () => response(500, {}));
	const { default: extension } = await loadBundle();
	const { handlers, commands } = makePi(extension);
	const { ctx, notifications } = makeCtx();
	await handlers.get("session_start")({}, ctx);
	const dir = process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR;
	const old = new Date(Date.now() - 400 * 36e5).toISOString();
	const now = new Date().toISOString();
	const record = (eventId, spooledAt, bodySize) => ({
		v: 1,
		eventId,
		spooledAt,
		reason: "test",
		attempts: 0,
		body: { eventId, data: { blob: "x".repeat(bodySize) } },
	});
	const lines = [
		JSON.stringify(record("exp-1", old, 10)),
		JSON.stringify(record("exp-2", old, 10)),
		JSON.stringify(record("huge-live", now, 70_000)),
	];
	writeFileSync(join(dir, "local-3111.jsonl"), lines.join("\n") + "\n");
	handlers.get("tool_result")({ toolName: "bash", toolCallId: "full-trigger", content: "y" });
	await wait(80);
	const stats = JSON.parse(readFileSync(join(dir, "local-3111.stats.json"), "utf8"));
	assert.ok(stats.expired >= 2, JSON.stringify(stats));
	assert.equal(stats.lastDropReason, "full");
	assert.ok(stats.dropped >= 1);
	await commands.get("agentmemory-status").handler("", ctx);
	assert.match(notifications.at(-2)[0], /dropped/);
	await handlers.get("session_shutdown")({ reason: "reload" }, ctx);
});

test("sent files are evicted oldest-first when the spool needs room", async () => {
	setupEnv({ AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES: "65536" });
	mockFetch(async () => response(500, {}));
	const { default: extension } = await loadBundle();
	const { handlers } = makePi(extension);
	const { ctx } = makeCtx();
	await handlers.get("session_start")({}, ctx);
	const dir = process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR;
	const now = Date.now();
	const sentRecord = (eventId, size) => `${JSON.stringify({
		v: 1, eventId, spooledAt: new Date(now).toISOString(), reason: "sent", attempts: 0, body: { eventId, data: { blob: "s".repeat(size) } },
	})}\n`;
	// Two sent segments: the first (older dueAt) is 40 KiB, the second 25 KiB.
	writeFileSync(join(dir, `local-3111.sent-BOOTAAAA1111-${now + 1000}.jsonl`), sentRecord("s1", 40_000));
	writeFileSync(join(dir, `local-3111.sent-BOOTBBBB2222-${now + 2000}.jsonl`), sentRecord("s2", 25_000));
	// Live spool near the limit.
	writeFileSync(join(dir, "local-3111.jsonl"), sentRecord("live", 1_000));
	handlers.get("tool_result")({ toolName: "bash", toolCallId: "evict", content: "x" });
	await wait(80);
	const remaining = readdirSync(dir).filter((file) => file.includes(".sent-"));
	assert.equal(remaining.length, 1);
	assert.match(remaining[0], /BOOTBBBB2222/);
	await handlers.get("session_shutdown")({ reason: "reload" }, ctx);
});

test("a spool dir that is a file degrades cleanly for append and retainSent", async () => {
	setupEnv();
	const filePath = join(mkdtempSync(join(tmpdir(), "agentmemory-notdir-")), "spool-file");
	writeFileSync(filePath, "not a dir");
	process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR = filePath;
	// Append failure caught -> dropped error.
	mockFetch(async (url) => url.endsWith("/agentmemory/observe") ? response(500, {}) : response(200, {}));
	let { default: extension } = await loadBundle();
	let { handlers, commands } = makePi(extension);
	let { ctx, notifications } = makeCtx();
	await handlers.get("session_start")({}, ctx);
	handlers.get("tool_result")({ toolName: "bash", toolCallId: "err-1", content: "x" });
	await wait(80);
	await commands.get("agentmemory-status").handler("", ctx);
	assert.match(notifications.at(-2)[0], /Capture could not be queued/);
	await handlers.get("session_shutdown")({ reason: "reload" }, ctx);

	// retainSent failure caught -> false (delivery still reports delivered).
	mockFetch(async (url) => url.endsWith("/agentmemory/observe")
		? response(200, { bootId: "BOOT12345678", durableAfterMs: 1000 })
		: response(200, {}));
	({ default: extension } = await loadBundle());
	({ handlers } = makePi(extension));
	({ ctx } = makeCtx());
	await handlers.get("session_start")({}, ctx);
	handlers.get("tool_result")({ toolName: "bash", toolCallId: "retain-fail", content: "x" });
	await wait(80);
	await handlers.get("session_shutdown")({ reason: "reload" }, ctx);
});

test("reconcileSent releases a matching boot segment whose due time passed", async () => {
	setupEnv();
	const dir = process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR;
	const now = Date.now();
	const sentFile = join(dir, `local-3111.sent-BOOT12345678-${now - 5000}.jsonl`);
	writeFileSync(sentFile, `${JSON.stringify({
		v: 1, eventId: "old-sent", spooledAt: new Date(now).toISOString(), reason: "sent", attempts: 0, body: { eventId: "old-sent", data: {} },
	})}\n`);
	mockFetch(async (url) => url.endsWith("/agentmemory/observe")
		? response(200, { bootId: "BOOT12345678", durableAfterMs: 0 })
		: response(200, {}));
	const { default: extension } = await loadBundle();
	const { handlers } = makePi(extension);
	const { ctx } = makeCtx();
	await handlers.get("session_start")({}, ctx);
	handlers.get("tool_result")({ toolName: "bash", toolCallId: "release-1", content: "x" });
	await wait(60);
	assert.equal(existsSync(sentFile), false);
	await handlers.get("session_shutdown")({ reason: "reload" }, ctx);
});

test("drain requeues unlocked when a fresh spool lock cannot be taken", async () => {
	setupEnv();
	mockFetch(async (url) => url.endsWith("/agentmemory/observe") ? response(500, {}) : response(200, {}));
	const { default: extension } = await loadBundle();
	const { handlers, commands } = makePi(extension);
	const { ctx } = makeCtx();
	await handlers.get("session_start")({}, ctx);
	const dir = process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR;
	writeFileSync(join(dir, "local-3111.lock"), String(process.pid));
	const orphan = join(dir, "local-3111.draining-1-1.jsonl");
	writeFileSync(orphan, `${JSON.stringify({
		v: 1, eventId: "orphan-1", spooledAt: new Date().toISOString(), reason: "test", attempts: 0,
		body: { eventId: "orphan-1", data: {} },
	})}\n`);
	const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
	utimesSync(orphan, old, old);
	await commands.get("agentmemory-status").handler("", ctx);
	assert.ok(readdirSync(dir).some((file) => file.includes("-requeue.jsonl")));
	await handlers.get("session_shutdown")({ reason: "reload" }, ctx);
});

test("missing ~/.agentmemory files and invalid URLs are tolerated", async () => {
	// No AGENTMEMORY_URL, no .agentmemory directory: file reads fail softly and default URL is used.
	setupEnv();
	delete process.env.AGENTMEMORY_URL;
	delete process.env.AGENTMEMORY_CREDENTIAL_MODE;
	delete process.env.AGENTMEMORY_SECRET;
	mockFetch(async () => response(200, {}));
	let { default: extension } = await loadBundle();
	let { tools } = makePi(extension);
	await tools.get("memory_save").execute("c", { content: "x" });
	assert.ok(calls.at(-1).url.startsWith("http://localhost:3111/"));
	assert.equal(calls.at(-1).init.headers.Authorization, undefined);

	// Invalid base URL with a secret: plaintext guard treats it as unsafe-but-not-throwing.
	setupEnv({
		AGENTMEMORY_URL: "http://[::1",
		AGENTMEMORY_SECRET: "s",
		AGENTMEMORY_CREDENTIAL_MODE: "env",
	});
	extension = (await loadBundle()).default;
	const { tools: tools2 } = makePi(extension);
	assert.ok(tools2.get("memory_health"));
});

test("project name resolves from git worktrees and caches lookups", async () => {
	setupEnv();
	delete process.env.AGENTMEMORY_PROJECT_NAME;
	const repo = mkdtempSync(join(tmpdir(), "agentmemory-gitrepo-"));
	execFileSync("git", ["init", "-q", repo]);
	execFileSync("git", ["-C", repo, "config", "user.email", "t@example.com"]);
	execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
	writeFileSync(join(repo, "file.txt"), "one\n");
	execFileSync("git", ["-C", repo, "add", "."]);
	execFileSync("git", ["-C", repo, "commit", "-q", "-m", "init"]);
	const worktree = join(mkdtempSync(join(tmpdir(), "agentmemory-worktree-")), "wt");
	execFileSync("git", ["-C", repo, "worktree", "add", "-q", "-b", "wt-branch", worktree]);
	const bodies = [];
	mockFetch(async (url, init) => {
		if (url.endsWith("/agentmemory/observe")) bodies.push(JSON.parse(init.body));
		return response(200, {});
	});
	const { default: extension } = await loadBundle();
	const { handlers } = makePi(extension);
	const { ctx } = makeCtx(worktree);
	await handlers.get("session_start")({}, ctx);
	handlers.get("tool_result")({ toolName: "bash", toolCallId: "wt-1", content: "x" });
	await wait(60);
	// A second lookup of the same dir hits the project cache.
	await handlers.get("before_agent_start")({ prompt: "hi" }, ctx);
	await wait(40);
	const observed = bodies.find((body) => body.data?.tool_name === "bash");
	assert.ok(observed);
	assert.equal(observed.project, basename(repo));
	await handlers.get("session_shutdown")({ reason: "reload" }, ctx);

	// A plain non-git directory falls back to its basename and is cached.
	setupEnv();
	delete process.env.AGENTMEMORY_PROJECT_NAME;
	const plain = mkdtempSync(join(tmpdir(), "agentmemory-plain-"));
	const plainBodies = [];
	mockFetch(async (url, init) => {
		if (url.endsWith("/agentmemory/observe")) plainBodies.push(JSON.parse(init.body));
		return response(200, {});
	});
	const second = (await loadBundle()).default;
	const secondHandlers = makePi(second);
	const { ctx: plainCtx } = makeCtx(plain);
	await secondHandlers.handlers.get("session_start")({}, plainCtx);
	secondHandlers.handlers.get("tool_result")({ toolName: "bash", toolCallId: "plain-1", content: "x" });
	await wait(50);
	await secondHandlers.handlers.get("before_agent_start")({ prompt: "hi" }, plainCtx);
	await wait(40);
	const plainObserved = plainBodies.find((body) => body.data?.tool_name === "bash");
	assert.equal(plainObserved.project, basename(plain));
	await secondHandlers.handlers.get("session_shutdown")({ reason: "reload" }, plainCtx);
});

test("getText ignores non-text content blocks in mixed arrays", async () => {
	setupEnv();
	mockFetch(async (url) => url.endsWith("/agentmemory/health") ? response(200, { status: "ok" }) : response(200, {}));
	const { default: extension } = await loadBundle();
	const { handlers } = makePi(extension);
	const { ctx } = makeCtx();
	await handlers.get("session_start")({}, ctx);
	await handlers.get("before_agent_start")({ prompt: "q" }, ctx);
	await wait(30);
	handlers.get("agent_end")({
		messages: [{
			role: "assistant",
			content: [{ type: "image", data: "x" }, null, { type: "text", text: "mixed" }],
		}],
	});
	await wait(40);
	await handlers.get("session_shutdown")({ reason: "reload" }, ctx);
});

test("data dir relative and bare-tilde values resolve", async () => {
	setupEnv();
	delete process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR;
	const cwdBefore = process.cwd();
	const home = process.env.HOME;
	try {
		const work = mkdtempSync(join(tmpdir(), "agentmemory-relwork-"));
		process.chdir(work);
		process.env.AGENTMEMORY_DATA_DIR = "relative-data";
		mockFetch(async () => response(500, {}));
		let { default: extension } = await loadBundle();
		let { handlers } = makePi(extension);
		let { ctx } = makeCtx();
		await handlers.get("session_start")({}, ctx);
		handlers.get("tool_result")({ toolName: "bash", toolCallId: "rel", content: "x" });
		await wait(50);
		assert.ok(existsSync(join(work, "relative-data", "capture-spool")));
		await handlers.get("session_shutdown")({ reason: "reload" }, ctx);

		process.env.AGENTMEMORY_DATA_DIR = "~";
		({ default: extension } = await loadBundle());
		({ handlers } = makePi(extension));
		({ ctx } = makeCtx());
		mockFetch(async () => response(500, {}));
		await handlers.get("session_start")({}, ctx);
		handlers.get("tool_result")({ toolName: "bash", toolCallId: "tilde", content: "x" });
		await wait(50);
		assert.ok(existsSync(join(home, "capture-spool")));
		await handlers.get("session_shutdown")({ reason: "reload" }, ctx);
	} finally {
		process.chdir(cwdBefore);
	}
});

test("an invalid base URL falls back to the default spool target name", async () => {
	setupEnv({ AGENTMEMORY_URL: "http://[::1" });
	mockFetch(async () => response(500, {}));
	const { default: extension } = await loadBundle();
	const { handlers } = makePi(extension);
	const { ctx } = makeCtx();
	await handlers.get("session_start")({}, ctx);
	handlers.get("tool_result")({ toolName: "bash", toolCallId: "bad-url", content: "x" });
	await wait(80);
	const dir = process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR;
	assert.ok(existsSync(join(dir, "local-3111.jsonl")));
	await handlers.get("session_shutdown")({ reason: "reload" }, ctx);
});

test("reconcileSent tolerates a sent segment that cannot be renamed", async () => {
	setupEnv();
	const dir = process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR;
	const other = join(dir, `local-3111.sent-OTHER99999999-${Date.now() + 50_000}.jsonl`);
	writeFileSync(other, `${JSON.stringify({
		v: 1, eventId: "keep", spooledAt: new Date().toISOString(), reason: "sent", attempts: 0, body: { eventId: "keep", data: {} },
	})}\n`);
	mockFetch(async (url) => url.endsWith("/agentmemory/observe")
		? response(200, { bootId: "BOOT12345678", durableAfterMs: 0 })
		: response(200, {}));
	const { default: extension } = await loadBundle();
	const { handlers } = makePi(extension);
	const { ctx } = makeCtx();
	await handlers.get("session_start")({}, ctx);
	// Removing write permission from the directory makes the rename fail.
	execFileSync("chmod", ["500", dir]);
	try {
		handlers.get("tool_result")({ toolName: "bash", toolCallId: "rename-fail", content: "x" });
		await wait(80);
	} finally {
		execFileSync("chmod", ["700", dir]);
	}
	assert.ok(existsSync(other));
	await handlers.get("session_shutdown")({ reason: "reload" }, ctx);
});
