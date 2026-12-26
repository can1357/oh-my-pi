/**
 * Update CLI command handler.
 *
 * Handles `omp update` to check for and install updates.
 * Uses the installer that owns the active omp executable when it can be detected.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { applyBinaryPatch } from "@oh-my-pi/pi-natives";
import {
	$which,
	$whichAll,
	APP_NAME,
	compareVersions,
	formatBytes,
	getProjectDir,
	getUpdateStateDir,
	isCompiledBinary,
	isEnoent,
	isRecord,
	logger,
	pathIsWithinLexical,
	ptree,
	VERSION,
	WhichCachePolicy,
} from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { type FileLockHandle, tryAcquireFileLock, withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { $ } from "bun";
import { Settings, settings } from "../config/settings";
import {
	isTimeoutError,
	isUnsupportedProxyError,
	unsupportedProxyMessage,
	withTimeoutSignal,
} from "../utils/fetch-timeout";
import {
	BUILD_DOWNLOAD_TIMEOUT_MS,
	type BuildAnswer,
	type BuildPatch,
	downloadBuildFile,
	type Fetch,
	fetchBuild,
	type UpdateChannel,
} from "./build-service";
import { isSourceCheckout, managedInstallName } from "./managed-install";
import {
	DEFAULT_NPM_REGISTRY,
	loadNpmRegistryResolver,
	type NpmRegistry,
	type NpmRegistryResolver,
	npmRegistryPackageUrl,
} from "./npm-registry";

import { cfgUpdateChannel } from "../modes/settings";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

export { isSourceCheckout };

const PACKAGE = "@oh-my-pi/pi-coding-agent";
const HOMEBREW_FORMULA = "can1357/tap/omp";
const MISE_TOOL = "github:can1357/oh-my-pi";
const MISE_SHORTHAND = "oh-my-pi";
const NIX_STORE_DIR = "/nix/store";
const RELEASE_METADATA_TIMEOUT_MS = 30_000;
const UPDATE_PROBE_TIMEOUT_MS = 10_000;

/**
 * Core native addon package. Bumped in lock-step with {@link PACKAGE} so the
 * version sentinel the loader looks up at runtime matches the `.node` on
 * disk; see {@link buildBunInstallArgs} for why this must be installed
 * explicitly rather than inherited as a transitive dependency.
 */
const NATIVES_PACKAGE = "@oh-my-pi/pi-natives";

/**
 * Platform tags the release pipeline publishes as
 * `@oh-my-pi/pi-natives-<tag>` leaves. Mirrors `SUPPORTED_PLATFORMS` in
 * `packages/natives/native/loader-state.js` and `LEAF_TARGETS` in
 * `packages/natives/scripts/gen-npm-packages.ts`; kept here as the local
 * source of truth so the update path stays free of cross-package imports.
 */
const SUPPORTED_NATIVE_TAGS: ReadonlySet<string> = new Set([
	"linux-x64",
	"linux-arm64",
	"darwin-x64",
	"darwin-arm64",
	"win32-x64",
	"win32-arm64",
]);

function currentNativeTag(): string {
	return `${process.platform}-${process.arch}`;
}

/**
 * Live progress of an install, for callers that display it (the auto-update
 * banner). `installing` covers the binary swap and package-manager runs, which
 * report no byte count.
 */
export type UpdateProgress =
	| { phase: "downloading"; version: string; received: number; total: number }
	| { phase: "installing"; version: string };

/** Receives {@link UpdateProgress} while an update installs. */
export type UpdateProgressListener = (progress: UpdateProgress) => void;

/** Distribution channel advertised by a release's published npm manifest. */
export type ReleaseDist = "npm" | "binary";

/** npm package names a release installs: the agent package and its natives companion. */
export interface ReleasePackages {
	pkg: string;
	natives: string;
}

/** Parsed `omp.rename` pointer: the new agent package name and optional new natives name. */
export interface ReleaseRename {
	pkg: string;
	natives?: string;
}

const CURRENT_PACKAGES: ReleasePackages = { pkg: PACKAGE, natives: NATIVES_PACKAGE };

export interface ReleaseInfo {
	tag: string;
	version: string;
	/** Parsed `omp.dist` from the registry manifest; undefined when absent. */
	dist?: ReleaseDist;
	/** npm names to install, resolved after following any `omp.rename` pointers. */
	packages: ReleasePackages;
	/**
	 * Registry URL the version was resolved from; bun/npm installs pin to it
	 * so the install sees the same catalog as the check. See #1686.
	 */
	registry: string;
}

/**
 * Parse the `omp.dist` field from a published package manifest.
 *
 * Forward-compatibility contract with future releases: a release that is not
 * installable as an npm package (e.g. a native rewrite) publishes
 * `"omp": { "dist": "binary" }` in its package.json. Any value other than
 * "npm" — including values this updater does not know yet — maps to "binary"
 * so already-deployed updaters never run a package-manager install against a
 * release that no longer supports it.
 */
export function resolveReleaseDist(manifest: unknown): ReleaseDist | undefined {
	if (!isRecord(manifest) || !isRecord(manifest.omp)) return undefined;
	const dist = manifest.omp.dist;
	if (dist === undefined) return undefined;
	return dist === "npm" ? "npm" : "binary";
}

/**
 * Parse the `omp.rename` pointer from a published package manifest.
 *
 * Forward-compatibility contract for renaming the npm package: the final
 * version published under an old name is a stub whose manifest carries
 * `"omp": { "rename": { "package": "<new-agent-pkg>", "natives": "<new-natives-pkg>" }, "dist": "binary" }`.
 * Updaters that understand `rename` follow the pointer and resolve the
 * release from the renamed package instead ({@link getLatestRelease});
 * older deployed updaters ignore it and take the `dist: "binary"` escape
 * hatch, replacing the install with the standalone release binary rather than
 * installing the stub via bun/npm.
 *
 * The renamed package's own manifest MUST declare `"dist": "npm"` (so
 * package-manager installs stay package-managed across a major bump) and
 * MUST continue the old version line (a version reset would compare as
 * "already up to date" against the running build).
 */
export function resolveReleaseRename(manifest: unknown): ReleaseRename | undefined {
	if (!isRecord(manifest) || !isRecord(manifest.omp)) return undefined;
	const rename = manifest.omp.rename;
	if (!isRecord(rename) || typeof rename.package !== "string" || rename.package.length === 0) return undefined;
	const natives = rename.natives;
	return {
		pkg: rename.package,
		natives: typeof natives === "string" && natives.length > 0 ? natives : undefined,
	};
}

function majorVersion(version: string): number {
	const major = Number.parseInt(version, 10);
	return Number.isNaN(major) ? 0 : major;
}

/**
 * Whether the update must bypass bun/npm and install the release binary.
 *
 * An explicit `omp.dist` wins in both directions. Without one, a release with
 * a higher major than the running build is assumed not npm-installable: the
 * runtime may have changed out from under the package layout, and the pinned
 * `@oh-my-pi/pi-natives*` companions ({@link buildBunInstallArgs}) may not
 * exist at that version, which would strand bun/npm-managed installs behind a
 * hard install failure. Homebrew and mise installs are unaffected — both
 * already install the standalone release binaries.
 */
export function shouldForceBinaryUpdate(
	release: { version: string; dist?: ReleaseDist },
	currentVersion: string = VERSION,
): boolean {
	if (release.dist !== undefined) return release.dist === "binary";
	return majorVersion(release.version) > majorVersion(currentVersion);
}

/** Result from running the installed binary and parsing its reported version. */
export interface InstalledVersionVerification {
	ok: boolean;
	actual?: string;
	path?: string;
}

/** Paths and verifier used while replacing a downloaded binary update. */
export interface BinaryReplacementOptions {
	targetPath: string;
	tempPath: string;
	backupPath: string;
	expectedVersion: string;
	verifyInstalledVersion: (expectedVersion: string) => Promise<InstalledVersionVerification>;
}

async function getBunGlobalBinDir(): Promise<string | undefined> {
	if (!$which("bun")) return undefined;
	try {
		const result = await $`bun pm bin -g`.quiet().nothrow();
		if (result.exitCode !== 0) return undefined;
		const output = result.text().trim();
		return output.length > 0 ? output : undefined;
	} catch {
		return undefined;
	}
}

async function getNpmGlobalBinDir(): Promise<string | undefined> {
	if (!$which("npm")) return undefined;
	try {
		const result = await $`npm prefix -g`.quiet().nothrow();
		if (result.exitCode !== 0) return undefined;
		const prefix = result.text().trim();
		if (prefix.length === 0) return undefined;
		return process.platform === "win32" ? prefix : path.join(prefix, "bin");
	} catch {
		return undefined;
	}
}

async function getHomebrewFormulaPrefix(): Promise<string | undefined> {
	if (!$which("brew")) return undefined;
	for (const formula of [HOMEBREW_FORMULA, APP_NAME]) {
		try {
			const result = await $`brew --prefix ${formula}`.quiet().nothrow();
			if (result.exitCode !== 0) continue;
			const output = result.text().trim();
			if (output.length > 0) return output;
		} catch {}
	}
	return undefined;
}

async function getMiseBinDirs(tool: string): Promise<string[]> {
	try {
		const result = await $`mise bin-paths ${tool}`.quiet().nothrow();
		if (result.exitCode !== 0) return [];
		return result
			.text()
			.split(/\r?\n/)
			.map(line => line.trim())
			.filter(line => line.length > 0);
	} catch {
		return [];
	}
}

function isMiseShim(filePath: string): boolean {
	return isPathInDirectory(filePath, path.join(getMiseDataDir(), "shims"));
}

/**
 * The launcher that `ompPath` runs: the active install's when `ompPath` is a
 * mise shim, else `ompPath` itself. A shim mise cannot resolve is returned as is.
 */
async function followMiseShim(ompPath: string): Promise<string> {
	if (!isMiseShim(ompPath) || !$which("mise")) return ompPath;
	const which = await $`mise which ${APP_NAME}`.quiet().nothrow();
	return (which.exitCode === 0 && which.text().trim()) || ompPath;
}

/**
 * Name of the mise tool that owns the `omp` at `ompPath`, or `undefined` when
 * mise does not own it. `launcher` is what `ompPath` runs ({@link followMiseShim}).
 * omp can be configured under any tool name (the `oh-my-pi` registry shorthand,
 * `github:`, `npm:`, an alias), so the name comes from mise rather than a fixed
 * list. mise also names the runtime (`node`) for a global package installed into
 * it; that omp belongs to the package manager, and upgrading the runtime would
 * drop it. A shim is owned only while a mise tool providing omp is active;
 * otherwise it runs the next `omp` on PATH.
 */
async function getMiseTool(ompPath: string, launcher: string): Promise<string | undefined> {
	if (!$which("mise")) return undefined;
	const isShim = isMiseShim(ompPath);
	if (!isShim && !isPathInDirectory(ompPath, getMiseInstallsDir(getMiseDataDir()))) return undefined;
	// Only a runtime's bin dir holds npm or bun next to omp. The shims dir holds
	// every tool, so an unresolved shim says nothing about its owner.
	const binDir = path.dirname(launcher);
	if (!isMiseShim(launcher) && ($which("npm", { PATH: binDir }) || $which("bun", { PATH: binDir }))) return undefined;
	const which = await $`mise which ${APP_NAME} --plugin`.quiet().nothrow();
	const active = which.exitCode === 0 ? which.text().trim() : "";
	if (isShim) return active || undefined;
	// With several tools providing omp, PATH can select a different install than `mise which`.
	for (const tool of new Set([active, MISE_SHORTHAND, MISE_TOOL])) {
		if (!tool) continue;
		const dirs = await getMiseBinDirs(tool);
		if (dirs.some(dir => isPathInDirectory(ompPath, dir))) return tool;
	}
	return undefined;
}

function getMiseInstallsDir(dataDir: string): string {
	const override = process.env.MISE_INSTALLS_DIR;
	return override && override.length > 0 ? override : path.join(dataDir, "installs");
}

function getMiseDataDir(): string {
	const override = process.env.MISE_DATA_DIR;
	if (override && override.length > 0) return override;
	if (process.platform === "win32") {
		const localAppData = process.env.LOCALAPPDATA;
		if (localAppData && localAppData.length > 0) return path.join(localAppData, "mise");
	}
	const xdgDataHome = process.env.XDG_DATA_HOME;
	if (xdgDataHome && xdgDataHome.length > 0) return path.join(xdgDataHome, "mise");
	return path.join(os.homedir(), ".local", "share", "mise");
}

function normalizePathForComparison(filePath: string): string {
	const normalized = path.normalize(filePath);
	if (process.platform === "win32") return normalized.toLowerCase();
	return normalized;
}

function tryRealpath(p: string): string | undefined {
	try {
		return fs.realpathSync.native(p);
	} catch {
		return undefined;
	}
}

/**
 * Whether the running omp may install its own updates: not a source checkout
 * (git updates it), not kept by a managing app (Tern updates its omp itself),
 * and not in the Nix store. Judged from the running build alone, without the
 * package-manager probes `omp update` runs.
 */
export async function canSelfUpdate(): Promise<boolean> {
	if (isSourceCheckout()) return false;
	if (isPathInDirectory(isCompiledBinary() ? process.execPath : import.meta.dir, NIX_STORE_DIR)) return false;
	return (await managedInstallName(process.execPath)) === undefined;
}

function isSymlinkPath(p: string): boolean {
	try {
		return fs.lstatSync(p).isSymbolicLink();
	} catch {
		return false;
	}
}
/** Windows script shims (npm's launchers) that a native executable cannot overwrite. */
function isWindowsScriptLauncherPath(launcherPath: string): boolean {
	const extension = path.extname(launcherPath).toLowerCase();
	return extension === ".cmd" || extension === ".ps1" || extension === ".bat";
}

/**
 * Path of bun's Windows launcher metadata sidecar for `launcherPath`.
 *
 * `bun install -g` writes a `<name>.bunx` / `<name>.exe` pair: the `.exe` is a
 * generic shim and the `.bunx` names the package entrypoint it launches.
 */
function bunShimMarkerPath(launcherPath: string): string {
	const base = path.basename(launcherPath, path.extname(launcherPath));
	return path.join(path.dirname(launcherPath), `${base}.bunx`);
}
function isPathInDirectoryLexical(filePath: string, directoryPath: string): boolean {
	const normalizedPath = normalizePathForComparison(path.resolve(filePath));
	const normalizedDirectory = normalizePathForComparison(path.resolve(directoryPath));
	return pathIsWithinLexical(normalizedDirectory, normalizedPath);
}

function isPathInDirectory(filePath: string, directoryPath: string): boolean {
	if (isPathInDirectoryLexical(filePath, directoryPath)) return true;
	// Layer realpath resolution on top of the lexical guard. On Windows, ~/.bun
	// is a junction when Bun is installed via Scoop, so `bun pm bin -g` and the
	// PATH-resolved omp path can refer to the same directory through different
	// strings. path.resolve does not traverse junctions/symlinks; realpath does.
	// Resolve both the file and its parent directory: the file catches manager
	// links like Homebrew's `bin/omp -> Cellar/.../bin/omp`; the parent fallback
	// still tolerates fresh install paths where the file does not exist yet.
	const dirReal = tryRealpath(path.resolve(directoryPath));
	if (!dirReal) return false;
	const fileReal = tryRealpath(path.resolve(filePath));
	if (fileReal && isPathInDirectoryLexical(fileReal, dirReal)) return true;
	const fileDir = tryRealpath(path.dirname(path.resolve(filePath)));
	if (!fileDir) return false;
	const resolvedFile = path.join(fileDir, path.basename(filePath));
	return isPathInDirectoryLexical(resolvedFile, dirReal);
}

function isPathInManagerRoot(linkTarget: string, nodeModulesDir: string): boolean {
	if (isPathInDirectoryLexical(linkTarget, nodeModulesDir)) return true;
	// Resolve only the manager root. Resolving the link target itself would
	// follow globally linked packages into their checkout and lose ownership.
	const nodeModulesReal = tryRealpath(path.resolve(nodeModulesDir));
	return nodeModulesReal !== undefined && isPathInDirectoryLexical(linkTarget, nodeModulesReal);
}

function resolveNpmGlobalNodeModulesDir(globalBinDir: string | undefined): string | undefined {
	if (!globalBinDir) return undefined;
	if (process.platform === "win32") return path.join(globalBinDir, "node_modules");
	return path.join(path.dirname(globalBinDir), "lib", "node_modules");
}

function isManagerOwnedBinEntry(linkTarget: string | undefined, nodeModulesDir: string | undefined): boolean {
	// Non-symlink launchers and unreadable links retain the existing bin-dir
	// classification. A readable link must point through the manager's exact
	// global node_modules tree.
	return linkTarget === undefined || (nodeModulesDir !== undefined && isPathInManagerRoot(linkTarget, nodeModulesDir));
}

type UpdateMethod = "brew" | "nix" | "bun" | "npm" | "binary";

export interface UpdateMethodResolutionOptions {
	homebrewPrefix?: string;
	npmBinDir?: string;
	/** Bun's configured global package directory, independent of its bin directory. */
	bunGlobalDir?: string;
	/**
	 * Whether the resolved omp path is a plain file (the standalone binary)
	 * rather than a package-manager symlink. Stops a binary install from being
	 * misrouted to npm/bun when the global bin dir overlaps the installer's
	 * target directory.
	 */
	ompIsRegularFile?: boolean;
	/**
	 * Absolute path named by the bin entry's first symlink hop. This deliberately
	 * preserves a global package symlink instead of resolving into its checkout.
	 */
	ompLinkTarget?: string;
	/**
	 * Whether bun's launcher metadata (`<name>.bunx`) sits beside the resolved
	 * launcher. Bun writes that sidecar next to every `.exe` shim it installs, so
	 * its presence is what makes a regular-file launcher in bun's bin dir
	 * bun-managed rather than a standalone binary that took the launcher over.
	 */
	bunShimMarker?: boolean;
	/**
	 * Whether package-manager routing (bun/npm) is permitted. Binary-only
	 * releases pass `false`: a manager launcher then resolves to `"binary"` and
	 * is taken over in place rather than reinstalled through its manager. Defaults
	 * to `true` in {@link resolveUpdateMethod} so callers that only classify need
	 * not set it.
	 */
	allowPackageManagers?: boolean;
}

type UpdateTarget =
	| { method: "brew" }
	| { method: "mise"; tool: string }
	| { method: "nix" }
	| { method: "bun"; path?: string }
	| { method: "npm"; path?: string }
	| { method: "binary"; path: string; replacesSymlink: boolean; validateExistingTarget: boolean };

function resolveUpdateMethod(
	ompPath: string,
	bunBinDir: string | undefined,
	options: UpdateMethodResolutionOptions = {},
): UpdateMethod {
	const {
		allowPackageManagers = true,
		bunGlobalDir,
		bunShimMarker = false,
		homebrewPrefix,
		npmBinDir,
		ompIsRegularFile = false,
		ompLinkTarget,
	} = options;
	const launcherExtension = path.extname(ompPath).toLowerCase();
	const isWindowsScriptLauncher = isWindowsScriptLauncherPath(ompPath);
	if (isPathInDirectory(ompPath, NIX_STORE_DIR)) return "nix";
	if (homebrewPrefix && isPathInDirectory(ompPath, path.join(homebrewPrefix, "bin"))) return "brew";
	// A plain executable file in a package-manager bin dir is the standalone
	// binary the installer placed there, not an npm/bun-managed install (those
	// symlink into node_modules on POSIX). When the global bin dir overlaps the
	// installer's default (~/.local/bin), classifying by directory alone routes
	// a binary install through npm/bun, whose reinstall then collides with the
	// existing file (npm EEXIST). Fall through to binary replacement instead.
	// On Windows every launcher is a regular file, so ownership keys off the
	// manager's own artifacts instead: npm's script shims (`omp`, `omp.cmd`,
	// `omp.ps1`) and bun's `omp.bunx` sidecar. A bare `.exe` with neither is the
	// standalone binary a binary-only release installed over the launcher —
	// routing that back through bun reinstalls a package which no longer owns
	// the launcher, and bun silently tolerates failing to overwrite the running
	// `.exe` (EBUSY), so the install would stay pinned to the old version.
	const isWindowsManagedLauncher =
		process.platform === "win32" && (isWindowsScriptLauncher || launcherExtension === "" || bunShimMarker);
	const isStandaloneRegularFile = ompIsRegularFile && !isWindowsManagedLauncher;
	const bunNodeModulesDir = resolveBunGlobalNodeModulesDirFromLocations({
		globalDir: bunGlobalDir,
		globalBinDir: bunBinDir,
	});
	if (
		allowPackageManagers &&
		bunBinDir &&
		isPathInDirectory(ompPath, bunBinDir) &&
		!isStandaloneRegularFile &&
		isManagerOwnedBinEntry(ompLinkTarget, bunNodeModulesDir)
	) {
		return "bun";
	}
	const npmNodeModulesDir = resolveNpmGlobalNodeModulesDir(npmBinDir);
	if (
		allowPackageManagers &&
		npmBinDir &&
		isPathInDirectory(ompPath, npmBinDir) &&
		!isStandaloneRegularFile &&
		isManagerOwnedBinEntry(ompLinkTarget, npmNodeModulesDir)
	) {
		return "npm";
	}
	if (isWindowsScriptLauncher) return "npm";
	return "binary";
}

export function resolveUpdateMethodForTest(
	ompPath: string,
	bunBinDir: string | undefined,
	options: UpdateMethodResolutionOptions = {},
): UpdateMethod {
	return resolveUpdateMethod(ompPath, bunBinDir, options);
}

/** Resolve an update target from the concrete PATH entry selected by the shell. */
export function resolveUpdateTargetFromPath(
	ompPath: string,
	bunBinDir: string | undefined,
	options: UpdateMethodResolutionOptions & {
		allowPackageManagers: boolean;
		/** mise tool that owns `ompPath` (see {@link getMiseTool}); mise ownership wins over directory heuristics. */
		miseTool?: string;
	},
): UpdateTarget {
	if (options.miseTool) return { method: "mise", tool: options.miseTool };
	let ompIsRegularFile = false;
	let ompIsSymlink = false;
	let ompLinkTarget: string | undefined;
	let ompRealpath: string | undefined;
	const bunShimMarker = process.platform === "win32" && fs.existsSync(bunShimMarkerPath(ompPath));
	try {
		const stat = fs.lstatSync(ompPath);
		ompIsRegularFile = stat.isFile() && !stat.isSymbolicLink();
		ompIsSymlink = stat.isSymbolicLink();
		if (ompIsSymlink) {
			const rawTarget = fs.readlinkSync(ompPath);
			const linkDir = path.dirname(ompPath);
			ompLinkTarget = path.resolve(tryRealpath(linkDir) ?? linkDir, rawTarget);
			ompRealpath = tryRealpath(ompPath);
		}
	} catch {}

	const method = resolveUpdateMethod(ompPath, bunBinDir, {
		...options,
		bunShimMarker,
		ompIsRegularFile,
		ompLinkTarget,
	});
	if (method === "binary") {
		// A symlinked launcher created by bun/npm is taken over in place on a
		// binary-only release: routing through the manager is impossible, so the
		// standalone binary replaces the launcher and keeps the PATH entry live.
		// Every other symlink — a foreign alias, or an admin symlink into a
		// shared install — is self-healing: update the real binary it resolves
		// to and leave the launcher untouched, in every distribution channel.
		// The old channel gate clobbered these foreign launchers on binary-only
		// releases (EACCES on a root-owned link dir, or a stale split-brain copy
		// of the binary shadowing the shared install).
		const managerLauncher =
			ompIsSymlink &&
			!options.allowPackageManagers &&
			resolveUpdateMethod(ompPath, bunBinDir, {
				...options,
				allowPackageManagers: true,
				bunShimMarker,
				ompIsRegularFile,
				ompLinkTarget,
			}) !== "binary";
		const binaryPath = ompIsSymlink && !managerLauncher ? (ompRealpath ?? ompPath) : ompPath;
		return {
			method,
			path: binaryPath,
			replacesSymlink: ompIsSymlink && binaryPath === ompPath,
			validateExistingTarget: ompIsSymlink && !managerLauncher,
		};
	}
	if (method === "bun" || method === "npm") return { method, path: ompPath };
	return { method };
}
/** The omp an update acts on: what it runs and the mise tool that owns it, if any. */
interface EffectiveOmp {
	launcher: string;
	miseTool: string | undefined;
}

/** Resolve the effective `omp` on PATH, or `undefined` when there is none. */
async function resolveEffectiveOmp(): Promise<EffectiveOmp | undefined> {
	const ompPath = resolveOmpPath();
	if (!ompPath) return undefined;
	let launcher = await followMiseShim(ompPath);
	let miseTool = await getMiseTool(ompPath, launcher);
	// A shim with no active mise tool forwards to the next omp on PATH: update that one.
	// With none, stay on mise; a binary update would overwrite mise through the shim.
	if (!miseTool && $which("mise") && isMiseShim(launcher)) {
		const next = $whichAll(APP_NAME).find(candidate => !isMiseShim(candidate));
		if (next) {
			launcher = next;
			miseTool = await getMiseTool(next, next);
		} else {
			miseTool = MISE_TOOL;
		}
	}
	return { launcher, miseTool };
}

/**
 * Resolve how the running install should be updated.
 *
 * `allowPackageManagers: false` disables bun/npm routing — used for
 * binary-only releases, where reinstalling through a package manager is never
 * valid. The `bun pm bin -g` / `npm prefix -g` probes are then skipped unless
 * the launcher is a symlink, whose bin dirs distinguish a manager launcher
 * (taken over in place) from a foreign symlink (resolved to its real binary).
 * Homebrew/mise detection always runs: both managers install the standalone
 * release binaries and stay valid regardless of how the release is distributed.
 */
async function resolveUpdateTarget(options: {
	allowPackageManagers: boolean;
	omp: EffectiveOmp | undefined;
}): Promise<UpdateTarget> {
	const homebrewPrefix = await getHomebrewFormulaPrefix();
	const launcher = options.omp?.launcher;

	// Binary-only releases skip package-manager routing, but a symlinked
	// launcher still needs the manager bin dirs to tell a bun/npm launcher
	// (taken over in place) from a foreign symlink (resolved to its real
	// binary). A plain-file install never needs the distinction, so the common
	// case stays probe-free.
	const probeManagers = options.allowPackageManagers || (launcher !== undefined && isSymlinkPath(launcher));
	const bunBinDir = probeManagers ? await getBunGlobalBinDir() : undefined;
	const npmBinDir = probeManagers ? await getNpmGlobalBinDir() : undefined;

	if (launcher) {
		return resolveUpdateTargetFromPath(launcher, bunBinDir, {
			allowPackageManagers: options.allowPackageManagers,
			bunGlobalDir: probeManagers ? process.env.BUN_INSTALL_GLOBAL_DIR : undefined,
			homebrewPrefix,
			miseTool: options.omp?.miseTool,
			npmBinDir,
		});
	}

	if (bunBinDir) return { method: "bun" };

	throw new Error(`Could not resolve ${APP_NAME} binary path in PATH`);
}

/** Bound on `omp.rename` hops so a broken pointer chain cannot loop forever. */
const MAX_RENAME_HOPS = 3;

async function fetchLatestManifest(
	pkg: string,
	registry: NpmRegistry,
	timeoutMs: number,
	channel: UpdateChannel,
): Promise<{ version: string; manifest: Record<string, unknown> }> {
	const tag = channel === "canary" ? "canary" : "latest";
	const headers: Record<string, string> = { accept: "application/json" };
	if (registry.authorization) headers.authorization = registry.authorization;
	const origin = registry.url === DEFAULT_NPM_REGISTRY ? "" : ` from ${registry.url} (${registry.source})`;
	const get = async (url: string): Promise<Response> => {
		try {
			return await fetch(url, { headers, signal: withTimeoutSignal(timeoutMs) });
		} catch (err) {
			if (isTimeoutError(err)) {
				throw new Error(
					`Timed out fetching release info for ${pkg}${origin} after ${Math.round(timeoutMs / 1000)}s`,
					{ cause: err },
				);
			}
			if (isUnsupportedProxyError(err)) throw new Error(unsupportedProxyMessage(), { cause: err });
			throw err;
		}
	};
	const noCanary = () =>
		new Error(`No canary release has been published for ${pkg} yet. Try \`${APP_NAME} update --stable\`.`);

	const fromPackument = (packument: unknown): Record<string, unknown> => {
		const distTags = isRecord(packument) ? packument["dist-tags"] : undefined;
		const version = isRecord(distTags) ? distTags[tag] : undefined;
		if (typeof version !== "string") {
			if (channel === "canary") throw noCanary();
			throw new Error(`Malformed npm registry response for ${pkg}${origin}: missing dist-tags.${tag}`);
		}
		const versions = isRecord(packument) ? packument.versions : undefined;
		const manifest = isRecord(versions) ? versions[version] : undefined;
		if (!isRecord(manifest)) {
			throw new Error(`Malformed npm registry response for ${pkg}${origin}: missing versions.${version}`);
		}
		return manifest;
	};

	let response = await get(npmRegistryPackageUrl(registry, pkg, tag));
	let data: unknown;
	let useFullPackument = false;
	if (response.ok) {
		try {
			data = await response.json();
		} catch (err) {
			// Only a malformed body falls back; body-read timeouts and resets must surface.
			if (!origin || !(err instanceof SyntaxError)) throw err;
			useFullPackument = true;
		}
		const distTags = isRecord(data) ? data["dist-tags"] : undefined;
		if (isRecord(distTags)) {
			if (typeof distTags[tag] === "string" || !origin) {
				// Some registries answer the dist-tag shortcut with a full packument.
				data = fromPackument(data);
			} else {
				// Artifactory can add empty packument fields to a tagged manifest;
				// its full packument may select a different, installable version.
				useFullPackument = true;
			}
		} else if (origin && !(isRecord(data) && typeof data.version === "string")) {
			useFullPackument = true;
		}
	} else if (origin && [400, 404, 405].includes(response.status)) {
		useFullPackument = true;
	}
	if (useFullPackument) {
		// Not every registry implementation serves npmjs's `/<pkg>/<dist-tag>`
		// shortcut; the full packument is the one endpoint all of them share.
		response = await get(npmRegistryPackageUrl(registry, pkg));
		data = response.ok ? fromPackument(await response.json()) : undefined;
	}
	if (!response.ok) {
		if (response.status === 404 && channel === "canary") throw noCanary();
		const authHint =
			response.status === 401 || response.status === 403 ? "; check the registry credentials in your .npmrc" : "";
		throw new Error(
			`Failed to fetch release info for ${pkg}${origin}: ${response.status} ${response.statusText}${authHint}`,
		);
	}

	if (!isRecord(data) || typeof data.version !== "string") {
		throw new Error(`Malformed npm registry response for ${pkg}${origin}: missing version`);
	}
	return { version: data.version, manifest: data };
}

/**
 * Get the latest release info from the npm registry, following `omp.rename`
 * pointers ({@link resolveReleaseRename}) when the package has moved to a new
 * npm name. Version, dist, and install names all come from the final manifest
 * in the chain. This is the version source of package-manager installs (bun,
 * npm, Homebrew, mise, Nix); standalone binaries ask the build service
 * ({@link fetchBuild}) instead.
 *
 * The registry comes from the user's npm/bun configuration
 * ({@link loadNpmRegistryResolver}), so a configured feed is honored.
 */
export async function getLatestRelease(
	options: { timeoutMs?: number; channel?: UpdateChannel; registries?: NpmRegistryResolver } = {},
): Promise<ReleaseInfo> {
	const timeoutMs = options.timeoutMs ?? RELEASE_METADATA_TIMEOUT_MS;
	const channel = options.channel ?? "stable";
	const registries = options.registries ?? (await loadNpmRegistryResolver());
	const packages: ReleasePackages = { ...CURRENT_PACKAGES };
	const visited = new Set([packages.pkg]);
	let registry = registries(packages.pkg);
	let latest = await fetchLatestManifest(packages.pkg, registry, timeoutMs, channel);
	for (let hop = 0; hop < MAX_RENAME_HOPS; hop++) {
		const rename = resolveReleaseRename(latest.manifest);
		if (!rename || visited.has(rename.pkg)) break;
		visited.add(rename.pkg);
		packages.pkg = rename.pkg;
		if (rename.natives) packages.natives = rename.natives;
		registry = registries(packages.pkg);
		latest = await fetchLatestManifest(packages.pkg, registry, timeoutMs, channel);
	}

	return {
		tag: `v${latest.version}`,
		version: latest.version,
		dist: resolveReleaseDist(latest.manifest),
		packages,
		registry: registry.url,
	};
}

interface BunInstallCachePruneResult {
	scannedPackages: number;
	removedEntries: number;
}

interface BunCachePackageGroup {
	actualDirs: Map<string, string[]>;
	markerDir?: string;
	markerEntries: Map<string, string[]>;
}

function stripBunCacheVersionSuffix(name: string): string {
	const metadataIndex = name.indexOf("@@");
	return metadataIndex === -1 ? name : name.slice(0, metadataIndex);
}

async function readdirIfExists(dir: string): Promise<fs.Dirent[]> {
	try {
		return await fs.promises.readdir(dir, { withFileTypes: true });
	} catch (err) {
		if (isEnoent(err)) return [];
		throw err;
	}
}

function getBunCacheGroup(groups: Map<string, BunCachePackageGroup>, packageName: string): BunCachePackageGroup {
	let group = groups.get(packageName);
	if (!group) {
		group = { actualDirs: new Map(), markerEntries: new Map() };
		groups.set(packageName, group);
	}
	return group;
}

function addVersionPath(entries: Map<string, string[]>, version: string, entryPath: string): void {
	const paths = entries.get(version);
	if (paths) {
		paths.push(entryPath);
		return;
	}
	entries.set(version, [entryPath]);
}

async function addBunCacheActualDir(
	groups: Map<string, BunCachePackageGroup>,
	dirPath: string,
	packageNames: Set<string> | undefined,
): Promise<void> {
	try {
		// `fs.promises` rather than `Bun.file().json()`: on Windows, Bun's rejected read of a
		// missing file holds no loop handle, so the loop can drain mid-await (#13470).
		const manifest = JSON.parse(await fs.promises.readFile(path.join(dirPath, "package.json"), "utf8")) as Partial<
			Record<"name" | "version", unknown>
		>;
		if (typeof manifest.name !== "string" || typeof manifest.version !== "string") return;
		if (packageNames && !packageNames.has(manifest.name)) return;
		const group = getBunCacheGroup(groups, manifest.name);
		addVersionPath(group.actualDirs, manifest.version, dirPath);
	} catch (err) {
		if (isEnoent(err)) return;
		throw err;
	}
}

async function addBunCacheMarkerDir(
	groups: Map<string, BunCachePackageGroup>,
	packageName: string,
	markerDir: string,
	packageNames: Set<string> | undefined,
): Promise<void> {
	if (packageNames && !packageNames.has(packageName)) return;
	const markerEntries = await readdirIfExists(markerDir);
	const group = getBunCacheGroup(groups, packageName);
	group.markerDir = markerDir;
	for (const entry of markerEntries) {
		const cacheVersion = stripBunCacheVersionSuffix(entry.name);
		addVersionPath(group.markerEntries, cacheVersion, path.join(markerDir, entry.name));
	}
}

async function collectBunCacheGroups(
	cacheDir: string,
	packageNames: Set<string> | undefined,
): Promise<Map<string, BunCachePackageGroup>> {
	const groups = new Map<string, BunCachePackageGroup>();
	for (const entry of await readdirIfExists(cacheDir)) {
		if (!entry.isDirectory()) continue;
		const entryPath = path.join(cacheDir, entry.name);
		if (entry.name.startsWith("@")) {
			for (const scopedEntry of await readdirIfExists(entryPath)) {
				if (!scopedEntry.isDirectory()) continue;
				const scopedEntryPath = path.join(entryPath, scopedEntry.name);
				const versionSeparator = scopedEntry.name.lastIndexOf("@");
				if (versionSeparator === -1) {
					await addBunCacheMarkerDir(groups, `${entry.name}/${scopedEntry.name}`, scopedEntryPath, packageNames);
				} else {
					await addBunCacheActualDir(groups, scopedEntryPath, packageNames);
				}
			}
			continue;
		}
		const versionSeparator = entry.name.lastIndexOf("@");
		if (versionSeparator === -1) {
			await addBunCacheMarkerDir(groups, entry.name, entryPath, packageNames);
		} else {
			await addBunCacheActualDir(groups, entryPath, packageNames);
		}
	}
	return groups;
}

async function removeCacheEntries(paths: string[]): Promise<number> {
	for (const entryPath of paths) {
		await fs.promises.rm(entryPath, { recursive: true, force: true });
	}
	return paths.length;
}

/**
 * Prune Bun's package cache so each package keeps only its newest cached version.
 *
 * Bun stores package cache entries as both a package marker directory
 * (`react/19.2.6@@@1`) and a materialized package directory
 * (`react@19.2.6@@@1`). Global `omp` updates can leave one full copy per
 * release. The marker and materialized entries are removed together so the
 * cache stays internally consistent.
 */
export async function pruneBunInstallCache(
	cacheDir: string,
	packageNames?: Set<string>,
): Promise<BunInstallCachePruneResult> {
	const groups = await collectBunCacheGroups(cacheDir, packageNames);
	let scannedPackages = 0;
	let removedEntries = 0;
	for (const group of groups.values()) {
		if (group.actualDirs.size === 0) continue;
		scannedPackages++;
		let latestVersion: string | undefined;
		for (const version of group.actualDirs.keys()) {
			if (!latestVersion || compareVersions(version, latestVersion) > 0) latestVersion = version;
		}
		if (!latestVersion) continue;
		for (const [version, paths] of group.actualDirs) {
			if (version !== latestVersion) removedEntries += await removeCacheEntries(paths);
		}
		for (const [version, paths] of group.markerEntries) {
			if (version !== latestVersion) removedEntries += await removeCacheEntries(paths);
		}
	}
	return { scannedPackages, removedEntries };
}

async function resolveBunInstallCacheDir(): Promise<string | undefined> {
	try {
		const result = await $`bun pm cache`.quiet().nothrow();
		if (result.exitCode !== 0) return undefined;
		const output = result.text().trim();
		return output.length > 0 ? output : undefined;
	} catch {
		return undefined;
	}
}

interface BunGlobalInstallLocations {
	globalDir?: string;
	globalBinDir?: string;
	cacheDir?: string;
}

/** Resolve Bun's global node_modules root from explicit, default, or cache locations. */
export function resolveBunGlobalNodeModulesDirFromLocations({
	globalDir,
	globalBinDir,
	cacheDir,
}: BunGlobalInstallLocations): string | undefined {
	if (globalDir && globalDir.length > 0) return path.join(globalDir, "node_modules");
	if (globalBinDir && globalBinDir.length > 0) {
		return path.join(path.dirname(globalBinDir), "install", "global", "node_modules");
	}
	if (cacheDir && cacheDir.length > 0) {
		return path.join(path.dirname(cacheDir), "global", "node_modules");
	}
	return undefined;
}

async function resolveBunGlobalNodeModulesDir(cacheDir: string): Promise<string | undefined> {
	try {
		const result = await $`bun pm bin -g`.quiet().nothrow();
		const globalBinDir = result.exitCode === 0 ? result.text().trim() : undefined;
		return resolveBunGlobalNodeModulesDirFromLocations({
			globalDir: process.env.BUN_INSTALL_GLOBAL_DIR,
			globalBinDir,
			cacheDir,
		});
	} catch {
		return resolveBunGlobalNodeModulesDirFromLocations({
			globalDir: process.env.BUN_INSTALL_GLOBAL_DIR,
			cacheDir,
		});
	}
}

async function collectInstalledPackageNames(nodeModulesDir: string): Promise<Set<string>> {
	const packageNames = new Set<string>();
	for (const entry of await readdirIfExists(nodeModulesDir)) {
		if (!entry.isDirectory() || entry.name === ".bin") continue;
		if (entry.name.startsWith("@")) {
			for (const scopedEntry of await readdirIfExists(path.join(nodeModulesDir, entry.name))) {
				if (scopedEntry.isDirectory()) packageNames.add(`${entry.name}/${scopedEntry.name}`);
			}
			continue;
		}
		packageNames.add(entry.name);
	}
	return packageNames;
}

async function pruneBunCacheAfterGlobalInstall(): Promise<BunInstallCachePruneResult | undefined> {
	const cacheDir = await resolveBunInstallCacheDir();
	if (!cacheDir) return undefined;
	const globalNodeModulesDir = await resolveBunGlobalNodeModulesDir(cacheDir);
	const packageNames = globalNodeModulesDir
		? await collectInstalledPackageNames(globalNodeModulesDir)
		: new Set<string>();
	if (packageNames.size === 0 && !path.basename(cacheDir).toLowerCase().includes("omp")) return undefined;
	return await pruneBunInstallCache(cacheDir, packageNames.size === 0 ? undefined : packageNames);
}

/**
 * Resolve the path that `omp` maps to in the user's PATH.
 */
function resolveOmpPath(): string | undefined {
	return $which(APP_NAME) ?? undefined;
}

/**
 * Parse the version a launcher reports from `omp --version` output
 * (`omp/X.Y.Z`, or a prerelease such as `omp/X.Y.Z-canary.1`).
 *
 * The prerelease suffix is preserved so a correctly installed canary build
 * verifies as up to date instead of appearing to report a stale `X.Y.Z` and
 * being mistaken for an unreplaced launcher.
 */
export function parseReportedVersion(output: string): string | undefined {
	if (!output.startsWith(`${APP_NAME}/`)) return undefined;
	return output.slice(APP_NAME.length + 1).match(/^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/)?.[1];
}

async function reportedVersionAtPath(binaryPath: string): Promise<string | undefined> {
	try {
		const result = await $`${binaryPath} --version`.quiet().nothrow();
		if (result.exitCode !== 0) return undefined;
		return parseReportedVersion(result.text().trim());
	} catch {
		return undefined;
	}
}

/** Whether `filePath` starts like an ELF, PE, or Mach-O executable rather than a script. */
async function isNativeExecutable(filePath: string): Promise<boolean> {
	const head = Buffer.alloc(4);
	try {
		const file = await fs.promises.open(filePath, "r");
		try {
			if ((await file.read(head, 0, 4, 0)).bytesRead < 4) return false;
		} finally {
			await file.close();
		}
	} catch {
		return false;
	}
	if (head.toString("latin1") === "\x7fELF" || head.toString("latin1", 0, 2) === "MZ") return true;
	return [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe].includes(head.readUInt32BE(0));
}

/**
 * The installed version a binary update names to the build service
 * (`from_version`) so its answer carries a patch from that build: what
 * `targetPath` reports when it is a native executable, else the running
 * build's. A patch is applied only to a file whose SHA-256 is the patch's
 * base, so a wrong guess costs a whole-file download, never a broken install.
 */
async function installedBuildVersion(targetPath: string): Promise<string> {
	const real = tryRealpath(targetPath);
	if (isCompiledBinary() && real !== undefined && real === tryRealpath(process.execPath)) return VERSION;
	if (!(await isNativeExecutable(targetPath))) return VERSION;
	return (await reportedVersionAtPath(targetPath)) ?? VERSION;
}

/**
 * Run a specific binary and check if it reports the expected version.
 */
async function verifyBinaryAtPath(binaryPath: string, expectedVersion: string): Promise<InstalledVersionVerification> {
	const actual = await reportedVersionAtPath(binaryPath);
	return { ok: actual === expectedVersion, actual, path: binaryPath };
}

async function validateExistingUpdateTarget(targetPath: string): Promise<void> {
	let hasShebang = false;
	try {
		hasShebang = (await Bun.file(targetPath).slice(0, 2).text()) === "#!";
	} catch {}

	if (!hasShebang && (await reportedVersionAtPath(targetPath)) !== undefined) return;

	const reason = hasShebang
		? "is a shebang script, not an OMP binary"
		: "does not report an OMP version when run directly";
	throw new Error(
		`Refusing to replace ${targetPath}: the resolved foreign symlink target ${reason}. Point PATH directly at the OMP binary you want to update, or reinstall with: ${installerHint()}`,
	);
}

/**
 * Run the PATH-resolved omp binary and check if it reports the expected version.
 */
export async function verifyInstalledVersion(expectedVersion: string): Promise<InstalledVersionVerification> {
	// A fresh lookup: the install may have moved what PATH resolves to (a Windows
	// shim takeover retires `omp.cmd` for `omp.exe`) since the target was resolved.
	const ompPath = $which(APP_NAME, { cache: WhichCachePolicy.Fresh }) ?? undefined;
	if (!ompPath) return { ok: false };
	// A mise shim is a symlink to mise itself, which only acts as omp when run by the
	// shim's name: follow it to the install, or run an unresolved shim as is.
	const launcher = await followMiseShim(ompPath);
	const binaryPath = isMiseShim(launcher) ? launcher : (tryRealpath(launcher) ?? launcher);
	return await verifyBinaryAtPath(binaryPath, expectedVersion);
}

function printVerifiedVersion(expectedVersion: string, binaryPath?: string): void {
	const icon = currentTheme().symbols.symbol("status.success");
	const location = binaryPath ? ` at ${binaryPath}` : "";
	console.log(chalk.green(`\n${icon} Updated to ${expectedVersion}${location}`));
}

function formatVerificationFailure(result: InstalledVersionVerification, expectedVersion: string): string {
	if (result.actual) {
		return `${APP_NAME} at ${result.path} still reports ${result.actual} (expected ${expectedVersion})`;
	}
	return `could not verify updated version${result.path ? ` at ${result.path}` : ""}`;
}

/** Publish extension assets from a verified launcher, not from the process that updated it. */
export async function syncRelayAfterVerifiedUpdate(launcher: string | undefined): Promise<void> {
	if (!launcher) return;
	try {
		const result = await $`${launcher} browser-relay sync`.quiet().nothrow();
		if (result.exitCode !== 0) {
			logger.warn("browser relay sync after update failed", {
				launcher,
				exitCode: result.exitCode,
				error: result.stderr.toString().trim(),
			});
		}
	} catch (error) {
		logger.warn("browser relay sync after update failed", { launcher, error: String(error) });
	}
}

/** Report verification and publish assets only when the requested installed version was confirmed. */
async function finishVerifiedUpdate(result: InstalledVersionVerification, expectedVersion: string): Promise<void> {
	if (result.ok) {
		printVerifiedVersion(expectedVersion, result.path);
		await syncRelayAfterVerifiedUpdate(result.path);
		return;
	}
	console.log(chalk.yellow(`\nWarning: ${formatVerificationFailure(result, expectedVersion)}`));
	console.log(chalk.yellow(`You may need to reinstall: ${installerHint()}`));
}

async function unlinkIfExists(filePath: string): Promise<void> {
	try {
		await fs.promises.unlink(filePath);
	} catch (err) {
		if (!isEnoent(err)) throw err;
	}
}

/**
 * lsof's mount-table warning for a filesystem it cannot stat, e.g. an unreachable
 * Time Machine SMB share: `lsof: WARNING: can't stat() smbfs file system /Volumes/x`,
 * followed by indented detail lines. lsof prints it for every query on that host.
 */
const LSOF_UNSTATTABLE_MOUNT = /^lsof: WARNING: can't stat\(\) \S+ file system (.+)$/;

/**
 * Best-effort image-use probe on macOS. Errors and warnings retain the file, except
 * stat warnings for mounts that do not hold it: those say nothing about its users.
 */
async function executableAppearsUnused(filePath: string): Promise<boolean> {
	try {
		// Unlike -t, +w keeps lsof's diagnostics enabled.
		const result = await ptree.exec(["/usr/sbin/lsof", "+w", "--", filePath], {
			timeout: UPDATE_PROBE_TIMEOUT_MS,
			allowNonZero: true,
			stderr: "full",
		});
		if (result.exitCode !== 1 || result.stdout.length > 0) return false;
		if (result.stderr.length === 0) return true;
		// Never realpath the mounts: stat on an unreachable share can block.
		const target = await fs.promises.realpath(filePath);
		let warned = false;
		for (const line of result.stderr.trimEnd().split("\n")) {
			if (warned && /^\s/.test(line)) continue;
			const mount = LSOF_UNSTATTABLE_MOUNT.exec(line)?.[1];
			if (mount === undefined || pathIsWithinLexical(mount, target)) return false;
			warned = true;
		}
		return true;
	} catch {
		return false;
	}
}

/**
 * Remove a backup binary without letting the removal abort a completed update.
 *
 * On Windows the executable that was just moved aside is still mapped as the
 * running process image, so unlinking it fails with EPERM/EACCES until this
 * process exits (issue #845). On macOS the same unlink would instead succeed
 * while breaking the live process's TCC permission attribution — macOS
 * resolves grants against the executable's on-disk image path — so a `.bak`
 * still mapped by any process is retained for a later sweep. The replacement
 * and verification already succeeded by the time we get here, so every error
 * is swallowed; the leftover is reclaimed by {@link sweepStaleUpdateArtifacts}
 * on the next update once it is no longer in use. Returns whether the file is
 * gone.
 */
async function removeBackupBestEffort(filePath: string): Promise<boolean> {
	// macOS only, `.bak` only: a `.new` temp file is a download in progress,
	// never an installed image, and Windows/Linux locking is already handled by
	// the swallow below — so both stay ungated.
	if (process.platform === "darwin" && filePath.endsWith(".bak") && !(await executableAppearsUnused(filePath))) {
		return false;
	}
	try {
		await fs.promises.unlink(filePath);
		return true;
	} catch (err) {
		return isEnoent(err);
	}
}

/**
 * Best-effort removal of binary-update leftovers from earlier runs.
 *
 * Each self-update writes to `<binary>.<timestamp>.<pid>.new` and moves the
 * previous executable to `<binary>.<timestamp>.<pid>.bak` before swapping the
 * new one in. On Windows a backup cannot be deleted while the updating process
 * is alive (it is the running process image), so it is left for a later run to
 * reclaim once its owning process has exited. On macOS the sweep must also
 * spare a backup that any process still maps as its executable image —
 * unlinking it would break the live process's TCC permission attribution — so
 * a live image survives until its process exits. A `.new` temp file or a
 * `.patch` download (`<binary>.<timestamp>.<pid>.patch`) only survives a hard
 * kill mid-update; it is reaped once older than the download window, which a
 * live download cannot exceed without timing out and cleaning up after
 * itself — so a concurrent run's in-progress temp is never deleted. Legacy
 * fixed `<binary>.bak` / `<binary>.new` names (from before suffixes were made
 * unique) are matched too, so users upgrading from a buggy release get the
 * orphaned files cleaned up.
 */
export async function sweepStaleUpdateArtifacts(targetPath: string): Promise<void> {
	const dir = path.dirname(targetPath);
	const base = path.basename(targetPath);
	let entries: string[];
	try {
		entries = await fs.promises.readdir(dir);
	} catch {
		return;
	}
	const now = Date.now();
	for (const entry of entries) {
		if (!entry.startsWith(`${base}.`)) continue;
		const suffix = entry.endsWith(".bak")
			? ".bak"
			: entry.endsWith(".new")
				? ".new"
				: entry.endsWith(".patch")
					? ".patch"
					: undefined;
		if (!suffix) continue;
		// Legacy "<base><suffix>" → empty middle; new "<base>.<timestamp>.<pid><suffix>"
		// → dot-separated numeric run. Anything else is an unrelated file; patches
		// never had a legacy name, so a bare "<base>.patch" is not ours either.
		const middle = entry.slice(base.length + 1, entry.length - suffix.length);
		if (middle.length > 0 ? !/^\d+(\.\d+)*$/.test(middle) : suffix === ".patch") continue;
		const full = path.join(dir, entry);
		if (suffix !== ".bak") {
			// A temp file may belong to a concurrent update still downloading, so
			// only reap ones older than the download window.
			let mtimeMs: number;
			try {
				mtimeMs = (await fs.promises.stat(full)).mtimeMs;
			} catch {
				continue;
			}
			if (now - mtimeMs < BUILD_DOWNLOAD_TIMEOUT_MS) continue;
		}
		await removeBackupBestEffort(full);
	}
}

/**
 * Atomically replace the installed binary and roll back if version verification fails.
 */
export async function replaceBinaryForUpdate(options: BinaryReplacementOptions): Promise<InstalledVersionVerification> {
	let backupReady = false;
	try {
		// `backupPath` is unique per attempt (see updateViaBinaryAt), so this rename
		// never has to overwrite — or unlink — a possibly-locked leftover from an
		// earlier run. Renaming the running executable itself is permitted on
		// Windows; only deleting its still-mapped image is not.
		// A missing target is tolerated: repairing a launcher that a failed
		// package-manager reinstall removed installs the binary at a vacant
		// path. There is then nothing to restore, so a verification failure
		// leaves the new binary in place rather than the previous nothing.
		try {
			await fs.promises.rename(options.targetPath, options.backupPath);
			backupReady = true;
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}
		await fs.promises.rename(options.tempPath, options.targetPath);

		const verification = await options.verifyInstalledVersion(options.expectedVersion);
		if (!verification.ok) {
			throw new Error(
				`${formatVerificationFailure(verification, options.expectedVersion)}; restored previous ${APP_NAME} binary`,
			);
		}

		backupReady = false;
		// Swap done and verified. On Windows the backup is still the running
		// process image and cannot be unlinked until this process exits, and on
		// macOS unlinking the still-mapped backup would break the live image's
		// TCC permission attribution, so either way a failure here must NOT fail
		// an otherwise-successful update.
		await removeBackupBestEffort(options.backupPath);
		return verification;
	} catch (err) {
		if (backupReady) {
			await unlinkIfExists(options.targetPath);
			await fs.promises.rename(options.backupPath, options.targetPath);
		}
		await unlinkIfExists(options.tempPath);
		throw err;
	}
}

function buildVersionedPackageInstallArgs(
	expectedVersion: string,
	nativeTag: string,
	packages: ReleasePackages,
): string[] {
	const args = [`${packages.pkg}@${expectedVersion}`, `${packages.natives}@${expectedVersion}`];
	if (SUPPORTED_NATIVE_TAGS.has(nativeTag)) {
		args.push(`${packages.natives}-${nativeTag}@${expectedVersion}`);
	}
	return args;
}

/**
 * Build the bun argv used to globally install a specific omp version.
 *
 * The version is selected by querying the resolved registry in
 * {@link getLatestRelease} ({@link ReleaseInfo.registry}), so the install
 * MUST observe the same catalog:
 *
 * - `--registry=<release registry>` pins the install to the registry the
 *   check used. That is the user's configured feed when one is set, and
 *   {@link DEFAULT_NPM_REGISTRY} otherwise, so a bun whose own resolution
 *   differs (project bunfig, lagging mirror) cannot reject a version the
 *   check already advertised.
 * - `--no-cache` tells bun to ignore its on-disk manifest snapshot so it
 *   re-fetches metadata from that registry on every invocation.
 *
 * Together these two flags make `omp update` produce exactly the registry
 * lookup the version check just performed. See #1686.
 *
 * Also pins {@link NATIVES_PACKAGE} and the platform-specific
 * `@oh-my-pi/pi-natives-<tag>` leaf to `expectedVersion`. `bun install -g`
 * does not reliably refresh transitive `optionalDependencies` when the
 * top-level package is the only one bumped, so the native addon and its
 * version sentinel can drift out of sync with the freshly installed
 * `@oh-my-pi/pi-coding-agent` and the loader aborts at
 * `validateLoadedBindings` on the next launch
 * (`The .node file on disk is from a different release than this loader`).
 * Listing the natives explicitly forces bun to replace them in lock-step.
 * The leaf is added only on tags the release pipeline actually publishes
 * ({@link SUPPORTED_NATIVE_TAGS}) so unsupported platforms still fail with
 * the original "no matching version" message instead of `EBADPLATFORM`.
 * See #1824.
 *
 * `--minimum-release-age=0` overrides an ambient bunfig `minimumReleaseAge`
 * for this invocation: self-update installs the exact pinned manifests the
 * version check just advertised, so a supply-chain cooldown must not reject
 * them (same check-vs-installer divergence class as #1686). Older bun
 * releases predate the flag and reject unknown options, so callers pass
 * `supportsReleaseAgeOverride` from a help-text probe.
 */
export function buildBunInstallArgs(
	expectedVersion: string,
	nativeTag: string = currentNativeTag(),
	packages: ReleasePackages = CURRENT_PACKAGES,
	options: { registry?: string; supportsReleaseAgeOverride?: boolean } = {},
): string[] {
	return [
		"install",
		"-g",
		"--no-cache",
		...(options.supportsReleaseAgeOverride !== false ? ["--minimum-release-age=0"] : []),
		`--registry=${options.registry ?? DEFAULT_NPM_REGISTRY}`,
		...buildVersionedPackageInstallArgs(expectedVersion, nativeTag, packages),
	];
}

/**
 * Build the npm argv used to update npm-managed global installs.
 * Pins `--registry` to the checked registry for the same reason as
 * {@link buildBunInstallArgs}.
 *
 * `force` is set only for rename migrations: npm refuses to write the `omp`
 * bin while the old package still owns it (`EEXIST`), and the migration
 * installs the new package BEFORE removing the old one so a failed install
 * never leaves the user without a working `omp`.
 */
export function buildNpmInstallArgs(
	expectedVersion: string,
	nativeTag: string = currentNativeTag(),
	packages: ReleasePackages = CURRENT_PACKAGES,
	flags: { force?: boolean; registry?: string } = {},
): string[] {
	return [
		"install",
		"-g",
		...(flags.force ? ["--force"] : []),
		`--registry=${flags.registry ?? DEFAULT_NPM_REGISTRY}`,
		...buildVersionedPackageInstallArgs(expectedVersion, nativeTag, packages),
	];
}

/**
 * Env overlay for npm self-update installs. Setting the same key,
 * `npm_config_min_release_age: "0"`, outranks any ambient `min-release-age`
 * or `before` from npmrc files on every npm that supports release-age gates
 * (env beats file sources; age 0 flattens to no cutoff). Do NOT use
 * `npm_config_before` here: npm 11.10.0-11.14.x declared `before` and
 * `min-release-age` mutually exclusive across sources and abort config
 * loading with a TypeError when one comes from env and the other from an
 * npmrc file, turning the targeted scenario into a hard npm failure.
 * npm predating the feature warns "Unknown env config" for the key, so
 * callers pass `supportsReleaseAgeOverride` from a probe.
 */
export function buildNpmUpdateEnv(
	base: Record<string, string | undefined> = process.env,
	supportsReleaseAgeOverride = true,
): Record<string, string | undefined> {
	if (!supportsReleaseAgeOverride) return base;
	return { ...base, npm_config_min_release_age: "0" };
}

export function buildHomebrewUpdateArgs(force: boolean): string[] {
	return [force ? "reinstall" : "upgrade", HOMEBREW_FORMULA];
}

/**
 * omp update sets HOMEBREW_NO_ASK=1 in the brew child's environment. Homebrew 7.0.17 reads that variable to turn off
 * its confirmation prompt on upgrade and reinstall. Homebrew 5.1.0 has no HOMEBREW_NO_ASK: it asks only when HOMEBREW_ASK
 * is set, so the overlay does nothing there. The flag is not passed in argv: 5.1.0 defines `--ask` but no `--yes` for
 * upgrade and reinstall, and its option parser rejects unknown options. Homebrew 7.0.12 prompts only when the plan
 * includes dependencies or dependants. `reinstall` asks under that condition, and `upgrade` asks when the plan includes
 * packages beyond the named formula. A TTY is necessary but not sufficient. The #12489 diagnosis stays tentative, and
 * whether the brew prompt hangs it is unverified.
 *
 * On macOS, running sessions still need their original executable path for TCC.
 * Suppress Homebrew's automatic cleanup for this install only; user-run cleanup
 * and forced same-version reinstalls can still remove a running executable.
 */
export function buildHomebrewUpdateEnv(
	base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
	return {
		...base,
		HOMEBREW_NO_ASK: "1",
		...(process.platform === "darwin" ? { HOMEBREW_NO_INSTALL_CLEANUP: "1" } : {}),
	};
}

interface HomebrewInventory {
	linked: string;
	versions: Set<string>;
}

async function probeHomebrew(brew: string, ...args: string[]): Promise<ptree.ExecResult> {
	return ptree.exec([brew, ...args], {
		timeout: UPDATE_PROBE_TIMEOUT_MS,
		allowNonZero: true,
		stderr: "full",
	});
}

async function readHomebrewInventory(brew: string): Promise<HomebrewInventory | undefined> {
	const result = await probeHomebrew(brew, "info", "--json=v2", HOMEBREW_FORMULA);
	if (!result.ok) return undefined;
	const data: unknown = JSON.parse(result.stdout);
	if (!isRecord(data) || !Array.isArray(data.formulae) || data.formulae.length !== 1) return undefined;
	const formula: unknown = data.formulae[0];
	if (!isRecord(formula) || formula.full_name !== HOMEBREW_FORMULA || !Array.isArray(formula.installed)) {
		return undefined;
	}
	const versions = new Set<string>();
	for (const entry of formula.installed as unknown[]) {
		if (!isRecord(entry) || typeof entry.version !== "string") return undefined;
		const version = entry.version;
		if (
			!version ||
			version === "." ||
			version === ".." ||
			path.basename(version) !== version ||
			versions.has(version)
		) {
			return undefined;
		}
		versions.add(version);
	}
	const linked = formula.linked_keg;
	return typeof linked === "string" && versions.has(linked) ? { linked, versions } : undefined;
}

async function homebrewRackMatches(rack: string, versions: Set<string>): Promise<boolean> {
	let count = 0;
	for (const entry of await fs.promises.readdir(rack, { withFileTypes: true })) {
		if (entry.isSymbolicLink()) return false;
		if (!entry.isDirectory()) continue;
		if (!versions.has(entry.name)) return false;
		count++;
	}
	return count === versions.size;
}

/**
 * Reclaim earlier Homebrew kegs before a new upgrade. The public cleanup command
 * works on the entire formula, so every non-linked keg must appear unused.
 * Homebrew owns eligibility and deletion; uncertainty leaves all kegs intact.
 * The probes cannot make external brew commands or explicit old-path launches atomic.
 */
export async function cleanupUnusedHomebrewKegs(brewPath?: string): Promise<void> {
	if (process.platform !== "darwin") return;
	const brew = brewPath ?? $which("brew");
	if (!brew) return;
	try {
		const inventory = await readHomebrewInventory(brew);
		if (!inventory || inventory.versions.size < 2) return;

		// brew config reports effective non-default env settings after loading
		// brew.env. It is diagnostic output, not JSON; unknown formats fail closed.
		const config = await probeHomebrew(brew, "config");
		if (
			!config.ok ||
			!/^HOMEBREW_VERSION: \S+/m.test(config.stdout) ||
			!/^HOMEBREW_PREFIX: \S+/m.test(config.stdout) ||
			/^HOMEBREW_NO_INSTALL_CLEANUP:/m.test(config.stdout)
		) {
			return;
		}
		// Explicit formula exclusions are enforced by brew cleanup itself.
		const cellar = await probeHomebrew(brew, "--cellar", HOMEBREW_FORMULA);
		if (!cellar.ok) return;
		const rack = cellar.stdout.trim();
		if (!path.isAbsolute(rack) || !(await homebrewRackMatches(rack, inventory.versions))) return;
		for (const version of inventory.versions) {
			const image = path.join(rack, version, "bin", APP_NAME);
			if (!(await Bun.file(image).exists())) return;
			if (version !== inventory.linked && !(await executableAppearsUnused(image))) return;
		}

		// A manager operation may have changed the linked keg during the probes.
		const latest = await readHomebrewInventory(brew);
		if (!latest || latest.linked !== inventory.linked || latest.versions.size !== inventory.versions.size) return;
		for (const version of latest.versions) {
			if (!inventory.versions.has(version)) return;
		}
		if (!(await homebrewRackMatches(rack, latest.versions))) return;
		console.log(chalk.dim("Cleaning unused Homebrew versions..."));
		const exitCode = await runInstaller([brew, "cleanup", HOMEBREW_FORMULA]);
		if (exitCode !== 0) logger.debug("Homebrew cleanup did not complete", { exitCode });
	} catch {
		// Cleanup is best-effort housekeeping, not an upgrade prerequisite.
		logger.debug("Homebrew cleanup skipped after a failed probe or command");
	}
}

/**
 * Build the attended mise update command.
 *
 * `--before 0s` overrides global and per-tool release-age settings for this
 * invocation. Unlike `MISE_MINIMUM_RELEASE_AGE`, the command option has the
 * precedence required when the tool entry itself sets `minimum_release_age`.
 * `--before` is accepted by mise releases with release-age filtering and is
 * the hidden compatibility name for `--minimum-release-age` in current mise.
 * Older mise releases predate the option and reject unknown flags, so callers
 * omit it when the installed command help does not advertise either name.
 */
export function buildMiseUpgradeArgs(tool: string, supportsReleaseAgeOverride = true): string[] {
	return ["upgrade", tool, "--bump", ...(supportsReleaseAgeOverride ? ["--before", "0s"] : [])];
}

export function buildMiseUpdateEnv(
	base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
	return { ...base, MISE_MINIMUM_RELEASE_AGE: "0s" };
}

export function buildMiseForceInstallArgs(tool: string, expectedVersion: string): string[] {
	return ["install", "--force", `${tool}@${expectedVersion}`];
}

/**
 * Run a package-manager install on this process's stdio and return its exit
 * code. Bun Shell pipes child output, so installers see no TTY and print every
 * progress-bar frame as a new line instead of redrawing it in place.
 *
 * Matches Bun Shell otherwise: the binary resolves from PATH only (Bun.spawn
 * searches the cwd first on Windows), and the child gets the live
 * `process.env` (Bun.spawn without `env` gets the startup environment).
 */
async function runInstaller(
	[name, ...args]: string[],
	env: Record<string, string | undefined> = process.env,
): Promise<number> {
	const bin = $which(name);
	if (!bin) throw new Error(`${name} not found in PATH`);
	const child = Bun.spawn({ cmd: [bin, ...args], env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
	return await child.exited;
}

/**
 * Old-name globals a rename migration removes after the new install exists:
 * the set difference between the old install's top-level globals
 * ({@link buildVersionedPackageInstallArgs} installs the agent, natives core,
 * and platform leaf explicitly) and the resolved install's. An agent-only
 * rename keeps the natives names, and removing them would strip the addon
 * the new install just pinned.
 */
export function buildRenameCleanupPackages(
	packages: ReleasePackages,
	nativeTag: string = currentNativeTag(),
): string[] {
	const old = [PACKAGE, NATIVES_PACKAGE];
	if (SUPPORTED_NATIVE_TAGS.has(nativeTag)) {
		old.push(`${NATIVES_PACKAGE}-${nativeTag}`);
	}
	const newLeaf = `${packages.natives}-${nativeTag}`;
	return old.filter(name => name !== packages.pkg && name !== packages.natives && name !== newLeaf);
}

/** Injectable shell steps for {@link migrateRenamedInstall}; commands return process exit codes. */
export interface RenameMigrationSteps {
	/** Globally install the new package names. MUST be idempotent: re-running re-links the `omp` bin. */
	install(): Promise<number>;
	/** Remove the old-name globals. */
	removeOld(): Promise<number>;
	/** Check the PATH-resolved `omp` against the expected version. */
	verify(): Promise<InstalledVersionVerification>;
}

/** Production {@link RenameMigrationSteps}: bun/npm global installs plus PATH verification. */
function packageManagerMigrationSteps(manager: "bun" | "npm", release: ReleaseInfo): RenameMigrationSteps {
	const nativeTag = currentNativeTag();
	return {
		async install() {
			if (manager === "bun") {
				const args = buildBunInstallArgs(release.version, nativeTag, release.packages, {
					registry: release.registry,
					supportsReleaseAgeOverride: await bunSupportsReleaseAgeOverride(),
				});
				return await runInstaller(["bun", ...args]);
			}
			const args = buildNpmInstallArgs(release.version, nativeTag, release.packages, {
				force: true,
				registry: release.registry,
			});
			return await runInstaller(
				["npm", ...args],
				buildNpmUpdateEnv(process.env, await npmSupportsReleaseAgeOverride()),
			);
		},
		async removeOld() {
			// One invocation per package: a single batched remove fails wholesale
			// when any name is absent (e.g. the platform leaf on an old install),
			// which would skip the agent package that actually owns the bin.
			let agentExit = 0;
			for (const pkg of buildRenameCleanupPackages(release.packages, nativeTag)) {
				const result =
					manager === "bun"
						? await $`bun remove -g ${pkg}`.quiet().nothrow()
						: await $`npm uninstall -g ${pkg}`.quiet().nothrow();
				if (pkg === PACKAGE) agentExit = result.exitCode;
			}
			return agentExit;
		},
		verify: () => verifyInstalledVersion(release.version),
	};
}

/**
 * Migrate a package-manager install across an `omp.rename` hop without a
 * window where no working `omp` exists:
 *
 * 1. Install the new package FIRST. Nothing has been removed yet, so a
 *    failure here leaves the old install fully functional.
 * 2. Remove the old-name globals. Failure is non-fatal: a stale package
 *    wastes disk, but the bin already points at the new install.
 * 3. Verify the PATH-resolved `omp`. If the removal deleted the shared bin
 *    link (manager-dependent), re-run the idempotent install to restore it
 *    and verify again; only a repeated failure aborts, with a recovery hint.
 */
export async function migrateRenamedInstall(release: ReleaseInfo, steps: RenameMigrationSteps): Promise<void> {
	console.log(chalk.dim(`npm package renamed to ${release.packages.pkg}; migrating this install.`));
	const installExit = await steps.install();
	if (installExit !== 0) {
		throw new Error(
			`install of ${release.packages.pkg} failed with exit code ${installExit}; the existing install was left untouched`,
		);
	}

	const removeExit = await steps.removeOld();
	if (removeExit !== 0) {
		console.log(chalk.yellow(`Warning: could not remove the old ${PACKAGE} package; remove it manually later.`));
	}

	let verification = await steps.verify();
	if (!verification.ok) {
		// Removing the old package may have taken the shared bin link with it;
		// reinstalling the new package restores the link.
		if ((await steps.install()) === 0) {
			verification = await steps.verify();
		}
	}
	if (!verification.ok) {
		throw new Error(
			`${formatVerificationFailure(verification, release.version)}; reinstall with: ${installerHint()}`,
		);
	}
	await finishVerifiedUpdate(verification, release.version);
}

/** Older bun releases predate `--minimum-release-age` and reject unknown flags, so probe the installed help output before passing it. */
async function bunSupportsReleaseAgeOverride(): Promise<boolean> {
	const help = await $`bun install --help`.quiet().nothrow();
	return help.exitCode === 0 && /--minimum-release-age\b/.test(help.text());
}

/**
 * npm predating `min-release-age` (11.10.0, npm/cli#8965) warns "Unknown env
 * config" for the overlay key and gains nothing from it. Probed from a neutral
 * directory: inside an npm workspaces checkout the config query exits with
 * ENOWORKSPACES before it ever reads the key.
 */
async function npmSupportsReleaseAgeOverride(): Promise<boolean> {
	const probe = await $`npm config get min-release-age`.cwd(os.tmpdir()).quiet().nothrow();
	return probe.exitCode === 0 && probe.text().trim() !== "undefined";
}

/**
 * Update via package manager.
 *
 * Returns the PATH-resolved launcher check so the caller can repair a launcher
 * the manager left unusable, or `undefined` when a rename migration already
 * verified and reported its own result.
 */
async function updateViaBun(release: ReleaseInfo): Promise<InstalledVersionVerification | undefined> {
	console.log(chalk.dim("Updating via bun..."));
	let verification: InstalledVersionVerification | undefined;
	if (release.packages.pkg !== PACKAGE) {
		await migrateRenamedInstall(release, packageManagerMigrationSteps("bun", release));
	} else {
		const args = buildBunInstallArgs(release.version, currentNativeTag(), release.packages, {
			registry: release.registry,
			supportsReleaseAgeOverride: await bunSupportsReleaseAgeOverride(),
		});
		const exitCode = await runInstaller(["bun", ...args]);
		if (exitCode !== 0) {
			throw new Error(`bun install failed with exit code ${exitCode}`);
		}
		verification = await verifyInstalledVersion(release.version);
	}
	try {
		const pruneResult = await pruneBunCacheAfterGlobalInstall();
		if (pruneResult && pruneResult.removedEntries > 0) {
			console.log(chalk.dim(`Pruned ${pruneResult.removedEntries} stale Bun cache entries`));
		}
	} catch (err) {
		console.log(chalk.yellow(`Warning: could not prune stale Bun cache entries: ${err}`));
	}
	return verification;
}

async function updateViaNpm(release: ReleaseInfo): Promise<InstalledVersionVerification | undefined> {
	console.log(chalk.dim("Updating via npm..."));
	if (release.packages.pkg !== PACKAGE) {
		await migrateRenamedInstall(release, packageManagerMigrationSteps("npm", release));
		return undefined;
	}
	const args = buildNpmInstallArgs(release.version, currentNativeTag(), release.packages, {
		registry: release.registry,
	});
	const exitCode = await runInstaller(
		["npm", ...args],
		buildNpmUpdateEnv(process.env, await npmSupportsReleaseAgeOverride()),
	);
	if (exitCode !== 0) {
		throw new Error(`npm install failed with exit code ${exitCode}`);
	}

	return await verifyInstalledVersion(release.version);
}
/** Injectable steps for {@link updateViaManager}; mirrors {@link RenameMigrationSteps}. */
export interface ManagerUpdateSteps {
	/** Manager name used in progress and recovery messages. */
	manager: string;
	/**
	 * Run the manager's global install. Resolves to the PATH-resolved launcher
	 * check, or `undefined` when a rename migration already verified and
	 * reported its own result.
	 */
	install(): Promise<InstalledVersionVerification | undefined>;
	/** Re-check the PATH-resolved launcher after the install threw. */
	verify(): Promise<InstalledVersionVerification>;
	/** Take `launcherPath` over with the standalone release binary. */
	repair(launcherPath: string): Promise<void>;
}

/**
 * Production {@link ManagerUpdateSteps}: a bun/npm global install plus an
 * in-place takeover with the build service's build of the same version.
 */
function packageManagerUpdateSteps(
	manager: "bun" | "npm",
	release: ReleaseInfo,
	onProgress?: UpdateProgressListener,
): ManagerUpdateSteps {
	return {
		manager,
		install: () => (manager === "bun" ? updateViaBun(release) : updateViaNpm(release)),
		verify: () => verifyInstalledVersion(release.version),
		repair: async launcherPath => {
			// The launcher is a manager's script or shim, never a build a patch
			// could start from, so the check names no installed version.
			const build = await fetchBuild({ version: release.version });
			// npm's script shims outrank `.exe` in PowerShell and Git Bash, so
			// they must be retired rather than merely shadowed.
			if (isWindowsScriptLauncherPath(launcherPath)) {
				await updateViaShimTakeover(launcherPath, build, { onProgress });
			} else {
				await updateViaBinaryAt(launcherPath, build, { onProgress });
			}
		},
	};
}

/**
 * Run a package-manager self-update, repairing the launcher when the manager
 * succeeds without updating it or leaves no working launcher behind.
 *
 * A global reinstall has to replace files the running process still holds open.
 * On Windows that is unavoidable — the launcher image, the loaded native addon,
 * and the package tree being executed are all locked. Bun writes the new
 * `.bunx` metadata before ignoring EBUSY from the launcher replacement, while
 * npm can retire its shims before an install fails.
 *
 * A successful install whose PATH launcher still reports an older version
 * means the manager no longer controls that launcher, so it is taken over with
 * the standalone binary. A newer launcher may have been installed by a
 * concurrent update and is left untouched. If the install itself failed, a
 * launcher that still reports a version is preserved and the manager error is
 * surfaced; only a missing or unusable launcher is repaired.
 */
export async function updateViaManager(
	release: ReleaseInfo,
	launcherPath: string | undefined,
	steps: ManagerUpdateSteps,
): Promise<void> {
	let installError: unknown;
	let verification: InstalledVersionVerification | undefined;
	try {
		verification = await steps.install();
		// A rename migration verifies and reports on its own.
		if (!verification) return;
	} catch (err) {
		installError = err;
	}
	const result = verification ?? (await steps.verify());
	const launcherIsBroken = result.path === undefined || result.actual === undefined;
	const launcherIsOlder =
		installError === undefined && result.actual !== undefined && compareVersions(result.actual, release.version) < 0;
	const launcherNeedsRepair = !result.ok && (launcherIsBroken || launcherIsOlder);
	if (!launcherNeedsRepair) {
		if (installError) throw installError;
		await finishVerifiedUpdate(result, release.version);
		return;
	}
	if (!launcherPath) {
		throw installError ?? new Error(formatVerificationFailure(result, release.version));
	}
	console.log(
		chalk.yellow(
			`\n${steps.manager} did not install a working ${APP_NAME} ${release.version} launcher (${formatVerificationFailure(result, release.version)}); installing the standalone binary at ${launcherPath}.`,
		),
	);
	try {
		await steps.repair(launcherPath);
	} catch (err) {
		throw new Error(`${steps.manager} update did not produce a working launcher and binary repair failed: ${err}`, {
			cause: installError ?? err,
		});
	}
	console.log(
		chalk.yellow(
			`This install is no longer managed by ${steps.manager}. Removing the old global package may delete this launcher; if it does, reinstall with: ${installerHint()}`,
		),
	);
}

async function updateViaHomebrew(expectedVersion: string, force: boolean): Promise<void> {
	console.log(chalk.dim("Updating Homebrew formulae..."));
	const updateExitCode = await runInstaller(["brew", "update"]);
	if (updateExitCode !== 0) {
		throw new Error(`brew update failed with exit code ${updateExitCode}`);
	}
	if (!force) await cleanupUnusedHomebrewKegs();

	console.log(chalk.dim("Updating via Homebrew..."));
	const args = buildHomebrewUpdateArgs(force);
	const exitCode = await runInstaller(["brew", ...args], buildHomebrewUpdateEnv());
	if (exitCode !== 0) {
		throw new Error(`brew ${args[0]} failed with exit code ${exitCode}`);
	}

	await finishVerifiedUpdate(await verifyInstalledVersion(expectedVersion), expectedVersion);
}

async function updateViaMise(expectedVersion: string, force: boolean, tool: string): Promise<void> {
	console.log(chalk.dim("Updating via mise..."));
	const env = buildMiseUpdateEnv();
	const help = await $`mise upgrade --help`.env(env).quiet().nothrow();
	const supportsReleaseAgeOverride = help.exitCode === 0 && /(?:--minimum-release-age|--before)\b/.test(help.text());
	const args = buildMiseUpgradeArgs(tool, supportsReleaseAgeOverride);
	const exitCode = await runInstaller(["mise", ...args], env);
	if (exitCode !== 0) {
		throw new Error(`mise upgrade failed with exit code ${exitCode}`);
	}

	if (force) {
		const forceArgs = buildMiseForceInstallArgs(tool, expectedVersion);
		const forceExitCode = await runInstaller(["mise", ...forceArgs], env);
		if (forceExitCode !== 0) {
			throw new Error(`mise install --force failed with exit code ${forceExitCode}`);
		}
	}

	await finishVerifiedUpdate(await verifyInstalledVersion(expectedVersion), expectedVersion);
}

// Monotonic within this process so two updates started in the same millisecond
// (same pid, same `Date.now()`) still get distinct temp/backup paths. Kept
// numeric so the artifact sweep's `\d+(\.\d+)*` matcher still reclaims them.
let updateAttemptSeq = 0;

/**
 * Applies an HDiffPatch single-stream patch to `oldPath`, writing `outPath`,
 * refusing a patch whose result is not `expectedSize` bytes before writing any;
 * `applyBinaryPatch` from omp-natives in production.
 */
export type BinaryPatchApplier = (
	oldPath: string,
	patchPath: string,
	outPath: string,
	expectedSize: number,
) => Promise<number>;

/** Network and patching seams for installing a {@link BuildAnswer}, plus its progress listener. */
export interface BuildDownloadOptions {
	fetchImpl?: Fetch;
	applyPatch?: BinaryPatchApplier;
	onProgress?: UpdateProgressListener;
}

/** Size and lowercase hex SHA-256 of a file, streamed. */
async function fileDigest(filePath: string): Promise<{ size: number; sha256: string }> {
	const hash = new Bun.SHA256();
	let size = 0;
	for await (const chunk of fs.createReadStream(filePath)) {
		const bytes = chunk as Buffer;
		hash.update(bytes);
		size += bytes.byteLength;
	}
	return { size, sha256: hash.digest("hex") };
}

/**
 * Build `tempPath` from the answer's patch applied to `basePath`. Returns
 * false, with `tempPath` absent, when the patch cannot be used: `basePath` is
 * not the patch's base (by SHA-256), or the patch download, its application,
 * or the result's size/SHA-256 check fails. Only real failures print a line;
 * a different base is the expected case for an install the patch was not made
 * for. The patch download at `patchPath` never outlives the call.
 */
async function installFromPatch(
	build: BuildAnswer,
	patch: BuildPatch,
	paths: { basePath: string; patchPath: string; tempPath: string },
	options: BuildDownloadOptions,
): Promise<boolean> {
	try {
		if ((await fileDigest(paths.basePath)).sha256 !== patch.fromSha256) return false;
	} catch {
		return false;
	}
	const from = patch.fromVersion ? ` from ${patch.fromVersion}` : "";
	console.log(chalk.dim(`Downloading patch${from} (${formatBytes(patch.size)})…`));
	try {
		await downloadBuildFile({
			url: patch.url,
			targetPath: paths.patchPath,
			size: patch.size,
			sha256: patch.sha256,
			fetchImpl: options.fetchImpl,
			onProgress: received =>
				options.onProgress?.({ phase: "downloading", version: build.version, received, total: patch.size }),
		});
		await (options.applyPatch ?? applyBinaryPatch)(paths.basePath, paths.patchPath, paths.tempPath, build.file.size);
		const result = await fileDigest(paths.tempPath);
		if (result.size !== build.file.size || result.sha256 !== build.file.sha256) {
			throw new Error(
				`patched file is ${result.size} bytes sha256:${result.sha256}, expected ${build.file.size} bytes sha256:${build.file.sha256}`,
			);
		}
		await fs.promises.chmod(paths.tempPath, 0o755);
		console.log(chalk.dim(`Patched and verified sha256:${build.file.sha256}`));
		return true;
	} catch (err) {
		await unlinkIfExists(paths.tempPath).catch(() => {});
		console.log(
			chalk.dim(`Patch unusable (${err instanceof Error ? err.message : err}); downloading the whole file instead.`),
		);
		return false;
	} finally {
		await unlinkIfExists(paths.patchPath).catch(() => {});
	}
}

/**
 * Write the answered build to `tempPath`, verified against the answer's size
 * and SHA-256: from its patch when `basePath` is the patch's base, else (or on
 * any problem with the patch) from the whole file.
 *
 * An answer may instead say a patch is being made (`patch_pending`). This
 * interactive command never waits for it: the whole file installs now, and the
 * check that got that answer has already queued the patch for later updaters.
 */
async function downloadBuild(
	build: BuildAnswer,
	paths: { basePath: string; patchPath: string; tempPath: string },
	options: BuildDownloadOptions,
): Promise<void> {
	if (build.patch && (await installFromPatch(build, build.patch, paths, options))) return;
	console.log(chalk.dim(`Downloading ${build.file.name} (${formatBytes(build.file.size)})…`));
	await downloadBuildFile({
		url: build.download,
		targetPath: paths.tempPath,
		size: build.file.size,
		sha256: build.file.sha256,
		fetchImpl: options.fetchImpl,
		onProgress: received =>
			options.onProgress?.({ phase: "downloading", version: build.version, received, total: build.file.size }),
	});
	await fs.promises.chmod(paths.tempPath, 0o755);
	console.log(chalk.dim(`Verified sha256:${build.file.sha256}`));
}

/**
 * Install the answered build at `targetPath`, replacing an existing file. The
 * existing file is the patch base when it is the build the patch starts from.
 */
export async function updateViaBinaryAt(
	targetPath: string,
	build: BuildAnswer,
	options: BuildDownloadOptions & {
		/** Refuse replacement unless the existing path is a non-script OMP executable. */
		validateExistingTarget?: boolean;
		verifyInstalledVersion?: typeof verifyInstalledVersion;
	} = {},
): Promise<void> {
	if (options.validateExistingTarget) await validateExistingUpdateTarget(targetPath);
	// Unique per attempt so two overlapping `omp update` runs never share a temp
	// or backup path. A fixed temp name (`<binary>.new`) let the second run's
	// pre-download unlink delete the first run's still-downloading temp file; the
	// first kept writing to its open fd (size + digest still passed), then chmod
	// hit the missing path and the update aborted (issue #8434). The backup needs
	// the same uniqueness: a stale backup from an earlier update may still be
	// locked (the previous process image on Windows), so a fixed name would force
	// the move-aside rename to overwrite it. pid, timestamp, and a process-local
	// counter keep two updates started in the same millisecond from colliding.
	const attempt = `${Date.now()}.${process.pid}.${updateAttemptSeq++}`;
	const tempPath = `${targetPath}.${attempt}.new`;
	const backupPath = `${targetPath}.${attempt}.bak`;
	await downloadBuild(build, { basePath: targetPath, patchPath: `${targetPath}.${attempt}.patch`, tempPath }, options);
	options.onProgress?.({ phase: "installing", version: build.version });

	// Serialize the target swap and stale-artifact sweep per target so two
	// overlapping `omp update` runs never replace the same binary concurrently
	// or reclaim each other's live backup/temp files. The download above writes
	// to a unique temp path and is safe to overlap; only the swap is shared.
	const verification = await withFileLock(targetPath, async () => {
		console.log(chalk.dim("Installing update..."));
		const result = await replaceBinaryForUpdate({
			targetPath,
			tempPath,
			backupPath,
			expectedVersion: build.version,
			verifyInstalledVersion: options.verifyInstalledVersion ?? (version => verifyBinaryAtPath(targetPath, version)),
		});
		// The launcher is no longer bun-managed: drop bun's metadata sidecar so
		// the next update classifies this install as a standalone binary instead
		// of reinstalling a package that can no longer own the launcher (bun
		// tolerates failing to overwrite the running `.exe`, so that reinstall
		// would leave the install pinned to the old version). Done after the
		// verified swap, so a rollback still restores a working bun shim, and
		// best effort: a leftover sidecar only costs one misrouted classification.
		try {
			await unlinkIfExists(bunShimMarkerPath(targetPath));
		} catch {}
		// Reclaim backups from earlier updates whose owning process has since exited.
		await sweepStaleUpdateArtifacts(targetPath);
		return result;
	});
	await finishVerifiedUpdate({ ...verification, path: verification.path ?? targetPath }, build.version);
	console.log(chalk.dim(`Restart ${APP_NAME} to use the new version`));
}

/**
 * In-place forwarder bodies, by shim extension, for launchers that cannot be
 * renamed aside during a script-shim takeover; each execs the sibling
 * `omp.exe`. Rewriting matters for the shims that outrank `.exe` at command
 * resolution: PowerShell prefers `.ps1` and Git Bash resolves the
 * extensionless sh shim first, so leaving the old body behind would keep
 * launching the replaced install.
 */
const SHIM_FORWARDERS: Record<string, string> = {
	"": `#!/bin/sh\nexec "$(dirname "$0")/${APP_NAME}.exe" "$@"\n`,
	".cmd": `@"%~dp0${APP_NAME}.exe" %*\r\n`,
	".bat": `@"%~dp0${APP_NAME}.exe" %*\r\n`,
	".ps1": `& "$PSScriptRoot\\${APP_NAME}.exe" @args\nexit $LASTEXITCODE\n`,
};

/**
 * Take over a Windows script-launcher install for a binary-only release.
 *
 * npm-managed Windows installs are launched through script shims
 * (`omp`/`omp.cmd`/`omp.ps1`) that cannot be overwritten with a native
 * executable. The release binary is installed as `omp.exe` beside them and
 * the shims are then renamed aside: cmd.exe would already prefer `.exe` via
 * PATHEXT, but PowerShell resolves `.ps1` first, so the takeover only sticks
 * once the shims are out of the way. A working launcher exists at every
 * step — the exe lands before any shim moves, a shim that refuses to move
 * (a running `.cmd` can be renamed but may be held open some other way) is
 * rewritten in place as a forwarder to the exe, and a failed version
 * verification moves everything back.
 */
export async function updateViaShimTakeover(
	shimPath: string,
	build: BuildAnswer,
	options: BuildDownloadOptions & { verifyBinary?: typeof verifyBinaryAtPath } = {},
): Promise<void> {
	const launcherDir = path.dirname(shimPath);
	const exePath = path.join(launcherDir, `${APP_NAME}.exe`);
	const attempt = `${Date.now()}.${process.pid}.${updateAttemptSeq++}`;
	const tempPath = `${exePath}.${attempt}.new`;
	await downloadBuild(build, { basePath: exePath, patchPath: `${exePath}.${attempt}.patch`, tempPath }, options);
	options.onProgress?.({ phase: "installing", version: build.version });
	const forwarded: Array<{ launcher: string; original: string }> = [];
	const stuck: string[] = [];
	// Serialize the launcher swap and artifact sweep so two overlapping updates
	// never retire the same shims or reclaim a live run's backup before its
	// verification can roll it back.
	const verification = await withFileLock(exePath, async () => {
		console.log(chalk.dim(`Installing ${APP_NAME}.exe beside the script launcher...`));
		await fs.promises.rename(tempPath, exePath);
		// Retire the shims so PATH resolution lands on the new exe. Renamed, not
		// deleted: restorable on verification failure, and Windows permits
		// renaming a batch file that is still executing. A shim that cannot be
		// renamed (held open without delete sharing) is rewritten in place as a
		// forwarder to the exe — write and rename take different Windows locks,
		// so one can succeed where the other fails.
		const backupSuffix = `${attempt}.bak`;
		const retired: Array<{ launcher: string; backup: string }> = [];
		for (const ext of ["", ".cmd", ".ps1", ".bat"]) {
			const launcher = path.join(launcherDir, `${APP_NAME}${ext}`);
			const backup = `${launcher}.${backupSuffix}`;
			try {
				await fs.promises.rename(launcher, backup);
				retired.push({ launcher, backup });
			} catch (err) {
				if (isEnoent(err)) continue;
				try {
					const original = await Bun.file(launcher).text();
					await Bun.write(launcher, SHIM_FORWARDERS[ext]);
					forwarded.push({ launcher, original });
				} catch {
					stuck.push(launcher);
				}
			}
		}

		// Verify the exe by its explicit path: $which cached the shim path when
		// the update target was resolved, and the shim was just renamed away, so
		// a PATH re-resolution here would test a file that no longer exists.
		const verify = options.verifyBinary ?? verifyBinaryAtPath;
		const verification = await verify(exePath, build.version);
		if (!verification.ok) {
			for (const { launcher, backup } of retired) {
				try {
					await fs.promises.rename(backup, launcher);
				} catch {}
			}
			for (const { launcher, original } of forwarded) {
				try {
					await Bun.write(launcher, original);
				} catch {}
			}
			await unlinkIfExists(exePath);
			throw new Error(
				`${formatVerificationFailure(verification, build.version)}; restored previous ${APP_NAME} launcher`,
			);
		}
		for (const { backup } of retired) {
			await removeBackupBestEffort(backup);
		}
		// Reclaim exe backups and retired-shim leftovers from earlier attempts.
		for (const ext of [".exe", "", ".cmd", ".ps1", ".bat"]) {
			await sweepStaleUpdateArtifacts(path.join(launcherDir, `${APP_NAME}${ext}`));
		}
		return verification;
	});
	for (const { launcher } of forwarded) {
		console.log(chalk.dim(`Converted ${launcher} to a forwarder (it could not be removed).`));
	}
	for (const launcher of stuck) {
		console.log(
			chalk.yellow(
				`Could not retire ${launcher}; shells that prefer it may keep launching the old version until it is deleted manually.`,
			),
		);
	}
	await finishVerifiedUpdate({ ...verification, path: exePath }, build.version);
	console.log(chalk.dim(`Restart ${APP_NAME} to use the new version`));
}

/**
 * Platform-appropriate installer one-liner for recovery instructions.
 *
 * Forces the installer's binary mode (`--binary` / `-Binary`): the default
 * mode prefers a bun-based install whenever bun is present, which would send
 * a user recovering from a binary-only release straight back through bun.
 */
function installerHint(): string {
	return process.platform === "win32"
		? "& ([scriptblock]::Create((irm https://omp.sh/install.ps1))) -Binary"
		: "curl -fsSL https://omp.sh/install | sh -s -- --binary";
}

/** Persisted channel, or undefined when settings are unavailable (SDK/test embedding without `Settings.init()`). */
function readPersistedChannel(): UpdateChannel | undefined {
	try {
		return cfgUpdateChannel.get(settings);
	} catch {
		return undefined;
	}
}

/** Persist an explicit channel switch; tolerated as a no-op when settings are unavailable. */
function persistChannel(channel: UpdateChannel): void {
	try {
		cfgUpdateChannel.set(settings, channel);
	} catch {
		// Outside a CLI host the explicit flag still applied for this run.
	}
}

type BinaryUpdateTarget = Extract<UpdateTarget, { method: "binary" }>;
type ManagedUpdateTarget = Exclude<UpdateTarget, { method: "binary" }>;

/** What `omp update` was asked to do, after resolving the channel. */
interface UpdateRequest {
	force: boolean;
	check: boolean;
	channel: UpdateChannel;
	/** An explicit channel differing from the persisted one. */
	isChannelSwitch: boolean;
	/** Persist `channel` once the update succeeds (`--canary`/`--stable` given). */
	persistChannel: boolean;
	onProgress?: UpdateProgressListener;
}

/** Options for {@link runUpdateCommand}: the `omp update` flags, plus a progress listener for background runs. */
export interface UpdateOptions {
	force: boolean;
	check: boolean;
	/** Switch to and persist this channel; unset keeps `update.channel`. */
	channel?: UpdateChannel;
	onProgress?: UpdateProgressListener;
}

/** How {@link runUpdateCommand} ended without an error. */
export type UpdateOutcome =
	/** Nothing newer to install. */
	| { kind: "current" }
	/** `--check` found `version`; nothing was installed. */
	| { kind: "available"; version: string }
	/** This install cannot update itself (a managing app, Nix, a channel its installer lacks). */
	| { kind: "unsupported"; reason: string }
	/** The installer ran for `version`; whether the launcher now reports it was printed, not checked. */
	| { kind: "installed"; version: string };

/** `<what>: <reason>`, keeping `err` as the cause. */
function updateError(what: string, err: unknown): Error {
	return new Error(`${what}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
}

/**
 * Lock held while an update installs, so `omp update` and the background
 * auto-update never run two installers (two `bun install -g`, or a package
 * manager racing a binary swap) against the same install.
 */
function acquireInstallLock(): FileLockHandle {
	const dir = getUpdateStateDir();
	fs.mkdirSync(dir, { recursive: true });
	const lock = tryAcquireFileLock(path.join(dir, "install"));
	if (!lock) throw new Error(`Another ${APP_NAME} update is already running; try again once it finishes.`);
	return lock;
}

/**
 * Print how the offered `version` relates to the running build. Returns false
 * when there is nothing to install: not newer, and neither `--force` nor a
 * channel switch asks for it. `--force` reinstalls the running version but never
 * moves to an older one: an update server offering one is either stale or
 * replaying an old (validly signed) release; only a channel switch downgrades.
 */
function announceOffer(version: string, request: UpdateRequest): boolean {
	const comparison = compareVersions(version, VERSION);
	if (comparison < 0 && request.force && !request.isChannelSwitch) {
		console.log(chalk.yellow(`Not downgrading to ${version}: the running ${VERSION} is newer`));
		return false;
	}
	if (comparison <= 0 && !request.force && !request.isChannelSwitch) {
		const icon = currentTheme().symbols.symbol("status.success");
		console.log(chalk.green(`${icon} Already up to date`));
		return false;
	}
	if (request.isChannelSwitch) {
		console.log(
			chalk.yellow(
				`Switching to ${request.channel} ${version}${comparison < 0 ? ` (downgrade from ${VERSION})` : ""}`,
			),
		);
	} else if (comparison > 0) {
		console.log(chalk.cyan(`New version available: ${version}`));
	} else {
		console.log(chalk.yellow(`Forcing reinstall of ${version}`));
	}
	return true;
}

/**
 * Update a standalone binary install from the build service: the newest build
 * on the channel, asked with the installed version so the answer can carry a
 * patch from it. npm is never consulted.
 */
async function runBinaryUpdate(
	target: BinaryUpdateTarget | undefined,
	targetError: unknown,
	request: UpdateRequest,
): Promise<UpdateOutcome> {
	let build: BuildAnswer;
	try {
		const fromVersion = target ? await installedBuildVersion(target.path) : VERSION;
		build = await fetchBuild({ channel: request.channel }, { fromVersion });
	} catch (err) {
		throw updateError("Failed to check for updates", err);
	}
	if (!announceOffer(build.version, request)) return { kind: "current" };
	if (request.check) return { kind: "available", version: build.version };

	try {
		if (!target) throw targetError;
		await updateViaBinaryAt(target.path, build, {
			validateExistingTarget: target.validateExistingTarget,
			onProgress: request.onProgress,
		});
		if (request.persistChannel) persistChannel(request.channel);
	} catch (err) {
		throw updateError("Update failed", err);
	}
	return { kind: "installed", version: build.version };
}

/**
 * Replace a bun/npm install with the standalone binary because npm says the
 * release is binary-only ({@link shouldForceBinaryUpdate}).
 *
 * The launcher is resolved again without package-manager routing: a manager
 * symlink is taken over in place, a Windows script launcher gets `omp.exe`
 * beside it. The binary is the build service's newest on the channel. A build
 * older than npm's release that would not move the install forward means the
 * release is still uploading, so the update stops instead of reinstalling or
 * downgrading.
 */
async function updateToStandaloneBinary(
	manager: "bun" | "npm",
	release: ReleaseInfo,
	channel: UpdateChannel,
	onProgress?: UpdateProgressListener,
): Promise<string> {
	const target = await resolveUpdateTarget({ allowPackageManagers: false, omp: await resolveEffectiveOmp() });
	const fromVersion = target.method === "binary" ? await installedBuildVersion(target.path) : VERSION;
	const build = await fetchBuild({ channel }, { fromVersion });
	if (compareVersions(build.version, release.version) < 0 && compareVersions(build.version, VERSION) <= 0) {
		throw new Error(
			`${release.version} ships as a standalone binary, but the newest ${channel} build of it published for this platform is ${build.version}; retry in a few minutes once it finishes uploading, or reinstall with: ${installerHint()}`,
		);
	}
	if (build.version !== release.version) {
		console.log(chalk.dim(`Installing the newest published ${channel} build, ${build.version}.`));
	}
	const unmanaged = `This install is no longer managed by ${manager}. Removing the old global package may delete this launcher; if it does, reinstall with: ${installerHint()}`;
	if (target.method === "binary") {
		if (target.replacesSymlink) {
			console.log(chalk.dim("Replacing the package-manager launcher with the standalone binary."));
		}
		await updateViaBinaryAt(target.path, build, {
			validateExistingTarget: target.validateExistingTarget,
			onProgress,
		});
		if (target.replacesSymlink) console.log(chalk.yellow(unmanaged));
		return build.version;
	}
	// Without package-manager routing only a Windows script launcher resolves
	// to a manager (the bun/npm bin-dir probes are skipped), so its path is known.
	if (target.method !== "npm" || !target.path) throw new Error(`Could not resolve ${APP_NAME} launcher path in PATH`);
	console.log(chalk.dim("This release ships as a standalone binary; replacing the script launcher."));
	await updateViaShimTakeover(target.path, build, { onProgress });
	console.log(chalk.yellow(unmanaged));
	return build.version;
}

/**
 * Update a package-manager install (bun, npm, Homebrew, mise, Nix) to npm's
 * release for the channel.
 */
async function runManagedUpdate(
	target: ManagedUpdateTarget | undefined,
	targetError: unknown,
	request: UpdateRequest,
): Promise<UpdateOutcome> {
	let release: ReleaseInfo;
	try {
		release = await getLatestRelease({ channel: request.channel });
	} catch (err) {
		throw updateError("Failed to check for updates", err);
	}
	if (!announceOffer(release.version, request)) return { kind: "current" };
	if (release.packages.pkg !== PACKAGE) {
		console.log(chalk.cyan(`The npm package moved to ${release.packages.pkg}; updating migrates this install.`));
	}
	if (request.check) return { kind: "available", version: release.version };

	let installed = release.version;
	try {
		if (!target) throw targetError;
		if (
			request.channel === "canary" &&
			(target.method === "nix" || target.method === "brew" || target.method === "mise")
		) {
			const reason = "Canary updates are only supported for bun, npm, or binary installs.";
			console.log(chalk.yellow(reason));
			return { kind: "unsupported", reason };
		}
		if (target.method === "nix") {
			const reason = "This installation is managed by Nix and cannot update itself.";
			console.log(chalk.yellow(reason));
			console.log(chalk.dim("Update the flake input or profile that provides omp, then rebuild."));
			return { kind: "unsupported", reason };
		}
		const installing = (): void => request.onProgress?.({ phase: "installing", version: release.version });
		if (target.method === "brew") {
			installing();
			await updateViaHomebrew(release.version, request.force);
		} else if (target.method === "mise") {
			installing();
			await updateViaMise(release.version, request.force, target.tool);
		} else if (shouldForceBinaryUpdate(release)) {
			installed = await updateToStandaloneBinary(target.method, release, request.channel, request.onProgress);
		} else {
			installing();
			await updateViaManager(
				release,
				target.path,
				packageManagerUpdateSteps(target.method, release, request.onProgress),
			);
		}
		if (request.persistChannel) persistChannel(request.channel);
	} catch (err) {
		throw updateError("Update failed", err);
	}
	return { kind: "installed", version: installed };
}

/**
 * Run the update command.
 *
 * The installer that owns the PATH `omp` decides where the version comes
 * from: a standalone binary asks the build service, a package-manager install
 * asks npm. When no target resolves, the running build's kind decides, so
 * `--check` still answers; installing then fails on the unresolved target.
 *
 * Progress and results print to stdout. Throws when the check or the install
 * fails, or when another update holds the install lock.
 */
export async function runUpdateCommand(opts: UpdateOptions): Promise<UpdateOutcome> {
	const omp = await resolveEffectiveOmp();
	const manager = omp ? await managedInstallName(omp.launcher) : undefined;
	if (omp && manager) {
		const reason = `${omp.launcher} is installed and kept up to date by ${manager}; update it from ${manager}.`;
		console.log(chalk.yellow(reason));
		return { kind: "unsupported", reason };
	}
	// `update.channel` picks the channel; --canary/--stable switch and persist it.
	await Settings.init({ cwd: getProjectDir() });
	console.log(chalk.dim(`Current version: ${VERSION}`));
	const persistedChannel = readPersistedChannel() ?? "stable";
	const channel = opts.channel ?? persistedChannel;
	if (channel === "canary") console.log(chalk.dim("Current channel: canary"));
	const request: UpdateRequest = {
		force: opts.force,
		check: opts.check,
		channel,
		isChannelSwitch: opts.channel !== undefined && opts.channel !== persistedChannel,
		persistChannel: opts.channel !== undefined,
		onProgress: opts.onProgress,
	};

	const lock = opts.check ? undefined : acquireInstallLock();
	try {
		let target: UpdateTarget | undefined;
		let targetError: unknown;
		try {
			target = await resolveUpdateTarget({ allowPackageManagers: true, omp });
		} catch (err) {
			targetError = err;
		}
		if (target?.method === "binary") return await runBinaryUpdate(target, targetError, request);
		if (!target && isCompiledBinary()) return await runBinaryUpdate(undefined, targetError, request);
		return await runManagedUpdate(target, targetError, request);
	} finally {
		lock?.release();
	}
}
