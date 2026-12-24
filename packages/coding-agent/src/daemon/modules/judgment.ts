/**
 * `judgment` daemon module: migrates and prunes judgment answer caches on a worker
 * (`judgment/cache-worker.ts`) so the daemon's event loop never blocks on SQLite.
 *
 * Call-only. A starting daemon schedules the default cache; `ping` with `{ path, configDirs }` schedules
 * another (clients ping once per process on opening a cache). Runs are throttled per path and
 * single-flight; `dispose` aborts the active one, whose open batch rolls back and resumes next time.
 *
 * Pruning cannot be undone and agent directories can share one cache, so each run reads
 * `judgment.pruneCache` from the global config of every directory known to use the cache, and prunes
 * only when none of them turned it off.
 * The client half ({@link pingJudgmentDaemon}) lives here so both ends of the contract stay in one file.
 */
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import {
	getAgentDir,
	getConfigRootDir,
	getJudgmentCacheDbPath,
	logger,
	MAIN_CONFIG_FILENAMES,
} from "@oh-my-pi/pi-utils";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { readConfigOverlay } from "../../config/config-overlays";
import { runJudgmentMigrationWorker } from "../../judgment/cache-worker-client";
import { cfgJudgmentPruneCache } from "../../judgment/settings";
import { daemonClient } from "../client";
import type { DaemonModule } from "../module";
import { DAEMON_DIR_ENV } from "../protocol";

const KIND = "judgment";
const VERSION = 2;
const Ping = type({ path: "string > 0", configDirs: "string[]", "+": "reject" });
const pending = new Set<string>();
/** Agent directories seen using each cache, kept while the daemon lives so a later run still honors all of them. */
const cacheConfigDirs = new Map<string, Set<string>>();
const lastStarted = new Map<string, number>();
const MAINTENANCE_INTERVAL_MS = 60 * 60 * 1000;
let running: Promise<void> | undefined;
let controller: AbortController | undefined;

/** This process's agent directory, plus the config root's own: an overridden agent directory still shares the root's cache. */
function configDirs(): string[] {
	return [...new Set([getAgentDir(), path.join(getConfigRootDir(), "agent")])];
}

/** Whether every directory's global config allows pruning. Project settings and overlays never count; an unreadable config forbids it. */
async function pruningAllowed(dirs: Iterable<string>): Promise<boolean> {
	for (const dir of dirs) {
		for (const name of MAIN_CONFIG_FILENAMES) {
			const file = path.join(dir, name);
			if (!(await Bun.file(file).exists())) continue;
			try {
				const { judgment } = await readConfigOverlay(file);
				const value = isRecord(judgment) ? judgment.pruneCache : undefined;
				if ((value ?? cfgJudgmentPruneCache.default) !== true) return false;
			} catch (error) {
				logger.warn("judgment cache pruning skipped: unreadable config", { file, error: String(error) });
				return false;
			}
			break;
		}
	}
	return true;
}

function schedule(path: string, dirs: readonly string[]): void {
	const known = cacheConfigDirs.get(path);
	if (known) for (const dir of dirs) known.add(dir);
	else cacheConfigDirs.set(path, new Set(dirs));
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
				const prune = await pruningAllowed(cacheConfigDirs.get(path) ?? []);
				await runJudgmentMigrationWorker({ path, prune }, abort.signal);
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
		if (!process.env[DAEMON_DIR_ENV]) schedule(getJudgmentCacheDbPath(), configDirs());
	},
	async call(_context, method, params) {
		if (method !== "ping") throw new Error(`unknown judgment method: ${method}`);
		const target = Ping(params);
		if (target instanceof type.errors) throw new Error(`invalid judgment ping: ${target.summary}`);
		schedule(target.path, target.configDirs);
		return {};
	},
	async dispose() {
		pending.clear();
		controller?.abort();
		await running;
		lastStarted.clear();
		cacheConfigDirs.clear();
	},
};

/** Ask the daemon (starting it when none runs) to maintain the cache at `path`; a daemon without the module is left alone. */
export async function pingJudgmentDaemon(path: string): Promise<void> {
	const daemon = await daemonClient();
	if (daemon.welcome.caps[KIND] === VERSION) await daemon.call(KIND, "ping", { path, configDirs: configDirs() });
}
