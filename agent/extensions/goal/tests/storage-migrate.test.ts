import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { migrateGoalStorageFiles } from "../extensions/storage/goal-storage-migrate.ts";

test("migrating a session pool to the project moves goals, archive, ledger and drops locks/snapshots", () => {
	const base = mkdtempSync(join(tmpdir(), "goal-migrate-"));
	try {
		const session = join(base, "agent", "goal-sessions", "s1");
		const project = join(base, "project", ".pi", "goals");
		mkdirSync(join(session, "archived"), { recursive: true });
		mkdirSync(join(session, ".locks"), { recursive: true });
		mkdirSync(join(session, ".metadata"), { recursive: true });
		mkdirSync(join(base, "project", ".pi"), { recursive: true });
		writeFileSync(join(session, "active_goal_1_a.md"), "active");
		writeFileSync(join(session, "archived", "goal_1_a.md"), "archived");
		writeFileSync(join(session, "goal_events.jsonl"), "{}\n");
		writeFileSync(join(session, ".locks", "a.lock"), "lock");
		writeFileSync(join(session, ".metadata", ".goals-pool-snapshot.json"), "{}");
		writeFileSync(join(base, "project", ".pi", ".goals-pool-snapshot.json"), "{}");

		const moved = migrateGoalStorageFiles(session, project);

		assert.equal(moved, 3);
		assert.equal(existsSync(join(project, "active_goal_1_a.md")), true);
		assert.equal(existsSync(join(project, "archived", "goal_1_a.md")), true);
		assert.equal(existsSync(join(project, "goal_events.jsonl")), true);
		assert.equal(existsSync(join(project, ".locks")), false);
		assert.equal(existsSync(join(base, "project", ".pi", ".goals-pool-snapshot.json")), false);
		// The session copy is gone entirely.
		assert.equal(existsSync(session), false);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});
