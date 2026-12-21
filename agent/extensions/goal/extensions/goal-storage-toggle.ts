import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { GoalFocus } from "./goal-focus.ts";
import type { GoalService } from "./goal-service.ts";
import type { GoalSessionState } from "./goal-session-state.ts";
import { invalidateGoalSettingsCache } from "./settings/files.ts";
import { mutateSettingsLayer } from "./settings/mutate.ts";
import { loadGoalSettings } from "./settings/resolve.ts";
import { invalidateGoalPoolCache, readActiveGoalPool } from "./storage/goal-files.ts";
import {
	clearGoalStorageRootCache,
	goalStorageContext,
	goalStorageRoot,
	projectGoalStorageRoot,
	sessionGoalStorageRoot,
} from "./storage/goal-root.ts";
import { migrateGoalStorageFiles } from "./storage/goal-storage-migrate.ts";
import { invalidateGoalLedgerCache } from "./goal-ledger.ts";

export type ProjectGoalStorageDeps =
	& { state: Pick<GoalSessionState, "goalsById" | "focusedGoalId" | "focusStorageRoot" | "externalFocusRoot" | "assignFocusedGoalId"> }
	& { focus: Pick<GoalFocus, "appendEntry"> }
	& { goalService: Pick<GoalService, "flushTurn"> }
	& { updateUI(ctx: ExtensionContext): void };

/**
 * Toggle "store goals in project (.pi/goals)": move the goals between this
 * session's own pool and the project's, persist the choice in the project
 * settings file, and repoint the live session (focus entry included).
 */
export function setProjectGoalStorage(
	deps: ProjectGoalStorageDeps,
	ctx: ExtensionContext,
	enable: boolean,
): { moved: number; from: string; to: string } {
	if (loadGoalSettings(ctx.cwd).goalsRoot !== undefined) {
		throw new Error("goalsRoot is set in settings or PI_GOAL_ROOT; unset it before changing where goals live.");
	}
	const fromRoot = goalStorageRoot(ctx);
	const projectRoot = projectGoalStorageRoot(ctx.cwd);
	const sessionRoot = sessionGoalStorageRoot(ctx);
	const toRoot = enable ? projectRoot : sessionRoot;
	deps.goalService.flushTurn(ctx);
	const moved = migrateGoalStorageFiles(fromRoot, toRoot);
	mutateSettingsLayer({
		scope: "project",
		cwd: ctx.cwd,
		mutation: { op: "set", path: ["goalsInProject"], value: enable },
	});
	invalidateGoalSettingsCache();
	clearGoalStorageRootCache();
	invalidateGoalPoolCache();
	invalidateGoalLedgerCache();
	const after = goalStorageRoot(ctx);
	deps.state.focusStorageRoot = after;
	deps.state.externalFocusRoot = after !== projectRoot;
	deps.state.goalsById = readActiveGoalPool(goalStorageContext(ctx));
	if (deps.state.focusedGoalId && !deps.state.goalsById.has(deps.state.focusedGoalId)) {
		deps.state.assignFocusedGoalId(null);
	}
	deps.focus.appendEntry(deps.state.focusedGoalId, "migrated");
	deps.updateUI(ctx);
	return { moved, from: fromRoot, to: after };
}
