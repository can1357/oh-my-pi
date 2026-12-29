/**
 * Records in the runtime dir that keep clients from launching redundant
 * daemons: the handover record of a daemon re-exec'ing in place, and the
 * launch claim that admits one starting daemon at a time.
 */
import * as fs from "node:fs/promises";
import { errorMessage, type FileLockHandle, isEnoent, isRecord, logger, tryAcquireFileLock } from "@oh-my-pi/pi-utils";
import { isSameProcess, processStartTime } from "./children";
import { daemonHandoverPath, daemonLaunchClaimPath } from "./paths";

/** Attempts at the launch-claim lock, {@link CLAIM_LOCK_RETRY_MS} apart, before deferring to its holder. */
const CLAIM_LOCK_ATTEMPTS = 25;
const CLAIM_LOCK_RETRY_MS = 20;

/** A handover record older than this is stale even when its pid is alive. */
const HANDOVER_MAX_AGE_MS = 60_000;

export interface Handover {
	pid: number;
	startedAt?: number;
	at: number;
}

async function readHandover(): Promise<Handover | undefined> {
	try {
		const value: unknown = await Bun.file(daemonHandoverPath()).json();
		if (!isRecord(value) || typeof value.pid !== "number" || typeof value.at !== "number") return undefined;
		return {
			pid: value.pid,
			startedAt: typeof value.startedAt === "number" ? value.startedAt : undefined,
			at: value.at,
		};
	} catch (error) {
		if (!isEnoent(error)) logger.debug("Unreadable daemon handover record", { error: errorMessage(error) });
		return undefined;
	}
}

/** The handover record of a daemon still re-exec'ing in place: fresh, and its process is alive. */
export async function liveHandover(): Promise<Handover | undefined> {
	const handover = await readHandover();
	if (!handover || Date.now() - handover.at >= HANDOVER_MAX_AGE_MS) return undefined;
	return isSameProcess(handover.pid, handover.startedAt) ? handover : undefined;
}

/**
 * Name the daemon just launched in the claim, which then holds until that
 * daemon starts (it removes the claim) or exits.
 */
export async function noteLaunchedDaemon(pid: number): Promise<void> {
	const startedAt = processStartTime(pid);
	// Exited already, or unidentifiable: a reused pid must not hold the claim.
	if (startedAt === undefined) return;
	try {
		await fs.writeFile(daemonLaunchClaimPath(), JSON.stringify({ pid, startedAt }), { mode: 0o600 });
	} catch (error) {
		logger.debug("Could not name the launched daemon in the launch claim", { error: errorMessage(error) });
	}
}

/** Pid of the launched daemon that is alive but has not started yet, if any. */
export async function startingDaemon(): Promise<number | undefined> {
	try {
		const value: unknown = await Bun.file(daemonLaunchClaimPath()).json();
		if (!isRecord(value) || typeof value.pid !== "number" || typeof value.startedAt !== "number") return undefined;
		return isSameProcess(value.pid, value.startedAt) ? value.pid : undefined;
	} catch {
		// No claim, or one being written.
		return undefined;
	}
}

/**
 * Claim the right to launch the daemon for `holdMs`. Every spawning client
 * shares the claim, so a daemon exit or a cold start launches one candidate
 * rather than one per attached client. A claim older than `holdMs` is stale
 * unless the daemon it names is still starting: its launch failed or lost the
 * lock, and the next caller takes over.
 */
export async function claimDaemonLaunch(holdMs: number): Promise<boolean> {
	const file = daemonLaunchClaimPath();
	// The check and the takeover run under one OS-backed lock (released if this process dies),
	// so of the callers that see the same stale claim exactly one replaces it.
	let lock: FileLockHandle | null = null;
	try {
		// About half a second: holders keep the lock for one stat and one write.
		for (let attempt = 0; attempt < CLAIM_LOCK_ATTEMPTS; attempt++) {
			lock = tryAcquireFileLock(file);
			if (lock) break;
			await Bun.sleep(CLAIM_LOCK_RETRY_MS);
		}
	} catch (error) {
		// The lock itself is unusable (not merely held): coordination must never block recovery.
		logger.debug("Could not take the daemon launch claim lock", { error: errorMessage(error) });
		return true;
	}
	// Still held after the wait: another client is claiming, so this one does not launch now;
	// the caller retries its dial and rechecks on the next launch window.
	if (!lock) return false;
	try {
		let age: number | undefined;
		try {
			age = Date.now() - (await fs.stat(file)).mtimeMs;
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
		// The mtime may run a fraction of a millisecond ahead of `Date.now()`; a claim
		// further in the future than `holdMs` (the clock stepped back) is stale as well.
		if (age !== undefined && (Math.abs(age) < holdMs || (await startingDaemon()) !== undefined)) return false;
		await fs.writeFile(file, String(process.pid), { mode: 0o600 });
		return true;
	} catch (error) {
		// Without a claim this caller still launches: coordination must never block recovery.
		logger.debug("Could not take the daemon launch claim", { error: errorMessage(error) });
		return true;
	} finally {
		lock.release();
	}
}
