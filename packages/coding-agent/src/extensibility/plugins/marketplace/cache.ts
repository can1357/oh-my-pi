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
 * Copy `sourcePath` into the cache, returning the absolute cache path.
 *
 * Idempotent: if the target already exists it is replaced, so a partial previous cache is never
 * silently reused. The copy is made beside the target and swapped in by two renames; the previous
 * copy is deleted only after the new one is in place, so a running session that reads the plugin
 * during a same-version reinstall finds it missing only between the two renames, not for the
 * whole recursive delete. Declared dependencies are installed in the copy before it replaces the
 * cached one, so a failed install leaves the previous copy in place.
 */
export async function cachePlugin(
	sourcePath: string,
	cacheDir: string,
	marketplace: string,
	pluginName: string,
	version: string,
): Promise<string> {
	const targetPath = getCachedPluginPath(cacheDir, marketplace, pluginName, version);

	// Ensure cache directory exists before writing into it
	await fs.mkdir(cacheDir, { recursive: true });

	// Keep both swap paths beside the target for renames, but outside the cache key namespace
	// so orphan cleanup never sees an in-progress swap as a cached version.
	const swapId = crypto.randomUUID();
	const stagingPath = path.join(cacheDir, `.staging-${swapId}`);
	const previousPath = path.join(cacheDir, `.previous-${swapId}`);
	let movedAside = false;
	try {
		await fs.cp(sourcePath, stagingPath, { recursive: true });
		await installDeclaredDependencies(stagingPath, pluginName);
		try {
			await fs.rename(targetPath, previousPath);
			movedAside = true;
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}
		await fs.rename(stagingPath, targetPath);
	} catch (err) {
		// Clean up staging dir on any failure; put an existing targetPath back
		if (movedAside) await fs.rename(previousPath, targetPath).catch(() => {});
		await fs.rm(stagingPath, { recursive: true, force: true }).catch(() => {});
		throw err;
	}
	if (movedAside) {
		// The new copy is in place, so the install succeeded: a leftover old copy only takes disk space.
		await fs.rm(previousPath, { recursive: true, force: true }).catch(error => {
			logger.warn("Could not remove the previous plugin cache copy", { path: previousPath, error });
		});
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
