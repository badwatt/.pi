/**
 * Moving a goal pool between storage roots when the "store goals in project"
 * setting is toggled: every goal file, archive, ledger and backup moves; stale
 * locks and pool snapshots are dropped so both roots rebuild cleanly.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const SKIPPED_AT_ROOT = new Set([".locks", ".metadata", ".goals-pool-snapshot.json"]);

function isSnapshotFile(name: string): boolean {
	return name === ".goals-pool-snapshot.json";
}

function moveEntry(from: string, to: string): void {
	try {
		fs.renameSync(from, to);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
		fs.copyFileSync(from, to);
		fs.unlinkSync(from);
	}
}

function moveContents(fromDir: string, toDir: string, root = true): void {
	for (const entry of fs.readdirSync(fromDir, { withFileTypes: true })) {
		if (root && SKIPPED_AT_ROOT.has(entry.name)) continue;
		if (isSnapshotFile(entry.name)) continue;
		const from = path.join(fromDir, entry.name);
		const to = path.join(toDir, entry.name);
		if (entry.isDirectory()) {
			fs.mkdirSync(to, { recursive: true });
			moveContents(from, to, false);
			try { fs.rmdirSync(from); } catch { /* not empty */ }
		} else {
			moveEntry(from, to);
		}
	}
}

function removeIfPresent(file: string): void {
	try { fs.unlinkSync(file); } catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

/** Move every goal file from `fromRoot` into `toRoot`; returns how many moved. */
export function migrateGoalStorageFiles(fromRoot: string, toRoot: string): number {
	if (fromRoot === toRoot) return 0;
	let fromStat: fs.Stats | undefined;
	try { fromStat = fs.lstatSync(fromRoot); } catch { /* no source */ }
	if (!fromStat) {
		removeIfPresent(path.join(toRoot, ".metadata", ".goals-pool-snapshot.json"));
		removeIfPresent(path.join(path.dirname(toRoot), ".goals-pool-snapshot.json"));
		return 0;
	}
	if (!fromStat.isDirectory()) throw new Error(`Goal storage root is not a directory: ${fromRoot}`);
	fs.mkdirSync(toRoot, { recursive: true });
	const before = countFiles(fromRoot);
	moveContents(fromRoot, toRoot, true);
	const after = countFiles(fromRoot);
	// Locks and pool metadata are rebuildable leftovers, not goal state.
	fs.rmSync(path.join(fromRoot, ".locks"), { recursive: true, force: true });
	fs.rmSync(path.join(fromRoot, ".metadata"), { recursive: true, force: true });
	// Clean up the emptied source root (it belongs to goal storage only).
	try { fs.rmdirSync(fromRoot); } catch { /* not empty or in use */ }
	// Snapshots belong to the old layout; let both roots rescan instead.
	removeIfPresent(path.join(toRoot, ".metadata", ".goals-pool-snapshot.json"));
	removeIfPresent(path.join(path.dirname(toRoot), ".goals-pool-snapshot.json"));
	removeIfPresent(path.join(toRoot, ".goals-pool-snapshot.json"));
	removeIfPresent(path.join(fromRoot, ".metadata", ".goals-pool-snapshot.json"));
	removeIfPresent(path.join(path.dirname(fromRoot), ".goals-pool-snapshot.json"));
	removeIfPresent(path.join(fromRoot, ".goals-pool-snapshot.json"));
	return Math.max(0, before - after);
}

function countFiles(dir: string): number {
	let count = 0;
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		if (isSnapshotFile(entry.name) || entry.name === ".locks" || entry.name === ".metadata") continue;
		if (entry.isDirectory()) count += countFiles(path.join(dir, entry.name));
		else count += 1;
	}
	return count;
}
