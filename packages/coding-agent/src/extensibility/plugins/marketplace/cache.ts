/**
 * Plugin cache management.
 *
 * Cache layout: `<cacheDir>/<marketplace>___<pluginName>___<version>/`
 * Further copies of the same version have an `@` generation suffix. An install prepares its copy
 * in `<cacheDir>/.stage-<marketplace>___<pluginName>___<version>-<generation>/` first.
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

import { type FileLockHandle, hasFsCode, isEnoent, tryAcquireFileLock } from "@oh-my-pi/pi-utils";
import { runBunCli } from "../bun-cli";

import { isValidNameSegment } from "./types";

// Reject anything that could be used for path traversal or shell injection in
// version strings. Only printable, unambiguous characters are allowed.
const VERSION_RE = /^[a-zA-Z0-9._+-]+$/;
const GENERATION_SUFFIX_RE = /@[a-zA-Z0-9]{6}$/;
const STAGING_GENERATION_RE = /^[0-9a-f]{6}$/;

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

/**
 * Enumerate the physical copies (directories) of the specified logical keys, not other versions, or with
 * `kind` "links", the links a reinstall leaves at their former paths.
 */
export async function listPublishedCacheCopies(
	prefix: string,
	logicalKeys: ReadonlySet<string>,
	kind: "copies" | "links" = "copies",
): Promise<string[]> {
	if (logicalKeys.size === 0) return [];
	const cacheDir = path.dirname(prefix);
	try {
		const entries = await fs.readdir(cacheDir, { withFileTypes: true });
		const copies: string[] = [];
		for (const entry of entries) {
			if (kind === "copies" ? !entry.isDirectory() : !entry.isSymbolicLink()) continue;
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

/** The path prefix every staging directory of `logicalPath`'s key shares; a generation completes it. */
function stagingPrefix(logicalPath: string): string {
	return path.join(path.dirname(logicalPath), `.stage-${path.basename(logicalPath)}-`);
}

/** The suffix of a staging lease's lock file on Unix; Windows names a mutex instead and leaves no file. */
const LEASE_FILE_SUFFIX = ".lock";

/**
 * Release a staging directory's lease and remove its lock file. Nothing names the directory any more:
 * it was published, removed, or never created.
 */
async function releaseStagingLease(stagingPath: string, lease: FileLockHandle): Promise<void> {
	lease.release();
	await fs.rm(`${stagingPath}${LEASE_FILE_SUFFIX}`, { force: true });
}

/**
 * Remove each staging directory and lease file of `logicalPath`'s key that no install still holds. An
 * install takes its directory's lease before it creates the directory and keeps it until it publishes or
 * removes it, so a directory or lease file whose lease is free belongs to an install that stopped.
 */
export async function removeAbandonedStagingCopies(logicalPath: string): Promise<void> {
	const prefix = stagingPrefix(logicalPath);
	const cacheDir = path.dirname(prefix);
	let entries: nodeFs.Dirent[];
	try {
		entries = await fs.readdir(cacheDir, { withFileTypes: true });
	} catch (error) {
		if (isEnoent(error)) return;
		throw error;
	}
	// An install that stopped after it published, or before it created its directory, leaves only the lease file.
	const stagingPaths = new Set<string>();
	for (const entry of entries) {
		const entryPath = path.join(cacheDir, entry.name);
		let stagingPath: string | undefined;
		if (entry.isDirectory()) stagingPath = entryPath;
		else if (entry.isFile() && entryPath.endsWith(LEASE_FILE_SUFFIX)) {
			stagingPath = entryPath.slice(0, -LEASE_FILE_SUFFIX.length);
		}
		if (!stagingPath?.startsWith(prefix)) continue;
		if (STAGING_GENERATION_RE.test(stagingPath.slice(prefix.length))) stagingPaths.add(stagingPath);
	}
	for (const stagingPath of stagingPaths) {
		const lease = tryAcquireFileLock(stagingPath);
		if (!lease) continue;
		try {
			await fs.rm(stagingPath, { recursive: true, force: true });
		} finally {
			await releaseStagingLease(stagingPath, lease);
		}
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
	await fs.mkdir(cacheDir, { recursive: true });
	const generation = crypto.getRandomValues(new Uint8Array(3)).toHex();
	const stagingPath = `${stagingPrefix(logicalPath)}${generation}`;
	// The lease comes first, so the directory is never visible without a live owner.
	const lease = tryAcquireFileLock(stagingPath);
	if (!lease) throw new Error(`Plugin cache staging directory is in use: ${stagingPath}`);
	try {
		await fs.mkdir(stagingPath);
		const mode = process.platform === "win32" ? undefined : (await fs.stat(sourcePath)).mode & 0o777;
		await fs.cp(sourcePath, stagingPath, { recursive: true });
		await installDeclaredDependencies(stagingPath, pluginName);
		await prepare?.(stagingPath);
		if (mode !== undefined) await fs.chmod(stagingPath, mode);
	} catch (error) {
		await fs.rm(stagingPath, { recursive: true, force: true }).catch(() => {});
		await releaseStagingLease(stagingPath, lease).catch(() => {});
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
			const targetPath = `${logicalPath}@${generation}`;
			if (await lstatIfPresent(targetPath)) throw new Error(`Plugin cache generation exists: ${targetPath}`);
			await fs.rename(stagingPath, targetPath);
			published = true;
			return targetPath;
		},
		async [Symbol.asyncDispose]() {
			if (!published) await fs.rm(stagingPath, { recursive: true, force: true }).catch(() => {});
			await releaseStagingLease(stagingPath, lease).catch(() => {});
		},
	};
}
