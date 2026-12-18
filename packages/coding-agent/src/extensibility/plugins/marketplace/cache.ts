/**
 * Plugin cache management.
 *
 * Cache layout: `<cacheDir>/<marketplace>___<pluginName>___<version>/`
 *
 * All three components are validated before any filesystem operation:
 *   - marketplace / pluginName: isValidNameSegment (alnum + . - , max 64)
 *   - version: isValidVersionForCache (alnum + ._+-, max 128)
 *
 * This ensures cache paths cannot be crafted to escape the cache directory.
 */

import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import { runBunCli } from "../bun-cli";

import { isValidNameSegment } from "./types";

// Reject anything that could be used for path traversal or shell injection in
// version strings. Only printable, unambiguous characters are allowed.
const VERSION_RE = /^[a-zA-Z0-9._+-]+$/;

/** Return true when `version` is safe for use as a cache path component. */
export function isValidVersionForCache(version: string): boolean {
	// prevent path-traversal sequences like ".." or "1..2"
	return version.length > 0 && version.length <= 128 && VERSION_RE.test(version) && !version.includes("..");
}

function validateCacheComponents(marketplace: string, pluginName: string, version: string): void {
	if (!isValidNameSegment(marketplace)) {
		throw new Error(`Invalid marketplace name for cache: "${marketplace}"`);
	}
	if (!isValidNameSegment(pluginName)) {
		throw new Error(`Invalid plugin name for cache: "${pluginName}"`);
	}
	if (!isValidVersionForCache(version)) {
		throw new Error(`Invalid version for cache: "${version}"`);
	}
}

/**
 * Return the absolute path for a cached plugin directory.
 * Throws if any component fails validation.
 */
export function getCachedPluginPath(
	cacheDir: string,
	marketplace: string,
	pluginName: string,
	version: string,
): string {
	validateCacheComponents(marketplace, pluginName, version);
	return path.join(cacheDir, `${marketplace}___${pluginName}___${version}`);
}

/**
 * `bun install` arguments for a marketplace plugin's dependencies. `--production` leaves out its
 * devDependencies, and `--ignore-scripts` keeps its own lifecycle scripts from running at install,
 * upgrade or unattended auto-update.
 */
export const DEPENDENCY_INSTALL_ARGS = ["install", "--production", "--ignore-scripts"] as const;

/** Names of the runtime dependencies `dir/package.json` declares; none without a package.json. */
export async function readDeclaredDependencies(dir: string): Promise<string[]> {
	try {
		const manifest: { dependencies?: Record<string, string> } = await Bun.file(path.join(dir, "package.json")).json();
		return Object.keys(manifest.dependencies ?? {});
	} catch (err) {
		if (isEnoent(err)) return [];
		throw err;
	}
}

/** Install the dependencies that `dir/package.json` declares, when it declares any. */
async function installDeclaredDependencies(dir: string, pluginName: string): Promise<void> {
	if ((await readDeclaredDependencies(dir)).length === 0) return;
	const { exitCode, stderr } = await runBunCli(DEPENDENCY_INSTALL_ARGS, dir);
	if (exitCode !== 0) {
		throw new Error(`Failed to install dependencies for ${pluginName}: ${stderr}`);
	}
}

/**
 * Copy `sourcePath` into a new staging directory in `cacheDir` and install its declared
 * dependencies there, returning the staging path for {@link publishStagedPlugin}.
 *
 * The copy sits beside the cache versions, so publishing is a rename, but outside the cache key
 * namespace, so orphan cleanup never sees it as a cached version. Each call stages under a unique
 * name and changes no cached version, so slow copies and installs need no cache lock. On failure
 * the staging directory is removed; otherwise the caller publishes or removes it.
 */
export async function stagePlugin(sourcePath: string, cacheDir: string, pluginName: string): Promise<string> {
	await fs.mkdir(cacheDir, { recursive: true });
	const stagingPath = path.join(cacheDir, `.staging-${crypto.randomUUID()}`);
	try {
		await fs.cp(sourcePath, stagingPath, { recursive: true });
		await installDeclaredDependencies(stagingPath, pluginName);
	} catch (err) {
		await fs.rm(stagingPath, { recursive: true, force: true }).catch(() => {});
		throw err;
	}
	return stagingPath;
}

/**
 * Move a {@link stagePlugin} copy to a target resolved by {@link getCachedPluginPath}.
 *
 * Idempotent: if the target already exists it is replaced, so a partial previous cache is never
 * silently reused. The staged copy is swapped in by two renames; the previous copy is deleted only
 * after the new one is in place, so a running session that reads the plugin during a same-version
 * reinstall finds it missing only between the two renames, not for the whole recursive delete.
 * On failure the previous copy is put back; the caller owns the staging directory.
 */
export async function publishStagedPlugin(stagingPath: string, targetPath: string): Promise<void> {
	// Beside the target for the rename, outside the cache key namespace like the staging copy.
	const previousPath = path.join(path.dirname(targetPath), `.previous-${crypto.randomUUID()}`);
	let movedAside = false;
	try {
		try {
			await fs.rename(targetPath, previousPath);
			movedAside = true;
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}
		await fs.rename(stagingPath, targetPath);
	} catch (err) {
		if (movedAside) await fs.rename(previousPath, targetPath).catch(() => {});
		throw err;
	}
	if (movedAside) {
		// The new copy is in place, so the install succeeded: a leftover old copy only takes disk space.
		await fs.rm(previousPath, { recursive: true, force: true }).catch(error => {
			logger.warn("Could not remove the previous plugin cache copy", { path: previousPath, error });
		});
	}
}

/**
 * Copy `sourcePath` into the cache, returning the absolute cache path: {@link stagePlugin} then
 * {@link publishStagedPlugin}, so a failed dependency install leaves the previous copy in place.
 */
export async function cachePlugin(
	sourcePath: string,
	cacheDir: string,
	marketplace: string,
	pluginName: string,
	version: string,
): Promise<string> {
	const targetPath = getCachedPluginPath(cacheDir, marketplace, pluginName, version);
	const stagingPath = await stagePlugin(sourcePath, cacheDir, pluginName);
	try {
		await publishStagedPlugin(stagingPath, targetPath);
	} catch (err) {
		await fs.rm(stagingPath, { recursive: true, force: true }).catch(() => {});
		throw err;
	}
	return targetPath;
}

/**
 * Synchronous check — true when the cache directory exists on disk.
 * Uses `existsSync` because callers may need to run this check inline without async.
 */
export function isCached(cacheDir: string, marketplace: string, pluginName: string, version: string): boolean {
	const targetPath = getCachedPluginPath(cacheDir, marketplace, pluginName, version);
	return nodeFs.existsSync(targetPath);
}

/** Remove a single cached plugin directory. No-op if it does not exist. */
export async function removeCachedPlugin(
	cacheDir: string,
	marketplace: string,
	pluginName: string,
	version: string,
): Promise<void> {
	const targetPath = getCachedPluginPath(cacheDir, marketplace, pluginName, version);
	await fs.rm(targetPath, { recursive: true, force: true });
}

/** List cache version directory names, ignoring in-progress swap copies, links, and unrelated entries. */
export async function listCacheVersions(cacheDir: string, pluginId?: string): Promise<string[]> {
	let entries: nodeFs.Dirent[];
	try {
		entries = await fs.readdir(cacheDir, { withFileTypes: true });
	} catch (err) {
		if (isEnoent(err)) return [];
		throw err;
	}

	const versions: string[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const match = /^([^_]+)___([^_]+)___(.+)$/.exec(entry.name);
		if (!match) continue;
		const [, market, name, version] = match;
		// Older installers do not take the cache lock. During their two-rename swap the
		// Date.now()-suffixed directories may be the only copies usable for publish or rollback.
		if (/\.(?:staging|previous)-\d{13}$/.test(version)) continue;
		if (!isValidNameSegment(market) || !isValidNameSegment(name) || !isValidVersionForCache(version)) continue;
		if (!pluginId || `${name}@${market}` === pluginId) versions.push(entry.name);
	}
	return versions;
}

export interface PluginCacheCleanup {
	removed: number;
	/** Unreferenced-on-record versions retained because we don't know every project that may use them. */
	retainedLegacy?: number;
	/** Registry files whose project directories were unavailable, so their saved references were retained. */
	unavailableProjects?: string[];
}

/** Match registry paths and their real targets to the same case-folded keys used during cleanup. */
export async function referencedCacheVersions(
	cacheDir: string,
	installedPaths: Iterable<string>,
): Promise<Set<string>> {
	const root = path.resolve(cacheDir).toLowerCase();
	const referenced = new Set<string>();
	let realRoot: string | undefined;
	const retain = (root: string, installPath: string) => {
		const [entry] = path.relative(root, installPath.toLowerCase()).split(path.sep, 1);
		if (entry && entry !== "..") referenced.add(entry);
	};
	for (const installPath of installedPaths) {
		retain(root, path.resolve(installPath));
		try {
			realRoot ??= (await fs.realpath(cacheDir)).toLowerCase();
			retain(realRoot, await fs.realpath(installPath));
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}
	}

	return referenced;
}

/** Remove unreferenced version directories, retaining any that predate trustworthy project tracking. */
export async function cleanOrphanedCache(
	cacheDir: string,
	installedPaths: ReadonlySet<string>,
	pluginId?: string,
	pinned: readonly string[] = [],
): Promise<PluginCacheCleanup> {
	const versions = await listCacheVersions(cacheDir, pluginId);
	if (versions.length === 0) return { removed: 0 };
	const referenced = await referencedCacheVersions(cacheDir, installedPaths);
	const legacy = new Set(pinned.map(name => name.toLowerCase()));
	let removed = 0;
	let retainedLegacy = 0;
	for (const entry of versions) {
		const key = entry.toLowerCase();
		if (referenced.has(key)) continue;
		if (legacy.has(key)) {
			retainedLegacy++;
			continue;
		}
		await fs.rm(path.join(cacheDir, entry), { recursive: true, force: true });
		removed++;
	}
	return retainedLegacy > 0 ? { removed, retainedLegacy } : { removed };
}
