/**
 * MarketplaceManager — orchestrates registry, fetcher, resolver, and cache.
 *
 * Constructor takes explicit paths for testability (same pattern as registry.ts).
 * The `clearPluginRootsCache` dependency is injected so callers can provide
 * the real `clearClaudePluginRootsCache` while tests supply a counter stub.
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { hasFsCode, isEnoent, logger, pathIsWithin, withFileLock } from "@oh-my-pi/pi-utils";
import { expandTilde } from "../../../tools/path-utils";
import {
	isCaseAliasOfPluginDirectoryLink,
	publishPluginDirectoryLink,
	readPluginDirectoryLink,
	removeStagedPluginDirectoryLinks,
	samePluginDirectoryTarget,
} from "../directory-link";
import { normalizePluginRuntimeConfig, writePluginRuntimeConfig } from "../runtime-config";
import type { PluginRuntimeConfig, PluginRuntimeState } from "../types";

import {
	getCachedPluginPath,
	getCachedPluginPrefix,
	getPublishedCacheVersion,
	isValidVersionForCache,
	listPublishedCacheCopies,
	logicalCachePath,
	removeAbandonedStagingCopies,
	type StagedPluginCache,
	stagePluginCache,
} from "./cache";
import {
	classifySource,
	fetchMarketplace,
	parseMarketplaceCatalog,
	promoteCloneToCache,
	pruneAbandonedMarketplaceClones,
} from "./fetcher";
import {
	addInstalledPlugin,
	addMarketplaceEntry,
	collectReferencedPaths,
	getInstalledPlugin,
	getMarketplaceEntry,
	getProjectRegistriesIndexPath,
	readInstalledPluginsRegistry,
	readMarketplacesRegistry,
	readProjectRegistriesIndex,
	removeInstalledPlugin,
	removeMarketplaceEntry,
	writeInstalledPluginsRegistry,
	writeMarketplacesRegistry,
	writeProjectRegistriesIndex,
} from "./registry";
import { resolvePluginSource, validatePluginSource } from "./source-resolver";
import type {
	InstalledPluginEntry,
	InstalledPluginSummary,
	InstalledPluginsRegistry,
	MarketplaceCatalog,
	MarketplacePluginEntry,
	MarketplaceRegistryEntry,
} from "./types";
import { buildPluginId, nameSegmentCollisionKey, parsePluginId } from "./types";

const RUNTIME_PACKAGE_NAME_RE = /^(?:@[a-zA-Z0-9][a-zA-Z0-9._~-]*\/)?[a-zA-Z0-9][a-zA-Z0-9._~-]*$/;
const MAX_RUNTIME_PACKAGE_NAME_LENGTH = 214;
/** Prefix of a cache copy moved aside while a link replaces it; the rest of the name is the copy's path. */
const FORWARDING_PREFIX = ".forward-";

/** Whether a write failed because the path does not accept writes from this process. */
function isUnwritable(error: unknown): boolean {
	return hasFsCode(error, "EACCES") || hasFsCode(error, "EPERM") || hasFsCode(error, "EROFS");
}

/** Returns a bare runtime package name, throwing for invalid names or versioned specs. */
export function assertRuntimePackageName(name: string): string {
	if (name.length > MAX_RUNTIME_PACKAGE_NAME_LENGTH || !RUNTIME_PACKAGE_NAME_RE.test(name)) {
		throw new Error(`Invalid marketplace plugin package name: ${JSON.stringify(name)}`);
	}
	return name;
}

/** Runtime state captured when a plugin key is removed, carried to a renamed key. */
interface RemovedRuntimeState {
	state?: PluginRuntimeState;
	settings?: Record<string, unknown>;
}

// ── Options ──────────────────────────────────────────────────────────────────

export interface MarketplaceManagerOptions {
	marketplacesRegistryPath: string;
	installedRegistryPath: string;
	/**
	 * Path to the project-scoped installed_plugins.json.
	 * Required when installPlugin / uninstallPlugin is called with scope: "project".
	 * Resolved by resolveActiveProjectRegistryPath(cwd) in callers.
	 */
	projectInstalledRegistryPath?: string;
	marketplacesCacheDir: string;
	pluginsCacheDir: string;
	/** Injected for testing; production callers pass clearClaudePluginRootsCache.
	 *  Receives any additional file paths that should also be invalidated from the fs cache.
	 */
	clearPluginRootsCache?: (extraPaths?: readonly string[]) => void;
}

export type VersionChange = "upgrade" | "reinstall" | "downgrade";

/**
 * How moving an installed plugin from `from` to `to` counts. Newer semver is an upgrade; any other
 * pair of different non-semver tags also counts as an upgrade, since their order is unknown.
 */
export function classifyVersionChange(from: string, to: string): VersionChange {
	if (to === from) return "reinstall";
	try {
		const order = Bun.semver.order(to, from);
		return order > 0 ? "upgrade" : order < 0 ? "downgrade" : "reinstall";
	} catch {
		return "upgrade";
	}
}

// ── Manager ──────────────────────────────────────────────────────────────────

type InstallValidation = {
	force: boolean;
	scope: "user" | "project";
	registryPath: string;
	marketplaceClonePath: string;
	catalog: MarketplaceCatalog;
	pluginEntry: MarketplacePluginEntry;
	pluginId: string;
	existing: InstalledPluginEntry[] | undefined;
	/** The plugin's source directory when it is already on disk; `undefined` for a source a real install must fetch. */
	sourcePath: string | undefined;
	/** The target scope's installed-plugins registry, as read for the checks above. */
	instReg: InstalledPluginsRegistry;
};

/** The runtime package name and version an install of a source records. */
type InstallIdentity = { packageName: string; version: string };

/** A scope of this manager by name, or an indexed project's runtime root by its installed-plugins registry. */
type RuntimeScope = "user" | "project" | { readonly registryPath: string };

/** Another scope's entries on the cache key an install publishes, and how that scope moves to the new copy. */
type Follower = {
	scope: RuntimeScope;
	registry: InstalledPluginsRegistry;
	entries: InstalledPluginEntry[];
	/** Runtime names that scope holds for the entries, each with the copies it may link. */
	runtimePaths: Map<string, string[]>;
	/** `rename`: the new name takes the link and lock key; `link`: the link moves; `registry`: no link to move. */
	move: "rename" | "link" | "registry";
};

/** What publishing an install changes, as checked against the current registries and links. */
type InstallPlan = {
	cachePrefix: string;
	/** Runtime names this plugin holds in the target scope, each with the copies it may link. */
	previousRuntimePaths: Map<string, string[]>;
	followers: Follower[];
};

export class MarketplaceManager {
	#opts: MarketplaceManagerOptions;

	constructor(options: MarketplaceManagerOptions) {
		this.#opts = options;
	}

	// Invalidate fs caches for all registry paths the manager writes, then clear plugin roots.
	#clearCache(): void {
		const extra = this.#opts.projectInstalledRegistryPath
			? ([this.#opts.projectInstalledRegistryPath] as readonly string[])
			: undefined;
		this.#opts.clearPluginRootsCache?.(extra);
	}

	// ── Marketplace lifecycle ─────────────────────────────────────────────────

	async addMarketplace(source: string): Promise<MarketplaceRegistryEntry> {
		const reg = await readMarketplacesRegistry(this.#opts.marketplacesRegistryPath);

		const { catalog, clonePath } = await fetchMarketplace(source, this.#opts.marketplacesCacheDir);

		const catalogKey = nameSegmentCollisionKey(catalog.name);
		const existingName = reg.marketplaces.find(m => nameSegmentCollisionKey(m.name) === catalogKey)?.name;
		if (existingName) {
			if (clonePath) {
				await fs.rm(clonePath, { recursive: true, force: true }).catch(() => {});
			}
			if (existingName === catalog.name) {
				throw new Error(`Marketplace "${catalog.name}" already exists`);
			}
			throw new Error(
				`Marketplace "${catalog.name}" conflicts with existing marketplace "${existingName}" on case-insensitive filesystems`,
			);
		}

		// Promote the temp clone to its final cache location now that we know it's not a duplicate.
		if (clonePath) {
			await promoteCloneToCache(clonePath, this.#opts.marketplacesCacheDir, catalog.name);
		}

		const sourceType = classifySource(source);
		const normalizedSource = sourceType === "local" ? path.resolve(expandTilde(source)) : source;

		const catalogPath = path.resolve(
			expandTilde(path.join(this.#opts.marketplacesCacheDir, catalog.name, "marketplace.json")),
		);

		// Persist the fetched catalog so subsequent reads don't require re-fetching.
		await Bun.write(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`);

		const now = new Date().toISOString();
		const entry: MarketplaceRegistryEntry = {
			name: catalog.name,
			sourceType,
			sourceUri: normalizedSource,
			catalogPath,
			addedAt: now,
			updatedAt: now,
		};

		const updated = addMarketplaceEntry(reg, entry);
		await writeMarketplacesRegistry(this.#opts.marketplacesRegistryPath, updated);

		logger.debug("Marketplace added", { name: catalog.name, sourceType });
		return entry;
	}

	async removeMarketplace(name: string): Promise<void> {
		const reg = await readMarketplacesRegistry(this.#opts.marketplacesRegistryPath);
		// removeMarketplaceEntry throws if not found — propagate to caller.
		const updated = removeMarketplaceEntry(reg, name);
		await writeMarketplacesRegistry(this.#opts.marketplacesRegistryPath, updated);

		await fs.rm(path.join(this.#opts.marketplacesCacheDir, name), {
			recursive: true,
			force: true,
		});

		logger.debug("Marketplace removed", { name });
	}

	async updateMarketplace(name: string): Promise<MarketplaceRegistryEntry> {
		const reg = await readMarketplacesRegistry(this.#opts.marketplacesRegistryPath);
		const existing = getMarketplaceEntry(reg, name);
		if (!existing) {
			throw new Error(`Marketplace "${name}" not found`);
		}

		const { catalog, clonePath } = await fetchMarketplace(existing.sourceUri, this.#opts.marketplacesCacheDir);

		// Guard against upstream catalog silently renaming itself — the registry
		// entry is keyed by name, so a drift would corrupt the entry on next read.
		if (catalog.name !== name) {
			if (clonePath) {
				await fs.rm(clonePath, { recursive: true, force: true }).catch(() => {});
			}
			throw new Error(
				`Marketplace catalog name changed from "${name}" to "${catalog.name}". ` +
					`Remove and re-add the marketplace to update.`,
			);
		}

		// Promote the temp clone to its final cache location now that drift check passed.
		if (clonePath) {
			await promoteCloneToCache(clonePath, this.#opts.marketplacesCacheDir, catalog.name);
		}

		// Overwrite the cached catalog and migrate legacy home-relative registry entries.
		const catalogPath = path.resolve(expandTilde(existing.catalogPath));
		await Bun.write(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`);

		const updatedEntry: MarketplaceRegistryEntry = {
			...existing,
			catalogPath,
			updatedAt: new Date().toISOString(),
		};

		const updatedReg = {
			...reg,
			marketplaces: reg.marketplaces.map(m => (m.name === name ? updatedEntry : m)),
		};
		await writeMarketplacesRegistry(this.#opts.marketplacesRegistryPath, updatedReg);

		logger.debug("Marketplace updated", { name });
		return updatedEntry;
	}

	async updateAllMarketplaces(): Promise<MarketplaceRegistryEntry[]> {
		const marketplaces = await this.listMarketplaces();
		const results: MarketplaceRegistryEntry[] = [];
		for (const m of marketplaces) {
			const updated = await this.updateMarketplace(m.name);
			results.push(updated);
		}
		return results;
	}

	async listMarketplaces(): Promise<MarketplaceRegistryEntry[]> {
		const reg = await readMarketplacesRegistry(this.#opts.marketplacesRegistryPath);
		return reg.marketplaces;
	}

	// ── Plugin discovery ──────────────────────────────────────────────────────

	async listAvailablePlugins(marketplace?: string): Promise<MarketplacePluginEntry[]> {
		const reg = await readMarketplacesRegistry(this.#opts.marketplacesRegistryPath);

		if (marketplace !== undefined) {
			const entry = reg.marketplaces.find(m => m.name === marketplace);
			if (!entry) {
				throw new Error(`Marketplace "${marketplace}" not found`);
			}
			const catalog = await this.#readCatalog(entry);
			return catalog.plugins;
		}

		const all: MarketplacePluginEntry[] = [];
		for (const entry of reg.marketplaces) {
			const catalog = await this.#readCatalog(entry);
			all.push(...catalog.plugins);
		}
		return all;
	}

	async getPluginInfo(name: string, marketplace: string): Promise<MarketplacePluginEntry | null> {
		const plugins = await this.listAvailablePlugins(marketplace);
		return plugins.find(p => p.name === name) ?? null;
	}

	// ── Install / uninstall ───────────────────────────────────────────────────

	async #validateInstall(
		name: string,
		marketplace: string,
		options?: { force?: boolean; scope?: "user" | "project" },
	): Promise<InstallValidation> {
		const force = options?.force ?? false;
		const scope = options?.scope ?? "user";
		const registryPath = this.#registryPath(scope);

		const mktReg = await readMarketplacesRegistry(this.#opts.marketplacesRegistryPath);
		const mktEntry = getMarketplaceEntry(mktReg, marketplace);
		if (!mktEntry) {
			throw new Error(`Marketplace "${marketplace}" not found`);
		}

		const catalog = await this.#readCatalog(mktEntry);
		const pluginEntry = catalog.plugins.find(p => p.name === name);
		if (!pluginEntry) {
			throw new Error(`Plugin "${name}" not found in marketplace "${marketplace}"`);
		}
		if (
			typeof pluginEntry.version === "string" &&
			pluginEntry.version.length > 0 &&
			!isValidVersionForCache(pluginEntry.version)
		) {
			throw new Error(`Invalid version for cache: "${pluginEntry.version}"`);
		}

		const marketplaceClonePath = this.#resolveMarketplaceRoot(mktEntry);
		if (mktEntry.sourceType === "url" && typeof pluginEntry.source === "string") {
			throw new Error(
				`Plugin "${name}" uses a relative source path but marketplace "${marketplace}" was added via URL. ` +
					`Relative sources require a git or local marketplace. Re-add the marketplace using its git URL.`,
			);
		}
		const sourcePath = await validatePluginSource(pluginEntry, {
			marketplaceClonePath,
			catalogMetadata: catalog.metadata,
		});
		await this.#validateEmbeddedConfigPaths(pluginEntry, sourcePath);

		const pluginId = buildPluginId(name, marketplace);
		const instReg = await readInstalledPluginsRegistry(registryPath);
		const existing = getInstalledPlugin(instReg, pluginId);
		if (existing && existing.length > 0 && !force) {
			throw new Error(`Plugin "${pluginId}" is already installed. Use force option to reinstall.`);
		}

		return {
			force,
			scope,
			registryPath,
			catalog,
			marketplaceClonePath,
			pluginEntry,
			pluginId,
			existing,
			sourcePath,
			instReg,
		};
	}

	async validateInstallPlugin(
		name: string,
		marketplace: string,
		options?: { force?: boolean; scope?: "user" | "project" },
	): Promise<void> {
		const validation = await this.#validateInstall(name, marketplace, options);
		// A source the install must fetch keeps its name and its version unknown until then. A source
		// already on disk needs no clone and no write, so its dry run makes the install's checks in order.
		if (validation.sourcePath === undefined) return;
		const identity = await this.#resolveInstallIdentity(name, validation.pluginEntry, validation.sourcePath);
		await this.#preflightInstall(name, marketplace, validation, identity, validation.instReg);
	}

	async installPlugin(
		name: string,
		marketplace: string,
		options?: { force?: boolean; scope?: "user" | "project" },
	): Promise<InstalledPluginEntry> {
		const validation = await this.#validateInstall(name, marketplace, options);
		const { catalog, marketplaceClonePath, pluginEntry } = validation;
		// Resolve remote sources before taking the cache lock.
		const { dir: sourcePath, tempCloneRoot } = await resolvePluginSource(pluginEntry, {
			marketplaceClonePath,
			catalogMetadata: catalog.metadata,
			tmpDir: os.tmpdir(),
		});
		try {
			const identity = await this.#resolveInstallIdentity(name, pluginEntry, sourcePath);
			// Refuse before preparing a copy, as `validateInstallPlugin` does.
			await this.#preflightInstall(name, marketplace, validation, identity, validation.instReg);
			await using staged = await stagePluginCache(
				sourcePath,
				this.#opts.pluginsCacheDir,
				marketplace,
				name,
				identity.version,
				async staging => {
					await this.#writeEmbeddedLspConfig(pluginEntry, staging);
					await this.#writeEmbeddedDapConfig(pluginEntry, staging);
				},
			);
			return await this.#withCacheLock(() => this.#publishInstall(name, marketplace, validation, identity, staged));
		} finally {
			if (tempCloneRoot) {
				await fs.rm(tempCloneRoot, { recursive: true, force: true }).catch(() => {});
			}
		}
	}

	async #resolveInstallIdentity(
		name: string,
		pluginEntry: MarketplacePluginEntry,
		sourcePath: string,
	): Promise<InstallIdentity> {
		const packageName = await this.#resolvePluginPackageName(sourcePath, name);
		const version = (await this.#resolveCatalogVersion(pluginEntry, sourcePath)) ?? "0.0.0";
		return { packageName, version };
	}

	/**
	 * Every check an install makes against the registries and runtime links before it writes, in the
	 * order it makes them. An install runs it before it prepares its copy and again under the cache
	 * lock; a dry run runs it alone.
	 */
	async #preflightInstall(
		name: string,
		marketplace: string,
		{ scope, registryPath, pluginId }: InstallValidation,
		{ packageName, version }: InstallIdentity,
		targetReg: InstalledPluginsRegistry,
	): Promise<InstallPlan> {
		const cachePrefix = getCachedPluginPrefix(this.#opts.pluginsCacheDir, marketplace, name);
		const existing = getInstalledPlugin(targetReg, pluginId) ?? [];
		const previousRuntimePaths = await this.#resolveInstalledRuntimePaths(existing, name);
		await this.#adoptPublishedRuntimeLinks(scope, previousRuntimePaths, name, cachePrefix, packageName);
		await this.#adoptCaseRenamedRuntimeLinks(scope, previousRuntimePaths, name, cachePrefix);
		await this.#assertRuntimePackageNameAvailable(
			scope,
			packageName,
			targetReg,
			pluginId,
			previousRuntimePaths.keys(),
		);
		const logicalPath = getCachedPluginPath(this.#opts.pluginsCacheDir, marketplace, name, version);
		const otherScope: "user" | "project" = scope === "user" ? "project" : "user";
		const otherRegistryPath =
			otherScope === "project" ? this.#opts.projectInstalledRegistryPath : this.#opts.installedRegistryPath;
		const otherReg =
			otherRegistryPath && otherRegistryPath !== registryPath
				? await readInstalledPluginsRegistry(otherRegistryPath)
				: undefined;
		this.#assertCachePathAvailable(logicalPath, pluginId, otherReg ? [targetReg, otherReg] : [targetReg]);

		// Every other scope on this cache key moves to the new copy, so the key keeps one live copy.
		// A scope this install cannot move keeps its copy, and refuses nothing here.
		const key = { pluginId, name, logicalPath, cachePrefix, packageName };
		const followers: Follower[] = [];
		if (otherReg && otherRegistryPath) {
			try {
				const follower = await this.#planFollower(otherScope, otherReg, key);
				if (follower) followers.push(follower);
			} catch (error) {
				this.#keepFollowerCopy(otherRegistryPath, error);
			}
		}
		const visited = new Set(
			[this.#opts.installedRegistryPath, registryPath, otherRegistryPath].flatMap(file =>
				file ? [path.resolve(file)] : [],
			),
		);
		const indexPath = getProjectRegistriesIndexPath(this.#opts.installedRegistryPath);
		for (const projectRegistryPath of await readProjectRegistriesIndex(indexPath)) {
			if (visited.has(path.resolve(projectRegistryPath))) continue;
			visited.add(path.resolve(projectRegistryPath));
			try {
				const projectScope = { registryPath: projectRegistryPath };
				const registry = await readInstalledPluginsRegistry(projectRegistryPath);
				const follower = await this.#planFollower(projectScope, registry, key);
				if (follower) followers.push(follower);
			} catch (error) {
				this.#keepFollowerCopy(projectRegistryPath, error);
			}
		}
		return { cachePrefix, previousRuntimePaths, followers };
	}

	/**
	 * How `scope`'s entries on the cache key an install publishes move to the new copy. `undefined`
	 * keeps that scope on its copy: it has no entry on the key, a link there names something other
	 * than its copies, or the runtime name keeps its link and npm owns that name there. Throws when a
	 * rename's new runtime name is taken there.
	 */
	async #planFollower(
		scope: RuntimeScope,
		registry: InstalledPluginsRegistry,
		key: { pluginId: string; name: string; logicalPath: string; cachePrefix: string; packageName: string },
	): Promise<Follower | undefined> {
		const { pluginId, name, logicalPath, cachePrefix, packageName } = key;
		const entries = (getInstalledPlugin(registry, pluginId) ?? []).filter(
			entry => logicalCachePath(entry.installPath) === logicalPath,
		);
		if (entries.length === 0) return undefined;
		const runtimePaths = await this.#resolveInstalledRuntimePaths(entries, name);
		// A stopped move left a link to its copy, or to a copy under a case-variant name.
		await this.#adoptPublishedRuntimeLinks(scope, runtimePaths, name, cachePrefix, packageName);
		await this.#adoptCaseRenamedRuntimeLinks(scope, runtimePaths, name, cachePrefix);
		let linked = false;
		for (const [runtimeName, candidates] of runtimePaths) {
			const target = await readPluginDirectoryLink(this.#runtimePackagePath(scope, runtimeName));
			if (target === undefined) continue;
			// A stopped install pointed this name at its own copy of this version before moving the scope.
			if (
				target !== null &&
				!candidates.some(candidate => samePluginDirectoryTarget(candidate, target)) &&
				logicalCachePath(target) === logicalPath &&
				(await this.#publishedCopyPackageName(target, cachePrefix, name)) !== undefined
			) {
				candidates.push(target);
			}
			if (target === null || !candidates.some(candidate => samePluginDirectoryTarget(candidate, target))) {
				return undefined;
			}
			linked = true;
		}
		const follower = { scope, registry, entries, runtimePaths };
		if (!runtimePaths.has(packageName) || runtimePaths.size > 1) {
			await this.#assertRuntimePackageNameAvailable(scope, packageName, registry, pluginId, runtimePaths.keys());
			return { ...follower, move: "rename" };
		}
		if (!linked) return { ...follower, move: "registry" };
		const runtimeKey = packageName.toLowerCase();
		for (const dependency of await this.#readRuntimeDependencyNames(scope)) {
			if (dependency.toLowerCase() === runtimeKey) return undefined;
		}
		return { ...follower, move: "link" };
	}

	async #withCacheLock<T>(operation: () => Promise<T>): Promise<T> {
		await fs.mkdir(this.#opts.pluginsCacheDir, { recursive: true });
		const cacheRoot = await fs.realpath(this.#opts.pluginsCacheDir);
		// All marketplace packages share whole-file registries and the project index.
		return withFileLock(path.join(cacheRoot, ".marketplace"), operation);
	}

	async #publishInstall(
		name: string,
		marketplace: string,
		validation: InstallValidation,
		identity: InstallIdentity,
		staged: StagedPluginCache,
	): Promise<InstalledPluginEntry> {
		const { force, scope, registryPath, pluginId } = validation;
		const { packageName, version } = identity;
		await removeAbandonedStagingCopies(staged.logicalPath);
		// Link publication runs only under this lock, so a staged link left here belongs to a stopped install.
		await removeStagedPluginDirectoryLinks(this.#opts.pluginsCacheDir);
		await removeStagedPluginDirectoryLinks(this.#nodeModulesPath(scope));
		const targetReg = await readInstalledPluginsRegistry(registryPath);
		const existing = getInstalledPlugin(targetReg, pluginId) ?? [];
		// Another install published this version for this scope while this one waited for the lock. Keep
		// its copy, and finish its publication: it may have stopped after writing its registry.
		const seen = new Set(validation.existing?.map(entry => entry.installPath));
		const published = existing.find(entry => !seen.has(entry.installPath));
		const reused =
			published && existing.every(entry => logicalCachePath(entry.installPath) === staged.logicalPath)
				? published
				: undefined;
		if (!reused && existing.length > 0 && !force) {
			throw new Error(`Plugin "${pluginId}" is already installed. Use force option to reinstall.`);
		}
		const { cachePrefix, previousRuntimePaths, followers } = await this.#preflightInstall(
			name,
			marketplace,
			validation,
			identity,
			targetReg,
		);
		const cachePath = reused?.installPath ?? (await staged.publish());

		// Every other scope's links move to the new copy before any lock key changes, so the runtime
		// names a session loads together during a rename resolve to one copy, which loads once.
		const unmoved = new Set<Follower>();
		for (const follower of followers) {
			if (follower.move === "registry") continue;
			try {
				await removeStagedPluginDirectoryLinks(this.#nodeModulesPath(follower.scope));
				for (const runtimeName of follower.runtimePaths.keys()) {
					const linkPath = this.#runtimePackagePath(follower.scope, runtimeName);
					if ((await readPluginDirectoryLink(linkPath)) === undefined) continue;
					// That entry is the renamed link itself, which the rename replaces.
					if (await this.#sharesRuntimeEntry(follower.scope, packageName, runtimeName)) continue;
					await publishPluginDirectoryLink(cachePath, linkPath);
				}
			} catch (error) {
				if (!isUnwritable(error)) throw error;
				this.#keepFollowerCopy(this.#registryPath(follower.scope), error);
				unmoved.add(follower);
			}
		}

		// 6. Build and register the entry, preserving enabled state from previous install
		const now = new Date().toISOString();
		// Carry over enabled flag from existing entry — a disabled plugin must stay disabled after upgrade
		const wasDisabled = existing.some(e => e.enabled === false);
		const installedEntry: InstalledPluginEntry = reused ?? {
			scope,
			installPath: cachePath,
			version,
			installedAt: now,
			lastUpdated: now,
			...(wasDisabled ? { enabled: false } : {}),
		};

		const writeRegistration = () => {
			const base = existing.length > 0 ? removeInstalledPlugin(targetReg, pluginId) : targetReg;
			return writeInstalledPluginsRegistry(registryPath, addInstalledPlugin(base, pluginId, installedEntry));
		};
		const enabled = wasDisabled ? false : undefined;
		if (scope === "project") await this.#trackProjectRegistry();
		if (previousRuntimePaths.size === 0) {
			// A first install registers before publishing its link, so a retry
			// recognizes that link as this plugin's.
			await writeRegistration();
			await this.#registerRuntimePlugin(scope, packageName, cachePath, version, enabled, previousRuntimePaths);
		} else {
			// Until the registry is written, it names every old link a retry must detach.
			await this.#replaceRuntimePlugin(scope, packageName, cachePath, version, enabled, previousRuntimePaths);
			await writeRegistration();
		}

		// Each other scope then publishes in the target scope's order: lock first, registry last.
		for (const follower of followers) {
			if (unmoved.has(follower)) continue;
			const { scope: followerScope, registry, entries, runtimePaths, move } = follower;
			try {
				if (followerScope === "project") await this.#trackProjectRegistry();
				registry.plugins[pluginId] = (getInstalledPlugin(registry, pluginId) ?? []).map(entry =>
					entries.includes(entry) ? { ...entry, installPath: cachePath } : entry,
				);
				if (move === "rename") {
					await this.#replaceRuntimePlugin(
						followerScope,
						packageName,
						cachePath,
						version,
						entries.some(entry => entry.enabled === false) ? false : undefined,
						runtimePaths,
					);
				}
				await writeInstalledPluginsRegistry(this.#registryPath(followerScope), registry);
			} catch (error) {
				if (!isUnwritable(error)) throw error;
				this.#keepFollowerCopy(this.#registryPath(followerScope), error);
			}
		}

		// Both the registries and the verified runtime links can name departing copies after an
		// interrupted handoff. Reclaim each copy of this key and of the keys left behind that no
		// registry or runtime link names, including one an install published before it stopped. Main
		// replaced this version's directory in place, so a project this install cannot see (installed
		// before the project index, or moved since) loads the new copy through the link left at each
		// former path of this version.
		const retired = new Set([staged.logicalPath]);
		for (const runtimePaths of [previousRuntimePaths, ...followers.map(follower => follower.runtimePaths)]) {
			for (const paths of runtimePaths.values()) {
				for (const target of paths) retired.add(logicalCachePath(target));
			}
		}
		await this.#removeUnreferencedCachePaths(cachePrefix, retired, { logicalPath: staged.logicalPath, cachePath });

		this.#clearCache();

		logger.debug("Plugin installed", { pluginId, version, cachePath });
		return installedEntry;
	}

	/** Log that the scope at `registryPath` keeps its copy: this install cannot move it. */
	#keepFollowerCopy(registryPath: string, error: unknown): void {
		logger.warn("Leaving a scope's marketplace plugin on its cache copy", {
			path: registryPath,
			error: String(error),
		});
	}

	async #validateEmbeddedConfigPaths(entry: MarketplacePluginEntry, sourcePath: string | undefined): Promise<void> {
		if (!sourcePath) return;
		await this.#validateEmbeddedConfigPath(entry, sourcePath, "lspServers", entry.lspServers);
		await this.#validateEmbeddedConfigPath(entry, sourcePath, "dapAdapters", entry.dapAdapters);
	}

	async #validateEmbeddedConfigPath(
		entry: MarketplacePluginEntry,
		sourcePath: string,
		field: "lspServers" | "dapAdapters",
		value: unknown,
	): Promise<void> {
		if (typeof value !== "string" || value.length === 0) return;
		const resolved = path.resolve(sourcePath, value);
		if (!pathIsWithin(sourcePath, resolved)) {
			throw new Error(`Plugin "${entry.name}" ${field} path escapes the plugin directory`);
		}
		try {
			const stat = await fs.stat(resolved);
			if (!stat.isFile()) throw new Error("not a file");
		} catch {
			throw new Error(`Plugin "${entry.name}" ${field} file does not exist`);
		}
	}

	async #writeEmbeddedLspConfig(entry: MarketplacePluginEntry, cachePath: string): Promise<void> {
		const lspServers = entry.lspServers;
		if (!lspServers) return;

		const targetPath = path.join(cachePath, ".lsp.json");
		if (typeof lspServers === "string") {
			const sourcePath = path.resolve(cachePath, lspServers);
			if (!pathIsWithin(cachePath, sourcePath)) {
				throw new Error(`Plugin "${entry.name}" lspServers path escapes the plugin directory`);
			}
			const content = await Bun.file(sourcePath).text();
			await Bun.write(targetPath, content);
			return;
		}

		await Bun.write(targetPath, `${JSON.stringify({ servers: lspServers }, null, 2)}\n`);
	}

	async #writeEmbeddedDapConfig(entry: MarketplacePluginEntry, cachePath: string): Promise<void> {
		const dapAdapters = entry.dapAdapters;
		if (!dapAdapters) return;

		if (typeof dapAdapters === "string") {
			const sourcePath = path.resolve(cachePath, dapAdapters);
			if (!pathIsWithin(cachePath, sourcePath)) {
				throw new Error(`Plugin "${entry.name}" dapAdapters path escapes the plugin directory`);
			}
			const extension = path.extname(sourcePath).toLowerCase();
			const targetFilename = extension === ".yaml" || extension === ".yml" ? `.dap${extension}` : ".dap.json";
			const targetPath = path.join(cachePath, targetFilename);
			const content = await Bun.file(sourcePath).text();
			await Bun.write(targetPath, content);
			return;
		}

		const targetPath = path.join(cachePath, ".dap.json");
		await Bun.write(targetPath, `${JSON.stringify({ adapters: dapAdapters }, null, 2)}\n`);
	}

	/**
	 * Resolve the version a catalog entry publishes, so install and {@link checkForUpdates}
	 * agree. Relative sources (files in the marketplace clone) use Claude Code's precedence:
	 * 1. Plugin manifest (`.claude-plugin/plugin.json`, then Agent Plugins root `plugin.json`)
	 * 2. Catalog entry `version`
	 * 3. `package.json` version
	 * 4. Pinned git SHA from the source definition (truncated to 7 chars)
	 *
	 * Remote sources are readable only after cloning, so an update check sees the catalog
	 * entry alone (`pluginDir` undefined): installs put the entry's version first and checks
	 * resolve nothing else, or a manifest/SHA mismatch would report an update forever.
	 * `undefined` when nothing declares a version.
	 */
	async #resolveCatalogVersion(
		entry: MarketplacePluginEntry,
		pluginDir: string | undefined,
	): Promise<string | undefined> {
		if (typeof entry.source !== "string" && entry.version) return entry.version;
		if (!pluginDir) return undefined;
		const readVersion = async (file: string): Promise<string | undefined> => {
			try {
				const content = await Bun.file(path.join(pluginDir, file)).json();
				return typeof content?.version === "string" && content.version ? content.version : undefined;
			} catch {
				// Missing or invalid — try next source
				return undefined;
			}
		};

		const manifestVersion =
			(await readVersion(path.join(".claude-plugin", "plugin.json"))) ?? (await readVersion("plugin.json"));
		if (manifestVersion) return manifestVersion;
		if (entry.version) return entry.version;
		const packageVersion = await readVersion("package.json");
		if (packageVersion) return packageVersion;
		if (typeof entry.source === "object" && "sha" in entry.source && entry.source.sha) {
			return entry.source.sha.slice(0, 7);
		}
		return undefined;
	}

	/** Validates and removes a marketplace plugin, or only validates when `dryRun` is set. */
	async uninstallPlugin(pluginId: string, scope?: "user" | "project", options?: { dryRun?: boolean }): Promise<void> {
		const parsed = parsePluginId(pluginId);
		if (!parsed) {
			throw new Error(`Invalid plugin ID format: "${pluginId}". Expected "name@marketplace".`);
		}

		const uninstall = async () => {
			const {
				scope: targetScope,
				entries: targetEntries,
				registry: targetReg,
			} = await this.#resolveInstalledScope(pluginId, scope, "remove");
			const cachePrefix = getCachedPluginPrefix(this.#opts.pluginsCacheDir, parsed.marketplace, parsed.name);
			const runtimePaths = await this.#resolveInstalledRuntimePaths(targetEntries, parsed.name);
			await this.#adoptCaseRenamedRuntimeLinks(targetScope, runtimePaths, parsed.name, cachePrefix);
			await this.#adoptLinksToPublishedCopies(targetScope, runtimePaths, parsed.name, cachePrefix);
			if (options?.dryRun) return;
			await removeStagedPluginDirectoryLinks(this.#nodeModulesPath(targetScope));

			// Leave the registration in place until the runtime paths are removed so an interrupted
			// uninstall can retry.
			const retired = new Set<string>();
			const config = await this.#loadRuntimeConfig(targetScope);
			for (const [packageName, paths] of runtimePaths) {
				for (const target of paths) retired.add(logicalCachePath(target));
				await this.#unlinkRuntimePlugin(targetScope, packageName);
				delete config.plugins[packageName];
				delete config.settings[packageName];
			}
			await this.#writeRuntimeConfig(targetScope, config);
			const updatedReg = removeInstalledPlugin(targetReg, pluginId);
			await writeInstalledPluginsRegistry(this.#registryPath(targetScope), updatedReg);
			await this.#removeUnreferencedCachePaths(cachePrefix, retired);

			this.#clearCache();
			logger.debug("Plugin uninstalled", { pluginId, scope: targetScope });
		};

		if (options?.dryRun) await uninstall();
		else await this.#withCacheLock(uninstall);
	}

	// ── Plugin state ──────────────────────────────────────────────────────────

	async listInstalledPlugins(): Promise<InstalledPluginSummary[]> {
		const userReg = await readInstalledPluginsRegistry(this.#opts.installedRegistryPath);
		const projectReg = this.#opts.projectInstalledRegistryPath
			? await readInstalledPluginsRegistry(this.#opts.projectInstalledRegistryPath)
			: null;

		// Only enabled project installs shadow user installs — a disabled project copy leaves
		// the user entry as the active one and must not be reported as shadowed.
		const activeProjectIds = new Set(
			projectReg
				? Object.entries(projectReg.plugins)
						.filter(([, entries]) => entries.length > 0 && entries[0].enabled !== false)
						.map(([id]) => id)
				: [],
		);
		const results: InstalledPluginSummary[] = [];

		// Project entries first
		if (projectReg) {
			for (const [id, entries] of Object.entries(projectReg.plugins)) {
				results.push({ id, scope: "project", entries });
			}
		}
		// User entries (shadow-marked if overridden by project)
		for (const [id, entries] of Object.entries(userReg.plugins)) {
			results.push({
				id,
				scope: "user",
				entries,
				...(activeProjectIds.has(id) ? { shadowedBy: "project" as const } : {}),
			});
		}
		return results;
	}

	async setPluginEnabled(pluginId: string, enabled: boolean, scope?: "user" | "project"): Promise<void> {
		await this.#withCacheLock(async () => {
			const {
				scope: targetScope,
				entries,
				registry: reg,
			} = await this.#resolveInstalledScope(pluginId, scope, "modify");
			const registryPath = this.#registryPath(targetScope);

			const updated = {
				...reg,
				plugins: {
					...reg.plugins,
					[pluginId]: entries.map(e => ({ ...e, enabled })),
				},
			};
			await writeInstalledPluginsRegistry(registryPath, updated);

			const parsed = parsePluginId(pluginId);
			const fallbackName = parsed?.name ?? pluginId;
			const runtimePaths = await this.#resolveInstalledRuntimePaths(entries, fallbackName);
			if (parsed) {
				const cachePrefix = getCachedPluginPrefix(this.#opts.pluginsCacheDir, parsed.marketplace, parsed.name);
				await this.#adoptPublishedRuntimeLinks(targetScope, runtimePaths, fallbackName, cachePrefix);
			}
			for (const packageName of runtimePaths.keys()) {
				await this.#setRuntimePluginEnabled(targetScope, packageName, enabled);
			}

			this.#clearCache();
			logger.debug("Plugin enabled state changed", { pluginId, enabled, scope: targetScope });
		});
	}

	// ── Update / upgrade ─────────────────────────────────────────────────────

	// Refresh marketplace catalogs that haven't been updated in more than 24 h.
	// Per-marketplace failures are silently swallowed — offline is fine.
	async refreshStaleMarketplaces(): Promise<void> {
		await pruneAbandonedMarketplaceClones(this.#opts.marketplacesCacheDir);
		const reg = await readMarketplacesRegistry(this.#opts.marketplacesRegistryPath);
		const staleMs = 24 * 60 * 60 * 1000;
		for (const entry of reg.marketplaces) {
			if (Date.now() - Date.parse(entry.updatedAt) >= staleMs) {
				try {
					await this.updateMarketplace(entry.name);
				} catch {
					// Network or parse failure — leave stale, try next time.
				}
			}
		}
	}

	// Compare installed plugin versions against the version each catalog entry currently publishes
	// (see #resolveCatalogVersion). Returns one entry per (pluginId, scope) pair that is outdated.
	// Plugins whose catalog side declares no version are skipped: the "0.0.0" a reinstall records
	// for them is a fallback, not a newer version, and an unattended upgrade must not replace a
	// tagged install with it. The named force-reinstall preview still shows that fallback.
	async checkForUpdates(): Promise<Array<{ pluginId: string; scope: "user" | "project"; from: string; to: string }>> {
		const updates: Array<{ pluginId: string; scope: "user" | "project"; from: string; to: string }> = [];
		for (const row of await this.listCatalogVersions()) {
			const { to } = row;
			if (to && row.declared && classifyVersionChange(row.from, to) === "upgrade") {
				updates.push({ pluginId: row.pluginId, scope: row.scope, from: row.from, to });
			}
		}
		return updates;
	}

	// Every installed (pluginId, scope) pair whose marketplace catalog still lists the plugin, with the
	// installed version and the version a reinstall would record now. A local source that declares no
	// version gets `installPlugin`'s "0.0.0" fallback, and `declared` is false for that row; `to` is
	// undefined only for a remote source with no catalog version (known only after cloning). Same,
	// older and newer versions all appear; reads only the registries, cached catalogs and local
	// manifests.
	async listCatalogVersions(): Promise<
		Array<{ pluginId: string; scope: "user" | "project"; from: string; to: string | undefined; declared: boolean }>
	> {
		const mktReg = await readMarketplacesRegistry(this.#opts.marketplacesRegistryPath);
		const rows: Array<{
			pluginId: string;
			scope: "user" | "project";
			from: string;
			to: string | undefined;
			declared: boolean;
		}> = [];

		// Keyed by (path, scope) so each scope is checked independently.
		// A plugin current in user scope but stale in project scope must still appear.
		const registryEntries: Array<[string, "user" | "project"]> = [[this.#opts.installedRegistryPath, "user"]];
		if (this.#opts.projectInstalledRegistryPath) {
			registryEntries.push([this.#opts.projectInstalledRegistryPath, "project"]);
		}

		for (const [regPath, scope] of registryEntries) {
			const instReg = await readInstalledPluginsRegistry(regPath);
			for (const [pluginId, entries] of Object.entries(instReg.plugins)) {
				const parsed = parsePluginId(pluginId);
				if (!parsed) continue;
				const installed = entries[0];
				if (!installed) continue;

				const mktEntry = mktReg.marketplaces.find(m => m.name === parsed.marketplace);
				if (!mktEntry) continue;

				let catalogVersion: string | undefined;
				let declared = false;
				try {
					const catalog = await this.#readCatalog(mktEntry);
					const pluginEntry = catalog.plugins.find(p => p.name === parsed.name);
					if (!pluginEntry) continue;
					// Relative sources resolve into the marketplace clone, whose manifests
					// `updateMarketplace` refreshes; remote sources yield no local dir.
					const pluginDir = await validatePluginSource(pluginEntry, {
						marketplaceClonePath: this.#resolveMarketplaceRoot(mktEntry),
						catalogMetadata: catalog.metadata,
					});
					const resolved = await this.#resolveCatalogVersion(pluginEntry, pluginDir);
					declared = resolved !== undefined;
					catalogVersion = resolved ?? (pluginDir ? "0.0.0" : undefined);
				} catch {
					continue;
				}

				rows.push({ pluginId, scope, from: installed.version, to: catalogVersion, declared });
			}
		}

		return rows;
	}

	// Re-install a specific plugin at the latest catalog version (force-overwrites).
	async upgradePlugin(pluginId: string, scope?: "user" | "project"): Promise<InstalledPluginEntry> {
		const { name, marketplace, scopes } = await this.#resolveUpgradeScopes(pluginId, scope, { across: false });
		return this.installPlugin(name, marketplace, { force: true, scope: scopes[0] });
	}

	// Upgrade a plugin across all scopes where it is installed.
	// Returns one entry per scope upgraded (0–2 entries).
	async upgradePluginAcrossScopes(pluginId: string): Promise<InstalledPluginEntry[]> {
		const { name, marketplace, scopes } = await this.#resolveUpgradeScopes(pluginId, undefined, { across: true });
		const results: InstalledPluginEntry[] = [];
		for (const target of scopes) {
			results.push(await this.installPlugin(name, marketplace, { force: true, scope: target }));
		}
		return results;
	}

	// What `upgradePlugin(pluginId, scope)` (scope given) or `upgradePluginAcrossScopes(pluginId)`
	// (no scope) would reinstall, one row per scope in the same order, without changing anything.
	// Throws the errors the real upgrade would throw before it writes. `to` is undefined only when a
	// remote source declares no catalog version (known only after fetching the source).
	async previewUpgradePlugin(
		pluginId: string,
		scope?: "user" | "project",
	): Promise<
		Array<{ scope: "user" | "project"; from: string | undefined; to: string | undefined; change?: VersionChange }>
	> {
		const { name, marketplace, scopes } = await this.#resolveUpgradeScopes(pluginId, scope, { across: !scope });
		const versions = await this.listCatalogVersions();
		const rows: Array<{
			scope: "user" | "project";
			from: string | undefined;
			to: string | undefined;
			change?: VersionChange;
		}> = [];
		for (const target of scopes) {
			await this.validateInstallPlugin(name, marketplace, { force: true, scope: target });
			const row = versions.find(v => v.pluginId === pluginId && v.scope === target);
			const change = row?.to ? classifyVersionChange(row.from, row.to) : undefined;
			rows.push({ scope: target, from: row?.from, to: row?.to, change });
		}
		return rows;
	}

	// The scopes an upgrade of `pluginId` reinstalls. `across`: every installed scope, project first.
	// Otherwise exactly one: `scope` if given, else the only installed scope.
	async #resolveUpgradeScopes(
		pluginId: string,
		scope: "user" | "project" | undefined,
		opts: { across: boolean },
	): Promise<{ name: string; marketplace: string; scopes: Array<"user" | "project"> }> {
		const parsed = parsePluginId(pluginId);
		if (!parsed) {
			throw new Error(`Invalid plugin ID: "${pluginId}". Expected "name@marketplace".`);
		}

		const { userEntries, projectEntries } = await this.#findInBothRegistries(pluginId);

		const inUser = userEntries && userEntries.length > 0;
		const inProject = projectEntries && projectEntries.length > 0;

		if (!inUser && !inProject) {
			throw new Error(`Plugin "${pluginId}" is not installed`);
		}

		let scopes: Array<"user" | "project">;
		if (opts.across) {
			scopes = [];
			if (inProject) scopes.push("project");
			if (inUser) scopes.push("user");
		} else if (inUser && inProject) {
			if (!scope) {
				throw new Error(
					`Plugin "${pluginId}" is installed in both user and project scope. Use --scope user or --scope project to specify which to upgrade.`,
				);
			}
			scopes = [scope];
		} else if (inProject) {
			if (scope === "user") throw new Error(`Plugin "${pluginId}" is not installed in user scope`);
			scopes = ["project"];
		} else {
			if (scope === "project") throw new Error(`Plugin "${pluginId}" is not installed in project scope`);
			scopes = ["user"];
		}

		return { name: parsed.name, marketplace: parsed.marketplace, scopes };
	}

	// Upgrade every (pluginId, scope) pair that checkForUpdates reports as outdated.
	// Only stale scopes are touched; a current user install is not re-installed when only
	// the project scope is stale. Per-entry failures are skipped — partial success is returned.
	async upgradeAllPlugins(): Promise<
		Array<{ pluginId: string; scope: "user" | "project"; from: string; to: string }>
	> {
		const updates = await this.checkForUpdates();
		const results: Array<{ pluginId: string; scope: "user" | "project"; from: string; to: string }> = [];
		for (const update of updates) {
			try {
				const entry = await this.upgradePlugin(update.pluginId, update.scope);
				results.push({ pluginId: update.pluginId, scope: update.scope, from: update.from, to: entry.version });
			} catch {
				// Skip this entry; partial upgrades are better than none.
			}
		}
		return results;
	}

	// What `upgradeAllPlugins()` would reinstall, without changing anything. A row whose install the
	// current state already refuses (a runtime package name another plugin owns, a version unsafe as
	// a cache path) is left out, because the real run skips it too.
	async previewUpgradeAllPlugins(): Promise<
		Array<{ pluginId: string; scope: "user" | "project"; from: string; to: string }>
	> {
		const rows: Array<{ pluginId: string; scope: "user" | "project"; from: string; to: string }> = [];
		for (const update of await this.checkForUpdates()) {
			const parsed = parsePluginId(update.pluginId);
			if (!parsed) continue;
			try {
				await this.validateInstallPlugin(parsed.name, parsed.marketplace, { force: true, scope: update.scope });
			} catch {
				continue;
			}
			rows.push(update);
		}
		return rows;
	}

	// ── Private helpers ───────────────────────────────────────────────────────

	#runtimeRoot(scope: RuntimeScope): string {
		return path.dirname(this.#registryPath(scope));
	}

	#nodeModulesPath(scope: RuntimeScope): string {
		return path.join(this.#runtimeRoot(scope), "node_modules");
	}

	#runtimeLockPath(scope: RuntimeScope): string {
		return path.join(this.#runtimeRoot(scope), "omp-plugins.lock.json");
	}

	async #loadRuntimeConfig(scope: RuntimeScope): Promise<PluginRuntimeConfig> {
		try {
			return normalizePluginRuntimeConfig(await Bun.file(this.#runtimeLockPath(scope)).json());
		} catch (err) {
			if (isEnoent(err)) return normalizePluginRuntimeConfig({});
			logger.warn("Failed to load marketplace plugin runtime config", {
				path: this.#runtimeLockPath(scope),
				error: String(err),
			});
			return normalizePluginRuntimeConfig({});
		}
	}

	async #writeRuntimeConfig(scope: RuntimeScope, config: PluginRuntimeConfig): Promise<void> {
		await writePluginRuntimeConfig(this.#runtimeLockPath(scope), config);
	}

	async #resolvePluginPackageName(installPath: string, fallbackName: string): Promise<string> {
		try {
			const pkg: { name?: unknown } = await Bun.file(path.join(installPath, "package.json")).json();
			const name = typeof pkg.name === "string" && pkg.name.length > 0 ? pkg.name : fallbackName;
			return assertRuntimePackageName(name);
		} catch (err) {
			if (isEnoent(err)) return assertRuntimePackageName(fallbackName);
			throw err;
		}
	}

	#runtimePackagePath(scope: RuntimeScope, packageName: string): string {
		const nodeModules = path.resolve(this.#nodeModulesPath(scope));
		const linkPath = path.resolve(nodeModules, assertRuntimePackageName(packageName));
		const relative = path.relative(nodeModules, linkPath);
		if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
			throw new Error(`Marketplace plugin package path escapes node_modules: ${JSON.stringify(packageName)}`);
		}
		return linkPath;
	}

	/**
	 * Reject when the prospective logical cache key case-collides with a
	 * different installed plugin, regardless of its physical cache generation.
	 */
	#assertCachePathAvailable(
		cachePath: string,
		pluginId: string,
		registries: readonly InstalledPluginsRegistry[],
	): void {
		const key = logicalCachePath(cachePath).toLowerCase();
		for (const registry of registries) {
			for (const installedPluginId in registry.plugins) {
				if (installedPluginId === pluginId) continue;
				for (const entry of registry.plugins[installedPluginId]) {
					if (logicalCachePath(entry.installPath).toLowerCase() === key) {
						throw new Error(
							`Plugin cache path for "${pluginId}" case-collides with installed plugin "${installedPluginId}" ` +
								`on case-insensitive filesystems. Uninstall "${installedPluginId}" first.`,
						);
					}
				}
			}
		}
	}
	async #assertRuntimePackageNameAvailable(
		scope: RuntimeScope,
		packageName: string,
		registry: InstalledPluginsRegistry,
		pluginId: string,
		targetScopeOwnNames: Iterable<string>,
	): Promise<void> {
		const key = packageName.toLowerCase();

		// Marketplace plugins recorded in this scope's installed registry (keyed by plugin id).
		for (const installedPluginId in registry.plugins) {
			if (installedPluginId === pluginId) continue;
			const fallbackName = parsePluginId(installedPluginId)?.name ?? installedPluginId;
			const installedNames = await this.#resolveInstalledPackageNames(
				registry.plugins[installedPluginId],
				fallbackName,
			);
			for (const installedName of installedNames) {
				if (installedName.toLowerCase() === key) {
					throw new Error(
						`Runtime package name "${packageName}" conflicts with installed plugin "${installedPluginId}"`,
					);
				}
			}
		}

		// Names this plugin id already owns in the target scope, so a forced reinstall
		// — including a case-only rename of its own runtime key — is never a
		// self-collision below. Names owned only in the other scope are excluded:
		// that scope has a separate runtime root and node_modules, so they never
		// alias a package in this scope's tree.
		const owned = new Set<string>();
		for (const ownName of targetScopeOwnNames) owned.add(ownName.toLowerCase());

		// Ordinary npm plugins (package.json dependencies) and linked plugins
		// (runtime-config entries with no dependency or installed_plugins record)
		// would still have their node_modules link clobbered by registration on a
		// case-insensitive filesystem. Other marketplace plugins also appear in the
		// runtime config but were already rejected by the registry scan above.
		const runtimeNames = await this.#readRuntimeDependencyNames(scope);
		const config = await this.#loadRuntimeConfig(scope);
		for (const configuredName in config.plugins) runtimeNames.add(configuredName);
		for (const runtimeName of runtimeNames) {
			const runtimeKey = runtimeName.toLowerCase();
			if (runtimeKey === key && !owned.has(runtimeKey)) {
				throw new Error(`Runtime package name "${packageName}" conflicts with installed package "${runtimeName}"`);
			}
		}
	}

	async #readRuntimeDependencyNames(scope: RuntimeScope): Promise<Set<string>> {
		const names = new Set<string>();
		try {
			const pkg: { dependencies?: Record<string, unknown> } = await Bun.file(
				path.join(this.#runtimeRoot(scope), "package.json"),
			).json();
			if (pkg.dependencies && typeof pkg.dependencies === "object") {
				for (const dep in pkg.dependencies) names.add(dep);
			}
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}
		return names;
	}

	async #resolveInstalledPackageNames(
		entries: readonly InstalledPluginEntry[],
		fallbackName: string,
	): Promise<Set<string>> {
		const packageNames = new Set<string>();
		for (const entry of entries) {
			packageNames.add(await this.#resolvePluginPackageName(entry.installPath, fallbackName));
		}
		return packageNames;
	}

	async #resolveInstalledRuntimePaths(
		entries: readonly InstalledPluginEntry[],
		fallbackName: string,
	): Promise<Map<string, string[]>> {
		const pathsByName = new Map<string, string[]>();
		for (const { installPath } of entries) {
			const packageName = await this.#resolvePluginPackageName(installPath, fallbackName);
			const paths = pathsByName.get(packageName);
			if (paths) paths.push(installPath);
			else pathsByName.set(packageName, [installPath]);
		}
		return pathsByName;
	}

	/**
	 * Add the published copy a registered runtime name links to when a stopped case-only rename left it
	 * there: a copy of this plugin whose package name differs from the registered one only in case.
	 */
	async #adoptCaseRenamedRuntimeLinks(
		scope: RuntimeScope,
		pathsByName: Map<string, string[]>,
		fallbackName: string,
		cachePrefix: string,
	): Promise<void> {
		const priorCaseNames = new Map<string, string>();
		for (const [packageName, paths] of pathsByName) {
			const linked = await readPluginDirectoryLink(this.#runtimePackagePath(scope, packageName));
			if (!linked || paths.some(candidate => samePluginDirectoryTarget(candidate, linked))) continue;
			const linkedName = await this.#publishedCopyPackageName(linked, cachePrefix, fallbackName);
			if (linkedName === undefined || linkedName.toLowerCase() !== packageName.toLowerCase()) continue;
			paths.push(linked);
			if (linkedName !== packageName) priorCaseNames.set(linkedName, linked);
		}
		for (const [name, linked] of priorCaseNames) {
			if (!pathsByName.has(name)) pathsByName.set(name, [linked]);
		}
	}

	/** The package name of a published copy of this plugin, or undefined for any other path. */
	async #publishedCopyPackageName(
		copyPath: string,
		cachePrefix: string,
		fallbackName: string,
	): Promise<string | undefined> {
		// A cache-looking name alone does not suffice: the copy must be a directory.
		if (getPublishedCacheVersion(cachePrefix, copyPath) === undefined) return undefined;
		const stat = await fs.lstat(copyPath).catch(error => {
			if (isEnoent(error)) return undefined;
			throw error;
		});
		if (!stat?.isDirectory()) return undefined;
		return this.#resolvePluginPackageName(copyPath, fallbackName);
	}

	/**
	 * Add each runtime name a stopped install left linked to a published copy of
	 * this plugin whose package has that exact name: a rename publishes its new
	 * link and lock key before the registry names them. The candidates are the
	 * lock keys, which decide what loads, and the name an install publishes.
	 */
	async #adoptPublishedRuntimeLinks(
		scope: RuntimeScope,
		pathsByName: Map<string, string[]>,
		fallbackName: string,
		cachePrefix: string,
		publishedName?: string,
	): Promise<void> {
		const candidates = Object.keys((await this.#loadRuntimeConfig(scope)).plugins);
		if (publishedName !== undefined) candidates.push(publishedName);
		for (const candidate of candidates) {
			if (pathsByName.has(candidate)) continue;
			// A linked local plugin's lock key need not be a valid marketplace package name.
			if (candidate.length > MAX_RUNTIME_PACKAGE_NAME_LENGTH || !RUNTIME_PACKAGE_NAME_RE.test(candidate)) continue;
			const linked = await readPluginDirectoryLink(this.#runtimePackagePath(scope, candidate));
			if (linked && (await this.#publishedCopyPackageName(linked, cachePrefix, fallbackName)) === candidate) {
				pathsByName.set(candidate, [linked]);
			}
		}
	}

	/**
	 * Move the runtime link and lock key to `packageName`, then detach the old
	 * names, so a stop after any step leaves a locked name that loads one copy.
	 * Two names of one directory entry (a case-only rename on a case-insensitive
	 * filesystem) cannot both exist: the old link goes first, and a stop before
	 * the new link leaves the plugin unloaded until a retry completes the rename.
	 */
	async #replaceRuntimePlugin(
		scope: RuntimeScope,
		packageName: string,
		cachePath: string,
		version: string,
		enabled: boolean | undefined,
		previousRuntimePaths: ReadonlyMap<string, readonly string[]>,
	): Promise<void> {
		let sharesEntry = false;
		for (const previousName of previousRuntimePaths.keys()) {
			if (await this.#sharesRuntimeEntry(scope, packageName, previousName)) sharesEntry = true;
		}
		if (sharesEntry) await this.#detachPreviousRuntimeLinks(scope, packageName, cachePath, previousRuntimePaths);
		await this.#registerRuntimePlugin(scope, packageName, cachePath, version, enabled, previousRuntimePaths);
		if (!sharesEntry) await this.#detachPreviousRuntimeLinks(scope, packageName, cachePath, previousRuntimePaths);
	}

	/** Whether `previousName` is the directory entry of `packageName`: a case-only rename on a case-insensitive filesystem. */
	async #sharesRuntimeEntry(scope: RuntimeScope, packageName: string, previousName: string): Promise<boolean> {
		if (previousName === packageName || previousName.toLowerCase() !== packageName.toLowerCase()) return false;
		const linkPath = this.#runtimePackagePath(scope, packageName);
		return (
			(await readPluginDirectoryLink(linkPath)) !== undefined &&
			(await isCaseAliasOfPluginDirectoryLink(linkPath, this.#runtimePackagePath(scope, previousName)))
		);
	}

	/** Remove the old names; the lock keys move in {@link #registerRuntimePlugin}. */
	async #detachPreviousRuntimeLinks(
		scope: RuntimeScope,
		packageName: string,
		cachePath: string,
		previousRuntimePaths: ReadonlyMap<string, readonly string[]>,
	): Promise<void> {
		for (const previousName of previousRuntimePaths.keys()) {
			if (previousName === packageName) continue;
			// An old name that resolves to the copy being published is either a link this install
			// pointed there, which goes, or, on a case-insensitive filesystem, the new link itself.
			const linked = await readPluginDirectoryLink(this.#runtimePackagePath(scope, previousName));
			if (
				linked &&
				samePluginDirectoryTarget(linked, cachePath) &&
				(await this.#sharesRuntimeEntry(scope, packageName, previousName))
			) {
				continue;
			}
			await this.#unlinkRuntimePlugin(scope, previousName);
		}
	}

	async #registerRuntimePlugin(
		scope: RuntimeScope,
		packageName: string,
		cachePath: string,
		version: string,
		enabled: boolean | undefined,
		previousRuntimePaths: ReadonlyMap<string, readonly string[]>,
	): Promise<void> {
		// Update the old and new lock keys together after publishing the link.
		const linkPath = this.#runtimePackagePath(scope, packageName);
		await fs.mkdir(path.dirname(linkPath), { recursive: true });
		await publishPluginDirectoryLink(cachePath, linkPath);

		const config = await this.#loadRuntimeConfig(scope);
		let carry: RemovedRuntimeState | undefined;
		for (const previousName of previousRuntimePaths.keys()) {
			if (previousName === packageName) continue;
			const state = config.plugins[previousName];
			const settings = config.settings[previousName];
			if (state !== undefined || settings !== undefined) carry ??= { state, settings };
			delete config.plugins[previousName];
			delete config.settings[previousName];
		}
		const previous = config.plugins[packageName];
		config.plugins[packageName] = {
			version,
			// Carry the renamed-from key's feature/enabled selection so a case-only
			// rename does not silently reset them; an existing entry under the new
			// key still wins.
			enabledFeatures: previous?.enabledFeatures ?? carry?.state?.enabledFeatures ?? null,
			enabled: enabled ?? previous?.enabled ?? carry?.state?.enabled ?? true,
		};
		if (carry?.settings !== undefined && config.settings[packageName] === undefined) {
			config.settings[packageName] = carry.settings;
		}
		await this.#writeRuntimeConfig(scope, config);
	}

	/** Remove whatever occupies the runtime path: a link, or a directory left in its place. */
	async #unlinkRuntimePlugin(scope: RuntimeScope, packageName: string): Promise<void> {
		await fs.rm(this.#runtimePackagePath(scope, packageName), { recursive: true, force: true });
	}

	async #setRuntimePluginEnabled(scope: "user" | "project", packageName: string, enabled: boolean): Promise<void> {
		const config = await this.#loadRuntimeConfig(scope);
		const previous = config.plugins[packageName];
		if (!previous) return;

		config.plugins[packageName] = { ...previous, enabled };
		await this.#writeRuntimeConfig(scope, config);
	}

	#registryPath(scope: RuntimeScope): string {
		if (typeof scope !== "string") return scope.registryPath;
		if (scope === "project") {
			if (!this.#opts.projectInstalledRegistryPath) {
				throw new Error("project-scoped install requires running inside a project directory");
			}
			return this.#opts.projectInstalledRegistryPath;
		}
		return this.#opts.installedRegistryPath;
	}

	/** Records the cwd project registry in the user-level index so cache cleanup run elsewhere sees its installs. */
	async #trackProjectRegistry(): Promise<void> {
		const indexPath = getProjectRegistriesIndexPath(this.#opts.installedRegistryPath);
		const registryPath = path.resolve(this.#registryPath("project"));
		const indexed = await readProjectRegistriesIndex(indexPath);
		if (!indexed.includes(registryPath)) {
			await writeProjectRegistriesIndex(indexPath, [...indexed, registryPath]);
		}
	}

	/** The package links at the root of `modules` or inside a package scope, by runtime name. */
	async #readRuntimeLinks(modules: string): Promise<Array<{ name: string; linkPath: string }>> {
		const readModules = async (dir: string) => {
			try {
				return await fs.readdir(dir, { withFileTypes: true });
			} catch (error) {
				if (isEnoent(error) || hasFsCode(error, "ENOTDIR")) return [];
				throw error;
			}
		};
		const links: Array<{ name: string; linkPath: string }> = [];
		for (const entry of await readModules(modules)) {
			if (entry.isSymbolicLink() && RUNTIME_PACKAGE_NAME_RE.test(entry.name)) {
				links.push({ name: entry.name, linkPath: path.join(modules, entry.name) });
			} else if (entry.name.startsWith("@") && RUNTIME_PACKAGE_NAME_RE.test(`${entry.name}/x`)) {
				const scope = path.join(modules, entry.name);
				for (const pkg of await readModules(scope)) {
					if (pkg.isSymbolicLink() && RUNTIME_PACKAGE_NAME_RE.test(pkg.name)) {
						links.push({ name: `${entry.name}/${pkg.name}`, linkPath: path.join(scope, pkg.name) });
					}
				}
			}
		}
		return links;
	}

	/**
	 * Add each runtime name in `scope` not yet known that links to a published copy of this plugin:
	 * a stopped rename publishes its new link before the lock names it.
	 */
	async #adoptLinksToPublishedCopies(
		scope: RuntimeScope,
		pathsByName: Map<string, string[]>,
		fallbackName: string,
		cachePrefix: string,
	): Promise<void> {
		for (const { name, linkPath } of await this.#readRuntimeLinks(this.#nodeModulesPath(scope))) {
			if (pathsByName.has(name)) continue;
			const linked = await readPluginDirectoryLink(linkPath);
			if (linked && (await this.#publishedCopyPackageName(linked, cachePrefix, fallbackName)) !== undefined) {
				pathsByName.set(name, [linked]);
			}
		}
	}

	/** Inspect only package links at the root of node_modules or inside a package scope. */
	async #collectRuntimeCachePaths(registryPath: string, cacheRoot: string, referenced: Set<string>): Promise<boolean> {
		let linksIntoCache = false;
		for (const { linkPath } of await this.#readRuntimeLinks(path.join(path.dirname(registryPath), "node_modules"))) {
			try {
				const target = await fs.realpath(linkPath);
				const relative = path.relative(cacheRoot, target);
				if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
					continue;
				const name = relative.split(path.sep, 1)[0];
				referenced.add(path.join(cacheRoot, name));
				linksIntoCache = true;
			} catch (error) {
				if (!isEnoent(error) && !hasFsCode(error, "ENOTDIR") && !hasFsCode(error, "ELOOP")) throw error;
			}
		}
		return linksIntoCache;
	}

	/**
	 * Retire physical copies for the exact logical keys from departing registrations and verified links,
	 * and remove the links left at their former paths once their copy is gone. After an install, pass its
	 * new copy as `current`: every other path of that version, a copy or a link, then links to it, as main
	 * replaced the version's directory in place. A scope this install could not move or cannot see (not
	 * writable, holding a conflicting name, installed before the project index, moved since) loads the
	 * new copy through it.
	 */
	async #removeUnreferencedCachePaths(
		cachePrefix: string,
		retiredKeys: ReadonlySet<string>,
		current?: { logicalPath: string; cachePath: string },
	): Promise<void> {
		// A reclaim that stopped while a link replaced a copy left that copy aside. Put it back when its
		// path is empty, so a project using that path loads again; this reclaim then links or removes it.
		const cacheDir = this.#opts.pluginsCacheDir;
		const cacheEntries = await fs.readdir(cacheDir).catch(error => {
			if (isEnoent(error)) return [];
			throw error;
		});
		for (const entry of cacheEntries) {
			if (!entry.startsWith(FORWARDING_PREFIX)) continue;
			const original = path.join(cacheDir, entry.slice(FORWARDING_PREFIX.length));
			const occupied = await fs.lstat(original).catch(error => {
				if (isEnoent(error)) return undefined;
				throw error;
			});
			if (occupied) await fs.rm(path.join(cacheDir, entry), { recursive: true, force: true });
			else await fs.rename(path.join(cacheDir, entry), original);
		}
		const candidates = await listPublishedCacheCopies(cachePrefix, retiredKeys);
		const cacheRoot = await fs.realpath(this.#opts.pluginsCacheDir).catch(error => {
			if (isEnoent(error)) return undefined;
			throw error;
		});
		const indexPath = getProjectRegistriesIndexPath(this.#opts.installedRegistryPath);
		const indexed = await readProjectRegistriesIndex(indexPath);
		const projectPaths = new Set(indexed);
		if (this.#opts.projectInstalledRegistryPath) {
			projectPaths.add(path.resolve(this.#opts.projectInstalledRegistryPath));
		}
		projectPaths.delete(path.resolve(this.#opts.installedRegistryPath));

		const registries = [await readInstalledPluginsRegistry(this.#opts.installedRegistryPath)];
		const referenced = new Set<string>();
		if (cacheRoot) await this.#collectRuntimeCachePaths(this.#opts.installedRegistryPath, cacheRoot, referenced);
		const live: string[] = [];
		let unreadable = false;
		for (const registryPath of projectPaths) {
			try {
				const reg = await readInstalledPluginsRegistry(registryPath);
				// A process may stop after switching the link but before writing its registry.
				const hasCacheLinks =
					cacheRoot && (await this.#collectRuntimeCachePaths(registryPath, cacheRoot, referenced));
				if (Object.keys(reg.plugins).length === 0 && !hasCacheLinks) continue;
				registries.push(reg);
			} catch (err) {
				logger.warn("Unreadable project plugin registry or runtime links; keeping cached plugins", {
					path: registryPath,
					error: String(err),
				});
				unreadable = true;
			}
			live.push(registryPath);
		}
		if (live.length !== indexed.length || live.some((p, i) => p !== indexed[i])) {
			await writeProjectRegistriesIndex(indexPath, live);
		}
		if (unreadable || !cacheRoot) return;

		if (candidates.length > 0) {
			for (const installPath of collectReferencedPaths(...registries)) {
				try {
					referenced.add(await fs.realpath(installPath));
				} catch (error) {
					if (!isEnoent(error)) throw error;
				}
			}
			for (const candidate of candidates) {
				if (current && logicalCachePath(candidate) === current.logicalPath) {
					if (samePluginDirectoryTarget(candidate, current.cachePath)) continue;
					// A directory cannot become a link in one rename, so it first moves aside.
					const aside = path.join(path.dirname(candidate), `${FORWARDING_PREFIX}${path.basename(candidate)}`);
					await fs.rename(candidate, aside);
					await publishPluginDirectoryLink(current.cachePath, candidate);
					await fs.rm(aside, { recursive: true, force: true });
				} else if (!referenced.has(path.join(cacheRoot, path.basename(candidate)))) {
					await fs.rm(candidate, { recursive: true, force: true });
				}
			}
		}
		for (const link of await listPublishedCacheCopies(cachePrefix, retiredKeys, "links")) {
			if (current && logicalCachePath(link) === current.logicalPath) {
				const linked = await readPluginDirectoryLink(link);
				if (typeof linked !== "string" || !samePluginDirectoryTarget(linked, current.cachePath)) {
					await publishPluginDirectoryLink(current.cachePath, link);
				}
				continue;
			}
			const target = await fs.stat(link).catch(error => {
				if (isEnoent(error)) return undefined;
				throw error;
			});
			if (!target) await fs.rm(link, { force: true });
		}
	}

	/**
	 * The scope an operation on installed `pluginId` targets, with that scope's entries and registry:
	 * `scope` must be given when the plugin is installed in both, and must hold the plugin when given.
	 */
	async #resolveInstalledScope(
		pluginId: string,
		scope: "user" | "project" | undefined,
		action: "remove" | "modify",
	): Promise<{
		scope: "user" | "project";
		entries: InstalledPluginEntry[];
		registry: InstalledPluginsRegistry;
	}> {
		const { userEntries, projectEntries, userReg, projectReg } = await this.#findInBothRegistries(pluginId);
		const inUser = userEntries && userEntries.length > 0;
		const inProject = projectEntries && projectEntries.length > 0;

		if (!inUser && !inProject) {
			throw new Error(`Plugin "${pluginId}" is not installed`);
		}

		// Disambiguation: if installed in both scopes and no explicit scope, require one.
		let targetScope: "user" | "project";
		if (inUser && inProject) {
			if (!scope) {
				throw new Error(
					`Plugin "${pluginId}" is installed in both user and project scope. Use --scope user or --scope project to specify which to ${action}.`,
				);
			}
			targetScope = scope;
		} else if (inProject) {
			if (scope === "user") {
				throw new Error(`Plugin "${pluginId}" is not installed in user scope`);
			}
			targetScope = "project";
		} else {
			if (scope === "project") {
				throw new Error(`Plugin "${pluginId}" is not installed in project scope`);
			}
			targetScope = "user";
		}

		return targetScope === "project"
			? { scope: targetScope, entries: projectEntries!, registry: projectReg }
			: { scope: targetScope, entries: userEntries!, registry: userReg };
	}

	async #findInBothRegistries(pluginId: string): Promise<{
		userEntries: InstalledPluginEntry[] | undefined;
		projectEntries: InstalledPluginEntry[] | undefined;
		userReg: InstalledPluginsRegistry;
		projectReg: InstalledPluginsRegistry;
	}> {
		const [userReg, projectReg] = await Promise.all([
			readInstalledPluginsRegistry(this.#opts.installedRegistryPath),
			this.#opts.projectInstalledRegistryPath
				? readInstalledPluginsRegistry(this.#opts.projectInstalledRegistryPath)
				: Promise.resolve({ version: 2 as const, plugins: {} as Record<string, InstalledPluginEntry[]> }),
		]);
		return {
			userEntries: getInstalledPlugin(userReg, pluginId),
			projectEntries: getInstalledPlugin(projectReg, pluginId),
			userReg,
			projectReg,
		};
	}

	async #readCatalog(entry: MarketplaceRegistryEntry): Promise<MarketplaceCatalog> {
		const catalogPath = path.resolve(expandTilde(entry.catalogPath));
		try {
			const content = await Bun.file(catalogPath).text();
			return parseMarketplaceCatalog(content, catalogPath);
		} catch (err) {
			if (isEnoent(err)) {
				throw new Error(`Marketplace catalog not found at ${catalogPath}. Try: /marketplace update ${entry.name}`);
			}
			throw err;
		}
	}

	/**
	 * Compute the marketplace root directory for source resolution.
	 *
	 * For local sources: sourceUri IS the local path, so resolve it directly.
	 * This gives the directory containing `.claude-plugin/marketplace.json`,
	 * which is what resolvePluginSource expects as `marketplaceClonePath`.
	 *
	 * For remote sources (git/github/url): the catalog was cloned into
	 * `<marketplacesCacheDir>/<name>/`, so the root is the parent of catalogPath.
	 */
	#resolveMarketplaceRoot(entry: MarketplaceRegistryEntry): string {
		if (entry.sourceType === "local") {
			return path.resolve(expandTilde(entry.sourceUri));
		}
		// For git/github/url sources, the catalog lives at <cloneDir>/marketplace.json
		// under marketplacesCacheDir/<name>/; parent = <marketplacesCacheDir>/<name>/
		return path.dirname(path.resolve(expandTilde(entry.catalogPath)));
	}
}
