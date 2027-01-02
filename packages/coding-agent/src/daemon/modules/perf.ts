/**
 * `perf` daemon module: drains the sampling WALs omp processes write under `dev.perfSampling`
 * (`perf/sampler.ts`) into their directory's `perf.db` (`perf/aggregate.ts`).
 *
 * Call-only. {@link PERF_PING_METHOD} names a WAL directory and, unless an aggregation is already
 * pending, schedules one {@link AGGREGATE_DELAY_MS} later. A starting daemon aggregates its own
 * agent dir's WALs at once, so windows written while no daemon ran are not left behind. Pinged
 * directories are kept for the daemon's lifetime: the daemon serves every profile.
 *
 * A ping also carries where the directory's digest goes (`perf/digest.ts`), and the digest is sent on
 * that ping when it is due, from what earlier aggregations recorded. The client resolves the target
 * because only it has the settings and environment of its agent dir; the daemon keeps no copy, so a
 * target that is turned off is not used again.
 *
 * The client half ({@link pingPerfDaemon}) lives here too so both ends of the contract stay in one file.
 */
import { type } from "@oh-my-pi/omptype";
import { getPerfDir, logger } from "@oh-my-pi/pi-utils";
import { aggregatePerfDir } from "../../perf/aggregate";
import { type PerfPush, sendPerfDigest } from "../../perf/digest";
import { daemonClient } from "../client";
import type { DaemonModule } from "../module";
import { DAEMON_DIR_ENV } from "../protocol";

/** Module kind and `caps` key. */
export const PERF_KIND = "perf";
/** Version of the base `{ dir }` ping contract on {@link PERF_PING_METHOD}. */
export const PERF_VERSION = 1;
/** Separate `caps` key advertised when {@link PERF_PING_METHOD} also accepts a `push` target. */
export const PERF_PUSH_CAP = "perf.push";
/** Version of the optional `push` field on {@link PERF_PING_METHOD}. */
export const PERF_PUSH_VERSION = 1;
/** Call method: params `{ dir, push? }`, the WAL directory to drain and where its digest goes; result `{}`. */
export const PERF_PING_METHOD = "ping";
/** How long after a ping the pinged directories are drained. */
const AGGREGATE_DELAY_MS = 10 * 60_000;

const PingParams = type({
	dir: "string > 0",
	"push?": { endpoint: "string > 0", token: "string > 0", "+": "reject" },
	"+": "reject",
});

const perfDirs = new Set<string>();
let scheduled: NodeJS.Timeout | undefined;
let running: Promise<void> | undefined;
/** Digests being sent, and what aborts them when the daemon stops. */
const sending = new Set<Promise<void>>();
let stopSending = new AbortController();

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

/** Send `dir`'s digest in the background if it is due, once a running aggregation finished. */
function digest(dir: string, push: PerfPush): void {
	const { signal } = stopSending;
	const send = (async () => {
		await running;
		if (!signal.aborted) await sendPerfDigest(dir, push, { signal });
	})()
		.catch(error => {
			if (!signal.aborted) logger.warn("perf: preparing the digest failed", { dir, error: String(error) });
		})
		.finally(() => sending.delete(send));
	sending.add(send);
}

/** Drains sampling WALs into `perf.db` for every omp process on the machine. */
export const perfModule: DaemonModule = {
	kind: PERF_KIND,
	version: PERF_VERSION,
	caps: { [PERF_PUSH_CAP]: PERF_PUSH_VERSION },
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
		if (target.push) digest(target.dir, target.push);
		return {};
	},
	async dispose() {
		clearTimeout(scheduled);
		scheduled = undefined;
		stopSending.abort();
		stopSending = new AbortController();
		await Promise.all([running, ...sending]);
	},
};

// ── Client half ──────────────────────────────────────────────────────

/**
 * Tell the daemon (starting it when none runs) that `dir` receives sampling windows and, when the
 * daemon advertises {@link PERF_PUSH_CAP}, that its digest goes to `push`; a daemon without the
 * module is left alone.
 */
export async function pingPerfDaemon(dir: string, push?: PerfPush): Promise<void> {
	const daemon = await daemonClient();
	const { caps } = daemon.welcome;
	if (caps[PERF_KIND] !== PERF_VERSION) return;
	// Older v1 daemons reject `push` outright, which would also lose the ping's `dir`.
	const params = push && caps[PERF_PUSH_CAP] === PERF_PUSH_VERSION ? { dir, push } : { dir };
	await daemon.call(PERF_KIND, PERF_PING_METHOD, params);
}
