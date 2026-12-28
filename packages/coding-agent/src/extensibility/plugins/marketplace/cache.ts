import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import {
	type FileLockHandle,
	getPluginsDir,
	hasFsCode,
	isEnoent,
	renameWithRetries,
	tryAcquireFileLock,
} from "@oh-my-pi/pi-utils";
import { runBunCli } from "../bun-cli";
import { linkPluginDirectory, readPluginDirectoryLink } from "../directory-link";

import { isValidNameSegment } from "./types";

const VERSION_RE = /^[a-zA-Z0-9._+-]+$/;
const GENERATION_SUFFIX_RE = /@[a-zA-Z0-9]{6}$/;
const STAGING_GENERATION_RE = /^[0-9a-f]{6}$/;
const CACHE_BASENAME_RE = /^([a-zA-Z0-9.-]+)___([a-zA-Z0-9.-]+)___(.+)$/;
const RETIREMENT_PREFIX = ".retire-";
const PENDING_PREVIOUS_PREFIX = ".prev-next-";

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

function generationId(): string {
	return crypto.getRandomValues(new Uint8Array(3)).toHex();
}

async function readCacheDirectory(cacheDir: string): Promise<nodeFs.Dirent[]> {
	try {
		return await fs.readdir(cacheDir, { withFileTypes: true });
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
}

/** The key and the entries that can be left by an interrupted operation on it. */
export async function collectCacheKeys(
	cacheDir: string,
	protection?: { referenced: ReadonlySet<string>; unreadable: boolean },
): Promise<Map<string, CacheEntry[]>> {
	const keys = new Map<string, CacheEntry[]>();
	const directory = await readCacheDirectory(cacheDir);
	const retirementRecords = new Set(directory.filter(entry => entry.isFile()).map(entry => entry.name));
	for (const entry of directory) {
		const name = entry.name;
		const file = path.resolve(cacheDir, name);
		const generation = GENERATION_SUFFIX_RE.exec(name)?.[0];
		const published = name.slice(0, generation ? -generation.length : undefined);
		const legacy = /^(.*)\.previous-\d+$/.exec(name)?.[1];
		const staging = /^\.stage-(.*)-[0-9a-f]{6}(?:\.lock)?$/.exec(name)?.[1];
		let kind: CacheEntry["kind"];
		let key: string;
		if (name.startsWith(RETIREMENT_PREFIX) && entry.isFile()) {
			key = name.slice(RETIREMENT_PREFIX.length);
			kind = "retirement";
		} else if (name.startsWith(".link-") && generation && entry.isSymbolicLink()) {
			key = published.slice(".link-".length);
			kind = "pending";
		} else if (name.startsWith(PENDING_PREVIOUS_PREFIX) && generation && entry.isSymbolicLink()) {
			key = published.slice(PENDING_PREVIOUS_PREFIX.length);
			kind = "pending-previous";
		} else if (name.startsWith(".prev-") && entry.isSymbolicLink()) {
			key = name.slice(".prev-".length);
			kind = "previous";
		} else if (name.startsWith(".trash-") && generation && entry.isDirectory()) {
			key = published.slice(".trash-".length);
			kind = "trash";
		} else if (staging && (entry.isDirectory() || entry.isFile())) {
			key = staging;
			kind = "staging";
		} else if (
			legacy &&
			entry.isDirectory() &&
			!protection?.unreadable &&
			!protection?.referenced.has(file) &&
			!retirementRecords.has(`${RETIREMENT_PREFIX}${name}`)
		) {
			key = legacy;
			kind = "legacy";
		} else if (entry.isDirectory() || entry.isSymbolicLink()) {
			key = published;
			kind = generation ? "generation" : "key";
		} else {
			continue;
		}
		const parts = CACHE_BASENAME_RE.exec(key);
		if (!parts || !isValidNameSegment(parts[1]) || !isValidNameSegment(parts[2]) || !isValidVersionForCache(parts[3]))
			continue;
		const logical = path.resolve(cacheDir, key);
		const entries = keys.get(logical);
		const artifact = { kind, path: file, generation };
		if (entries) entries.push(artifact);
		else keys.set(logical, [artifact]);
	}
	return keys;
}

interface CacheEntry {
	kind:
		| "key"
		| "generation"
		| "pending"
		| "previous"
		| "pending-previous"
		| "trash"
		| "legacy"
		| "staging"
		| "retirement";
	path: string;
	generation?: string;
}

/** Record which keys a registry write may leave unreferenced. */
export async function recordCacheRetirement(cachePrefix: string, keys: ReadonlySet<string>): Promise<string[]> {
	const records = [];
	for (const key of keys) {
		if (getPublishedCacheVersion(cachePrefix, key) === undefined) continue;
		const file = path.join(path.dirname(key), `${RETIREMENT_PREFIX}${path.basename(key)}`);
		try {
			await fs.writeFile(file, "", { flag: "wx" });
		} catch (error) {
			if (!hasFsCode(error, "EEXIST")) throw error;
		}
		records.push(file);
	}
	return records;
}

export async function cacheKeyIsPublished(key: string): Promise<boolean> {
	try {
		return (await fs.stat(key)).isDirectory();
	} catch (error) {
		if (isEnoent(error) || hasFsCode(error, "ENOTDIR")) return false;
		throw error;
	}
}

/** Repair from durable link records, then queue superseded directories for deletion outside the lock. */
export async function repairCachedPlugin(
	key: string,
	entries: readonly CacheEntry[],
	referenced: ReadonlySet<string>,
	mode: "repair" | "reclaim",
	trash: Set<string>,
): Promise<void> {
	const dir = path.dirname(key);
	const basename = path.basename(key);
	const registered = referenced.has(key);
	const generations = new Set(entries.filter(entry => entry.kind === "generation").map(entry => entry.path));
	const previousPath = path.join(dir, `.prev-${basename}`);
	let previous = await readPluginDirectoryLink(previousPath);
	let live = await readPluginDirectoryLink(key);
	if (mode !== "reclaim" && registered && !(await cacheKeyIsPublished(key))) {
		const pending = [];
		for (const entry of entries) {
			if (entry.kind !== "pending") continue;
			const target = `${key}${entry.generation}`;
			if (generations.has(target) && (await readPluginDirectoryLink(entry.path)) === target) pending.push(entry);
		}
		if (pending.length === 1) {
			if (process.platform === "win32" && live) await fs.unlink(key);
			await renameWithRetries(pending[0].path, key);
			live = `${key}${pending[0].generation}`;
		} else if (previous && generations.has(previous)) {
			await publishCacheLink(previous, path.join(dir, `.link-${basename}${previous.slice(key.length)}`), key);
			live = previous;
		}
	}
	for (const entry of entries) {
		if (entry.kind !== "pending-previous") continue;
		const target = await readPluginDirectoryLink(entry.path);
		if (mode === "repair" && live === `${key}${entry.generation}` && target && generations.has(target)) {
			if (process.platform === "win32" && previous) await fs.unlink(previousPath);
			await renameWithRetries(entry.path, previousPath);
			previous = target;
		} else {
			await fs.rm(entry.path, { force: true });
		}
	}
	if (mode === "reclaim" && live) await fs.unlink(key);
	for (const entry of entries) {
		const existing = entry.path;
		if (referenced.has(existing)) continue;
		if (entry.kind === "pending" || (entry.kind === "previous" && mode === "reclaim")) {
			await fs.rm(existing, { force: true });
		} else if (
			(entry.kind === "legacy" && (registered || mode === "reclaim")) ||
			(entry.kind === "key" && mode === "reclaim" && live === null) ||
			(entry.kind === "generation" &&
				(mode === "reclaim" || (mode === "repair" && existing !== live && existing !== previous)))
		) {
			const target = path.join(dir, `.trash-${basename}${entry.generation ?? `@${generationId()}`}`);
			await renameWithRetries(existing, target);
			trash.add(target);
		}
	}
	if (mode === "reclaim") await removeAbandonedStagingCopies(key);
}

async function publishCacheLink(target: string, stagedLink: string, destination: string): Promise<void> {
	await linkPluginDirectory(process.platform === "win32" ? target : path.basename(target), stagedLink);
	if (process.platform === "win32" && (await readPluginDirectoryLink(destination))) await fs.unlink(destination);
	await renameWithRetries(stagedLink, destination);
}

async function publishStagedCache(stagingPath: string, key: string, generation: string): Promise<string> {
	const dir = path.dirname(key);
	const basename = path.basename(key);
	const target = `${key}@${generation}`;
	const previous = await readPluginDirectoryLink(key);
	const legacyCopy = previous === null ? `${key}@${generationId()}` : undefined;
	if (target === legacyCopy || (await lstatIfPresent(target)) || (legacyCopy && (await lstatIfPresent(legacyCopy)))) {
		throw new Error(`Plugin cache generation exists: ${target}`);
	}
	await renameWithRetries(stagingPath, target);
	const prior = legacyCopy ?? previous;
	const pendingPrevious = path.join(dir, `${PENDING_PREVIOUS_PREFIX}${basename}@${generation}`);
	if (prior) {
		await linkPluginDirectory(process.platform === "win32" ? prior : path.basename(prior), pendingPrevious);
	}
	const temporary = path.join(dir, `.link-${basename}@${generation}`);
	await linkPluginDirectory(process.platform === "win32" ? target : path.basename(target), temporary);
	if (legacyCopy) await fs.rename(key, legacyCopy);
	else if (process.platform === "win32" && previous) await fs.unlink(key);
	await renameWithRetries(temporary, key);
	if (prior) {
		const previousPath = path.join(dir, `.prev-${basename}`);
		if (process.platform === "win32" && (await readPluginDirectoryLink(previousPath))) await fs.unlink(previousPath);
		await renameWithRetries(pendingPrevious, previousPath);
	}
	return key;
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
	const generation = generationId();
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
			const targetPath = await publishStagedCache(stagingPath, logicalPath, generation);
			published = true;
			return targetPath;
		},
		async [Symbol.asyncDispose]() {
			if (!published) await fs.rm(stagingPath, { recursive: true, force: true }).catch(() => {});
			await releaseStagingLease(stagingPath, lease).catch(() => {});
		},
	};
}
