/**
 * `judgment` daemon module: migrates and prunes judgment answer caches on a worker
 * (`judgment/cache-worker.ts`) so the daemon's event loop never blocks on SQLite.
 *
 * Call-only. A starting daemon schedules the default cache; `ping` with `{ path }` schedules another
 * (clients ping once per process on opening a cache). Runs are throttled per path and
 * single-flight; `dispose` aborts the active one, whose open batch rolls back and resumes next time.
 *
 * Pruning cannot be undone, and one daemon serves every agent directory and profile, so each run takes
 * `judgment.pruneCache` from one config it can read without any client ({@link judgmentConfigDir}).
 *
 * The client half ({@link pingJudgmentDaemon}) lives here so both ends of the contract stay in one file.
 */
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { getJudgmentCacheDbPath, isEnoent, logger, MAIN_CONFIG_FILENAMES } from "@oh-my-pi/pi-utils";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { YAML } from "bun";
import { runJudgmentMigrationWorker } from "../../judgment/cache-worker-client";
import { cfgJudgmentPruneCache, judgmentConfigDir } from "../../judgment/settings";
import { daemonClient } from "../client";
import type { DaemonModule } from "../module";
import { DAEMON_DIR_ENV } from "../protocol";

const KIND = "judgment";
/** 1: daemons that prune without consulting `judgment.pruneCache`; clients do not ask those for maintenance. */
const VERSION = 2;
const Ping = type({ path: "string > 0", "+": "reject" });
const pending = new Set<string>();
const lastStarted = new Map<string, number>();
const MAINTENANCE_INTERVAL_MS = 60 * 60 * 1000;
let running: Promise<void> | undefined;
let controller: AbortController | undefined;

/** Whether the authoritative config allows pruning. Only a missing file means the default; any other failure forbids it. */
async function pruningAllowed(): Promise<boolean> {
	for (const name of MAIN_CONFIG_FILENAMES) {
		const file = path.join(judgmentConfigDir(), name);
		try {
			const config: unknown = YAML.parse(await Bun.file(file).text()) ?? {};
			if (!isRecord(config)) throw new Error("expected a YAML mapping");
			const judgment = config.judgment ?? {};
			if (!isRecord(judgment)) throw new Error("expected `judgment` to be a mapping");
			return (judgment.pruneCache ?? cfgJudgmentPruneCache.default) === true;
		} catch (error) {
			if (isEnoent(error)) continue;
			logger.warn("judgment cache pruning skipped: unreadable config", { file, error: String(error) });
			return false;
		}
	}
	return cfgJudgmentPruneCache.default === true;
}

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
				await runJudgmentMigrationWorker({ path, prune: await pruningAllowed() }, abort.signal);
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
