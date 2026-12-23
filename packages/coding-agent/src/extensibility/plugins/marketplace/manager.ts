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

import { isEnoent, logger, pathIsWithin, withFileLock } from "@oh-my-pi/pi-utils";
import { expandTilde } from "../../../tools/path-utils";
import { linkPluginDirectory } from "../directory-link";
import { normalizePluginRuntimeConfig, writePluginRuntimeConfig } from "../runtime-config";
import type { PluginRuntimeConfig, PluginRuntimeState } from "../types";

import {
	cleanOrphanedCache,
	getCachedPluginPath,
	isValidVersionForCache,
	listCacheVersions,
	type PluginCacheCleanup,
	publishStagedPlugin,
	referencedCacheVersions,
	stagePlugin,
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
	type ProjectRegistriesIndex,
	readInstalledPluginsRegistry,
	readMarketplacesRegistry,
	readPluginCacheOwners,
	readProjectRegistriesIndex,
	removeInstalledPlugin,
	removeMarketplaceEntry,
	writeInstalledPluginsRegistry,
	writeMarketplacesRegistry,
	writePluginCacheOwners,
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

type InstallTarget = {
	force: boolean;
	scope: "user" | "project";
	registryPath: string;
	pluginId: string;
};

type InstallRegistries = {
	existing: InstalledPluginEntry[] | undefined;
	instReg: InstalledPluginsRegistry;
	otherReg?: InstalledPluginsRegistry;
};

type InstallValidation = InstallTarget &
	InstallRegistries & {
		marketplaceClonePath: string;
		catalog: MarketplaceCatalog;
		pluginEntry: MarketplacePluginEntry;
		/** The source directory when already on disk; `undefined` for a source a real install must fetch. */
		sourcePath: string | undefined;
	};

type StagedInstall = {
	stagingPath: string;
	cachePath: string;
	packageName: string;
	version: string;
};

type UpgradeTarget = {
	scope: "user" | "project";
	entries: InstalledPluginEntry[];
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

		const target = { scope, registryPath, pluginId: buildPluginId(name, marketplace), force };
		return {
			...target,
			...(await this.#readInstallRegistries(target)),
			catalog,
			marketplaceClonePath,
			pluginEntry,
			sourcePath,
		};
	}

	async #readInstallRegistries({ scope, registryPath, pluginId, force }: InstallTarget): Promise<InstallRegistries> {
		const instReg = await readInstalledPluginsRegistry(registryPath, true);
		const existing = getInstalledPlugin(instReg, pluginId);
		if (existing && existing.length > 0 && !force) {
			throw new Error(`Plugin "${pluginId}" is already installed. Use force option to reinstall.`);
		}

		// Both preview and installation need a trustworthy view of the other scope sharing this cache.
		const otherRegistryPath =
			scope === "user" ? this.#opts.projectInstalledRegistryPath : this.#opts.installedRegistryPath;
		const otherReg =
			otherRegistryPath && otherRegistryPath !== registryPath
				? await readInstalledPluginsRegistry(otherRegistryPath, true)
				: undefined;
		return { existing, instReg, otherReg };
	}

	#assertInstallUnchanged(
		pluginId: string,
		scope: "user" | "project",
		before: readonly InstalledPluginEntry[] = [],
		after: readonly InstalledPluginEntry[] = [],
	): void {
		// An enable change does not replace the install. Carry the fresh enabled flag at publication.
		if (
			before.length !== after.length ||
			before.some((entry, i) => {
				const current = after[i];
				return (
					entry.installPath !== current.installPath ||
					entry.version !== current.version ||
					entry.installedAt !== current.installedAt ||
					entry.lastUpdated !== current.lastUpdated ||
					entry.gitCommitSha !== current.gitCommitSha ||
					entry.scope !== current.scope
				);
			})
		) {
			throw new Error(
				`Plugin "${pluginId}" changed in ${scope} scope while preparing the install. Retry the operation.`,
			);
		}
	}

	async validateInstallPlugin(
		name: string,
		marketplace: string,
		options?: { force?: boolean; scope?: "user" | "project" },
	): Promise<void> {
		const { scope, registryPath, pluginId, existing, sourcePath, instReg, otherReg, pluginEntry } =
			await this.#validateInstall(name, marketplace, options);
		// Only the runtime name and resolved cache path depend on fetching the source.
		// Every install needs the same registry checks, even before those are known.
		if (sourcePath !== undefined) {
			const packageName = await this.#resolvePluginPackageName(sourcePath, name);
			const previousPackageNames = await this.#resolveInstalledPackageNames(existing ?? [], name);
			await this.#assertRuntimePackageNameAvailable(scope, packageName, instReg, pluginId, previousPackageNames);
			const version = (await this.#resolveCatalogVersion(pluginEntry, sourcePath)) ?? "0.0.0";
			const prospectiveCachePath = getCachedPluginPath(this.#opts.pluginsCacheDir, marketplace, name, version);
			this.#assertCachePathAvailable(prospectiveCachePath, pluginId, otherReg ? [instReg, otherReg] : [instReg]);
		}
		await this.#prepareMutation(scope, registryPath, "preview");
	}

	async installPlugin(
		name: string,
		marketplace: string,
		options?: { force?: boolean; scope?: "user" | "project" },
	): Promise<InstalledPluginEntry> {
		const validation = await this.#validateInstall(name, marketplace, options);
		return this.#withStagedInstall(name, marketplace, validation, (staged, current) => {
			if (validation.force) {
				this.#assertInstallUnchanged(validation.pluginId, validation.scope, validation.existing, current.existing);
			}
			return this.#publishInstall(name, validation, staged, current);
		});
	}

	// Serialize installed-registry read/modify/write, cache publication and sweeping across scopes.
	async #withCacheLock<T>(run: () => Promise<T>): Promise<T> {
		await fs.mkdir(path.dirname(this.#opts.installedRegistryPath), { recursive: true });
		return withFileLock(this.#opts.installedRegistryPath, run, { retries: 600 });
	}

	async #withStagedInstall<T>(
		name: string,
		marketplace: string,
		validation: InstallValidation,
		publish: (staged: StagedInstall, current: InstallRegistries) => Promise<T>,
	): Promise<T> {
		const { catalog, marketplaceClonePath, pluginEntry } = validation;
		const { dir: sourcePath, tempCloneRoot } = await resolvePluginSource(pluginEntry, {
			marketplaceClonePath,
			catalogMetadata: catalog.metadata,
			tmpDir: os.tmpdir(),
		});
		let stagingPath: string | undefined;
		try {
			const staged = await stagePlugin(sourcePath, this.#opts.pluginsCacheDir, name);
			stagingPath = staged;
			const version = (await this.#resolveCatalogVersion(pluginEntry, staged)) ?? "0.0.0";
			const cachePath = getCachedPluginPath(this.#opts.pluginsCacheDir, marketplace, name, version);
			const packageName = await this.#resolvePluginPackageName(staged, name);
			await this.#writeEmbeddedConfig(pluginEntry, staged, "lspServers");
			await this.#writeEmbeddedConfig(pluginEntry, staged, "dapAdapters");
			return await this.#withCacheLock(async () => {
				const current = await this.#readInstallRegistries(validation);
				return publish({ stagingPath: staged, cachePath, packageName, version }, current);
			});
		} finally {
			// The staging path belongs only to this operation and is already gone after publication.
			if (stagingPath) await fs.rm(stagingPath, { recursive: true, force: true }).catch(() => {});
			if (tempCloneRoot) await fs.rm(tempCloneRoot, { recursive: true, force: true }).catch(() => {});
		}
	}

	async #publishInstall(
		name: string,
		{ scope, registryPath, pluginId }: InstallTarget,
		{ stagingPath, cachePath, packageName, version }: StagedInstall,
		{ existing, instReg, otherReg }: InstallRegistries,
	): Promise<InstalledPluginEntry> {
		// Read names before replacing a same-version cache, or a rename would strand the old link and lock key.
		const previousPackageNames = await this.#resolveInstalledPackageNames(existing ?? [], name);
		await this.#assertRuntimePackageNameAvailable(scope, packageName, instReg, pluginId, previousPackageNames);
		this.#assertCachePathAvailable(cachePath, pluginId, otherReg ? [instReg, otherReg] : [instReg]);

		// A forced reinstall can also replace the cache the other scope references. If it renames
		// that scope's runtime link, check ownership there too before publishing the replacement.
		const otherScope = scope === "user" ? "project" : "user";
		const otherScopeEntry =
			otherReg && getInstalledPlugin(otherReg, pluginId)?.find(entry => entry.installPath === cachePath);
		const otherScopeOldName = otherScopeEntry && (await this.#resolvePluginPackageName(cachePath, name));
		if (otherReg && otherScopeOldName !== undefined && otherScopeOldName !== packageName) {
			await this.#assertRuntimePackageNameAvailable(
				otherScope,
				packageName,
				otherReg,
				pluginId,
				new Set([otherScopeOldName]),
			);
		}

		// Baseline the existing cache before publishing any paths the sweep may later reclaim.
		await this.#prepareMutation(scope, registryPath, { cachePath });
		await publishStagedPlugin(stagingPath, cachePath);

		// Build and register the entry, preserving enabled state from the previous install.
		const now = new Date().toISOString();
		// Carry over enabled flag from existing entry — a disabled plugin must stay disabled after upgrade
		const wasDisabled = existing?.some(e => e.enabled === false);
		const installedEntry: InstalledPluginEntry = {
			scope,
			installPath: cachePath,
			version,
			installedAt: now,
			lastUpdated: now,
			...(wasDisabled ? { enabled: false } : {}),
		};

		// One write replaces the old entries with the new one, so a running session that reads the
		// registry during the upgrade never finds the plugin missing.
		const baseInstReg = existing && existing.length > 0 ? removeInstalledPlugin(instReg, pluginId) : instReg;
		await writeInstalledPluginsRegistry(registryPath, addInstalledPlugin(baseInstReg, pluginId, installedEntry));

		// Carry the renamed-from key's runtime state (feature selection + settings)
		// so a case-only rename preserves the user's configuration.
		let carried: RemovedRuntimeState | undefined;
		for (const previousPackageName of previousPackageNames) {
			if (previousPackageName !== packageName) {
				const removed = await this.#removeRuntimePlugin(scope, previousPackageName);
				carried ??= removed;
			}
		}
		await this.#registerRuntimePlugin(
			scope,
			packageName,
			cachePath,
			version,
			wasDisabled ? false : undefined,
			carried,
		);

		// If this reinstall renamed the runtime key and the other scope references
		// the same (now-replaced) cache, migrate that scope's link and lockfile key
		// too, so it does not resolve the new cache content under the stale name.
		if (otherScopeEntry && otherScopeOldName !== undefined && otherScopeOldName !== packageName) {
			const removed = await this.#removeRuntimePlugin(otherScope, otherScopeOldName);
			await this.#registerRuntimePlugin(
				otherScope,
				packageName,
				cachePath,
				otherScopeEntry.version,
				otherScopeEntry.enabled === false ? false : undefined,
				removed,
			);
		}

		this.#clearCache();

		await this.#pruneAfterMutation(pluginId, existing);
		logger.debug("Plugin installed", { pluginId, version, cachePath });
		return installedEntry;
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

	async #writeEmbeddedConfig(
		entry: MarketplacePluginEntry,
		stagingPath: string,
		field: "lspServers" | "dapAdapters",
	): Promise<void> {
		const value = entry[field];
		if (!value) return;

		const dap = field === "dapAdapters";
		let targetFilename = dap ? ".dap.json" : ".lsp.json";
		let content: string;
		if (typeof value === "string") {
			const sourcePath = path.resolve(stagingPath, value);
			if (!pathIsWithin(stagingPath, sourcePath)) {
				throw new Error(`Plugin "${entry.name}" ${field} path escapes the plugin directory`);
			}
			const extension = path.extname(sourcePath).toLowerCase();
			if (dap && (extension === ".yaml" || extension === ".yml")) targetFilename = `.dap${extension}`;
			content = await Bun.file(sourcePath).text();
		} else {
			content = `${JSON.stringify(dap ? { adapters: value } : { servers: value }, null, 2)}\n`;
		}

		const targetPath = path.join(stagingPath, targetFilename);
		// Copied links can point outside the stage. Replace a link instead of writing through it.
		const stat = await fs.lstat(targetPath).catch(error => {
			if (!isEnoent(error)) throw error;
			return undefined;
		});
		if (stat?.isSymbolicLink()) await fs.unlink(targetPath);
		await Bun.write(targetPath, content);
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
		if (options?.dryRun) return this.#uninstallPlugin(pluginId, scope, options);
		return this.#withCacheLock(() => this.#uninstallPlugin(pluginId, scope));
	}

	async #uninstallPlugin(pluginId: string, scope?: "user" | "project", options?: { dryRun?: boolean }): Promise<void> {
		const parsed = parsePluginId(pluginId);
		if (!parsed) {
			throw new Error(`Invalid plugin ID format: "${pluginId}". Expected "name@marketplace".`);
		}

		const {
			scope: targetScope,
			entries: targetEntries,
			registry: targetReg,
		} = await this.#resolveInstalledScope(pluginId, scope, "remove");
		const registryPath = this.#registryPath(targetScope);
		const packageNames = await this.#resolveInstalledPackageNames(targetEntries, parsed.name);

		if (options?.dryRun) {
			return;
		}

		const updatedReg = removeInstalledPlugin(targetReg, pluginId);
		await writeInstalledPluginsRegistry(registryPath, updatedReg);

		for (const packageName of packageNames) {
			await this.#removeRuntimePlugin(targetScope, packageName);
		}

		this.#clearCache();

		await this.#pruneAfterMutation(pluginId, targetEntries);
		logger.debug("Plugin uninstalled", { pluginId, scope: targetScope });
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
		return this.#withCacheLock(() => this.#setPluginEnabled(pluginId, enabled, scope));
	}

	async #setPluginEnabled(pluginId: string, enabled: boolean, scope?: "user" | "project"): Promise<void> {
		const {
			scope: targetScope,
			entries,
			registry: reg,
		} = await this.#resolveInstalledScope(pluginId, scope, "modify");
		const registryPath = this.#registryPath(targetScope);
		if (targetScope === "project") await this.#prepareMutation(targetScope, registryPath);

		const updated = {
			...reg,
			plugins: {
				...reg.plugins,
				[pluginId]: entries.map(e => ({ ...e, enabled })),
			},
		};
		await writeInstalledPluginsRegistry(registryPath, updated);

		const fallbackName = parsePluginId(pluginId)?.name ?? pluginId;
		const packageNames = await this.#resolveInstalledPackageNames(entries, fallbackName);
		for (const packageName of packageNames) {
			await this.#setRuntimePluginEnabled(targetScope, packageName, enabled);
		}

		this.#clearCache();

		logger.debug("Plugin enabled state changed", { pluginId, enabled, scope: targetScope });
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
		const { name, marketplace, targets } = await this.#resolveUpgradeScopes(pluginId, scope, { across: false });
		const target = targets[0];
		const entry = await this.#upgradePluginInScope(name, marketplace, target, scope === undefined);
		if (!entry) throw new Error(`Plugin "${pluginId}" is not installed in ${target.scope} scope`);
		return entry;
	}

	// Upgrade a plugin across all scopes where it is installed.
	// Returns one entry per scope upgraded (0–2 entries).
	async upgradePluginAcrossScopes(pluginId: string): Promise<InstalledPluginEntry[]> {
		const { name, marketplace, targets } = await this.#resolveUpgradeScopes(pluginId, undefined, { across: true });
		const results: InstalledPluginEntry[] = [];
		for (const target of targets) {
			const entry = await this.#upgradePluginInScope(name, marketplace, target, false);
			if (entry) results.push(entry);
		}
		return results;
	}

	async #upgradePluginInScope(
		name: string,
		marketplace: string,
		{ scope, entries }: UpgradeTarget,
		requireUnambiguousScope: boolean,
	): Promise<InstalledPluginEntry | undefined> {
		const validation = await this.#validateInstall(name, marketplace, { force: true, scope });
		if (!validation.existing?.length) return undefined;
		const { pluginId } = validation;
		this.#assertInstallUnchanged(pluginId, scope, entries, validation.existing);
		return this.#withStagedInstall<InstalledPluginEntry | undefined>(
			name,
			marketplace,
			validation,
			(staged, current) => {
				if (!current.existing?.length) return Promise.resolve(undefined);
				if (requireUnambiguousScope && current.otherReg && getInstalledPlugin(current.otherReg, pluginId)?.length) {
					throw new Error(
						`Plugin "${pluginId}" is installed in both user and project scope. Use --scope user or --scope project to specify which to upgrade.`,
					);
				}
				this.#assertInstallUnchanged(pluginId, scope, entries, current.existing);
				return this.#publishInstall(name, validation, staged, current);
			},
		);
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
		const { name, marketplace, targets } = await this.#resolveUpgradeScopes(pluginId, scope, { across: !scope });
		const versions = await this.listCatalogVersions();
		const rows: Array<{
			scope: "user" | "project";
			from: string | undefined;
			to: string | undefined;
			change?: VersionChange;
		}> = [];
		for (const { scope: target } of targets) {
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
	): Promise<{ name: string; marketplace: string; targets: UpgradeTarget[] }> {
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

		const targets: UpgradeTarget[] = [];
		if (opts.across) {
			if (inProject) targets.push({ scope: "project", entries: projectEntries });
			if (inUser) targets.push({ scope: "user", entries: userEntries });
		} else if (inUser && inProject) {
			if (!scope) {
				throw new Error(
					`Plugin "${pluginId}" is installed in both user and project scope. Use --scope user or --scope project to specify which to upgrade.`,
				);
			}
			targets.push({ scope, entries: scope === "user" ? userEntries : projectEntries });
		} else if (inProject) {
			if (scope === "user") throw new Error(`Plugin "${pluginId}" is not installed in user scope`);
			targets.push({ scope: "project", entries: projectEntries });
		} else {
			if (scope === "project") throw new Error(`Plugin "${pluginId}" is not installed in project scope`);
			targets.push({ scope: "user", entries: userEntries! });
		}

		return { name: parsed.name, marketplace: parsed.marketplace, targets };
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

	#runtimeRoot(scope: "user" | "project"): string {
		return path.dirname(this.#registryPath(scope));
	}

	#nodeModulesPath(scope: "user" | "project"): string {
		return path.join(this.#runtimeRoot(scope), "node_modules");
	}

	#runtimeLockPath(scope: "user" | "project"): string {
		return path.join(this.#runtimeRoot(scope), "omp-plugins.lock.json");
	}

	async #loadRuntimeConfig(scope: "user" | "project"): Promise<PluginRuntimeConfig> {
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

	async #writeRuntimeConfig(scope: "user" | "project", config: PluginRuntimeConfig): Promise<void> {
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

	#runtimePackagePath(scope: "user" | "project", packageName: string): string {
		const nodeModules = path.resolve(this.#nodeModulesPath(scope));
		const linkPath = path.resolve(nodeModules, assertRuntimePackageName(packageName));
		const relative = path.relative(nodeModules, linkPath);
		if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
			throw new Error(`Marketplace plugin package path escapes node_modules: ${JSON.stringify(packageName)}`);
		}
		return linkPath;
	}

	/**
	 * Reject when the prospective cache dir case-collides with a different plugin
	 * id's installed cache path. On case-insensitive filesystems those paths are
	 * the same directory, so cachePlugin would clobber the other plugin's cache
	 * while its registry entry and runtime link keep pointing at it.
	 */
	#assertCachePathAvailable(
		cachePath: string,
		pluginId: string,
		registries: readonly InstalledPluginsRegistry[],
	): void {
		const key = cachePath.toLowerCase();
		for (const registry of registries) {
			for (const installedPluginId in registry.plugins) {
				if (installedPluginId === pluginId) continue;
				for (const entry of registry.plugins[installedPluginId]) {
					if (entry.installPath.toLowerCase() === key) {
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
		scope: "user" | "project",
		packageName: string,
		registry: InstalledPluginsRegistry,
		pluginId: string,
		targetScopeOwnNames: ReadonlySet<string>,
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

	async #readRuntimeDependencyNames(scope: "user" | "project"): Promise<Set<string>> {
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

	async #registerRuntimePlugin(
		scope: "user" | "project",
		packageName: string,
		cachePath: string,
		version: string,
		enabled: boolean | undefined,
		carry?: RemovedRuntimeState,
	): Promise<void> {
		const linkPath = this.#runtimePackagePath(scope, packageName);
		await fs.mkdir(path.dirname(linkPath), { recursive: true });
		await fs.rm(linkPath, { recursive: true, force: true });
		await linkPluginDirectory(cachePath, linkPath);

		const config = await this.#loadRuntimeConfig(scope);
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

	async #removeRuntimePlugin(scope: "user" | "project", packageName: string): Promise<RemovedRuntimeState> {
		await fs.rm(this.#runtimePackagePath(scope, packageName), { recursive: true, force: true });

		const config = await this.#loadRuntimeConfig(scope);
		const state = config.plugins[packageName];
		const settings = config.settings[packageName];
		delete config.plugins[packageName];
		delete config.settings[packageName];
		await this.#writeRuntimeConfig(scope, config);
		return { state, settings };
	}

	async #setRuntimePluginEnabled(scope: "user" | "project", packageName: string, enabled: boolean): Promise<void> {
		const config = await this.#loadRuntimeConfig(scope);
		const previous = config.plugins[packageName];
		if (!previous) return;

		config.plugins[packageName] = { ...previous, enabled };
		await this.#writeRuntimeConfig(scope, config);
	}

	#registryPath(scope: "user" | "project"): string {
		if (scope === "project") {
			if (!this.#opts.projectInstalledRegistryPath) {
				throw new Error("project-scoped install requires running inside a project directory");
			}
			return this.#opts.projectInstalledRegistryPath;
		}
		return this.#opts.installedRegistryPath;
	}

	/** A missing file can mean a project is unavailable. Only create registries not yet tracked. */
	async #ensureRegistryFile(file: string): Promise<InstalledPluginsRegistry> {
		try {
			return await readInstalledPluginsRegistry(file, "required");
		} catch (err) {
			if (!isEnoent(err)) throw err;
			const empty: InstalledPluginsRegistry = { version: 2, plugins: {} };
			await writeInstalledPluginsRegistry(file, empty);
			return empty;
		}
	}

	async #prepareProjectTracking(
		indexPath: string,
		{ dryRun, forgetMissing }: { dryRun?: boolean; forgetMissing?: string } = {},
	): Promise<{ index: ProjectRegistriesIndex; initialized: boolean }> {
		const saved = await readProjectRegistriesIndex(indexPath, "tracking");
		const tracked = saved && "pinned" in saved ? saved : undefined;
		const owners = tracked ?? (await readPluginCacheOwners(indexPath));
		const index: ProjectRegistriesIndex = tracked ?? {
			registries: saved?.registries ?? [],
			references: owners?.references ?? {},
			pinned: owners?.pinned ?? [],
		};
		if (dryRun) return { index, initialized: !!owners };

		if (forgetMissing !== undefined) {
			// Accept the path printed by doctor or its on-disk spelling, never a parent traversal.
			if (!forgetMissing.split(path.sep).includes("..")) forgetMissing = path.normalize(forgetMissing);
			// An offline volume looks like a deletion. Require the exact recorded path and refuse
			// a missing file in a directory that may still have runtime links.
			if (!index.registries.includes(forgetMissing) && !Object.hasOwn(index.references, forgetMissing)) {
				throw new Error(`Not a tracked project registry: ${forgetMissing}`);
			}
			const directory = path.dirname(forgetMissing);
			try {
				await fs.lstat(directory);
				throw new Error(`Cannot forget ${forgetMissing}: ${directory} still exists. Restore the registry instead.`);
			} catch (error) {
				if (!isEnoent(error)) throw error;
			}
			delete index.references[forgetMissing];
			index.registries = index.registries.filter(file => file !== forgetMissing);
		}

		if (tracked) {
			// Restoring a backup of the project list must not orphan installs made since that backup.
			const files = new Set(index.registries);
			const listed = files.size;
			for (const file of Object.keys(index.references)) files.add(file);
			if (files.size !== listed || listed !== index.registries.length) {
				index.registries = [...files];
				if (forgetMissing === undefined) await writeProjectRegistriesIndex(indexPath, index);
			}
			return { index, initialized: true };
		}

		// A legacy or missing list doesn't imply a fresh install: an existing owner file
		// means the user registry may need restoring, not replacing with an empty one.
		if (!owners) {
			index.pinned = await listCacheVersions(this.#opts.pluginsCacheDir);
			await this.#ensureRegistryFile(this.#opts.installedRegistryPath);
		} else if (!saved) index.recoveryPins = await listCacheVersions(this.#opts.pluginsCacheDir);
		else {
			// An older CLI rewrote the list without updating reservations. Even a known project
			// may own a different version now. Don't mark the list tracked until every one is read.
			for (const file of index.registries) {
				const snapshot = await this.#readTrackedProject(file, "optional");
				if (!snapshot) {
					throw new Error(
						`Cannot verify legacy plugin installs at ${file} (ENOENT). Restore the project registry before cleanup.`,
					);
				}
				(index.references[file] ??= {})[snapshot.identity] = [...snapshot.paths];
			}
		}
		if (forgetMissing === undefined) await writeProjectRegistriesIndex(indexPath, index);
		return { index, initialized: !!owners };
	}

	/** Keep the cache target even when an alias inside an offline project can no longer be resolved. */
	async #projectReferences(registry: InstalledPluginsRegistry): Promise<Set<string>> {
		const paths = collectReferencedPaths(registry);
		for (const entry of paths) {
			if (path.dirname(entry) !== this.#opts.pluginsCacheDir) paths.add(await fs.realpath(entry));
		}
		return paths;
	}

	/** Atomic registry writes replace the file, but moving a project preserves its plugins directory. */
	async #projectIdentity(file: string): Promise<string> {
		const stat = await fs.stat(path.dirname(file), { bigint: true });
		return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
	}

	async #prepareMutation(
		scope: "user" | "project",
		file: string,
		install?: "preview" | { cachePath: string },
	): Promise<void> {
		const dryRun = install === "preview";
		const user = this.#opts.installedRegistryPath;
		const indexPath = getProjectRegistriesIndexPath(user);
		let index: ProjectRegistriesIndex;
		let indexAvailable = true;
		let initialized = false;
		try {
			({ index, initialized } = await this.#prepareProjectTracking(indexPath, { dryRun }));
		} catch (error) {
			// Leave a damaged project list untouched. A project can still reserve its cache target;
			// cleanup will merge the reservation when the list is readable again.
			logger.warn("Marketplace cache index unavailable", { error: String(error) });
			if (install) await readInstalledPluginsRegistry(user, "required");
			if (scope === "user") return;
			indexAvailable = false;
			const owners = await readPluginCacheOwners(indexPath);
			index = owners
				? { registries: Object.keys(owners.references), ...owners }
				: { registries: [], pinned: await listCacheVersions(this.#opts.pluginsCacheDir), references: {} };
		}
		if (install && initialized) await readInstalledPluginsRegistry(user, "required");
		if (scope === "user") return;
		const registryPath = path.resolve(file);
		const tracked = index.registries.includes(registryPath) || registryPath in index.references;
		if (dryRun && !tracked) return;
		const registry = tracked
			? await readInstalledPluginsRegistry(registryPath, "required")
			: await this.#ensureRegistryFile(registryPath);
		// Reserve both sides of the swap before publication. A crash or disconnection between
		// the index and registry writes must not make either version look unreferenced.
		const paths = await this.#projectReferences(registry);
		if (dryRun) return;
		if (install) paths.add(install.cachePath);
		const reservations = (index.references[registryPath] ??= {});
		reservations[await this.#projectIdentity(registryPath)] = [...paths];
		if (!tracked && indexAvailable) {
			index.registries.push(registryPath);
			await writeProjectRegistriesIndex(indexPath, index);
		} else {
			await writePluginCacheOwners(indexPath, index);
		}
	}

	async cleanPluginCache(options?: { forgetMissing?: string }): Promise<PluginCacheCleanup> {
		return this.#withCacheLock(() => this.#pruneCache(options));
	}

	async #pruneAfterMutation(pluginId: string, previous: readonly InstalledPluginEntry[] | undefined): Promise<void> {
		try {
			await this.#pruneCache({ pluginId, previous });
		} catch (error) {
			logger.warn("Marketplace cache cleanup skipped", { pluginId, error: String(error) });
		}
	}

	/** A missing reserved registry keeps its last known versions, not a veto on unrelated cleanup. */
	async #readTrackedProject(
		file: string,
		mode: "required" | "optional",
	): Promise<{ file: string; identity: string; paths: Set<string> } | undefined> {
		let identity: string;
		let registry: InstalledPluginsRegistry;
		try {
			identity = await this.#projectIdentity(file);
			registry = await readInstalledPluginsRegistry(file, "required");
		} catch (error) {
			if (!isEnoent(error)) throw error;
			if (mode === "optional") return undefined;
			throw new Error(`Missing project registry (ENOENT): ${file}. Restore it before cleanup.`, { cause: error });
		}
		const paths = await this.#projectReferences(registry);
		if (identity !== (await this.#projectIdentity(file)))
			throw new Error(`Project changed during cache cleanup: ${file}`);
		return { file, identity, paths };
	}

	/** Read every scope before deleting anything. A failed registry read must not look like an empty registry. */
	async #pruneCache({
		pluginId,
		previous,
		forgetMissing,
	}: {
		pluginId?: string;
		previous?: readonly InstalledPluginEntry[];
		forgetMissing?: string;
	} = {}): Promise<PluginCacheCleanup> {
		const user = this.#opts.installedRegistryPath;
		const indexPath = getProjectRegistriesIndexPath(user);
		const { index } = await this.#prepareProjectTracking(indexPath, { forgetMissing });
		// Commit a requested release only after checking the other registries.
		let listChanged = forgetMissing !== undefined;
		const reads = index.registries.map(file => {
			const reservations = index.references[file];
			return this.#readTrackedProject(
				file,
				reservations && Object.keys(reservations).length ? "optional" : "required",
			);
		});
		// A moved project can reappear at its new location before another install registers it.
		const project = this.#opts.projectInstalledRegistryPath && path.resolve(this.#opts.projectInstalledRegistryPath);
		if (project && !index.registries.includes(project)) reads.push(this.#readTrackedProject(project, "optional"));
		const [local, projects] = await Promise.all([readInstalledPluginsRegistry(user, "required"), Promise.all(reads)]);
		const referenced = collectReferencedPaths(local);
		const unavailableProjects = new Set<string>();
		const online = new Map<string, string>();
		let changed = false;
		// Releasing a known install ends its temporary hold even if the original list never
		// returns. Permanent pins and every other owner's live or offline references still win.
		if (index.recoveryPins?.length && previous?.length) {
			const released = await referencedCacheVersions(
				this.#opts.pluginsCacheDir,
				previous.map(entry => entry.installPath),
			);
			const remaining = index.recoveryPins.filter(name => !released.has(name.toLowerCase()));
			if (remaining.length !== index.recoveryPins.length) {
				index.recoveryPins = remaining;
				listChanged = true;
			}
		}
		for (const snapshot of projects) {
			if (!snapshot) continue;
			const { file, identity, paths } = snapshot;
			if (file === project && paths.size && !index.registries.includes(file)) {
				index.registries.push(file);
				listChanged = true;
			}
			online.set(identity, file);
			if (!paths.size && !index.references[file] && !index.registries.includes(file)) continue;
			const reservations = (index.references[file] ??= {});
			const saved = reservations[identity];
			if (!paths.size) {
				delete reservations[identity];
				changed ||= !!saved;
			} else if (!saved || saved.length !== paths.size || !saved.every(entry => paths.has(entry))) {
				reservations[identity] = [...paths];
				changed = true;
			}
		}
		// During the first sweep of a missing or legacy list, some owners are known only by
		// their saved reservations. Keep their versions until the live registries are read.
		const listed = new Set(index.registries);
		const unlisted = new Set<string>();
		for (const [file, reservations] of Object.entries(index.references)) {
			const verified = listed.has(file);
			for (const [id, entries] of Object.entries(reservations)) {
				const location = online.get(id);
				if (location && location !== file) {
					// The same directory is available at a new path. Only its live registry owns versions.
					delete reservations[id];
					changed = true;
					continue;
				}
				if (verified && !location && entries.length) unavailableProjects.add(file);
				const targets = verified ? referenced : unlisted;
				for (const entry of entries) targets.add(entry);
			}
			// Drop empty projects and the obsolete path of a project that moved.
			if (verified && !Object.keys(reservations).length) {
				delete index.references[file];
				listed.delete(file);
				listChanged = true;
			}
		}
		if (listChanged) {
			index.registries = [...listed];
			await writeProjectRegistriesIndex(indexPath, index);
		} else if (changed) await writePluginCacheOwners(indexPath, index);
		let pinned = index.recoveryPins?.length ? [...index.pinned, ...index.recoveryPins] : index.pinned;
		if (unlisted.size) pinned = [...pinned, ...(await referencedCacheVersions(this.#opts.pluginsCacheDir, unlisted))];
		const result = await cleanOrphanedCache(this.#opts.pluginsCacheDir, referenced, pluginId, pinned);
		if (unavailableProjects.size) result.unavailableProjects = [...unavailableProjects];
		return result;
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
			readInstalledPluginsRegistry(this.#opts.installedRegistryPath, true),
			this.#opts.projectInstalledRegistryPath
				? readInstalledPluginsRegistry(this.#opts.projectInstalledRegistryPath, true)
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
