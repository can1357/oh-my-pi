/**
 * `perf` daemon module: drains the sampling WALs omp processes write under `dev.perfSampling`
 * (`perf/sampler.ts`) into their directory's `perf.db` (`perf/aggregate.ts`).
 *
 * Call-only. {@link PERF_PING_METHOD} names a WAL directory and, unless an aggregation is already
 * pending, schedules one {@link AGGREGATE_DELAY_MS} later. A starting daemon aggregates its own
 * agent dir's WALs at once, so windows written while no daemon ran are not left behind. Pinged
 * directories are kept for the daemon's lifetime: the daemon serves every profile.
 *
 * The client half ({@link pingPerfDaemon}) lives here too so both ends of the contract stay in one file.
 */
import { type } from "@oh-my-pi/omptype";
import { getPerfDir, logger } from "@oh-my-pi/pi-utils";
import { aggregatePerfDir } from "../../perf/aggregate";
import { daemonClient } from "../client";
import type { DaemonModule } from "../module";
import { DAEMON_DIR_ENV } from "../protocol";

/** Module kind and `caps` key. */
export const PERF_KIND = "perf";
/** Bumped on incompatible changes to {@link PERF_PING_METHOD}'s params. */
export const PERF_VERSION = 1;
/** Call method: params `{ dir }`, the WAL directory to drain; result `{}`. */
export const PERF_PING_METHOD = "ping";
/** How long after a ping the pinged directories are drained. */
const AGGREGATE_DELAY_MS = 10 * 60_000;

const PingParams = type({ dir: "string > 0", "+": "reject" });

const perfDirs = new Set<string>();
let scheduled: NodeJS.Timeout | undefined;
let running: Promise<void> | undefined;

function noUnits(): never {
	throw new Error("the perf module serves calls only");
}

/** Drain every known directory; a run already in progress absorbs the request. */
function aggregate(): void {
	running ??= (async () => {
		for (const dir of perfDirs) {
			try {
				const result = await aggregatePerfDir(dir);
				if (result.drained > 0 || result.skipped > 0)
					logger.debug("perf: aggregated sampling WALs", { dir, ...result });
			} catch (error) {
				logger.warn("perf: aggregating sampling WALs failed", { dir, error: String(error) });
			}
		}
	})().finally(() => {
		running = undefined;
	});
}

/** Drains sampling WALs into `perf.db` for every omp process on the machine. */
export const perfModule: DaemonModule = {
	kind: PERF_KIND,
	version: PERF_VERSION,
	policy: noUnits,
	open: noUnits,
	init() {
		// An isolated daemon (tests, smoke) leaves the user's agent dir alone: it serves pinged directories only.
		if (process.env[DAEMON_DIR_ENV]) return;
		perfDirs.add(getPerfDir());
		aggregate();
	},
	async call(_context, method, params) {
		if (method !== PERF_PING_METHOD) throw new Error(`unknown perf method: ${method}`);
		const target = PingParams(params);
		if (target instanceof type.errors) throw new Error(`invalid perf ping: ${target.summary}`);
		perfDirs.add(target.dir);
		if (!scheduled) {
			scheduled = setTimeout(() => {
				scheduled = undefined;
				aggregate();
			}, AGGREGATE_DELAY_MS);
			scheduled.unref();
		}
		return {};
	},
	async dispose() {
		clearTimeout(scheduled);
		scheduled = undefined;
		await running;
	},
};

// ── Client half ──────────────────────────────────────────────────────

/** Tell the daemon (starting it when none runs) that `dir` receives sampling windows; a daemon without the module is left alone. */
export async function pingPerfDaemon(dir: string): Promise<void> {
	const daemon = await daemonClient();
	if (daemon.welcome.caps[PERF_KIND] !== PERF_VERSION) return;
	await daemon.call(PERF_KIND, PERF_PING_METHOD, { dir });
}
