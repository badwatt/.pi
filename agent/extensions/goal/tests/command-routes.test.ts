import assert from "node:assert/strict";
import { test } from "node:test";
import { commandPaths, commandRoutes, matchCommandRoute } from "../extensions/goal-command-table.ts";

test("all goal actions are subcommands of goal/sisyphus, and /goal text still drafts", () => {
	const routes = commandRoutes(undefined);
	const roots = [...new Set(routes.map((route) => route.path.split(" ")[0]))];
	assert.deepEqual(roots.sort(), ["goal", "sisyphus"]);
	assert.deepEqual(commandPaths(undefined, "goal"), ["goal"]);
	assert.deepEqual(commandPaths(undefined, "goal-delete"), ["goal delete"]);
	assert.deepEqual(commandPaths(undefined, "goal-settings"), ["goal settings"]);

	assert.equal(matchCommandRoute(routes, "goal", "")?.id, "goal");
	assert.equal(matchCommandRoute(routes, "goal", "status")?.id, "goal-status");
	assert.equal(matchCommandRoute(routes, "goal", "status verbose")?.id, "goal-status");
	assert.equal(matchCommandRoute(routes, "goal", "delete")?.id, "goal-delete");
	assert.equal(matchCommandRoute(routes, "goal", "resume now do it")?.id, "goal-resume");
	// A normal goal text whose first word is not a subcommand still drafts.
	assert.equal(matchCommandRoute(routes, "goal", "build the login page")?.id, "goal");
	assert.equal(matchCommandRoute(routes, "goal", "statuses are broken")?.id, "goal");
	assert.equal(matchCommandRoute(routes, "sisyphus", "step one")?.id, "sisyphus");
	assert.equal(matchCommandRoute(routes, "sisyphus", "direct step one")?.id, "sisyphus-direct");
});
