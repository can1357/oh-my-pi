/**
 * Automatic reclamation of abandoned task-isolation sandboxes (#13202).
 *
 * A normally ending isolated run tears its sandbox down; an omp process that
 * is killed or crashes leaves it in the worktrees dir, where nothing but a
 * manual `omp worktree clear` would remove it. An interactive launch calls
 * {@link scheduleIsolationReclaim}, which at most once per
 * {@link ISOLATION_RECLAIM_INTERVAL_MS} removes the sandboxes that are
 * provably abandoned:
 * - the owner marker parses and names a process that is gone (pid plus start
 *   token), re-checked right before removal so a slot re-claimed by a new run
 *   in the meantime is kept;
 * - the marker, written once when the sandbox was created, is at least the
 *   configured age;
 * - the dir is not a `.retained-*` workspace, kept on purpose because its
 *   changes could not be captured.
 * Sandboxes without a readable marker, and every other kind of entry, are left
 * to `omp worktree clear`.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getWorktreesDir, isEnoent, logger, tryAcquireFileLock } from "@oh-my-pi/pi-utils";
import {
	ISOLATION_OWNER_FILE,
	isIsolationOwnerAlive,
	RETAINED_IN_PLACE_FILE,
	RETAINED_ISOLATION_INFIX,
	readIsolationOwner,
} from "../task/isolation-ownership";
import { managedGitWorktrees } from "./git-managed";

/** Minimum time between reclaim passes. Sandboxes qualify only after days, so daily is enough. */
export const ISOLATION_RECLAIM_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Stamp file in the worktrees dir; its mtime is when the latest pass started. */
export const ISOLATION_RECLAIM_STAMP = ".omp-isolation-reclaim";

/**
 * Run {@link reclaimAbandonedIsolations} when the last pass is at least an
 * interval old and no concurrent launch is running one. Returns the number of
 * sandboxes removed.
 */
export async function scheduleIsolationReclaim(minAgeMs: number): Promise<number> {
	const root = getWorktreesDir();
	const stamp = path.join(root, ISOLATION_RECLAIM_STAMP);
	try {
		if (!(await fs.stat(root)).isDirectory()) return 0;
	} catch (error) {
		if (isEnoent(error)) return 0;
		throw error;
	}
	if (!(await passIsDue(stamp))) return 0;
	const claim = tryAcquireFileLock(stamp);
	if (claim === null) return 0;
	try {
		// A launch that held the claim before this one may have just run the pass.
		if (!(await passIsDue(stamp))) return 0;
		await Bun.write(stamp, `${new Date().toISOString()}\n`);
		return await reclaimAbandonedIsolations(minAgeMs);
	} finally {
		claim.release();
	}
}

/**
 * Remove every task-isolation sandbox whose owner process is gone and whose
 * marker is at least `minAgeMs` old, skipping retained workspaces (moved or kept in place) and
 * sandboxes without a readable owner marker. Returns the number removed; a
 * failed removal is logged and leaves the rest of the pass running.
 */
export async function reclaimAbandonedIsolations(minAgeMs: number): Promise<number> {
	let reclaimed = 0;
	for (const entry of await managedGitWorktrees()) {
		if (entry.kind !== "task-isolation" || entry.orphanReason === undefined) continue;
		if (path.basename(entry.path).includes(RETAINED_ISOLATION_INFIX)) continue;
		if (!(await isAbandoned(entry.path, minAgeMs))) continue;
		try {
			await entry.remove();
			reclaimed += 1;
		} catch (error) {
			logger.warn("Failed to reclaim abandoned task isolation", { path: entry.path, error: String(error) });
		}
	}
	if (reclaimed > 0) logger.info("Reclaimed abandoned task isolations", { count: reclaimed });
	return reclaimed;
}

/** Whether `dir`'s marker is old enough and names a recorded owner that is no longer running. */
async function isAbandoned(dir: string, minAgeMs: number): Promise<boolean> {
	if (await Bun.file(path.join(dir, RETAINED_IN_PLACE_FILE)).exists()) return false;
	let markerMtimeMs: number;
	try {
		markerMtimeMs = (await fs.stat(path.join(dir, ISOLATION_OWNER_FILE))).mtimeMs;
	} catch {
		return false;
	}
	if (Date.now() - markerMtimeMs < minAgeMs) return false;
	const owner = await readIsolationOwner(dir);
	return owner !== undefined && !(await isIsolationOwnerAlive(owner));
}

/** Whether the last pass, stamped by the stamp file's mtime, is at least an interval old. */
async function passIsDue(stamp: string): Promise<boolean> {
	try {
		return Date.now() - (await fs.stat(stamp)).mtimeMs >= ISOLATION_RECLAIM_INTERVAL_MS;
	} catch (error) {
		if (!isEnoent(error)) throw error;
		return true;
	}
}
