import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { clearGoalStorageRootCache, goalStorageRoot } from "../extensions/storage/goal-root.ts";
import { invalidateGoalSettingsCache } from "../extensions/settings/files.ts";

test("goals default to per-session storage and move to the project when goalsInProject is set", () => {
	const base = mkdtempSync(join(tmpdir(), "goal-root-"));
	const previousAgent = process.env.PI_CODING_AGENT_DIR;
	try {
		const agent = join(base, "agent");
		const cwd = join(base, "project");
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		process.env.PI_CODING_AGENT_DIR = agent;
		writeFileSync(join(cwd, ".pi", "pi-goal-x-settings.json"), "{}\n");
		invalidateGoalSettingsCache();
		clearGoalStorageRootCache();

		const ctxOne = { cwd, sessionManager: { getSessionId: () => "s1" } };
		const ctxTwo = { cwd, sessionManager: { getSessionId: () => "s2" } };
		const rootOne = goalStorageRoot(ctxOne);
		const rootTwo = goalStorageRoot(ctxTwo);
		assert.equal(rootOne, join(agent, "goal-sessions", "s1"));
		assert.equal(rootTwo, join(agent, "goal-sessions", "s2"));
		assert.notEqual(rootOne, rootTwo);

		writeFileSync(join(cwd, ".pi", "pi-goal-x-settings.json"), JSON.stringify({ goalsInProject: true }));
		invalidateGoalSettingsCache();
		clearGoalStorageRootCache();
		assert.equal(goalStorageRoot(ctxOne), join(cwd, ".pi", "goals"));
	} finally {
		if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgent;
		invalidateGoalSettingsCache();
		clearGoalStorageRootCache();
		rmSync(base, { recursive: true, force: true });
	}
});
