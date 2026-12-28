import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	getPluginsDir,
	getPluginsLockfile,
	getPluginsNodeModules,
	getPluginsPackageJson,
	getProjectDir,
	getProjectPluginOverridesPath,
	isEnoent,
	logger,
	normalizePathForComparison,
} from "@oh-my-pi/pi-utils";
import { JSONC } from "bun";
import { clearPluginRootsAndCaches, resolveActiveProjectRegistryPath } from "../../discovery/helpers";
import { loadExtensions } from "../extensions/loader";
import { runBunCli } from "./bun-cli";
import { refreshBunGitCache } from "./bun-git-cache";
import { linkPluginDirectory, publishPluginDirectoryLink, readPluginDirectoryLink } from "./directory-link";
import { type GitSource, parseGitUrl } from "./git-url";
import { resolvePluginManifestEntries } from "./loader";
import { DEPENDENCY_INSTALL_ARGS, logicalCachePath, readDeclaredDependencies } from "./marketplace/cache";
import { assertRuntimePackageName, MarketplaceManager } from "./marketplace/manager";
import {
	getInstalledPluginsRegistryPath,
	getMarketplacesCacheDir,
	getMarketplacesRegistryPath,
	getPluginsCacheDir,
	readInstalledPluginsRegistry,
} from "./marketplace/registry";
import { parsePluginId } from "./marketplace/types";
import { extractPackageName, parsePluginSpec } from "./parser";
import { normalizePluginRuntimeConfig, writePluginRuntimeConfig } from "./runtime-config";
import type {
	DoctorCheck,
	DoctorOptions,
	InstalledPlugin,
	InstallOptions,
	PluginManifest,
	PluginRuntimeConfig,
	PluginSettingSchema,
	ProjectPluginOverrides,
} from "./types";

// =============================================================================
// Validation
// =============================================================================

/** Valid npm package name pattern (scoped and unscoped, with optional version) */
const VALID_PACKAGE_NAME = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(@[a-z0-9-._^~>=<]+)?$/i;

/** Characters that are never valid in any plugin install spec — git or npm. */
const SHELL_METACHARS = /[;&|`$(){}<>\\\n\r\t]/;

/**
 * Validate package name to prevent command injection. npm specs only — git
 * specs (`github:user/repo`, `https://github.com/...`, ...) MUST go through
 * {@link validateGitSpec} instead because they contain characters npm rejects
 * (`:`, `/`, `#`, `+`, `@` in non-version positions).
 */
function validatePackageName(name: string): void {
	// Remove version specifier for validation
	const baseName = extractPackageName(name);
	if (!VALID_PACKAGE_NAME.test(baseName)) {
		throw new Error(`Invalid package name: ${name}`);
	}
	// Extra safety: no shell metacharacters
	if (/[;&|`$(){}[\]<>\\]/.test(name)) {
		throw new Error(`Invalid characters in package name: ${name}`);
	}
}

/**
 * Validate a git install spec — accepts `:`, `/`, `#`, `+`, `.`, `-`, `_`,
 * `~`, `@` (which would all fail {@link validatePackageName}) but rejects
 * shell metacharacters so the spec stays safe when forwarded to bun install.
 * `Bun.spawn` does not invoke a shell, but defense-in-depth keeps things
 * obvious for future readers.
 */
function validateGitSpec(spec: string): void {
	if (SHELL_METACHARS.test(spec)) {
		throw new Error(`Invalid characters in plugin source: ${spec}`);
	}
}

function gitInstallSpec(original: string, source: GitSource): string {
	const withRef = !source.ref || source.repo.includes("#") ? source.repo : `${source.repo}#${source.ref}`;
	// bun accepts GitHub shorthands and URLs verbatim, but reads pi's `git:`
	// prefix as a host named "git"; only that form takes the parsed URL.
	if (source.host === "github.com") return /^git:(?!\/\/)/i.test(original) ? withRef : original;
	if (/^(https?|ssh):\/\//i.test(withRef) && !/^git\+/i.test(withRef)) {
		// bun auto-detects git only for GitHub-hosted URLs — prefix `git+` so any
		// git host is cloned via git instead of being misread as an npm tarball
		// (e.g. private CodeHub instances).
		//
		// Inline userinfo credentials (`https://user:token@host/...`) are
		// deliberately not forwarded: `bun install` persists the spec verbatim
		// into plugins/package.json and bun.lock, and a long-lived repository
		// token must not land in those user files. Private repos authenticate
		// via SSH, a git credential helper, or .netrc instead.
		return `git+${withRef}`;
	}
	return withRef;
}

function findGitPackageName(source: GitSource, deps: Record<string, string>): string | undefined {
	for (const [key, value] of Object.entries(deps)) {
		if (typeof value !== "string") {
			continue;
		}
		const installedSource = parseGitUrl(value);
		if (installedSource && installedSource.host === source.host && installedSource.path === source.path) {
			return key;
		}
	}
	return undefined;
}

/**
 * Read a plugin's resolved identity from `plugins/bun.lock` — e.g.
 * `ida-mcp@github:HexRaysSA/ida-mcp#<commit>` for git sources, `foo@1.2.3` for
 * npm. Returns `undefined` when the lockfile or the entry is missing.
 */
async function readBunLockResolution(name: string): Promise<string | undefined> {
	let text: string;
	try {
		text = await Bun.file(path.join(getPluginsDir(), "bun.lock")).text();
	} catch (err) {
		if (isEnoent(err)) return undefined;
		throw err;
	}
	const lock = JSONC.parse(text) as { packages?: Record<string, unknown> } | null;
	const entry = lock?.packages?.[name];
	return Array.isArray(entry) && typeof entry[0] === "string" ? entry[0] : undefined;
}

/**
 * Pre-install state of `node_modules/<name>`, restored by rollback. A linked
 * package (`omp plugin link`) is kept as its link target: copying the link
 * would recreate an ordinary symlink, which EPERMs on Windows outside
 * developer mode, while `bun install` replaces the link without writing
 * through it.
 */
type PluginPackageSnapshot =
	| { readonly kind: "link"; readonly actualName: string; readonly packagePath: string; readonly target: string }
	| {
			readonly kind: "copy";
			readonly actualName: string;
			readonly packagePath: string;
			readonly backupRoot: string;
			readonly backupPath: string;
	  };

interface MarketplaceTarget {
	pluginId: string;
	installPath: string;
	version: string;
}

interface RuntimePackageJson {
	name?: unknown;
	version: string;
	omp?: PluginManifest;
	pi?: PluginManifest;
}

/** The plugins dir `bun.lock` before a change, or null when absent: a failed install restores or removes it. */
async function readPluginsBunLock(): Promise<string | null> {
	try {
		return await Bun.file(path.join(getPluginsDir(), "bun.lock")).text();
	} catch (err) {
		if (!isEnoent(err)) throw err;
		return null;
	}
}

// =============================================================================
// Plugin Manager
// =============================================================================

export class PluginManager {
	#runtimeConfig: PluginRuntimeConfig | null = null;
	#cwd: string;

	constructor(cwd: string = getProjectDir()) {
		this.#cwd = cwd;
	}

	// ==========================================================================
	// Runtime Config Management
	// ==========================================================================

	async #readRuntimeConfigAt(lockPath: string): Promise<PluginRuntimeConfig> {
		try {
			return normalizePluginRuntimeConfig(await Bun.file(lockPath).json());
		} catch (err) {
			if (isEnoent(err)) return normalizePluginRuntimeConfig({});
			logger.warn("Failed to load plugin runtime config", { path: lockPath, error: String(err) });
			return normalizePluginRuntimeConfig({});
		}
	}

	async #loadRuntimeConfig(): Promise<PluginRuntimeConfig> {
		return this.#readRuntimeConfigAt(getPluginsLockfile());
	}

	async #ensureConfigLoaded(): Promise<PluginRuntimeConfig> {
		if (!this.#runtimeConfig) {
			this.#runtimeConfig = await this.#loadRuntimeConfig();
		}
		return this.#runtimeConfig;
	}

	async #saveRuntimeConfig(): Promise<void> {
		const config = await this.#ensureConfigLoaded();
		await writePluginRuntimeConfig(getPluginsLockfile(), config);
	}

	async #loadProjectOverrides(): Promise<ProjectPluginOverrides> {
		const overridesPath = getProjectPluginOverridesPath(this.#cwd);
		try {
			return await Bun.file(overridesPath).json();
		} catch (err) {
			if (isEnoent(err)) return {};
			logger.warn("Failed to load project plugin overrides", { path: overridesPath, error: String(err) });
			return {};
		}
	}

	// ==========================================================================
	// Directory Management
	// ==========================================================================

	async #ensurePluginsDir(): Promise<void> {
		await fs.promises.mkdir(getPluginsDir(), { recursive: true });
		await fs.promises.mkdir(getPluginsNodeModules(), { recursive: true });
	}

	async #ensurePackageJson(): Promise<void> {
		const pkgJsonPath = getPluginsPackageJson();
		try {
			await Bun.file(pkgJsonPath).json();
		} catch (err) {
			if (isEnoent(err)) {
				await Bun.write(
					pkgJsonPath,
					JSON.stringify(
						{
							name: "omp-plugins",
							private: true,
							dependencies: {},
						},
						null,
						2,
					),
				);
				return;
			}
			throw err;
		}
	}

	/**
	 * Read the `dependencies` map from `plugins/package.json`. Returns an empty
	 * object when the file does not exist yet so callers can diff `before`
	 * against `after` to discover the package bun just installed under its
	 * real name (git specs do not encode the package name in the spec itself).
	 */
	async #readDeps(pkgJsonPath: string): Promise<Record<string, string>> {
		try {
			const json = await Bun.file(pkgJsonPath).json();
			return (json.dependencies as Record<string, string>) ?? {};
		} catch (err) {
			if (isEnoent(err)) return {};
			throw err;
		}
	}

	async #removeDependencyEntries(pkgJsonPath: string, names: readonly string[]): Promise<void> {
		const pkgJson: { dependencies?: Record<string, string>; [key: string]: unknown } =
			await Bun.file(pkgJsonPath).json();
		if (!pkgJson.dependencies) {
			return;
		}
		let changed = false;
		for (const name of names) {
			if (name in pkgJson.dependencies) {
				delete pkgJson.dependencies[name];
				changed = true;
			}
		}
		if (changed) {
			await Bun.write(pkgJsonPath, JSON.stringify(pkgJson, null, 2));
		}
	}

	#collectInstalledNames(deps: Record<string, string>, config: PluginRuntimeConfig): Set<string> {
		const installedNames = new Set<string>();
		for (const name of Object.keys(deps)) {
			installedNames.add(name);
		}
		for (const name of Object.keys(config.plugins)) {
			installedNames.add(name);
		}
		return installedNames;
	}
	async #resolvePlugin(
		fallbackName: string,
		pluginPath: string,
		config: PluginRuntimeConfig,
		projectOverrides: ProjectPluginOverrides,
	): Promise<InstalledPlugin | undefined> {
		let pluginPkg: RuntimePackageJson;
		try {
			pluginPkg = await Bun.file(path.join(pluginPath, "package.json")).json();
		} catch (err) {
			if (isEnoent(err)) return undefined;
			throw err;
		}

		const name = typeof pluginPkg.name === "string" && pluginPkg.name.length > 0 ? pluginPkg.name : fallbackName;
		const manifest: PluginManifest = pluginPkg.omp || pluginPkg.pi || { version: pluginPkg.version };
		manifest.version = pluginPkg.version;
		const runtimeState = config.plugins[name] || {
			version: pluginPkg.version,
			enabledFeatures: null,
			enabled: true,
		};
		const isDisabledInProject = projectOverrides.disabled?.includes(name) ?? false;

		return {
			name,
			version: pluginPkg.version,
			path: pluginPath,
			manifest,
			enabledFeatures: projectOverrides.features?.[name] ?? runtimeState.enabledFeatures,
			enabled: runtimeState.enabled && !isDisabledInProject,
		};
	}
	async #collectMarketplaceTargets() {
		const registry = await readInstalledPluginsRegistry(getInstalledPluginsRegistryPath());
		const byName = new Map<string, MarketplaceTarget[]>();
		const paths = new Set<string>();
		const unresolved = new Set<string>();
		// Installs without a manifest name link under the catalog name, but a cache that lost its
		// name may also belong to a differently named lock entry.
		const catalogNamed = new Set<string>();
		await Promise.all(
			Object.entries(registry.plugins).flatMap(([pluginId, entries]) =>
				entries.map(async entry => {
					// Legacy registries written before `scope` was added omit the field;
					// `listClaudePluginRoots` treats those as user-scoped, so do the same.
					if ((entry.scope ?? "user") !== "user") return;
					const packageJsonPath = path.join(entry.installPath, "package.json");
					const parsedId = parsePluginId(pluginId);
					let packageName = parsedId?.name ?? pluginId;
					try {
						const pkg: RuntimePackageJson = await Bun.file(packageJsonPath).json();
						if (typeof pkg.name === "string" && pkg.name.length > 0) {
							packageName = pkg.name;
						} else catalogNamed.add(pluginId);
					} catch (err) {
						if (isEnoent(err)) catalogNamed.add(pluginId);
						else {
							unresolved.add(pluginId);
							logger.debug("Failed to inspect marketplace plugin package path", {
								path: entry.installPath,
								error: String(err),
							});
						}
					}

					const target: MarketplaceTarget = { pluginId, installPath: entry.installPath, version: entry.version };
					paths.add(logicalCachePath(entry.installPath));
					const targets = byName.get(packageName);
					if (targets) targets.push(target);
					else byName.set(packageName, [target]);
					try {
						await fs.promises.stat(entry.installPath);
					} catch (err) {
						if (!isEnoent(err)) throw err;
						unresolved.add(pluginId);
						return;
					}
				}),
			),
		);
		return { byName, paths, unresolved, catalogNamed };
	}

	// The package name in the manifest can already have changed while an old runtime name still links to this key.
	async #isMarketplaceRuntimeLink(
		name: string,
		deps: Record<string, string>,
		targets: ReadonlySet<string>,
		pluginPath: string,
	): Promise<boolean> {
		if (name in deps) return false;
		const target = await readPluginDirectoryLink(pluginPath);
		return typeof target === "string" && targets.has(logicalCachePath(target));
	}

	async #snapshotInstalledPackage(actualName: string | undefined): Promise<PluginPackageSnapshot | null> {
		if (!actualName) {
			return null;
		}
		const packagePath = path.join(getPluginsNodeModules(), actualName);
		let stat: fs.Stats;
		try {
			stat = await fs.promises.lstat(packagePath);
		} catch (err) {
			if (isEnoent(err)) {
				return null;
			}
			throw err;
		}
		if (stat.isSymbolicLink()) {
			// Junctions need an absolute target; resolve a relative symlink against its directory.
			const target = path.resolve(path.dirname(packagePath), await fs.promises.readlink(packagePath));
			return { kind: "link", actualName, packagePath, target };
		}

		const backupRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-plugin-backup-"));
		const backupPath = path.join(backupRoot, "package");
		try {
			await fs.promises.cp(packagePath, backupPath, { recursive: true, verbatimSymlinks: true });
		} catch (err) {
			await fs.promises.rm(backupRoot, { recursive: true, force: true });
			throw err;
		}
		return { kind: "copy", actualName, packagePath, backupRoot, backupPath };
	}

	async #cleanupSnapshot(snapshot: PluginPackageSnapshot | null): Promise<void> {
		if (snapshot?.kind !== "copy") {
			return;
		}
		try {
			await fs.promises.rm(snapshot.backupRoot, { recursive: true, force: true });
		} catch (err) {
			logger.warn("Failed to remove plugin install backup", { plugin: snapshot.actualName, error: String(err) });
		}
	}

	async #rollbackFailedInstall(
		actualName: string | undefined,
		packageJsonBefore: string,
		bunLockBefore: string | null,
		snapshot: PluginPackageSnapshot | null,
	): Promise<void> {
		await Bun.write(getPluginsPackageJson(), packageJsonBefore);

		// Restore (or remove) bun's lockfile. Without this, a `bun install` +
		// `bun update` pair that successfully rewrote `bun.lock` would leave the
		// rejected commit pinned even when validation rolls everything else back.
		const bunLockPath = path.join(getPluginsDir(), "bun.lock");
		if (bunLockBefore === null) {
			await fs.promises.rm(bunLockPath, { force: true });
		} else {
			await Bun.write(bunLockPath, bunLockBefore);
		}

		// `actualName` may be undefined when the install failed before the dep
		// key was resolved — package.json + bun.lock restoration above is the
		// complete rollback in that case.
		if (!actualName) {
			return;
		}
		const packagePath = path.join(getPluginsNodeModules(), actualName);
		await fs.promises.rm(packagePath, { recursive: true, force: true });
		if (!snapshot) {
			return;
		}
		await fs.promises.mkdir(path.dirname(snapshot.packagePath), { recursive: true });
		if (snapshot.kind === "link") {
			await linkPluginDirectory(snapshot.target, snapshot.packagePath);
		} else {
			await fs.promises.cp(snapshot.backupPath, snapshot.packagePath, { recursive: true, verbatimSymlinks: true });
		}
	}

	/**
	 * Declared extension entries that are missing on disk or, with `load`, fail to import or
	 * initialize the way session startup loads them. `load` runs the plugin's code.
	 */
	async #collectExtensionFailures(
		plugin: InstalledPlugin,
		options: { load: boolean },
	): Promise<Array<{ entry: string; message: string }>> {
		const failures: Array<{ entry: string; message: string }> = [];
		const entryByPath = new Map<string, string>();
		for (const { entry, resolvedPath } of resolvePluginManifestEntries(plugin, "extensions")) {
			if (resolvedPath === null) {
				failures.push({ entry, message: `Extension entry "${entry}" not found` });
			} else {
				entryByPath.set(resolvedPath, entry);
			}
		}

		if (options.load && entryByPath.size > 0) {
			const { errors } = await loadExtensions([...entryByPath.keys()], this.#cwd);
			for (const { path: failedPath, error } of errors) {
				failures.push({ entry: entryByPath.get(failedPath) ?? failedPath, message: `${failedPath}: ${error}` });
			}
		}
		return failures;
	}

	async #validateInstalledExtensions(plugin: InstalledPlugin): Promise<void> {
		const failures = await this.#collectExtensionFailures(plugin, { load: true });
		if (failures.length > 0) {
			const messages = failures.map(failure => failure.message);
			throw new Error(`Plugin ${plugin.name} extension validation failed:\n${messages.join("\n")}`);
		}
	}

	// ==========================================================================
	// Install / Uninstall
	// ==========================================================================

	/**
	 * Install a plugin with optional feature selection.
	 *
	 * Accepts:
	 * - npm specs: `pkg`, `pkg@1.2.3`, `@scope/pkg`, `pkg[features]`
	 * - namespaced git shorthand: `github:user/repo[#ref]`, `gitlab:`, `bitbucket:`,
	 *   `codeberg:`, `sourcehut:`/`srht:`
	 * - pi-style git shorthand: `git:github.com/user/repo`, `git:git@github.com:user/repo`
	 * - full git URLs: `https://github.com/user/repo`, `git@github.com:user/repo`,
	 *   `ssh://…`, `git+https://…`
	 *
	 * For git specs the package name is not knowable from the spec, so the
	 * installer diffs `plugins/package.json` `dependencies` before and after
	 * to find the newly added key.
	 *
	 * @param specString - Package specifier with optional features: "pkg", "pkg[feat]", "pkg[*]", "pkg[]"
	 * @param options - Install options
	 * @returns Installed plugin metadata
	 */
	async install(specString: string, options: InstallOptions = {}): Promise<InstalledPlugin> {
		const spec = parsePluginSpec(specString);
		const gitSource = parseGitUrl(spec.packageName);
		if (gitSource) {
			validateGitSpec(spec.packageName);
		} else {
			validatePackageName(spec.packageName);
		}

		if (options.dryRun) {
			return {
				name: spec.packageName,
				version: "0.0.0-dryrun",
				path: "",
				manifest: { version: "0.0.0-dryrun" },
				enabledFeatures: spec.features === "*" ? null : (spec.features as string[] | null),
				enabled: true,
			};
		}

		await this.#ensurePackageJson();

		const pkgJsonPath = getPluginsPackageJson();
		const packageJsonBefore = await Bun.file(pkgJsonPath).text();
		// Snapshot bun's lockfile so the rollback path can restore the pin. Every
		// step below — `bun install`, `bun update`, feature/extension validation,
		// runtime-config save — must either complete entirely or leave the
		// lockfile pointing at its pre-install state. Absent before install means
		// "remove on rollback".
		const bunLockBefore = await readPluginsBunLock();
		const depsBefore = await this.#readDeps(pkgJsonPath);
		const packageInstallSpec = gitSource ? gitInstallSpec(spec.packageName, gitSource) : spec.packageName;
		const existingActualName = gitSource
			? findGitPackageName(gitSource, depsBefore)
			: extractPackageName(spec.packageName);
		const packageSnapshot = await this.#snapshotInstalledPackage(existingActualName);

		// `actualName` is hoisted so the rollback handler can clean up the right
		// node_modules entry even if a step between `bun install` and the final
		// validation throws.
		let actualName: string | undefined;
		try {
			// Bun treats a dependency replacement from `repo#old-ref` to the same
			// package at `repo`/`repo#new-ref` as a self-edge and bails with
			// DependencyLoop. Remove only the stale manifest edge; rollback restores
			// the original package.json and node_modules snapshot on failure.
			if (gitSource && existingActualName) {
				const installedSource = parseGitUrl(depsBefore[existingActualName] ?? "");
				if (installedSource && installedSource.ref !== gitSource.ref) {
					await this.#removeDependencyEntries(pkgJsonPath, [existingActualName]);
				}
			}
			// `bun install` appends a manifest edge rather than replacing it, so
			// reinstalling over a stale, malformed, or duplicated entry leaves bad
			// keys and the next install dies with DependencyLoop. Prune the edges
			// first; rollback restores the original package.json on failure, and
			// the parse/rewrite also collapses any pre-existing duplicates (#12296).
			if (!gitSource) {
				const npmName = extractPackageName(spec.packageName);
				const staleNames: string[] = [];
				for (const name in depsBefore) {
					if (extractPackageName(name) === npmName) {
						staleNames.push(name);
					}
				}
				if (staleNames.length > 0) {
					await this.#removeDependencyEntries(pkgJsonPath, staleNames);
				}
			}

			// Step 1: write the spec into plugins/package.json + node_modules.
			// npm specs resolve through bun's manifest (packument) cache, which honors
			// the registry's Cache-Control TTL and so keeps serving a stale version
			// after a new one is published — an uninstall/reinstall or an explicit
			// `pkg@newVersion` then resolves the old version or fails outright (#11634).
			// `--no-cache` re-fetches the manifest while leaving the tarball cache
			// intact. Git specs don't use the manifest cache; their cache staleness is
			// handled by refreshBunGitCache + `bun update` below.
			const install = await runBunCli(
				[
					"install",
					...(gitSource ? [] : ["--no-cache"]),
					...(options.force ? ["--force"] : []),
					packageInstallSpec,
				],
				getPluginsDir(),
			);
			if (install.exitCode !== 0) {
				throw new Error(`bun install failed: ${install.stderr}`);
			}
			// Resolve actual package name. npm specs encode the name (strip version);
			// git specs do not, so diff plugins/package.json deps to find the new entry.
			if (gitSource) {
				const depsAfter = await this.#readDeps(pkgJsonPath);
				let resolved: string | undefined;
				for (const key of Object.keys(depsAfter)) {
					if (!(key in depsBefore)) {
						resolved = key;
						break;
					}
				}
				// Fallback: a force-reinstall of an already-present git plugin will not
				// add a new key, just rewrite the existing one to the new spec value.
				// Match by repository identity, not by ref, so failed upgrades from
				// one ref to another still resolve to the original package name.
				if (!resolved) {
					resolved = findGitPackageName(gitSource, depsAfter);
				}
				if (!resolved) {
					throw new Error(
						`Installed ${spec.packageName} but could not determine package name from plugins/package.json`,
					);
				}
				actualName = resolved;
			} else {
				actualName = extractPackageName(spec.packageName);
			}

			// Step 2: refresh the git lockfile pin when re-installing an existing
			// git plugin. `bun install <spec>` is a no-op when the spec matches the
			// lockfile entry, while `bun update <name>` resolves through Bun's bare
			// clone cache. Fetch the matching cache clone first so a stale cached
			// ref cannot silently preserve the old pin (#3063, #5401). First-time
			// installs skip this because the initial `bun install` populated the
			// cache from the remote. Rollback is handled by the outer catch.
			if (gitSource && existingActualName) {
				await refreshBunGitCache(gitSource, getPluginsDir());
				const update = await runBunCli(["update", actualName], getPluginsDir());
				if (update.exitCode !== 0) {
					throw new Error(`bun update ${actualName} failed: ${update.stderr}`);
				}
			}

			const pkgPath = path.join(getPluginsNodeModules(), actualName, "package.json");
			let pkg: { name: string; version: string; omp?: PluginManifest; pi?: PluginManifest };
			try {
				pkg = await Bun.file(pkgPath).json();
			} catch (err) {
				if (isEnoent(err)) {
					throw new Error(`Package installed but package.json not found at ${pkgPath}`);
				}
				throw err;
			}
			const manifest: PluginManifest = pkg.omp || pkg.pi || { version: pkg.version };
			manifest.version = pkg.version;

			// Resolve enabled features
			let enabledFeatures: string[] | null = null;
			if (spec.features === "*") {
				// All features
				enabledFeatures = manifest.features ? Object.keys(manifest.features) : null;
			} else if (Array.isArray(spec.features)) {
				if (spec.features.length > 0) {
					// Validate requested features exist
					if (manifest.features) {
						for (const feat of spec.features) {
							if (!(feat in manifest.features)) {
								throw new Error(
									`Unknown feature "${feat}" in ${actualName}. Available: ${Object.keys(manifest.features).join(", ")}`,
								);
							}
						}
					}
					enabledFeatures = spec.features;
				} else {
					// Empty array = no optional features
					enabledFeatures = [];
				}
			}
			// null = use defaults

			let enabled = true;
			if (options.preserveState) {
				const available = manifest.features;
				const preserved = options.preserveState.enabledFeatures;
				enabledFeatures = preserved && available ? preserved.filter(feature => feature in available) : preserved;
				enabled = options.preserveState.enabled;
			}

			const installedPlugin: InstalledPlugin = {
				name: pkg.name,
				version: pkg.version,
				path: path.join(getPluginsNodeModules(), actualName),
				manifest,
				enabledFeatures,
				enabled,
			};

			await this.#validateInstalledExtensions(installedPlugin);

			// Update runtime config
			const config = await this.#ensureConfigLoaded();
			config.plugins[pkg.name] = {
				version: pkg.version,
				enabledFeatures,
				enabled,
			};
			await this.#saveRuntimeConfig();

			return installedPlugin;
		} catch (err) {
			try {
				await this.#rollbackFailedInstall(
					actualName ?? existingActualName,
					packageJsonBefore,
					bunLockBefore,
					packageSnapshot,
				);
			} catch (rollbackErr) {
				const message = err instanceof Error ? err.message : String(err);
				const rollbackMessage = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
				throw new Error(`${message}\nRollback failed: ${rollbackMessage}`);
			}
			throw err;
		} finally {
			await this.#cleanupSnapshot(packageSnapshot);
		}
	}

	/**
	 * Upgrade an installed npm or git plugin by re-installing it from the source
	 * recorded in `plugins/package.json`: git plugins re-resolve their recorded
	 * ref, npm plugins move to the latest published version. The enabled state
	 * and feature selection survive the upgrade.
	 *
	 * @returns The previously installed version, the upgraded plugin, and whether
	 * anything changed — a git plugin on a moving ref can pick up new commits
	 * without bumping its `package.json` version, so this also compares the
	 * `bun.lock` resolution.
	 */
	async upgrade(name: string): Promise<{ from: string | undefined; plugin: InstalledPlugin; changed: boolean }> {
		const { recorded, config } = await this.#resolveUpgradeSource(name);

		const previous = config.plugins[name];
		let from = previous?.version;
		try {
			const pkg: { version?: unknown } = await Bun.file(
				path.join(getPluginsNodeModules(), name, "package.json"),
			).json();
			if (typeof pkg.version === "string") from = pkg.version;
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}

		const resolutionBefore = await readBunLockResolution(name);
		const source = parseGitUrl(recorded) ? recorded : name;
		const plugin = await this.install(
			source,
			previous ? { preserveState: { enabled: previous.enabled, enabledFeatures: previous.enabledFeatures } } : {},
		);
		const resolutionAfter = await readBunLockResolution(name);
		const changed = from !== plugin.version || resolutionBefore !== resolutionAfter;
		return { from, plugin, changed };
	}

	/** Throws the error `upgrade(name)` would throw before it changes anything (unknown, linked or local plugin). */
	async validateUpgrade(name: string): Promise<void> {
		await this.#resolveUpgradeSource(name);
	}

	async #resolveUpgradeSource(name: string): Promise<{ recorded: string; config: PluginRuntimeConfig }> {
		validatePackageName(name);
		const deps = await this.#readDeps(getPluginsPackageJson());
		const config = await this.#ensureConfigLoaded();
		const recorded = deps[name];
		if (recorded === undefined) {
			if (config.plugins[name]) {
				throw new Error(`${name} is linked from a local path; there is nothing to upgrade`);
			}
			throw new Error(`${name} is not installed`);
		}
		if (/^(file|link|workspace|portal):/i.test(recorded)) {
			throw new Error(`${name} is installed from a local path (${recorded}); there is nothing to upgrade`);
		}
		return { recorded, config };
	}

	/**
	 * Uninstall a plugin.
	 */
	async uninstall(name: string): Promise<void> {
		validatePackageName(name);
		await this.#ensurePackageJson();

		const { exitCode } = await runBunCli(["uninstall", name], getPluginsDir());
		if (exitCode !== 0) {
			throw new Error(`npm uninstall failed for ${name}`);
		}

		// Linked plugins have no package.json dependency, so Bun has no entry to
		// remove. Clean the runtime path explicitly after Bun updates its lockfile.
		await fs.promises.rm(path.join(getPluginsNodeModules(), name), { recursive: true, force: true });

		// Remove from runtime config
		const config = await this.#ensureConfigLoaded();
		delete config.plugins[name];
		delete config.settings[name];
		await this.#saveRuntimeConfig();
	}

	/**
	 * Resolve one installed plugin, including a marketplace runtime package that
	 * is intentionally omitted from {@link list}.
	 *
	 * Resolution order mirrors {@link getEnabledPlugins}: an explicit trusted
	 * `options.path` (marketplace registry entry) wins; otherwise the active
	 * enabled project plugin root shadows the user root — so inside a project
	 * where the same package name exists in both scopes, config reads and writes
	 * act on the package copy active at runtime.
	 */
	async getPlugin(name: string, options: { path?: string } = {}): Promise<InstalledPlugin | undefined> {
		const [config, projectOverrides] = await Promise.all([this.#ensureConfigLoaded(), this.#loadProjectOverrides()]);
		if (options.path) {
			return this.#resolvePlugin(name, options.path, config, projectOverrides);
		}
		const projectPlugin = await this.#resolvePluginAtActiveProjectRoot(name, projectOverrides);
		const deps = await this.#readDeps(getPluginsPackageJson());
		const userPlugin = this.#collectInstalledNames(deps, config).has(name)
			? await this.#resolvePlugin(name, path.join(getPluginsNodeModules(), name), config, projectOverrides)
			: undefined;
		if (projectPlugin?.enabled || !userPlugin) {
			return projectPlugin;
		}
		return userPlugin;
	}

	/**
	 * Resolve a plugin from the active project plugin root
	 * (`<anchor>/.omp/plugins`). Project npm/link/marketplace installs all record
	 * their runtime state and `node_modules` symlink there — invisible to the
	 * user-root lookup — so this reads the project's own `package.json`
	 * dependencies plus `omp-plugins.lock.json`, and resolves the package from
	 * the project `node_modules`. Returns undefined when there is no active
	 * project, when it coincides with the user root, or when the package is not
	 * installed there.
	 */
	async #resolvePluginAtActiveProjectRoot(
		name: string,
		projectOverrides: ProjectPluginOverrides,
	): Promise<InstalledPlugin | undefined> {
		const registryPath = await resolveActiveProjectRegistryPath(this.#cwd);
		if (!registryPath) return undefined;
		const projectRoot = path.dirname(registryPath);
		if (normalizePathForComparison(projectRoot) === normalizePathForComparison(getPluginsDir())) return undefined;
		const [projectDeps, projectConfig] = await Promise.all([
			this.#readDeps(path.join(projectRoot, "package.json")),
			this.#readRuntimeConfigAt(path.join(projectRoot, "omp-plugins.lock.json")),
		]);
		if (!this.#collectInstalledNames(projectDeps, projectConfig).has(name)) return undefined;
		return this.#resolvePlugin(name, path.join(projectRoot, "node_modules", name), projectConfig, projectOverrides);
	}

	/**
	 * List all installed plugins.
	 */
	async list(): Promise<InstalledPlugin[]> {
		const pkgJsonPath = getPluginsPackageJson();
		let deps: Record<string, string> = {};
		try {
			const pkg: { dependencies?: Record<string, string> } = await Bun.file(pkgJsonPath).json();
			deps = pkg.dependencies ?? {};
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}

		const [projectOverrides, config, marketplace] = await Promise.all([
			this.#loadProjectOverrides(),
			this.#ensureConfigLoaded(),
			this.#collectMarketplaceTargets(),
		]);
		const plugins: InstalledPlugin[] = [];
		const installedNames = this.#collectInstalledNames(deps, config);
		for (const name of installedNames) {
			const pluginPath = path.join(getPluginsNodeModules(), name);
			if (await this.#isMarketplaceRuntimeLink(name, deps, marketplace.paths, pluginPath)) continue;
			const plugin = await this.#resolvePlugin(name, pluginPath, config, projectOverrides);
			if (plugin) {
				plugins.push(plugin);
			}
		}

		return plugins;
	}

	/**
	 * Link a local plugin for development.
	 */
	async link(localPath: string): Promise<InstalledPlugin> {
		const absolutePath = path.resolve(this.#cwd, localPath);

		const pkgFilePath = path.join(absolutePath, "package.json");
		let pkg: { name?: string; version: string; omp?: PluginManifest; pi?: PluginManifest };
		try {
			pkg = await Bun.file(pkgFilePath).json();
		} catch (err) {
			if (isEnoent(err)) throw new Error(`package.json not found at ${absolutePath}`);
			throw err;
		}
		if (!pkg.name) {
			throw new Error("package.json must have a name field");
		}
		validatePackageName(pkg.name);

		await this.#ensurePluginsDir();

		const linkPath = path.join(getPluginsNodeModules(), pkg.name);

		// Handle scoped packages
		if (pkg.name.startsWith("@")) {
			const scopeDir = path.join(getPluginsNodeModules(), pkg.name.split("/")[0]);
			await fs.promises.mkdir(scopeDir, { recursive: true });
		}

		// Whatever is there — a stale link, or a real directory from a git install.
		await fs.promises.rm(linkPath, { recursive: true, force: true });

		await linkPluginDirectory(absolutePath, linkPath);

		const manifest: PluginManifest = pkg.omp || pkg.pi || { version: pkg.version };
		manifest.version = pkg.version;

		// Add to runtime config
		const config = await this.#ensureConfigLoaded();
		config.plugins[pkg.name] = {
			version: pkg.version,
			enabledFeatures: null,
			enabled: true,
		};
		await this.#saveRuntimeConfig();

		return {
			name: pkg.name,
			version: pkg.version,
			path: absolutePath,
			manifest,
			enabledFeatures: null,
			enabled: true,
		};
	}

	// ==========================================================================
	// Enable / Disable
	// ==========================================================================

	/**
	 * Enable or disable a plugin globally.
	 */
	async setEnabled(name: string, enabled: boolean): Promise<void> {
		const config = await this.#ensureConfigLoaded();
		if (!config.plugins[name]) {
			throw new Error(`Plugin ${name} not found in runtime config`);
		}
		config.plugins[name].enabled = enabled;
		await this.#saveRuntimeConfig();
	}

	// ==========================================================================
	// Features
	// ==========================================================================

	/**
	 * Get enabled features for a plugin.
	 */
	async getEnabledFeatures(name: string): Promise<string[] | null> {
		const config = await this.#ensureConfigLoaded();
		return config.plugins[name]?.enabledFeatures ?? null;
	}

	/**
	 * Set enabled features for a plugin.
	 */
	async setEnabledFeatures(name: string, features: string[] | null): Promise<void> {
		const config = await this.#ensureConfigLoaded();
		if (!config.plugins[name]) {
			throw new Error(`Plugin ${name} not found in runtime config`);
		}

		// Validate features if setting specific ones
		if (features && features.length > 0) {
			const plugin = await this.getPlugin(name, { path: path.join(getPluginsNodeModules(), name) });
			if (plugin?.manifest.features) {
				for (const feat of features) {
					if (!(feat in plugin.manifest.features)) {
						throw new Error(
							`Unknown feature "${feat}" in ${name}. Available: ${Object.keys(plugin.manifest.features).join(", ")}`,
						);
					}
				}
			}
		}

		config.plugins[name].enabledFeatures = features;
		await this.#saveRuntimeConfig();
	}

	// ==========================================================================
	// Settings
	// ==========================================================================

	/**
	 * Get all settings for a plugin.
	 */
	async getPluginSettings(name: string): Promise<Record<string, unknown>> {
		const config = await this.#ensureConfigLoaded();
		const global = config.settings[name] || {};
		const projectOverrides = await this.#loadProjectOverrides();
		const project = projectOverrides.settings?.[name] || {};

		// Project settings override global
		return { ...global, ...project };
	}

	/**
	 * Set a plugin setting value.
	 */
	async setPluginSetting(name: string, key: string, value: unknown): Promise<void> {
		const config = await this.#ensureConfigLoaded();
		if (!config.settings[name]) {
			config.settings[name] = {};
		}
		config.settings[name][key] = value;
		await this.#saveRuntimeConfig();
	}

	/**
	 * Delete a plugin setting.
	 */
	async deletePluginSetting(name: string, key: string): Promise<void> {
		const config = await this.#ensureConfigLoaded();
		if (config.settings[name]) {
			delete config.settings[name][key];
			await this.#saveRuntimeConfig();
		}
	}

	// ==========================================================================
	// Doctor
	// ==========================================================================

	async #checkMarketplaceLink(
		name: string,
		pluginPath: string,
		targets: MarketplaceTarget[],
		unresolved: Set<string>,
		{ fix, hasPkgJson, version }: { fix?: boolean; hasPkgJson: boolean; version: string },
	): Promise<DoctorCheck | undefined> {
		const check: DoctorCheck = {
			name: `marketplace:${name}:link`,
			status: "error",
			message: "Missing marketplace link in node_modules",
			fixed: false,
		};
		const entry = await fs.promises.lstat(pluginPath).catch(error => {
			if (!isEnoent(error)) throw error;
			return undefined;
		});
		if (!hasPkgJson && entry?.isDirectory()) return undefined;
		if (entry?.isSymbolicLink()) {
			// A developer link may deliberately shadow the marketplace install.
			try {
				await fs.promises.stat(pluginPath);
				return undefined;
			} catch (error) {
				if (!isEnoent(error)) throw error;
			}
			check.message = `Broken link at ${pluginPath}; check its target before replacing it`;
		} else if (entry) {
			check.message = `Marketplace link blocked by an existing path: ${pluginPath}`;
		} else if (targets.length !== 1) {
			check.message = `Multiple marketplace installs claim ${name}`;
		} else if (unresolved.has(targets[0].pluginId)) {
			check.message = `Cannot verify marketplace manifest: ${path.join(targets[0].installPath, "package.json")}`;
		} else if (targets[0].version !== version) {
			check.message = `Runtime version ${version} differs from ${targets[0].pluginId} ${targets[0].version}; check for a local override`;
		} else if (fix) {
			try {
				assertRuntimePackageName(name);
				await fs.promises.mkdir(path.dirname(pluginPath), { recursive: true });
				await publishPluginDirectoryLink(targets[0].installPath, pluginPath);
				check.fixed = true;
				check.message = "Restored marketplace link";
			} catch (error) {
				check.message = `Could not restore marketplace link: ${error}`;
			}
		}
		return check;
	}

	/**
	 * Run health checks on the plugin system. Extension entries are checked for file existence by
	 * default; pass `loadExtensions: true` to import and initialize enabled npm, git, and linked
	 * plugins' extensions.
	 */
	async doctor(options: DoctorOptions = {}): Promise<DoctorCheck[]> {
		const checks: DoctorCheck[] = [];
		const projectInstalledRegistryPath = (await resolveActiveProjectRegistryPath(this.#cwd)) ?? undefined;
		const manager = new MarketplaceManager({
			marketplacesRegistryPath: getMarketplacesRegistryPath(),
			installedRegistryPath: getInstalledPluginsRegistryPath(),
			projectInstalledRegistryPath,
			marketplacesCacheDir: getMarketplacesCacheDir(),
			pluginsCacheDir: getPluginsCacheDir(),
			clearPluginRootsCache: clearPluginRootsAndCaches,
		});
		for (const cache of await manager.checkPluginCache(options.fix ? "fix" : "report")) {
			checks.push({
				name: `marketplace:cache:${path.basename(cache.path)}`,
				status: cache.fixed ? "ok" : "error",
				message: cache.fixed ? `Restored cache at ${cache.path}` : `Missing marketplace cache at ${cache.path}`,
				fixed: cache.fixed,
			});
		}

		// Check 1: Plugins directory exists
		const pluginsDir = getPluginsDir();
		const pluginsDirExists = fs.existsSync(pluginsDir);
		checks.push({
			name: "plugins_directory",
			status: pluginsDirExists ? "ok" : "warning",
			message: pluginsDirExists ? `Found at ${pluginsDir}` : "Not created yet",
		});

		// Check 2: package.json exists
		const pkgJsonPath = getPluginsPackageJson();
		let pkg: { dependencies?: Record<string, string> };
		let hasPkgJson = true;
		try {
			pkg = await Bun.file(pkgJsonPath).json();
		} catch (err) {
			if (isEnoent(err)) {
				hasPkgJson = false;
				pkg = {};
			} else {
				throw err;
			}
		}
		checks.push({
			name: "package_manifest",
			status: hasPkgJson ? "ok" : "warning",
			message: hasPkgJson ? "Found" : "Not created yet",
		});

		// Check 3: node_modules exists
		const nodeModulesPath = getPluginsNodeModules();
		const hasNodeModules = fs.existsSync(nodeModulesPath);
		const modulesCheck: DoctorCheck = {
			name: "node_modules",
			status: hasNodeModules ? "ok" : hasPkgJson ? "error" : "warning",
			message: hasNodeModules ? "Found" : "Missing (run npm install in plugins dir)",
		};
		checks.push(modulesCheck);

		const deps = pkg.dependencies || {};
		const [config, projectOverrides, marketplace] = await Promise.all([
			this.#ensureConfigLoaded(),
			this.#loadProjectOverrides(),
			this.#collectMarketplaceTargets(),
		]);
		let restoredLink = false;
		const installedNames = this.#collectInstalledNames(deps, config);

		for (const name of installedNames) {
			const pluginPath = path.join(nodeModulesPath, name);
			if (await this.#isMarketplaceRuntimeLink(name, deps, marketplace.paths, pluginPath)) continue;
			const pluginPkgPath = path.join(pluginPath, "package.json");
			const fromDependencies = name in deps;

			const targets = marketplace.byName.get(name);
			if (!fromDependencies && targets) {
				const check = await this.#checkMarketplaceLink(name, pluginPath, targets, marketplace.unresolved, {
					fix: options.fix,
					hasPkgJson,
					version: config.plugins[name].version,
				});
				if (check) {
					checks.push(check);
					if (check.fixed) restoredLink = true;
					continue;
				}
			}

			let pluginPkg: { version: string; description?: string; omp?: PluginManifest; pi?: PluginManifest };
			try {
				pluginPkg = await Bun.file(pluginPkgPath).json();
			} catch (err) {
				if (isEnoent(err)) {
					if (!fs.existsSync(pluginPath)) {
						if (fromDependencies) {
							const fixed = options.fix ? await this.#installPluginDependencies() : false;
							checks.push({
								name: `plugin:${name}`,
								status: "error",
								message: "Missing from node_modules",
								fixed,
							});
						} else {
							// A missing cache may hide a scoped runtime name different from the catalog id.
							// Installs record the registry version in the lock, so only a matching version can be one.
							const lockVersion = config.plugins[name].version;
							const owners = new Set<string>();
							for (const [runtimeName, candidates] of marketplace.byName) {
								for (const candidate of candidates) {
									if (candidate.version !== lockVersion || owners.has(candidate.pluginId)) continue;
									if (
										marketplace.unresolved.has(candidate.pluginId) ||
										(marketplace.catalogNamed.has(candidate.pluginId) &&
											!(await this.#isMarketplaceRuntimeLink(
												runtimeName,
												deps,
												marketplace.paths,
												path.join(nodeModulesPath, runtimeName),
											)))
									) {
										owners.add(candidate.pluginId);
									}
								}
							}
							if (owners.size) {
								checks.push({
									name: `plugin:${name}`,
									status: "error",
									message: `Kept settings; cannot verify runtime names for ${[...owners].join(", ")}`,
								});
								continue;
							}
							const fixed = options.fix ? await this.#removeOrphanedConfig(name) : false;
							checks.push({
								name: `orphan:${name}`,
								status: "warning",
								message: "Plugin in config but not installed",
								fixed,
							});
						}
					} else {
						checks.push({
							name: `plugin:${name}`,
							status: "error",
							message: "Missing package.json",
						});
					}
					continue;
				}
				checks.push({
					name: `plugin:${name}`,
					status: "error",
					message: `Cannot read package.json: ${err instanceof Error ? err.message : String(err)}`,
				});
				continue;
			}
			// Config-only entries are live local links whose source version may
			// change without relinking; drift only applies to managed dependencies.
			// Repair BEFORE the manifest validation below so those checks see the
			// freshly installed package. The repair re-extracts only this package
			// (see #reconcileVersionDrift), so sibling plugins already validated in
			// this loop stay valid.
			const recordedVersion = config.plugins[name]?.version;
			if (fromDependencies && recordedVersion && pluginPkg.version && recordedVersion !== pluginPkg.version) {
				const fixed = options.fix ? await this.#reconcileVersionDrift(name, recordedVersion) : false;
				checks.push({
					name: `plugin:${name}:version`,
					status: fixed ? "ok" : "error",
					message: fixed
						? `Reconciled version drift: node_modules now matches lock v${recordedVersion}`
						: `Version drift: lock records v${recordedVersion} but node_modules has v${pluginPkg.version} (run \`omp plugin install ${name} --force\`)`,
					fixed,
				});
				if (fixed) {
					try {
						pluginPkg = await Bun.file(pluginPkgPath).json();
					} catch {
						// Keep the pre-repair metadata if the refreshed manifest is unreadable.
					}
				}
			}

			const hasManifest = !!(pluginPkg.omp || pluginPkg.pi);
			const manifest: PluginManifest | undefined = pluginPkg.omp || pluginPkg.pi;

			checks.push({
				name: `plugin:${name}`,
				status: hasManifest ? "ok" : "warning",
				message: hasManifest
					? `v${pluginPkg.version}${pluginPkg.description ? ` - ${pluginPkg.description}` : ""}`
					: `v${pluginPkg.version} - No omp/pi manifest (not an omp plugin)`,
			});

			// Check tools path exists if specified
			if (manifest?.tools) {
				const toolsPath = path.join(pluginPath, manifest.tools);
				if (!fs.existsSync(toolsPath)) {
					checks.push({
						name: `plugin:${name}:tools`,
						status: "error",
						message: `Tools entry "${manifest.tools}" not found`,
					});
				}
			}

			// Check hooks path exists if specified
			if (manifest?.hooks) {
				const hooksPath = path.join(pluginPath, manifest.hooks);
				if (!fs.existsSync(hooksPath)) {
					checks.push({
						name: `plugin:${name}:hooks`,
						status: "error",
						message: `Hooks entry "${manifest.hooks}" not found`,
					});
				}
			}

			// Check extension entries exist and, when opted in for an enabled plugin, load them: an
			// omp upgrade can break an extension that passed install validation.
			const plugin = await this.#resolvePlugin(name, pluginPath, config, projectOverrides);
			if (plugin) {
				const load = options.loadExtensions === true && plugin.enabled;
				for (const { entry, message } of await this.#collectExtensionFailures(plugin, { load })) {
					checks.push({ name: `plugin:${name}:extension:${entry}`, status: "error", message });
				}
			}

			// Check enabled features exist in manifest
			const runtimeState = config.plugins[name];
			if (runtimeState?.enabledFeatures && manifest?.features) {
				for (const feat of runtimeState.enabledFeatures) {
					if (!(feat in manifest.features)) {
						const fixed = options.fix ? await this.#removeInvalidFeature(name, feat) : false;
						checks.push({
							name: `plugin:${name}:feature:${feat}`,
							status: "warning",
							message: `Enabled feature "${feat}" not in manifest`,
							fixed,
						});
					}
				}
			}
		}
		if (restoredLink) clearPluginRootsAndCaches();
		if (options.fix && !hasNodeModules && fs.existsSync(nodeModulesPath)) {
			modulesCheck.fixed = true;
			modulesCheck.message = "Restored node_modules";
		}

		// Marketplace plugins install into their own cache directories, which the shared node_modules
		// check above never reads. Each one's declared dependencies must resolve from its own node_modules,
		// in the user registry and in the active project's registry.
		const registryPaths = [getInstalledPluginsRegistryPath(), projectInstalledRegistryPath];
		const checkedInstallPaths = new Set<string>();
		for (const registryPath of registryPaths) {
			if (!registryPath) continue;
			const marketplaceRegistry = await readInstalledPluginsRegistry(registryPath);
			for (const [pluginId, entries] of Object.entries(marketplaceRegistry.plugins)) {
				for (const entry of entries) {
					if (checkedInstallPaths.has(entry.installPath)) continue;
					checkedInstallPaths.add(entry.installPath);
					const isInstalled = (dependency: string) =>
						fs.existsSync(path.join(entry.installPath, "node_modules", dependency));
					let declared: string[];
					try {
						declared = await readDeclaredDependencies(entry.installPath);
					} catch (error) {
						// One unreadable manifest fails its own check, not the whole doctor run.
						checks.push({
							name: `marketplace:${pluginId}:dependencies`,
							status: "error",
							message: `Cannot read package.json: ${error instanceof Error ? error.message : String(error)}`,
						});
						continue;
					}
					const missing = declared.filter(dependency => !isInstalled(dependency));
					if (missing.length === 0) continue;
					let fixed = false;
					if (options.fix) {
						const install = await runBunCli(DEPENDENCY_INSTALL_ARGS, entry.installPath);
						fixed = install.exitCode === 0 && missing.every(isInstalled);
					}
					checks.push({
						name: `marketplace:${pluginId}:dependencies`,
						status: fixed ? "ok" : "error",
						message: `${fixed ? "Installed missing" : "Missing"} dependencies: ${missing.join(", ")}`,
						fixed,
					});
				}
			}
		}

		return checks;
	}

	async #installPluginDependencies(): Promise<boolean> {
		try {
			const { exitCode } = await runBunCli(["install"], getPluginsDir());
			return exitCode === 0;
		} catch {
			return false;
		}
	}

	/**
	 * Reconcile lock-vs-disk drift by re-extracting only the drifted package,
	 * then confirming node_modules matches the lock-recorded version. Removing
	 * the package first guarantees a real reinstall — a stale or already-satisfied
	 * range cannot no-op — while leaving sibling plugins untouched, unlike a
	 * global `bun install --force`, which re-extracts every dependency.
	 */
	async #reconcileVersionDrift(name: string, expected: string): Promise<boolean> {
		const packageJsonBefore = await Bun.file(getPluginsPackageJson()).text();
		const bunLockBefore = await readPluginsBunLock();
		const snapshot = await this.#snapshotInstalledPackage(name);
		let fixed = false;
		try {
			await fs.promises.rm(path.join(getPluginsNodeModules(), name), { recursive: true, force: true });
			if (!(await this.#installPluginDependencies())) return false;
			try {
				const pkg: { version?: string } = await Bun.file(
					path.join(getPluginsNodeModules(), name, "package.json"),
				).json();
				fixed = pkg.version === expected;
				return fixed;
			} catch {
				return false;
			}
		} finally {
			try {
				if (!fixed) {
					await this.#rollbackFailedInstall(name, packageJsonBefore, bunLockBefore, snapshot);
				}
			} finally {
				await this.#cleanupSnapshot(snapshot);
			}
		}
	}

	async #removeInvalidFeature(name: string, feat: string): Promise<boolean> {
		const config = await this.#ensureConfigLoaded();
		const state = config.plugins[name];
		if (state?.enabledFeatures) {
			state.enabledFeatures = state.enabledFeatures.filter(f => f !== feat);
			await this.#saveRuntimeConfig();
			return true;
		}
		return false;
	}

	async #removeOrphanedConfig(name: string): Promise<boolean> {
		const config = await this.#ensureConfigLoaded();
		delete config.plugins[name];
		delete config.settings[name];
		await this.#saveRuntimeConfig();
		return true;
	}
}

// =============================================================================
// Setting Validation
// =============================================================================

export interface ValidationResult {
	valid: boolean;
	error?: string;
}

/**
 * Validate a setting value against its schema.
 */
export function validateSetting(value: unknown, schema: PluginSettingSchema): ValidationResult {
	switch (schema.type) {
		case "string":
			if (typeof value !== "string") {
				return { valid: false, error: "Expected string" };
			}
			break;

		case "number":
			if (typeof value !== "number" || Number.isNaN(value)) {
				return { valid: false, error: "Expected number" };
			}
			if (schema.min !== undefined && value < schema.min) {
				return { valid: false, error: `Must be >= ${schema.min}` };
			}
			if (schema.max !== undefined && value > schema.max) {
				return { valid: false, error: `Must be <= ${schema.max}` };
			}
			break;

		case "boolean":
			if (typeof value !== "boolean") {
				return { valid: false, error: "Expected boolean" };
			}
			break;

		case "enum":
			if (!schema.values.includes(String(value))) {
				return { valid: false, error: `Must be one of: ${schema.values.join(", ")}` };
			}
			break;
	}

	return { valid: true };
}

/**
 * Parse a string value according to a setting schema's type.
 */
export function parseSettingValue(valueStr: string, schema: PluginSettingSchema): unknown {
	switch (schema.type) {
		case "number":
			return Number(valueStr);

		case "boolean":
			return valueStr === "true" || valueStr === "yes" || valueStr === "1";
		default:
			return valueStr;
	}
}
