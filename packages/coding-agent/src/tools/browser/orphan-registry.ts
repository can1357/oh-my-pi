/**
 * Durable ownership registry for targets in the project-shared daemon-owned Chromium
 * (`omp.browser.headless`/`omp.browser.headed`). The shared browser outlives any omp process, so a session that ends
 * abnormally leaves its pages open forever (issue #10022). This records on disk, under the daemon runtime dir, which
 * process created each shared-browser page target, so any live omp process can reap targets whose owner is gone.
 * Only OMP-owned shared-browser targets are touched. A target is reaped only when its owner PID is definitively dead;
 * the worst case (recycled PID) leaves an orphan uncollected rather than closing a live page.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { errorMessage, getDaemonRuntimeDir, isEnoent, isPidAlive, logger, untilAborted } from "@oh-my-pi/pi-utils";
import type { Browser, CDPSession, Connection } from "puppeteer-core";
import { browserConnection } from "./launch";

/** Identifies one shared-browser daemon's target registry. */
export interface SharedTargetScope {
	/** Canonical project directory whose scope holds the browser unit (as stamped on the handle). */
	projectDir: string;
	/** Key of the browser's `proc` unit, e.g. `omp.browser.headless`. */
	daemonName: string;
}

/** On-disk ownership record: one file per owning omp process. */
interface OwnershipFile {
	pid: number;
	updatedAt: number;
	targets: string[];
}

/**
 * Reap only records whose owner has been dead AND untouched for this long: a guard against clock skew and PID reuse
 * races that keeps a just-crashed process's fresh records briefly in case it is being restarted.
 */
const DEFAULT_GRACE_MS = 15_000;
/** Re-send cadence and overall budget of {@link closeSharedTargetUntilGone}. */
const RECLOSE_INTERVAL_MS = 2_000;
const RECLOSE_BUDGET_MS = 30_000;
/** Per-target budget of {@link retryUnclosedSharedTargets}, so a sweep over many targets stays bounded. */
const RETRY_CLOSE_BUDGET_MS = 5_000;
/** How long {@link closeCdpTarget} waits by default for Chromium to destroy a target whose close it accepted. */
const CLOSE_CONFIRM_TIMEOUT_MS = 5_000;

/** In-process set of shared-browser targets this process created, keyed by registry dir. */
const ownedByDir = new Map<string, Set<string>>();
/** Owned targets whose close this process could not confirm, keyed by registry dir. */
const unclosedByDir = new Map<string, Set<string>>();
/** In-flight {@link retryUnclosedSharedTargets} run per registry dir. */
const unclosedRetries = new Map<string, Promise<number>>();
/** Per-registry-dir write serialization so concurrent record/forget can't tear the file. */
const writeChains = new Map<string, Promise<void>>();

function registryDir(scope: SharedTargetScope): string {
	return path.join(getDaemonRuntimeDir(scope.projectDir), `${scope.daemonName}.targets`);
}

function setIn(map: Map<string, Set<string>>, dir: string): Set<string> {
	let set = map.get(dir);
	if (!set) {
		set = new Set();
		map.set(dir, set);
	}
	return set;
}

/** Write `record` to `file` atomically through a temp file. */
async function writeOwnershipFile(file: string, record: OwnershipFile): Promise<void> {
	const tmp = `${file}.${process.pid}.tmp`;
	try {
		await Bun.write(tmp, JSON.stringify(record));
		await fs.rename(tmp, file);
	} catch (error) {
		await fs.rm(tmp, { force: true }).catch(() => undefined);
		throw error;
	}
}

/** Persist (or, when empty, remove) this process's ownership file, serialized per dir; failures are logged. */
async function persist(dir: string, failure: string): Promise<void> {
	const task = async (): Promise<void> => {
		const owned = ownedByDir.get(dir);
		const file = path.join(dir, `${process.pid}.json`);
		if (!owned || owned.size === 0) {
			await fs.rm(file, { force: true }).catch(() => undefined);
			return;
		}
		await fs.mkdir(dir, { recursive: true });
		await writeOwnershipFile(file, { pid: process.pid, updatedAt: Date.now(), targets: [...owned] });
	};
	const next = (writeChains.get(dir) ?? Promise.resolve()).then(task, task);
	writeChains.set(
		dir,
		next.catch(() => undefined),
	);
	await next.catch(err => logger.debug(failure, { error: errorMessage(err) }));
}

/** Record that this process created `targetId` in the given shared browser. */
export async function recordSharedTarget(scope: SharedTargetScope, targetId: string): Promise<void> {
	const dir = registryDir(scope);
	setIn(ownedByDir, dir).add(targetId);
	await persist(dir, "Failed to record shared-browser target ownership");
}

/** Drop `targetId` from this process's ownership file (closed the normal way). */
export async function forgetSharedTarget(scope: SharedTargetScope, targetId: string): Promise<void> {
	const dir = registryDir(scope);
	unclosedByDir.get(dir)?.delete(targetId);
	if (!ownedByDir.get(dir)?.delete(targetId)) return;
	await persist(dir, "Failed to update shared-browser target ownership");
}

/**
 * Drop every target this process still claims in `scope`. Only for when the whole shared browser is confirmed gone
 * (its unit reported terminal after a stop): while the browser lives, the records are a later reap's only handle on
 * its orphaned targets.
 */
export async function forgetSharedTargets(scope: SharedTargetScope): Promise<void> {
	const dir = registryDir(scope);
	unclosedByDir.delete(dir);
	const owned = ownedByDir.get(dir);
	if (!owned || owned.size === 0) return;
	owned.clear();
	await persist(dir, "Failed to clear shared-browser target ownership");
}

/** Options for {@link collectOrphanTargets}; the defaults hit the real registry, the seams are for tests. */
export interface CollectOrphanOptions {
	now?: () => number;
	isAlive?: (pid: number) => boolean;
	/** Grace window in ms before a dead owner's records are eligible. */
	graceMs?: number;
}

/** Targets belonging to one dead process, kept grouped so partial failures remain retryable. */
export interface OrphanOwner {
	file: string;
	pid: number;
	updatedAt: number;
	targetIds: string[];
}

/** Orphan-scan result grouped by durable ownership file. */
export interface OrphanScan {
	owners: OrphanOwner[];
}

/**
 * Scan a registry dir for targets whose owning process is gone, one entry per dead owner. This process's own file and
 * every live-owner file are left untouched.
 */
export async function collectOrphanTargets(
	scope: SharedTargetScope,
	opts: CollectOrphanOptions = {},
): Promise<OrphanScan> {
	const isAlive = opts.isAlive ?? isPidAlive;
	const graceMs = opts.graceMs ?? DEFAULT_GRACE_MS;
	const dir = registryDir(scope);
	let entries: string[];
	try {
		entries = await fs.readdir(dir);
	} catch (err) {
		if (isEnoent(err)) return { owners: [] };
		throw err;
	}
	const owners: OrphanOwner[] = [];
	const nowMs = (opts.now ?? Date.now)();
	for (const entry of entries) {
		if (!entry.endsWith(".json")) continue;
		const file = path.join(dir, entry);
		let record: OwnershipFile;
		try {
			record = (await Bun.file(file).json()) as OwnershipFile;
		} catch {
			continue; // torn or malformed file; a live owner will rewrite it
		}
		if (typeof record?.pid !== "number" || !Array.isArray(record.targets)) continue;
		if (record.pid === process.pid || isAlive(record.pid)) continue;
		if (nowMs - (record.updatedAt ?? 0) < graceMs) continue;
		const targetIds = record.targets.filter(id => typeof id === "string");
		owners.push({ file, pid: record.pid, updatedAt: record.updatedAt, targetIds });
	}
	return { owners };
}

/** Run `use` with the browser's root connection and a promise resolving once `targetId` is destroyed. */
async function withDestroyWatch<T>(
	browser: Browser,
	targetId: string,
	use: (connection: Connection, destroyed: PromiseWithResolvers<boolean>) => Promise<T>,
): Promise<T | false> {
	let connection: Connection;
	try {
		connection = browserConnection(browser);
	} catch {
		return false;
	}
	// Puppeteer enables target discovery on the root connection, so `Target.targetDestroyed` arrives there.
	const destroyed = Promise.withResolvers<boolean>();
	const onDestroyed = (event: { targetId: string }): void => {
		if (event.targetId === targetId) destroyed.resolve(true);
	};
	connection.on("Target.targetDestroyed", onDestroyed);
	try {
		return await use(connection, destroyed);
	} finally {
		connection.off("Target.targetDestroyed", onDestroyed);
	}
}

/**
 * Close a page target by id on the browser's root connection (a browser-target session per call would race:
 * puppeteer#15750). True only when CDP reports the target destroyed or absent; false on a dropped connection or
 * protocol failure, so durable ownership remains for a retry. Never throws.
 *
 * `Target.closeTarget` answers `success` once Chromium started closing the page; `Target.targetDestroyed` confirms it.
 * A caller bounding the whole close MUST pass a `confirmTimeoutMs` well below its budget, so a missed event still
 * leaves time for the `Target.getTargets` absence check.
 */
export async function closeCdpTarget(
	browser: Browser,
	targetId: string,
	confirmTimeoutMs = CLOSE_CONFIRM_TIMEOUT_MS,
): Promise<boolean> {
	return await withDestroyWatch(browser, targetId, async (connection, destroyed) => {
		let timer: NodeJS.Timeout | undefined;
		try {
			const result = await connection.send("Target.closeTarget", { targetId });
			if (result.success) {
				timer = setTimeout(() => destroyed.resolve(false), confirmTimeoutMs);
				if (await destroyed.promise) return true;
			}
		} catch {
			// A concurrent reaper or the page itself may already have closed the target: confirm absence below.
		} finally {
			clearTimeout(timer);
		}
		try {
			const { targetInfos } = await connection.send("Target.getTargets");
			return !targetInfos.some(info => info.targetId === targetId);
		} catch {
			return false;
		}
	});
}

/**
 * {@link closeCdpTarget} for the omp relay. Its `Target.getTargets` lists only tabs it can drive right now, so absence
 * is read from `Target.getTargetInfo`, which looks the id up among every reported tab and answers an unknown id with
 * the browser target.
 */
export async function closeRelayTarget(channel: Pick<CDPSession, "send">, targetId: string): Promise<boolean> {
	try {
		const result = await channel.send("Target.closeTarget", { targetId });
		if (result.success) return true;
	} catch {
		// Closed already (the worker's own close), or the extension cannot answer.
	}
	try {
		const { targetInfo } = await channel.send("Target.getTargetInfo", { targetId });
		return targetInfo.targetId !== targetId;
	} catch {
		return false;
	}
}

/**
 * Confirms a web search page's close like {@link closeCdpTarget} (#16680). Chromium can answer `success: true` and
 * keep the page, so the close is re-sent every `intervalMs` (default 2 s) while the target is listed. Returns false
 * once `budgetMs` (default 30 s) elapses or the connection drops; never throws.
 */
export async function closeSharedTargetUntilGone(
	browser: Browser,
	targetId: string,
	opts: { budgetMs?: number; intervalMs?: number } = {},
): Promise<boolean> {
	const intervalMs = opts.intervalMs ?? RECLOSE_INTERVAL_MS;
	const stop = AbortSignal.timeout(opts.budgetMs ?? RECLOSE_BUDGET_MS);
	return await withDestroyWatch(browser, targetId, async (connection, destroyed) => {
		// A closed connection rejects every send at once; stop rather than spin to the budget.
		while (!stop.aborted && browser.connected) {
			const round = AbortSignal.any([stop, AbortSignal.timeout(intervalMs)]);
			// Sent outright, not under `round`: a stalled Chromium outlasts rounds, and a skipped send never closes.
			// The reply proves nothing: success can leave the page open; an error may mean it went.
			void connection.send("Target.closeTarget", { targetId }).catch(() => {});
			// Answered after the close, so it also settles a target already gone, or one whose event was missed.
			const unlisted = connection.send("Target.getTargets").then(
				reply => (reply.targetInfos.some(info => info.targetId === targetId) ? destroyed.promise : true),
				() => (browser.connected ? destroyed.promise : false),
			);
			if (await untilAborted(round, Promise.race([destroyed.promise, unlisted])).catch(() => false)) return true;
		}
		return false;
	});
}

/** Mark a target whose close went unconfirmed for retry while this process lives; the reaper skips live owners. */
export function markSharedTargetUnclosed(scope: SharedTargetScope, targetId: string): void {
	setIn(unclosedByDir, registryDir(scope)).add(targetId);
}

/** Retry the closes marked for `scope`, forgetting confirmed ones. Returns the count closed; never throws. Concurrent calls share one run. */
export function retryUnclosedSharedTargets(browser: Browser, scope: SharedTargetScope): Promise<number> {
	const dir = registryDir(scope);
	const inFlight = unclosedRetries.get(dir);
	if (inFlight) return inFlight;
	const run = retryUnclosed(browser, scope, dir);
	unclosedRetries.set(dir, run);
	void run.finally(() => {
		if (unclosedRetries.get(dir) === run) unclosedRetries.delete(dir);
	});
	return run;
}

async function retryUnclosed(browser: Browser, scope: SharedTargetScope, dir: string): Promise<number> {
	const pending = unclosedByDir.get(dir);
	if (!pending || pending.size === 0) return 0;
	let closed = 0;
	// Iterate live, not a snapshot: overlapping searches share this run, so ids they mark mid-sweep
	// must be tried too. Set iteration reaches entries added during it and skips forgotten ones.
	for (const targetId of pending) {
		if (!(await closeSharedTargetUntilGone(browser, targetId, { budgetMs: RETRY_CLOSE_BUDGET_MS }))) {
			logger.debug("Shared-browser target still open after retried close", { targetId });
			continue;
		}
		closed++;
		await forgetSharedTarget(scope, targetId);
	}
	if (closed > 0) logger.debug("Closed lingering shared-browser targets", { count: closed, daemon: scope.daemonName });
	return closed;
}

/**
 * Reap shared-browser targets whose owning omp process is gone. An owner file is removed only once every target is
 * confirmed closed/absent; partial failures atomically retain the unresolved ids for the next attach. Failures are
 * logged, never thrown, so cleanup cannot block browser open.
 */
export async function reapOrphanSharedTargets(browser: Browser, scope: SharedTargetScope): Promise<number> {
	let scan: OrphanScan;
	try {
		scan = await collectOrphanTargets(scope);
	} catch (err) {
		logger.debug("Failed to scan shared-browser target registry", { error: errorMessage(err) });
		return 0;
	}
	let closed = 0;
	for (const owner of scan.owners) {
		const retained: string[] = [];
		for (const targetId of owner.targetIds) {
			if (await closeCdpTarget(browser, targetId)) {
				closed++;
			} else {
				retained.push(targetId);
				logger.debug("Retaining orphaned shared-browser target for retry", { targetId, ownerPid: owner.pid });
			}
		}
		if (retained.length === owner.targetIds.length) continue;
		try {
			if (retained.length === 0) await fs.rm(owner.file, { force: true });
			else await writeOwnershipFile(owner.file, { pid: owner.pid, updatedAt: owner.updatedAt, targets: retained });
		} catch (err) {
			logger.debug("Failed to update shared-browser ownership after reap", {
				ownerPid: owner.pid,
				error: errorMessage(err),
			});
		}
	}
	if (closed > 0) logger.debug("Reaped orphaned shared-browser targets", { count: closed, daemon: scope.daemonName });
	return closed;
}

/** Test-only reset of the in-process ownership state. */
export function resetOrphanRegistryForTest(): void {
	ownedByDir.clear();
	unclosedByDir.clear();
	unclosedRetries.clear();
	writeChains.clear();
}
