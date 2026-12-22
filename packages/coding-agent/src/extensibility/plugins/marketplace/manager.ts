/**
 * MarketplaceManager — orchestrates registry, fetcher, resolver, and cache.
 *
 * Constructor takes explicit paths for testability (same pattern as registry.ts).
 * The `clearPluginRootsCache` dependency is injected so callers can provide
 * the real `clearClaudePluginRootsCache` while tests supply a counter stub.
 */

import type { BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { hasFsCode, isEnoent, logger, pathIsWithin, stripWindowsExtendedLengthPathPrefix } from "@oh-my-pi/pi-utils";
import { expandTilde } from "../../../tools/path-utils";
import { publishPluginDirectoryLink, samePluginDirectoryLink } from "../directory-link";
import { normalizePluginRuntimeConfig, writePluginRuntimeConfig } from "../runtime-config";
import type { PluginRuntimeConfig } from "../types";
import {
	cachePlugin,
	getCachedPluginPath,
	getCachedPluginPrefix,
	getPublishedCacheVersion,
	isValidVersionForCache,
	logicalCachePath,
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

/** Returns a bare runtime package name, throwing for invalid names or versioned specs. */
export function assertRuntimePackageName(name: string): string {
	if (name.length > MAX_RUNTIME_PACKAGE_NAME_LENGTH || !RUNTIME_PACKAGE_NAME_RE.test(name)) {
		throw new Error(`Invalid marketplace plugin package name: ${JSON.stringify(name)}`);
	}
	return name;
}

interface RegisteredRuntimeTarget {
	target: string;
	version: string;
}

// A mapped target is an exact project registry match outside the current profile's cache.
type OwnedRuntimeNames = ReadonlyMap<string, RegisteredRuntimeTarget | undefined>;

interface InstallPublication {
	packageName: string;
	version: string;
	previousNames: OwnedRuntimeNames;
	shared?: { scope: "user" | "project"; registryPath: string; previousNames: OwnedRuntimeNames };
}

async function lstatIfPresent(filePath: string): Promise<BigIntStats | undefined> {
	try {
		return await fs.lstat(filePath, { bigint: true });
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

function sameFile(a: BigIntStats | undefined, b: BigIntStats | undefined): boolean {
	return a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino;
}

async function readRuntimeLink(linkPath: string): Promise<string | undefined> {
	try {
		const target = stripWindowsExtendedLengthPathPrefix(await fs.readlink(linkPath));
		if (path.isAbsolute(target)) return path.resolve(target);
		return path.resolve(await fs.realpath(path.dirname(linkPath)), target);
	} catch (error) {
		if (isEnoent(error) || hasFsCode(error, "EINVAL") || hasFsCode(error, "ENOTDIR")) return undefined;
		throw error;
	}
}

function runtimeTargetVersion(
	prefix: string,
	target: string,
	registered?: RegisteredRuntimeTarget,
): string | undefined {
	if (registered) return target === registered.target ? registered.version : undefined;
	return getPublishedCacheVersion(prefix, target);
}

function publishRuntimeBeforeRegistry(
	entries: readonly InstalledPluginEntry[] | undefined,
	previousNames: OwnedRuntimeNames,
): boolean {
	if (!entries?.length) return false;
	if (process.platform !== "win32") return true;

	// Ordinary Windows installs register first because replacing a junction unlinks it.
	// Across profiles, keep the old registration until the junction switches: if it still
	// points outside this cache after interruption, that exact registration authorizes retry.
	for (const registered of previousNames.values()) {
		if (
			registered &&
			entries.some(
				entry =>
					entry.scope === "project" &&
					entry.version === registered.version &&
					path.resolve(entry.installPath) === registered.target,
			)
		) {
			return true;
		}
	}
	return false;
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
		if (validation.sourcePath !== undefined) {
			await this.#prepareInstallPublication(validation, name, marketplace, validation.sourcePath);
		}
	}

	async #prepareInstallPublication(
		validation: InstallValidation,
		name: string,
		marketplace: string,
		sourcePath: string,
		upgradeOtherScope = false,
	): Promise<InstallPublication> {
		const { scope, registryPath, pluginId, instReg, existing, pluginEntry } = validation;
		const packageName = await this.#resolvePluginPackageName(sourcePath, name);
		const version = (await this.#resolveCatalogVersion(pluginEntry, sourcePath)) ?? "0.0.0";
		const prefix = getCachedPluginPrefix(this.#opts.pluginsCacheDir, marketplace, name);
		const previousNames = await this.#ownedRuntimeNames(scope, existing ?? [], name, prefix, pluginId);
		await this.#assertRuntimePackageNameAvailable(scope, packageName, instReg, pluginId, previousNames);
		const logicalPath = getCachedPluginPath(this.#opts.pluginsCacheDir, marketplace, name, version);

		const otherScope = scope === "user" ? "project" : "user";
		const otherPath =
			otherScope === "project" ? this.#opts.projectInstalledRegistryPath : this.#opts.installedRegistryPath;
		const otherReg =
			otherPath && otherPath !== registryPath ? await readInstalledPluginsRegistry(otherPath) : undefined;
		this.#assertCachePathAvailable(logicalPath, pluginId, otherReg ? [instReg, otherReg] : [instReg]);
		if (otherReg && otherPath) {
			const installed = getInstalledPlugin(otherReg, pluginId) ?? [];
			const entries = upgradeOtherScope ? installed : installed.filter(entry => entry.version === version);
			if (entries.length > 0) {
				const sharedNames = await this.#ownedRuntimeNames(otherScope, entries, name, prefix, pluginId);
				await this.#assertRuntimePackageNameAvailable(otherScope, packageName, otherReg, pluginId, sharedNames);
				return {
					packageName,
					version,
					previousNames,
					shared: { scope: otherScope, registryPath: otherPath, previousNames: sharedNames },
				};
			}
		}
		return { packageName, version, previousNames };
	}

	installPlugin(
		name: string,
		marketplace: string,
		options?: { force?: boolean; scope?: "user" | "project" },
	): Promise<InstalledPluginEntry> {
		return this.#installPlugin(name, marketplace, options);
	}

	async #installPlugin(
		name: string,
		marketplace: string,
		options: { force?: boolean; scope?: "user" | "project" } | undefined,
		upgradeOtherScope = false,
	): Promise<InstalledPluginEntry> {
		const validation = await this.#validateInstall(name, marketplace, options);
		const { scope, registryPath, catalog, marketplaceClonePath, pluginEntry, pluginId } = validation;
		const { dir: sourcePath, tempCloneRoot } = await resolvePluginSource(pluginEntry, {
			marketplaceClonePath,
			catalogMetadata: catalog.metadata,
			tmpDir: os.tmpdir(),
		});

		let plan: InstallPublication;
		let cachePath: string;
		try {
			const instReg = await readInstalledPluginsRegistry(registryPath);
			const current = { ...validation, instReg, existing: getInstalledPlugin(instReg, pluginId) };
			plan = await this.#prepareInstallPublication(current, name, marketplace, sourcePath, upgradeOtherScope);
			cachePath = await cachePlugin(
				sourcePath,
				this.#opts.pluginsCacheDir,
				marketplace,
				name,
				plan.version,
				async staging => {
					await this.#writeEmbeddedLspConfig(pluginEntry, staging);
					await this.#writeEmbeddedDapConfig(pluginEntry, staging);
				},
			);
		} finally {
			if (tempCloneRoot) {
				await fs.rm(tempCloneRoot, { recursive: true, force: true }).catch(() => {});
			}
		}

		const { packageName, version, previousNames, shared } = plan;
		const prefix = getCachedPluginPrefix(this.#opts.pluginsCacheDir, marketplace, name);
		const now = new Date().toISOString();
		const current = await readInstalledPluginsRegistry(registryPath);
		const previousEntries = getInstalledPlugin(current, pluginId);
		const runtimeFirst = publishRuntimeBeforeRegistry(previousEntries, previousNames);
		if (scope === "project" || shared?.scope === "project") await this.#trackProjectRegistry();
		if (process.platform === "win32") {
			await this.#reserveRuntimeName(scope, packageName, version, pluginId, previousNames);
		}

		if (runtimeFirst) {
			const disabled = previousEntries?.some(entry => entry.enabled === false) ?? false;
			await this.#registerRuntimePlugin(
				scope,
				packageName,
				cachePath,
				version,
				disabled,
				previousNames,
				pluginId,
				prefix,
			);
		}
		const latest = runtimeFirst ? await readInstalledPluginsRegistry(registryPath) : current;
		const existing = getInstalledPlugin(latest, pluginId);
		const entryForScope = (
			targetScope: "user" | "project",
			previous: readonly InstalledPluginEntry[] | undefined,
		): InstalledPluginEntry => ({
			scope: targetScope,
			installPath: cachePath,
			version,
			installedAt: now,
			lastUpdated: now,
			...(previous?.some(entry => entry.enabled === false) ? { enabled: false } : {}),
		});
		const installedEntry = entryForScope(scope, existing);
		const base = existing ? removeInstalledPlugin(latest, pluginId) : latest;
		await writeInstalledPluginsRegistry(registryPath, addInstalledPlugin(base, pluginId, installedEntry));
		if (!runtimeFirst) {
			await this.#registerRuntimePlugin(
				scope,
				packageName,
				cachePath,
				version,
				installedEntry.enabled === false,
				previousNames,
				pluginId,
				prefix,
			);
		}
		// Retire only earlier versions after both scopes have switched.
		const retired: string[] = [];
		for (const entry of existing ?? []) {
			if (entry.version !== version) retired.push(entry.installPath);
		}

		if (shared) {
			const other = await readInstalledPluginsRegistry(shared.registryPath);
			const entries = getInstalledPlugin(other, pluginId) ?? [];
			const matching = upgradeOtherScope ? entries : entries.filter(entry => entry.version === version);
			if (matching.length > 0) {
				const registryFirst = !publishRuntimeBeforeRegistry(matching, shared.previousNames);
				const disabled = matching.some(entry => entry.enabled === false);
				if (process.platform === "win32") {
					await this.#reserveRuntimeName(shared.scope, packageName, version, pluginId, shared.previousNames);
				}
				if (!registryFirst) {
					await this.#registerRuntimePlugin(
						shared.scope,
						packageName,
						cachePath,
						version,
						disabled,
						shared.previousNames,
						pluginId,
						prefix,
					);
				}
				const currentOther = registryFirst ? other : await readInstalledPluginsRegistry(shared.registryPath);
				const currentEntries = getInstalledPlugin(currentOther, pluginId) ?? [];
				const stillInstalled = upgradeOtherScope
					? currentEntries.length > 0
					: currentEntries.some(entry => entry.version === version);
				if (stillInstalled) {
					if (upgradeOtherScope) {
						currentOther.plugins[pluginId] = [entryForScope(shared.scope, currentEntries)];
						for (const entry of currentEntries) {
							if (entry.version !== version && !retired.includes(entry.installPath)) {
								retired.push(entry.installPath);
							}
						}
					} else {
						currentOther.plugins[pluginId] = currentEntries.map(entry =>
							entry.version === version ? { ...entry, installPath: cachePath } : entry,
						);
					}
					await writeInstalledPluginsRegistry(shared.registryPath, currentOther);
					if (registryFirst) {
						await this.#registerRuntimePlugin(
							shared.scope,
							packageName,
							cachePath,
							version,
							disabled,
							shared.previousNames,
							pluginId,
							prefix,
						);
					}
				}
			}
		}

		this.#clearCache();
		// Running sessions can still hold their same-version path.
		if (retired.length > 0) await this.#removeUnreferencedCachePaths(retired);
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

		const {
			scope: targetScope,
			entries: targetEntries,
			registry: targetReg,
		} = await this.#resolveInstalledScope(pluginId, scope, "remove");
		const registryPath = this.#registryPath(targetScope);

		if (options?.dryRun) {
			return;
		}

		const prefix = getCachedPluginPrefix(this.#opts.pluginsCacheDir, parsed.marketplace, parsed.name);
		const packageNames = await this.#ownedRuntimeNames(targetScope, targetEntries, parsed.name, prefix, pluginId);
		const retired = targetEntries.map(entry => entry.installPath);
		for (const name of packageNames.keys()) {
			const target = await readRuntimeLink(this.#runtimePackagePath(targetScope, name));
			if (target !== undefined && getPublishedCacheVersion(prefix, target) !== undefined) {
				retired.push(target);
			}
		}
		await this.#removeRuntimePlugins(targetScope, packageNames, pluginId, prefix);
		const updatedReg = removeInstalledPlugin(targetReg, pluginId);
		await writeInstalledPluginsRegistry(registryPath, updatedReg);

		this.#clearCache();
		await this.#removeUnreferencedCachePaths(retired);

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
		const parsed = parsePluginId(pluginId);
		if (!parsed) throw new Error(`Invalid plugin ID format: "${pluginId}". Expected "name@marketplace".`);
		const {
			scope: targetScope,
			entries,
			registry: reg,
		} = await this.#resolveInstalledScope(pluginId, scope, "modify");
		const registryPath = this.#registryPath(targetScope);

		const prefix = getCachedPluginPrefix(this.#opts.pluginsCacheDir, parsed.marketplace, parsed.name);
		const config = await this.#loadRuntimeConfig(targetScope);
		const owned = await this.#ownedRuntimeNames(targetScope, entries, parsed.name, prefix, pluginId, config);
		const linked: { name: string; target: string; version: string }[] = [];
		for (const [name, registered] of owned) {
			const target = await readRuntimeLink(this.#runtimePackagePath(targetScope, name));
			if (target === undefined) continue;
			const version = runtimeTargetVersion(prefix, target, registered);
			if (version !== undefined && (await lstatIfPresent(target))?.isDirectory()) {
				linked.push({ name, target, version });
			}
		}
		const active = linked.filter(candidate => config.plugins[candidate.name]?.enabled === true);
		let selected = active.length === 1 ? active[0] : undefined;
		if (!selected && linked.length > 0) {
			for (const entry of entries) {
				const target = path.resolve(entry.installPath);
				const matches = linked.filter(candidate => candidate.target === target);
				if (matches.length === 0) continue;
				const name = await this.#resolvePluginPackageName(target, parsed.name);
				selected =
					matches.find(candidate => candidate.name === name) ?? (matches.length === 1 ? matches[0] : undefined);
				if (selected) break;
			}
			if (!selected && linked.length === 1) selected = linked[0];
		}

		// Remember the verified selection before clearing its last enabled flag.
		const updated = entries.map(entry => ({ ...entry, enabled }));
		if (selected) {
			const { target, version } = selected;
			const index = updated.findIndex(entry => path.resolve(entry.installPath) === target);
			if (index < 0) {
				updated[0] = { ...updated[0], installPath: target, version };
			} else if (index > 0) {
				updated.unshift(updated.splice(index, 1)[0]);
			}
		}
		await writeInstalledPluginsRegistry(registryPath, {
			...reg,
			plugins: { ...reg.plugins, [pluginId]: updated },
		});

		let changed = false;
		for (const [name, registered] of owned) {
			if (registered && !linked.some(candidate => candidate.name === name)) continue;
			const state = config.plugins[name];
			const runtimeEnabled = enabled && selected?.name === name;
			if (!state || (state.enabled === runtimeEnabled && state.marketplaceId === pluginId)) continue;
			config.plugins[name] = { ...state, enabled: runtimeEnabled, marketplaceId: pluginId };
			changed = true;
		}
		if (changed) await this.#writeRuntimeConfig(targetScope, config);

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
		const { name, marketplace, scopes } = await this.#resolveUpgradeScopes(pluginId, scope, { across: false });
		return this.installPlugin(name, marketplace, { force: true, scope: scopes[0] });
	}

	// Upgrade a plugin across all scopes where it is installed.
	// Returns one entry per installed scope in project-first order.
	async upgradePluginAcrossScopes(pluginId: string): Promise<InstalledPluginEntry[]> {
		const { name, marketplace, scopes } = await this.#resolveUpgradeScopes(pluginId, undefined, { across: true });
		await this.#installPlugin(name, marketplace, { force: true, scope: scopes[0] }, scopes.length > 1);
		const { projectEntries, userEntries } = await this.#findInBothRegistries(pluginId);
		return scopes.map(scope => {
			const entry = (scope === "project" ? projectEntries : userEntries)?.[0];
			if (!entry) throw new Error(`Plugin "${pluginId}" is not installed in ${scope} scope`);
			return entry;
		});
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

	/** Compare logical keys; a physical generation does not hide a cache-key collision. */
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
		scope: "user" | "project",
		packageName: string,
		registry: InstalledPluginsRegistry,
		pluginId: string,
		targetScopeOwnNames: OwnedRuntimeNames,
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

		for (const dependency of await this.#readRuntimeDependencyNames(scope)) {
			if (dependency.toLowerCase() === key) {
				throw new Error(`Runtime package name "${packageName}" conflicts with installed package "${dependency}"`);
			}
		}
		const config = await this.#loadRuntimeConfig(scope);
		for (const name of Object.keys(config.plugins)) {
			if (name.toLowerCase() === key && !targetScopeOwnNames.has(name)) {
				throw new Error(`Runtime package name "${packageName}" conflicts with installed package "${name}"`);
			}
		}
		if (!targetScopeOwnNames.has(packageName)) {
			const target = await lstatIfPresent(this.#runtimePackagePath(scope, packageName));
			if (!target) return;
			for (const ownedName of targetScopeOwnNames.keys()) {
				if (
					ownedName.toLowerCase() === key &&
					sameFile(target, await lstatIfPresent(this.#runtimePackagePath(scope, ownedName)))
				) {
					return;
				}
			}
			throw new Error(`Runtime package name "${packageName}" conflicts with installed package "${packageName}"`);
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

	async #ownedRuntimeNames(
		scope: "user" | "project",
		entries: readonly InstalledPluginEntry[],
		fallbackName: string,
		prefix: string,
		pluginId: string,
		config?: PluginRuntimeConfig,
	): Promise<OwnedRuntimeNames> {
		config ??= await this.#loadRuntimeConfig(scope);
		const owned = new Map<string, RegisteredRuntimeTarget | undefined>();
		for (const [name, state] of Object.entries(config.plugins)) {
			if (
				state.marketplaceId !== pluginId ||
				name.length > MAX_RUNTIME_PACKAGE_NAME_LENGTH ||
				!RUNTIME_PACKAGE_NAME_RE.test(name)
			) {
				continue;
			}
			const linkPath = this.#runtimePackagePath(scope, name);
			const target = await readRuntimeLink(linkPath);
			if (
				target === undefined
					? !(await lstatIfPresent(linkPath))
					: getPublishedCacheVersion(prefix, target) !== undefined &&
						!(await this.#linkHasForeignOwner(scope, name, pluginId, config))
			) {
				owned.set(name, undefined);
			}
		}
		// Legacy links and links into another profile's cache require the exact installed entry
		// in this scope. That evidence grants runtime ownership, not permission to delete its target.
		for (const entry of entries) {
			const name = await this.#resolvePluginPackageName(entry.installPath, fallbackName);
			const owner = config.plugins[name]?.marketplaceId;
			if ((owner !== undefined && owner !== pluginId) || owned.has(name)) continue;
			const target = await readRuntimeLink(this.#runtimePackagePath(scope, name));
			if (target !== path.resolve(entry.installPath)) continue;
			const inProfile = getPublishedCacheVersion(prefix, target) !== undefined;
			const registeredProject =
				scope === "project" &&
				entry.scope === scope &&
				path.isAbsolute(entry.installPath) &&
				isValidVersionForCache(entry.version);
			if ((inProfile || registeredProject) && !(await this.#linkHasForeignOwner(scope, name, pluginId, config))) {
				owned.set(name, inProfile ? undefined : { target, version: entry.version });
			}
		}
		return owned;
	}

	/** A foreign spelling only owns this name if both names open the very same link. */
	async #linkHasForeignOwner(
		scope: "user" | "project",
		name: string,
		pluginId: string,
		config: PluginRuntimeConfig,
	): Promise<boolean> {
		const key = name.toLowerCase();
		for (const [alias, state] of Object.entries(config.plugins)) {
			if (
				alias !== name &&
				alias.toLowerCase() === key &&
				state.marketplaceId !== undefined &&
				state.marketplaceId !== pluginId &&
				(await samePluginDirectoryLink(
					this.#runtimePackagePath(scope, name),
					this.#runtimePackagePath(scope, alias),
				))
			) {
				return true;
			}
		}
		return false;
	}

	async #reserveRuntimeName(
		scope: "user" | "project",
		packageName: string,
		version: string,
		pluginId: string,
		previousNames: OwnedRuntimeNames,
	): Promise<void> {
		const config = await this.#loadRuntimeConfig(scope);
		const names = new Set(previousNames.keys());
		names.add(packageName);
		let changed = false;
		for (const name of names) {
			const state = config.plugins[name];
			if (state?.marketplaceId === pluginId) continue;
			if (state?.marketplaceId !== undefined) {
				throw new Error(`Runtime package name "${name}" conflicts with installed package "${name}"`);
			}
			config.plugins[name] = {
				...(state ?? { version, enabledFeatures: null, enabled: name !== packageName && previousNames.has(name) }),
				marketplaceId: pluginId,
			};
			changed = true;
		}
		if (changed) await this.#writeRuntimeConfig(scope, config);
	}

	async #registerRuntimePlugin(
		scope: "user" | "project",
		packageName: string,
		cachePath: string,
		version: string,
		wasDisabled: boolean,
		previousNames: OwnedRuntimeNames,
		pluginId: string,
		prefix: string,
	): Promise<void> {
		const linkPath = this.#runtimePackagePath(scope, packageName);
		await fs.mkdir(path.dirname(linkPath), { recursive: true });
		const old = await lstatIfPresent(linkPath);
		// A first install has no old link to keep selected. Select its key before exposing the
		// link, so a stopped first install cannot leave a live link with a disabled reservation.
		const selectBeforeLink =
			old === undefined &&
			(previousNames.size === 0 || (previousNames.size === 1 && previousNames.has(packageName)));
		const select = async () => {
			const config = await this.#loadRuntimeConfig(scope);
			const previous = config.plugins[packageName];
			let carry: typeof previous | undefined;
			let carrySettings: PluginRuntimeConfig["settings"][string] | undefined;
			let enabled = previous?.enabled === true;
			for (const name of previousNames.keys()) {
				if (name === packageName) continue;
				const state = config.plugins[name];
				if (state?.marketplaceId !== pluginId) continue;
				if (!carry || (!carry.enabled && state.enabled)) {
					carry = state;
					carrySettings = config.settings[name];
				}
				enabled ||= state.enabled;
				config.plugins[name] = { ...state, enabled: false };
			}
			config.plugins[packageName] = {
				version,
				enabledFeatures: previous?.enabledFeatures ?? carry?.enabledFeatures ?? null,
				enabled: !wasDisabled && (enabled || selectBeforeLink),
				marketplaceId: pluginId,
			};
			if (config.settings[packageName] === undefined && carrySettings !== undefined) {
				config.settings[packageName] = carrySettings;
			}
			await this.#writeRuntimeConfig(scope, config);
		};
		await publishPluginDirectoryLink(cachePath, linkPath, old !== undefined && !old.isSymbolicLink(), async () => {
			const registered = previousNames.get(packageName);
			if (registered) {
				const config = await this.#loadRuntimeConfig(scope);
				const owner = config.plugins[packageName]?.marketplaceId;
				if (
					(owner !== undefined && owner !== pluginId) ||
					(await readRuntimeLink(linkPath)) !== registered.target ||
					(await this.#linkHasForeignOwner(scope, packageName, pluginId, config))
				) {
					throw new Error(`Runtime link "${packageName}" no longer points to its registered project install`);
				}
			}
			if (process.platform !== "win32") {
				await this.#reserveRuntimeName(scope, packageName, version, pluginId, previousNames);
			}
			if (selectBeforeLink) await select();
		});
		if (!selectBeforeLink) await select();
		await this.#detachRuntimeNames(scope, previousNames, pluginId, prefix, packageName);
	}

	async #removeRuntimePlugins(
		scope: "user" | "project",
		names: OwnedRuntimeNames,
		pluginId: string,
		prefix: string,
	): Promise<void> {
		if (names.size === 0) return;
		const config = await this.#loadRuntimeConfig(scope);
		for (const [name, registered] of names) {
			const state = config.plugins[name];
			if (!state || registered) {
				const target = await readRuntimeLink(this.#runtimePackagePath(scope, name));
				const version = target === undefined ? undefined : runtimeTargetVersion(prefix, target, registered);
				if (version === undefined) continue;
				if (state?.marketplaceId !== undefined && state.marketplaceId !== pluginId) continue;
				config.plugins[name] = {
					version,
					enabledFeatures: state?.enabledFeatures ?? null,
					enabled: false,
					marketplaceId: pluginId,
				};
			} else if (state.marketplaceId === undefined || state.marketplaceId === pluginId) {
				config.plugins[name] = { ...state, enabled: false, marketplaceId: pluginId };
			}
		}
		await this.#writeRuntimeConfig(scope, config);
		await this.#detachRuntimeNames(scope, names, pluginId, prefix);
	}

	async #detachRuntimeNames(
		scope: "user" | "project",
		names: OwnedRuntimeNames,
		pluginId: string,
		prefix: string,
		keep?: string,
	): Promise<void> {
		if (names.size === 0 || (keep !== undefined && names.size === 1 && names.has(keep))) return;
		const config = await this.#loadRuntimeConfig(scope);
		const live = keep === undefined ? undefined : await lstatIfPresent(this.#runtimePackagePath(scope, keep));
		let changed = false;
		for (const [name, registered] of names) {
			if (name === keep) continue;
			const state = config.plugins[name];
			if (state?.marketplaceId !== pluginId || state.enabled) continue;
			const filePath = this.#runtimePackagePath(scope, name);
			const old = await lstatIfPresent(filePath);
			if (old && !sameFile(live, old) && !(await this.#linkHasForeignOwner(scope, name, pluginId, config))) {
				const target = await readRuntimeLink(filePath);
				if (target === undefined || runtimeTargetVersion(prefix, target, registered) === undefined) continue;
				await fs.rm(filePath, { recursive: true, force: true });
			}
			// Keep ownership until detachment. A case-only name can share the surviving link.
			delete config.plugins[name];
			delete config.settings[name];
			changed = true;
		}
		if (changed) await this.#writeRuntimeConfig(scope, config);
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

	/** Records the cwd project registry in the user-level index so cache cleanup run elsewhere sees its installs. */
	async #trackProjectRegistry(): Promise<void> {
		const indexPath = getProjectRegistriesIndexPath(this.#opts.installedRegistryPath);
		const registryPath = path.resolve(this.#registryPath("project"));
		const indexed = await readProjectRegistriesIndex(indexPath);
		if (!indexed.includes(registryPath)) {
			await writeProjectRegistriesIndex(indexPath, [...indexed, registryPath]);
		}
	}

	/** Collect runtime links as well as registry entries before deleting a named old copy. */
	async #collectRuntimeCacheReferences(
		registryPath: string,
		cacheDir: string,
		referenced: Set<string>,
	): Promise<boolean> {
		const root = path.dirname(registryPath);
		let config: PluginRuntimeConfig;
		try {
			config = normalizePluginRuntimeConfig(await Bun.file(path.join(root, "omp-plugins.lock.json")).json());
		} catch (error) {
			if (isEnoent(error)) return false;
			throw error;
		}
		const modules = path.resolve(root, "node_modules");
		let found = false;
		for (const name of Object.keys(config.plugins)) {
			const relativeName = path.relative(modules, path.resolve(modules, name));
			if (
				!relativeName ||
				relativeName === ".." ||
				relativeName.startsWith(`..${path.sep}`) ||
				path.isAbsolute(relativeName)
			) {
				continue;
			}
			const link = await readRuntimeLink(path.join(modules, relativeName));
			if (link === undefined) continue;
			try {
				const target = await fs.realpath(link);
				const relative = path.relative(cacheDir, target);
				if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
					continue;
				}
				// A local link can name a package or subdirectory inside the candidate cache copy.
				referenced.add(path.join(cacheDir, relative.split(path.sep, 1)[0]));
				found = true;
			} catch (error) {
				if (!isEnoent(error)) throw error;
			}
		}
		return found;
	}

	/** Delete only the named cache directories that no installed registry or runtime link still references. */
	async #removeUnreferencedCachePaths(candidates: readonly string[]): Promise<void> {
		if (candidates.length === 0) return;
		const cacheDir = await fs.realpath(this.#opts.pluginsCacheDir).catch(error => {
			if (isEnoent(error)) return undefined;
			throw error;
		});
		if (cacheDir === undefined) return;
		const indexPath = getProjectRegistriesIndexPath(this.#opts.installedRegistryPath);
		const indexed = await readProjectRegistriesIndex(indexPath);
		const projectPaths = new Set(indexed);
		if (this.#opts.projectInstalledRegistryPath) {
			projectPaths.add(path.resolve(this.#opts.projectInstalledRegistryPath));
		}
		projectPaths.delete(path.resolve(this.#opts.installedRegistryPath));

		const registries = [await readInstalledPluginsRegistry(this.#opts.installedRegistryPath)];
		const live: string[] = [];
		let unreadable = false;
		const runtimeReferences = new Set<string>();
		try {
			await this.#collectRuntimeCacheReferences(this.#opts.installedRegistryPath, cacheDir, runtimeReferences);
		} catch (error) {
			logger.warn("Unreadable user plugin runtime; keeping cached plugins", { error: String(error) });
			return;
		}
		for (const registryPath of projectPaths) {
			try {
				const reg = await readInstalledPluginsRegistry(registryPath);
				const hasRuntime = await this.#collectRuntimeCacheReferences(registryPath, cacheDir, runtimeReferences);
				if (Object.keys(reg.plugins).length > 0) registries.push(reg);
				else if (!hasRuntime) continue;
			} catch (err) {
				logger.warn("Unreadable project plugin registry; keeping cached plugins", {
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
		if (unreadable) return;

		const referenced = collectReferencedPaths(...registries);
		for (const candidate of candidates) {
			if (referenced.has(candidate) || runtimeReferences.has(path.resolve(candidate))) continue;
			if (!(await lstatIfPresent(candidate))?.isDirectory()) continue;
			let realPath: string;
			try {
				realPath = await fs.realpath(candidate);
			} catch (error) {
				if (isEnoent(error)) continue;
				throw error;
			}
			if (path.dirname(realPath) === cacheDir && !runtimeReferences.has(realPath)) {
				await fs.rm(candidate, { recursive: true, force: true });
			}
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
