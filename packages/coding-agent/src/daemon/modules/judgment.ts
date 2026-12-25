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
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { getJudgmentCacheDbPath, isEnoent, logger, MAIN_CONFIG_FILENAMES, pathExists } from "@oh-my-pi/pi-utils";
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

/**
 * The real path of `file`, or undefined when it does not exist.
 * @throws when `file`, or a directory above it, is a symlink whose target is missing (say, an unmounted volume).
 */
async function resolveConfig(file: string): Promise<string | undefined> {
	try {
		return await fs.realpath(file);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	// The deepest entry that exists tells a missing file from a dangling link.
	let entry = file;
	for (;;) {
		try {
			await fs.lstat(entry);
			break;
		} catch (error) {
			const parent = path.dirname(entry);
			if (!isEnoent(error) || parent === entry) throw error;
			entry = parent;
		}
	}
	if (entry === file || !(await pathExists(entry))) throw new Error(`cannot follow ${entry}`);
	return undefined;
}

/**
 * Refuses when omp moved an unparseable `file` that mentions the setting aside (`Settings` renames it to
 * `<file>.broken-*`): the opt-out it may hold is lost to the config, not withdrawn by the user.
 */
async function assertNoBrokenOptOut(file: string): Promise<void> {
	const dir = path.dirname(file);
	const prefix = `${path.basename(file)}.broken-`;
	let names: string[];
	try {
		names = await fs.readdir(dir);
	} catch (error) {
		if (isEnoent(error)) return;
		throw error;
	}
	for (const name of names) {
		if (!name.startsWith(prefix)) continue;
		// A config saved as UTF-16 is moved aside too; without its NUL bytes the key reads as in UTF-8.
		const text = (await Bun.file(path.join(dir, name)).text()).replaceAll("\0", "");
		if (text.includes("pruneCache")) {
			throw new Error(`${name} may have turned pruning off; set judgment.pruneCache again or delete that file`);
		}
	}
}

/**
 * Whether the authoritative config allows pruning. The default applies only when no opt-out can be out of
 * reach: a config that exists but cannot be read or parsed forbids pruning, and so does a broken copy.
 */
async function pruningAllowed(): Promise<boolean> {
	let file = judgmentConfigDir();
	try {
		let found = false;
		for (const name of MAIN_CONFIG_FILENAMES) {
			file = path.join(judgmentConfigDir(), name);
			const target = await resolveConfig(file);
			if (target !== undefined && !found) {
				found = true;
				const config: unknown = YAML.parse(await Bun.file(target).text()) ?? {};
				if (!isRecord(config)) throw new Error("expected a YAML mapping");
				const judgment = config.judgment ?? {};
				if (!isRecord(judgment)) throw new Error("expected `judgment` to be a mapping");
				const value = judgment.pruneCache ?? undefined;
				if (value !== undefined) return value === true;
			}
			// Also after a config without the key: omp may have created it once the broken one was gone.
			await assertNoBrokenOptOut(file);
			// A linked config is moved aside next to its target.
			if (target !== undefined && target !== file) await assertNoBrokenOptOut(target);
		}
		return cfgJudgmentPruneCache.default === true;
	} catch (error) {
		logger.warn("judgment cache pruning skipped", { config: file, error: String(error) });
		return false;
	}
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
