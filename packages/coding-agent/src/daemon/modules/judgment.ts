/**
 * `judgment` daemon module: migrates judgment answer caches (`judgment/cache.ts`) from the v1 schema
 * to v2 and reclaims the freed space, on a worker (`judgment/cache-worker.ts`) so the daemon's event
 * loop never blocks on the drain or the final `VACUUM`.
 *
 * Call-only. A starting daemon schedules the default cache; `ping` with `{ path }` schedules another
 * (clients ping once per process when they open a cache that still holds v1 rows). Runs are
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
let running: Promise<void> | undefined;
let controller: AbortController | undefined;

function schedule(path: string): void {
	pending.add(path);
	if (running) return;
	const abort = new AbortController();
	controller = abort;
	running = (async () => {
		// Never do database work in the startup/handshake or ping handler itself.
		await Bun.sleep(0);
		for (const path of pending) {
			pending.delete(path);
			try {
				await runJudgmentMigrationWorker(path, abort.signal);
			} catch (error) {
				logger.warn("judgment cache migration failed", { path, error: String(error) });
			}
		}
	})().finally(() => {
		running = undefined;
	});
}

function noUnits(): never {
	throw new Error("the judgment module serves calls only");
}

/** Migrates every scheduled judgment cache to v2; see the module docs. */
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
	},
};

/** Ask the daemon (starting it when none runs) to migrate the cache at `path`; a daemon without the module is left alone. */
export async function pingJudgmentDaemon(path: string): Promise<void> {
	const daemon = await daemonClient();
	if (daemon.welcome.caps[KIND] === VERSION) await daemon.call(KIND, "ping", { path });
}
