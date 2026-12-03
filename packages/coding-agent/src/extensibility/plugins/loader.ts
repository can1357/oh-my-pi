/**
 * Plugin loader - discovers and loads manifest entry points from installed plugins.
 *
 * Reads enabled plugins from the runtime config and loads their
 * tools/hooks/extensions/commands based on manifest entries and enabled features.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
	errorMessage,
	type FsError,
	getPluginsDir,
	getPluginsLockfile,
	hasFsCode,
	isEacces,
	isEnoent,
	isRecord,
	logger,
	normalizePathForComparison,
	pathIsWithin,
	pathIsWithinLexical,
} from "@oh-my-pi/pi-utils";
import { getConfigDirPaths } from "../../config";
import {
	captureOperatorPluginDiscoveryFingerprint,
	captureProjectPluginDiscoveryFingerprint,
	FORBIDDEN_OBJECT_KEYS,
	isPluginDiscoveryFingerprintFresh,
	isPluginDiscoveryFingerprintFreshAsync,
	MAX_PLUGINS_PER_ROOT,
	mergePluginDiscoveryFingerprintAsync,
	type PluginDiscoveryFingerprint,
	type PluginDiscoveryInputSpec,
	projectPluginRootCandidates,
	readBoundedRegularJson,
	registerPluginCacheInvalidator,
	resolveActiveProjectRegistryPath,
	resolvePluginPackageDir,
} from "../../discovery/helpers";
import { findExtensionDirectoryIndex, resolveExtensionDirectory } from "../extensions/directory-resolution";
import { installLegacyPiSpecifierShim } from "./legacy-pi-compat";
import { normalizePluginRuntimeConfig } from "./runtime-config";
import type {
	InstalledPlugin,
	PluginFeature,
	PluginManifest,
	PluginRuntimeConfig,
	ProjectPluginOverrides,
} from "./types";

/** Installed plugin plus the root scope that supplied its runtime metadata. */
export interface ScopedInstalledPlugin extends InstalledPlugin {
	scope: "user" | "project";
}

installLegacyPiSpecifierShim();

const MAX_POLICIES_PER_PLUGIN = 256;

interface PluginPoliciesCacheEntry {
	result: PluginPolicyDiscoveryResult;
	operatorFingerprint: PluginDiscoveryFingerprint;
	projectFingerprint: PluginDiscoveryFingerprint;
}

const enabledPluginsCache = new Map<string, Promise<ScopedInstalledPlugin[]>>();
const pluginPoliciesCache = new Map<string, PluginPoliciesCacheEntry>();
let pluginPoliciesEpoch = 0;

function enabledPluginsCacheKey(cwd: string, home?: string): string {
	return `${path.resolve(cwd)}\0${home === undefined ? "" : path.resolve(home)}`;
}

function normalizePolicyDiscoveryCwd(cwd: string): string | undefined {
	return cwd.trim().length > 0 ? path.resolve(cwd) : undefined;
}
function getFreshPluginPoliciesCacheEntry(key: string): PluginPolicyDiscoveryResult | undefined {
	const cached = pluginPoliciesCache.get(key);
	if (!cached) return undefined;
	if (
		isPluginDiscoveryFingerprintFresh(cached.operatorFingerprint) &&
		isPluginDiscoveryFingerprintFresh(cached.projectFingerprint)
	) {
		return cached.result;
	}
	pluginPoliciesCache.delete(key);
	return undefined;
}

async function getFreshPluginPoliciesCacheEntryAsync(key: string): Promise<PluginPolicyDiscoveryResult | undefined> {
	const cached = pluginPoliciesCache.get(key);
	if (!cached) return undefined;
	const [opFresh, projFresh] = await Promise.all([
		isPluginDiscoveryFingerprintFreshAsync(cached.operatorFingerprint),
		isPluginDiscoveryFingerprintFreshAsync(cached.projectFingerprint),
	]);
	if (opFresh && projFresh) {
		return cached.result;
	}
	pluginPoliciesCache.delete(key);
	return undefined;
}

export function clearPluginPoliciesCache(): void {
	pluginPoliciesCache.clear();
	pluginPoliciesEpoch += 1;
}

function clearEnabledPluginsCache(): void {
	enabledPluginsCache.clear();
	clearPluginPoliciesCache();
}

registerPluginCacheInvalidator(clearEnabledPluginsCache);

// =============================================================================
// Runtime Config Loading
// =============================================================================

/**
 * Load plugin runtime config from lock file.
 *
 * `home` controls which `<plugins>/omp-plugins.lock.json` is read — pass it
 * through whenever the caller is loading plugins for a tempdir-rooted
 * scenario (tests, discovery sub-surfaces that need to mirror an alternate
 * `LoadContext.home`).
 */
function parseRuntimeConfig(raw: unknown, lockPath: string): PluginRuntimeConfig {
	if (!isRecord(raw)) {
		throw new Error(`Invalid plugin lockfile (expected JSON object): ${lockPath}`);
	}
	if (raw.plugins !== undefined) {
		if (!isRecord(raw.plugins)) {
			throw new Error(`Invalid plugin lockfile "plugins" (expected object): ${lockPath}`);
		}
		for (const [name, state] of Object.entries(raw.plugins)) {
			if (!isRecord(state)) {
				throw new Error(`Invalid plugin lockfile state for "${name}" (expected object): ${lockPath}`);
			}
			if (state.enabled !== undefined && typeof state.enabled !== "boolean") {
				throw new Error(`Invalid plugin lockfile "enabled" for "${name}" (expected boolean): ${lockPath}`);
			}
			if (
				state.enabledFeatures !== undefined &&
				state.enabledFeatures !== null &&
				(!Array.isArray(state.enabledFeatures) || !state.enabledFeatures.every(f => typeof f === "string"))
			) {
				throw new Error(
					`Invalid plugin lockfile "enabledFeatures" for "${name}" (expected string[] or null): ${lockPath}`,
				);
			}
		}
	}
	if (raw.settings !== undefined) {
		if (!isRecord(raw.settings)) {
			throw new Error(`Invalid plugin lockfile "settings" (expected object): ${lockPath}`);
		}
		for (const [name, settings] of Object.entries(raw.settings)) {
			if (!isRecord(settings)) {
				throw new Error(`Invalid plugin lockfile settings for "${name}" (expected object): ${lockPath}`);
			}
		}
	}
	return normalizePluginRuntimeConfig(raw as Partial<PluginRuntimeConfig>);
}

function parseLenientRuntimeConfig(raw: unknown): PluginRuntimeConfig {
	return normalizePluginRuntimeConfig(isRecord(raw) ? (raw as Partial<PluginRuntimeConfig>) : {});
}

async function loadRuntimeConfig(home?: string): Promise<PluginRuntimeConfig> {
	const lockPath = getPluginsLockfile(home);
	try {
		return parseLenientRuntimeConfig(await readBoundedRegularJson(lockPath));
	} catch (err) {
		if (isEnoent(err)) return normalizePluginRuntimeConfig({});
		throw err;
	}
}

/** Validate parsed project `plugin-overrides.json`. */
function parseProjectOverrides(raw: unknown, overridesPath: string): ProjectPluginOverrides {
	if (!isRecord(raw)) {
		throw new Error(`Invalid project plugin overrides (expected JSON object): ${overridesPath}`);
	}
	if (raw.settings !== undefined) {
		if (!isRecord(raw.settings)) {
			throw new Error(`Invalid project plugin overrides "settings" (expected object): ${overridesPath}`);
		}
		for (const [name, settings] of Object.entries(raw.settings)) {
			if (!isRecord(settings)) {
				throw new Error(`Invalid project plugin overrides "settings[${name}]" (expected object): ${overridesPath}`);
			}
		}
	}
	if (raw.features !== undefined) {
		if (!isRecord(raw.features)) {
			throw new Error(`Invalid project plugin overrides "features" (expected object): ${overridesPath}`);
		}
		for (const [name, features] of Object.entries(raw.features)) {
			if (!Array.isArray(features) || !features.every(item => typeof item === "string")) {
				throw new Error(
					`Invalid project plugin overrides "features[${name}]" (expected string[]): ${overridesPath}`,
				);
			}
		}
	}
	if (raw.disabled !== undefined) {
		if (!Array.isArray(raw.disabled) || !raw.disabled.every(item => typeof item === "string")) {
			throw new Error(`Invalid project plugin overrides "disabled" (expected string[]): ${overridesPath}`);
		}
	}
	return raw as ProjectPluginOverrides;
}

function validatePermissionConfig(perm: unknown, context: string, pluginPkgPath: string): void {
	if (perm === undefined) return;
	if (!isRecord(perm)) {
		throw new Error(`Invalid plugin manifest "${context}" (expected object): ${pluginPkgPath}`);
	}
	if (perm.policies !== undefined) {
		const entries = Array.isArray(perm.policies)
			? perm.policies
			: typeof perm.policies === "string"
				? [perm.policies]
				: null;
		if (!entries) {
			throw new Error(
				`Invalid plugin manifest "${context}.policies" (expected string or string[]): ${pluginPkgPath}`,
			);
		}
		for (const entry of entries) {
			if (typeof entry !== "string" || entry.trim().length === 0) {
				throw new Error(
					`Invalid plugin manifest "${context}.policies" entry (expected non-empty string): ${pluginPkgPath}`,
				);
			}
		}
	}
	if (perm.capabilities !== undefined) {
		if (!isRecord(perm.capabilities)) {
			throw new Error(`Invalid plugin manifest "${context}.capabilities" (expected object): ${pluginPkgPath}`);
		}
		for (const [capId, capVal] of Object.entries(perm.capabilities)) {
			if (capId.trim().length === 0 || Object.hasOwn(FORBIDDEN_OBJECT_KEYS, capId)) {
				throw new Error(`Invalid plugin manifest "${context}.capabilities" key "${capId}": ${pluginPkgPath}`);
			}
			if (!isRecord(capVal)) {
				throw new Error(
					`Invalid plugin manifest "${context}.capabilities.${capId}" (expected object): ${pluginPkgPath}`,
				);
			}
			if (typeof capVal.description !== "string") {
				throw new Error(
					`Invalid plugin manifest "${context}.capabilities.${capId}.description" (expected string): ${pluginPkgPath}`,
				);
			}
			if (
				capVal.default !== undefined &&
				capVal.default !== "approve" &&
				capVal.default !== "prompt" &&
				capVal.default !== "deny"
			) {
				throw new Error(
					`Invalid plugin manifest "${context}.capabilities.${capId}.default" (expected "approve" | "prompt" | "deny"): ${pluginPkgPath}`,
				);
			}
		}
	}
}

/** Validate a parsed plugin `package.json` and return its `omp`/`pi` manifest. */
function parsePluginPackage(
	raw: unknown,
	pluginPkgPath: string,
	strictErrors = true,
): { version: unknown; manifest?: PluginManifest } {
	if (!isRecord(raw)) {
		throw new Error(`Invalid plugin package.json (expected JSON object): ${pluginPkgPath}`);
	}
	const rawManifest = raw.omp ?? raw.pi;
	if (rawManifest !== undefined) {
		if (!isRecord(rawManifest)) {
			if (!strictErrors) return { version: raw.version, manifest: undefined };
			throw new Error(`Invalid plugin manifest (expected object): ${pluginPkgPath}`);
		}
		if (strictErrors) {
			validatePermissionConfig(rawManifest.permissions, "permissions", pluginPkgPath);
			if (rawManifest.settings !== undefined) {
				if (!isRecord(rawManifest.settings)) {
					throw new Error(`Invalid plugin manifest "settings" (expected object): ${pluginPkgPath}`);
				}
				for (const [k, v] of Object.entries(rawManifest.settings)) {
					if (!isRecord(v)) {
						throw new Error(`Invalid plugin manifest "settings.${k}" (expected object): ${pluginPkgPath}`);
					}
				}
			}
			if (rawManifest.features !== undefined) {
				if (!isRecord(rawManifest.features)) {
					throw new Error(`Invalid plugin manifest "features" (expected object): ${pluginPkgPath}`);
				}
				for (const [featName, featVal] of Object.entries(rawManifest.features)) {
					if (!isRecord(featVal)) {
						throw new Error(`Invalid plugin manifest "features.${featName}" (expected object): ${pluginPkgPath}`);
					}
					validatePermissionConfig(featVal.permissions, `features.${featName}.permissions`, pluginPkgPath);
				}
			}
		}
	}
	return { version: raw.version, manifest: rawManifest as PluginManifest | undefined };
}

/** Package names a parsed plugin root `package.json` declares. */
function rootDependencyNames(raw: unknown, pkgJsonPath: string, strictErrors = true): string[] {
	if (!isRecord(raw)) {
		if (!strictErrors) return [];
		throw new Error(`Invalid plugin root package.json (expected JSON object): ${pkgJsonPath}`);
	}
	if (raw.dependencies !== undefined && !isRecord(raw.dependencies)) {
		if (!strictErrors) return [];
		throw new Error(`Invalid plugin root package.json "dependencies" (expected object): ${pkgJsonPath}`);
	}
	return raw.dependencies !== undefined ? Object.keys(raw.dependencies) : [];
}

/**
 * Load project-local plugin overrides (checks .omp directory).
 */
async function loadProjectOverrides(cwd: string, strictErrors = false): Promise<ProjectPluginOverrides> {
	for (const overridesPath of getConfigDirPaths("plugin-overrides.json", { user: false, cwd })) {
		try {
			return parseProjectOverrides(await readBoundedRegularJson(overridesPath), overridesPath);
		} catch (err) {
			if (isEnoent(err)) continue;
			if (strictErrors) throw err;
			// Malformed or unreadable overrides would otherwise silently act
			// as {} — project-disabled plugins re-enable and project settings
			// vanish without a trace. Report it, then fall through like a
			// missing file so plugin collection still degrades gracefully.
			logger.warn("plugins: failed to load project plugin overrides, ignoring them", {
				path: overridesPath,
				error: String(err),
			});
		}
	}
	return {};
}
/**
 * A plugin root the process is not allowed to read is an environment
 * condition — a sandbox, restrictive permissions, or a manifest symlinked into
 * a denied path — not a broken configuration. Skip the root with a warning:
 * rethrowing aborts plugin tool-path collection, which fails agent and
 * subagent startup outright, and no plugin is worth that. A malformed manifest
 * still throws, because that one is the user's to fix.
 *
 * On Windows, a process under the RedirectionGuard mitigation (inherited from
 * Tern, sshd, …) is refused traversal of user-created junctions and symlinks
 * with ERROR_UNTRUSTED_MOUNT_POINT, which Bun does not map and surfaces as
 * `EUNKNOWN`. Plugins are linked as junctions on Windows, so that refusal is
 * the same environment condition. The match stays Windows-only so unmapped
 * errors elsewhere keep surfacing.
 */
function isUnreadableRoot(err: unknown): err is FsError {
	return isEacces(err) || hasFsCode(err, "EPERM") || (process.platform === "win32" && hasFsCode(err, "EUNKNOWN"));
}

interface CollectPluginsOptions {
	strictErrors?: boolean;
	perPluginErrors?: string[];
	extraFingerprintInputs?: PluginDiscoveryInputSpec[];
}

interface CollectedPluginsResult {
	plugins: ScopedInstalledPlugin[];
	runtimeConfig: PluginRuntimeConfig;
}

function recordPluginRootExtraFingerprint(
	extraInputs: PluginDiscoveryInputSpec[] | undefined,
	packageDir: string,
	pluginPkgPath?: string,
): void {
	if (!extraInputs) return;
	extraInputs.push({ path: packageDir, kind: "link" });
	if (pluginPkgPath) {
		extraInputs.push({ path: pluginPkgPath, kind: "link" });
		extraInputs.push({ path: pluginPkgPath, kind: "content" });
	}
	try {
		const realDir = fs.realpathSync(packageDir);
		extraInputs.push({ path: realDir, kind: "content" });
	} catch {
		// Missing or unreadable target is already represented by link/content signatures.
	}
}

/**
 * Per-root enumeration of plugins from `<root>/node_modules`,
 * `<root>/package.json#dependencies`, and `<root>/omp-plugins.lock.json#plugins`.
 * Honors `projectOverrides.disabled` and `projectOverrides.features`. Enforces
 * {@link MAX_PLUGINS_PER_ROOT} before touching per-package filesystem entries and
 * returns both the collected plugins and parsed `runtimeConfig`.
 */
async function collectPluginsAtRoot(
	root: string,
	projectOverrides: ProjectPluginOverrides,
	scope: "user" | "project",
	options: CollectPluginsOptions = {},
): Promise<CollectedPluginsResult> {
	const { strictErrors = false, perPluginErrors, extraFingerprintInputs } = options;

	let depsKeys: string[] = [];
	let hasPackageManifest = false;
	const pkgJsonPath = path.join(root, "package.json");
	try {
		depsKeys = rootDependencyNames(await readBoundedRegularJson(pkgJsonPath), pkgJsonPath, strictErrors);
		hasPackageManifest = true;
	} catch (err) {
		// Linked-only setups may have no `<root>/package.json` yet — that's
		// fine, the lockfile still records the link.
		if (isUnreadableRoot(err)) {
			if (strictErrors) throw err;
			logger.warn("plugins: skipping unreadable plugin root", { root, path: pkgJsonPath });
			return { plugins: [], runtimeConfig: normalizePluginRuntimeConfig({}) };
		}
		if (!isEnoent(err)) throw err;
	}

	const lockPath = path.join(root, "omp-plugins.lock.json");
	let runtimeConfig: PluginRuntimeConfig;
	try {
		const rawLock = await readBoundedRegularJson(lockPath);
		runtimeConfig = strictErrors ? parseRuntimeConfig(rawLock, lockPath) : parseLenientRuntimeConfig(rawLock);
	} catch (err) {
		if (isUnreadableRoot(err)) {
			if (strictErrors) throw err;
			logger.warn("plugins: skipping unreadable plugin root", { root, path: lockPath });
			return { plugins: [], runtimeConfig: normalizePluginRuntimeConfig({}) };
		}
		if (!isEnoent(err)) throw err;
		runtimeConfig = normalizePluginRuntimeConfig({});
	}
	// Union: dependencies (npm/marketplace installs) ∪ runtime-config plugins
	// (links + already-recorded installs). Set preserves first-seen order,
	// putting deps before link-only entries for deterministic output.
	const dependencyNames = new Set(depsKeys);
	const names = new Set<string>(dependencyNames);
	for (const name of Object.keys(runtimeConfig.plugins)) {
		names.add(name);
	}
	if (strictErrors && names.size > MAX_PLUGINS_PER_ROOT) {
		throw new Error(`Plugin root "${root}" exceeds maximum plugin budget (${names.size} > ${MAX_PLUGINS_PER_ROOT})`);
	}

	const isSymlink = async (target: string): Promise<boolean> => {
		try {
			return (await fs.promises.lstat(target)).isSymbolicLink();
		} catch (err) {
			if (isEnoent(err)) return false;
			// In non-strict mode, unreadable means unclassifiable and the caller
			// only asks in order to keep a lockfile-only entry: skip with its own warning.
			if (isUnreadableRoot(err) && !strictErrors) return false;
			throw err;
		}
	};
	const plugins: ScopedInstalledPlugin[] = [];
	for (const name of names) {
		const packageDir = resolvePluginPackageDir(root, name);
		if (!packageDir) {
			const msg = `Invalid plugin package name: ${JSON.stringify(name)}`;
			if (perPluginErrors) {
				perPluginErrors.push(`plugin "${name}": ${msg}`);
			} else if (strictErrors) {
				throw new Error(msg);
			} else {
				logger.warn("plugins: skipping invalid plugin package name", { name, root });
			}
			continue;
		}

		// When a package manifest exists, a lockfile-only entry is legitimate
		// only for linked plugins (`omp plugin link`, marketplace runtime
		// registration), which are symlinks into node_modules. Without a
		// manifest, retain the established lockfile-only directory layout.
		if (hasPackageManifest && !dependencyNames.has(name)) {
			let linked = false;
			try {
				linked = await isSymlink(packageDir);
			} catch (err) {
				recordPluginRootExtraFingerprint(extraFingerprintInputs, packageDir);
				if (perPluginErrors) {
					perPluginErrors.push(`plugin "${name}": ${errorMessage(err)}`);
					continue;
				}
				throw err;
			}
			if (!linked) {
				logger.warn("plugins: skipping stale lockfile entry not declared in package.json", {
					name,
					root,
				});
				continue;
			}
		}

		const pluginPkgPath = path.join(packageDir, "package.json");
		let version: string | undefined;
		let manifest: PluginManifest | undefined;
		try {
			const parsed = parsePluginPackage(await readBoundedRegularJson(pluginPkgPath), pluginPkgPath, strictErrors);
			if (typeof parsed.version === "string") version = parsed.version;
			manifest = parsed.manifest;
			if (manifest && version !== undefined) {
				manifest.version = version;
			}
		} catch (err) {
			// Lockfile entry without a corresponding node_modules tree means the
			// link was deleted out from under us; skip silently.
			if (isEnoent(err)) {
				if (extraFingerprintInputs) {
					extraFingerprintInputs.push({ path: pluginPkgPath, kind: "link" });
				}
				continue;
			}
			recordPluginRootExtraFingerprint(extraFingerprintInputs, packageDir, pluginPkgPath);
			// One unreadable or malformed plugin does not invalidate its siblings, so skip
			// just this one — loudly, because unlike a deleted link it is a
			// plugin the user still expects to load.
			if (perPluginErrors) {
				perPluginErrors.push(`plugin "${name}": ${errorMessage(err)}`);
				continue;
			}
			if (!strictErrors) {
				if (isUnreadableRoot(err)) {
					logger.warn("plugins: skipping unreadable plugin", {
						name,
						root,
						path: pluginPkgPath,
						code: err.code,
					});
				} else {
					logger.warn("plugins: skipping malformed plugin", {
						name,
						root,
						path: pluginPkgPath,
						error: errorMessage(err),
					});
				}
				continue;
			}
			throw err;
		}
		if (!manifest) {
			// Not an omp plugin, skip
			continue;
		}
		const runtimeState = Object.hasOwn(runtimeConfig.plugins, name) ? runtimeConfig.plugins[name] : undefined;

		// Check if disabled globally
		if (runtimeState && !runtimeState.enabled) {
			continue;
		}

		// Check if disabled in project
		if (projectOverrides.disabled?.includes(name)) {
			continue;
		}

		// Resolve enabled features (project overrides take precedence)
		const enabledFeatures =
			(projectOverrides.features && Object.hasOwn(projectOverrides.features, name)
				? projectOverrides.features[name]
				: undefined) ??
			runtimeState?.enabledFeatures ??
			null;
		plugins.push({
			name,
			version: version ?? "0.0.0",
			path: packageDir,
			scope,
			manifest,
			enabledFeatures,
			enabled: true,
		});
	}

	return { plugins, runtimeConfig };
}

/**
 * Get list of enabled plugins with their resolved configurations.
 *
 * Enumerates two plugin roots in order: the user root
 * (`getPluginsDir(home)`) and, when a project anchor (`.omp/` or `.git/`)
 * exists at or above `cwd`, the project root
 * (`<projectAnchor>/.omp/plugins`). Each root contributes the union of its
 * `package.json#dependencies` and `omp-plugins.lock.json#plugins`. Project
 * entries shadow user entries with the same package name, matching the
 * shadow semantics of `MarketplaceManager.listInstalledPlugins`.
 *
 * The optional `home` parameter pins the user plugins root for callers that
 * need to enumerate plugins relative to a non-default home (tests with a
 * tempdir, discovery loaders threaded with `LoadContext.home`).
 */
export async function getEnabledPlugins(cwd: string, opts: { home?: string } = {}): Promise<ScopedInstalledPlugin[]> {
	const { home } = opts;
	const cacheKey = enabledPluginsCacheKey(cwd, home);
	const cached = enabledPluginsCache.get(cacheKey);
	if (cached) return cached;

	const loadPromise = loadEnabledPlugins(cwd, home);
	enabledPluginsCache.set(cacheKey, loadPromise);
	try {
		return await loadPromise;
	} catch (err) {
		if (enabledPluginsCache.get(cacheKey) === loadPromise) {
			enabledPluginsCache.delete(cacheKey);
		}
		throw err;
	}
}

async function resolveDistinctProjectPluginRoot(cwd: string, userRoot: string): Promise<string | undefined> {
	const projectRegistryPath = await resolveActiveProjectRegistryPath(cwd);
	if (!projectRegistryPath) return undefined;
	const projectRoot = path.dirname(projectRegistryPath);
	return normalizePathForComparison(projectRoot) !== normalizePathForComparison(userRoot) ? projectRoot : undefined;
}

interface OperatorPluginsDiscovery {
	runtimeConfig: PluginRuntimeConfig;
	userPlugins: ScopedInstalledPlugin[];
	extraInputs: PluginDiscoveryInputSpec[];
	operatorError?: string;
}

interface ProjectPluginsDiscovery {
	projectOverrides: ProjectPluginOverrides;
	projectPlugins: ScopedInstalledPlugin[];
	extraInputs: PluginDiscoveryInputSpec[];
	projectError?: string;
}

interface ScopedPluginsDiscovery extends OperatorPluginsDiscovery, ProjectPluginsDiscovery {
	userRoot: string;
}

const appendError = (existing: string | undefined, msg: string): string => (existing ? `${existing}; ${msg}` : msg);

async function discoverOperatorPluginsScoped(
	userRoot: string,
	opts: { strictErrors?: boolean; collectFingerprints?: boolean } = {},
): Promise<OperatorPluginsDiscovery> {
	const strictErrors = opts.strictErrors ?? false;
	let runtimeConfig = normalizePluginRuntimeConfig({});
	let userPlugins: ScopedInstalledPlugin[] = [];
	let operatorError: string | undefined;
	const extraInputs: PluginDiscoveryInputSpec[] = [];

	try {
		const perPluginErrors = strictErrors ? [] : undefined;
		const collected = await collectPluginsAtRoot(userRoot, {}, "user", {
			strictErrors,
			perPluginErrors,
			extraFingerprintInputs: opts.collectFingerprints ? extraInputs : undefined,
		});
		userPlugins = collected.plugins;
		runtimeConfig = collected.runtimeConfig;
		for (const msg of perPluginErrors ?? []) operatorError = appendError(operatorError, msg);
	} catch (err) {
		if (!strictErrors) throw err;
		const msg = errorMessage(err);
		operatorError = appendError(operatorError, msg);
		logger.warn("permissions: failed to discover user plugin policies", { userRoot, err: msg });
	}

	return { runtimeConfig, userPlugins, extraInputs, operatorError };
}

async function discoverProjectPluginsScoped(
	cwd: string | undefined,
	userRoot: string,
	opts: { strictErrors?: boolean; collectFingerprints?: boolean } = {},
): Promise<ProjectPluginsDiscovery> {
	const strictErrors = opts.strictErrors ?? false;
	let projectOverrides: ProjectPluginOverrides = {};
	let projectPlugins: ScopedInstalledPlugin[] = [];
	let projectError: string | undefined;
	const extraInputs: PluginDiscoveryInputSpec[] = [];

	if (cwd === undefined) {
		return { projectOverrides, projectPlugins, extraInputs, projectError };
	}

	try {
		projectOverrides = await loadProjectOverrides(cwd, strictErrors);
	} catch (err) {
		if (!strictErrors) throw err;
		const msg = errorMessage(err);
		projectError = appendError(projectError, msg);
		logger.warn("permissions: failed to load project plugin overrides", { cwd, err: msg });
	}

	try {
		const projectRoot = await resolveDistinctProjectPluginRoot(cwd, userRoot);
		if (projectRoot) {
			const perPluginErrors = strictErrors ? [] : undefined;
			const collected = await collectPluginsAtRoot(projectRoot, projectOverrides, "project", {
				strictErrors,
				perPluginErrors,
				extraFingerprintInputs: opts.collectFingerprints ? extraInputs : undefined,
			});
			projectPlugins = collected.plugins;
			for (const msg of perPluginErrors ?? []) projectError = appendError(projectError, msg);
		}
	} catch (err) {
		if (!strictErrors) throw err;
		const msg = errorMessage(err);
		projectError = appendError(projectError, msg);
		logger.warn("permissions: failed to discover project plugin policies", { cwd, err: msg });
	}

	return { projectOverrides, projectPlugins, extraInputs, projectError };
}

/**
 * Enumerate user (operator) and distinct project plugin roots independently.
 * In non-strict mode (`loadEnabledPlugins`), errors propagate or degrade per existing loader rules;
 * in strict mode (`discoverPluginPolicies`), user and project failures are isolated into
 * `operatorError` and `projectError` so a broken project tree never suppresses operator plugins.
 */
async function discoverScopedPlugins(
	cwd: string,
	opts: { home?: string; strictErrors?: boolean } = {},
): Promise<ScopedPluginsDiscovery> {
	const userRoot = getPluginsDir(opts.home);
	const [op, proj] = await Promise.all([
		discoverOperatorPluginsScoped(userRoot, opts),
		discoverProjectPluginsScoped(cwd, userRoot, opts),
	]);
	return {
		userRoot,
		runtimeConfig: op.runtimeConfig,
		userPlugins: op.userPlugins,
		projectOverrides: proj.projectOverrides,
		projectPlugins: proj.projectPlugins,
		extraInputs: [...op.extraInputs, ...proj.extraInputs],
		operatorError: op.operatorError,
		projectError: proj.projectError,
	};
}

async function loadEnabledPlugins(cwd: string, home?: string): Promise<ScopedInstalledPlugin[]> {
	const { userPlugins, projectPlugins, projectOverrides } = await discoverScopedPlugins(cwd, { home });
	const disabled = new Set(projectOverrides.disabled ?? []);
	const filteredUser = userPlugins
		.filter(plugin => !disabled.has(plugin.name))
		.map(plugin => {
			const featureOverride =
				projectOverrides.features && Object.hasOwn(projectOverrides.features, plugin.name)
					? projectOverrides.features[plugin.name]
					: undefined;
			return featureOverride !== undefined ? { ...plugin, enabledFeatures: featureOverride } : plugin;
		});

	if (projectPlugins.length === 0) return filteredUser;
	if (filteredUser.length === 0) return projectPlugins;

	// Project entries shadow user entries with the same package name.
	const merged = new Map<string, ScopedInstalledPlugin>();
	for (const plugin of filteredUser) merged.set(plugin.name, plugin);
	for (const plugin of projectPlugins) merged.set(plugin.name, plugin);
	return Array.from(merged.values());
}

/**
 * Enabled plugins of the user root from operator inputs alone: the user lockfile's
 * enable state and features, never project `disabled`/`features` overrides or
 * same-name project installs. Operator-provenance extension discovery uses it so a
 * repository cannot hide a user plugin's policy factories.
 */
export async function getOperatorPlugins(opts: { home?: string } = {}): Promise<ScopedInstalledPlugin[]> {
	return (await collectPluginsAtRoot(getPluginsDir(opts.home), {}, "user")).plugins;
}

// =============================================================================
// Path Resolution
// =============================================================================

const MANIFEST_ENTRY_MODULE_EXTENSIONS = [".ts", ".js", ".mjs", ".cjs"];
const MANIFEST_ENTRY_INDEX_NAMES = MANIFEST_ENTRY_MODULE_EXTENSIONS.map(ext => `index${ext}`);

/** `.d.ts` / `.d.mts` / `.d.cts` TypeScript declaration files — never loadable as modules. */
const DECLARATION_FILE_RE = /\.d\.[mc]?ts$/;

/** A loadable module file: a .ts/.js/.mjs/.cjs that is not a declaration file. */
function isModuleFile(name: string): boolean {
	return MANIFEST_ENTRY_MODULE_EXTENSIONS.includes(path.extname(name)) && !DECLARATION_FILE_RE.test(name);
}

const PLUGIN_EXTENSION_DIRECTORY_OPTIONS = {
	indexNames: MANIFEST_ENTRY_INDEX_NAMES,
	isScanFile: isModuleFile,
	sortChildren: true,
};

/**
 * Resolve a plugin manifest entry to the loadable module files it names:
 * - a file entry → that file
 * - a directory:
 *   - when `expandDirectory` (the `extensions` key), resolved by
 *     {@link resolveExtensionDirectory} — its own package.json `omp`/`pi`
 *     `extensions`, then a direct index, then a one-level scan of
 *     sub-extensions — matching the pi `extensions/<name>/index.ts` convention
 *     and OMP's configured-directory (`-e`) extension loader
 *   - otherwise (tools/hooks/commands) only a direct index.{ts,js,mjs,cjs}.
 *     The sub-extension scan and the `omp`/`pi` `extensions` manifest are
 *     extensions-specific and must not hijack a non-extension directory entry
 *     (e.g. a `tools: "."` entry must still resolve `./index.ts`).
 *
 * Returns an empty array when nothing loadable exists at `joined`, letting
 * callers flag a missing entry instead of silently dropping it.
 */
function resolveManifestEntryFiles(joined: string, expandDirectory: boolean): string[] {
	let stats: fs.Stats;
	try {
		stats = fs.statSync(joined);
	} catch {
		return [];
	}
	if (!stats.isDirectory()) {
		return [joined];
	}
	if (expandDirectory) {
		return resolveExtensionDirectory(joined, PLUGIN_EXTENSION_DIRECTORY_OPTIONS).files;
	}
	const index = findExtensionDirectoryIndex(joined, MANIFEST_ENTRY_INDEX_NAMES);
	return index ? [index] : [];
}

/**
 * Generic path resolver for plugin manifest entries (tools, hooks, commands, extensions).
 * Handles both single-string and string[] base entries, plus feature-specific entries.
 */
function resolvePluginPaths(plugin: InstalledPlugin, key: "tools" | "hooks" | "commands" | "extensions"): string[] {
	const resolved: string[] = [];
	for (const entry of resolvePluginManifestEntries(plugin, key)) {
		if (entry.resolvedPath) {
			resolved.push(entry.resolvedPath);
		}
	}
	return resolved;
}

/**
 * Declared manifest entries paired with their resolved file path. Returns one
 * record per declared entry — base entries first, then enabled-feature entries
 * — so callers (e.g. install-time validation) can detect manifest entries that
 * point at missing files instead of silently skipping them like
 * {@link resolvePluginPaths} does.
 */
export function resolvePluginManifestEntries(
	plugin: InstalledPlugin,
	key: "tools" | "hooks" | "commands" | "extensions",
): Array<{ entry: string; resolvedPath: string | null }> {
	const declared: Array<{ entry: string; resolvedPath: string | null }> = [];
	const manifest = plugin.manifest;

	const expandDirectory = key === "extensions";
	// Manifest JSON is untrusted: an entry can be an object, number, or null
	// despite the `string` type. Report it as unresolved instead of letting
	// `path.join` throw and abort loading every extension.
	const resolveEntry = (entry: unknown): Array<{ entry: string; resolvedPath: string | null }> => {
		if (typeof entry !== "string") {
			logger.warn("plugins: ignoring non-string manifest entry", { plugin: plugin.name, key, entry });
			return [{ entry: JSON.stringify(entry), resolvedPath: null }];
		}
		const files = resolveManifestEntryFiles(path.join(plugin.path, entry), expandDirectory);
		return files.length > 0 ? files.map(resolvedPath => ({ entry, resolvedPath })) : [{ entry, resolvedPath: null }];
	};

	const base = manifest[key];
	if (base) {
		const entries = Array.isArray(base) ? base : [base];
		for (const entry of entries) {
			declared.push(...resolveEntry(entry));
		}
	}

	for (const feat of activePluginFeatures(manifest, plugin.enabledFeatures)) {
		const featEntries = feat[key];
		if (!featEntries) continue;
		for (const entry of featEntries) {
			declared.push(...resolveEntry(entry));
		}
	}
	return declared;
}

export function resolvePluginToolPaths(plugin: InstalledPlugin): string[] {
	return resolvePluginPaths(plugin, "tools");
}

export function resolvePluginHookPaths(plugin: InstalledPlugin): string[] {
	return resolvePluginPaths(plugin, "hooks");
}

export function resolvePluginCommandPaths(plugin: InstalledPlugin): string[] {
	return resolvePluginPaths(plugin, "commands");
}

export function resolvePluginExtensionPaths(plugin: InstalledPlugin): string[] {
	return resolvePluginPaths(plugin, "extensions");
}

// =============================================================================
// Aggregated Discovery
// =============================================================================

/**
 * Get all tool paths from all enabled plugins.
 */
export async function getAllPluginToolPaths(cwd: string): Promise<string[]> {
	const plugins = await getEnabledPlugins(cwd);
	const paths: string[] = [];

	for (const plugin of plugins) {
		paths.push(...resolvePluginToolPaths(plugin));
	}

	return paths;
}

/**
 * Get all hook paths from all enabled plugins.
 */
export async function getAllPluginHookPaths(cwd: string): Promise<string[]> {
	const plugins = await getEnabledPlugins(cwd);
	const paths: string[] = [];

	for (const plugin of plugins) {
		paths.push(...resolvePluginHookPaths(plugin));
	}

	return paths;
}

/**
 * Get all command paths from all enabled plugins.
 */
export async function getAllPluginCommandPaths(cwd: string): Promise<string[]> {
	const plugins = await getEnabledPlugins(cwd);
	const paths: string[] = [];

	for (const plugin of plugins) {
		paths.push(...resolvePluginCommandPaths(plugin));
	}

	return paths;
}

function activePluginFeatures(manifest: PluginManifest, enabledFeatures: string[] | null): PluginFeature[] {
	if (!isRecord(manifest.features)) return [];
	if (enabledFeatures === null) {
		return Object.values(manifest.features).filter(feat => isRecord(feat) && Boolean(feat.default));
	}
	const features = manifest.features;
	const out: PluginFeature[] = [];
	for (const name of enabledFeatures) {
		if (!Object.hasOwn(features, name)) continue;
		const feat = features[name];
		if (isRecord(feat)) out.push(feat);
	}
	return out;
}

function collectDeclaredPolicySources(plugin: InstalledPlugin): unknown[] {
	const sources: unknown[] = [];
	if (plugin.manifest.permissions !== undefined) {
		if (!isRecord(plugin.manifest.permissions)) {
			throw new Error(`Plugin "${plugin.name}" manifest permissions must be an object`);
		}
		if (plugin.manifest.permissions.policies !== undefined) {
			sources.push(plugin.manifest.permissions.policies);
		}
	}
	if (plugin.manifest.features !== undefined && !isRecord(plugin.manifest.features)) {
		throw new Error(`Plugin "${plugin.name}" manifest features must be an object`);
	}
	for (const feat of activePluginFeatures(plugin.manifest, plugin.enabledFeatures)) {
		if (feat.permissions !== undefined) {
			if (!isRecord(feat.permissions)) {
				throw new Error(`Plugin "${plugin.name}" feature permissions must be an object`);
			}
			if (feat.permissions.policies !== undefined) {
				sources.push(feat.permissions.policies);
			}
		}
	}
	return sources;
}

function collectPluginPolicyExtraFingerprint(plugin: InstalledPlugin, extraInputs: PluginDiscoveryInputSpec[]): void {
	const pluginRoot = path.resolve(plugin.path);
	extraInputs.push({ path: pluginRoot, kind: "link" });
	extraInputs.push({ path: pluginRoot, kind: "content" });
	try {
		const realRoot = fs.realpathSync(pluginRoot);
		extraInputs.push({ path: realRoot, kind: "content" });
	} catch {
		// Unresolvable plugin root will fail closed in resolvePluginPolicyPaths.
	}
	let sources: unknown[];
	try {
		sources = collectDeclaredPolicySources(plugin);
	} catch {
		return;
	}
	let count = 0;
	for (const source of sources) {
		const entries = Array.isArray(source) ? source : typeof source === "string" ? [source] : null;
		if (!entries) continue;
		for (const entry of entries) {
			if (count >= MAX_POLICIES_PER_PLUGIN) return;
			count += 1;
			if (typeof entry !== "string" || entry.trim().length === 0 || path.isAbsolute(entry)) continue;
			const resolved = path.resolve(pluginRoot, entry);
			if (!pathIsWithinLexical(pluginRoot, resolved)) continue;
			extraInputs.push({ path: resolved, kind: "link" });
			extraInputs.push({ path: resolved, kind: "content" });
		}
	}
}

/**
 * Return declared policy file/directory paths for an enabled plugin without dropping
 * missing or unreadable entries — Rust's fallible `collect_rego_paths` validates,
 * recursively walks directories with depth/size/cycle limits, and fails closed on missing entries.
 */
export function resolvePluginPolicyPaths(plugin: InstalledPlugin): string[] {
	const sources = collectDeclaredPolicySources(plugin);
	const raw: string[] = [];
	for (const source of sources) {
		const entries = Array.isArray(source) ? source : typeof source === "string" ? [source] : null;
		if (!entries) {
			throw new Error(`Plugin "${plugin.name}" policies must be a string or string[]`);
		}
		if (raw.length + entries.length > MAX_POLICIES_PER_PLUGIN) {
			throw new Error(
				`Plugin "${plugin.name}" exceeds maximum policy entry budget (${raw.length + entries.length} > ${MAX_POLICIES_PER_PLUGIN})`,
			);
		}
		for (const entry of entries) {
			if (typeof entry !== "string" || entry.trim().length === 0) {
				throw new Error(`Plugin "${plugin.name}" policy entry must be a non-empty string`);
			}
			raw.push(entry);
		}
	}

	const pluginRoot = path.resolve(plugin.path);
	let canonicalPluginRoot: string;
	try {
		canonicalPluginRoot = fs.realpathSync(pluginRoot);
	} catch (err) {
		if (!isEnoent(err)) throw err;
		canonicalPluginRoot = pluginRoot;
	}
	const out: string[] = [];
	for (const entry of raw) {
		if (path.isAbsolute(entry)) {
			throw new Error(`Plugin "${plugin.name}" policy path must be relative to plugin root: ${entry}`);
		}
		const resolved = path.resolve(pluginRoot, entry);
		if (!pathIsWithinLexical(pluginRoot, resolved)) {
			throw new Error(`Plugin "${plugin.name}" policy path escapes plugin root: ${entry}`);
		}
		if (!pathIsWithin(pluginRoot, resolved, { throughMissing: true })) {
			throw new Error(`Plugin "${plugin.name}" policy path resolves via symlink outside plugin root: ${entry}`);
		}
		try {
			const realTarget = fs.realpathSync(resolved);
			if (!pathIsWithin(canonicalPluginRoot, realTarget)) {
				throw new Error(`Plugin "${plugin.name}" policy path resolves via symlink outside plugin root: ${entry}`);
			}
		} catch (err) {
			if (!isEnoent(err)) throw err;
			try {
				if (fs.lstatSync(resolved).isSymbolicLink()) {
					const linkTarget = fs.readlinkSync(resolved);
					const resolvedTarget = path.resolve(path.dirname(resolved), linkTarget);
					let canonicalParent = path.dirname(resolved);
					try {
						canonicalParent = fs.realpathSync(canonicalParent);
					} catch (parentErr) {
						if (!isEnoent(parentErr)) throw parentErr;
					}
					const canonicalTarget = path.resolve(canonicalParent, linkTarget);
					if (
						!pathIsWithin(canonicalPluginRoot, resolvedTarget, { throughMissing: true }) ||
						!pathIsWithin(canonicalPluginRoot, canonicalTarget, { throughMissing: true })
					) {
						throw new Error(
							`Plugin "${plugin.name}" policy path resolves via symlink outside plugin root: ${entry}`,
						);
					}
				}
			} catch (lstatErr) {
				if (!isEnoent(lstatErr)) throw lstatErr;
			}
		}
		out.push(resolved);
	}
	return out;
}

export interface ScopedPluginPolicies {
	pluginName: string;
	scope: "user" | "project";
	pluginRoot?: string;
	paths: string[];
	authoritySettings: Record<string, unknown>;
	configSettings: Record<string, unknown>;
}

function stripSecretSettings(
	manifest: InstalledPlugin["manifest"],
	raw: Record<string, unknown>,
	extraSecretKeys?: ReadonlySet<string>,
): Record<string, unknown> {
	const schema = isRecord(manifest.settings) ? manifest.settings : {};
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(raw)) {
		if (Object.hasOwn(FORBIDDEN_OBJECT_KEYS, k)) continue;
		const def = Object.hasOwn(schema, k) ? schema[k] : undefined;
		if ((isRecord(def) && def.secret) || extraSecretKeys?.has(k)) continue;
		Object.defineProperty(out, k, {
			value: v,
			enumerable: true,
			writable: true,
			configurable: true,
		});
	}
	return out;
}

function secretSettingKeys(manifest: InstalledPlugin["manifest"]): Set<string> {
	const keys = new Set<string>();
	if (!isRecord(manifest.settings)) return keys;
	for (const [k, def] of Object.entries(manifest.settings)) {
		if (Object.hasOwn(FORBIDDEN_OBJECT_KEYS, k)) continue;
		if (isRecord(def) && def.secret) keys.add(k);
	}
	return keys;
}

function pathMayExistSync(filePath: string): boolean {
	try {
		fs.lstatSync(filePath);
		return true;
	} catch (err) {
		return !isEnoent(err);
	}
}

function rootHasManifestSync(root: string): boolean {
	return (
		pathMayExistSync(path.join(root, "package.json")) || pathMayExistSync(path.join(root, "omp-plugins.lock.json"))
	);
}

/**
 * Fast synchronous probe: `false` only when neither the user root nor any candidate project plugin
 * root (including legacy `PI_CONFIG_DIR` roots) has a manifest, lockfile, or `plugin-overrides.json`.
 * `true` means plugin discovery may find policies or errors, so callers must run async discovery.
 */
export function hasAnyPluginTreeSync(cwd: string | undefined, home?: string): boolean {
	const normalizedCwd = cwd === undefined ? undefined : normalizePolicyDiscoveryCwd(cwd);
	if (
		normalizedCwd !== undefined &&
		getConfigDirPaths("plugin-overrides.json", { user: false, cwd: normalizedCwd }).some(pathMayExistSync)
	) {
		return true;
	}
	if (rootHasManifestSync(getPluginsDir(home))) return true;
	if (normalizedCwd === undefined) return false;
	return projectPluginRootCandidates(normalizedCwd, home).some(rootHasManifestSync);
}

async function readUserPluginManifest(userRoot: string, pluginName: string): Promise<PluginManifest | undefined> {
	const packageDir = resolvePluginPackageDir(userRoot, pluginName);
	if (!packageDir) return undefined;
	const pkgPath = path.join(packageDir, "package.json");
	try {
		const { version, manifest } = parsePluginPackage(await readBoundedRegularJson(pkgPath), pkgPath);
		if (!manifest) return undefined;
		return { ...manifest, version: typeof version === "string" ? version : "0.0.0" };
	} catch (err) {
		if (!isEnoent(err)) {
			logger.warn("plugins: failed to read user plugin manifest for settings scrubbing", {
				plugin: pluginName,
				path: pkgPath,
				err: errorMessage(err),
			});
		}
		return undefined;
	}
}

export interface PluginPolicyDiscoveryResult {
	policies: ScopedPluginPolicies[];
	operatorError?: string;
	projectError?: string;
}

/**
 * Return a fresh cached plugin policy discovery result synchronously, or `{ policies: [] }`
 * when no plugin manifests/overrides exist on disk. Returns `undefined` when async discovery
 * is required (cold or invalidated cache with a plugin tree present).
 */
export function getCachedPluginPolicies(
	cwd: string,
	opts: { home?: string } = {},
): PluginPolicyDiscoveryResult | undefined {
	const normalizedCwd = normalizePolicyDiscoveryCwd(cwd);
	const key = `${normalizedCwd ?? ""}\0${opts.home === undefined ? "" : path.resolve(opts.home)}`;
	const fresh = getFreshPluginPoliciesCacheEntry(key);
	if (fresh) return fresh;
	if (!hasAnyPluginTreeSync(normalizedCwd, opts.home)) return { policies: [] };
	return undefined;
}

/**
 * Enumerate policy-bearing plugins with strict operator/project trust and error isolation:
 * - User-root and project-root discovery fail independently so a malformed project plugin tree
 *   can never suppress operator plugins or downgrade operator denies.
 * - Operator (`user`) plugins are enumerated solely from the user root with NO project
 *   `disabled`/feature overrides and CANNOT be shadowed by same-name project installations.
 * - Global lockfile settings are ONLY exposed when scrubbed against the owning user manifest
 *   (read even if the user plugin is disabled); an untrusted project manifest can never authorize
 *   release of global settings.
 */
export async function discoverPluginPolicies(
	cwd: string,
	opts: { home?: string } = {},
): Promise<PluginPolicyDiscoveryResult> {
	const normalizedCwd = normalizePolicyDiscoveryCwd(cwd);
	const key = `${normalizedCwd ?? ""}\0${opts.home === undefined ? "" : path.resolve(opts.home)}`;
	const fresh = await getFreshPluginPoliciesCacheEntryAsync(key);
	if (fresh) return fresh;

	const userRoot = getPluginsDir(opts.home);
	let verifiedOperator:
		| {
				fingerprint: PluginDiscoveryFingerprint;
				runtimeConfig: PluginRuntimeConfig;
				userPlugins: ScopedInstalledPlugin[];
				policies: ScopedPluginPolicies[];
				error?: string;
		  }
		| undefined;
	let verifiedProject:
		| {
				fingerprint: PluginDiscoveryFingerprint;
				projectOverrides: ProjectPluginOverrides;
				policies: ScopedPluginPolicies[];
				error?: string;
		  }
		| undefined;

	const maxAttempts = 3;
	for (let attempt = 0; attempt < maxAttempts; attempt++) {
		const epoch = pluginPoliciesEpoch;
		if (verifiedOperator && !(await isPluginDiscoveryFingerprintFreshAsync(verifiedOperator.fingerprint))) {
			verifiedOperator = undefined;
			verifiedProject = undefined;
		}
		if (verifiedProject && !(await isPluginDiscoveryFingerprintFreshAsync(verifiedProject.fingerprint))) {
			verifiedProject = undefined;
		}

		let attemptOperator = verifiedOperator;
		if (!attemptOperator) {
			const baseOpFingerprint = await captureOperatorPluginDiscoveryFingerprint(opts.home);
			const opDiscovery = await discoverOperatorPluginsScoped(userRoot, {
				strictErrors: true,
				collectFingerprints: true,
			});
			const opPolicies: ScopedPluginPolicies[] = [];
			let opError = opDiscovery.operatorError;
			const opExtraInputs: PluginDiscoveryInputSpec[] = [...opDiscovery.extraInputs];

			for (const plugin of opDiscovery.userPlugins) {
				collectPluginPolicyExtraFingerprint(plugin, opExtraInputs);
				try {
					const paths = resolvePluginPolicyPaths(plugin);
					if (paths.length === 0) continue;
					const rawGlobal = Object.hasOwn(opDiscovery.runtimeConfig.settings, plugin.name)
						? opDiscovery.runtimeConfig.settings[plugin.name]
						: undefined;
					const globalRaw = isRecord(rawGlobal) ? rawGlobal : {};
					const authoritySettings = stripSecretSettings(plugin.manifest, globalRaw);
					opPolicies.push({
						pluginName: plugin.name,
						scope: "user",
						pluginRoot: path.resolve(plugin.path),
						paths,
						authoritySettings,
						configSettings: authoritySettings,
					});
				} catch (err) {
					const msg = errorMessage(err);
					opError = appendError(opError, msg);
					logger.warn("permissions: failed to materialize user plugin policy", {
						plugin: plugin.name,
						err: msg,
					});
				}
			}

			const fullOpFingerprint = await mergePluginDiscoveryFingerprintAsync(baseOpFingerprint, opExtraInputs);
			if (epoch === pluginPoliciesEpoch && (await isPluginDiscoveryFingerprintFreshAsync(fullOpFingerprint))) {
				attemptOperator = {
					fingerprint: fullOpFingerprint,
					runtimeConfig: opDiscovery.runtimeConfig,
					userPlugins: opDiscovery.userPlugins,
					policies: opPolicies,
					error: opError,
				};
				verifiedOperator = attemptOperator;
				verifiedProject = undefined;
			}
		}

		const runtimeConfig = attemptOperator?.runtimeConfig ?? normalizePluginRuntimeConfig({});
		const userPlugins = attemptOperator?.userPlugins ?? [];
		const userByName = new Map(userPlugins.map(p => [p.name, p]));

		let attemptProject = verifiedProject;
		if (!attemptProject) {
			const baseProjFingerprint = await captureProjectPluginDiscoveryFingerprint(normalizedCwd, opts.home);
			const projDiscovery = await discoverProjectPluginsScoped(normalizedCwd, userRoot, {
				strictErrors: true,
				collectFingerprints: true,
			});
			const projPolicies: ScopedPluginPolicies[] = [];
			let projError = projDiscovery.projectError;
			const projExtraInputs: PluginDiscoveryInputSpec[] = [...projDiscovery.extraInputs];

			// Project overrides for user plugins only merge into effective configSettings when user settings exist.
			const projectPluginSettings = (pluginName: string): Record<string, unknown> => {
				const raw =
					isRecord(projDiscovery.projectOverrides.settings) &&
					Object.hasOwn(projDiscovery.projectOverrides.settings, pluginName)
						? projDiscovery.projectOverrides.settings[pluginName]
						: undefined;
				return isRecord(raw) ? raw : {};
			};

			for (const plugin of projDiscovery.projectPlugins) {
				collectPluginPolicyExtraFingerprint(plugin, projExtraInputs);
				const userPkgDir = resolvePluginPackageDir(userRoot, plugin.name);
				if (userPkgDir) {
					const userPkgPath = path.join(userPkgDir, "package.json");
					projExtraInputs.push({ path: userPkgPath, kind: "link" }, { path: userPkgPath, kind: "content" });
				}
				try {
					const paths = resolvePluginPolicyPaths(plugin);
					if (paths.length === 0) continue;
					const rawGlobal = Object.hasOwn(runtimeConfig.settings, plugin.name)
						? runtimeConfig.settings[plugin.name]
						: undefined;
					const globalRaw = isRecord(rawGlobal) ? rawGlobal : {};
					const projRaw = projectPluginSettings(plugin.name);
					const userManifest =
						userByName.get(plugin.name)?.manifest ?? (await readUserPluginManifest(userRoot, plugin.name));
					const userSecrets = userManifest ? secretSettingKeys(userManifest) : undefined;
					const projectSecrets = secretSettingKeys(plugin.manifest);
					// Never scrub retained global lockfile settings against an untrusted project manifest,
					// while still applying secret flags declared by either manifest.
					const safeGlobal = userManifest ? stripSecretSettings(userManifest, globalRaw, projectSecrets) : {};
					const safeProject = stripSecretSettings(plugin.manifest, projRaw, userSecrets);
					projPolicies.push({
						pluginName: plugin.name,
						scope: "project",
						pluginRoot: path.resolve(plugin.path),
						paths,
						authoritySettings: {},
						configSettings: { ...safeGlobal, ...safeProject },
					});
				} catch (err) {
					const msg = errorMessage(err);
					projError = appendError(projError, msg);
					logger.warn("permissions: failed to materialize project plugin policy", {
						plugin: plugin.name,
						err: msg,
					});
				}
			}

			const fullProjFingerprint = await mergePluginDiscoveryFingerprintAsync(baseProjFingerprint, projExtraInputs);
			if (epoch === pluginPoliciesEpoch && (await isPluginDiscoveryFingerprintFreshAsync(fullProjFingerprint))) {
				attemptProject = {
					fingerprint: fullProjFingerprint,
					projectOverrides: projDiscovery.projectOverrides,
					policies: projPolicies,
					error: projError,
				};
				verifiedProject = attemptProject;
			}
		}

		// Re-check operator freshness in case user files changed while project discovery ran.
		if (attemptOperator && !(await isPluginDiscoveryFingerprintFreshAsync(attemptOperator.fingerprint))) {
			verifiedOperator = undefined;
			attemptOperator = undefined;
			verifiedProject = undefined;
			attemptProject = undefined;
		}

		if (epoch !== pluginPoliciesEpoch) {
			const populated = await getFreshPluginPoliciesCacheEntryAsync(key);
			if (populated) return populated;
			verifiedOperator = undefined;
			verifiedProject = undefined;
			continue;
		}

		if (attemptOperator && attemptProject) {
			const policies: ScopedPluginPolicies[] = [];
			const projOverridesSettings = attemptProject.projectOverrides.settings;
			for (const opPolicy of attemptOperator.policies) {
				const userPlugin = userByName.get(opPolicy.pluginName);
				const rawProj =
					isRecord(projOverridesSettings) && Object.hasOwn(projOverridesSettings, opPolicy.pluginName)
						? projOverridesSettings[opPolicy.pluginName]
						: undefined;
				if (userPlugin && isRecord(rawProj)) {
					policies.push({
						...opPolicy,
						configSettings: {
							...opPolicy.authoritySettings,
							...stripSecretSettings(userPlugin.manifest, rawProj),
						},
					});
				} else {
					policies.push(opPolicy);
				}
			}
			policies.push(...attemptProject.policies);
			const result: PluginPolicyDiscoveryResult = {
				policies,
				...(attemptOperator.error ? { operatorError: attemptOperator.error } : {}),
				...(attemptProject.error ? { projectError: attemptProject.error } : {}),
			};
			pluginPoliciesCache.set(key, {
				result,
				operatorFingerprint: attemptOperator.fingerprint,
				projectFingerprint: attemptProject.fingerprint,
			});
			return result;
		}
	}

	if (verifiedOperator && (await isPluginDiscoveryFingerprintFreshAsync(verifiedOperator.fingerprint))) {
		return {
			policies: verifiedOperator.policies,
			...(verifiedOperator.error ? { operatorError: verifiedOperator.error } : {}),
			projectError: "Project plugin policy discovery raced with concurrent plugin changes",
		};
	}

	return {
		policies: [],
		operatorError: "Operator plugin policy discovery raced with concurrent plugin changes",
		...(verifiedProject?.error
			? { projectError: verifiedProject.error }
			: !verifiedProject
				? { projectError: "Project plugin policy discovery raced with concurrent plugin changes" }
				: {}),
	};
}

/**
 * Get plugin settings for use in tool/hook contexts.
 * Merges global settings with project overrides.
 */
export async function getPluginSettings(pluginName: string, cwd: string): Promise<Record<string, unknown>> {
	const runtimeConfig = await loadRuntimeConfig();
	const projectOverrides = await loadProjectOverrides(cwd);

	const rawGlobal = Object.hasOwn(runtimeConfig.settings, pluginName) ? runtimeConfig.settings[pluginName] : undefined;
	const rawProject =
		projectOverrides.settings && Object.hasOwn(projectOverrides.settings, pluginName)
			? projectOverrides.settings[pluginName]
			: undefined;
	const global = isRecord(rawGlobal) ? rawGlobal : {};
	const project = isRecord(rawProject) ? rawProject : {};

	return { ...global, ...project };
}
