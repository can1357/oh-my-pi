import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDbPath, getSessionsDir, getStatsDbPath, isRecord, logger, workerHostEntry } from "@oh-my-pi/pi-utils";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import {
	applySessionParseResults,
	completeSessionSync,
	getRecentErrors as dbGetRecentErrors,
	getRecentRequests as dbGetRecentRequests,
	type FileOffset,
	getFileOffsets,
	getMessageById,
	getMessageCount,
	initDb,
	markSessionBackfillsComplete,
	type ParsedSession,
	prepareSessionSync,
	replayInheritedPrefixes,
	setFileOffset,
} from "./db";
import {
	getSessionEntry,
	listAllSessionFiles,
	matchesSessionFile,
	type ParseSessionResult,
	parseSessionFile,
	type SessionParserState,
} from "./parser";
import {
	getCostTimeSeries,
	getModelPerformanceSeries,
	getModelTimeSeries,
	getOverallStats,
	getProviderHourlyBurn,
	getProviderTimeSeries,
	getStatsByFolder,
	getStatsByModel,
	getStatsByProvider,
	getTimeSeries,
	getToolStats,
	getToolStatsByModel,
	getToolTimeSeries,
	getUsageAttribution,
	type RangeWindow,
} from "./rollup";
import { spotlightRowCount } from "./spotlight-ingest";
import type { SyncWorkerRequest, SyncWorkerResponse } from "./sync-worker";
// Coding-agent binary/bundle workers route through the CLI entrypoint with a
// hidden argv mode, so the compiled binary and npm bundle only need one
// JavaScript entry. Standalone source `omp-stats` keeps using this package's
// own sync-worker source file.
import type {
	DashboardStats,
	FolderStats,
	MessageStats,
	ProviderDashboardStats,
	ProviderWindowStats,
	RequestDetails,
	SessionEntry,
	SessionModelUsageEntry,
	ToolDashboardStats,
} from "./types";
import { computeUsageWindowStats, fetchUsageData, type UsageDataSnapshot } from "./usage-windows";

const STATS_SYNC_LOCK_RETRY_MS = 25;
const STATS_SYNC_LOCK_WAIT_MS = 60 * 60 * 1000;
// Bound queued results by both file count and derived rows; never hold a SQLite transaction across I/O.
const SYNC_BATCH_FILES = 512;
const SYNC_BATCH_ROWS = 8192;
const SYNC_METADATA_FILES = 128;
const SYNC_INLINE_READS = 8;
// How long a pooled worker stays warm between sync runs. A watcher-driven sync
// per edit is the hot case, so a generous window keeps those spawn-free, while a
// CLI run that ends afterwards drops the pool with the process.
const STATS_SYNC_WORKER_IDLE_MS = 10_000;

/**
 * Serialize stats ingestion and archive reconciliation across processes.
 * The lock covers file discovery, parsing, and the final SQLite write so a
 * parse result for a session moved by GC can never commit after cleanup.
 * The native lock is owned by an operating-system primitive, so an interrupted
 * owner is released automatically and a live owner is never displaced.
 */
export async function withStatsSyncLock<T>(dbPath: string, fn: () => Promise<T>): Promise<T> {
	await fs.promises.mkdir(path.dirname(dbPath), { recursive: true });
	return await withFileLock(`${dbPath}.sync`, fn, {
		retryDelayMs: STATS_SYNC_LOCK_RETRY_MS,
		retries: Math.ceil(STATS_SYNC_LOCK_WAIT_MS / STATS_SYNC_LOCK_RETRY_MS),
	});
}

/**
 * Progress event emitted after each session file is fully processed.
 * `current` is the number of files completed (skipped + parsed),
 * `total` is the size of the work set. `processed` is the running total
 * of inserted rows. Parsed files are reported only after their batch commits.
 * `changes` is the running total of stored rows the sync inserted, updated or
 * deleted (0 while every transcript is unchanged).
 */
export interface SyncProgress {
	current: number;
	total: number;
	processed: number;
	changes: number;
	sessionFile: string;
}

export interface SyncOptions {
	/** Called after each file completes. Synchronous; keep it cheap. */
	onProgress?: (event: SyncProgress) => void;
	/**
	 * Worker pool size. Defaults to a sensible value derived from the host
	 * (capped to avoid drowning a small machine in workers). Set to `1` to
	 * parse on the calling thread without spawning workers. File I/O is pipelined.
	 */
	workers?: number;
	/**
	 * Sync only these transcripts (e.g. files a watcher saw change) instead of
	 * listing every session. Missing files are skipped.
	 */
	files?: readonly string[];
}

function defaultWorkerCount(): number {
	// Bun 1.3.x can abort the macOS process when stats sync workers re-enter
	// the compiled `omp` binary. Keep macOS on the documented serial path.
	if (process.platform === "darwin") return 1;
	// `navigator.hardwareConcurrency` is the portable answer in Bun; fall
	// back to a small fixed pool if it's somehow unavailable.
	const hw = typeof navigator !== "undefined" ? (navigator.hardwareConcurrency ?? 0) : 0;
	const raw = hw > 0 ? hw : 4;
	// Cap at 8 - parse is JSON-bound, and SQLite writes serialize on main
	// thread anyway, so more workers stop helping.
	return Math.min(8, Math.max(2, Math.floor(raw)));
}

interface WorkerHandle {
	worker: Worker;
	busy: boolean;
	resolve: ((res: ParseSessionResult) => void) | null;
	reject: ((err: Error) => void) | null;
	/** Set by `onerror`: the worker hit a runtime error, so it can never answer another dispatch. */
	dead: boolean;
	/** Identity of the parent env this worker was spawned under; see {@link pooledWorkerEnv}. */
	envIdentity: string;
	/** This handle's idle-deadline timer while it sits in the warm pool; `null` while it is checked out. */
	idleTimer: NodeJS.Timeout | null;
	/** Set by the spawn-time `close` listener: the thread is gone, so `terminate()` would be a no-op. */
	closed: boolean;
}

/**
 * Create a fresh sync worker. When the process was started from a
 * self-dispatching CLI entry (omp in source, npm-bundle, or compiled form),
 * re-enter that entry with a worker argv selector; otherwise (standalone
 * omp-stats, bun test, SDK embedding) load the worker module directly, so this
 * package keeps zero runtime dependency on `@oh-my-pi/pi-coding-agent`.
 *
 * `env` is an explicit snapshot for a worker that may outlive the sync run that
 * spawned it — see {@link pooledWorkerEnv}. Omit it (as the smoke probe does) to
 * inherit the parent environment at spawn time.
 */
function createSyncWorker(env?: Record<string, string>): Worker {
	const options: { type: "module"; env?: Record<string, string> } = { type: "module" };
	if (env) options.env = env;
	const hostEntry = workerHostEntry();
	if (hostEntry) {
		return new Worker(hostEntry, { ...options, argv: ["__omp_worker_stats_sync"] });
	}
	return new Worker(new URL("./sync-worker.ts", import.meta.url).href, options);
}

function spawnWorker(parentEnv: PooledWorkerEnv): WorkerHandle {
	const worker = createSyncWorker(parentEnv.env);
	const handle: WorkerHandle = {
		worker,
		busy: false,
		resolve: null,
		reject: null,
		dead: false,
		envIdentity: parentEnv.identity,
		idleTimer: null,
		closed: false,
	};
	// `terminate()` returns before the thread is gone, so a disposal that must
	// outlive the thread (a caller about to remove its spawn-time cwd) cannot
	// rely on the `terminate()` return. The flag below lets that path skip the
	// wait when the thread already ended on its own (a runtime error ends it
	// without disposal ever running).
	worker.addEventListener("close", () => {
		handle.closed = true;
	}, { once: true });
	worker.onmessage = (event: MessageEvent<SyncWorkerResponse>) => {
		const { resolve, reject } = handle;
		handle.resolve = null;
		handle.reject = null;
		handle.busy = false;
		// Nothing is in flight anymore, so the worker goes back to unref'd: an idle
		// worker must not hold the process open on its way out.
		handle.worker.unref();
		if (!resolve || !reject) return;
		const data = event.data;
		if (!data.ok) {
			reject(Object.assign(new Error(data.error), { code: data.code }));
			return;
		}
		if (data.kind === "pong") {
			reject(new Error("sync worker: unexpected pong on parse channel"));
			return;
		}
		resolve(data.result);
	};
	worker.onerror = (event: ErrorEvent) => {
		// An error response keeps the worker usable; a runtime error does not.
		handle.dead = true;
		const { reject } = handle;
		handle.resolve = null;
		handle.reject = null;
		handle.busy = false;
		handle.worker.unref();
		reject?.(event.error instanceof Error ? event.error : new Error(event.message || "worker error"));
	};
	return handle;
}

function dispatch(handle: WorkerHandle, request: SyncWorkerRequest): Promise<ParseSessionResult> {
	if (handle.busy) {
		return Promise.reject(new Error("worker is busy - this is a bug in the dispatcher"));
	}
	// A worker that hit a runtime error cannot answer anything anymore. Refusing
	// the dispatch keeps the failure on the lane's normal path — the run fails,
	// every checked-out handle is discarded, and the caller retries with a fresh
	// worker — instead of posting into a worker that dropped the request and
	// waiting forever for a reply that never comes.
	if (handle.dead) {
		return Promise.reject(new Error("sync worker died before the request was sent"));
	}
	const { promise, resolve, reject } = Promise.withResolvers<ParseSessionResult>();
	handle.busy = true;
	handle.resolve = resolve;
	handle.reject = reject;
	// A pooled worker is unref'd while idle, and an unref'd worker does not keep
	// the loop alive for its own reply, so hold it referenced until the response
	// unrefs it again — see the reply handler in spawnWorker.
	handle.worker.ref();
	handle.worker.postMessage(request);
	return promise;
}

/**
 * Parent environment snapshot for a worker that may outlive the sync run that
 * spawned it. Bun's worker `env` option replaces the environment rather than
 * merging with the parent's, so a pooled worker must carry a copy to boot with
 * the values it was given.
 *
 * The copy doubles as the documented opt-in boundary for anything reading
 * `process.env` inside a worker: a worker is its own runtime, so it resolves
 * env-backed paths once at spawn time and never sees a later parent mutation.
 * A sync worker calls `getSessionsDir()` when it classifies a transcript, so a
 * worker reused after `process.env` changed would keep classifying against the
 * old directory. The `identity` is how the pool notices that.
 *
 * The environment alone is not the whole reuse key, because it does not always
 * determine the directory a worker classifies against. `setAgentDir()` with a
 * relative path resolves it against the process cwd, so an SDK that calls
 * `setAgentDir("agent")` again after a `chdir()` leaves `process.env`
 * byte-identical while `getSessionsDir()` moves with the cwd. The effective
 * sessions root is therefore part of the identity too: a worker cached under
 * the old root would `path.relative()` new-root transcripts out of it and
 * persist them under `..`/subagent instead of their real folder, and only a
 * changed identity stops the pool from handing that worker out again.
 *
 * The cwd belongs to the identity for a second reason: a Bun worker keeps the
 * cwd it was spawned under, so a relative transcript path the parent resolves
 * against its own cwd is opened by the worker against the worker's cwd. With an
 * absolute agent dir neither `process.env` nor `getSessionsDir()` moves when the
 * parent chdir's, so without the cwd in the key the pool hands a worker back
 * that opens the file in the wrong directory — the parent stats the new
 * directory's file while the worker reads the old one's, silently skipping or
 * ingesting the wrong transcript.
 */
interface PooledWorkerEnv {
	env: Record<string, string>;
	/** Order-independent identity of the whole parent environment, plus the sessions root and cwd it resolves to. */
	identity: string;
}

function pooledWorkerEnv(): PooledWorkerEnv {
	const entries: [string, string][] = [];
	// Sorted so the identity does not move with `process.env` iteration order.
	for (const key of Object.keys(process.env).sort()) {
		const value = process.env[key];
		if (value !== undefined) entries.push([key, value]);
	}
	// Paired with the env snapshot rather than read back out of it: a relative
	// agent dir is the one case where equal environments resolve differently.
	const sessionsRoot = getSessionsDir();
	const cwd = process.cwd();
	return {
		env: Object.fromEntries(entries),
		identity: JSON.stringify({ env: entries, sessionsRoot, cwd }),
	};
}

/**
 * Idle workers kept warm across sync runs. A parse worker is spawn-bound:
 * draining parses means booting a Worker runtime, so a pool of N lanes spawns N
 * workers even when most of the drain had nothing to parse. A pooled worker is
 * checked out per lane and returned here when the run ends, until it has been
 * idle for {@link STATS_SYNC_WORKER_IDLE_MS} or the parent environment it was
 * spawned under no longer matches.
 *
 * Retention is bounded by construction: a run checks out at most one worker per
 * lane ({@link defaultWorkerCount}, capped at 8) and returns exactly the handles
 * it took, so the pool never holds more workers than the busiest run asked for
 * and every one of them is gone within {@link STATS_SYNC_WORKER_IDLE_MS} of its
 * last parse. A serial run never spawns, so it neither fills nor drains it.
 *
 * Idles are `unref`'d: a referenced worker holds the parent thread open even
 * with no work in flight (measured on Bun 1.4.3: an idle referenced worker
 * stalls an otherwise ready exit), so a pooled worker must not pin a process on
 * its way out. `unref` is not enough on its own, though — it also takes the
 * worker out of the exit path while a parse is in flight, so a pooled worker is
 * referenced exactly while a dispatch is outstanding: {@link dispatch} refs it
 * and the reply handler in {@link spawnWorker} unrefs it again.
 */
const warmPool: WorkerHandle[] = [];

/** Cancel a handle's idle deadline. A checked-out worker has nothing to evict. */
function cancelIdleEviction(handle: WorkerHandle): void {
	if (handle.idleTimer === null) return;
	clearTimeout(handle.idleTimer);
	handle.idleTimer = null;
}

/**
 * Give a returned worker its own {@link STATS_SYNC_WORKER_IDLE_MS} window.
 * The deadline belongs to the handle, not to the pool: a pool-wide timer would
 * fire on whichever worker was released first, so a worker handed back at t=9s
 * (say, by a watcher drain finishing on another lane) would die at t=10s after
 * one second idle instead of getting its full window.
 */
function armIdleEviction(handle: WorkerHandle): void {
	cancelIdleEviction(handle);
	const timer = setTimeout(() => {
		handle.idleTimer = null;
		const pooled = warmPool.indexOf(handle);
		if (pooled !== -1) warmPool.splice(pooled, 1);
		handle.worker.terminate();
	}, STATS_SYNC_WORKER_IDLE_MS);
	timer.unref?.();
	handle.idleTimer = timer;
}

/**
 * Take an idle pooled worker, or spawn a fresh one when none is warm. Only a
 * worker still matching the current parent environment is reusable — see
 * {@link pooledWorkerEnv} — and a worker that died while idle is discarded here,
 * since its `onerror` had no in-flight dispatch to reject.
 */
function acquireWorker(): WorkerHandle {
	const parentEnv = pooledWorkerEnv();
	while (true) {
		const pooled = warmPool.pop();
		if (pooled === undefined) return spawnWorker(parentEnv);
		cancelIdleEviction(pooled);
		if (pooled.dead || pooled.envIdentity !== parentEnv.identity) {
			pooled.worker.terminate();
			continue;
		}
		return pooled;
	}
}

/** Return a lane's worker to the pool, discarding it when the run failed. */
function releaseWorker(handle: WorkerHandle, discard: boolean): void {
	if (discard || handle.dead) {
		handle.worker.terminate();
		return;
	}
	warmPool.push(handle);
	// Every dispatch has settled by now, so the handle is idle: keep it out of
	// the exit path and start its own deadline back up.
	handle.worker.unref();
	armIdleEviction(handle);
}

/**
 * Terminate one pooled worker and wait for its thread to close.
 *
 * `terminate()` returns before the thread is gone, and the thread keeps its
 * spawn-time cwd until `close` — so awaiting the `close` event (not the
 * `terminate()` return) is what lets a caller remove that directory next. A
 * handle whose thread already ended on its own ({@link WorkerHandle.closed})
 * resolves without touching the worker.
 */
function terminateWorker(handle: WorkerHandle): Promise<void> {
	cancelIdleEviction(handle);
	if (handle.closed) return Promise.resolve();
	const { promise, resolve } = Promise.withResolvers<void>();
	handle.worker.addEventListener("close", () => resolve(), { once: true });
	handle.worker.terminate();
	return promise;
}

/**
 * Terminate every idle pooled worker and wait for each thread to close.
 *
 * The pool is bounded and self-evicting, so most callers never need this. It
 * exists for the two cases the idle deadline cannot cover: a test process,
 * where the module-level pool would leak live workers from one file into the
 * next (Bun shares module state across files in a run), and a caller about to
 * remove the directory its workers were spawned under. A pooled handle keeps
 * its spawn-time cwd, and Windows refuses to remove a directory a live worker
 * still holds as its cwd, so such a caller must `await` this instead of just
 * calling it: `terminate()` returns before the thread releases the directory.
 */
export function disposeStatsSyncWorkerPool(): Promise<void> {
	const handles = warmPool.splice(0);
	return Promise.all(handles.map(terminateWorker)).then(() => undefined);
}

/**
 * Smoke test: spawns one sync worker, pings it, asserts the pong response,
 * then terminates. Used by `omp --smoke-test` so the install-method CI jobs
 * catch the silent worker-load failure that hit compiled binaries in #1011
 * and #1027 — neither `--version` nor `stats --summary` exercises the worker
 * spawn path on a fresh install (no session files = early return), so a
 * dedicated probe is the only reliable signal.
 *
 * No-op on darwin: `syncAllSessions` keeps macOS on the serial parser path
 * (see {@link defaultWorkerCount}) so the worker spawn surface is unreachable
 * from the CLI, and probing it under the hardened runtime in
 * `scripts/ci-macos-sign.sh` would re-enter the Bun-worker abort surface that
 * motivated the darwin serial default in the first place.
 *
 * Rejects on transport error, error response, or timeout.
 *
 * Always spawns its own worker outside the sync warm pool (and inherits the
 * parent environment rather than a snapshot): its whole job is to prove a fresh
 * spawn still loads, which is exactly what a pooled worker would no longer test.
 */
export async function smokeTestSyncWorker({
	timeoutMs = 5_000,
}: {
	timeoutMs?: number;
} = {}): Promise<void> {
	if (process.platform === "darwin") return;
	const worker = createSyncWorker();
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const timer = setTimeout(() => reject(new Error(`sync worker did not pong within ${timeoutMs}ms`)), timeoutMs);
	worker.onmessage = (event: MessageEvent<SyncWorkerResponse>) => {
		const data = event.data;
		if (!data.ok) {
			reject(Object.assign(new Error(data.error), { code: data.code }));
			return;
		}
		if (data.kind !== "pong") {
			reject(new Error(`sync worker: expected pong, got ${JSON.stringify(data)}`));
			return;
		}
		resolve();
	};
	worker.onerror = (event: ErrorEvent) => {
		reject(event.error instanceof Error ? event.error : new Error(event.message || "worker error"));
	};
	try {
		worker.postMessage({ kind: "ping" } satisfies SyncWorkerRequest);
		await promise;
	} finally {
		clearTimeout(timer);
		worker.terminate();
	}
}

/**
 * Sync all session files to the database.
 *
 * `workers: 1` pipelines file reads and parses inline, committing in discovery order.
 * Larger pools fan parsing out across workers
 * (one in-flight job per worker) while DB writes and offset bookkeeping stay on
 * the calling thread. Workers are kept warm between runs: a pool worker is
 * checked out per lane (referenced while its parse is in flight, unref'd again
 * on reply) and returned idle with its own 10s deadline when the drain ends, so
 * the common watcher-driven sync pays no spawn at all.
 * Bounded batches commit rows and cursors atomically without
 * holding a database transaction open during file I/O.
 * `onProgress` fires once per completed file (skipped files included so the
 * bar walks at a steady rate).
 */
export async function syncAllSessions(opts?: SyncOptions): Promise<{ processed: number; files: number }> {
	return withStatsSyncLock(getStatsDbPath(), async () => {
		let processed = 0;
		let files = 0;
		while (true) {
			const result = await syncAllSessionsLocked(opts);
			processed += result.processed;
			files += result.files;
			if (!result.reconcile) return { processed, files };
		}
	});
}

/** Recency tiers for {@link orderForIngest}, newest first. */
const INGEST_TIERS_MS = [24 * 60 * 60 * 1000, 7 * 24 * 60 * 60 * 1000];

/**
 * Order a full sync so recent activity lands first: transcripts modified in
 * the last day, then the last week, then the rest. Within a tier files go in
 * creation order, so a fork still follows its parent and the parent keeps
 * ownership of the entries the fork copied (first writer wins). The only
 * exception is a from-scratch ingest where a fork was touched more recently
 * than a parent idle for a day: the fork then owns the copied entries, which
 * changes per-session attribution but never totals. A reset fork's copied calls
 * never become its rows at all (`inheritedThroughEntryId`), since their cost was
 * zeroed in the copy and would otherwise displace the parent's.
 */
async function orderForIngest(files: string[]): Promise<string[]> {
	const now = Date.now();
	const ranked: { file: string; tier: number; born: number; index: number }[] = [];
	for (let start = 0; start < files.length; start += SYNC_METADATA_FILES) {
		const batch = files.slice(start, start + SYNC_METADATA_FILES);
		const stats = await Promise.all(batch.map(file => fs.promises.stat(file).catch(() => null)));
		for (let i = 0; i < batch.length; i++) {
			const stat = stats[i];
			const age = stat ? now - stat.mtimeMs : Number.POSITIVE_INFINITY;
			const tier = INGEST_TIERS_MS.findIndex(limit => age <= limit);
			ranked.push({
				file: batch[i],
				tier: tier === -1 ? INGEST_TIERS_MS.length : tier,
				born: stat ? stat.birthtimeMs || stat.ctimeMs : 0,
				index: start + i,
			});
		}
	}
	ranked.sort((a, b) => a.tier - b.tier || a.born - b.born || a.index - b.index);
	return ranked.map(entry => entry.file);
}

async function syncAllSessionsLocked(
	opts?: SyncOptions,
): Promise<{ processed: number; files: number; reconcile: boolean }> {
	await initDb();
	await replayInheritedPrefixes();
	const replay = prepareSessionSync();

	const files = opts?.files ?? (await orderForIngest(await listAllSessionFiles()));
	let totalProcessed = 0;
	let totalChanges = 0;
	let filesProcessed = 0;
	let completed = 0;
	let cursor = 0;
	let reconcile = false;
	let pending: ParsedSession[] = [];
	let pendingRows = 0;
	let failed = false;
	let metadataStart = 0;
	let metadataEnd = 0;
	let metadata: Promise<{ fileStats?: fs.Stats; stored?: FileOffset }[]> = Promise.resolve([]);

	const report = (sessionFile: string) => {
		completed++;
		opts?.onProgress?.({
			current: completed,
			total: files.length,
			processed: totalProcessed,
			changes: totalChanges,
			sessionFile,
		});
	};

	const flush = () => {
		if (pending.length === 0) return;
		const batch = pending;
		const applied = applySessionParseResults(batch);
		pending = [];
		pendingRows = 0;
		totalProcessed += applied.processed;
		totalChanges += applied.changes;
		filesProcessed += applied.files;
		reconcile ||= applied.reconcile;
		// Report only durable progress: callbacks may interrupt the sync.
		for (const { sessionFile } of batch) report(sessionFile);
	};

	const finish = () => {
		flush();
		// A targeted sync cannot settle reconciliation or backfills (they need
		// every transcript); leave their markers for the next full sync.
		if (opts?.files) return { processed: totalProcessed, files: filesProcessed, reconcile: false };
		completeSessionSync(reconcile);
		markSessionBackfillsComplete();
		return { processed: totalProcessed, files: filesProcessed, reconcile };
	};
	if (files.length === 0) return finish();

	// Set the obligation before finish() clears the global replay marker. The next successful
	// parse writes a fresh cursor, leaving other unchanged transcripts on the fast path.
	const deferReplay = (file: string, stored: FileOffset | undefined) => {
		if (replay && stored?.parserState && !stored.parserState.replayPending) {
			setFileOffset(file, stored.offset, stored.lastModified, { ...stored.parserState, replayPending: true });
		}
	};

	const prepareFile = async (
		index: number,
		parse: (
			sessionFile: string,
			fromOffset: number,
			state?: SessionParserState,
			replay?: boolean,
		) => Promise<ParseSessionResult>,
	): Promise<ParsedSession | null> => {
		if (index >= metadataEnd) {
			const batch = files.slice(index, index + SYNC_METADATA_FILES);
			const offsets = getFileOffsets(batch);
			metadataStart = index;
			metadataEnd = index + batch.length;
			metadata = Promise.all(
				batch.map(async sessionFile => {
					const stored = offsets.get(sessionFile);
					try {
						return { fileStats: await fs.promises.stat(sessionFile), stored };
					} catch {
						deferReplay(sessionFile, stored);
						return {};
					}
				}),
			);
		}
		// Capture the position before awaiting: another worker can start the next metadata batch.
		const metadataIndex = index - metadataStart;
		const { fileStats, stored } = (await metadata)[metadataIndex];
		if (failed || !fileStats) return null;
		const replayFile = replay || stored?.parserState?.replayPending === true;
		if (
			!replayFile &&
			stored?.parserState &&
			stored.lastModified === fileStats.mtimeMs &&
			stored.parserState.size === fileStats.size &&
			matchesSessionFile(stored.parserState, fileStats)
		) {
			return null;
		}

		const sessionFile = files[index];
		const unknownIdentity = stored !== undefined && !stored.parserState;
		const fromOffset = unknownIdentity ? 0 : (stored?.offset ?? 0);
		let result: ParseSessionResult;
		try {
			result = await parse(sessionFile, fromOffset, stored?.parserState, replayFile);
		} catch (error) {
			// One transcript the OS refuses to read (antivirus lock, permissions) must not fail the whole history.
			if (!(error instanceof Error && "code" in error && typeof error.code === "string")) throw error;
			deferReplay(sessionFile, stored);
			logger.warn("Skipping unreadable session file in stats sync", {
				sessionFile,
				code: error.code,
				error: error.message,
			});
			return null;
		}
		if (!result.parserState) deferReplay(sessionFile, stored);
		if (unknownIdentity && result.parserState) result.reset = true;
		return {
			sessionFile,
			result,
			// During a full replay, a changed file can be a rewrite even if its old tail checkpoint matches.
			rebuild:
				!stored?.parserState ||
				(replayFile &&
					(result.parserState?.size !== stored.parserState.size ||
						result.parserState?.mtimeMs !== stored.parserState.mtimeMs)),
			replay: replayFile,
		};
	};

	const acceptFile = (sessionFile: string, parsed: ParsedSession | null) => {
		if (!parsed) {
			report(sessionFile);
			return;
		}
		pending.push(parsed);
		const { result } = parsed;
		pendingRows +=
			result.stats.length +
			result.userStats.length +
			result.userLinks.length +
			result.toolCalls.length +
			result.toolResults.length +
			result.toolApprovals.length +
			result.snapcompactCompactions.length +
			spotlightRowCount(result.spotlight);
		if (pending.length >= SYNC_BATCH_FILES || pendingRows >= SYNC_BATCH_ROWS) flush();
	};

	let requestedWorkers = Math.max(1, Math.floor(opts?.workers ?? defaultWorkerCount()));
	// A few already-tracked transcripts (the watcher's usual work) need only
	// kilobyte tail reads: parsing them inline beats starting a worker.
	if (requestedWorkers > 1 && opts?.workers === undefined && files.length <= SYNC_INLINE_READS) {
		const offsets = getFileOffsets([...files]);
		if (files.every(file => offsets.get(file)?.parserState)) requestedWorkers = 1;
	}
	if (requestedWorkers === 1) {
		for (let start = 0; start < files.length; start += SYNC_INLINE_READS) {
			const results = await Promise.allSettled(
				Array.from({ length: Math.min(SYNC_INLINE_READS, files.length - start) }, (_, offset) =>
					prepareFile(start + offset, parseSessionFile),
				),
			);
			// Preserve fork ownership order and drain reads before a callback can release the sync lock.
			for (let offset = 0; offset < results.length; offset++) {
				const result = results[offset];
				if (result.status === "rejected") throw result.reason;
				acceptFile(files[start + offset], result.value);
			}
		}
		return finish();
	}

	const poolSize = Math.min(files.length, requestedWorkers);

	const checkedOut: WorkerHandle[] = [];

	// Each lane takes a warm pool worker on its first real parse, so unchanged
	// transcripts cost no worker and a warm worker survives the run.
	async function drain(): Promise<void> {
		let handle: WorkerHandle | null = null;
		try {
			while (!failed) {
				const idx = cursor++;
				if (idx >= files.length) return;
				const parsed = await prepareFile(idx, (file, fromOffset, parserState, replay) => {
					if (!handle) {
						handle = acquireWorker();
						checkedOut.push(handle);
					}
					return dispatch(handle, { sessionFile: file, fromOffset, parserState, replay });
				});
				if (!failed) acceptFile(files[idx], parsed);
			}
		} catch (error) {
			failed = true;
			throw error;
		}
	}

	try {
		// Drain in-flight work before releasing the sync lock, even after a failed batch.
		const results = await Promise.allSettled(Array.from({ length: poolSize }, drain));
		for (const result of results) {
			if (result.status === "rejected") throw result.reason;
		}
	} finally {
		// Return the lane's workers instead of terminating them: the pool keeps
		// them warm for the next run, idle and unref'd so an exit stays prompt.
		for (const handle of checkedOut) releaseWorker(handle, failed);
	}

	return finish();
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

type TimeRange = "1h" | "24h" | "2d" | "3d" | "7d" | "30d" | "90d" | "all";

const DEFAULT_TIME_RANGE: TimeRange = "24h";

/** Span and series bucket per range; mirrored by the client's `data/range.ts`. */
const TIME_RANGES: Record<TimeRange, { spanMs: number | null; bucketMs: number }> = {
	"1h": { spanMs: HOUR_MS, bucketMs: 5 * 60 * 1000 },
	"24h": { spanMs: DAY_MS, bucketMs: HOUR_MS },
	"2d": { spanMs: 2 * DAY_MS, bucketMs: HOUR_MS },
	"3d": { spanMs: 3 * DAY_MS, bucketMs: HOUR_MS },
	"7d": { spanMs: 7 * DAY_MS, bucketMs: DAY_MS },
	"30d": { spanMs: 30 * DAY_MS, bucketMs: DAY_MS },
	"90d": { spanMs: 90 * DAY_MS, bucketMs: DAY_MS },
	all: { spanMs: null, bucketMs: DAY_MS },
};

/** Most folders the projects payload carries (busiest first); the tail is thousands of temp dirs. */
const FOLDER_LIMIT = 2000;

/** Resolve a `?range=` value (default 24h) to its cutoff and series bucket size. */
export function getTimeRangeConfig(range?: string | null): RangeWindow {
	const normalized = range?.trim().toLowerCase() ?? DEFAULT_TIME_RANGE;
	const config = TIME_RANGES[normalized as TimeRange] ?? TIME_RANGES[DEFAULT_TIME_RANGE];
	return {
		cutoff: config.spanMs === null ? null : Date.now() - config.spanMs,
		bucketMs: config.bucketMs,
	};
}

/**
 * Get all dashboard stats.
 */
export async function getDashboardStats(range?: string | null): Promise<DashboardStats> {
	await initDb();
	const window = getTimeRangeConfig(range);
	return {
		overall: getOverallStats(window.cutoff),
		byModel: getStatsByModel(window.cutoff),
		byFolder: getStatsByFolder(window.cutoff, FOLDER_LIMIT),
		...getUsageAttribution(window.cutoff),
		timeSeries: getTimeSeries(window),
		modelSeries: getModelTimeSeries(window),
		modelPerformanceSeries: getModelPerformanceSeries(window),
		costSeries: getCostTimeSeries(window.cutoff),
	};
}

export async function getOverviewStats(
	range?: string | null,
): Promise<Pick<DashboardStats, "overall" | "byAgentType" | "bySideChannel" | "timeSeries">> {
	await initDb();
	const window = getTimeRangeConfig(range);
	return {
		overall: getOverallStats(window.cutoff),
		...getUsageAttribution(window.cutoff),
		timeSeries: getTimeSeries(window),
	};
}

export async function getModelDashboardStats(
	range?: string | null,
): Promise<Pick<DashboardStats, "byModel" | "modelSeries" | "modelPerformanceSeries">> {
	await initDb();
	const window = getTimeRangeConfig(range);
	return {
		byModel: getStatsByModel(window.cutoff),
		modelSeries: getModelTimeSeries(window),
		modelPerformanceSeries: getModelPerformanceSeries(window),
	};
}

export async function getCostDashboardStats(range?: string | null): Promise<Pick<DashboardStats, "costSeries">> {
	await initDb();
	return { costSeries: getCostTimeSeries(getTimeRangeConfig(range).cutoff) };
}

export async function getFolderStats(range?: string | null): Promise<FolderStats[]> {
	await initDb();
	return getStatsByFolder(getTimeRangeConfig(range).cutoff, FOLDER_LIMIT);
}

export async function getRecentRequests(limit?: number): Promise<MessageStats[]> {
	await initDb();
	return dbGetRecentRequests(limit);
}

export async function getRecentErrors(range?: string | null, limit?: number): Promise<MessageStats[]> {
	await initDb();
	return dbGetRecentErrors(limit, getTimeRangeConfig(range).cutoff);
}

/**
 * What a `model_usage` entry journaled of its response: the reply of a text
 * completion, else the answers of a native judgment, else nothing. The entry is
 * read back from a transcript, so the shapes are checked, not assumed.
 */
function modelUsageOutput(entry: SessionEntry): unknown {
	const { completion, judgment } = entry as Partial<SessionModelUsageEntry>;
	if (isRecord(completion) && typeof completion.reply === "string") return completion.reply;
	if (isRecord(judgment) && isRecord(judgment.answers)) return judgment.answers;
	return null;
}

export async function getRequestDetails(id: number): Promise<RequestDetails | null> {
	await initDb();
	const msg = getMessageById(id);
	if (!msg) return null;

	const entry = await getSessionEntry(msg.sessionFile, msg.entryId);
	// Off-transcript model calls (judge, auto-thinking, title, …) journal only a
	// `model_usage` record: usage, outcome, and for some the reply or answers.
	if (entry?.type === "model_usage") return { ...msg, messages: [entry], output: modelUsageOutput(entry) };
	if (entry?.type !== "message" || !("message" in entry)) return null;

	return {
		...msg,
		messages: [entry],
		output: entry.message,
	};
}

/**
 * Get the current message count in the database.
 */
export async function getTotalMessageCount(): Promise<number> {
	await initDb();
	return getMessageCount();
}

/**
 * Get the tools dashboard payload: per-tool totals, per-(tool, model)
 * breakdown, and the call time series.
 */
export async function getToolDashboardStats(range?: string | null): Promise<ToolDashboardStats> {
	await initDb();
	const window = getTimeRangeConfig(range);
	return {
		byTool: getToolStats(window.cutoff),
		byToolModel: getToolStatsByModel(window.cutoff),
		series: getToolTimeSeries(window),
	};
}

/**
 * Get the providers dashboard payload: per-provider totals, peak-burn-hours
 * histogram and provider token time series. Subscription windows are served
 * separately by {@link getProviderWindowStats}.
 */
export async function getProviderDashboardStats(range?: string | null): Promise<ProviderDashboardStats> {
	await initDb();
	const window = getTimeRangeConfig(range);
	return {
		providers: getStatsByProvider(window.cutoff),
		hourly: getProviderHourlyBurn(window.cutoff),
		series: getProviderTimeSeries(window),
	};
}

const USAGE_CACHE_TTL_MS = 60_000;
let usageCache: { key: string; at: number; data: Promise<UsageDataSnapshot> } | null = null;

/**
 * Usage snapshots since `sinceMs`, memoized for a minute per hour-aligned
 * cutoff and source database: the broker fetch takes seconds and the
 * dashboard asks on every range switch and live refresh.
 */
function cachedUsageData(sinceMs: number): Promise<UsageDataSnapshot> {
	const sinceHour = Math.floor(sinceMs / HOUR_MS) * HOUR_MS;
	const key = `${getAgentDbPath()}:${sinceHour}`;
	const now = Date.now();
	if (usageCache?.key === key && now - usageCache.at < USAGE_CACHE_TTL_MS) {
		return usageCache.data;
	}
	const data = fetchUsageData(sinceHour);
	usageCache = { key, at: now, data };
	data.catch(() => {
		if (usageCache?.data === data) usageCache = null;
	});
	return data;
}

/**
 * Subscription-window analytics derived from recorded usage-limit snapshots:
 * insights for every provider window, plus utilization series for `provider`
 * only (all series can number in the thousands).
 *
 * Window token estimates use broker-held fleet token burn when a broker is
 * configured — the window fractions cover every install sharing the broker's
 * credentials, so dividing them into local-only tokens would undercount.
 */
export async function getProviderWindowStats(
	range?: string | null,
	provider?: string | null,
): Promise<ProviderWindowStats> {
	await initDb();
	const { cutoff } = getTimeRangeConfig(range);
	const usage = await cachedUsageData(cutoff ?? 0);
	const tokensByProvider =
		usage.fleetTokensByProvider ?? new Map(getStatsByProvider(cutoff).map(p => [p.provider, p.totalTokens]));
	const { usageSeries, windowInsights } = computeUsageWindowStats(usage.rows, tokensByProvider);
	return {
		windowInsights,
		usageSeries: provider ? usageSeries.filter(series => series.provider === provider) : [],
	};
}
