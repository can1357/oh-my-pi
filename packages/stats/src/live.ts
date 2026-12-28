/**
 * Live ingest for a running dashboard: background session sync, rollup
 * refresh, and a status stream the client subscribes to (`/api/events`).
 *
 * The dashboard never waits for ingest. {@link StatsLive.start} kicks a full
 * sync in the background and watches the sessions directory; changed
 * transcripts are re-synced (only those files) shortly after they are written.
 * macOS and Windows report no watch event for appends through a descriptor the
 * writer keeps open, as a running session's, so recently written transcripts are
 * polled too while a page is connected.
 * Every batch that changes stored rows bumps {@link LiveStatus.version}
 * (throttled), so open pages refetch and fill in while parsing is still
 * running; syncs that change nothing leave the version alone.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getSessionsDir, hasFsCode, isEacces, isEnoent, logger } from "@oh-my-pi/pi-utils";
import { statSessionFiles, syncAllSessions } from "./aggregator";
import { getDataVersion, getFileMtimes, initDb } from "./db";
import { isExcludedTranscriptPath } from "./parser";
import { getRollupStatus, refreshRollups } from "./rollup";
import type { LiveStatus, LiveSyncStatus } from "./shared-types";

/** Wait this long after the last transcript write before syncing it. */
const WATCH_DEBOUNCE_MS = 800;
/** Sync pending writes at most this long after the first, even while agents keep writing (the debounce never settles). */
const WATCH_MAX_WAIT_MS = 5000;
/** How often recently written transcripts are checked for writes the watcher did not report. */
const POLL_INTERVAL_MS = 1000;
/** Transcripts written this recently are polled; older ones wait for the watcher or the full resync. */
const POLL_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Spacing from the end of one full resync to the start of the next, catching anything the watcher missed. */
const FULL_SYNC_INTERVAL_MS = 5 * 60 * 1000;
/** Minimum spacing of `version` bumps; each bump makes open pages refetch. */
const VERSION_THROTTLE_MS = 1000;
/**
 * The same while a full sync runs. Pages rebuild on the thread that ingests, so a catch-up over many transcripts would
 * otherwise spend most of its time serving refetches; the held-back bump lands when the sync ends.
 */
const SYNCING_VERSION_THROTTLE_MS = 15_000;
/** Delay before retrying a failed sync (typically a lock held by another omp process) or a transcript one skipped. */
const SYNC_RETRY_MS = 10_000;
/** Minimum spacing of progress-only status events. */
const PROGRESS_THROTTLE_MS = 150;

/** Receives each distinct status and its JSON serialization (shared by every listener). */
type Listener = (status: LiveStatus, frame: string) => void;

/** A transcript the poll watches for writes. */
interface PolledFile {
	/** The mtime its stored rows were read at; 0 before the first. Only a committed ingest moves it. */
	storedMs: number;
	/** Set when the poll offers it to a sync and cleared when that stores it, so a sync that skipped it is repeated then. */
	retryAt?: number;
	/** Delay that led to `retryAt`; doubles up to the full resync interval while syncs keep skipping it. */
	retryMs?: number;
}

/** One per process; owned by the dashboard server (see `startServer`). */
export class StatsLive {
	#version = 1;
	#sync: LiveSyncStatus = { phase: "idle", current: 0, total: 0, processed: 0, lastSyncedAt: null, error: null };
	#indexingHours = 0;
	#listeners = new Set<Listener>();
	/** Last frame sent to listeners; identical statuses are not re-sent. */
	#lastFrame: string | null = null;
	/** `PRAGMA data_version` at the last sync; null before the first. */
	#dataVersion: number | null = null;

	#started = false;
	#watcher: fs.FSWatcher | null = null;
	#pollTimer: NodeJS.Timeout | null = null;
	#fullSyncTimer: NodeJS.Timeout | null = null;
	#debounceTimer: NodeJS.Timeout | null = null;
	#maxWaitTimer: NodeJS.Timeout | null = null;
	#versionTimer: NodeJS.Timeout | null = null;
	#progressTimer: NodeJS.Timeout | null = null;
	#retryTimer: NodeJS.Timeout | null = null;
	#lastVersionAt = 0;

	/** Transcripts the watcher saw written, waiting for the debounce. */
	#watched = new Set<string>();
	#polled = new Map<string, PolledFile>();
	#polling = false;
	/** Queued work: specific files, or `"all"` for a full sync. */
	#queued: Set<string> | "all" | null = null;
	#syncing = false;
	#refreshing = false;
	#refreshAgain = false;

	status(): LiveStatus {
		return { version: this.#version, sync: { ...this.#sync }, indexingHours: this.#indexingHours };
	}

	/** Receive every status change; returns the unsubscribe function. */
	subscribe(listener: Listener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Begin background ingest: an immediate full sync, the transcript watcher and poll, and periodic resyncs. Idempotent. */
	start(): void {
		if (this.#started) return;
		this.#started = true;
		this.#watch();
		this.#pollTimer = setInterval(() => void this.#poll(), POLL_INTERVAL_MS);
		this.#pollTimer.unref?.();
		// Each full sync schedules the next when it ends (see #runSync).
		this.requestSync();
	}

	stop(): void {
		this.#started = false;
		this.#watcher?.close();
		this.#watcher = null;
		clearInterval(this.#pollTimer ?? undefined);
		this.#pollTimer = null;
		for (const timer of [
			this.#fullSyncTimer,
			this.#debounceTimer,
			this.#maxWaitTimer,
			this.#versionTimer,
			this.#progressTimer,
			this.#retryTimer,
		]) {
			clearTimeout(timer ?? undefined);
		}
		this.#fullSyncTimer = this.#debounceTimer = this.#maxWaitTimer = null;
		this.#versionTimer = this.#progressTimer = this.#retryTimer = null;
		this.#watched.clear();
		this.#polled.clear();
		this.#queued = null;
	}

	/**
	 * Queue a sync of `files`, or of every session when omitted. Requests made
	 * while a sync runs coalesce into one follow-up run.
	 */
	requestSync(files?: readonly string[]): void {
		if (!files) this.#queued = "all";
		else if (this.#queued !== "all") {
			this.#queued ??= new Set();
			for (const file of files) this.#queued.add(file);
		}
		void this.#drain();
	}

	async #drain(): Promise<void> {
		if (this.#syncing) return;
		this.#syncing = true;
		try {
			while (this.#queued) {
				const work = this.#queued;
				this.#queued = null;
				await this.#runSync(work === "all" ? undefined : [...work]);
			}
		} finally {
			this.#syncing = false;
		}
	}

	async #runSync(files: string[] | undefined): Promise<void> {
		// Targeted syncs of a file or two stay quiet; only full syncs show progress.
		const visible = files === undefined;
		if (visible) {
			// Any full sync (periodic or requested) resets the schedule; the next is armed when this one ends.
			clearTimeout(this.#fullSyncTimer ?? undefined);
			this.#fullSyncTimer = null;
			this.#sync = { ...this.#sync, phase: "syncing", current: 0, total: 0, processed: 0, error: null };
			this.#emit();
		}
		let committed = 0;
		try {
			await initDb();
			const result = await syncAllSessions({
				files,
				onProgress: event => {
					if (visible) {
						this.#sync = {
							...this.#sync,
							current: event.current,
							total: event.total,
							processed: event.processed,
						};
						this.#emitProgress();
					}
					// Only committed row changes make pages refetch; unchanged transcripts cost nothing.
					if (event.changes > committed) {
						committed = event.changes;
						this.#changed();
					}
				},
			});
			for (const [file, storedMs] of getFileMtimes(files ?? Date.now() - POLL_WINDOW_MS)) {
				if (this.#polled.get(file)?.storedMs !== storedMs) this.#polled.set(file, { storedMs });
			}
			this.#sync = {
				...this.#sync,
				phase: "idle",
				processed: visible ? result.processed : this.#sync.processed,
				lastSyncedAt: Date.now(),
				error: null,
			};
		} catch (error) {
			logger.warn("Stats live sync failed", { error: String(error) });
			this.#sync = { ...this.#sync, phase: "error", error: error instanceof Error ? error.message : String(error) };
			// Usually lock contention with another omp process writing the same
			// database; committed batches are kept, so a retry resumes where it stopped.
			if (this.#started) {
				clearTimeout(this.#retryTimer ?? undefined);
				this.#retryTimer = setTimeout(() => {
					this.#retryTimer = null;
					this.requestSync(files);
				}, SYNC_RETRY_MS);
			}
		}
		try {
			// Another process may have ingested too; its commits move SQLite's data_version.
			if (this.#externalWrites()) this.#changed();
			// A full sync held its last bump back: show its data now rather than at the end of the throttle.
			if (visible && this.#versionTimer) this.#advanceVersion();
			this.#emit();
		} finally {
			// Spaced from the end, so a full sync slower than the interval never runs back to back with the next.
			// Armed even if the reporting above throws: the schedule is a chain, and a lost link ends it.
			if (visible && this.#started) this.#scheduleFullSync();
		}
	}

	#scheduleFullSync(): void {
		clearTimeout(this.#fullSyncTimer ?? undefined);
		this.#fullSyncTimer = setTimeout(() => {
			this.#fullSyncTimer = null;
			this.requestSync();
		}, FULL_SYNC_INTERVAL_MS);
		this.#fullSyncTimer.unref?.();
	}

	/** Whether another connection committed since the last check (always true on the first). */
	#externalWrites(): boolean {
		const current = getDataVersion();
		if (current === null) return false;
		const changed = current !== this.#dataVersion;
		this.#dataVersion = current;
		return changed;
	}

	/** Stored data changed: refresh rollups and (throttled) bump the version. */
	#changed(): void {
		void this.#refresh();
		this.#bumpVersion();
	}

	/** Bump the data version (throttled, more so during a full sync), making open pages refetch. */
	#bumpVersion(): void {
		if (this.#versionTimer) return;
		const spacing = this.#sync.phase === "syncing" ? SYNCING_VERSION_THROTTLE_MS : VERSION_THROTTLE_MS;
		const wait = Math.max(0, this.#lastVersionAt + spacing - Date.now());
		this.#versionTimer = setTimeout(() => this.#advanceVersion(), wait);
	}

	/** Bump the data version now, cancelling a pending throttled bump. */
	#advanceVersion(): void {
		clearTimeout(this.#versionTimer ?? undefined);
		this.#versionTimer = null;
		this.#lastVersionAt = Date.now();
		this.#version++;
		this.#indexingHours = getRollupStatus().dirtyHours;
		this.#emit();
	}

	async #refresh(): Promise<void> {
		if (this.#refreshing) {
			this.#refreshAgain = true;
			return;
		}
		this.#refreshing = true;
		try {
			do {
				this.#refreshAgain = false;
				await refreshRollups({
					onProgress: remaining => {
						this.#indexingHours = remaining;
						// Each rolled batch fills in more history for open pages; the rows
						// themselves are already being rolled, so only the version moves.
						if (remaining > 0) this.#bumpVersion();
					},
				});
			} while (this.#refreshAgain);
		} catch (error) {
			logger.warn("Stats rollup refresh failed", { error: String(error) });
		} finally {
			this.#refreshing = false;
		}
		this.#indexingHours = getRollupStatus().dirtyHours;
		this.#emit();
	}

	/** Sync the polled transcripts written since their rows were stored, and stop polling gone and idle ones. */
	async #poll(): Promise<void> {
		// No page to keep current; the first poll after one connects catches up.
		if (this.#listeners.size === 0) return;
		// A poll's sync queued behind a failing full sync would replace its retry. Nothing is lost by waiting: what
		// changed is still found on a later poll.
		const busy = () => this.#syncing || this.#retryTimer !== null;
		if (this.#polling || busy()) return;
		this.#polling = true;
		const changed: { file: string; polled: PolledFile }[] = [];
		try {
			await statSessionFiles([...this.#polled.keys()], (file, stat, error) => {
				const polled = this.#polled.get(file);
				// The watcher saw this write, so its debounce decides when to sync.
				if (!polled || this.#watched.has(file)) return;
				if (!stat) {
					if (isEnoent(error)) this.#polled.delete(file);
					return;
				}
				const { mtimeMs } = stat;
				const now = Date.now();
				const settled = mtimeMs === polled.storedMs;
				if (mtimeMs < now - POLL_WINDOW_MS && (settled || polled.retryAt !== undefined)) this.#polled.delete(file);
				else if (!settled && now >= (polled.retryAt ?? 0)) changed.push({ file, polled });
			});
		} finally {
			this.#polling = false;
		}
		if (changed.length === 0 || busy() || !this.#started) return;
		for (const { polled } of changed) {
			polled.retryMs = polled.retryMs ? Math.min(polled.retryMs * 2, FULL_SYNC_INTERVAL_MS) : SYNC_RETRY_MS;
			polled.retryAt = Date.now() + polled.retryMs;
		}
		this.requestSync(changed.map(({ file }) => file));
	}

	#watch(): void {
		const root = getSessionsDir();
		const flush = () => {
			clearTimeout(this.#debounceTimer ?? undefined);
			clearTimeout(this.#maxWaitTimer ?? undefined);
			this.#debounceTimer = this.#maxWaitTimer = null;
			const files = [...this.#watched];
			this.#watched.clear();
			// Polled even before anything of it is stored, so a sync that skips it is repeated.
			for (const file of files) if (!this.#polled.has(file)) this.#polled.set(file, { storedMs: 0 });
			this.requestSync(files);
		};
		try {
			this.#watcher = fs.watch(root, { recursive: true }, (_event, filename) => {
				// Same exclusions as a full scan: `local/` artifacts and `node_modules`
				// are not transcript homes, and neither is a compress scratch copy.
				if (!filename?.endsWith(".jsonl") || isExcludedTranscriptPath(filename)) return;
				this.#watched.add(path.join(root, filename));
				clearTimeout(this.#debounceTimer ?? undefined);
				this.#debounceTimer = setTimeout(flush, WATCH_DEBOUNCE_MS);
				this.#maxWaitTimer ??= setTimeout(flush, WATCH_MAX_WAIT_MS);
			});
			this.#watcher.on("error", error => {
				// An unreadable subtree (e.g. a root-only directory) fails only its own watch; the rest keeps reporting.
				if (isEacces(error) || hasFsCode(error, "EPERM")) {
					logger.debug("Stats session watcher skipped an unreadable directory", { error: String(error) });
					return;
				}
				logger.warn("Stats session watcher failed; relying on periodic sync", { error: String(error) });
				this.#watcher?.close();
				this.#watcher = null;
			});
		} catch (error) {
			// No sessions dir yet, or recursive watch unsupported: periodic full syncs cover it.
			logger.debug("Stats session watcher unavailable", { root, error: String(error) });
		}
	}

	#emitProgress(): void {
		if (this.#progressTimer) return;
		this.#progressTimer = setTimeout(() => {
			this.#progressTimer = null;
			this.#emit();
		}, PROGRESS_THROTTLE_MS);
	}

	#emit(): void {
		const status = this.status();
		const frame = JSON.stringify(status);
		if (frame === this.#lastFrame) return;
		this.#lastFrame = frame;
		for (const listener of this.#listeners) {
			try {
				listener(status, frame);
			} catch (error) {
				logger.warn("Stats live listener failed", { error: String(error) });
			}
		}
	}
}

let instance: StatsLive | null = null;

/** The process-wide live hub. */
export function statsLive(): StatsLive {
	instance ??= new StatsLive();
	return instance;
}
