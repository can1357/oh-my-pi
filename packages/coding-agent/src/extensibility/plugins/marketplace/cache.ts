/**
 * Plugin cache management.
 *
 * Cache layout: `<cacheDir>/<marketplace>___<pluginName>___<version>/`
 * Further copies of the same version have an `@` generation suffix.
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

import { hasFsCode, isEnoent } from "@oh-my-pi/pi-utils";
import { runBunCli } from "../bun-cli";

import { isValidNameSegment } from "./types";

// Reject anything that could be used for path traversal or shell injection in
// version strings. Only printable, unambiguous characters are allowed.
const VERSION_RE = /^[a-zA-Z0-9._+-]+$/;
const GENERATION_SUFFIX_RE = /@[a-zA-Z0-9]{6}$/;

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

/** Enumerate physical copies of the specified retired logical keys, not other versions. */
export async function listPublishedCacheCopies(prefix: string, logicalKeys: ReadonlySet<string>): Promise<string[]> {
	if (logicalKeys.size === 0) return [];
	const cacheDir = path.dirname(prefix);
	try {
		const entries = await fs.readdir(cacheDir, { withFileTypes: true });
		const copies: string[] = [];
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const candidate = path.resolve(cacheDir, entry.name);
			if (
				getPublishedCacheVersion(prefix, candidate) !== undefined &&
				logicalKeys.has(logicalCachePath(candidate))
			) {
				copies.push(candidate);
			}
		}
		return copies;
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
}

function* generationPaths(logicalPath: string, entries: readonly nodeFs.Dirent[]): Iterable<string> {
	const base = path.basename(logicalPath).toLowerCase();
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const suffix = GENERATION_SUFFIX_RE.exec(entry.name)?.[0];
		if (suffix && entry.name.slice(0, -suffix.length).toLowerCase() === base) {
			// Use the requested spelling; only the filesystem knows whether the case aliases.
			yield `${logicalPath}${suffix}`;
		}
	}
}

async function lstatIfPresent(filePath: string): Promise<nodeFs.Stats | undefined> {
	try {
		return await fs.lstat(filePath);
	} catch (error) {
		if (isEnoent(error)) return undefined;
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

/** Install the dependencies that `dir/package.json` declares, when it declares any. */
async function installDeclaredDependencies(dir: string, pluginName: string): Promise<void> {
	if ((await readDeclaredDependencies(dir)).length === 0) return;
	const { exitCode, stderr } = await runBunCli(DEPENDENCY_INSTALL_ARGS, dir);
	if (exitCode !== 0) {
		throw new Error(`Failed to install dependencies for ${pluginName}: ${stderr}`);
	}
}

export interface StagedPluginCache extends AsyncDisposable {
	readonly logicalPath: string;
	publish(): Promise<string>;
}

/** Prepare an unpublished sibling before taking the marketplace write lock. */
export async function stagePluginCache(
	sourcePath: string,
	cacheDir: string,
	marketplace: string,
	pluginName: string,
	version: string,
	prepare?: (stagingPath: string) => Promise<void>,
): Promise<StagedPluginCache> {
	const logicalPath = getCachedPluginPath(cacheDir, marketplace, pluginName, version);
	const stagingPrefix = path.join(cacheDir, ".stage-");
	await fs.mkdir(cacheDir, { recursive: true });
	const stagingPath = await fs.mkdtemp(stagingPrefix);
	try {
		const mode = process.platform === "win32" ? undefined : (await fs.stat(sourcePath)).mode & 0o777;
		await fs.cp(sourcePath, stagingPath, { recursive: true });
		await installDeclaredDependencies(stagingPath, pluginName);
		await prepare?.(stagingPath);
		if (mode !== undefined) await fs.chmod(stagingPath, mode);
	} catch (error) {
		await fs.rm(stagingPath, { recursive: true, force: true }).catch(() => {});
		throw error;
	}

	let published = false;
	return {
		logicalPath,
		async publish() {
			let occupied = (await lstatIfPresent(logicalPath)) !== undefined;
			if (!occupied) {
				for (const previous of generationPaths(logicalPath, await fs.readdir(cacheDir, { withFileTypes: true }))) {
					if ((await lstatIfPresent(previous))?.isDirectory()) {
						occupied = true;
						break;
					}
				}
			}
			if (!occupied) {
				try {
					await fs.rename(stagingPath, logicalPath);
					published = true;
					return logicalPath;
				} catch (error) {
					if (!hasFsCode(error, "EEXIST") && !hasFsCode(error, "ENOTEMPTY")) throw error;
				}
			}
			const targetPath = `${logicalPath}@${stagingPath.slice(stagingPrefix.length)}`;
			if (await lstatIfPresent(targetPath)) throw new Error(`Plugin cache generation exists: ${targetPath}`);
			await fs.rename(stagingPath, targetPath);
			published = true;
			return targetPath;
		},
		async [Symbol.asyncDispose]() {
			if (!published) await fs.rm(stagingPath, { recursive: true, force: true }).catch(() => {});
		},
	};
}

/** Prepare and publish a cache copy without moving any prior copy. */
export async function cachePlugin(
	sourcePath: string,
	cacheDir: string,
	marketplace: string,
	pluginName: string,
	version: string,
	prepare?: (stagingPath: string) => Promise<void>,
): Promise<string> {
	await using staged = await stagePluginCache(sourcePath, cacheDir, marketplace, pluginName, version, prepare);
	return await staged.publish();
}

/** Synchronous check for any published copy of the exact key. */
export function isCached(cacheDir: string, marketplace: string, pluginName: string, version: string): boolean {
	const targetPath = getCachedPluginPath(cacheDir, marketplace, pluginName, version);
	if (nodeFs.existsSync(targetPath)) return true;
	try {
		for (const generation of generationPaths(targetPath, nodeFs.readdirSync(cacheDir, { withFileTypes: true }))) {
			if (nodeFs.lstatSync(generation, { throwIfNoEntry: false })?.isDirectory()) return true;
		}
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	return false;
}

/** Remove only the legacy unsuffixed directory; installed copies use registry-aware retirement. */
export async function removeCachedPlugin(
	cacheDir: string,
	marketplace: string,
	pluginName: string,
	version: string,
): Promise<void> {
	const targetPath = getCachedPluginPath(cacheDir, marketplace, pluginName, version);
	await fs.rm(targetPath, { recursive: true, force: true });
}

/**
 * Remove all cache entries whose full path is not in `installedPaths`.
 *
 * Returns the count of removed directories. If `cacheDir` does not exist,
 * returns `{ removed: 0 }` rather than throwing.
 */
export async function cleanOrphanedCache(cacheDir: string, installedPaths: Set<string>): Promise<{ removed: number }> {
	let entries: string[];
	try {
		entries = await fs.readdir(cacheDir);
	} catch (err) {
		if (isEnoent(err)) return { removed: 0 };
		throw err;
	}

	let removed = 0;
	for (const entry of entries) {
		const fullPath = path.join(cacheDir, entry);
		if (!installedPaths.has(fullPath)) {
			await fs.rm(fullPath, { recursive: true, force: true });
			removed++;
		}
	}

	return { removed };
}
