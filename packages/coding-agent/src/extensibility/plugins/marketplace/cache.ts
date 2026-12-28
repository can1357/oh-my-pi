import * as fs from "node:fs/promises";
import * as path from "node:path";

import { getPluginsDir, hasFsCode, isEnoent } from "@oh-my-pi/pi-utils";

import { CACHE_BASENAME_RE, GENERATION_SUFFIX_RE } from "./cache-format";
import { isValidNameSegment } from "./types";

const VERSION_RE = /^[a-zA-Z0-9._+-]+$/;

/** Return true when `version` is safe for use as a cache path component. */
export function isValidVersionForCache(version: string): boolean {
	// prevent path-traversal sequences like ".." or "1..2"
	return version.length > 0 && version.length <= 128 && VERSION_RE.test(version) && !version.includes("..");
}

/** The absolute cache pathname prefix for every version of one marketplace plugin. */
export function getCachedPluginPrefix(cacheDir: string, marketplace: string, pluginName: string): string {
	if (!isValidNameSegment(marketplace)) {
		throw new Error(`Invalid marketplace name for cache: "${marketplace}"`);
	}
	if (!isValidNameSegment(pluginName)) {
		throw new Error(`Invalid plugin name for cache: "${pluginName}"`);
	}
	return path.resolve(cacheDir, `${marketplace}___${pluginName}___`);
}

/**
 * Return the legacy path for a logical cache key, not necessarily its published copy.
 * Throws if any component fails validation.
 */
export function getCachedPluginPath(
	cacheDir: string,
	marketplace: string,
	pluginName: string,
	version: string,
): string {
	const prefix = getCachedPluginPrefix(cacheDir, marketplace, pluginName);
	if (!isValidVersionForCache(version)) {
		throw new Error(`Invalid version for cache: "${version}"`);
	}
	return `${prefix}${version}`;
}

/** Remove a physical generation suffix when comparing logical cache keys. */
export function logicalCachePath(cachePath: string): string {
	return path.resolve(cachePath).replace(GENERATION_SUFFIX_RE, "");
}

/** Return the version only for a published pathname in this exact marketplace/plugin namespace. */
export function getPublishedCacheVersion(prefix: string, cachePath: string): string | undefined {
	const logicalPath = logicalCachePath(cachePath);
	if (!logicalPath.startsWith(prefix)) return undefined;
	const version = logicalPath.slice(prefix.length);
	return isValidVersionForCache(version) ? version : undefined;
}

/** Normalize only the generation component of a path in the marketplace cache. */
export async function pluginPathIdentity(
	filename: string,
	options: { home?: string; fallback?: "lexical" | "realpath" } = {},
): Promise<string> {
	const lexical = path.resolve(filename);
	const cache = path.resolve(getPluginsDir(options.home), "cache", "plugins");
	const physicalCache = await fs.realpath(cache).catch(() => cache);
	const physical = await fs.realpath(lexical).catch(error => {
		if (options.fallback === "lexical" || isEnoent(error)) return lexical;
		throw error;
	});
	const cachePrefix = `${physicalCache}${path.sep}`;
	if (physical.startsWith(cachePrefix)) {
		const [root, ...rest] = physical.slice(cachePrefix.length).split(path.sep);
		const logical = root.replace(GENERATION_SUFFIX_RE, "");
		if (CACHE_BASENAME_RE.test(logical)) return path.join(cache, logical, ...rest);
	}
	return options.fallback === "lexical" ? lexical : physical;
}

export async function cacheKeyIsPublished(key: string): Promise<boolean> {
	try {
		return (await fs.stat(key)).isDirectory();
	} catch (error) {
		if (isEnoent(error) || hasFsCode(error, "ENOTDIR")) return false;
		throw error;
	}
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
