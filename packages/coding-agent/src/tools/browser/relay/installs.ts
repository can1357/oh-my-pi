import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	errorMessage,
	getBrowserRelayInstallRegistryFile,
	isEnoent,
	isRecord,
	logger,
	VERSION,
	withFileLock,
} from "@oh-my-pi/pi-utils";
import { writeFileAtomically } from "../../../utils/atomic-file";
import {
	defaultRelayExtensionDir,
	extensionIdForPath,
	loadRelayExtension,
	type RelayExtensionBundle,
	writeRelayExtension,
} from "./extension-files";
import { discoverRelayEndpoints } from "./discovery";
import { embeddedRelayExtensionBuild } from "./embedded-extension";
import { isSourceCheckout } from "../../../cli/managed-install";
import { refreshRelayNativeHost, relayLauncherHeldByAnother } from "./native-host-manifest";
import { isOlderOmpVersion, type PanelInstall, RELAY_RECHECK_PATH } from "./protocol";

/** Managed extension directory and the last asset version omp wrote there. */
export interface RelayInstall {
	dir: string;
	ompVersion: string | null;
	writtenAt: number;
}

/** Shared install records plus the version that last synchronized the registry. */
export interface RelayInstallRegistry {
	installs: RelayInstall[];
	/** `<omp version>+<extension build>` of the last complete sync; startup syncs again when it differs. */
	lastSynced?: string;
}

/**
 * Outcome for one directory during a sync, including directories left intact. A browser's native host manifest that
 * could not be updated is a `failed` entry of its own, with the manifest's path as `dir`.
 */
export type RelayInstallSyncResult = { dir: string } & (
	| { status: "written" | "up to date"; ompVersion: string }
	| { status: "missing" }
	| { status: "failed"; error: string }
);

/** Overrides for an isolated install registry. */
export interface RelayInstallLocations {
	registryFile?: string;
	defaultDir?: string;
	/**
	 * Relay asked to reload connected extensions after their files change: the default relay unless the registry is
	 * overridden; null asks none.
	 */
	relayUrl?: string | null;
}

function installKey(dir: string): string {
	return process.platform === "win32" ? dir.toLowerCase() : dir;
}

function findInstall(registry: RelayInstallRegistry, dir: string): RelayInstall | undefined {
	return registry.installs.find(row => installKey(row.dir) === installKey(dir));
}

function resolveLocations(options: RelayInstallLocations) {
	return {
		registryFile: options.registryFile ?? getBrowserRelayInstallRegistryFile(),
		defaultDir:
			options.defaultDir ??
			(options.registryFile
				? path.join(path.dirname(options.registryFile), "extension")
				: defaultRelayExtensionDir()),
	};
}

/** Runs `fn` on a fresh read of the registry while holding its file lock. */
async function withRegistry<T>(registryFile: string, fn: (registry: RelayInstallRegistry) => Promise<T>): Promise<T> {
	await fs.mkdir(path.dirname(registryFile), { recursive: true });
	return withFileLock(registryFile, async () => fn(await readRelayInstallRegistry(registryFile)));
}

function saveRegistry(registryFile: string, registry: RelayInstallRegistry): Promise<void> {
	return writeFileAtomically(registryFile, `${JSON.stringify(registry, null, 2)}\n`);
}

/** Records that this omp just wrote `row`'s folder. */
function markWritten(row: RelayInstall): void {
	row.ompVersion = VERSION;
	row.writtenAt = Date.now();
}

/**
 * Tell a running relay that install folders changed, so each connected extension reloads into its folder once idle
 * (see `RelayBridge.recheckExtensions`). No relay listening, or one too old for the endpoint, is fine: the next
 * extension hello runs the same check.
 */
async function recheckRelay(options: RelayInstallLocations): Promise<void> {
	let { relayUrl } = options;
	if (relayUrl === undefined && !options.registryFile) relayUrl = (await discoverRelayEndpoints())[0];
	if (relayUrl == null) return;
	await fetch(`${relayUrl.replace(/\/+$/, "")}${RELAY_RECHECK_PATH}`, {
		method: "POST",
		signal: AbortSignal.timeout(1_000),
	}).catch(() => {});
}

/** Read the shared registry without creating it, consolidating duplicate canonical paths. */
export async function readRelayInstallRegistry(
	file = getBrowserRelayInstallRegistryFile(),
): Promise<RelayInstallRegistry> {
	let data: unknown;
	try {
		data = await Bun.file(file).json();
	} catch (error) {
		if (isEnoent(error)) return { installs: [] };
		throw error;
	}
	if (!isRecord(data) || !Array.isArray(data.installs))
		throw new Error(`Invalid browser relay install registry: ${file}`);
	const installs = new Map<string, RelayInstall>();
	for (const row of data.installs) {
		if (
			!isRecord(row) ||
			typeof row.dir !== "string" ||
			!path.isAbsolute(row.dir) ||
			(row.ompVersion !== null && typeof row.ompVersion !== "string") ||
			typeof row.writtenAt !== "number"
		) {
			continue;
		}
		const dir = path.normalize(row.dir);
		const key = installKey(dir);
		const existing = installs.get(key);
		if (!existing || row.writtenAt >= existing.writtenAt) {
			installs.set(key, { dir, ompVersion: row.ompVersion, writtenAt: row.writtenAt });
		}
	}
	return {
		installs: [...installs.values()],
		lastSynced: typeof data.lastSynced === "string" ? data.lastSynced : undefined,
	};
}

/** The omp version stamped in an install's manifest: null when the file is absent, "" when unstamped or unparsable. */
async function readManifestVersion(file: string): Promise<string | null> {
	try {
		const data: unknown = await Bun.file(file).json();
		if (isRecord(data) && typeof data.version_name === "string") return data.version_name;
	} catch (error) {
		if (isEnoent(error)) return null;
		if (!(error instanceof SyntaxError)) throw error;
	}
	return "";
}

/** Adds the default folder to `registry` once it holds an install; returns whether it was added. */
async function adoptDefaultInstall(registry: RelayInstallRegistry, defaultDir: string): Promise<boolean> {
	try {
		const dir = await fs.realpath(defaultDir);
		if (findInstall(registry, dir)) return false;
		const manifest = await fs.stat(path.join(dir, "manifest.json"));
		if (!manifest.isFile()) return false;
		registry.installs.push({ dir, ompVersion: null, writtenAt: manifest.mtimeMs });
		return true;
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

/** Every install record, the default folder included once it exists. */
async function knownInstalls(options: RelayInstallLocations): Promise<RelayInstall[]> {
	const { registryFile, defaultDir } = resolveLocations(options);
	const registry = await readRelayInstallRegistry(registryFile);
	await adoptDefaultInstall(registry, defaultDir);
	return registry.installs;
}

/** Report known install folders and their recorded versions for the panel diagnostics. */
export async function readRelayInstalls(options: RelayInstallLocations = {}): Promise<PanelInstall[]> {
	return Promise.all(
		(await knownInstalls(options)).map(async ({ dir, ompVersion }) => ({
			dir,
			version: ompVersion,
			missing: !(await Bun.file(path.join(dir, "manifest.json")).exists()),
		})),
	);
}

/**
 * The Chrome ids of every registered install (the default folder included once it exists): the origins the native
 * messaging host admits and the extensions a relay may rewrite and reload. Registry dirs are canonical, so each id is
 * the one Chrome derived when the folder was loaded unpacked.
 */
export async function registeredRelayExtensionIds(options: RelayInstallLocations = {}): Promise<string[]> {
	return (await knownInstalls(options)).map(row => extensionIdForPath(row.dir));
}

/** Install the requested copy, recording its real directory and preserving any existing default installation. */
export async function installRelayExtension(dir: string, options: RelayInstallLocations = {}): Promise<string> {
	const { registryFile, defaultDir } = resolveLocations(options);
	let written = false;
	const canonical = await withRegistry(registryFile, async registry => {
		await fs.mkdir(dir, { recursive: true });
		const canonical = await fs.realpath(dir);
		written = await writeRelayExtension(canonical, VERSION);
		let current = findInstall(registry, canonical);
		const updated = !current || written || current.ompVersion !== VERSION;
		if (!current) {
			current = { dir: canonical, ompVersion: VERSION, writtenAt: 0 };
			registry.installs.push(current);
		}
		if (updated) markWritten(current);
		const adopted = await adoptDefaultInstall(registry, defaultDir);
		if (updated || adopted) await saveRegistry(registryFile, registry);
		return canonical;
	});
	if (written) await recheckRelay(options);
	return canonical;
}

/** Install sync modes: explicit replacement, version-change backstop, or older-relay protection. */
export interface RelayInstallSyncOptions extends RelayInstallLocations {
	mode?: "explicit" | "startup" | "relay";
}

/** Brings one install folder up to this omp's assets; returns whether the registry row changed. */
async function syncInstall(
	row: RelayInstall,
	mode: RelayInstallSyncOptions["mode"],
	load: () => Promise<RelayExtensionBundle>,
	results: RelayInstallSyncResult[],
): Promise<boolean> {
	const { dir } = row;
	try {
		if (!(await fs.lstat(dir)).isDirectory()) {
			results.push({ dir, status: "missing" });
			return false;
		}
		const installed = await readManifestVersion(path.join(dir, "manifest.json"));
		if (mode === "relay" && installed !== null && isOlderOmpVersion(VERSION, installed)) {
			results.push({ dir, status: "up to date", ompVersion: installed });
			return false;
		}
		const written = await writeRelayExtension(dir, VERSION, load());
		results.push({ dir, status: written ? "written" : "up to date", ompVersion: VERSION });
		if (!written && row.ompVersion === VERSION) return false;
		markWritten(row);
		return true;
	} catch (error) {
		results.push(
			isEnoent(error) ? { dir, status: "missing" } : { dir, status: "failed", error: errorMessage(error) },
		);
		return false;
	}
}

/** Reconcile every known install with this omp's assets without recreating missing directories. */
export async function syncRelayInstalls(options: RelayInstallSyncOptions = {}): Promise<RelayInstallSyncResult[]> {
	const { mode } = options;
	const { registryFile, defaultDir } = resolveLocations(options);
	const initial = await readRelayInstallRegistry(registryFile);
	if (initial.installs.length === 0 && !(await Bun.file(path.join(defaultDir, "manifest.json")).exists())) return [];
	// A source checkout is often temporary: merely starting omp from one must not point Chrome at it, or
	// removing the checkout breaks the relay. `omp browser-relay install` or `sync` still hands it over.
	if (mode === "startup" && isSourceCheckout() && (await relayLauncherHeldByAnother(path.dirname(registryFile)))) {
		return [];
	}
	// Loaded at most once per sync, on the first folder written, and released when the sync returns.
	let bundle: Promise<RelayExtensionBundle> | undefined;
	const load = (): Promise<RelayExtensionBundle> => (bundle ??= loadRelayExtension());
	// The files this omp writes: a source checkout changes the build, not the version. Builds carry the build id
	// beside the embedded asset, so only a source checkout loads here; one that never generated it fails here.
	const stamp = `${VERSION}+${embeddedRelayExtensionBuild ?? (await load()).build}`;
	if (mode === "startup" && initial.lastSynced === stamp) return [];
	const synced = await withRegistry(registryFile, async registry => {
		if (mode === "startup" && registry.lastSynced === stamp) return [];
		let changed = await adoptDefaultInstall(registry, defaultDir);
		const results: RelayInstallSyncResult[] = [];
		for (const row of registry.installs) {
			if (await syncInstall(row, mode, load, results)) changed = true;
		}
		if (mode !== "relay") {
			try {
				const dir = path.dirname(registryFile);
				const failures = await refreshRelayNativeHost(
					registry.installs.map(row => extensionIdForPath(row.dir)),
					{ dir, home: options.registryFile ? dir : undefined },
				);
				// A browser location the user cannot write does not heal between startups: it is reported once per
				// omp build, not retried on each start. `omp browser-relay sync` always retries it.
				if (registry.lastSynced !== stamp && !results.some(result => result.status === "failed")) {
					registry.lastSynced = stamp;
					changed = true;
				}
				for (const { manifest, error } of failures) {
					results.push({ dir: manifest, status: "failed", error: errorMessage(error) });
				}
			} catch (error) {
				logger.warn("browser relay native host refresh failed", { error: String(error) });
			}
		}
		if (changed) await saveRegistry(registryFile, registry);
		return results;
	});
	// The relay's own sync already reloads the extension it ran for.
	if (mode !== "relay" && synced.some(result => result.status === "written")) await recheckRelay(options);
	return synced;
}

/** Catch up installs on a normal startup after a version change without delaying the session. */
export function syncRelayInstallsOnStartup(): void {
	void syncRelayInstalls({ mode: "startup" })
		.then(results => {
			for (const result of results) {
				if (result.status === "failed") logger.warn("browser relay install sync failed", result);
			}
		})
		.catch(error => logger.warn("browser relay install sync failed", { error: String(error) }));
}
