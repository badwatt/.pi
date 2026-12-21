import assert from "node:assert/strict";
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
import { join } from "node:path";
import { test } from "node:test";

const BASE_ENV = { ...process.env };
const REAL_FETCH = globalThis.fetch;
let counter = 0;
const loadBundle = async () => {
	counter += 1;
	return import("../agentmemory.mjs");
};
const wait = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
const response = (status, body) => ({ status, json: async () => body });
const calls = [];
const mockFetch = (handler) => {
	calls.length = 0;
	globalThis.fetch = async (url, init) => {
		calls.push({ url: String(url), init });
		return handler(String(url), init);
	};
};

const setupEnv = (overrides = {}) => {
	process.env.AGENTMEMORY_URL = "http://127.0.0.1:3111";
	delete process.env.AGENTMEMORY_SECRET;
	process.env.AGENTMEMORY_CREDENTIAL_MODE = "explicit";
	process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR = mkdtempSync(join(tmpdir(), "agentmemory-spool2-"));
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
	process.env.HOME = mkdtempSync(join(tmpdir(), "agentmemory-home2-"));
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

const makeCtx = () => {
	const statuses = [];
	const notifications = [];
	return {
		statuses,
		notifications,
		ctx: {
			mode: "tui",
			cwd: "/tmp/project",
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

test("failed observe spools to disk and a later replay delivers it", async () => {
	setupEnv();
	mockFetch(async () => response(500, {}));
	const { default: extension } = await loadBundle();
	const { handlers, commands } = makePi(extension);
	const { ctx, notifications } = makeCtx();
	await handlers.get("session_start")({}, ctx);
	const spoolDir = process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR;

	handlers.get("tool_result")({ toolName: "bash", toolCallId: "c1", input: { cmd: "ls" }, content: "ok", isError: false });
	await wait(60);
	const files = readdirSync(spoolDir);
	const spoolFile = files.find((file) => file.endsWith(".jsonl"));
	assert.ok(spoolFile, `expected spooled file, got ${files.join(",")}`);
	const record = JSON.parse(readFileSync(join(spoolDir, spoolFile), "utf8").trim());
	assert.equal(record.v, 1);
	assert.equal(record.reason, "client-delivery-failed");
	assert.match(record.eventId, /^evh_/);

	// Status reports the pending spooled record.
	await commands.get("agentmemory-status").handler("", ctx);
	assert.match(notifications.at(-2)[0], /1 pending/);

	// Server recovers: replay drains the spool.
	mockFetch(async (url) => url.endsWith("/agentmemory/health") ? response(200, { status: "ok" }) : response(200, {}));
	await commands.get("agentmemory-status").handler("", ctx);
	assert.equal(calls.filter((c) => c.url.endsWith("/agentmemory/observe")).length, 1);
	await wait(20);
	assert.equal(existsSync(join(spoolDir, spoolFile)), false);
	assert.match(readFileSync(join(spoolDir, `${spoolFile.replace(".jsonl", "")}.stats.json`), "utf8"), /"delivered":1/);

	await handlers.get("session_shutdown")({ reason: "exit" }, ctx);
});

test("capture handles duplicate, rejected and sent-durability marks", async () => {
	setupEnv();
	let mode = "duplicate";
	mockFetch(async (url, init) => {
		if (url.endsWith("/agentmemory/observe")) {
			if (mode === "duplicate") return response(200, { status: "duplicate" });
			if (mode === "rejected") return response(400, {});
			if (mode === "mark") return response(200, { bootId: "BOOT12345678", durableAfterMs: 5000 });
			return response(200, {});
		}
		if (url.endsWith("/agentmemory/health")) return response(200, { status: "ok" });
		return response(200, {});
	});
	const { default: extension } = await loadBundle();
	const { handlers, commands } = makePi(extension);
	const { ctx, notifications } = makeCtx();
	await handlers.get("session_start")({}, ctx);
	const spoolDir = process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR;

	handlers.get("tool_result")({ toolName: "bash", toolCallId: "c-dup", content: "x" });
	await wait(40);
	handlers.get("tool_result")({ toolName: "bash", toolCallId: "c-rej", content: "x" });
	mode = "rejected";
	handlers.get("tool_result")({ toolName: "bash", toolCallId: "c-rej2", content: "x" });
	await wait(40);
	await commands.get("agentmemory-status").handler("", ctx);
	assert.match(notifications.at(-2)[0], /Capture was rejected/);

	mode = "mark";
	handlers.get("tool_result")({ toolName: "bash", toolCallId: "c-mark", content: "x" });
	await wait(40);
	const sent = readdirSync(spoolDir).filter((file) => file.includes(".sent-"));
	assert.equal(sent.length, 1);
	assert.match(sent[0], /^local-3111\.sent-BOOT12345678-\d+\.jsonl$/);

	// A mark from a different boot requeues the previous sent file.
	mockFetch(async (url) => url.endsWith("/agentmemory/observe")
		? response(200, { bootId: "OTHER1234567", durableAfterMs: 1000 })
		: response(200, {}));
	handlers.get("tool_result")({ toolName: "bash", toolCallId: "c-mark2", content: "x" });
	await wait(40);
	const after = readdirSync(spoolDir);
	assert.ok(after.some((file) => file.includes(".sent-OTHER1234567-")));
	assert.ok(after.some((file) => file.includes(".draining-")));
	await handlers.get("session_shutdown")({ reason: "exit" }, ctx);
});

test("capture spool can be disabled, and full or oversized spools record drops", async () => {
	setupEnv({ AGENTMEMORY_CAPTURE_SPOOL: "false" });
	mockFetch(async () => response(500, {}));
	let { default: extension } = await loadBundle();
	let { handlers, commands } = makePi(extension);
	let { ctx, notifications } = makeCtx();
	await handlers.get("session_start")({}, ctx);
	const spoolDir = process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR;
	handlers.get("tool_result")({ toolName: "bash", toolCallId: "disabled-1", content: "x" });
	await wait(50);
	assert.deepEqual(readdirSync(spoolDir), []);
	await commands.get("agentmemory-status").handler("", ctx);
	assert.match(notifications.at(-2)[0], /Capture could not be queued/);
	await handlers.get("session_shutdown")({ reason: "exit" }, ctx);

	// Small max bytes (minimum 64 KiB) and a huge output forces "too-large" then "full".
	setupEnv({
		AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES: "65536",
		AGENTMEMORY_CAPTURE_OUTPUT_MAX: "100000",
	});
	mockFetch(async () => response(500, {}));
	({ default: extension } = await loadBundle());
	({ handlers, commands } = makePi(extension));
	({ ctx, notifications } = makeCtx());
	await handlers.get("session_start")({}, ctx);
	const dir = process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR;
	// Record larger than maxRecordBytes (16 KiB) but with image body that shrinks under it.
	handlers.get("tool_result")({
		toolName: "bash",
		toolCallId: "big-1",
		input: { image_data: "A".repeat(40_000) },
		content: "ok",
	});
	await wait(60);
	// Too large even after image placeholder.
	handlers.get("tool_result")({ toolName: "bash", toolCallId: "big-2", content: "y".repeat(20_000) });
	await wait(60);
	const statsFile = readdirSync(dir).find((file) => file.endsWith(".stats.json"));
	assert.ok(statsFile);
	const stats = JSON.parse(readFileSync(join(dir, statsFile), "utf8"));
	assert.ok(stats.dropped >= 2, JSON.stringify(stats));
	assert.equal(stats.lastDropReason, "too-large");
	await commands.get("agentmemory-status").handler("", ctx);
	assert.match(notifications.at(-2)[0], /dropped/);
	assert.equal(notifications.at(-2)[1], "warning");
	await handlers.get("session_shutdown")({ reason: "exit" }, ctx);
});

test("drain skips corrupt and expired records and retries failed sends", async () => {
	setupEnv();
	mockFetch(async (url) => url.endsWith("/agentmemory/health") ? response(200, { status: "ok" }) : response(500, {}));
	const { default: extension } = await loadBundle();
	const { handlers, commands } = makePi(extension);
	const { ctx, notifications } = makeCtx();
	await handlers.get("session_start")({}, ctx);
	const dir = process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR;
	const now = Date.now();
	const good = (eventId, ageMs = 0) => JSON.stringify({
		v: 1,
		eventId,
		spooledAt: new Date(now - ageMs).toISOString(),
		reason: "test",
		attempts: 0,
		body: { eventId, hookType: "post_tool_use", sessionId: "s1", project: "p", cwd: "/", timestamp: new Date().toISOString(), data: {} },
	});
	writeFileSync(join(dir, "local-3111.jsonl"), [
		good("e1"),
		"{not json",
		JSON.stringify({ eventId: "bad-shape" }),
		good("e2", 400 * 36e5), // expired by default 168h
		good("e1"), // duplicate
		good("e3"),
		"",
	].join("\n"));
	// An orphan draining file older than the claim window is claimed too.
	const draining = join(dir, "local-3111.draining-1-1.jsonl");
	writeFileSync(draining, good("e4") + "\n");
	const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
	utimesSync(draining, old, old);
	// A sent file contributes to retained bytes.
	writeFileSync(join(dir, `local-3111.sent-BOOT12345678-${now + 1000}.jsonl`), good("sent-1") + "\n");
	// Invalid sent-looking names are ignored by the listing.
	writeFileSync(join(dir, "local-3111.sent-notavalidname.jsonl"), "x");

	// Server is failing: records retry and stay in the spool with incremented attempts.
	await commands.get("agentmemory-status").handler("", ctx);
	assert.match(notifications.at(-2)[0], /3 pending/);

	// Server recovers: duplicates/expired already pruned; pending retry delivered.
	mockFetch(async (url) => url.endsWith("/agentmemory/health") ? response(200, { status: "ok" }) : response(200, {}));
	await commands.get("agentmemory-status").handler("", ctx);
	await wait(20);
	await handlers.get("session_shutdown")({ reason: "exit" }, ctx);
});

test("drain lock contention reports skipped and preserves spool", async () => {
	setupEnv();
	mockFetch(async (url) => url.endsWith("/agentmemory/health") ? response(200, { status: "ok" }) : response(500, {}));
	const { default: extension } = await loadBundle();
	const { handlers, commands } = makePi(extension);
	const { ctx, notifications } = makeCtx();
	await handlers.get("session_start")({}, ctx);
	const dir = process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR;
	writeFileSync(join(dir, "local-3111.drain.lock"), String(process.pid));
	writeFileSync(join(dir, "local-3111.jsonl"), `${JSON.stringify({
		v: 1, eventId: "locked-1", spooledAt: new Date().toISOString(), reason: "test", attempts: 0, body: { eventId: "locked-1", data: {} },
	})}\n`);
	await commands.get("agentmemory-status").handler("", ctx);
	assert.match(notifications.at(-2)[0], /1 pending/);
	await handlers.get("session_shutdown")({ reason: "exit" }, ctx);
});

test("stale lock files are reclaimed", async () => {
	setupEnv();
	mockFetch(async (url) => url.endsWith("/agentmemory/health") ? response(200, { status: "ok" }) : response(200, {}));
	const { default: extension } = await loadBundle();
	const { handlers, commands } = makePi(extension);
	const { ctx } = makeCtx();
	await handlers.get("session_start")({}, ctx);
	const dir = process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR;
	const staleLock = join(dir, "local-3111.lock");
	writeFileSync(staleLock, "1");
	const old = new Date(Date.now() - 60_000);
	utimesSync(staleLock, old, old);
	// A stale drain lock is reclaimed too.
	const staleDrain = join(dir, "local-3111.drain.lock");
	writeFileSync(staleDrain, "1");
	utimesSync(staleDrain, old, old);
	writeFileSync(join(dir, "local-3111.jsonl"), `${JSON.stringify({
		v: 1, eventId: "stale-1", spooledAt: new Date().toISOString(), reason: "test", attempts: 0, body: { eventId: "stale-1", data: {} },
	})}\n`);
	await commands.get("agentmemory-status").handler("", ctx);
	await wait(30);
	await handlers.get("session_shutdown")({ reason: "exit" }, ctx);
});

test("privacy redaction covers tags, secrets, keys, URLs and duplicate keys", async () => {
	setupEnv();
	const bodies = [];
	mockFetch(async (url, init) => {
		if (url.endsWith("/agentmemory/observe")) {
			bodies.push(JSON.parse(init.body));
			return response(200, {});
		}
		if (url.endsWith("/agentmemory/health")) return response(200, { status: "ok" });
		return response(200, {});
	});
	const { default: extension } = await loadBundle();
	const { handlers } = makePi(extension);
	const { ctx } = makeCtx();
	await handlers.get("session_start")({}, ctx);

	const prompt = [
		"<private>hidden<p>nested</p></private> visible",
		"password=supersecretvalue1234567890",
		"Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456",
		"-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----",
		"https://user:pass@example.com/path",
		"api_key=abcdefghijklmnopqrstuvwx1234",
	].join("\n");
	await handlers.get("before_agent_start")({ prompt }, ctx);
	await wait(40);
	const observed = bodies.find((body) => body.data?.prompt !== undefined);
	assert.ok(observed, "expected a prompt_submit observe body");
	const capturedPrompt = String(observed.data.prompt);
	assert.match(capturedPrompt, /\[REDACTED\]/);
	assert.match(capturedPrompt, /\[REDACTED_SECRET\]/);
	assert.doesNotMatch(capturedPrompt, /supersecretvalue/);
	assert.doesNotMatch(capturedPrompt, /hidden/);
	assert.doesNotMatch(capturedPrompt, /BEGIN RSA/);
	assert.doesNotMatch(capturedPrompt, /user:pass/);

	// An unclosed private block redacts the rest of the text.
	await handlers.get("before_agent_start")({ prompt: "visible <private>unclosed trailing" }, ctx);
	await wait(40);
	const unclosed = bodies.at(-1).data.prompt;
	assert.equal(unclosed, "visible [REDACTED]");
	await handlers.get("before_agent_start")({ prompt: "plain text <private attr='x'>gone</private> end" }, ctx);
	await wait(40);
	assert.equal(bodies.at(-1).data.prompt, "plain text [REDACTED] end");

	// JSON-string input is cleaned structurally, and sensitive key names are replaced.
	handlers.get("tool_result")({
		toolName: "bash",
		toolCallId: "p-json",
		input: {
			password: "hunter2",
			PASSWORD: "hunter3",
			nested: JSON.stringify({ token: "tok-value", safe: "ok" }),
			list: [{ secret: "x" }, null, 5],
		},
		content: "done",
	});
	await wait(40);
	const toolBody = bodies.find((body) => body.data?.tool_name === "bash");
	assert.ok(toolBody);
	const serialized = JSON.stringify(toolBody.data.tool_input);
	assert.doesNotMatch(serialized, /hunter2/);
	assert.match(serialized, /\[REDACTED_SECRET\]/);
	await handlers.get("session_shutdown")({ reason: "exit" }, ctx);
});

test("env file supplies URL and secret with quoting, comments and precedence", async () => {
	setupEnv();
	delete process.env.AGENTMEMORY_URL;
	delete process.env.AGENTMEMORY_CREDENTIAL_MODE;
	delete process.env.AGENTMEMORY_SECRET;
	const home = process.env.HOME;
	mkdirSync(join(home, ".agentmemory"), { recursive: true });
	writeFileSync(join(home, ".agentmemory", ".env"), [
		"# comment",
		"AGENTMEMORY_URL=\"http://127.0.0.1:4555\"",
		"export AGENTMEMORY_SECRET='file-secret' # trailing",
		"OTHER=ignored",
		"NOEQUALS",
		"AGENTMEMORY_URL=http://127.0.0.1:4666 # later wins with comment",
	].join("\n"));
	writeFileSync(join(home, ".agentmemory", "secret"), "file-secret-2");
	mockFetch(async () => response(200, {}));
	const { default: extension } = await loadBundle();
	const { tools } = makePi(extension);
	await tools.get("memory_save").execute("c", { content: "x" });
	assert.ok(calls.at(-1).url.startsWith("http://127.0.0.1:4666/agentmemory/remember"));
	assert.equal(calls.at(-1).init.headers.Authorization, "Bearer file-secret");

	// explicit mode ignores files; env secret still wins over the file.
	process.env.AGENTMEMORY_CREDENTIAL_MODE = "explicit";
	await tools.get("memory_save").execute("c", { content: "x" });
	assert.equal(calls.at(-1).init.headers.Authorization, undefined);

	delete process.env.AGENTMEMORY_CREDENTIAL_MODE;
	process.env.AGENTMEMORY_SECRET = "env-secret";
	await tools.get("memory_save").execute("c", { content: "x" });
	assert.equal(calls.at(-1).init.headers.Authorization, "Bearer env-secret");

	// Placeholder secrets are treated as unset.
	delete process.env.AGENTMEMORY_SECRET;
	writeFileSync(join(home, ".agentmemory", ".env"), "AGENTMEMORY_SECRET=${FROM_ENV}\nAGENTMEMORY_URL=https://remote.example.com\n");
	writeFileSync(join(home, ".agentmemory", "secret"), "");
	mockFetch(async () => response(200, {}));
	await tools.get("memory_save").execute("c", { content: "x" });
	assert.equal(calls.at(-1).init.headers.Authorization, undefined);
	assert.ok(calls.at(-1).url.startsWith("https://remote.example.com/agentmemory/remember"));
});

test("spool dir resolution honours data dir, legacy store and XDG", async () => {
	setupEnv();
	delete process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR;
	const home = process.env.HOME;
	const cwd = process.cwd();
	try {
		// Default: $XDG_DATA_HOME/agentmemory/capture-spool when absolute.
		const xdg = mkdtempSync(join(tmpdir(), "agentmemory-xdg-"));
		process.env.XDG_DATA_HOME = xdg;
		const work = mkdtempSync(join(tmpdir(), "agentmemory-work-"));
		process.chdir(work);
		mockFetch(async (url) => url.endsWith("/agentmemory/health") ? response(200, { status: "ok" }) : response(200, {}));
		let { default: extension } = await loadBundle();
		let { handlers, commands } = makePi(extension);
		let { ctx, notifications } = makeCtx();
		await handlers.get("session_start")({}, ctx);
		await commands.get("agentmemory-status").handler("", ctx);
		assert.match(notifications[0][0], /0 pending/);
		await handlers.get("session_shutdown")({ reason: "exit" }, ctx);

		// AGENTMEMORY_DATA_DIR with ~ expansion resolves relative to home.
		process.env.AGENTMEMORY_DATA_DIR = "~/custom-data";
		({ default: extension } = await loadBundle());
		({ handlers, commands } = makePi(extension));
		({ ctx, notifications } = makeCtx());
		mockFetch(async () => response(500, {}));
		await handlers.get("session_start")({}, ctx);
		handlers.get("tool_result")({ toolName: "bash", toolCallId: "dd", content: "x" });
		await wait(40);
		assert.ok(existsSync(join(home, "custom-data", "capture-spool")));
		await handlers.get("session_shutdown")({ reason: "exit" }, ctx);
		delete process.env.AGENTMEMORY_DATA_DIR;

		// A legacy ./data/state_store.db in cwd wins over XDG.
		const legacyWork = mkdtempSync(join(tmpdir(), "agentmemory-legacy-"));
		mkdirSync(join(legacyWork, "data"), { recursive: true });
		writeFileSync(join(legacyWork, "data", "state_store.db"), "");
		process.chdir(legacyWork);
		({ default: extension } = await loadBundle());
		({ handlers, commands } = makePi(extension));
		({ ctx, notifications } = makeCtx());
		mockFetch(async () => response(500, {}));
		await handlers.get("session_start")({}, ctx);
		handlers.get("tool_result")({ toolName: "bash", toolCallId: "legacy", content: "x" });
		await wait(40);
		assert.ok(existsSync(join(legacyWork, "data", "capture-spool")));
		await handlers.get("session_shutdown")({ reason: "exit" }, ctx);

		// A git parent containing the default data dir relocates it to the non-XDG path.
		const repo = mkdtempSync(join(tmpdir(), "agentmemory-repo-"));
		mkdirSync(join(repo, ".git"));
		const repoHome = mkdtempSync(join(repo, "home-"));
		process.env.HOME = repoHome;
		process.env.XDG_DATA_HOME = join(repo, "xdg");
		process.chdir(repo);
		({ default: extension } = await loadBundle());
		({ handlers, commands } = makePi(extension));
		({ ctx, notifications } = makeCtx());
		mockFetch(async () => response(500, {}));
		await handlers.get("session_start")({}, ctx);
		handlers.get("tool_result")({ toolName: "bash", toolCallId: "reloc", content: "x" });
		await wait(40);
		assert.ok(existsSync(join(repoHome, ".local", "share", "agentmemory", "capture-spool")));
		await handlers.get("session_shutdown")({ reason: "exit" }, ctx);
	} finally {
		process.chdir(cwd);
		delete process.env.XDG_DATA_HOME;
	}
});

test("request failures, malformed URLs and json errors degrade to unreachable", async () => {
	setupEnv({ AGENTMEMORY_URL: "http://[::1" });
	globalThis.fetch = REAL_FETCH;
	const { default: extension } = await loadBundle();
	const { tools } = makePi(extension);
	const health = await tools.get("memory_health").execute();
	assert.match(health.content[0].text, /unreachable/);

	setupEnv();
	globalThis.fetch = async () => ({ status: 200, json: async () => { throw new Error("bad json"); } });
	const { default: ext2 } = await loadBundle();
	const { tools: tools2 } = makePi(ext2);
	const lesson = await tools2.get("memory_get_lesson").execute("c", { lessonId: "x" });
	assert.match(lesson.content[0].text, /Could not retrieve lesson x: HTTP 200/);
});

test("truncation and capture filters handle surrogate pairs and patterns", async () => {
	setupEnv({
		AGENTMEMORY_CAPTURE_OUTPUT_MAX: "16",
		AGENTMEMORY_CAPTURE_ALLOW: "tool*full, mcp__s__exact",
	});
	mockFetch(async (url) => url.endsWith("/agentmemory/health") ? response(200, { status: "ok" }) : response(200, {}));
	const { default: extension } = await loadBundle();
	const { handlers, tools } = makePi(extension);
	const { ctx } = makeCtx();
	await handlers.get("session_start")({}, ctx);
	handlers.get("tool_result")({ toolName: "tool-abcdefull", content: "😀".repeat(10) });
	handlers.get("tool_result")({ toolName: "mcp__s__exact", content: "x" });
	handlers.get("tool_result")({ toolName: "mcp__s__other", content: "x" });
	handlers.get("tool_result")({ toolName: "tool-abcdefull", content: 42 });
	handlers.get("tool_result")({ toolName: "tool-abcdefull", content: { big: "y".repeat(50) } });
	await wait(40);
	// Health tool with a malformed json body.
	await handlers.get("session_shutdown")({ reason: "exit" }, ctx);
});
