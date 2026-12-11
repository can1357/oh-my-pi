/**
 * `judgment` daemon module: migrates and prunes judgment answer caches on a worker
 * (`judgment/cache-worker.ts`) so the daemon's event loop never blocks on SQLite.
 *
 * Call-only. A starting daemon schedules the default cache; `ping` with `{ path }` schedules another
 * (clients ping once per process on opening a cache). Runs are throttled per path and
 * single-flight; `dispose` aborts the active one, whose open batch rolls back and resumes next time.
 *
 * The client half ({@link pingJudgmentDaemon}) lives here so both ends of the contract stay in one file.
 */
import { type } from "@oh-my-pi/omptype";
import { getJudgmentCacheDbPath, logger } from "@oh-my-pi/pi-utils";
import { runJudgmentMigrationWorker } from "../../judgment/cache-worker-client";
import { daemonClient } from "../client";
import type { DaemonModule } from "../module";
import { DAEMON_DIR_ENV } from "../protocol";

const KIND = "judgment";
const VERSION = 1;
const Ping = type({ path: "string > 0", "+": "reject" });
const pending = new Set<string>();
const lastStarted = new Map<string, number>();
const MAINTENANCE_INTERVAL_MS = 60 * 60 * 1000;
let running: Promise<void> | undefined;
let controller: AbortController | undefined;

function schedule(path: string): void {
	const expired = Date.now() - MAINTENANCE_INTERVAL_MS;
	// Entries are inserted in start order. Forget old paths rather than retaining every custom cache forever.
	for (const [previous, time] of lastStarted) {
		if (time > expired) break;
		lastStarted.delete(previous);
	}
	if (lastStarted.has(path)) return;
	pending.add(path);
	if (running) return;
	const abort = new AbortController();
	controller = abort;
	running = (async () => {
		// Never do database work in the startup/handshake or ping handler itself.
		await Bun.sleep(0);
		for (const path of pending) {
			pending.delete(path);
			lastStarted.set(path, Date.now());
			try {
				await runJudgmentMigrationWorker(path, abort.signal);
			} catch (error) {
				logger.warn("judgment cache maintenance failed", { path, error: String(error) });
			}
		}
	})().finally(() => {
		running = undefined;
	});
}

function noUnits(): never {
	throw new Error("the judgment module serves calls only");
}

/** Migrate and prune each scheduled cache, at most once per hour for a given path. */
export const judgmentModule: DaemonModule = {
	kind: KIND,
	version: VERSION,
	policy: noUnits,
	open: noUnits,
	init() {
		if (!process.env[DAEMON_DIR_ENV]) schedule(getJudgmentCacheDbPath());
	},
	async call(_context, method, params) {
		if (method !== "ping") throw new Error(`unknown judgment method: ${method}`);
		const target = Ping(params);
		if (target instanceof type.errors) throw new Error(`invalid judgment ping: ${target.summary}`);
		schedule(target.path);
		return {};
	},
	async dispose() {
		pending.clear();
		controller?.abort();
		await running;
		lastStarted.clear();
	},
};

/** Ask the daemon (starting it when none runs) to maintain the cache at `path`; a daemon without the module is left alone. */
export async function pingJudgmentDaemon(path: string): Promise<void> {
	const daemon = await daemonClient();
	if (daemon.welcome.caps[KIND] === VERSION) await daemon.call(KIND, "ping", { path });
}
