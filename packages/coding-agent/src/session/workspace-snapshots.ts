/**
 * Per-turn, content-addressed snapshots of the session's working directory.
 *
 * Every snapshot records which regular files the workspace held, by SHA-256 of their
 * bytes; the bytes themselves live once in a shared blob store, so an unchanged file
 * costs nothing on later turns or in other sessions. Layout under
 * `<storeRoot>/<sha256(realpath(workdir)).slice(0, 16)>/` (default store root:
 * `<getAgentDir()>/snapshots`), owner-only (directories `0700`, files `0600`):
 *
 * - `blobs/<sha256>`: raw file bytes, published atomically and never rewritten.
 * - `manifests/<sha256>.json`: a snapshot's `{ files, dirs }`, addressed by the SHA-256 of
 *   its JSON, so turns that leave the tree unchanged share one manifest.
 * - `snapshots/<id>.json`: one record per snapshot (kind, label, time, entry link, manifest).
 * - `sessions/<sha256(sessionId)>.idx`: the session's snapshot IDs in capture order, one per
 *   line, so a resumed session recovers its checkpoints, baselines and entry links.
 * - `stat-cache.json`: relative path → `{ mtimeMs, ctimeMs, size, sha256 }`, so files
 *   whose stat did not change skip re-hashing.
 *
 * Discovery walks the workspace with the native `glob` (honouring `.gitignore`), never
 * follows symlinks, prunes VCS metadata, dependency and build directories and the whole
 * store root, and excludes files larger than `maxFileBytes`. A path excluded once stays
 * excluded for the rest of the session, so a restore never mistakes a shrunk large file
 * for one created later.
 *
 * Snapshots are disabled for the filesystem root, the home directory and its ancestors,
 * and for a workspace inside the store root.
 *
 * Restores are conflict-checked against the session's history: a checkpoint followed by its
 * baseline brackets one agent turn, and a restore record brackets a restore. A file that
 * changed anywhere else (between turns, across a turn without a baseline, or since the
 * latest record) changed outside the agent, and restoring over it aborts before anything
 * on disk changes.
 */
import { DEFAULT_SNAPSHOT_MAX_FILE_BYTES } from "./workspace-snapshot-settings";
import type { Dirent, Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FileType, glob } from "@oh-my-pi/pi-natives";
import {
	errorMessage,
	getAgentDir,
	hasFsCode,
	isEexist,
	isEisdir,
	isEnoent,
	isEnotdir,
	isRecord,
	logger,
	sanitizeText,
	Serial,
	Snowflake,
	untilAborted,
} from "@oh-my-pi/pi-utils";
import { PREVIEW_LIMITS } from "../utils/render-utils";
import { replaceTabs } from "../utils/text-width";

/** One snapshotted regular file. */
export interface WorkspaceSnapshotFile {
	/** SHA-256 hex digest of the file bytes; addresses `blobs/<sha256>`. */
	sha256: string;
	/** Permission bits (`mode & 0o777`). */
	mode: number;
	size: number;
}

/**
 * `checkpoint`: workspace state before a turn, the restore points `/rewind` and `/undo` offer.
 * `baseline`: workspace state after a turn that ran mutating tools; with the checkpoint just
 * before it, it brackets that turn's edits.
 * `restore`: workspace state a restore left: the record before it plus the files the restore
 * wrote or removed.
 */
export type WorkspaceSnapshotKind = "checkpoint" | "baseline" | "restore";

export interface WorkspaceSnapshotRecord {
	id: string;
	sessionId: string;
	/** Session entry this snapshot belongs to, once linked via {@link WorkspaceSnapshotManager.linkEntryId}. */
	entryId?: string;
	kind: WorkspaceSnapshotKind;
	label: string;
	/** Epoch milliseconds at which the workspace scan started. */
	createdAt: number;
	/** Workspace-relative path (forward slashes) → snapshotted file. */
	files: Record<string, WorkspaceSnapshotFile>;
	/** Directories present outside pruned subtrees (forward slashes), sorted. */
	dirs: string[];
	/** Paths present on disk but not snapshotted (too large, symlinks, pinned exclusions). */
	excluded: string[];
	/** Addresses `manifests/<sha256>.json`, which holds `files` and `dirs`; set once persisted. */
	manifestSha256?: string;
	/**
	 * For a complete whole-workspace `restore` record: the snapshot the workspace was restored to.
	 * A restore that left paths in place records what it changed but no target, so its turn stays undoable.
	 */
	restoredTo?: string;
	/**
	 * For a complete turn-scoped `/undo` record: the specific checkpoint retired by the scoped undo
	 * without retiring later turns whose files were left untouched.
	 */
	undoneCheckpointId?: string;
	/** For a `baseline` record: the checkpoint of the turn it closed. */
	checkpointId?: string;
}

export interface SnapshotFileChange {
	path: string;
	status: "added" | "modified" | "deleted";
}

export interface WorkspaceCheckpointOptions {
	label: string;
	entryId?: string;
}
export interface WorkspaceRestoreOptions {
	/** Overwrite files changed outside the agent instead of throwing {@link SnapshotConflictError}. */
	force?: boolean;
	/**
	 * Run every check a restore runs, throwing {@link SnapshotConflictError} the same way, and
	 * report what it would change without touching the disk.
	 */
	dryRun?: boolean;
	/** Restrict planning, conflict checks, and restoration to these workspace-relative paths. */
	paths?: ReadonlySet<string>;
	/**
	 * Upper-bound record for agent-change attribution: changes recorded after this snapshot
	 * (e.g. on an abandoned branch) count as outside-agent conflicts rather than agent edits.
	 */
	baselineId?: string;
	/**
	 * Confirmation plan returned by {@link WorkspaceSnapshotManager.planRestore}. Permits
	 * overwriting only the exact planned paths and conflicts whose live disk state still matches
	 * the plan; throws {@link SnapshotConflictError} if disk state drifted since planning.
	 */
	approvedPlan?: WorkspaceRestorePlan;
}

/** Reviewed restore plan bound to the exact on-disk states observed when planning. */
export interface WorkspaceRestorePlan extends WorkspaceRestoreResult {
	readonly snapshotId: string;
	/** Paths modified outside the agent that confirming this plan will overwrite. */
	readonly conflicts: readonly string[];
	/** Live disk fingerprints observed at plan time for every planned, skipped, and conflicting path. */
	readonly observedStates: Readonly<Record<string, string | null>>;
	/** Optional turn-path scope carried from planning into execution. */
	readonly scopedPaths?: readonly string[];
	/** Optional baseline attribution bound carried from planning into execution. */
	readonly baselineId?: string;
}

export interface WorkspaceRestoreResult {
	/** Files written back to their snapshotted content. */
	restored: string[];
	/** Files created after the snapshot and removed. */
	deleted: string[];
	/** Snapshotted files already matching the disk. */
	unchanged: number;
	/**
	 * Paths left in place: files that may have existed, ignored, when the snapshot was taken
	 * (ignore rules changed since), and paths a forced restore could not reach without leaving
	 * the workspace or discarding files it never tracked.
	 */
	skipped: string[];
}

/** One completed agent turn that changed workspace files: the pair `/undo` restores across. */
export interface WorkspaceRestorableTurn {
	/** Workspace state before the turn: the restore point. */
	checkpoint: WorkspaceSnapshotRecord;
	/** Workspace state the turn left. */
	baseline: WorkspaceSnapshotRecord;
}

export interface WorkspaceSnapshotManagerOptions {
	/** Workspace root to snapshot. Resolved through symlinks. */
	workdir: string;
	sessionId: string;
	/** Files larger than this are excluded. Default {@link DEFAULT_SNAPSHOT_MAX_FILE_BYTES}. */
	maxFileBytes?: number;
	/**
	 * A workspace listing this many entries outside pruned directories is not a project;
	 * snapshotting it would stall every turn, so snapshots stop for the session. Default 200,000.
	 */
	maxScanEntries?: number;
	/** Directory holding per-workspace stores. Default `<getAgentDir()>/snapshots`. */
	storeRoot?: string;
}

/** Thrown by {@link WorkspaceSnapshotManager.restoreTo} when files changed outside the agent; nothing on disk was modified. */
export class SnapshotConflictError extends Error {
	readonly conflicts: readonly string[];

	constructor(conflicts: readonly string[]) {
		super(`Workspace files changed outside the agent: ${formatPathList(conflicts, CONFLICT_MESSAGE_PATHS)}`);
		this.name = "SnapshotConflictError";
		this.conflicts = conflicts;
	}
}

export interface WorkspaceRestoreSummary {
	/** `partial`: some paths were left in place; `unchanged`: nothing was written, removed or left. */
	outcome: "complete" | "partial" | "unchanged";
	/** E.g. `restored 2 files, removed 1 created file, left 1 path in place (a.txt)`. */
	text: string;
}

/** What a restore changed and what it left in place, for status lines. */
export function summarizeWorkspaceRestore(result: WorkspaceRestoreResult): WorkspaceRestoreSummary {
	const parts: string[] = [];
	if (result.restored.length > 0) parts.push(`restored ${countOf(result.restored.length, "file")}`);
	if (result.deleted.length > 0) parts.push(`removed ${countOf(result.deleted.length, "created file")}`);
	if (result.skipped.length > 0) {
		parts.push(
			`left ${countOf(result.skipped.length, "path")} in place (${formatPathList(result.skipped, SUMMARY_PATHS)})`,
		);
	}
	if (parts.length === 0) return { outcome: "unchanged", text: "no file changes" };
	return { outcome: result.skipped.length > 0 ? "partial" : "complete", text: parts.join(", ") };
}

/** The `/undo` report for `result`; `partial` when it left paths in place. */
export function describeWorkspaceUndo(result: WorkspaceRestoreResult): { message: string; partial: boolean } {
	const summary = summarizeWorkspaceRestore(result);
	switch (summary.outcome) {
		case "complete":
			return { message: `Undid last turn (${summary.text})`, partial: false };
		case "partial":
			return { message: `Partially undid last turn (${summary.text})`, partial: true };
		case "unchanged":
			return { message: "Nothing to undo: workspace files already match the last turn's snapshot", partial: false };
	}
}

/**
 * What a planned ({@link WorkspaceRestoreOptions.dryRun}) restore would do, naming the files,
 * e.g. `restore 2 files (a.ts, b.ts), delete 1 created file (new.ts)`.
 */
export function formatWorkspaceRestorePlan(plan: WorkspaceRestoreResult): string {
	const parts: string[] = [];
	if (plan.restored.length > 0) {
		parts.push(`restore ${countOf(plan.restored.length, "file")} (${formatPathList(plan.restored, SUMMARY_PATHS)})`);
	}
	if (plan.deleted.length > 0) {
		parts.push(
			`delete ${countOf(plan.deleted.length, "created file")} (${formatPathList(plan.deleted, SUMMARY_PATHS)})`,
		);
	}
	if (plan.skipped.length > 0) {
		parts.push(
			`leave ${countOf(plan.skipped.length, "path")} in place (${formatPathList(plan.skipped, SUMMARY_PATHS)})`,
		);
	}
	return parts.length > 0 ? parts.join(", ") : "change no files";
}

export interface WorkspaceRestoreConfirmationOptions {
	/** Maximum paths shown per section before summarizing remaining entries. Defaults to {@link PREVIEW_LIMITS.COLLAPSED_ITEMS}. */
	maxPerSection?: number;
}

/**
 * Multi-line confirmation text listing affected paths per section, sanitized for terminal display
 * and bounded per section (default {@link PREVIEW_LIMITS.COLLAPSED_ITEMS}) with a `... (+N more)`
 * summary line when a section exceeds the limit.
 */
export function formatWorkspaceRestoreConfirmation(
	heading: string,
	plan: WorkspaceRestorePlan,
	options: WorkspaceRestoreConfirmationOptions = {},
): string {
	const limit = options.maxPerSection ?? PREVIEW_LIMITS.COLLAPSED_ITEMS;
	const lines: string[] = [`${sanitizeDisplayPath(heading)}: ${formatWorkspaceRestorePlan(plan)}`];
	const appendSection = (label: string, paths: readonly string[]): void => {
		if (paths.length === 0) return;
		lines.push(`${label} (${paths.length}):`);
		const shown = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : paths.length;
		const visible = paths.slice(0, shown);
		for (const rel of visible) lines.push(`  - ${sanitizeDisplayPath(rel)}`);
		if (paths.length > visible.length) {
			lines.push(`  ... (+${paths.length - visible.length} more)`);
		}
	};
	appendSection("Overwrite external edits", plan.conflicts);
	appendSection("Restore", plan.restored);
	appendSection("Delete created", plan.deleted);
	appendSection("Leave in place", plan.skipped);
	return lines.join("\n");
}

/** Sorted workspace-relative paths whose snapshotted file state changed between `before` and `after`. */
export function changedPathsBetween(before: WorkspaceSnapshotRecord, after: WorkspaceSnapshotRecord): string[] {
	const changed: string[] = [];
	const seen = new Set<string>();
	for (const rel of Object.keys(before.files)) {
		seen.add(rel);
		if (!sameRecordedState(before, after, rel)) changed.push(rel);
	}
	for (const rel of Object.keys(after.files)) {
		if (seen.has(rel)) continue;
		if (!sameRecordedState(before, after, rel)) changed.push(rel);
	}
	return changed.sort(comparePaths);
}

const CONFLICT_MESSAGE_PATHS = 5;
const SUMMARY_PATHS = 3;

/** Directory names never descended into, wherever they appear. */
const IGNORED_DIR_NAMES: Record<string, true> = {
	".git": true,
	".jj": true,
	".hg": true,
	".svn": true,
	node_modules: true,
	".venv": true,
	venv: true,
	__pycache__: true,
	target: true,
	".next": true,
	".turbo": true,
	".cache": true,
};
/** Files whose rules decide what discovery skips, for their directory and everything below it. */
const IGNORE_RULE_FILE_NAMES: Record<string, true> = {
	".gitignore": true,
	".ignore": true,
};
const HASH_RE = /^[0-9a-f]{64}$/;
const SNAPSHOT_ID_RE = /^[0-9a-f]{16}$/;
const IO_CONCURRENCY = 16;
const DEFAULT_MAX_SCAN_ENTRIES = 200_000;
const SCAN_TIMEOUT_MS = 60_000;
/**
 * Stat-cache entries are recorded only for files whose last change is at least this old, so a
 * write landing within filesystem timestamp granularity of the hash never hides behind a stale entry.
 */
const STAT_CACHE_RACY_WINDOW_MS = 2_000;
const STORE_DIR_MODE = 0o700;
const STORE_FILE_MODE = 0o600;
const READ_NOFOLLOW_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);

interface StatCacheEntry {
	mtimeMs: number;
	ctimeMs: number;
	size: number;
	sha256: string;
}

interface StoreLayout {
	/** Real path of the workspace root. */
	workdir: string;
	/** `lstat` identity of `workdir` when the store opened; restores refuse a root replaced since. */
	rootDev: number;
	rootIno: number;
	/** Canonical store root, shared by every workspace. */
	storeRoot: string;
	storeDir: string;
	blobsDir: string;
	manifestsDir: string;
	snapshotsDir: string;
	sessionsDir: string;
	/** Every directory of this workspace's store, parents first. */
	storeDirs: string[];
	sessionIndexPath: string;
	statCachePath: string;
	/** Store root relative to the workspace (forward slashes) when it lies inside it. */
	storeRel: string | undefined;
}

interface Manifest {
	files: Record<string, WorkspaceSnapshotFile>;
	dirs: string[];
}

/** A regular file or symlink found on disk. */
interface DiskEntry {
	rel: string;
	abs: string;
	kind: "file" | "symlink";
	size: number;
	mode: number;
	mtimeMs: number;
	ctimeMs: number;
	/** Snapshotted: a regular file within the size limit and not pinned as excluded. */
	tracked: boolean;
	sha256?: string;
}

interface Listing {
	/** Non-directory paths. */
	files: string[];
	dirs: string[];
}

interface Comparison {
	/** Every discovered entry plus on-disk state of snapshotted paths the walk no longer reaches. */
	current: Map<string, DiskEntry>;
	/** Snapshotted paths whose disk state differs (modified or deleted), sorted. */
	writes: string[];
	/** Tracked paths the snapshot neither captured nor excluded (created after it), sorted. */
	deletes: string[];
	unchanged: number;
}

/**
 * Snapshots one workspace for one session. Every capture, diff and restore runs on one
 * serial queue, so a restore never interleaves with a capture.
 */
export class WorkspaceSnapshotManager {
	readonly sessionId: string;
	readonly #workdir: string;
	readonly #storeRoot: string | undefined;
	readonly #maxFileBytes: number;
	readonly #maxScanEntries: number;
	readonly #serial = new Serial();
	/** Every snapshot of this session (checkpoints, baselines, restores), oldest first. */
	readonly #records: WorkspaceSnapshotRecord[] = [];
	readonly #checkpoints: WorkspaceSnapshotRecord[] = [];
	readonly #byId = new Map<string, WorkspaceSnapshotRecord>();
	readonly #byEntry = new Map<string, WorkspaceSnapshotRecord>();
	/** Paths excluded at any point this session; they stay excluded. */
	readonly #excludedPaths = new Set<string>();
	readonly #knownBlobs = new Set<string>();
	/** Manifests known to be on disk, by SHA-256. */
	readonly #manifests = new Map<string, Manifest>();
	#statCache = new Map<string, StatCacheEntry>();
	#statCacheDirty = false;
	/** Set once the workspace lists too many entries to snapshot; later captures skip it. */
	#oversized = false;
	/** Set once a one-pass listing hit the entry cap; later scans walk directory by directory. */
	#prunedWalk = false;
	#layout: Promise<StoreLayout | null> | undefined;
	#prepared: Promise<boolean> | undefined;
	#pendingCheckpoint: Promise<WorkspaceSnapshotRecord | null> | undefined;
	/** The checkpoint the next baseline closes: the last checkpoint call's record, if it succeeded. */
	#turnCheckpoint: WorkspaceSnapshotRecord | undefined;
	/** Records preceded by a record the persisted history lists but that could not be loaded. */
	readonly #gapBefore = new Set<WorkspaceSnapshotRecord>();
	/** A gap awaits the next adopted record. */
	#historyGap = false;
	/** The session index must be rewritten (absent, or recorded for another directory) before appending. */
	#indexStale = true;

	constructor(options: WorkspaceSnapshotManagerOptions) {
		this.sessionId = options.sessionId;
		this.#workdir = path.resolve(options.workdir);
		this.#storeRoot = options.storeRoot;
		this.#maxFileBytes = options.maxFileBytes ?? DEFAULT_SNAPSHOT_MAX_FILE_BYTES;
		this.#maxScanEntries = options.maxScanEntries ?? DEFAULT_MAX_SCAN_ENTRIES;
	}

	/** Paths pinned as excluded for the rest of this session. */
	get excludedPaths(): ReadonlySet<string> {
		return this.#excludedPaths;
	}

	/**
	 * Snapshot the workspace after any queued operation finishes.
	 * Resolves `null` when snapshots are disabled for this workspace or the capture failed.
	 */
	checkpoint(options: WorkspaceCheckpointOptions): Promise<WorkspaceSnapshotRecord | null> {
		return this.#serial.run(async () => {
			const record = await this.#capture("checkpoint", options.label, options.entryId, undefined);
			// The next baseline closes this turn only if its checkpoint exists; a failed capture leaves none.
			this.#turnCheckpoint = record ?? undefined;
			return record;
		});
	}

	/**
	 * Start a checkpoint in the background. Mutating tools call {@link waitForPendingCheckpoint}
	 * before touching disk, so the turn's first token never waits on the scan.
	 */
	#trackPending(pending: Promise<WorkspaceSnapshotRecord | null>): Promise<WorkspaceSnapshotRecord | null> {
		this.#pendingCheckpoint = pending;
		const settle = (): void => {
			if (this.#pendingCheckpoint === pending) this.#pendingCheckpoint = undefined;
		};
		pending.then(settle, settle);
		return pending;
	}

	checkpointAsync(options: WorkspaceCheckpointOptions): Promise<WorkspaceSnapshotRecord | null> {
		return this.#trackPending(this.checkpoint(options));
	}

	/** Resolves once every background checkpoint or post-turn baseline capture has finished. */
	async waitForPendingCheckpoint(signal?: AbortSignal): Promise<void> {
		let pending = this.#pendingCheckpoint;
		while (pending) {
			await untilAborted(signal, pending);
			if (this.#pendingCheckpoint === pending) return;
			pending = this.#pendingCheckpoint;
		}
	}

	/**
	 * Snapshot the workspace as a turn left it, so a later restore can tell agent edits from external ones.
	 * It closes the checkpoint of the last {@link checkpoint} call, when that capture succeeded.
	 */
	capturePostTurnBaseline(): Promise<WorkspaceSnapshotRecord | null> {
		return this.#trackPending(
			this.#serial.run(() => {
				const checkpoint = this.#turnCheckpoint;
				this.#turnCheckpoint = undefined;
				return this.#capture("baseline", "post-turn", undefined, checkpoint?.id);
			}),
		);
	}

	/** Attach the persisted session entry ID to a snapshot of this session. */
	linkEntryId(snapshotId: string, entryId: string): void {
		const record = this.#byId.get(snapshotId);
		if (!record) {
			logger.debug("Ignoring entry link for unknown workspace snapshot", { snapshotId, entryId });
			return;
		}
		if (record.entryId === entryId) return;
		if (record.entryId !== undefined && this.#byEntry.get(record.entryId) === record) {
			this.#byEntry.delete(record.entryId);
		}
		record.entryId = entryId;
		if (record.kind === "checkpoint") this.#byEntry.set(entryId, record);
		void this.#serial.run(async () => {
			const layout = await this.#getLayout();
			if (!layout) return;
			try {
				await this.#persistRecord(layout, record);
			} catch (err) {
				logger.warn("Failed to persist workspace snapshot entry link", { snapshotId, error: String(err) });
			}
		});
	}

	/**
	 * Load this session's persisted snapshots (once), so a resumed session finds the checkpoints,
	 * baselines and entry links it recorded before.
	 */
	async ensureLoaded(): Promise<void> {
		await this.#getLayout();
	}

	/** The checkpoint linked to `entryId`, among those loaded so far (see {@link snapshotForEntryAsync}). */
	snapshotForEntry(entryId: string): WorkspaceSnapshotRecord | undefined {
		return this.#byEntry.get(entryId);
	}

	/**
	 * The checkpoint linked to `entryId`, including ones a previous run of this session persisted,
	 * once queued captures have finished.
	 */
	snapshotForEntryAsync(entryId: string): Promise<WorkspaceSnapshotRecord | undefined> {
		return this.#serial.run(async () => {
			await this.#getLayout();
			return this.#byEntry.get(entryId);
		});
	}

	/** The most recent checkpoint of this session. */
	latestSnapshot(): WorkspaceSnapshotRecord | undefined {
		return this.#checkpoints.at(-1);
	}

	/** This session's checkpoints loaded so far, oldest first (see {@link listSnapshotsAsync}). */
	listSnapshots(): readonly WorkspaceSnapshotRecord[] {
		return this.#checkpoints;
	}

	/** This session's checkpoints, oldest first, including ones a previous run persisted, once queued captures have finished. */
	listSnapshotsAsync(): Promise<readonly WorkspaceSnapshotRecord[]> {
		return this.#serial.run(async () => {
			await this.#getLayout();
			return this.#checkpoints;
		});
	}

	/**
	 * The latest completed agent turn that changed files and has not been undone, once queued
	 * captures have finished: a checkpoint directly followed by the baseline that closed it, with
	 * differing contents. A turn without its own baseline (read-only, or a capture failed) is never
	 * offered. With `activeEntryIds`, only checkpoints linked to one of those session entries (the
	 * active branch) qualify. A complete restore to a checkpoint undoes that turn and every later
	 * one before the restore; a partial one leaves the turn offered, so it can be retried. Nothing
	 * older than a gap in the persisted history is offered: a lost record may have undone it.
	 */
	findLatestRestorableTurn(activeEntryIds?: ReadonlySet<string>): Promise<WorkspaceRestorableTurn | undefined> {
		return this.#serial.run(async () => {
			await this.#getLayout();
			// The latest persisted record is lost: whatever it did is unknown.
			if (this.#historyGap) return undefined;
			const records = this.#records;
			// Checkpoints at or after this index were undone by a later whole-workspace restore.
			let undoneFrom = records.length;
			// Individual checkpoints retired by a later turn-scoped `/undo`.
			const undoneCheckpoints = new Set<string>();
			for (let i = records.length - 1; i > 0; i--) {
				const record = records[i];
				if (record.kind === "restore") {
					if (record.restoredTo !== undefined) {
						const target = this.#byId.get(record.restoredTo);
						// A restore to a snapshot outside this session replaced everything recorded before it.
						undoneFrom = Math.min(undoneFrom, target ? Math.max(records.indexOf(target), 0) : 0);
					}
					if (record.undoneCheckpointId !== undefined) {
						undoneCheckpoints.add(record.undoneCheckpointId);
					}
				}
				const checkpoint = records[i - 1];
				if (
					i - 1 < undoneFrom &&
					!undoneCheckpoints.has(checkpoint.id) &&
					this.#bracketsTurn(checkpoint, record) &&
					(!activeEntryIds || (checkpoint.entryId !== undefined && activeEntryIds.has(checkpoint.entryId))) &&
					changedPathsBetween(checkpoint, record).length > 0
				) {
					return { checkpoint, baseline: record };
				}
				if (this.#gapBefore.has(record)) return undefined;
			}
			return undefined;
		});
	}

	/** Files that differ between the disk and snapshot `snapshotId`, sorted by path. */
	changedSince(snapshotId: string): Promise<SnapshotFileChange[]> {
		return this.#serial.run(async () => {
			const layout = await this.#requireLayout();
			const target = await this.#resolveRecord(layout, snapshotId);
			try {
				const comparison = await this.#compare(layout, target, []);
				const changes: SnapshotFileChange[] = [];
				for (const rel of comparison.writes) {
					changes.push({ path: rel, status: comparison.current.has(rel) ? "modified" : "deleted" });
				}
				for (const rel of comparison.deletes) changes.push({ path: rel, status: "added" });
				return changes.sort((a, b) => comparePaths(a.path, b.path));
			} finally {
				await this.#flushStatCache(layout);
			}
		});
	}
	/**
	 * Compute an inspectable, non-mutating restore plan bound to the current disk state of every
	 * affected path. Pass the returned plan to {@link restoreTo} via `approvedPlan` after user
	 * confirmation so disk changes made while the confirmation was open abort instead of being
	 * overwritten under a blanket `force`.
	 */
	planRestore(
		snapshotId: string,
		options: Pick<WorkspaceRestoreOptions, "paths" | "baselineId"> = {},
	): Promise<WorkspaceRestorePlan> {
		return this.#serial.run(async () => {
			const layout = await this.#requireLayout();
			try {
				return await this.#planRestore(layout, snapshotId, options);
			} finally {
				await this.#flushStatCache(layout);
			}
		});
	}

	/**
	 * Return the workspace to snapshot `snapshotId`: rewrite changed and deleted files from the
	 * blob store and remove files created since. Without `force`, throws
	 * {@link SnapshotConflictError} before touching disk when a file to change was changed
	 * outside the agent since the snapshot (see the module comment); with no baseline after
	 * the snapshot, every change counts as external.
	 */
	restoreTo(snapshotId: string, options: WorkspaceRestoreOptions = {}): Promise<WorkspaceRestoreResult> {
		return this.#serial.run(async () => {
			const layout = await this.#requireLayout();
			try {
				return await this.#restore(layout, snapshotId, options);
			} finally {
				await this.#flushStatCache(layout);
			}
		});
	}

	// ── store ────────────────────────────────────────────────────────────────

	#getLayout(): Promise<StoreLayout | null> {
		this.#layout ??= this.#openStore();
		return this.#layout;
	}

	async #requireLayout(): Promise<StoreLayout> {
		const layout = await this.#getLayout();
		if (!layout) throw new Error(`Workspace snapshots are disabled for ${this.#workdir}`);
		return layout;
	}

	/** Resolve the store and load this session's records; writes nothing (see {@link #prepareStore}). */
	async #openStore(): Promise<StoreLayout | null> {
		let workdir: string;
		let root: Stats;
		try {
			workdir = await fs.realpath(this.#workdir);
			root = await fs.lstat(workdir);
		} catch (err) {
			logger.warn("Workspace snapshots disabled: working directory is unreadable", {
				workdir: this.#workdir,
				error: String(err),
			});
			return null;
		}
		if (!root.isDirectory() || (await isUnsnapshottableRoot(workdir))) {
			logger.debug("Workspace snapshots disabled for home or filesystem root", { workdir });
			return null;
		}
		let storeRoot: string;
		try {
			storeRoot = await canonicalPath(this.#storeRoot ?? path.join(getAgentDir(), "snapshots"));
		} catch (err) {
			logger.warn("Workspace snapshots disabled: store root is unresolvable", { error: String(err) });
			return null;
		}
		if (storeRoot === workdir || isStrictlyInside(storeRoot, workdir)) {
			logger.debug("Workspace snapshots disabled inside the snapshot store", { workdir, storeRoot });
			return null;
		}
		const storeDir = path.join(storeRoot, sha256Hex(workdir).slice(0, 16));
		const blobsDir = path.join(storeDir, "blobs");
		const manifestsDir = path.join(storeDir, "manifests");
		const snapshotsDir = path.join(storeDir, "snapshots");
		const sessionsDir = path.join(storeDir, "sessions");
		const layout: StoreLayout = {
			workdir,
			rootDev: root.dev,
			rootIno: root.ino,
			storeRoot,
			storeDir,
			blobsDir,
			manifestsDir,
			snapshotsDir,
			sessionsDir,
			storeDirs: [storeDir, blobsDir, manifestsDir, snapshotsDir, sessionsDir],
			sessionIndexPath: path.join(sessionsDir, `${sha256Hex(this.sessionId).slice(0, 32)}.idx`),
			statCachePath: path.join(storeDir, "stat-cache.json"),
			storeRel: isStrictlyInside(workdir, storeRoot)
				? path.relative(workdir, storeRoot).split(path.sep).join("/")
				: undefined,
		};
		try {
			if (!(await storeDirsIntact(layout))) {
				logger.warn("Workspace snapshots disabled: snapshot store directory is redirected", { storeDir });
				return null;
			}
			this.#statCache = await loadStatCache(layout.statCachePath);
			await this.#hydrate(layout);
		} catch (err) {
			logger.warn("Workspace snapshots disabled: snapshot store is unreadable", {
				storeDir,
				error: String(err),
			});
			return null;
		}
		return layout;
	}

	/** Create the store directories owner-only, once. `false` (logged) when the store is not writable. */
	#prepareStore(layout: StoreLayout): Promise<boolean> {
		this.#prepared ??= this.#createStoreDirs(layout);
		return this.#prepared;
	}

	async #createStoreDirs(layout: StoreLayout): Promise<boolean> {
		try {
			await fs.mkdir(layout.storeRoot, { recursive: true, mode: STORE_DIR_MODE });
			if ((await fs.realpath(layout.storeRoot)) !== layout.storeRoot) {
				throw new Error(`Snapshot store root ${layout.storeRoot} resolves elsewhere`);
			}
			for (const dir of layout.storeDirs) {
				try {
					await fs.mkdir(dir, { mode: STORE_DIR_MODE });
				} catch (err) {
					if (!isEexist(err)) throw err;
				}
				// A symlink (or a path through one) could aim the store elsewhere: refuse it before
				// touching its mode or writing inside it.
				if (!(await fs.lstat(dir)).isDirectory() || (await fs.realpath(dir)) !== dir) {
					throw new Error(`Snapshot store directory ${dir} is redirected`);
				}
				// mkdir leaves an existing directory's mode alone.
				await fs.chmod(dir, STORE_DIR_MODE);
			}
			return true;
		} catch (err) {
			logger.warn("Workspace snapshots disabled: store is unusable", {
				storeDir: layout.storeDir,
				error: String(err),
			});
			return false;
		}
	}

	/**
	 * Adopt the snapshots this session persisted before, in capture order. The index's first line
	 * records the workspace root it belongs to; history from another directory now at the same path
	 * is ignored (and the index rewritten on the next capture). A listed record that cannot be loaded
	 * leaves a gap, so the records around it never read as adjacent.
	 */
	async #hydrate(layout: StoreLayout): Promise<void> {
		let lines: string[];
		try {
			lines = (await Bun.file(layout.sessionIndexPath).text()).split("\n");
		} catch (err) {
			if (!isEnoent(err)) {
				logger.warn("Ignoring unreadable workspace snapshot index", {
					file: layout.sessionIndexPath,
					error: String(err),
				});
				// Appending keeps whatever history it holds for a later, successful read.
				this.#indexStale = false;
			}
			return;
		}
		let identity: unknown;
		if (lines[0]?.startsWith("{")) {
			try {
				identity = JSON.parse(lines[0]);
			} catch {
				identity = undefined;
			}
		}
		if (!isRecord(identity) || identity.rootDev !== layout.rootDev || identity.rootIno !== layout.rootIno) {
			if (lines.some(line => line.trim().length > 0)) {
				logger.warn("Ignoring workspace snapshot history without matching workspace identity", {
					workdir: layout.workdir,
					file: layout.sessionIndexPath,
				});
			}
			// Leave `#indexStale = true` so the next capture rewrites a valid workspace identity header.
			return;
		}
		this.#indexStale = false;
		const entries: Array<{ kind: "id"; id: string } | { kind: "malformed" }> = [];
		const ids: string[] = [];
		const seenIds = new Set<string>();
		for (let i = 1; i < lines.length; i++) {
			const raw = lines[i].trim();
			if (!raw) continue;
			if (!SNAPSHOT_ID_RE.test(raw)) {
				entries.push({ kind: "malformed" });
				continue;
			}
			if (seenIds.has(raw)) continue;
			seenIds.add(raw);
			ids.push(raw);
			entries.push({ kind: "id", id: raw });
		}
		const loaded = new Map<string, WorkspaceSnapshotRecord>();
		await forEachConcurrent(ids, async id => {
			try {
				const record = await this.#readRecord(layout, id);
				if (record) loaded.set(id, record);
			} catch (err) {
				logger.debug("Skipping unreadable workspace snapshot", { id, error: String(err) });
			}
		});
		for (const entry of entries) {
			if (entry.kind === "malformed") {
				this.#historyGap = true;
				continue;
			}
			const record = loaded.get(entry.id);
			if (!record || record.sessionId !== this.sessionId) {
				this.#historyGap = true;
				continue;
			}
			if (this.#byId.has(entry.id)) continue;
			this.#adopt(record);
			for (const rel of record.excluded) this.#excludedPaths.add(rel);
		}
	}

	#adopt(record: WorkspaceSnapshotRecord): void {
		if (this.#historyGap) {
			this.#gapBefore.add(record);
			this.#historyGap = false;
		}
		this.#records.push(record);
		this.#byId.set(record.id, record);
		if (record.kind !== "checkpoint") return;
		this.#checkpoints.push(record);
		if (record.entryId !== undefined) this.#byEntry.set(record.entryId, record);
	}

	async #resolveRecord(layout: StoreLayout, id: string): Promise<WorkspaceSnapshotRecord> {
		const known = this.#byId.get(id);
		if (known) return known;
		const record = SNAPSHOT_ID_RE.test(id) ? await this.#readRecord(layout, id) : undefined;
		if (!record) throw new Error(`Unknown workspace snapshot: ${id}`);
		return record;
	}

	async #readRecord(layout: StoreLayout, id: string): Promise<WorkspaceSnapshotRecord | undefined> {
		let raw: unknown;
		try {
			raw = await Bun.file(recordPath(layout, id)).json();
		} catch (err) {
			if (isEnoent(err)) return undefined;
			throw err;
		}
		const record = parseRecord(raw);
		if (record?.id !== id || record.manifestSha256 === undefined) return undefined;
		const manifest = await this.#loadManifest(layout, record.manifestSha256);
		record.files = manifest.files;
		record.dirs = manifest.dirs;
		return record;
	}

	async #loadManifest(layout: StoreLayout, sha256: string): Promise<Manifest> {
		const known = this.#manifests.get(sha256);
		if (known) return known;
		const bytes = await Bun.file(manifestPath(layout, sha256)).bytes();
		const manifest =
			sha256Hex(bytes) === sha256 ? parseManifest(JSON.parse(new TextDecoder().decode(bytes))) : undefined;
		if (!manifest) throw new Error(`Corrupt workspace snapshot manifest ${sha256}`);
		this.#manifests.set(sha256, manifest);
		return manifest;
	}

	/** Publish `files` and `dirs` as a content-addressed manifest, writing it only when new. */
	async #putManifest(
		layout: StoreLayout,
		files: Record<string, WorkspaceSnapshotFile>,
		dirs: string[],
	): Promise<string> {
		const bytes = new TextEncoder().encode(JSON.stringify({ files, dirs }));
		const sha256 = sha256Hex(bytes);
		if (this.#manifests.has(sha256)) return sha256;
		const file = manifestPath(layout, sha256);
		if (!(await hasFileOfSize(file, bytes.length))) await writeFileAtomic(file, bytes);
		this.#manifests.set(sha256, { files, dirs });
		return sha256;
	}

	/** Write `record` (and its manifest, unless already published). */
	async #persistRecord(layout: StoreLayout, record: WorkspaceSnapshotRecord): Promise<void> {
		if (!(await this.#prepareStore(layout))) {
			throw new Error(`Workspace snapshot store ${layout.storeDir} is not writable`);
		}
		record.manifestSha256 ??= await this.#putManifest(layout, record.files, record.dirs);
		await writeFileAtomic(recordPath(layout, record.id), serializeRecord(record));
	}

	/** Persist a new record, reusing `previous`'s manifest when the tree is unchanged, and index it for this session. */
	async #publish(
		layout: StoreLayout,
		record: WorkspaceSnapshotRecord,
		previous: WorkspaceSnapshotRecord | undefined,
	): Promise<void> {
		if (previous?.manifestSha256 !== undefined && previous.files === record.files && previous.dirs === record.dirs) {
			record.manifestSha256 = previous.manifestSha256;
		}
		await this.#persistRecord(layout, record);
		try {
			if (this.#indexStale) {
				// The first line ties the history to this directory, so a different checkout later
				// placed at the same path never resumes it.
				const identity = JSON.stringify({
					rootRealpath: layout.workdir,
					rootDev: layout.rootDev,
					rootIno: layout.rootIno,
				});
				await writeFileAtomic(layout.sessionIndexPath, `${identity}\n${record.id}\n`);
				this.#indexStale = false;
			} else {
				await fs.appendFile(layout.sessionIndexPath, `${record.id}\n`, { mode: STORE_FILE_MODE });
			}
		} catch (err) {
			// The record still serves this run; only a resumed session would miss it.
			logger.warn("Failed to index workspace snapshot", { id: record.id, error: String(err) });
		}
	}

	async #flushStatCache(layout: StoreLayout): Promise<void> {
		if (!this.#statCacheDirty || !(await this.#prepareStore(layout))) return;
		this.#statCacheDirty = false;
		try {
			await writeFileAtomic(layout.statCachePath, JSON.stringify(Object.fromEntries(this.#statCache)));
		} catch (err) {
			logger.debug("Failed to persist workspace snapshot stat cache", { error: String(err) });
		}
	}

	// ── capture ──────────────────────────────────────────────────────────────

	async #capture(
		kind: WorkspaceSnapshotKind,
		label: string,
		entryId: string | undefined,
		checkpointId: string | undefined,
	): Promise<WorkspaceSnapshotRecord | null> {
		const layout = await this.#getLayout();
		if (!layout || this.#oversized || !(await this.#prepareStore(layout))) return null;
		const createdAt = Date.now();
		try {
			const listing = await this.#scan(layout, this.#excludedPaths);
			const tracked: DiskEntry[] = [];
			const excluded: string[] = [];
			for (const entry of listing.entries.values()) {
				if (entry.tracked) tracked.push(entry);
				else excluded.push(entry.rel);
			}
			const stored = new Map<string, WorkspaceSnapshotFile>();
			const nextCache = new Map<string, StatCacheEntry>();
			await forEachConcurrent(tracked, async entry => {
				const outcome = await this.#storeEntry(layout, entry, nextCache);
				if (outcome === "excluded") {
					excluded.push(entry.rel);
					this.#excludedPaths.add(entry.rel);
				} else if (outcome !== "gone") {
					stored.set(entry.rel, outcome);
				}
			});
			const previous = this.#records.at(-1);
			const record: WorkspaceSnapshotRecord = {
				id: Snowflake.next(),
				sessionId: this.sessionId,
				kind,
				label,
				createdAt,
				files: buildFiles(stored, previous?.files),
				dirs: previous && sameStrings(previous.dirs, listing.dirs) ? previous.dirs : listing.dirs,
				excluded: excluded.sort(comparePaths),
			};
			if (entryId !== undefined) record.entryId = entryId;
			if (checkpointId !== undefined) record.checkpointId = checkpointId;
			await this.#publish(layout, record, previous);
			this.#statCacheDirty ||= !sameStatCache(this.#statCache, nextCache);
			this.#statCache = nextCache;
			await this.#flushStatCache(layout);
			this.#adopt(record);
			return record;
		} catch (err) {
			logger.warn("Workspace snapshot failed", { workdir: layout.workdir, label, error: String(err) });
			return null;
		}
	}

	/** Hash `entry` into the blob store. */
	async #storeEntry(
		layout: StoreLayout,
		entry: DiskEntry,
		nextCache: Map<string, StatCacheEntry>,
	): Promise<WorkspaceSnapshotFile | "excluded" | "gone"> {
		const cached = this.#cachedHash(entry);
		if (cached !== undefined && (await this.#hasBlob(layout, cached, entry.size))) {
			entry.sha256 = cached;
			rememberStat(nextCache, entry, cached);
			return { sha256: cached, mode: entry.mode, size: entry.size };
		}
		const read = await readRegularFile(entry, this.#maxFileBytes);
		if (typeof read === "string") return read;
		const sha256 = sha256Hex(read);
		await this.#putBlob(layout, sha256, read);
		entry.sha256 = sha256;
		if (read.length === entry.size) rememberStat(nextCache, entry, sha256);
		return { sha256, mode: entry.mode, size: read.length };
	}

	async #hasBlob(layout: StoreLayout, sha256: string, size: number): Promise<boolean> {
		if (this.#knownBlobs.has(sha256)) return true;
		if (!(await hasFileOfSize(path.join(layout.blobsDir, sha256), size))) return false;
		this.#knownBlobs.add(sha256);
		return true;
	}

	async #putBlob(layout: StoreLayout, sha256: string, bytes: Uint8Array): Promise<void> {
		if (await this.#hasBlob(layout, sha256, bytes.length)) return;
		const blobPath = path.join(layout.blobsDir, sha256);
		try {
			await writeFileAtomic(blobPath, bytes);
		} catch (err) {
			// A racing writer (another session on this workspace) may have published it first.
			if (!(await hasFileOfSize(blobPath, bytes.length))) throw err;
		}
		this.#knownBlobs.add(sha256);
	}

	#cachedHash(entry: DiskEntry): string | undefined {
		const cached = this.#statCache.get(entry.rel);
		if (!cached) return undefined;
		return cached.size === entry.size && cached.mtimeMs === entry.mtimeMs && cached.ctimeMs === entry.ctimeMs
			? cached.sha256
			: undefined;
	}

	/** Content hash of a disk entry for comparisons, reading it only when the stat cache misses. */
	async #currentHash(entry: DiskEntry): Promise<string | undefined> {
		if (entry.sha256 !== undefined) return entry.sha256;
		const cached = this.#cachedHash(entry);
		if (cached !== undefined) {
			entry.sha256 = cached;
			return cached;
		}
		const read = await readRegularFile(entry, undefined);
		if (typeof read === "string") return undefined;
		const sha256 = sha256Hex(read);
		entry.sha256 = sha256;
		if (entry.tracked && read.length === entry.size && rememberStat(this.#statCache, entry, sha256)) {
			this.#statCacheDirty = true;
		}
		return sha256;
	}

	// ── discovery ────────────────────────────────────────────────────────────

	/** Regular files and symlinks under the workspace, plus its directories, minus pruned subtrees. */
	async #scan(
		layout: StoreLayout,
		pinned: ReadonlySet<string>,
	): Promise<{ entries: Map<string, DiskEntry>; dirs: string[] }> {
		const listing = await this.#list(layout);
		const entries = new Map<string, DiskEntry>();
		await forEachConcurrent(listing.files, async rel => {
			const entry = await this.#statPath(layout, rel, pinned);
			if (!entry) return;
			entries.set(rel, entry);
			if (!entry.tracked) this.#excludedPaths.add(rel);
		});
		return { entries, dirs: listing.dirs.sort(comparePaths) };
	}

	/**
	 * Paths under the workspace outside pruned directories and the store root. One recursive
	 * listing serves while it stays under the entry cap; once it does not, pruned subtrees may
	 * be what filled it, so this and later scans walk directory by directory, never entering a
	 * pruned one, and count only the entries they keep.
	 */
	async #list(layout: StoreLayout): Promise<Listing> {
		if (!this.#prunedWalk) {
			const result = await glob({
				path: layout.workdir,
				pattern: "**/*",
				hidden: true,
				gitignore: true,
				maxResults: this.#maxScanEntries,
				timeoutMs: SCAN_TIMEOUT_MS,
			});
			if (result.matches.length < this.#maxScanEntries) {
				const listing: Listing = { files: [], dirs: [] };
				for (const match of result.matches) {
					const isDir = match.fileType === FileType.Dir;
					if (!isValidRel(match.path) || isPrunedRel(layout, match.path, isDir)) continue;
					(isDir ? listing.dirs : listing.files).push(match.path);
				}
				return listing;
			}
			this.#prunedWalk = true;
		}
		return this.#walkPruned(layout);
	}

	async #walkPruned(layout: StoreLayout): Promise<Listing> {
		const deadline = Date.now() + SCAN_TIMEOUT_MS;
		const listing: Listing = { files: [], dirs: [] };
		let kept = 0;
		let level = [""];
		while (level.length > 0) {
			const deeper: string[] = [];
			await forEachConcurrent(level, async dir => {
				const timeoutMs = deadline - Date.now();
				if (timeoutMs <= 0) throw new Error(`Workspace scan took longer than ${SCAN_TIMEOUT_MS} ms`);
				// Every listing walks down from the root, so ignore files above `dir` still apply (a walk
				// started at `dir` reads them only inside a git repository); cached listings keep that cheap.
				const result = await glob({
					path: layout.workdir,
					pattern: dir === "" ? "*" : `${globLiteral(dir)}/*`,
					recursive: false,
					hidden: true,
					gitignore: true,
					cache: true,
					timeoutMs,
				});
				for (const match of result.matches) {
					const rel = match.path;
					// `globLiteral` may let a sibling with a similar name through.
					if (rel.slice(0, Math.max(rel.lastIndexOf("/"), 0)) !== dir) continue;
					const isDir = match.fileType === FileType.Dir;
					if (!isValidRel(rel) || isPrunedRel(layout, rel, isDir)) continue;
					if (++kept >= this.#maxScanEntries) {
						this.#oversized = true;
						throw new Error(
							`Workspace lists more than ${this.#maxScanEntries} entries; snapshots stop for this session`,
						);
					}
					if (isDir) {
						listing.dirs.push(rel);
						deeper.push(rel);
					} else {
						listing.files.push(rel);
					}
				}
			});
			level = deeper;
		}
		return listing;
	}

	async #statPath(layout: StoreLayout, rel: string, pinned: ReadonlySet<string>): Promise<DiskEntry | undefined> {
		const abs = path.join(layout.workdir, rel);
		const stat = await lstatIfExists(abs);
		if (!stat) return undefined;
		const symlink = stat.isSymbolicLink();
		if (!symlink && !stat.isFile()) return undefined;
		return {
			rel,
			abs,
			kind: symlink ? "symlink" : "file",
			size: stat.size,
			mode: stat.mode & 0o777,
			mtimeMs: stat.mtimeMs,
			ctimeMs: stat.ctimeMs,
			tracked: !symlink && stat.size <= this.#maxFileBytes && !pinned.has(rel),
		};
	}

	// ── diff & restore ───────────────────────────────────────────────────────

	async #compare(
		layout: StoreLayout,
		target: WorkspaceSnapshotRecord,
		later: readonly WorkspaceSnapshotRecord[],
		paths?: ReadonlySet<string>,
	): Promise<Comparison> {
		const pinned = new Set(this.#excludedPaths);
		for (const rel of target.excluded) pinned.add(rel);
		for (const record of later) for (const rel of record.excluded) pinned.add(rel);
		const { entries: current } = await this.#scan(layout, pinned);

		const targetPaths = paths ? Object.keys(target.files).filter(rel => paths.has(rel)) : Object.keys(target.files);
		// Snapshotted paths the walk no longer reaches (now ignored, or under a symlinked directory).
		const unreached = targetPaths.filter(rel => !current.has(rel));
		await forEachConcurrent(unreached, async rel => {
			const entry = await this.#statPath(layout, rel, pinned);
			if (!entry) return;
			entry.tracked = false;
			current.set(rel, entry);
		});

		const writes: string[] = [];
		let unchanged = 0;
		await forEachConcurrent(targetPaths, async rel => {
			const entry = current.get(rel);
			if (entry && (await this.#matchesFile(entry, target.files[rel]))) unchanged++;
			else writes.push(rel);
		});

		const deletes: string[] = [];
		for (const entry of current.values()) {
			if (entry.tracked && !Object.hasOwn(target.files, entry.rel) && (!paths || paths.has(entry.rel))) {
				deletes.push(entry.rel);
			}
		}
		return { current, writes: writes.sort(comparePaths), deletes: deletes.sort(comparePaths), unchanged };
	}

	async #hasContent(entry: DiskEntry, file: WorkspaceSnapshotFile): Promise<boolean> {
		if (entry.kind !== "file" || entry.size !== file.size) return false;
		return (await this.#currentHash(entry)) === file.sha256;
	}

	async #matchesFile(entry: DiskEntry, file: WorkspaceSnapshotFile): Promise<boolean> {
		return entry.mode === file.mode && this.#hasContent(entry, file);
	}

	/** Whether the disk state of `rel` is what `record` captured. */
	async #matchesRecord(entry: DiskEntry | undefined, record: WorkspaceSnapshotRecord, rel: string): Promise<boolean> {
		const file = fileAt(record, rel);
		if (file) return entry !== undefined && this.#matchesFile(entry, file);
		// Excluded then (too large, a symlink): its content was never captured, so nothing on disk provably matches it.
		if (excludedSet(record).has(rel)) return false;
		return entry === undefined;
	}

	/** Whether `baseline` closed `checkpoint`'s turn, with no lost record between them. */
	#bracketsTurn(checkpoint: WorkspaceSnapshotRecord, baseline: WorkspaceSnapshotRecord): boolean {
		return (
			checkpoint.kind === "checkpoint" &&
			baseline.kind === "baseline" &&
			baseline.checkpointId === checkpoint.id &&
			!this.#gapBefore.has(baseline)
		);
	}

	/** Whether consecutive records `before` → `after` bracket an agent turn or a restore. */
	#bracketsAgentChange(before: WorkspaceSnapshotRecord, after: WorkspaceSnapshotRecord): boolean {
		if (this.#gapBefore.has(after)) return false;
		return after.kind === "restore" || this.#bracketsTurn(before, after);
	}

	/**
	 * Whether `rel` changed outside the agent since `history[0]`: between two consecutive records
	 * that do not bracket an agent turn or a restore, or between the latest record and the disk.
	 */
	async #changedOutsideAgent(
		history: readonly WorkspaceSnapshotRecord[],
		entry: DiskEntry | undefined,
		rel: string,
	): Promise<boolean> {
		for (let i = 1; i < history.length; i++) {
			if (
				!this.#bracketsAgentChange(history[i - 1], history[i]) &&
				!sameRecordedState(history[i - 1], history[i], rel)
			) {
				return true;
			}
		}
		return !(await this.#matchesRecord(entry, history[history.length - 1], rel));
	}

	/**
	 * Created paths that may instead have existed, ignored, when `target` was taken: an ignore-rule
	 * file in one of their directories changed since in a way that can un-ignore a path. Restores
	 * leave them in place.
	 */
	async #possiblyIgnoredAtTarget(
		layout: StoreLayout,
		target: WorkspaceSnapshotRecord,
		comparison: Comparison,
	): Promise<string[]> {
		if (comparison.deletes.length === 0) return [];
		const ruleFiles = new Set<string>();
		for (const rel of Object.keys(target.files)) if (isIgnoreRuleFile(rel)) ruleFiles.add(rel);
		for (const rel of target.excluded) if (isIgnoreRuleFile(rel)) ruleFiles.add(rel);
		for (const rel of comparison.current.keys()) if (isIgnoreRuleFile(rel)) ruleFiles.add(rel);
		const changedDirs = new Set<string>();
		await forEachConcurrent([...ruleFiles], async rel => {
			const file = fileAt(target, rel);
			const entry = comparison.current.get(rel);
			const same = file
				? entry !== undefined && (await this.#hasContent(entry, file))
				: entry === undefined && !excludedSet(target).has(rel);
			if (same || (await this.#onlyAddsIgnores(layout, target, rel, entry))) return;
			// The rule file's own directory (`""` for the root) and everything below it.
			changedDirs.add(ancestorDirs(rel)[0] ?? "");
		});
		if (changedDirs.size === 0) return [];
		return comparison.deletes.filter(
			rel => changedDirs.has("") || ancestorDirs(rel).some(dir => changedDirs.has(dir)),
		);
	}

	/**
	 * Whether the rule file at `rel` changed since `target` only by inserting non-negated patterns.
	 * Gitignore matching lets the last matching pattern win, so an inserted ignore pattern can
	 * newly ignore a path but never un-ignore one: nothing visible now was hidden then.
	 */
	async #onlyAddsIgnores(
		layout: StoreLayout,
		target: WorkspaceSnapshotRecord,
		rel: string,
		entry: DiskEntry | undefined,
	): Promise<boolean> {
		if (entry?.kind !== "file" || excludedSet(target).has(rel)) return false;
		const current = await readRegularFile(entry, undefined);
		if (typeof current === "string") return false;
		const file = fileAt(target, rel);
		const before = file ? (await Bun.file(path.join(layout.blobsDir, file.sha256)).text()).split(/\r?\n/) : [];
		let kept = 0;
		for (const line of new TextDecoder().decode(current).split(/\r?\n/)) {
			if (kept < before.length && line === before[kept]) kept++;
			else if (line.trimStart().startsWith("!")) return false;
		}
		return kept === before.length;
	}

	async #evaluateRestore(
		layout: StoreLayout,
		target: WorkspaceSnapshotRecord,
		options: Pick<WorkspaceRestoreOptions, "paths" | "baselineId">,
	): Promise<{
		comparison: Comparison;
		skipped: Set<string>;
		deleting: Set<string>;
		replacedDirs: string[];
		structuralConflicts: Set<string>;
		externalConflicts: Set<string>;
	}> {
		const at = this.#records.indexOf(target);
		const later = at >= 0 ? this.#records.slice(at + 1) : [];
		const attributionLater =
			options.baselineId !== undefined
				? (() => {
						const idx = later.findIndex(record => record.id === options.baselineId);
						return idx >= 0 ? later.slice(0, idx + 1) : [];
					})()
				: later;
		const comparison = await this.#compare(layout, target, later, options.paths);

		const skipped = new Set(await this.#possiblyIgnoredAtTarget(layout, target, comparison));
		const structuralConflicts = new Set<string>();
		const deleting = new Set<string>();
		await forEachConcurrent(comparison.deletes, async rel => {
			if (skipped.has(rel)) return;
			if (await parentsStayInside(layout.workdir, rel, deleting)) deleting.add(rel);
			else structuralConflicts.add(rel);
		});
		// Directories occupying a snapshotted file's place; each holds only files being deleted.
		const replacedDirs: string[] = [];
		await forEachConcurrent(comparison.writes, async rel => {
			if (!(await parentsStayInside(layout.workdir, rel, deleting))) {
				structuralConflicts.add(rel);
				return;
			}
			if (!(await lstatIfExists(path.join(layout.workdir, rel)))?.isDirectory()) return;
			const dirs = await directoryClearedBy(layout.workdir, rel, deleting);
			if (dirs) replacedDirs.push(...dirs);
			else structuralConflicts.add(rel);
		});

		const externalConflicts = new Set<string>();
		const history = [target, ...attributionLater];
		const changing = [...comparison.writes, ...deleting].filter(rel => !structuralConflicts.has(rel));
		await forEachConcurrent(changing, async rel => {
			if (await this.#changedOutsideAgent(history, comparison.current.get(rel), rel)) externalConflicts.add(rel);
		});
		return { comparison, skipped, deleting, replacedDirs, structuralConflicts, externalConflicts };
	}

	async #planRestore(
		layout: StoreLayout,
		snapshotId: string,
		options: Pick<WorkspaceRestoreOptions, "paths" | "baselineId">,
	): Promise<WorkspaceRestorePlan> {
		const target = await this.#resolveRecord(layout, snapshotId);
		await assertRootAnchored(layout, true);
		const { comparison, skipped, deleting, structuralConflicts, externalConflicts } = await this.#evaluateRestore(
			layout,
			target,
			options,
		);
		const skippedAll = new Set([...skipped, ...structuralConflicts]);
		const writes = comparison.writes.filter(rel => !skippedAll.has(rel));
		const deletes = [...deleting].sort(comparePaths);
		const conflicts = [...externalConflicts].sort(comparePaths);
		const skippedPaths = [...skippedAll].sort(comparePaths);
		const observedPaths = new Set([...writes, ...deletes, ...conflicts]);
		const observedStates: Record<string, string | null> = Object.create(null);
		await forEachConcurrent([...observedPaths], async rel => {
			observedStates[rel] = await fingerprintDiskEntry(comparison.current.get(rel), this.#maxFileBytes);
		});
		return {
			snapshotId: target.id,
			restored: writes,
			deleted: deletes,
			unchanged: comparison.unchanged,
			skipped: skippedPaths,
			conflicts,
			observedStates,
			...(options.paths ? { scopedPaths: [...options.paths].sort(comparePaths) } : {}),
			...(options.baselineId !== undefined ? { baselineId: options.baselineId } : {}),
		};
	}

	async #restore(
		layout: StoreLayout,
		snapshotId: string,
		options: WorkspaceRestoreOptions,
	): Promise<WorkspaceRestoreResult> {
		const target = await this.#resolveRecord(layout, snapshotId);
		const approvedPlan = options.approvedPlan;
		if (approvedPlan && approvedPlan.snapshotId !== target.id) {
			throw new Error(`Approved restore plan is for snapshot ${approvedPlan.snapshotId}, not ${target.id}`);
		}
		const force = approvedPlan === undefined && options.force === true;
		const paths = approvedPlan?.scopedPaths ? new Set(approvedPlan.scopedPaths) : options.paths;
		const baselineId = approvedPlan?.baselineId ?? options.baselineId;
		await assertRootAnchored(layout, true);
		const { comparison, skipped, deleting, replacedDirs, structuralConflicts, externalConflicts } =
			await this.#evaluateRestore(layout, target, { paths, baselineId });

		if (approvedPlan) {
			const approvedRestored = new Set(approvedPlan.restored);
			const approvedDeleted = new Set(approvedPlan.deleted);
			const approvedSkipped = new Set(approvedPlan.skipped);
			const approvedConflicts = new Set(approvedPlan.conflicts);
			const drift = new Set<string>();
			for (const rel of structuralConflicts) {
				if (approvedSkipped.has(rel)) skipped.add(rel);
				else drift.add(rel);
			}
			const candidateWrites = comparison.writes.filter(rel => !skipped.has(rel) && !structuralConflicts.has(rel));
			const candidateDeletes = [...deleting];
			const candidateWriteSet = new Set(candidateWrites);
			const candidateDeleteSet = new Set(candidateDeletes);
			for (const rel of candidateWrites) {
				if (!approvedRestored.has(rel)) drift.add(rel);
			}
			for (const rel of candidateDeletes) {
				if (!approvedDeleted.has(rel)) drift.add(rel);
			}
			for (const rel of externalConflicts) {
				if (!approvedConflicts.has(rel)) drift.add(rel);
			}
			// Revalidate any previously approved write/delete that vanished from candidates (e.g. grew
			// past maxFileBytes, became ignored, or turned into an obstruction while the dialog was open).
			const disappeared = [
				...[...approvedRestored].filter(rel => !candidateWriteSet.has(rel)),
				...[...approvedDeleted].filter(rel => !candidateDeleteSet.has(rel)),
			];
			await forEachConcurrent(disappeared, async rel => {
				if (drift.has(rel)) return;
				const liveEntry = comparison.current.get(rel) ?? (await this.#statPath(layout, rel, new Set()));
				if (approvedDeleted.has(rel)) {
					if (liveEntry !== undefined) drift.add(rel);
					return;
				}
				const targetFile = fileAt(target, rel);
				if (!targetFile || !liveEntry || !(await this.#matchesFile(liveEntry, targetFile))) {
					drift.add(rel);
				}
			});
			const verifyPaths = new Set([...candidateWrites, ...candidateDeletes, ...externalConflicts]);
			await forEachConcurrent([...verifyPaths], async rel => {
				if (drift.has(rel)) return;
				const live = await fingerprintDiskEntry(comparison.current.get(rel), this.#maxFileBytes);
				if (!Object.hasOwn(approvedPlan.observedStates, rel) || live !== approvedPlan.observedStates[rel]) {
					drift.add(rel);
				}
			});
			if (drift.size > 0) throw new SnapshotConflictError([...drift].sort(comparePaths));
		} else if (force) {
			for (const rel of structuralConflicts) skipped.add(rel);
		} else {
			const allConflicts = new Set([...structuralConflicts, ...externalConflicts]);
			if (allConflicts.size > 0) throw new SnapshotConflictError([...allConflicts].sort(comparePaths));
		}
		const writes = comparison.writes.filter(rel => !skipped.has(rel) && !structuralConflicts.has(rel));
		const deletes = [...deleting].sort(comparePaths);
		await forEachConcurrent(writes, async rel => {
			const file = target.files[rel];
			if (!(await hasFileOfSize(path.join(layout.blobsDir, file.sha256), file.size))) {
				throw new Error(`Workspace snapshot ${target.id} is missing stored content for ${rel}`);
			}
		});
		const skippedPaths = [...skipped].sort(comparePaths);
		if (options.dryRun) {
			return { restored: writes, deleted: deletes, unchanged: comparison.unchanged, skipped: skippedPaths };
		}

		const deleted: string[] = [];
		await forEachConcurrent(deletes, async rel => {
			if (await removeRegularFile(layout, rel)) deleted.push(rel);
		});
		deleted.sort(comparePaths);
		await removeEmptiedDirs(layout, target, deleted, replacedDirs, writes);
		await forEachConcurrent(writes, rel => restoreFile(layout, rel, target.files[rel]));
		await this.#recordRestore(layout, target, writes, deleted, skippedPaths.length > 0, paths !== undefined);
		return { restored: writes, deleted, unchanged: comparison.unchanged, skipped: skippedPaths };
	}

	/**
	 * Record the state a restore left, derived from the latest record plus the restore's writes
	 * and removals (never a rescan, which would launder external edits into the agent's history).
	 * A `partial` restore names no target, so the turns it meant to undo stay undoable.
	 */
	async #recordRestore(
		layout: StoreLayout,
		target: WorkspaceSnapshotRecord,
		restored: readonly string[],
		deleted: readonly string[],
		partial: boolean,
		scoped: boolean,
	): Promise<void> {
		const base = this.#records.at(-1);
		if (!base) return;
		let files = base.files;
		let excluded = base.excluded;
		if (restored.length > 0 || deleted.length > 0) {
			const next = new Map(Object.entries(base.files));
			for (const rel of deleted) next.delete(rel);
			for (const rel of restored) next.set(rel, target.files[rel]);
			files = buildFiles(next, base.files);
			const changed = new Set([...restored, ...deleted]);
			if (base.excluded.some(rel => changed.has(rel))) excluded = base.excluded.filter(rel => !changed.has(rel));
		}
		const record: WorkspaceSnapshotRecord = {
			id: Snowflake.next(),
			sessionId: this.sessionId,
			kind: "restore",
			label: `${partial ? "partial restore" : "restore"} to ${target.label}`,
			createdAt: Date.now(),
			files,
			dirs: base.dirs,
			excluded,
		};
		if (!partial) {
			if (scoped) record.undoneCheckpointId = target.id;
			else record.restoredTo = target.id;
		}
		try {
			await this.#publish(layout, record, base);
		} catch (err) {
			logger.warn("Failed to persist workspace restore record", { id: record.id, error: String(err) });
		}
		this.#adopt(record);
	}
}

// ── helpers ──────────────────────────────────────────────────────────────────

function sha256Hex(data: Uint8Array | string): string {
	return new Bun.SHA256().update(data).digest("hex");
}

/** Code-unit order, stable across locales. */
function comparePaths(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function countOf(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function sanitizeDisplayPath(rel: string): string {
	const noAnsi = rel.includes("\x1b") ? Bun.stripANSI(rel) : rel;
	const escaped = noAnsi.replaceAll("\r", "\\r").replaceAll("\n", "\\n");
	return replaceTabs(sanitizeText(escaped));
}

function formatPathList(paths: readonly string[], shown: number): string {
	const head = paths.slice(0, shown).map(sanitizeDisplayPath).join(", ");
	return paths.length > shown ? `${head} and ${paths.length - shown} more` : head;
}

/**
 * Run `run` over `items`, at most {@link IO_CONCURRENCY} at once. After a failure no further
 * item starts, and the first error is rethrown only once every running item has settled, so
 * nothing keeps touching the disk after the call rejects.
 */
async function forEachConcurrent<T>(items: readonly T[], run: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	const failures: unknown[] = [];
	const worker = async (): Promise<void> => {
		while (failures.length === 0 && next < items.length) {
			try {
				await run(items[next++]);
			} catch (err) {
				failures.push(err);
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(IO_CONCURRENCY, items.length) }, worker));
	if (failures.length > 0) throw failures[0];
}

/** The filesystem root, the home directory, or a directory holding it (`/home`, `/Users`). */
async function isUnsnapshottableRoot(workdir: string): Promise<boolean> {
	if (path.parse(workdir).root === workdir) return true;
	const home = os.homedir();
	let realHome = home;
	try {
		realHome = await fs.realpath(home);
	} catch {
		// A missing home cannot equal an existing workdir by real path; compare the literal path.
	}
	const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
	const dir = caseInsensitive ? workdir.toLowerCase() : workdir;
	for (const candidate of [realHome, path.resolve(home)]) {
		const homeDir = caseInsensitive ? candidate.toLowerCase() : candidate;
		if (dir === homeDir || isStrictlyInside(dir, homeDir)) return true;
	}
	return false;
}

/** Real path of `target`, resolving its nearest existing ancestor when it does not exist yet. */
async function canonicalPath(target: string): Promise<string> {
	const resolved = path.resolve(target);
	try {
		return await fs.realpath(resolved);
	} catch (err) {
		if (!isEnoent(err)) throw err;
		const parent = path.dirname(resolved);
		if (parent === resolved) return resolved;
		return path.join(await canonicalPath(parent), path.basename(resolved));
	}
}

function isStrictlyInside(root: string, candidate: string): boolean {
	const relative = path.relative(root, candidate);
	return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** Workspace-relative path with forward slashes and no empty, `.` or `..` segments. */
function isValidRel(rel: string): boolean {
	if (rel.length === 0 || rel.includes("\0") || rel.includes("\\") || path.isAbsolute(rel)) return false;
	for (const segment of rel.split("/")) {
		if (segment === "" || segment === "." || segment === "..") return false;
	}
	return true;
}

/**
 * A glob matching the literal path `rel` (possibly with siblings): wildcard and class characters
 * become one-character classes, and braces, which the glob dialect counts even inside a class,
 * become `?`.
 */
function globLiteral(rel: string): string {
	return rel.replace(/[*?[]/g, char => `[${char}]`).replace(/[{}]/g, "?");
}

/** Whether discovery skips `rel`: it lies in the store root or under (or, as a directory, is) an ignored directory. */
function isPrunedRel(layout: StoreLayout, rel: string, isDir: boolean): boolean {
	if (layout.storeRel !== undefined && (rel === layout.storeRel || rel.startsWith(`${layout.storeRel}/`))) {
		return true;
	}
	const segments = rel.split("/");
	const dirSegments = isDir ? segments.length : segments.length - 1;
	for (let i = 0; i < dirSegments; i++) {
		if (Object.hasOwn(IGNORED_DIR_NAMES, segments[i])) return true;
	}
	return false;
}

function isIgnoreRuleFile(rel: string): boolean {
	return Object.hasOwn(IGNORE_RULE_FILE_NAMES, rel.slice(rel.lastIndexOf("/") + 1));
}

/** Workspace-relative directories containing `rel`, nearest first. */
function ancestorDirs(rel: string): string[] {
	const dirs: string[] = [];
	for (let slash = rel.lastIndexOf("/"); slash > 0; slash = rel.lastIndexOf("/", slash - 1)) {
		dirs.push(rel.slice(0, slash));
	}
	return dirs;
}

function fileAt(record: WorkspaceSnapshotRecord, rel: string): WorkspaceSnapshotFile | undefined {
	return Object.hasOwn(record.files, rel) ? record.files[rel] : undefined;
}

const excludedSets = new WeakMap<WorkspaceSnapshotRecord, ReadonlySet<string>>();

function excludedSet(record: WorkspaceSnapshotRecord): ReadonlySet<string> {
	let set = excludedSets.get(record);
	if (!set) {
		set = new Set(record.excluded);
		excludedSets.set(record, set);
	}
	return set;
}

/** Whether two records captured the same state of `rel`; uncaptured (excluded) content never compares equal. */
function sameRecordedState(a: WorkspaceSnapshotRecord, b: WorkspaceSnapshotRecord, rel: string): boolean {
	const fileA = fileAt(a, rel);
	const fileB = fileAt(b, rel);
	if (fileA || fileB) {
		return fileA !== undefined && fileB !== undefined && fileA.sha256 === fileB.sha256 && fileA.mode === fileB.mode;
	}
	return !excludedSet(a).has(rel) && !excludedSet(b).has(rel);
}

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

async function lstatIfExists(abs: string): Promise<Stats | undefined> {
	try {
		return await fs.lstat(abs);
	} catch (err) {
		if (isEnoent(err) || isEnotdir(err)) return undefined;
		throw err;
	}
}

async function hasFileOfSize(file: string, size: number): Promise<boolean> {
	const stat = await lstatIfExists(file);
	return stat?.isFile() === true && stat.size === size;
}

/**
 * Whether every existing directory of the store is a real directory at its own canonical path,
 * so no symlink redirects reads or writes outside the store root. Missing ones are fine.
 */
async function storeDirsIntact(layout: StoreLayout): Promise<boolean> {
	for (const dir of layout.storeDirs) {
		const stat = await lstatIfExists(dir);
		if (stat && (!stat.isDirectory() || (await fs.realpath(dir)) !== dir)) return false;
	}
	return true;
}

/**
 * Content-based disk state fingerprint used to bind user confirmation to the exact files reviewed.
 * Streams regular files within `maxBytes` through a bounded 64 KiB buffer and hashes only bounded
 * head/tail slices plus stat metadata for oversized replacements so planning never buffers huge files.
 */
async function fingerprintDiskEntry(entry: DiskEntry | undefined, maxBytes: number): Promise<string | null> {
	if (!entry) return null;
	if (entry.kind !== "file") return `other:${entry.mode}:${entry.size}:${entry.mtimeMs}`;
	let handle: fs.FileHandle;
	try {
		handle = await fs.open(entry.abs, READ_NOFOLLOW_FLAGS);
	} catch (err) {
		if (isEnoent(err) || isEnotdir(err)) return null;
		if (isEisdir(err) || hasFsCode(err, "ELOOP")) return "excluded";
		throw err;
	}
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) return "excluded";
		const mode = stat.mode & 0o777;
		const CHUNK = 64 * 1024;
		const buf = new Uint8Array(CHUNK);
		const hasher = new Bun.SHA256();
		if (stat.size > maxBytes) {
			const head = await handle.read(buf, 0, Math.min(CHUNK, stat.size), 0);
			if (head.bytesRead > 0) hasher.update(buf.subarray(0, head.bytesRead));
			if (stat.size > CHUNK) {
				const tailOffset = Math.max(CHUNK, stat.size - CHUNK);
				const tail = await handle.read(buf, 0, Math.min(CHUNK, stat.size - tailOffset), tailOffset);
				if (tail.bytesRead > 0) hasher.update(buf.subarray(0, tail.bytesRead));
			}
			return `oversized:${mode}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${hasher.digest("hex")}`;
		}
		let offset = 0;
		while (offset <= maxBytes) {
			const { bytesRead } = await handle.read(buf, 0, CHUNK, offset);
			if (bytesRead === 0) return `file:${mode}:${offset}:${hasher.digest("hex")}`;
			offset += bytesRead;
			if (offset > maxBytes) {
				const freshStat = await handle.stat();
				return `oversized:${mode}:${freshStat.size}:${freshStat.mtimeMs}:${freshStat.ctimeMs}:${hasher.digest("hex")}`;
			}
			hasher.update(buf.subarray(0, bytesRead));
		}
		return `oversized:${mode}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${hasher.digest("hex")}`;
	} finally {
		await handle.close();
	}
}

/**
 * Read a regular file without following a symlink swapped in after discovery, refreshing
 * `entry`'s stat from the open handle. `"excluded"` when it is no longer a regular file
 * within `maxBytes`; `"gone"` when it vanished.
 */
async function readRegularFile(
	entry: DiskEntry,
	maxBytes: number | undefined,
): Promise<Uint8Array | "excluded" | "gone"> {
	let handle: fs.FileHandle;
	try {
		handle = await fs.open(entry.abs, READ_NOFOLLOW_FLAGS);
	} catch (err) {
		if (isEnoent(err) || isEnotdir(err)) return "gone";
		if (isEisdir(err) || hasFsCode(err, "ELOOP")) return "excluded";
		throw err;
	}
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) return "excluded";
		entry.size = stat.size;
		entry.mode = stat.mode & 0o777;
		entry.mtimeMs = stat.mtimeMs;
		entry.ctimeMs = stat.ctimeMs;
		if (maxBytes !== undefined && stat.size > maxBytes) return "excluded";
		const bytes = await handle.readFile();
		if (maxBytes !== undefined && bytes.length > maxBytes) return "excluded";
		return bytes;
	} finally {
		await handle.close();
	}
}

/**
 * Record `sha256` as `entry`'s content unless the file changed too recently for its stat to
 * prove a later write. Returns whether the cache changed.
 */
function rememberStat(cache: Map<string, StatCacheEntry>, entry: DiskEntry, sha256: string): boolean {
	if (Date.now() - Math.max(entry.mtimeMs, entry.ctimeMs) < STAT_CACHE_RACY_WINDOW_MS) return false;
	const prior = cache.get(entry.rel);
	if (
		prior &&
		prior.sha256 === sha256 &&
		prior.size === entry.size &&
		prior.mtimeMs === entry.mtimeMs &&
		prior.ctimeMs === entry.ctimeMs
	) {
		return false;
	}
	cache.set(entry.rel, { mtimeMs: entry.mtimeMs, ctimeMs: entry.ctimeMs, size: entry.size, sha256 });
	return true;
}

function sameStatCache(a: ReadonlyMap<string, StatCacheEntry>, b: ReadonlyMap<string, StatCacheEntry>): boolean {
	if (a.size !== b.size) return false;
	for (const [rel, entry] of b) {
		const other = a.get(rel);
		if (
			!other ||
			other.sha256 !== entry.sha256 ||
			other.size !== entry.size ||
			other.mtimeMs !== entry.mtimeMs ||
			other.ctimeMs !== entry.ctimeMs
		) {
			return false;
		}
	}
	return true;
}

async function loadStatCache(file: string): Promise<Map<string, StatCacheEntry>> {
	const cache = new Map<string, StatCacheEntry>();
	let raw: unknown;
	try {
		raw = await Bun.file(file).json();
	} catch (err) {
		if (!isEnoent(err))
			logger.debug("Ignoring unreadable workspace snapshot stat cache", { file, error: String(err) });
		return cache;
	}
	if (!isRecord(raw)) return cache;
	for (const [rel, value] of Object.entries(raw)) {
		if (!isValidRel(rel) || !isRecord(value)) continue;
		const { mtimeMs, ctimeMs, size, sha256 } = value;
		if (
			typeof mtimeMs === "number" &&
			typeof ctimeMs === "number" &&
			typeof size === "number" &&
			typeof sha256 === "string" &&
			HASH_RE.test(sha256)
		) {
			cache.set(rel, { mtimeMs, ctimeMs, size, sha256 });
		}
	}
	return cache;
}

/**
 * Sorted, null-prototype file map (a file may be named `__proto__`). Reuses `previous` whole
 * when nothing changed, and its entry objects otherwise, so unchanged turns share memory.
 */
function buildFiles(
	stored: ReadonlyMap<string, WorkspaceSnapshotFile>,
	previous: Record<string, WorkspaceSnapshotFile> | undefined,
): Record<string, WorkspaceSnapshotFile> {
	const files: Record<string, WorkspaceSnapshotFile> = Object.create(null);
	let same = previous !== undefined && Object.keys(previous).length === stored.size;
	for (const [rel, file] of [...stored].sort(([a], [b]) => comparePaths(a, b))) {
		const prior = previous && Object.hasOwn(previous, rel) ? previous[rel] : undefined;
		if (prior && prior.sha256 === file.sha256 && prior.mode === file.mode && prior.size === file.size) {
			files[rel] = prior;
		} else {
			files[rel] = file;
			same = false;
		}
	}
	return same && previous ? previous : files;
}

function parseFiles(raw: unknown): Record<string, WorkspaceSnapshotFile> | undefined {
	if (!isRecord(raw)) return undefined;
	const files: Record<string, WorkspaceSnapshotFile> = Object.create(null);
	for (const [rel, value] of Object.entries(raw)) {
		if (!isValidRel(rel) || !isRecord(value)) return undefined;
		const { sha256, mode, size } = value;
		if (typeof sha256 !== "string" || !HASH_RE.test(sha256) || typeof mode !== "number" || typeof size !== "number") {
			return undefined;
		}
		files[rel] = { sha256, mode, size };
	}
	return files;
}

function parseManifest(raw: unknown): Manifest | undefined {
	if (!isRecord(raw) || !Array.isArray(raw.dirs)) return undefined;
	const files = parseFiles(raw.files);
	if (!files) return undefined;
	return { files, dirs: raw.dirs.filter((rel): rel is string => typeof rel === "string" && isValidRel(rel)) };
}

/** Parse a persisted record whose `files` and `dirs` live in the manifest named by `manifestSha256`. */
function parseRecord(raw: unknown): WorkspaceSnapshotRecord | undefined {
	if (!isRecord(raw)) return undefined;
	const {
		id,
		sessionId,
		entryId,
		kind,
		label,
		createdAt,
		excluded,
		manifestSha256,
		restoredTo,
		undoneCheckpointId,
		checkpointId,
	} = raw;
	if (
		typeof id !== "string" ||
		!SNAPSHOT_ID_RE.test(id) ||
		typeof sessionId !== "string" ||
		typeof label !== "string" ||
		typeof createdAt !== "number" ||
		!Array.isArray(excluded) ||
		typeof manifestSha256 !== "string" ||
		!HASH_RE.test(manifestSha256) ||
		(entryId !== undefined && typeof entryId !== "string") ||
		(restoredTo !== undefined && typeof restoredTo !== "string") ||
		(undoneCheckpointId !== undefined && typeof undoneCheckpointId !== "string") ||
		(checkpointId !== undefined && typeof checkpointId !== "string")
	) {
		return undefined;
	}
	const record: WorkspaceSnapshotRecord = {
		id,
		sessionId,
		kind: kind === "baseline" || kind === "restore" ? kind : "checkpoint",
		label,
		createdAt,
		files: Object.create(null),
		dirs: [],
		excluded: excluded.filter((rel): rel is string => typeof rel === "string" && isValidRel(rel)),
		manifestSha256,
	};
	if (typeof entryId === "string") record.entryId = entryId;
	if (typeof restoredTo === "string") record.restoredTo = restoredTo;
	if (typeof undoneCheckpointId === "string") record.undoneCheckpointId = undoneCheckpointId;
	if (typeof checkpointId === "string") record.checkpointId = checkpointId;
	return record;
}

/** The persisted form of `record`: its manifest replaces the file map. */
function serializeRecord(record: WorkspaceSnapshotRecord): string {
	return JSON.stringify({
		id: record.id,
		sessionId: record.sessionId,
		entryId: record.entryId,
		kind: record.kind,
		label: record.label,
		createdAt: record.createdAt,
		manifestSha256: record.manifestSha256,
		excluded: record.excluded,
		restoredTo: record.restoredTo,
		undoneCheckpointId: record.undoneCheckpointId,
		checkpointId: record.checkpointId,
	});
}

function recordPath(layout: StoreLayout, id: string): string {
	return path.join(layout.snapshotsDir, `${id}.json`);
}

function manifestPath(layout: StoreLayout, sha256: string): string {
	return path.join(layout.manifestsDir, `${sha256}.json`);
}

function stagingPath(target: string): string {
	return path.join(path.dirname(target), `.${path.basename(target)}.${Snowflake.next()}.tmp`);
}

/** Publish `data` at `target` owner-only via a staged file and rename, so readers never see a partial write. */
async function writeFileAtomic(target: string, data: Uint8Array | string): Promise<void> {
	const temp = stagingPath(target);
	try {
		const handle = await fs.open(temp, "wx", STORE_FILE_MODE);
		try {
			await handle.writeFile(data);
		} finally {
			await handle.close();
		}
		await fs.rename(temp, target);
	} catch (err) {
		await fs.rm(temp, { force: true });
		throw err;
	}
}

/** Throw unless the workspace root is still the directory the store anchored; `canonical` also re-resolves its real path. */
async function assertRootAnchored(layout: StoreLayout, canonical: boolean): Promise<void> {
	const stat = await lstatIfExists(layout.workdir);
	if (
		stat?.isDirectory() &&
		stat.dev === layout.rootDev &&
		stat.ino === layout.rootIno &&
		(!canonical || (await fs.realpath(layout.workdir)) === layout.workdir)
	) {
		return;
	}
	throw new Error(`Workspace root ${layout.workdir} was replaced or moved; refusing to restore`);
}

/**
 * Check, right before mutating `rel`, that the root is still the anchored directory and every
 * parent of `rel` is a real directory under it. With `create`, missing parents are made;
 * without, `false` means one is missing (so `rel` is too).
 */
async function anchorParents(layout: StoreLayout, rel: string, create: boolean): Promise<boolean> {
	if (!isValidRel(rel)) throw new Error(`Refusing to restore invalid path ${rel}`);
	await assertRootAnchored(layout, false);
	const segments = rel.split("/");
	let dir = layout.workdir;
	for (let i = 0; i < segments.length - 1; i++) {
		dir = path.join(dir, segments[i]);
		let stat = await lstatIfExists(dir);
		if (!stat) {
			if (!create) return false;
			try {
				await fs.mkdir(dir);
			} catch (err) {
				if (!isEexist(err)) throw err;
			}
			stat = await lstatIfExists(dir);
		}
		if (!stat?.isDirectory()) throw new Error(`Refusing to restore through non-directory ${dir}`);
	}
	return true;
}

/**
 * Whether changing `rel` stays inside the workspace: no parent is a symlink, and a parent that
 * is not a directory is itself being deleted (so the restore can put a directory there).
 */
async function parentsStayInside(workdir: string, rel: string, deleting: ReadonlySet<string>): Promise<boolean> {
	if (!isValidRel(rel) || !isStrictlyInside(workdir, path.resolve(workdir, rel))) return false;
	const segments = rel.split("/");
	let dir = workdir;
	for (let i = 0; i < segments.length - 1; i++) {
		dir = path.join(dir, segments[i]);
		const stat = await lstatIfExists(dir);
		if (!stat) return true;
		if (stat.isSymbolicLink()) return false;
		if (!stat.isDirectory()) return deleting.has(segments.slice(0, i + 1).join("/"));
	}
	return true;
}

/**
 * The directories at and under `rel` when every file in them is one this restore deletes, so
 * removing them loses nothing; `undefined` when anything else lives there (an ignored or
 * excluded file, a symlink, a special file).
 */
async function directoryClearedBy(
	workdir: string,
	rel: string,
	deleting: ReadonlySet<string>,
): Promise<string[] | undefined> {
	const dirs: string[] = [];
	const pending = [rel];
	for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
		dirs.push(dir);
		let children: Dirent[];
		try {
			children = await fs.readdir(path.join(workdir, dir), { withFileTypes: true });
		} catch (err) {
			if (isEnoent(err) || isEnotdir(err)) continue;
			throw err;
		}
		for (const child of children) {
			const childRel = `${dir}/${child.name}`;
			if (child.isDirectory()) pending.push(childRel);
			else if (!child.isFile() || !deleting.has(childRel)) return undefined;
		}
	}
	return dirs;
}

/** Unlink `rel` if it is still a regular file. */
async function removeRegularFile(layout: StoreLayout, rel: string): Promise<boolean> {
	if (!(await anchorParents(layout, rel, false))) return false;
	const abs = path.join(layout.workdir, rel);
	const stat = await lstatIfExists(abs);
	if (!stat?.isFile()) return false;
	try {
		await fs.unlink(abs);
		return true;
	} catch (err) {
		if (isEnoent(err)) return false;
		throw err;
	}
}

/**
 * Remove directories the restore emptied, deepest first: ancestors of deleted files and the
 * directories that held a restored file's place. Directories present when `target` was taken
 * (recorded, or holding one of its paths) and those holding a restored file stay.
 */
async function removeEmptiedDirs(
	layout: StoreLayout,
	target: WorkspaceSnapshotRecord,
	deleted: readonly string[],
	replacedDirs: readonly string[],
	restored: readonly string[],
): Promise<void> {
	const candidates = new Set(replacedDirs);
	for (const rel of deleted) for (const dir of ancestorDirs(rel)) candidates.add(dir);
	if (candidates.size === 0) return;
	const keep = new Set(target.dirs);
	for (const paths of [Object.keys(target.files), target.excluded, restored]) {
		for (const rel of paths) for (const dir of ancestorDirs(rel)) keep.add(dir);
	}
	const ordered = [...candidates]
		.filter(dir => !keep.has(dir))
		.sort((a, b) => b.split("/").length - a.split("/").length || comparePaths(a, b));
	for (const rel of ordered) {
		if (!(await anchorParents(layout, rel, false))) continue;
		const abs = path.join(layout.workdir, rel);
		if (!(await lstatIfExists(abs))?.isDirectory()) continue;
		try {
			await fs.rmdir(abs);
		} catch (err) {
			if (!isEnoent(err) && !isEexist(err) && !hasFsCode(err, "ENOTEMPTY")) throw err;
		}
	}
}

/** Atomically replace `rel` with its snapshotted bytes, cloning the blob where the filesystem supports it. */
async function restoreFile(layout: StoreLayout, rel: string, file: WorkspaceSnapshotFile): Promise<void> {
	await anchorParents(layout, rel, true);
	const abs = path.join(layout.workdir, rel);
	const temp = stagingPath(abs);
	try {
		await fs.copyFile(path.join(layout.blobsDir, file.sha256), temp, fs.constants.COPYFILE_FICLONE);
		await fs.chmod(temp, file.mode & 0o777);
		await fs.rename(temp, abs);
	} catch (err) {
		await fs.rm(temp, { force: true });
		throw err;
	}
}

const SESSION_INDEX_FILE_RE = /^([0-9a-f]{32})\.idx$/;
const SNAPSHOT_STAGING_RE = /^\..*\.[0-9a-f]+\.tmp$/i;

export interface WorkspaceSnapshotGcOptions {
	/** Directory holding per-workspace stores. Default `<getAgentDir()>/snapshots`. */
	storeRoot?: string;
	/** Live or retained session IDs whose snapshot indexes and reachable objects must be preserved. */
	liveSessionIds: ReadonlySet<string>;
	/** Delete orphaned files and empty workspace directories when `true`; dry-run when `false`. Default `false`. */
	apply?: boolean;
	/** Minimum file age (ms) before an orphaned index or unreferenced object is eligible for deletion. Default `0`. */
	minAgeMs?: number;
	/** Reference epoch timestamp (ms) for `minAgeMs`. Default `Date.now()`. */
	nowMs?: number;
}

export interface WorkspaceSnapshotGcResult {
	workspaces: number;
	wouldRemoveWorkspaces: number;
	removedWorkspaces: number;
	wouldDeleteIndexes: number;
	deletedIndexes: number;
	wouldDeleteRecords: number;
	deletedRecords: number;
	wouldDeleteManifests: number;
	deletedManifests: number;
	wouldDeleteBlobs: number;
	deletedBlobs: number;
	bytes: number;
	errors: string[];
}

/**
 * Mark-and-sweep workspace snapshot stores under `storeRoot` (`<agentDir>/snapshots`).
 * Removes session index files whose session ID is no longer in `liveSessionIds` (and older than
 * `minAgeMs`), sweeps unreferenced snapshot records, manifests, and blobs, and removes empty
 * workspace snapshot directories.
 */
export async function gcWorkspaceSnapshots(options: WorkspaceSnapshotGcOptions): Promise<WorkspaceSnapshotGcResult> {
	const apply = options.apply === true;
	const minAgeMs = Math.max(0, options.minAgeMs ?? 0);
	const nowMs = options.nowMs ?? Date.now();
	const cutoffMs = minAgeMs > 0 ? nowMs - minAgeMs : Number.POSITIVE_INFINITY;
	const result: WorkspaceSnapshotGcResult = {
		workspaces: 0,
		wouldRemoveWorkspaces: 0,
		removedWorkspaces: 0,
		wouldDeleteIndexes: 0,
		deletedIndexes: 0,
		wouldDeleteRecords: 0,
		deletedRecords: 0,
		wouldDeleteManifests: 0,
		deletedManifests: 0,
		wouldDeleteBlobs: 0,
		deletedBlobs: 0,
		bytes: 0,
		errors: [],
	};

	const rawRoot = options.storeRoot ?? path.join(getAgentDir(), "snapshots");
	const rootStat = await lstatIfExists(rawRoot);
	if (!rootStat) return result;
	if (!rootStat.isDirectory()) {
		result.errors.push(`${rawRoot}: snapshot store root is not a directory`);
		return result;
	}
	let storeRoot: string;
	try {
		storeRoot = await fs.realpath(rawRoot);
	} catch (err) {
		if (isEnoent(err)) return result;
		result.errors.push(`${rawRoot}: ${errorMessage(err)}`);
		return result;
	}

	let workspaceEntries: Dirent[];
	try {
		workspaceEntries = await fs.readdir(storeRoot, { withFileTypes: true });
	} catch (err) {
		if (isEnoent(err)) return result;
		result.errors.push(`${storeRoot}: ${errorMessage(err)}`);
		return result;
	}

	const liveIndexHashes = new Set<string>();
	for (const sessionId of options.liveSessionIds) {
		liveIndexHashes.add(sha256Hex(sessionId).slice(0, 32));
	}
	const isOldEnough = (mtimeMs: number): boolean => minAgeMs === 0 || mtimeMs <= cutoffMs;

	for (const entry of workspaceEntries) {
		if (!entry.isDirectory()) continue;
		const storeDir = path.join(storeRoot, entry.name);
		result.workspaces += 1;
		await gcWorkspaceStoreDir(storeDir, liveIndexHashes, apply, isOldEnough, result);
	}
	return result;
}

async function readdirNamesIfPresent(dir: string, errors: string[]): Promise<string[] | undefined> {
	try {
		return await fs.readdir(dir);
	} catch (err) {
		if (isEnoent(err)) return [];
		errors.push(`${dir}: ${errorMessage(err)}`);
		return undefined;
	}
}

async function unlinkIfPresent(file: string, errors: string[]): Promise<boolean> {
	try {
		await fs.unlink(file);
		return true;
	} catch (err) {
		if (isEnoent(err)) return false;
		errors.push(`${file}: ${errorMessage(err)}`);
		return false;
	}
}

async function rmdirIfEmpty(dir: string): Promise<"removed" | "missing" | "nonempty"> {
	try {
		await fs.rmdir(dir);
		return "removed";
	} catch (err) {
		if (isEnoent(err)) return "missing";
		if (hasFsCode(err, "ENOTEMPTY") || isEexist(err)) return "nonempty";
		throw err;
	}
}

async function gcWorkspaceStoreDir(
	storeDir: string,
	liveIndexHashes: ReadonlySet<string>,
	apply: boolean,
	isOldEnough: (mtimeMs: number) => boolean,
	result: WorkspaceSnapshotGcResult,
): Promise<void> {
	const errorsBefore = result.errors.length;
	const sessionsDir = path.join(storeDir, "sessions");
	const snapshotsDir = path.join(storeDir, "snapshots");
	const manifestsDir = path.join(storeDir, "manifests");
	const blobsDir = path.join(storeDir, "blobs");
	const subdirs = [sessionsDir, snapshotsDir, manifestsDir, blobsDir];

	try {
		const stat = await lstatIfExists(storeDir);
		if (!stat?.isDirectory() || (await fs.realpath(storeDir)) !== storeDir) {
			result.errors.push(`${storeDir}: workspace snapshot store is redirected`);
			return;
		}
		for (const dir of subdirs) {
			const subStat = await lstatIfExists(dir);
			if (subStat && (!subStat.isDirectory() || (await fs.realpath(dir)) !== dir)) {
				result.errors.push(`${dir}: workspace snapshot directory is redirected`);
				return;
			}
		}
	} catch (err) {
		result.errors.push(`${storeDir}: ${errorMessage(err)}`);
		return;
	}

	// 1. Session indexes -> referenced snapshot record IDs.
	const sessionFiles = await readdirNamesIfPresent(sessionsDir, result.errors);
	if (!sessionFiles) return;
	let keptSessions = 0;
	let indexReadFailed = false;
	const referencedRecords = new Set<string>();
	for (const name of sessionFiles) {
		const abs = path.join(sessionsDir, name);
		const stat = await lstatIfExists(abs);
		if (!stat) continue;
		if (!stat.isFile()) {
			keptSessions += 1;
			continue;
		}
		if (SNAPSHOT_STAGING_RE.test(name)) {
			if (isOldEnough(stat.mtimeMs)) {
				result.bytes += stat.size;
				if (apply && !(await unlinkIfPresent(abs, result.errors))) keptSessions += 1;
			} else {
				keptSessions += 1;
			}
			continue;
		}
		const match = SESSION_INDEX_FILE_RE.exec(name);
		if (!match) {
			keptSessions += 1;
			continue;
		}
		const isKept = liveIndexHashes.has(match[1]) || !isOldEnough(stat.mtimeMs);
		if (isKept) {
			keptSessions += 1;
			try {
				const lines = (await Bun.file(abs).text()).split("\n");
				const start = lines[0]?.startsWith("{") ? 1 : 0;
				for (let i = start; i < lines.length; i++) {
					const id = lines[i].trim();
					if (SNAPSHOT_ID_RE.test(id)) referencedRecords.add(id);
				}
			} catch (err) {
				if (!isEnoent(err)) {
					result.errors.push(`${abs}: ${errorMessage(err)}`);
					indexReadFailed = true;
				}
			}
			continue;
		}
		result.wouldDeleteIndexes += 1;
		result.bytes += stat.size;
		if (apply) {
			if (await unlinkIfPresent(abs, result.errors)) result.deletedIndexes += 1;
			else keptSessions += 1;
		}
	}
	if (indexReadFailed) return;

	// 2. Snapshot records -> referenced manifest SHA-256s.
	const snapshotFiles = await readdirNamesIfPresent(snapshotsDir, result.errors);
	if (!snapshotFiles) return;
	let keptRecords = 0;
	let recordReadFailed = false;
	const referencedManifests = new Set<string>();
	for (const name of snapshotFiles) {
		const abs = path.join(snapshotsDir, name);
		const stat = await lstatIfExists(abs);
		if (!stat) continue;
		if (!stat.isFile()) {
			keptRecords += 1;
			continue;
		}
		if (SNAPSHOT_STAGING_RE.test(name)) {
			if (isOldEnough(stat.mtimeMs)) {
				result.bytes += stat.size;
				if (apply && !(await unlinkIfPresent(abs, result.errors))) keptRecords += 1;
			} else {
				keptRecords += 1;
			}
			continue;
		}
		const id = name.endsWith(".json") ? name.slice(0, -5) : undefined;
		if (!id || !SNAPSHOT_ID_RE.test(id)) {
			keptRecords += 1;
			continue;
		}
		const isKept = referencedRecords.has(id) || !isOldEnough(stat.mtimeMs);
		if (isKept) {
			keptRecords += 1;
			try {
				const record = parseRecord(await Bun.file(abs).json());
				if (record?.manifestSha256) {
					referencedManifests.add(record.manifestSha256);
				} else {
					result.errors.push(`${abs}: invalid workspace snapshot record`);
					recordReadFailed = true;
				}
			} catch (err) {
				if (!isEnoent(err)) {
					result.errors.push(`${abs}: ${errorMessage(err)}`);
					recordReadFailed = true;
				}
			}
			continue;
		}
		result.wouldDeleteRecords += 1;
		result.bytes += stat.size;
		if (apply) {
			if (await unlinkIfPresent(abs, result.errors)) result.deletedRecords += 1;
			else keptRecords += 1;
		}
	}
	if (recordReadFailed) return;

	// 3. Manifests -> referenced blob SHA-256s.
	const manifestFiles = await readdirNamesIfPresent(manifestsDir, result.errors);
	if (!manifestFiles) return;
	let keptManifests = 0;
	let manifestReadFailed = false;
	const referencedBlobs = new Set<string>();
	for (const name of manifestFiles) {
		const abs = path.join(manifestsDir, name);
		const stat = await lstatIfExists(abs);
		if (!stat) continue;
		if (!stat.isFile()) {
			keptManifests += 1;
			continue;
		}
		if (SNAPSHOT_STAGING_RE.test(name)) {
			if (isOldEnough(stat.mtimeMs)) {
				result.bytes += stat.size;
				if (apply && !(await unlinkIfPresent(abs, result.errors))) keptManifests += 1;
			} else {
				keptManifests += 1;
			}
			continue;
		}
		const sha256 = name.endsWith(".json") ? name.slice(0, -5) : undefined;
		if (!sha256 || !HASH_RE.test(sha256)) {
			keptManifests += 1;
			continue;
		}
		const isKept = referencedManifests.has(sha256) || !isOldEnough(stat.mtimeMs);
		if (isKept) {
			keptManifests += 1;
			try {
				const manifest = parseManifest(await Bun.file(abs).json());
				if (manifest) {
					for (const file of Object.values(manifest.files)) referencedBlobs.add(file.sha256);
				} else {
					result.errors.push(`${abs}: invalid workspace snapshot manifest`);
					manifestReadFailed = true;
				}
			} catch (err) {
				if (!isEnoent(err)) {
					result.errors.push(`${abs}: ${errorMessage(err)}`);
					manifestReadFailed = true;
				}
			}
			continue;
		}
		result.wouldDeleteManifests += 1;
		result.bytes += stat.size;
		if (apply) {
			if (await unlinkIfPresent(abs, result.errors)) result.deletedManifests += 1;
			else keptManifests += 1;
		}
	}
	if (manifestReadFailed) return;

	// 4. Blobs.
	const blobFiles = await readdirNamesIfPresent(blobsDir, result.errors);
	if (!blobFiles) return;
	let keptBlobs = 0;
	for (const name of blobFiles) {
		const abs = path.join(blobsDir, name);
		const stat = await lstatIfExists(abs);
		if (!stat) continue;
		if (!stat.isFile()) {
			keptBlobs += 1;
			continue;
		}
		if (SNAPSHOT_STAGING_RE.test(name)) {
			if (isOldEnough(stat.mtimeMs)) {
				result.bytes += stat.size;
				if (apply && !(await unlinkIfPresent(abs, result.errors))) keptBlobs += 1;
			} else {
				keptBlobs += 1;
			}
			continue;
		}
		if (!HASH_RE.test(name)) {
			keptBlobs += 1;
			continue;
		}
		const isKept = referencedBlobs.has(name) || !isOldEnough(stat.mtimeMs);
		if (isKept) {
			keptBlobs += 1;
			continue;
		}
		result.wouldDeleteBlobs += 1;
		result.bytes += stat.size;
		if (apply) {
			if (await unlinkIfPresent(abs, result.errors)) result.deletedBlobs += 1;
			else keptBlobs += 1;
		}
	}

	// 5. Remove empty workspace snapshot directories (and their stat-cache.json).
	if (
		keptSessions > 0 ||
		keptRecords > 0 ||
		keptManifests > 0 ||
		keptBlobs > 0 ||
		result.errors.length > errorsBefore
	) {
		return;
	}
	const topEntries = await readdirNamesIfPresent(storeDir, result.errors);
	if (!topEntries) return;
	const removableTopFiles: Array<{ abs: string; size: number }> = [];
	for (const name of topEntries) {
		if (name === "sessions" || name === "snapshots" || name === "manifests" || name === "blobs") continue;
		const abs = path.join(storeDir, name);
		const stat = await lstatIfExists(abs);
		if (!stat) continue;
		if (
			stat.isFile() &&
			(name === "stat-cache.json" || SNAPSHOT_STAGING_RE.test(name)) &&
			isOldEnough(stat.mtimeMs)
		) {
			removableTopFiles.push({ abs, size: stat.size });
			continue;
		}
		return;
	}
	for (const file of removableTopFiles) result.bytes += file.size;
	result.wouldRemoveWorkspaces += 1;
	if (!apply) return;
	try {
		for (const dir of subdirs) {
			if ((await rmdirIfEmpty(dir)) === "nonempty") return;
		}
		for (const file of removableTopFiles) {
			if (!(await unlinkIfPresent(file.abs, result.errors))) return;
		}
		if ((await rmdirIfEmpty(storeDir)) === "removed") {
			result.removedWorkspaces += 1;
		}
	} catch (err) {
		result.errors.push(`${storeDir}: ${errorMessage(err)}`);
	}
}
