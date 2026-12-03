/**
 * Records in the runtime dir that keep clients from launching redundant
 * daemons: the handover record of a daemon re-exec'ing in place, and the
 * launch claim that admits one client's spawn at a time.
 */
import * as fs from "node:fs/promises";
import { errorMessage, isEexist, isEnoent, isRecord, logger } from "@oh-my-pi/pi-utils";
import { isSameProcess } from "./children";
import { daemonHandoverPath, daemonLaunchClaimPath } from "./paths";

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
 * Claim the right to launch the daemon for `holdMs`. Every spawning client
 * shares the claim, so a daemon exit or a cold start launches one candidate
 * rather than one per attached client. A claim older than `holdMs` is stale:
 * its launch failed or lost the lock, and the next caller takes over.
 */
export async function claimDaemonLaunch(holdMs: number): Promise<boolean> {
	const file = daemonLaunchClaimPath();
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			await fs.writeFile(file, String(process.pid), { flag: "wx", mode: 0o600 });
			return true;
		} catch (error) {
			if (!isEexist(error)) {
				// Without a claim this caller still launches: coordination must never block recovery.
				logger.debug("Could not write the daemon launch claim", { error: errorMessage(error) });
				return true;
			}
		}
		let age: number;
		try {
			age = Date.now() - (await fs.stat(file)).mtimeMs;
		} catch (error) {
			if (isEnoent(error)) continue;
			logger.debug("Could not read the daemon launch claim", { error: errorMessage(error) });
			return true;
		}
		// The mtime may run a fraction of a millisecond ahead of `Date.now()`; a claim
		// further in the future than `holdMs` (the clock stepped back) is stale as well.
		if (Math.abs(age) < holdMs) return false;
		try {
			await fs.rm(file, { force: true });
		} catch (error) {
			logger.debug("Could not remove a stale daemon launch claim", { error: errorMessage(error) });
			return true;
		}
	}
	return false;
}
