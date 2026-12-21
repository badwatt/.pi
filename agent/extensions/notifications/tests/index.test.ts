import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("agent_end notifies over OSC 777 and /notifications toggles the setting", async () => {
	const dir = mkdtempSync(join(tmpdir(), "notifications-"));
	const previous = process.env.NOTIFICATIONS_TEST_AGENT_DIR;
	process.env.NOTIFICATIONS_TEST_AGENT_DIR = dir;
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ extensionSettings: { notifications: true } }));
	const handlers = new Map<string, (event: any) => unknown>();
	let command: any;
	const pi = {
		on: (name: string, handler: (event: any) => unknown) => handlers.set(name, handler),
		registerCommand: (_name: string, def: any) => { command = def; },
	};
	const writes: string[] = [];
	const originalWrite = process.stdout.write;
	const originalIsTTY = process.stdout.isTTY;
	Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
	process.stdout.write = ((chunk: string) => {
		writes.push(String(chunk));
		return true;
	}) as typeof process.stdout.write;
	try {
		const mod = await import("../index.ts");
		mod.default(pi as never);
		assert.ok(command);

		// TTY notification with an assistant message (markdown rendered to plain text).
		await handlers.get("agent_end")?.({ messages: [{ role: "assistant", content: "**hello** world" }] });
		assert.equal(writes.length, 1);
		assert.match(writes[0]!, /^\x1b\]777;notify;π;.*hello.*world.*\x07$/);

		// No assistant message: the "Ready for input" notification still fires.
		await handlers.get("agent_end")?.({ messages: [] });
		assert.match(writes[1]!, /Ready for input/);
		await handlers.get("agent_end")?.({});
		assert.match(writes[2]!, /Ready for input/);

		// Non-TTY: nothing written.
		Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
		await handlers.get("agent_end")?.({ messages: [{ role: "assistant", content: "quiet" }] });
		assert.equal(writes.length, 3);
		Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });

		// Completions: filtered or null when nothing matches.
		assert.deepEqual(command.getArgumentCompletions("st"), [{ value: "status", label: "status" }]);
		assert.equal(command.getArgumentCompletions("zzz"), null);

		const notes: string[] = [];
		const ctx = { ui: { notify: (text: string) => notes.push(text) } };
		await command.handler("status", ctx);
		await command.handler("off", ctx);
		await handlers.get("agent_end")?.({ messages: [{ role: "assistant", content: "muted" }] });
		assert.equal(writes.length, 3, "disabled notifications write nothing");
		await command.handler("status", ctx);
		await command.handler("on", ctx);
		await command.handler("", ctx); // toggle from on to off
		await command.handler("", ctx); // toggle from off to on
		await command.handler("off", ctx);
		await command.handler("bogus", ctx); // unknown: toggle from off to on
		assert.deepEqual(notes, [
			"Notifications: on",
			"Notifications disabled",
			"Notifications: off",
			"Notifications enabled",
			"Notifications disabled",
			"Notifications enabled",
			"Notifications disabled",
			"Notifications enabled",
		]);
	} finally {
		process.stdout.write = originalWrite;
		Object.defineProperty(process.stdout, "isTTY", { value: originalIsTTY, configurable: true });
		if (previous === undefined) delete process.env.NOTIFICATIONS_TEST_AGENT_DIR;
		else process.env.NOTIFICATIONS_TEST_AGENT_DIR = previous;
	}
});
