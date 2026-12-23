/**
 * Registry read/write operations for the marketplace plugin system.
 *
 * Registries:
 *   - marketplaces.json at getMarketplacesRegistryPath() — which catalogs the user has added
 *   - installed_plugins.json under getPluginsDir() — which plugins are installed
 *   - project_registries.json next to it — which project installed_plugins.json files
 *     link into the shared user plugin cache
 *   - plugin_cache_owners.json — cache reservations independent of the restorable project list
 *
 * Read/write functions accept explicit file paths so callers control the
 * location. Path helpers compute the default paths from the dir singleton.
 *
 * Writers replace registries atomically (tmp + rename).
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";

import { getPluginsDir, isEnoent, logger, tryParseJson } from "@oh-my-pi/pi-utils";
import { replaceFileAtomically } from "../../../utils/atomic-file";

export { getMarketplacesRegistryPath } from "@oh-my-pi/pi-utils";

import type {
	InstalledPluginEntry,
	InstalledPluginsRegistry,
	MarketplaceRegistryEntry,
	MarketplacesRegistry,
} from "./types";
import { nameSegmentCollisionKey } from "./types";

export function getInstalledPluginsRegistryPath(): string {
	return path.join(getPluginsDir(), "installed_plugins.json");
}

export function getMarketplacesCacheDir(): string {
	return path.join(getPluginsDir(), "cache", "marketplaces");
}

export function getPluginsCacheDir(): string {
	return path.join(getPluginsDir(), "cache", "plugins");
}

// ── Atomic write ─────────────────────────────────────────────────────

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
	const content = `${JSON.stringify(data, null, 2)}\n`;
	const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`;
	try {
		await Bun.write(tmpPath, content);
		await replaceFileAtomically(tmpPath, filePath);
	} catch (err) {
		await fs.unlink(tmpPath).catch(() => {});
		throw err;
	}
}

// ── Marketplaces registry ────────────────────────────────────────────

function emptyMarketplacesRegistry(): MarketplacesRegistry {
	return { version: 1, marketplaces: [] };
}

export async function readMarketplacesRegistry(filePath: string): Promise<MarketplacesRegistry> {
	try {
		const content = await Bun.file(filePath).text();
		const data = tryParseJson<MarketplacesRegistry>(content);
		if (!data || typeof data !== "object" || data.version !== 1 || !Array.isArray(data.marketplaces)) {
			logger.warn("Invalid marketplaces registry, returning empty", { path: filePath });
			return emptyMarketplacesRegistry();
		}
		return data;
	} catch (err) {
		if (isEnoent(err)) return emptyMarketplacesRegistry();
		throw err;
	}
}

export async function writeMarketplacesRegistry(filePath: string, reg: MarketplacesRegistry): Promise<void> {
	await atomicWriteJson(filePath, reg);
}

// ── Installed plugins registry ───────────────────────────────────────

function emptyInstalledPluginsRegistry(): InstalledPluginsRegistry {
	return { version: 2, plugins: {} };
}

/**
 * Reads an installed-plugins registry. Lenient by default: malformed content reads as empty.
 * `strict` throws on malformed content or install paths instead, for callers that write the
 * registry back or decide what is still referenced; `"required"` also throws when the file is missing.
 */
export async function readInstalledPluginsRegistry(
	filePath: string,
	strict: boolean | "required" = false,
): Promise<InstalledPluginsRegistry> {
	try {
		const content = await Bun.file(filePath).text();
		const data = tryParseJson<InstalledPluginsRegistry>(content);
		if (
			!data ||
			typeof data !== "object" ||
			typeof data.version !== "number" ||
			(strict && data.version !== 2) ||
			!data.plugins ||
			typeof data.plugins !== "object" ||
			Array.isArray(data.plugins)
		) {
			if (strict) throw new Error(`Invalid installed plugins registry: ${filePath}`);
			logger.warn("Invalid installed plugins registry, returning empty", { path: filePath });
			return emptyInstalledPluginsRegistry();
		}
		if (
			strict &&
			Object.values(data.plugins).some(
				entries =>
					!Array.isArray(entries) ||
					entries.some(entry => typeof entry?.installPath !== "string" || !path.isAbsolute(entry.installPath)),
			)
		)
			throw new Error(`Invalid plugin install paths: ${filePath}`);
		// Lenient discovery reads preserve compatibility with older registry formats.
		return { ...data, version: 2 };
	} catch (err) {
		if (isEnoent(err)) {
			if (strict !== "required") return emptyInstalledPluginsRegistry();
			// Keep the filesystem error code for callers that can safely recover a missing file.
			if (err instanceof Error) {
				err.message = `Missing plugin registry (ENOENT): ${filePath}. Restore it from backup. Only if the installs were intentionally removed, recreate it with {"version":2,"plugins":{}}.`;
			}
		}
		throw err;
	}
}

export async function writeInstalledPluginsRegistry(filePath: string, reg: InstalledPluginsRegistry): Promise<void> {
	await atomicWriteJson(filePath, reg);
}

// ── Project registries index ─────────────────────────────────────────

/**
 * Path of the user-level index of project `installed_plugins.json` files.
 * Project-scope installs link into the shared user plugin cache, so cache
 * cleanup must consult every project registry, not only the cwd one.
 */
export function getProjectRegistriesIndexPath(userRegistryPath: string): string {
	return path.join(path.dirname(userRegistryPath), "project_registries.json");
}

export interface PluginCacheOwners {
	/**
	 * Cache entry names present when tracking began or was repaired. A project install the index
	 * never recorded may link any of them, so cleanup never removes them. Absent in an index written
	 * before tracking covered every install: cleanup must pin the cache before it removes anything.
	 */
	pinned: string[];
	/** Reservations by registry path and directory identity. A new project can reuse an offline one's path. */
	references: Record<string, Record<string, string[]>>;
}

export interface ProjectRegistriesIndex extends PluginCacheOwners {
	/** Absolute paths of project registries that may reference the shared plugin cache. */
	registries: string[];
	/** Held only by a replacement list, not permanently pinned when the original is restored. */
	recoveryPins?: string[];
}

type ProjectTracking = ProjectRegistriesIndex | { registries: string[] };

function absolutePaths(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(p => typeof p === "string" && path.isAbsolute(p));
}

function cacheNames(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(n => typeof n === "string" && n && path.basename(n) === n);
}

function cacheOwnersPath(indexPath: string): string {
	return path.join(path.dirname(indexPath), "plugin_cache_owners.json");
}

/** The project list may be rolled back independently of installs made against the shared cache. */
export async function readPluginCacheOwners(indexPath: string): Promise<PluginCacheOwners | undefined> {
	const file = cacheOwnersPath(indexPath);
	let content: string;
	try {
		content = await Bun.file(file).text();
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	const data = tryParseJson<{ version?: unknown; pinned?: unknown; references?: unknown }>(content);
	const pinned = data?.pinned;
	const references = data?.references;
	if (
		data?.version !== 1 ||
		!cacheNames(pinned) ||
		!references ||
		typeof references !== "object" ||
		Array.isArray(references) ||
		!Object.entries(references).every(
			([file, projects]) =>
				path.isAbsolute(file) &&
				projects &&
				typeof projects === "object" &&
				!Array.isArray(projects) &&
				Object.entries(projects).every(
					([id, paths]) => /^-?[0-9]+:[0-9]+:-?[0-9]+$/.test(id) && absolutePaths(paths),
				),
		)
	) {
		throw new Error(`Invalid plugin cache ownership records: ${file}`);
	}
	return { pinned, references: references as PluginCacheOwners["references"] };
}

export async function writePluginCacheOwners(
	indexPath: string,
	{ pinned, references }: PluginCacheOwners,
): Promise<void> {
	await atomicWriteJson(cacheOwnersPath(indexPath), { version: 1, pinned, references });
}

// Older CLIs test `registries.includes(path.resolve(file))` before writing the list. If the
// spelling matches, a legacy upgrade can change an offline project's versions without ever
// invalidating cacheTracking. Keep paths readable by those CLIs, but make their next install
// append the canonical path and rewrite the list without the marker. Decode both spellings
// to one registry before comparing reservations or reporting a path to the user.
function trackedRegistryPath(file: string): string {
	const name = path.basename(file);
	return `${file.slice(0, -name.length)}.${path.sep}${name}`;
}

/** Read indexed paths, or `[]` for a missing/malformed index. Not suitable for cache cleanup. */
export function readProjectRegistriesIndex(filePath: string): Promise<string[]>;
/** Read tracking metadata; `undefined` only when missing, and throws on invalid/unreadable content. */
export function readProjectRegistriesIndex(filePath: string, mode: "tracking"): Promise<ProjectTracking | undefined>;
export async function readProjectRegistriesIndex(
	filePath: string,
	mode?: "tracking",
): Promise<string[] | ProjectTracking | undefined> {
	let content: string;
	try {
		content = await Bun.file(filePath).text();
	} catch (err) {
		if (isEnoent(err)) return mode === "tracking" ? undefined : [];
		throw err;
	}
	const data = tryParseJson<{
		version?: unknown;
		registries?: unknown;
		cacheTracking?: unknown;
		recoveryPins?: unknown;
	}>(content);
	const registries = data?.registries;
	if (mode !== "tracking") {
		if (Array.isArray(registries)) {
			return [...new Set(registries.filter((file): file is string => typeof file === "string").map(path.normalize))];
		}
		logger.warn("Invalid project registries index, returning empty", { path: filePath });
		return [];
	}
	if (
		data?.version !== 1 ||
		!absolutePaths(registries) ||
		(data.cacheTracking !== undefined && data.cacheTracking !== true) ||
		(data.recoveryPins !== undefined && !cacheNames(data.recoveryPins))
	) {
		throw new Error(`Invalid project registries index: ${filePath}`);
	}
	// A legacy writer replaces the list without the tracking marker. Its installs predate our
	// reservations, so the manager must establish a conservative baseline before sweeping.
	const paths = registries.map(path.normalize);
	if (!data.cacheTracking || registries.some((file, i) => file !== trackedRegistryPath(paths[i]))) {
		return { registries: [...new Set(paths)] };
	}
	const owners = await readPluginCacheOwners(filePath);
	return owners ? { registries: paths, ...owners, recoveryPins: data.recoveryPins } : { registries: paths };
}

export async function writeProjectRegistriesIndex(
	filePath: string,
	index: readonly string[] | ProjectRegistriesIndex,
): Promise<void> {
	if (!("registries" in index)) return atomicWriteJson(filePath, { version: 1, registries: index });
	// Publish reservations first: an interrupted update must never leave the list ahead of the cache.
	await writePluginCacheOwners(filePath, index);
	await atomicWriteJson(filePath, {
		version: 1,
		registries: index.registries.map(trackedRegistryPath),
		cacheTracking: true,
		recoveryPins: index.recoveryPins,
	});
}

// ── Marketplace CRUD ─────────────────────────────────────────────────
// Pure functions that transform registry state. Caller is responsible for
// reading, mutating, and writing back.

export function addMarketplaceEntry(reg: MarketplacesRegistry, entry: MarketplaceRegistryEntry): MarketplacesRegistry {
	const key = nameSegmentCollisionKey(entry.name);
	const existing = reg.marketplaces.find(m => nameSegmentCollisionKey(m.name) === key);
	if (existing) {
		if (existing.name === entry.name) {
			throw new Error(`Marketplace "${entry.name}" already exists`);
		}
		throw new Error(
			`Marketplace "${entry.name}" conflicts with existing marketplace "${existing.name}" on case-insensitive filesystems`,
		);
	}
	return { ...reg, marketplaces: [...reg.marketplaces, entry] };
}

export function removeMarketplaceEntry(reg: MarketplacesRegistry, name: string): MarketplacesRegistry {
	const filtered = reg.marketplaces.filter(m => m.name !== name);
	if (filtered.length === reg.marketplaces.length) {
		throw new Error(`Marketplace "${name}" not found`);
	}
	return { ...reg, marketplaces: filtered };
}

export function getMarketplaceEntry(reg: MarketplacesRegistry, name: string): MarketplaceRegistryEntry | undefined {
	return reg.marketplaces.find(m => m.name === name);
}

// ── Installed plugin CRUD ────────────────────────────────────────────

export function addInstalledPlugin(
	reg: InstalledPluginsRegistry,
	id: string,
	entry: InstalledPluginEntry,
): InstalledPluginsRegistry {
	const existing = reg.plugins[id] ?? [];
	return {
		...reg,
		plugins: { ...reg.plugins, [id]: [...existing, entry] },
	};
}

export function removeInstalledPlugin(reg: InstalledPluginsRegistry, id: string): InstalledPluginsRegistry {
	if (!(id in reg.plugins)) {
		throw new Error(`Plugin "${id}" not found in registry`);
	}
	const { [id]: _, ...rest } = reg.plugins;
	return { ...reg, plugins: rest };
}

export function getInstalledPlugin(reg: InstalledPluginsRegistry, id: string): InstalledPluginEntry[] | undefined {
	return reg.plugins[id];
}

/**
 * Collect all installPath values referenced by any of the provided registries.
 * Use this before deleting a cached plugin directory to verify it is not still
 * referenced by another scope's registry.
 */
export function collectReferencedPaths(...registries: InstalledPluginsRegistry[]): Set<string> {
	const paths = new Set<string>();
	for (const registry of registries) {
		for (const entries of Object.values(registry.plugins)) {
			for (const entry of entries) paths.add(entry.installPath);
		}
	}
	return paths;
}
