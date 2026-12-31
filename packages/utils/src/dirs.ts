/**
 * Centralized path helpers for omp config directories.
 *
 * Uses PI_CONFIG_DIR (default ".omp") for the config root and
 * PI_CODING_AGENT_DIR to override the agent directory.
 *
 * On Linux, if XDG_DATA_HOME / XDG_STATE_HOME / XDG_CACHE_HOME environment
 * variables are set, paths are redirected to XDG-compliant locations under
 * $XDG_*_HOME/omp/. This requires running `omp config migrate` first to
 * move data to the new locations. No filesystem existence checks are performed
 * — if the env var is set, omp trusts that the migration has been done.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isMainThread } from "node:worker_threads";
import { expandWindowsLongPath } from "@oh-my-pi/pi-natives/path";
import packageJson from "../package.json" with { type: "json" };
import { isEnoent, isEnotdir } from "./fs-error";
import { isPidAlive } from "./pid";
import { bunTestRunnerId, isBunTestRunner, isBunTestRuntime } from "./test-runtime";

/** App name (e.g. "omp") */
export const APP_NAME: string = "omp";

/** Public homepage that inference gateways (OpenRouter, Vercel AI Gateway) credit omp traffic to. */
export const APP_URL: string = "https://omp.sh/";

/** Config directory name (e.g. ".omp") */
export const CONFIG_DIR_NAME: string = ".omp";

/** Ordered main settings filenames: canonical write target first, legacy-compatible YAML fallback second. */
export const MAIN_CONFIG_FILENAMES = ["config.yml", "config.yaml"] as const;

/** Version (e.g. "1.0.0") */
export const VERSION: string = packageJson.version;

/** Default User-Agent header string (e.g. "omp/17.2.12") */
export const USER_AGENT = `omp/${VERSION}`;

/**
 * omp's identity with its platform in release-asset naming, `omp/<version> (<os>-<arch>)`
 * (e.g. "omp/17.2.12 (darwin-arm64)", "omp/17.2.12 (windows-x64)").
 */
export const CLIENT_IDENTITY = `${USER_AGENT} (${process.platform === "win32" ? "windows" : process.platform}-${process.arch})`;

/** Minimum Bun version */
export const MIN_BUN_VERSION: string = packageJson.engines.bun.replace(/[^0-9.]/g, "");

const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const PROFILE_ENV_KEYS = ["OMP_PROFILE", "PI_PROFILE"] as const;

/**
 * Names Windows treats as reserved device aliases. Matches the basename
 * itself as well as any `BASENAME.<anything>` form, because Windows reserves
 * `CON.foo`/`PRN.txt`/etc. too — using them as a profile name would let
 * `setProfile` accept the input only for directory creation to fail later
 * with a confusing `ENOENT`/`EINVAL`. Case-insensitive: NTFS treats `CON`
 * and `con` identically.
 */
const WINDOWS_RESERVED_BASENAME_RE = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\..*)?$/i;

/**
 * Whether `name` is a Windows reserved device name (`CON`, `PRN`, `AUX`, `NUL`,
 * `COM0`-`COM9`, `LPT0`-`LPT9`). Windows reserves these in any letter case, also
 * with an extension (`con.txt`), so no file or folder can take such a name.
 */
export function isWindowsReservedBasename(name: string): boolean {
	return WINDOWS_RESERVED_BASENAME_RE.test(name);
}

/**
 * Normalize and validate a profile name. Returns `undefined` for the implicit
 * default (empty string, whitespace, or the explicit "default" sentinel) and
 * throws for syntactically invalid or platform-reserved names.
 *
 * Exported so consumers of `@oh-my-pi/pi-utils/dirs` (CLI bootstrap, tests,
 * downstream tools) can validate user input without re-deriving the rules.
 */
export function normalizeProfileName(profile: string | undefined): string | undefined {
	const normalized = profile?.trim();
	if (!normalized || normalized === "default") return undefined;
	if (
		normalized === "." ||
		normalized === ".." ||
		normalized.endsWith(".") ||
		!PROFILE_NAME_RE.test(normalized) ||
		isWindowsReservedBasename(normalized)
	) {
		throw new Error(
			`Invalid OMP profile "${profile}". Profile names must match ${PROFILE_NAME_RE.source}, ` +
				`cannot be "." or "..", cannot end with ".", and cannot be a Windows reserved device name ` +
				`(CON, PRN, AUX, NUL, COM0-9, LPT0-9, or any of those with an extension).`,
		);
	}
	return normalized;
}

/**
 * Resolve the active profile from the two profile env vars. `OMP_PROFILE` is the
 * canonical variable and takes precedence; `PI_PROFILE` is the legacy
 * compatibility fallback, consulted only when `OMP_PROFILE` is undefined. An
 * explicitly-empty `OMP_PROFILE` therefore selects the default profile rather
 * than silently inheriting `PI_PROFILE`. Delegates validation/normalization to
 * {@link normalizeProfileName} (which throws on a syntactically invalid value).
 */
export function resolveProfileEnv(omp: string | undefined, pi: string | undefined): string | undefined {
	return normalizeProfileName(omp !== undefined ? omp : pi);
}

function getProfileFromEnv(): string | undefined {
	return resolveProfileEnv(process.env.OMP_PROFILE, process.env.PI_PROFILE);
}

/**
 * Module-load profile resolution. Unlike {@link getProfileFromEnv}, an invalid
 * OMP_PROFILE/PI_PROFILE value does NOT throw here — a bad env var must not
 * crash a bare `import` of this module with an uncaught stack trace before the
 * CLI's error handling is in scope. The default profile is used instead; the
 * CLI re-validates the env (see `runCli` in coding-agent/src/cli.ts) so the
 * user still gets a clean "Invalid OMP profile" message.
 */
function readProfileFromEnvSafe(): string | undefined {
	try {
		return getProfileFromEnv();
	} catch {
		return undefined;
	}
}

/** Profile-independent config root (~/.omp), shared by every omp profile. */
export function getBaseConfigRoot(): string {
	return path.join(os.homedir(), getConfigDirName());
}

function getProfileConfigRoot(profile: string | undefined): string {
	const root = getBaseConfigRoot();
	return profile ? path.join(root, "profiles", profile) : root;
}

function readPiProfileFromEnvSafe(): string | undefined {
	try {
		return normalizeProfileName(process.env.PI_PROFILE);
	} catch {
		return undefined;
	}
}

function getProfileAgentDir(profile: string): string {
	return path.join(getProfileConfigRoot(profile), "agent");
}

function isProfileDerivedAgentDir(profile: string | undefined, agentDirEnv: string | undefined): boolean {
	return profile !== undefined && agentDirEnv === getProfileAgentDir(profile);
}
// =============================================================================
// Project directory
// =============================================================================

/**
 * On macOS, strip /private prefix only when both paths resolve to the same location.
 * This preserves aliases like /private/tmp -> /tmp without rewriting unrelated paths.
 */
function standardizeMacOSPath(p: string): string {
	if (process.platform !== "darwin" || !p.startsWith("/private/")) return p;
	const stripped = p.slice("/private".length);
	try {
		if (fs.realpathSync(p) === fs.realpathSync(stripped)) {
			return stripped;
		}
	} catch {}
	return p;
}

/** Keep the current directory's spelling while expanding Windows 8.3 aliases. */
function standardizeProjectPath(p: string): string {
	return process.platform === "win32" ? expandWindowsLongPath(p) : standardizeMacOSPath(p);
}

export interface EquivalentPathOptions {
	/**
	 * Resolve a path that does not exist yet through its deepest existing ancestor, keeping the
	 * missing suffix, so a symlinked parent canonicalizes the same before and after the path appears.
	 */
	throughMissing?: boolean;
	/**
	 * With `throughMissing`, a memo shared across calls, keyed by resolved input path. Every resolved
	 * path and missing-path ancestor lands in it, so a bulk scan resolves each shared directory once.
	 * Valid only while the paths it holds do not change: create one per scan.
	 */
	cache?: Map<string, string>;
}

/**
 * Drop the Windows extended-length prefix (`\\?\C:\x` → `C:\x`, `\\?\UNC\host\share` → `\\host\share`),
 * so prefixed and plain spellings of one path agree. Other device paths (`\\?\Volume{…}\x`) have no plain
 * spelling and stay as they are. Identity off Windows, where the prefix means nothing.
 */
export function stripWindowsExtendedLengthPrefix(inputPath: string): string {
	if (process.platform !== "win32" || !inputPath.startsWith("\\\\?\\")) return inputPath;
	const rest = inputPath.slice(4);
	if (/^[a-z]:/i.test(rest)) return rest;
	return /^unc\\/i.test(rest) ? `\\\\${rest.slice(4)}` : inputPath;
}

export function resolveEquivalentPath(inputPath: string, options?: EquivalentPathOptions): string {
	const resolvedPath = path.resolve(stripWindowsExtendedLengthPrefix(inputPath));
	if (options?.throughMissing) return resolveThroughMissing(resolvedPath, options.cache);
	try {
		return canonicalPath(resolvedPath);
	} catch {
		return resolvedPath;
	}
}

/** `realpathSync` plus Windows 8.3 expansion, which `realpathSync` leaves in place; throws on a missing path. */
function canonicalPath(resolvedPath: string): string {
	return expandWindowsLongPath(fs.realpathSync(resolvedPath));
}

/** Resolve a missing path through its deepest existing ancestor, keeping the missing suffix. */
function resolveThroughMissing(resolvedPath: string, cache: Map<string, string> | undefined): string {
	let result = cache?.get(resolvedPath);
	if (result !== undefined) return result;
	try {
		result = canonicalPath(resolvedPath);
	} catch {
		const parent = path.dirname(resolvedPath);
		// Only an existing path can be expanded, so the missing leaf joins after its ancestor's expansion.
		result =
			parent === resolvedPath
				? resolvedPath
				: path.join(resolveThroughMissing(parent, cache), path.basename(resolvedPath));
	}
	cache?.set(resolvedPath, result);
	return result;
}

function comparablePath(inputPath: string, options?: EquivalentPathOptions): string {
	const resolvedPath = resolveEquivalentPath(inputPath, options);
	return process.platform === "win32" ? resolvedPath.toLowerCase() : resolvedPath;
}

export function normalizePathForComparison(inputPath: string): string {
	return comparablePath(inputPath);
}

/**
 * Compare paths already normalized by {@link normalizePathForComparison}.
 *
 * Returns the relative path (an empty string when the paths are equal), or
 * `null` when the candidate is outside the root. Callers classifying one
 * candidate against several static roots can normalize each side once and
 * reuse the public helpers' containment semantics without repeating realpath
 * work.
 *
 * The comparison itself is lexical: it never resolves symlinks. Callers that
 * want a purely lexical check may pass `path.resolve()`d paths instead, as long
 * as both sides are prepared the same way.
 */
export function relativePathWithinNormalizedRoot(normalizedRoot: string, normalizedCandidate: string): string | null {
	const relative = path.relative(normalizedRoot, normalizedCandidate);
	// `..name` is a child; only a `..` segment leaves the root.
	if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
	return relative;
}

/**
 * Lexical containment: `candidate` is `root` itself or below it. Symlinks are not resolved; the
 * comparison is `path.relative`'s, so it follows the platform (case-insensitive on Windows).
 * Callers resolve or normalize both sides first. Use {@link pathIsWithin} to compare through
 * symlinks.
 */
export function pathIsWithinLexical(root: string, candidate: string): boolean {
	return relativePathWithinNormalizedRoot(root, candidate) !== null;
}

/** `options` apply to `candidate` only. */
export function pathIsWithin(root: string, candidate: string, options?: EquivalentPathOptions): boolean {
	const normalizedRoot = normalizePathForComparison(root);
	const normalizedCandidate = comparablePath(candidate, options);
	return relativePathWithinNormalizedRoot(normalizedRoot, normalizedCandidate) !== null;
}

export function relativePathWithinRoot(root: string, candidate: string): string | null {
	const normalizedRoot = normalizePathForComparison(root);
	const normalizedCandidate = normalizePathForComparison(candidate);
	return relativePathWithinNormalizedRoot(normalizedRoot, normalizedCandidate) || null;
}

let projectDir: string | undefined;

/** Get the project directory. */
export function getProjectDir(): string {
	if (projectDir === undefined) {
		let cwd: string | undefined;
		try {
			cwd = process.cwd();
		} catch {
			const candidates = [process.env.PWD, os.homedir(), os.tmpdir()];
			for (const candidate of candidates) {
				if (!candidate || !path.isAbsolute(candidate)) continue;
				try {
					process.chdir(candidate);
					cwd = candidate;
					break;
				} catch {}
			}
			if (cwd === undefined) {
				throw new Error("Unable to determine an accessible working directory");
			}
		}
		// Normalize outside the fallback: a native-addon failure is not an inaccessible cwd,
		// and must surface as itself instead of relocating the process.
		projectDir = standardizeProjectPath(cwd);
	}
	return projectDir;
}

/** Set the project directory. Only the main thread may change the process's OS cwd. */
export function setProjectDir(dir: string): void {
	const resolved = standardizeProjectPath(path.resolve(dir));
	if (isMainThread) process.chdir(resolved);
	projectDir = resolved;
}

/** Reset the cached project directory (test seam). */
export function __resetProjectDirCacheForTests(): void {
	projectDir = undefined;
}

/** Whether a path is absent or not a directory; `strict` propagates non-missing stat failures. */
export async function directoryIsMissing(dir: string, options?: { strict?: boolean }): Promise<boolean> {
	try {
		return !(await fs.promises.stat(dir)).isDirectory();
	} catch (error) {
		if (isEnoent(error) || isEnotdir(error)) return true;
		if (options?.strict) throw error;
		return false;
	}
}

/** Whether a path is an existing directory; `strict` propagates non-missing stat failures. */
export async function directoryExists(dir: string, options?: { strict?: boolean }): Promise<boolean> {
	try {
		return (await fs.promises.stat(dir)).isDirectory();
	} catch (error) {
		if (options?.strict && !isEnoent(error) && !isEnotdir(error)) throw error;
		return false;
	}
}

/**
 * Whether `dir` both exists and can be entered. POSIX `stat` succeeds for a
 * directory whose own search/execute permission is denied (it only needs
 * +x on the parent chain), so existence alone does not imply `chdir` works.
 * Callers that adopt a directory as a working directory must check this
 * rather than {@link directoryExists} alone.
 */
export async function directoryIsEnterable(dir: string): Promise<boolean> {
	try {
		const [stats] = await Promise.all([fs.promises.stat(dir), fs.promises.access(dir, fs.constants.X_OK)]);
		return stats.isDirectory();
	} catch {
		return false;
	}
}

/** Whether `dir` is enterable, synchronous variant. See {@link directoryIsEnterable}. */
export function directoryIsEnterableSync(dir: string): boolean {
	try {
		fs.accessSync(dir, fs.constants.X_OK);
		return fs.statSync(dir).isDirectory();
	} catch {
		return false;
	}
}

/**
 * `dir` (default: the project directory) when it is enterable, otherwise the
 * project directory, otherwise the home directory. Used by spawns that must
 * preserve directory-relative behavior when healthy but still start after the
 * directory was removed (e.g. a deleted worktree).
 */
export function getSafeProjectCwd(dir?: string): string {
	if (dir !== undefined && directoryIsEnterableSync(dir)) return dir;
	try {
		const projectDir = getProjectDir();
		if (directoryIsEnterableSync(projectDir)) return projectDir;
	} catch {}
	return os.homedir();
}

/** Get the config directory name relative to home (e.g. ".omp" or PI_CONFIG_DIR override). */
export function getConfigDirName(): string {
	return process.env.PI_CONFIG_DIR || CONFIG_DIR_NAME;
}

// =============================================================================
// DirResolver — cached, XDG-aware path resolution
// =============================================================================

type XdgCategory = "data" | "state" | "cache";

const WORKTREES_SUBDIR = "wt";
const REMOTE_SUBDIR = "remote";

/**
 * Resolves and caches all omp directory paths. On Linux, when XDG environment
 * variables are set, paths are redirected under $XDG_*_HOME/omp/. A new
 * instance is created whenever the agent directory changes, which naturally
 * invalidates all cached paths.
 */
class DirResolver {
	readonly configRoot: string;
	readonly agentDir: string;

	// Per-category base dirs. Without XDG, all three equal configRoot / agentDir.
	// With XDG on Linux, they point to $XDG_*_HOME/omp/.
	readonly rootDirs: Readonly<Record<XdgCategory, string>>;
	readonly #agentDirs: Record<XdgCategory, string>;
	readonly baseRootDirs: Readonly<Record<XdgCategory, string>>;

	// Memoized subdirectory paths, keyed by category first: one subdir string resolves to a different base per category.
	readonly #rootCache: Record<XdgCategory | "config", Map<string, string>> = {
		config: new Map(),
		data: new Map(),
		state: new Map(),
		cache: new Map(),
	};
	readonly #agentCache: Record<XdgCategory | "config", Map<string, string>> = {
		config: new Map(),
		data: new Map(),
		state: new Map(),
		cache: new Map(),
	};

	constructor(options: { agentDirOverride?: string; profile?: string } = {}) {
		const profile = normalizeProfileName(options.profile);
		this.configRoot = getProfileConfigRoot(profile);

		const defaultAgent = path.join(this.configRoot, "agent");
		const agentDirOverride = profile ? undefined : options.agentDirOverride;
		this.agentDir = agentDirOverride ? path.resolve(agentDirOverride) : defaultAgent;
		const isDefault = this.agentDir === defaultAgent;

		// XDG is a Linux convention. On supported platforms, default profile state
		// resolves under $XDG_*_HOME/omp once `omp config init-xdg` has migrated
		// the user's data. Named profiles follow a stricter rule: the XDG choice
		// is keyed on the profile-specific XDG path, never the base app root.
		//
		// Why: if we consulted the base app root for named profiles too, the same
		// profile could resolve to `~/.omp/profiles/<name>` on first activation
		// (when no $XDG_*_HOME/omp exists yet) and then silently move to
		// `$XDG_*_HOME/omp/profiles/<name>` the moment the base appeared, orphaning
		// the earlier state. Pinning on the profile path means a profile's location
		// is decided at first activation and stays put until the user explicitly
		// migrates it (e.g. by mkdir'ing the XDG profile dir).
		let xdgData: string | undefined;
		let xdgState: string | undefined;
		let xdgCache: string | undefined;
		const xdgPlatform = process.platform === "linux" || process.platform === "darwin";
		if (xdgPlatform && isDefault) {
			const resolveIf = (envVar: string) => {
				const value = process.env[envVar];
				if (!value) return undefined;
				try {
					const appRoot = path.join(value, APP_NAME);
					if (profile) {
						const profilePath = path.join(appRoot, "profiles", profile);
						if (fs.existsSync(profilePath)) return profilePath;
						return undefined;
					}
					return fs.existsSync(appRoot) ? appRoot : undefined;
				} catch {}
				return undefined;
			};
			xdgData = resolveIf("XDG_DATA_HOME");
			xdgState = resolveIf("XDG_STATE_HOME");
			xdgCache = resolveIf("XDG_CACHE_HOME");
		}

		// XDG choice for machine-global paths (daemon scopes shared by every
		// process): keyed only on the base app root, independent of both the
		// profile and any agent-dir override, so every omp process on the machine
		// agrees on one location. These hold process-scoped runtime state
		// (sockets, tokens), so there is no migration to protect.
		const resolveBase = (envVar: string) => {
			if (!xdgPlatform) return undefined;
			const value = process.env[envVar];
			if (!value) return undefined;
			try {
				const appRoot = path.join(value, APP_NAME);
				return fs.existsSync(appRoot) ? appRoot : undefined;
			} catch {}
			return undefined;
		};

		this.rootDirs = {
			data: xdgData ?? this.configRoot,
			state: xdgState ?? this.configRoot,
			cache: xdgCache ?? this.configRoot,
		};
		// XDG flattens the agent/ prefix: ~/.omp/agent/sessions → $XDG_DATA_HOME/omp/sessions
		this.#agentDirs = {
			data: xdgData ?? this.agentDir,
			state: xdgState ?? this.agentDir,
			cache: xdgCache ?? this.agentDir,
		};
		const baseRoot = getBaseConfigRoot();
		this.baseRootDirs = {
			data: resolveBase("XDG_DATA_HOME") ?? baseRoot,
			state: resolveBase("XDG_STATE_HOME") ?? baseRoot,
			cache: resolveBase("XDG_CACHE_HOME") ?? baseRoot,
		};
	}

	/** Profile-independent config-root subdirectory, with optional XDG override. Shared across profiles. */
	baseRootSubdir(subdir: string, xdg?: XdgCategory): string {
		return path.join(xdg ? this.baseRootDirs[xdg] : getBaseConfigRoot(), subdir);
	}

	/** Config-root subdirectory, with optional XDG override. */
	rootSubdir(subdir: string, xdg?: XdgCategory): string {
		const cache = this.#rootCache[xdg ?? "config"];
		const cached = cache.get(subdir);
		if (cached) return cached;
		const base = xdg ? this.rootDirs[xdg] : this.configRoot;
		const result = path.join(base, subdir);
		cache.set(subdir, result);
		return result;
	}

	/** Agent subdirectory, with optional XDG override. */
	agentSubdir(userAgentDir: string | undefined, subdir: string, xdg?: XdgCategory): string {
		if (!userAgentDir || userAgentDir === this.agentDir) {
			const cache = this.#agentCache[xdg ?? "config"];
			const cached = cache.get(subdir);
			if (cached) return cached;
			const base = xdg ? this.#agentDirs[xdg] : this.agentDir;
			const result = path.join(base, subdir);
			cache.set(subdir, result);
			return result;
		}
		return path.join(userAgentDir, subdir);
	}
}

/**
 * Decide which `PI_CODING_AGENT_DIR` value to capture as the pre-profile
 * baseline. A value equal to a profile's derived agent dir is profile-derived
 * (propagated by a parent's `setProfile`), so it must NOT be snapshotted as the
 * default-mode baseline — otherwise default mode would resolve to the profile's
 * agent dir. The profile source can be the active profile or a lower-priority
 * `PI_PROFILE` that was bypassed because `OMP_PROFILE` explicitly selected the
 * default profile. Returns `undefined` in those cases so reset falls back to the
 * standard `~/.omp/agent`.
 */
function resolvePreProfileAgentDir(
	profile: string | undefined,
	agentDirEnv: string | undefined,
	profileAgentDirSource: string | undefined = profile,
): string | undefined {
	return isProfileDerivedAgentDir(profile ?? profileAgentDirSource, agentDirEnv) ? undefined : agentDirEnv;
}

let activeProfile = readProfileFromEnvSafe();

/**
 * Resolve the agent-dir override for the current `activeProfile` from the live
 * environment. A named profile derives its own agent dir (no override); default
 * mode honors a non-profile `PI_CODING_AGENT_DIR` (see
 * {@link resolvePreProfileAgentDir}). Shared by the module-load resolver and
 * {@link refreshDirsFromEnv} so both apply identical logic.
 */
function resolveActiveAgentDirOverride(): string | undefined {
	return activeProfile
		? undefined
		: resolvePreProfileAgentDir(undefined, process.env.PI_CODING_AGENT_DIR, readPiProfileFromEnvSafe());
}

let dirs = new DirResolver({
	agentDirOverride: resolveActiveAgentDirOverride(),
	profile: activeProfile,
});
/** The agent dir this process resolves without an override: under `bun test`, the developer's own. */
const DEFAULT_AGENT_DIR = path.join(getProfileConfigRoot(activeProfile), "agent");

/**
 * True in a `bun test` process still on the developer's real agent dir: no test chose another
 * ({@link setAgentDir}), or one restored it, which re-exports the real dir as `PI_CODING_AGENT_DIR`.
 * Writers of persistent agent state (history and transcript indexes, the custom-session registry)
 * skip their default stores then, so suites never leave rows or markers in the user's own state.
 */
export function isTestOnRealAgentDir(): boolean {
	return isBunTestRuntime() && dirs.agentDir === DEFAULT_AGENT_DIR;
}
/**
 * Snapshot of `PI_CODING_AGENT_DIR` from before the first named-profile
 * activation. Reset paths restore this value (or its absence) instead of
 * unconditionally deleting the env var. Without the snapshot, a process started
 * with `PI_CODING_AGENT_DIR=/custom` then `setProfile("work")` then
 * `setProfile(undefined)` would silently lose `/custom` and fall back to
 * `~/.omp/agent`. Captured at module load — ignoring a profile-derived value
 * inherited from a parent's `setProfile` (see {@link resolvePreProfileAgentDir})
 * — and refreshed on `setAgentDir`, since that call is the user explicitly
 * redefining the baseline.
 */
let preProfileAgentDirEnv: string | undefined = resolvePreProfileAgentDir(
	activeProfile,
	process.env.PI_CODING_AGENT_DIR,
	activeProfile ?? readPiProfileFromEnvSafe(),
);
// Anchor home for the resolver. Captured at module load to stay stable across
// test mocks of `os.homedir()`. `getPluginsDir(home)` compares against this so
// production callers (`home === RESOLVER_HOME`) hit the XDG-aware resolver while
// tests passing a temp HOME short-circuit to a deterministic path.
const RESOLVER_HOME = os.homedir();

/**
 * Rebuild the dirs resolver from the current environment, reusing the profile
 * resolved at module load. Directory-affecting keys (XDG_*_HOME and, in default
 * mode, `PI_CODING_AGENT_DIR`) loaded from a profile/agent `.env` only reach
 * `process.env` *after* this module froze the resolver at import time, so
 * `env.ts` calls this once after applying its `.env` files. The agent `.env`
 * location derives from the profile name + home before this runs, so the
 * rebuild re-reads only the directory vars, never the profile selection. The
 * `preProfileAgentDirEnv` snapshot is intentionally left untouched.
 */
export function refreshDirsFromEnv(): void {
	dirs = new DirResolver({
		agentDirOverride: resolveActiveAgentDirOverride(),
		profile: activeProfile,
	});
}

// =============================================================================
// Root directories
// =============================================================================

/** Get the config root directory (~/.omp). */
export function getConfigRootDir(): string {
	return dirs.configRoot;
}

/** Omp-owned state locations and the checkout bases intentionally hosted within them. */
export function getManagedFileChangeRoots(): { stateRoots: string[]; workRoots: string[] } {
	const base = getBaseConfigRoot();
	const stateRoots = new Set([base, dirs.configRoot, dirs.agentDir]);
	for (const category of ["data", "state", "cache"] as const) {
		stateRoots.add(dirs.rootDirs[category]);
		stateRoots.add(dirs.baseRootDirs[category]);
	}
	// A named profile can coexist with a relocated default agent in this process.
	if (preProfileAgentDirEnv) stateRoots.add(path.resolve(preProfileAgentDirEnv));

	// Legacy and XDG layouts can coexist after migration. Keep managed checkouts
	// visible in either, but don't treat a state/cache root as a checkout base.
	const workRoots = new Set([getWorktreesDir(), getRemoteDir()]);
	for (const root of new Set([base, dirs.configRoot, dirs.baseRootDirs.data, dirs.rootDirs.data])) {
		workRoots.add(path.join(root, WORKTREES_SUBDIR));
		workRoots.add(path.join(root, REMOTE_SUBDIR));
	}
	for (const root of stateRoots) workRoots.delete(root);
	return { stateRoots: [...stateRoots], workRoots: [...workRoots] };
}

/** Set the coding agent directory. Creates a fresh resolver, invalidating all cached paths. */
export function setAgentDir(dir: string): void {
	activeProfile = undefined;
	dirs = new DirResolver({ agentDirOverride: dir });
	process.env.PI_CODING_AGENT_DIR = dir;
	preProfileAgentDirEnv = dir;
	for (const key of PROFILE_ENV_KEYS) {
		delete process.env[key];
	}
}

/**
 * Test-only: reset the pre-profile `PI_CODING_AGENT_DIR` snapshot to whatever
 * the current environment looks like. Cross-suite test pollution can otherwise
 * leak a stale snapshot through `setAgentDir` and corrupt `setProfile(undefined)`
 * restore semantics. Production code MUST NOT call this — the snapshot's
 * lifecycle is owned by `setAgentDir` / `setProfile` and a runtime caller has
 * no business clearing it.
 */
export function __resetProfileSnapshotForTests(): void {
	preProfileAgentDirEnv = resolvePreProfileAgentDir(
		activeProfile,
		process.env.PI_CODING_AGENT_DIR,
		activeProfile ?? readPiProfileFromEnvSafe(),
	);
}

/**
 * Test-only: rebuild profile + directory state from the current process env.
 * Production code keeps the module-load profile stable; tests that mutate
 * `setAgentDir`/`setProfile` need an exact restore point after they put env vars
 * back.
 */
export function __resetDirsFromEnvForTests(): void {
	activeProfile = readProfileFromEnvSafe();
	__resetProfileSnapshotForTests();
	refreshDirsFromEnv();
}

/** `process.env` keys {@link setAgentDir} and {@link setProfile} write. */
const AGENT_DIR_ENV_KEYS = ["PI_CODING_AGENT_DIR", ...PROFILE_ENV_KEYS] as const;

/**
 * Test-only: capture the profile + directory state — the active profile, the
 * resolver, the pre-profile `PI_CODING_AGENT_DIR` snapshot, and the
 * `PI_CODING_AGENT_DIR`/`OMP_PROFILE`/`PI_PROFILE` env values — and return a
 * function that puts exactly that state back (an absent env value stays
 * absent). Unlike {@link __resetDirsFromEnvForTests}, the restore derives
 * nothing from the environment: the env cannot tell the active profile from an
 * `OMP_PROFILE` written after module load, and it does not hold the pre-profile
 * agent dir `setProfile(undefined)` returns to. Production code MUST NOT call
 * this.
 */
export function __saveDirsForTests(): () => void {
	const savedProfile = activeProfile;
	const savedDirs = dirs;
	const savedPreProfileAgentDirEnv = preProfileAgentDirEnv;
	const savedEnv = AGENT_DIR_ENV_KEYS.map(key => [key, process.env[key]] as const);
	return () => {
		activeProfile = savedProfile;
		dirs = savedDirs;
		preProfileAgentDirEnv = savedPreProfileAgentDirEnv;
		for (const [key, value] of savedEnv) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	};
}

/** Activate a named profile. Passing undefined or "default" returns to the default profile. */
export function setProfile(profile: string | undefined): void {
	const next = normalizeProfileName(profile);
	if (next && !activeProfile) {
		// First activation of a named profile in this process: snapshot the
		// current PI_CODING_AGENT_DIR so a later reset can restore the user's
		// explicit override. Subsequent profile switches keep the original
		// snapshot — the "pre-profile" baseline is the state before profiles
		// entered the picture, not the state between two activations.
		preProfileAgentDirEnv = resolvePreProfileAgentDir(
			undefined,
			process.env.PI_CODING_AGENT_DIR,
			readPiProfileFromEnvSafe(),
		);
	}
	activeProfile = next;
	if (activeProfile) {
		dirs = new DirResolver({ profile: activeProfile });
		process.env.OMP_PROFILE = activeProfile;
		process.env.PI_PROFILE = activeProfile;
		process.env.PI_CODING_AGENT_DIR = dirs.agentDir;
	} else {
		for (const key of PROFILE_ENV_KEYS) {
			delete process.env[key];
		}
		if (preProfileAgentDirEnv === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = preProfileAgentDirEnv;
		}
		dirs = new DirResolver({ agentDirOverride: preProfileAgentDirEnv });
	}
}

/** Get the active named profile. Undefined means the default profile. */
export function getActiveProfile(): string | undefined {
	return activeProfile;
}

/**
 * The named profile whose config root holds `filePath` (`~/.omp/profiles/<name>/…`); undefined for the
 * default profile's files, paths outside the config root, and directory names that are no valid profile.
 */
export function profileOwningPath(filePath: string): string | undefined {
	const relative = path.relative(path.join(getBaseConfigRoot(), "profiles"), path.resolve(filePath));
	if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
	const segments = relative.split(path.sep);
	if (segments.length < 2) return undefined;
	try {
		return normalizeProfileName(segments[0]);
	} catch {
		return undefined;
	}
}

/** Resolve the config root that backs a profile without activating it. */
export function getProfileRootDir(profile: string | undefined): string {
	return getProfileConfigRoot(normalizeProfileName(profile));
}
/** Get the agent config directory (~/.omp/agent). */
export function getAgentDir(): string {
	return dirs.agentDir;
}

/** Get the project-local config directory (.omp). */
export function getProjectAgentDir(cwd: string = getProjectDir()): string {
	return path.join(cwd, CONFIG_DIR_NAME);
}

// =============================================================================
// Config-root subdirectories (~/.omp/*)
// =============================================================================

/** Get the reports directory (~/.omp/reports). */
export function getReportsDir(): string {
	return dirs.rootSubdir("reports", "state");
}

/** Get the debug signal directory (~/.omp/debug): `omp debug` request and result files, keyed by pid. */
export function getDebugSignalDir(): string {
	return dirs.rootSubdir("debug", "state");
}

/**
 * Get the self-update state directory (~/.omp/update): the background
 * auto-update's status file and worker log, and the lock that keeps two
 * installs (`omp update`, auto-update) from running at once.
 */
export function getUpdateStateDir(): string {
	return dirs.rootSubdir("update", "state");
}

/**
 * Return a per-user directory (`<tmpdir>/<prefix>-<uid>`) under the OS temp dir
 * so `bun test` state never collides across accounts sharing `/tmp`.
 */
export function getTestTempDir(prefix: string): string {
	const uid = typeof process.getuid === "function" ? process.getuid() : os.userInfo().username;
	return path.join(os.tmpdir(), `${prefix}-${uid}`);
}

/**
 * Get the logs directory (~/.omp/logs). `bun test` processes get
 * `<tmpdir>/omp-test-logs-<uid>` instead, so suites never write into the
 * developer's real logs; the uid suffix
 * keeps users of a shared `/tmp` from owning each other's directory.
 */
export function getLogsDir(): string {
	if (isBunTestRuntime()) {
		return getTestTempDir("omp-test-logs");
	}
	return dirs.rootSubdir("logs", "state");
}

/**
 * Local-timezone `YYYY-MM-DD` day key (zero-padded), formatted exactly like
 * the rotating log sink's file naming: log files are named `omp.<day>.<pid>.log`
 * with the LOCAL day, not the UTC day `toISOString()` yields. Anything that
 * computes "today's" log path or matches same-day log files by name must use
 * this key, or between local midnight and UTC midnight it points at files that
 * do not exist (e.g. 00:00–08:00 in UTC+8).
 */
export function localDay(date: Date): string {
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** Get this process's dated log path (~/.omp/logs/omp.YYYY-MM-DD.PID.log, local-day named like the rotating sink). */
export function getLogPath(date = new Date(), pid = process.pid): string {
	return path.join(getLogsDir(), `${APP_NAME}.${localDay(date)}.${pid}.log`);
}

/**
 * The roots holding the plugin state (plugins directory, marketplaces registry) that omp uses
 * with the environment this process started with: the home config root, `$XDG_DATA_HOME/omp`
 * when set, and under each the directory of the profile active at startup, where the resolver
 * keeps that profile's state. Filled in Bun's test runner only, when this module loads and again
 * once `env.ts` has applied OMP's `.env` files ({@link captureDeveloperPluginStateRoots}), so a home
 * or XDG directory a test makes for itself is not taken for the developer's.
 */
const DEVELOPER_PLUGIN_STATE_ROOTS: string[] = [];

/**
 * The variables that place plugin state: the home, the config dir name, the XDG data home, the
 * profile, the agent dir, which holds one of OMP's `.env` files, and the temp dir names.
 */
const STARTUP_ENV_KEYS = [
	"HOME",
	"PI_CONFIG_DIR",
	"XDG_DATA_HOME",
	...PROFILE_ENV_KEYS,
	"PI_CODING_AGENT_DIR",
	"TMPDIR",
	"TMP",
	"TEMP",
] as const;
type StartupEnv = Partial<Record<(typeof STARTUP_ENV_KEYS)[number], string>>;
/** The variables of {@link STARTUP_ENV_KEYS} that OMP's `.env` files may set. */
const PLUGIN_STATE_ENV_KEYS = ["PI_CONFIG_DIR", "XDG_DATA_HOME"] as const;

/**
 * {@link STARTUP_ENV_KEYS} as `process.env` held them when this module loaded, with the home as the
 * resolver took it ({@link RESOLVER_HOME}): the closest view of the start environment where the
 * platform keeps no copy of it.
 */
const LOAD_ENV: StartupEnv = {
	HOME: RESOLVER_HOME,
	PI_CONFIG_DIR: process.env.PI_CONFIG_DIR,
	XDG_DATA_HOME: process.env.XDG_DATA_HOME,
	OMP_PROFILE: process.env.OMP_PROFILE,
	PI_PROFILE: process.env.PI_PROFILE,
	PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
};

/**
 * {@link STARTUP_ENV_KEYS} as this process started with them, and whether they come from the
 * environment block the kernel gave the process at exec. On Linux they do: `/proc/self/environ`,
 * which no change to `process.env` reaches, also one a test makes before it first loads this
 * module, and which every thread of the process reads alike; where a name occurs twice, the first
 * value, as `getenv` reads it. Elsewhere, or when that file cannot be read, {@link LOAD_ENV}.
 */
function readStartupEnv(): { env: StartupEnv; exec: boolean } {
	if (process.platform !== "linux") return { env: LOAD_ENV, exec: false };
	let block: string;
	try {
		block = fs.readFileSync("/proc/self/environ", "utf8");
	} catch {
		return { env: LOAD_ENV, exec: false };
	}
	const env: StartupEnv = {};
	for (const entry of block.split("\0")) {
		const separator = entry.indexOf("=");
		const key = STARTUP_ENV_KEYS.find(name => name === entry.slice(0, separator));
		if (separator > 0 && key !== undefined) env[key] ??= entry.slice(separator + 1);
	}
	return { env, exec: true };
}
let startupEnv: { env: StartupEnv; exec: boolean } | undefined;

/** The start environment ({@link readStartupEnv}), read the first time a test process needs it. */
function getStartupEnv(): { env: StartupEnv; exec: boolean } {
	startupEnv ??= readStartupEnv();
	return startupEnv;
}

/** The profile `env` selects, as the resolver reads it; undefined for the default or an invalid name. */
function startupProfile(env: StartupEnv): string | undefined {
	try {
		return resolveProfileEnv(env.OMP_PROFILE, env.PI_PROFILE);
	} catch {
		return undefined;
	}
}

/**
 * OMP's own `.env` files that `env.ts` reads for the environment `env`, in the order it applies
 * them: the agent dir's, the config root's, the home's. The profile's config root and agent dir as
 * the resolver derives them, or in the default profile an agent dir `PI_CODING_AGENT_DIR` names.
 */
function ompEnvFilePaths(env: StartupEnv): string[] {
	const home = env.HOME || RESOLVER_HOME;
	const baseRoot = path.join(home, env.PI_CONFIG_DIR || CONFIG_DIR_NAME);
	const profile = startupProfile(env);
	const configRoot = profile ? path.join(baseRoot, "profiles", profile) : baseRoot;
	const agentDir =
		!profile && env.PI_CODING_AGENT_DIR ? path.resolve(env.PI_CODING_AGENT_DIR) : path.join(configRoot, "agent");
	return [path.join(agentDir, ".env"), path.join(configRoot, ".env"), path.join(home, ".env")];
}

/**
 * @internal Startup seam for `env.ts`, which calls it with OMP's `.env` files right after applying
 * them, in the order it applies them, and with its parser for such a file: an `XDG_DATA_HOME` or
 * `PI_CONFIG_DIR` set there moves the developer's plugin state. This adds to
 * {@link DEVELOPER_PLUGIN_STATE_ROOTS} the roots of the environment this process started with
 * ({@link readStartupEnv}), with each of those two keys it lacks taken from the first file that
 * sets it, as `env.ts` would apply the files to that environment. It does so for `envFiles`, the
 * files of the profile and home the resolver uses, and again for the files of the start
 * environment's profile and home ({@link ompEnvFilePaths}), read with `readEnvFile`: a test that
 * selects another profile or home before it first loads pi-utils has `env.ts` read that one's
 * files, not the developer's. The profile comes from the start environment alone, as `env.ts`
 * picks the profile before it reads the files. It reads neither the live environment nor the
 * resolver built from it: a value set after startup, such as an XDG data root a test selects, is
 * the test's, not the developer's. Does nothing outside Bun's test runner, the only process that
 * reads those roots.
 */
export function captureDeveloperPluginStateRoots(
	envFiles: readonly Readonly<Record<string, string>>[] = [],
	readEnvFile?: (file: string) => Readonly<Record<string, string>>,
): void {
	if (!isBunTestRunner()) return;
	const startup = getStartupEnv().env;
	addDeveloperPluginStateRoots(startup, envFiles);
	if (readEnvFile) addDeveloperPluginStateRoots(startup, ompEnvFilePaths(startup).map(readEnvFile));
}

/** Adds the roots of `startup` with the keys it lacks from `envFiles` (see captureDeveloperPluginStateRoots). */
function addDeveloperPluginStateRoots(
	startup: StartupEnv,
	envFiles: readonly Readonly<Record<string, string>>[],
): void {
	const env: StartupEnv = { ...startup };
	for (const file of envFiles) {
		for (const key of PLUGIN_STATE_ENV_KEYS) env[key] ||= file[key];
	}
	const roots = [path.join(env.HOME || RESOLVER_HOME, env.PI_CONFIG_DIR || CONFIG_DIR_NAME)];
	if (env.XDG_DATA_HOME) roots.push(path.join(env.XDG_DATA_HOME, APP_NAME));
	const profile = startupProfile(env);
	if (profile) roots.push(...roots.map(root => path.join(root, "profiles", profile)));
	for (const root of roots) {
		if (!DEVELOPER_PLUGIN_STATE_ROOTS.includes(root)) DEVELOPER_PLUGIN_STATE_ROOTS.push(root);
	}
}
captureDeveloperPluginStateRoots();

const TEST_PLUGIN_STATE_DIR_PREFIX = "omp-test-plugins-";
/**
 * The name form {@link testPluginStatePath} gives a process's directory:
 * `<prefix><pid>-<pidns>-<instance>`, with the pid as `process.pid` prints it, the pid namespace as
 * {@link getPidNamespace} gives it, and the instance as {@link testPluginStateInstance} gives it:
 * a process start time in clock ticks, or a version 4 UUID.
 */
const TEST_PLUGIN_STATE_DIR_NAME = new RegExp(
	`^${TEST_PLUGIN_STATE_DIR_PREFIX}([1-9]\\d*)-(0|[1-9]\\d*)-(?:\\d+|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$`,
);

/**
 * What tells this process from an earlier one with the same pid, the same in every thread of it, so
 * that all of them name one plugin state directory whichever thread loads this module first. On
 * Linux, the process start time `/proc/self/stat` gives (field 22, clock ticks since boot), which
 * each thread reads alike. Elsewhere, or when that file cannot be read, the id the runner's main
 * thread shares with the worker threads it starts after it loaded this module ({@link
 * bunTestRunnerId}): there, a worker started before that keeps an id, and so a directory, of its own.
 * Read the first time a test process names its plugin state directory, never at load.
 */
function testPluginStateInstance(): string {
	if (process.platform === "linux") {
		try {
			const stat = fs.readFileSync("/proc/self/stat", "utf8");
			// The command name, field 2, may hold spaces and parentheses: the fields after it start
			// after its last `)`, field 3 first.
			const startTime = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
			if (startTime !== undefined && /^\d+$/.test(startTime)) return startTime;
		} catch {}
	}
	return bunTestRunnerId() ?? crypto.randomUUID();
}
let pidNamespaceRead = false;
let pidNamespace: string | undefined;
/**
 * This process's pid namespace: the inode number `/proc/self/ns/pid` names, or `0` on a platform
 * without pid namespaces. A pid names a process only inside its namespace, and a test process in a
 * container or under `unshare --pid` can share this temp dir with pids this process cannot see.
 * Undefined on Linux when `/proc/self/ns/pid` cannot be read: the namespace is then unknown. Read
 * the first time a test process names or cleans up plugin state directories, never at load.
 */
function getPidNamespace(): string | undefined {
	if (!pidNamespaceRead) {
		pidNamespaceRead = true;
		try {
			pidNamespace = /^pid:\[([1-9]\d*)\]$/.exec(fs.readlinkSync("/proc/self/ns/pid"))?.[1];
		} catch {}
		pidNamespace ??= process.platform === "linux" ? undefined : "0";
	}
	return pidNamespace;
}
/**
 * The file a `bun test` process puts in its plugin state directory when it first names that
 * directory ({@link testPluginStatePath}). The cleanup removes only a directory that holds it, so a
 * directory that only has the name form, which another program may have made, stays.
 */
const TEST_PLUGIN_STATE_MARKER = ".omp-test-plugin-state";
let testPluginStateRoot: string | undefined;

/**
 * Removes the plugin state directories of `bun test` processes that have stopped, which their
 * names (`omp-test-plugins-<pid>-<pidns>-<instance>`) tell. A `bun test` process emits no `exit`, also
 * after a timeout, so it cannot remove its own directory; the next test process that makes one does.
 * The OS temp dir is shared, so only a real directory in that name form ({@link
 * TEST_PLUGIN_STATE_DIR_NAME}) that holds the {@link TEST_PLUGIN_STATE_MARKER} file goes, and where
 * the platform has user ids only one this user owns: another entry with the prefix, a file, a link,
 * a directory without the marker, or another user's directory stays. A directory
 * from another pid namespace stays too: its pid may belong to a live process this one cannot see.
 * A later test process of that namespace removes it, and when the namespace has gone, the OS temp
 * dir's own cleanup does. When this process cannot tell its own namespace, it removes nothing.
 */
function removeStoppedTestPluginStateDirs(tmpDir: string): void {
	const namespace = getPidNamespace();
	if (namespace === undefined) return;
	let entries: string[];
	try {
		entries = fs.readdirSync(tmpDir);
	} catch {
		return;
	}
	const uid = process.getuid?.();
	for (const entry of entries) {
		const match = TEST_PLUGIN_STATE_DIR_NAME.exec(entry);
		if (!match || match[2] !== namespace) continue;
		const pid = Number(match[1]);
		if (pid === process.pid || isPidAlive(pid)) continue;
		const dir = path.join(tmpDir, entry);
		try {
			const stat = fs.lstatSync(dir);
			if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) continue;
			if (!fs.lstatSync(path.join(dir, TEST_PLUGIN_STATE_MARKER)).isFile()) continue;
			fs.rmSync(dir, { recursive: true, force: true });
		} catch {}
	}
}

/**
 * The developer's own `subpath` (plugins directory, marketplaces registry) under each root and
 * under each profile of a root (`<root>/profiles/<name>`), whichever profile is active. Any of
 * them may be a link into a dotfiles checkout. Undefined when a root's profiles cannot be
 * determined: listing `<root>/profiles` fails with anything but a missing directory.
 */
function developerPluginStatePaths(subpath: string): string[] | undefined {
	const paths: string[] = [];
	for (const root of DEVELOPER_PLUGIN_STATE_ROOTS) {
		paths.push(path.join(root, subpath));
		let profiles: string[];
		try {
			profiles = fs.readdirSync(path.join(root, "profiles"));
		} catch (error) {
			if (isEnoent(error) || isEnotdir(error)) continue;
			return undefined;
		}
		for (const profile of profiles) paths.push(path.join(root, "profiles", profile, subpath));
	}
	return paths;
}

/**
 * Whether a plugin path names the developer's plugin state (`subpath` of a root): it lies inside
 * one of {@link DEVELOPER_PLUGIN_STATE_ROOTS} as spelled, or under another spelling its
 * directory does (`getPluginsDir(home)` with a symlink to the home), or the path itself resolves
 * into a root (a temp home whose `plugins` links to any profile's) or into one of the
 * developer's own `subpath`s ({@link developerPluginStatePaths}: one that links to a plugins
 * directory which itself links into a dotfiles checkout). The spelled check comes first because
 * `~/.omp/plugins` may be a symlink out of the config root that is still the developer's. When
 * the developer's profiles cannot be listed, a path outside the roots counts as theirs too.
 */
function isDeveloperPluginState(resolved: string, subpath: string): boolean {
	if (DEVELOPER_PLUGIN_STATE_ROOTS.some(root => pathIsWithinLexical(root, resolved))) return true;
	const realDir = comparablePath(path.dirname(resolved), { throughMissing: true });
	const realPath = comparablePath(resolved, { throughMissing: true });
	const inRoot = DEVELOPER_PLUGIN_STATE_ROOTS.some(root => {
		const realRoot = comparablePath(root, { throughMissing: true });
		return pathIsWithinLexical(realRoot, realDir) || pathIsWithinLexical(realRoot, realPath);
	});
	if (inRoot) return true;
	const developerPaths = developerPluginStatePaths(subpath);
	return (
		developerPaths === undefined ||
		developerPaths.some(developerPath =>
			pathIsWithinLexical(comparablePath(developerPath, { throughMissing: true }), realPath),
		)
	);
}

/**
 * Whether an entry of the plugins directory `dir`, or of its `node_modules`, is a link that
 * resolves into the developer's plugin state ({@link isDeveloperPluginState}). A temp home whose
 * `plugins/node_modules` links to the developer's would have an install or `link` replace the
 * developer's packages, though the plugins directory itself is the temp home's. The link's own
 * target counts too: a link to a developer file that does not exist yet resolves to the link
 * itself, and a write through it would create the developer's file.
 */
function hasEntryLinkedToDeveloperPluginState(dir: string): boolean {
	for (const parent of [dir, path.join(dir, "node_modules")]) {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(parent, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.isSymbolicLink()) continue;
			const link = path.join(parent, entry.name);
			if (isDeveloperPluginState(link, "plugins")) return true;
			let target: string;
			try {
				target = path.resolve(parent, fs.readlinkSync(link));
			} catch {
				continue;
			}
			if (isDeveloperPluginState(target, "plugins")) return true;
		}
	}
	return false;
}

/**
 * Keeps `bun test` processes out of the developer's plugin state. Plugin tests point
 * PluginManager at a temp directory by spying on the getters below; a test body that outlives
 * its test (a timeout) runs on after `afterEach` restored the spies, and its next install wrote
 * the developer's `~/.omp/plugins`. So in a process Bun's test runner runs test files in
 * ({@link isBunTestRunner}), a plugin path that names the developer's state
 * ({@link isDeveloperPluginState}) becomes `subpath` in a directory of the process's own under
 * the temp dir it started with ({@link ownTestPluginStatePath}).
 * Paths under a home or XDG directory the test made itself are left as they are, unless the
 * developer's profiles cannot be determined ({@link developerPluginStatePaths}), and so are those
 * of a process the test spawns, which the runner does not run, marked with `PI_TEST_RUNTIME` or
 * not: the test chooses that child's HOME, and a child that inherits it uses that home's state.
 */
function testPluginStatePath(resolved: string, subpath: string): string {
	if (!isBunTestRunner() || !isDeveloperPluginState(resolved, subpath)) return resolved;
	return ownTestPluginStatePath(subpath);
}

/**
 * `subpath` in the plugin state directory of this `bun test` process, under the temp dir it started
 * with ({@link testPluginStateParent}). Its name carries what tells this process from an earlier one
 * with its pid ({@link testPluginStateInstance}), so every thread of the process names the same
 * directory, as all of them name the developer's outside a test. The thread that names it first
 * makes it, with the {@link TEST_PLUGIN_STATE_MARKER} file; a later test process removes it once
 * this one has stopped ({@link removeStoppedTestPluginStateDirs}).
 */
function ownTestPluginStatePath(subpath: string): string {
	if (testPluginStateRoot === undefined) {
		const parent = testPluginStateParent();
		removeStoppedTestPluginStateDirs(parent);
		const id = testPluginStateInstance();
		const root = path.join(parent, `${TEST_PLUGIN_STATE_DIR_PREFIX}${process.pid}-${getPidNamespace() ?? "0"}-${id}`);
		try {
			fs.mkdirSync(root, { mode: 0o700 });
			fs.writeFileSync(path.join(root, TEST_PLUGIN_STATE_MARKER), "");
		} catch {}
		testPluginStateRoot = root;
	}
	return path.join(testPluginStateRoot, subpath);
}

/**
 * The directory a `bun test` process keeps its plugin state directory in: the temp dir as
 * `os.tmpdir()` names it for the environment the process started with (`TMPDIR`, then `TMP`, then
 * `TEMP`, then `/tmp`), so that a worker thread which set a temp dir of its own before it first
 * loaded this module names the main thread's directory. Where no copy of the start environment
 * exists ({@link readStartupEnv}), `os.tmpdir()`.
 */
function testPluginStateParent(): string {
	const startup = getStartupEnv();
	if (!startup.exec) return os.tmpdir();
	const dir = startup.env.TMPDIR || startup.env.TMP || startup.env.TEMP || "/tmp";
	return dir.length > 1 && dir.endsWith("/") ? dir.slice(0, -1) : dir;
}

/**
 * Get the plugins directory (~/.omp/plugins or its XDG equivalent).
 *
 * No-arg form (production callers) goes through the XDG-aware DirResolver so
 * reads and writes always agree. The optional `home` parameter is for test
 * isolation: when it differs from `os.homedir()` it short-circuits the resolver
 * and returns `<home>/<configDir>/plugins` so tests with a temp HOME get a
 * deterministic path. Passing `os.homedir()` explicitly is identical to the
 * no-arg form — XDG semantics are preserved. A `bun test` process gets a
 * directory of its own in place of the developer's (see testPluginStatePath),
 * and in place of one with an entry that links into the developer's
 * (see hasEntryLinkedToDeveloperPluginState).
 */
export function getPluginsDir(home?: string): string {
	const resolved =
		home !== undefined && home !== RESOLVER_HOME
			? path.join(home, getConfigDirName(), "plugins")
			: dirs.rootSubdir("plugins", "data");
	const pluginsDir = testPluginStatePath(resolved, "plugins");
	if (pluginsDir !== resolved || !isBunTestRunner() || !hasEntryLinkedToDeveloperPluginState(resolved)) {
		return pluginsDir;
	}
	return ownTestPluginStatePath("plugins");
}

/**
 * The plugins directory the no-arg {@link getPluginsDir} names before a `bun test` process puts a
 * directory of its own in place of the developer's (see testPluginStatePath). For checks that ask
 * whether a path is the user's own root, which must see that root in a test too; never write here.
 * @internal
 */
export function getResolvedPluginsDir(): string {
	return dirs.rootSubdir("plugins", "data");
}

/**
 * A project's plugin registry (`<project>/.omp/plugins/installed_plugins.json`), which the project
 * resolvers return for reads and writes alike, as a `bun test` process may use it. The project's
 * `package.json`, lock file and `node_modules` sit next to it. When the registry leads into the
 * developer's plugin state through a link (the project's `.omp`, its `plugins` directory, or an
 * entry there such as the registry file itself; see isDeveloperPluginState and
 * hasEntryLinkedToDeveloperPluginState), a project-scoped change would write the developer's
 * files, so the process gets a registry in its own directory (see ownTestPluginStatePath).
 * Outside Bun's test runner, `registryPath` as given.
 * @internal
 */
export function isolateTestProjectRegistryPath(registryPath: string): string {
	if (!isBunTestRunner()) return registryPath;
	const pluginsDir = path.dirname(registryPath);
	if (!isDeveloperPluginState(pluginsDir, "plugins") && !hasEntryLinkedToDeveloperPluginState(pluginsDir)) {
		return registryPath;
	}
	return ownTestPluginStatePath(path.join("project-plugins", path.basename(registryPath)));
}

/**
 * @internal Whether a `bun test` process must neither write nor delete `target`: in a process Bun's
 * test runner runs test files in ({@link isBunTestRunner}), `target` names the developer's plugin
 * state or resolves into it, as a plugins directory or a marketplaces registry would (see
 * isDeveloperPluginState). For paths the getters here do not give, which the plugin code checks
 * before it writes or deletes them: a path a registry stores, such as a plugin's `installPath`,
 * which a project's registry may share with the developer's, and the staging file of a write.
 * Always false outside the test runner.
 */
export function isDeveloperPluginStateInTestRunner(target: string): boolean {
	if (!isBunTestRunner()) return false;
	const resolved = path.resolve(target);
	return isDeveloperPluginState(resolved, "plugins") || isDeveloperPluginState(resolved, "marketplaces.json");
}

/** Where npm installs packages (~/.omp/plugins/node_modules). */
export function getPluginsNodeModules(home?: string): string {
	return path.join(getPluginsDir(home), "node_modules");
}

/** Plugin manifest (~/.omp/plugins/package.json). */
export function getPluginsPackageJson(home?: string): string {
	return path.join(getPluginsDir(home), "package.json");
}

/** Plugin lock file (~/.omp/plugins/omp-plugins.lock.json). */
export function getPluginsLockfile(home?: string): string {
	return path.join(getPluginsDir(home), "omp-plugins.lock.json");
}

/** Get the remote mount directory (~/.omp/remote). */
export function getRemoteDir(): string {
	return dirs.rootSubdir(REMOTE_SUBDIR, "data");
}

/**
 * Expand a leading `~` and require an absolute result. Returns `undefined` for
 * empty/whitespace input or a path that is still relative after expansion.
 *
 * Worktree bases and the natives directory are process-global: a worktree base
 * is consumed by both creation (PR checkout, task isolation) and cleanup
 * (`omp worktree`), and every launch extracts or loads the native addon from
 * the same natives directory. A relative value would resolve against whatever
 * cwd happened to launch `omp`, so those readers could disagree — we refuse it
 * rather than silently bind it to cwd.
 */
function resolveAbsoluteDir(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	if (!trimmed) return undefined;
	let p = trimmed;
	if (p === "~") p = os.homedir();
	else if (p.startsWith("~/") || p.startsWith("~\\")) p = os.homedir() + p.slice(1);
	return path.isAbsolute(p) ? path.normalize(p) : undefined;
}

let worktreesDirOverride: string | undefined;

/**
 * Relocate the base directory for agent-managed worktrees (PR checkouts, task
 * isolation, and `omp worktree` cleanup all read the same base). Driven by the
 * `worktree.base` setting in coding-agent; pass `undefined`/empty to clear and
 * fall back to `OMP_WORKTREE_DIR` or the `~/.omp/wt` default.
 *
 * `~` is expanded and a relative path is rejected (see {@link resolveAbsoluteDir}).
 * Returns the absolute path that took effect, or `undefined` if the input was
 * cleared or rejected — callers can warn on a non-empty input that returns
 * `undefined`.
 */
export function setWorktreesDir(dir: string | undefined): string | undefined {
	worktreesDirOverride = resolveAbsoluteDir(dir);
	return worktreesDirOverride;
}

/**
 * Get the agent-managed worktrees directory. Resolution order: the
 * `OMP_WORKTREE_DIR` env var, then the {@link setWorktreesDir} override (the
 * `worktree.base` setting), then the `~/.omp/wt` default. The env var and the
 * override are both `~`-expanded and must be absolute; a relative value is
 * ignored and resolution falls through.
 */
export function getWorktreesDir(): string {
	return (
		resolveAbsoluteDir(process.env.OMP_WORKTREE_DIR) ??
		worktreesDirOverride ??
		dirs.rootSubdir(WORKTREES_SUBDIR, "data")
	);
}

/** Get the SSH control socket directory (~/.omp/ssh-control). */
export function getSshControlDir(): string {
	return dirs.rootSubdir("ssh-control", "state");
}

/** Get the remote host info directory (~/.omp/remote-host). */
export function getRemoteHostDir(): string {
	return dirs.rootSubdir("remote-host", "data");
}

/** Get the managed Python venv directory (~/.omp/python-env). */
export function getPythonEnvDir(): string {
	return dirs.rootSubdir("python-env", "data");
}

/** Get managed Ghidra installs, JDK, PyGhidra venv and Gradle cache (~/.omp/ghidra). */
export function getGhidraDir(): string {
	return dirs.rootSubdir("ghidra", "data");
}

/** Get the shared Python gateway state directory (~/.omp/agent/python-gateway; XDG default: $XDG_STATE_HOME/omp/python-gateway). */
export function getPythonGatewayDir(): string {
	return dirs.agentSubdir(undefined, "python-gateway", "state");
}

/** Get the managed Antigravity CLI directory (~/.omp/antigravity-cli): the `agy` binary and its isolated state. */
export function getAntigravityCliDir(): string {
	return dirs.rootSubdir("antigravity-cli", "data");
}

/** Get the puppeteer sandbox directory (~/.omp/puppeteer). */
export function getPuppeteerDir(): string {
	return dirs.rootSubdir("puppeteer", "cache");
}

/**
 * Get where the WebKit browser engine's host executable is installed: `ABHost` (`ABHost.exe` on Windows)
 * in the ABKit engine directory `~/.o2/lib/abkit`. The location is shared with Tern, so it is outside omp's
 * own directories.
 */
export function getWebKitHostPath(platform: NodeJS.Platform = process.platform): string {
	return path.join(os.homedir(), ".o2", "lib", "abkit", platform === "win32" ? "ABHost.exe" : "ABHost");
}

/** Get the browser relay extension install directory (~/.omp/browser-relay). */
export function getBrowserRelayDir(): string {
	return dirs.rootSubdir("browser-relay", "data");
}

/** Get the install registry shared by every omp profile and browser. */
export function getBrowserRelayInstallRegistryFile(): string {
	return dirs.baseRootSubdir(path.join("browser-relay", "installs.json"));
}

/** Get the profile root for Chromium browsers the browser tool spawns via `app.path` (~/.omp/browser-profiles). */
export function getBrowserProfilesDir(): string {
	return dirs.rootSubdir("browser-profiles", "state");
}

/** Get DOCS_RS cache directory () */
export function getDocsRsCacheDir(): string {
	return dirs.rootSubdir("webcache", "cache");
}

/** Get the auto-QA grievances SQLite database path (~/.omp/autoqa.db; XDG: $XDG_DATA_HOME/omp/autoqa.db). */
export function getAutoQaDbPath(): string {
	return dirs.rootSubdir("autoqa.db", "data");
}
/**
 * Stable 7-character hex digest of an absolute filesystem path.
 *
 * Used to pack the project identity into a single short fs-safe segment
 * (e.g. PR-checkout and task-isolation worktree dirs under `~/.omp/wt/`).
 * Bun.hash is non-cryptographic — collision space is ~2^28, which is fine
 * for naming a handful of repos on a single machine. Same input on the
 * same Bun runtime yields the same output.
 */
export function hashPath(absPath: string): string {
	return Bun.hash(path.resolve(absPath)).toString(16).padStart(16, "0").slice(-7);
}

/** Get the path to a single worktree directory (~/.omp/wt/<segment>). */
export function getWorktreeDir(segment: string): string {
	return path.join(getWorktreesDir(), segment);
}

/**
 * Get the GitHub view cache database path (~/.omp/cache/github-cache.db).
 * Honors the `OMP_GITHUB_CACHE_DB` env var when set so tests can isolate the
 * cache file without touching the rest of the config root.
 */
export function getGithubCacheDbPath(): string {
	const override = process.env.OMP_GITHUB_CACHE_DB;
	if (override) return override;
	return dirs.rootSubdir(path.join("cache", "github-cache.db"), "cache");
}
/**
 * Get the conventional commit inference cache database path (~/.omp/cache/commit-inference.db).
 * Honors `OMP_COMMIT_CACHE_DB` so tests and operators can isolate the cache.
 */
export function getCommitCacheDbPath(): string {
	const override = process.env.OMP_COMMIT_CACHE_DB;
	if (override) return override;
	return dirs.rootSubdir(path.join("cache", "commit-inference.db"), "cache");
}

/**
 * Get the judgment answer cache database path (~/.omp/cache/judgment-cache.db).
 * Honors `OMP_JUDGMENT_CACHE_DB` so tests and operators can isolate the cache.
 */
export function getJudgmentCacheDbPath(): string {
	const override = process.env.OMP_JUDGMENT_CACHE_DB;
	if (override) return override;
	return dirs.rootSubdir(path.join("cache", "judgment-cache.db"), "cache");
}

/** Get the legacy Pi extension parse cache database path. */
export function getLegacyPiExtensionCacheDbPath(): string {
	return dirs.rootSubdir(path.join("cache", "legacy-pi-extension-cache.db"), "cache");
}

/**
 * Get the encrypted auth-broker snapshot cache path (~/.omp/cache/auth-broker-snapshot.enc).
 * Honors the `OMP_AUTH_BROKER_SNAPSHOT_CACHE` env var when set so tests and
 * operators can isolate or relocate the cache file.
 */
export function getAuthBrokerSnapshotCachePath(): string {
	const override = process.env.OMP_AUTH_BROKER_SNAPSHOT_CACHE;
	if (override) return override;
	return dirs.rootSubdir(path.join("cache", "auth-broker-snapshot.enc"), "cache");
}

/**
 * Get the cached OpenAI Codex client version record
 * (~/.omp/agent/codex-client-version.json; XDG default: $XDG_CACHE_HOME/omp/codex-client-version.json).
 * It is a refetchable cache, not config, so it belongs under the cache dir.
 */
export function getCodexClientVersionPath(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "codex-client-version.json", "cache");
}

/** Get the commit-author avatar cache directory (~/.omp/cache/avatars). */
export function getAvatarCacheDir(): string {
	return dirs.rootSubdir(path.join("cache", "avatars"), "cache");
}

/** Get the directory holding the `bun` stub a compiled omp appends to its JS eval kernel's PATH (~/.omp/cache/bun-stub). */
export function getBunStubDir(): string {
	return dirs.rootSubdir(path.join("cache", "bun-stub"), "cache");
}

/** Get the local FastEmbed model cache directory (~/.omp/cache/fastembed). */
export function getFastembedCacheDir(): string {
	return dirs.rootSubdir(path.join("cache", "fastembed"), "cache");
}

/** Get the on-demand fastembed runtime install root (~/.omp/cache/fastembed-runtime). */
export function getFastembedRuntimeDir(): string {
	return dirs.rootSubdir(path.join("cache", "fastembed-runtime"), "cache");
}

/**
 * Get the directory the native addon loads downloaded tree-sitter wasm grammars
 * from (`<natives dir>/grammars`, ~/.omp/natives/grammars). The natives loader
 * configures the addon with the same path.
 */
export function getNativeGrammarsDir(): string {
	return path.join(getNativesDir(), "grammars");
}

/** Get the natives directory. PI_NATIVES_DIR overrides the usual cache root; relative values are ignored. */
export function getNativesDir(): string {
	return resolveAbsoluteDir(process.env.PI_NATIVES_DIR) ?? dirs.rootSubdir("natives", "cache");
}

/** Get the stats database path (~/.omp/stats.db). */
export function getStatsDbPath(): string {
	return dirs.rootSubdir("stats.db", "data");
}

/** Get the autoresearch state directory (~/.omp/autoresearch). */
export function getAutoresearchDir(): string {
	return dirs.rootSubdir("autoresearch", "state");
}

/** Get the per-project autoresearch state directory (~/.omp/autoresearch/<encoded-project>). */
export function getAutoresearchProjectDir(encodedProject: string): string {
	return path.join(getAutoresearchDir(), encodedProject);
}

/** Get the per-project autoresearch SQLite database path (~/.omp/autoresearch/<encoded-project>.db). */
export function getAutoresearchDbPath(encodedProject: string): string {
	return path.join(getAutoresearchDir(), `${encodedProject}.db`);
}

/** Get the per-run artifact directory (~/.omp/autoresearch/<encoded-project>/runs/<runId>). */
export function getAutoresearchRunDir(encodedProject: string, runId: number): string {
	return path.join(getAutoresearchProjectDir(encodedProject), "runs", String(runId).padStart(4, "0"));
}

/** Get the security-analysis state directory (~/.omp/security). */
export function getSecurityDir(): string {
	return dirs.rootSubdir("security", "state");
}

/** Get one project's security-analysis state directory (~/.omp/security/<project-key>). */
export function getSecurityProjectDir(projectKey: string): string {
	return path.join(getSecurityDir(), projectKey);
}

// =============================================================================
// Agent subdirectories (~/.omp/agent/*)
// =============================================================================

/** Get the path to agent.db (SQLite database for settings and auth storage). */
export function getAgentDbPath(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "agent.db", "data");
}

/** Get the last-seen-changelog-version marker file (~/.omp/agent/last-changelog-version). */
export function getLastChangelogVersionPath(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "last-changelog-version", "state");
}

/** Get the acknowledged-changed-defaults state file (~/.omp/agent/seen-defaults.json). */
export function getSeenDefaultsPath(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "seen-defaults.json", "state");
}

/**
 * Get the foreign config review marker (~/.omp/agent/foreign-config-reviewed; XDG default:
 * $XDG_STATE_HOME/omp/foreign-config-reviewed). Copies a legacy agent-dir marker to the XDG
 * path on first resolve, so a review answered before enabling XDG is not asked again.
 */
export function getForeignConfigReviewedPath(agentDir?: string): string {
	const marker = dirs.agentSubdir(agentDir, "foreign-config-reviewed", "state");
	adoptLegacyFile(path.join(agentDir ?? dirs.agentDir, "foreign-config-reviewed"), marker);
	return marker;
}

/** Get the path to history.db (SQLite database for session history). */
export function getHistoryDbPath(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "history.db", "data");
}

/** Get the path to transcripts.db (full-text index of session transcripts). */
export function getTranscriptIndexDbPath(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "transcripts.db", "data");
}

/**
 * Get the CPU sampling directory (~/.omp/agent/perf; XDG default: $XDG_STATE_HOME/omp/perf): the
 * per-process sampling WALs `dev.perfSampling` writes and the `perf.db` the daemon drains them into.
 */
export function getPerfDir(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "perf", "state");
}

/** Get the path to models.db (model cache database). */
export function getModelDbPath(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "models.db", "data");
}

/**
 * Get the agent cache root (~/.omp/agent/cache; XDG default: $XDG_CACHE_HOME/omp/cache).
 * Regenerable per-agent files go under a feature-named subdirectory of it.
 */
export function getAgentCacheDir(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "cache", "cache");
}

/** Get the models catalog copy kept between sessions (~/.omp/agent/cache/models-catalog.bin; XDG default: $XDG_CACHE_HOME/omp/cache/models-catalog.bin). */
export function getModelCatalogCachePath(agentDir?: string): string {
	return path.join(getAgentCacheDir(agentDir), "models-catalog.bin");
}

/** Get the tiny title model cache directory (~/.omp/agent/cache/tiny-models; XDG default: $XDG_CACHE_HOME/omp/cache/tiny-models). */
export function getTinyModelsCacheDir(agentDir?: string): string {
	return path.join(getAgentCacheDir(agentDir), "tiny-models");
}

/** Get the document conversion cache directory (~/.omp/agent/cache/document-conversions; XDG default: $XDG_CACHE_HOME/omp/cache/document-conversions). */
export function getDocumentConversionCacheDir(agentDir?: string): string {
	return path.join(getAgentCacheDir(agentDir), "document-conversions");
}
/** Get the composer speculative cache database (~/.omp/agent/cache/composer.db; XDG default: $XDG_CACHE_HOME/omp/cache/composer.db). */
export function getComposerCacheDbPath(agentDir?: string): string {
	return path.join(getAgentCacheDir(agentDir), "composer.db");
}

/** Get the parsed task-agent cache (~/.omp/agent/cache/task-agents.bin; XDG default: $XDG_CACHE_HOME/omp/cache/task-agents.bin). */
export function getTaskAgentsCachePath(agentDir?: string): string {
	return path.join(getAgentCacheDir(agentDir), "task-agents.bin");
}

/** Get the skill descriptions database (~/.omp/agent/skill-descriptions.db; XDG default: $XDG_DATA_HOME/omp/skill-descriptions.db). */
export function getSkillDescriptionsDbPath(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "skill-descriptions.db", "data");
}
/** Get the text-predict engine state directory (~/.omp/agent/predict/<method>; XDG default: $XDG_DATA_HOME/omp/predict/<method>). Adopts legacy engine state on first XDG resolution. */
export function getPredictStateDir(agentDir: string | undefined, method: string): string {
	const subdir = path.join("predict", method);
	const stateDir = dirs.agentSubdir(agentDir, subdir, "data");
	adoptLegacyDir(path.join(agentDir ?? dirs.agentDir, subdir), stateDir);
	return stateDir;
}

/** Get the sessions directory (~/.omp/agent/sessions). */
export function getSessionsDir(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "sessions", "data");
}

/** Get the content-addressed blob store directory (~/.omp/agent/blobs). */
export function getBlobsDir(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "blobs", "data");
}

/** Get the custom themes directory (~/.omp/agent/themes). */
export function getCustomThemesDir(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "themes");
}

/** Get the slash commands directory (~/.omp/agent/commands). */
export function getCommandsDir(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "commands");
}

/** Get the prompts directory (~/.omp/agent/prompts). */
export function getPromptsDir(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "prompts");
}

/** Get the user-level Python modules directory (~/.omp/agent/modules). */
export function getAgentModulesDir(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "modules");
}

/** Get the memories directory (~/.omp/agent/memories). */
export function getMemoriesDir(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "memories", "state");
}

/** Get the terminal sessions directory (~/.omp/agent/terminal-sessions). */
export function getTerminalSessionsDir(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "terminal-sessions", "state");
}

/**
 * Get the persistent registry of custom session files
 * (~/.omp/agent/custom-session-files). Each `--session-dir`/`--session`
 * transcript is recorded here as one marker file so storage GC can scan its
 * exact path after its terminal breadcrumb is overwritten by a later session.
 */
export function getCustomSessionFilesDir(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "custom-session-files", "state");
}

/** Get the crash log path (~/.omp/agent/omp-crash.log). */
export function getCrashLogPath(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, "omp-crash.log", "state");
}

/** Get the debug log path (~/.omp/agent/omp-debug.log). */
export function getDebugLogPath(agentDir?: string): string {
	return dirs.agentSubdir(agentDir, `${APP_NAME}-debug.log`, "state");
}

/**
 * Best-effort one-time copy of a legacy config-root file to its redirected XDG
 * location. Existing installs that enable XDG after the file was created keep
 * their data (e.g. a placeholder key whose loss would break deobfuscation of
 * persisted transcripts). The legacy file is left in place for older omp
 * versions sharing the profile.
 */
function adoptLegacyFile(legacyPath: string, targetPath: string): void {
	if (targetPath === legacyPath) return;
	try {
		if (fs.existsSync(targetPath) || !fs.existsSync(legacyPath)) return;
		fs.mkdirSync(path.dirname(targetPath), { recursive: true });
		fs.copyFileSync(legacyPath, targetPath, fs.constants.COPYFILE_EXCL);
	} catch {
		// Opportunistic: a copy race or unwritable XDG dir falls back to a fresh
		// file at the new path — the pre-adoption behavior.
	}
}

/**
 * Best-effort one-time copy of a legacy directory to its redirected XDG
 * location, so learned state survives enabling XDG. The copy is staged next to
 * the target and renamed into place, so a reader never sees a partial tree and
 * a concurrent adopter cannot clobber a finished one. The legacy directory is
 * left in place for older omp versions sharing the profile.
 */
function adoptLegacyDir(legacyPath: string, targetPath: string): void {
	if (targetPath === legacyPath) return;
	const staging = `${targetPath}.adopt-${process.pid}`;
	try {
		if (fs.existsSync(targetPath) || !fs.statSync(legacyPath, { throwIfNoEntry: false })?.isDirectory()) return;
		fs.mkdirSync(path.dirname(targetPath), { recursive: true });
		fs.rmSync(staging, { recursive: true, force: true });
		fs.cpSync(legacyPath, staging, { recursive: true });
		fs.renameSync(staging, targetPath);
	} catch {
		// Opportunistic: a lost race or unwritable XDG dir falls back to fresh
		// state at the new path — the pre-adoption behavior.
		fs.rmSync(staging, { recursive: true, force: true });
	}
}

/** Get the secret placeholder key path (~/.omp/agent/secret-placeholder.key; XDG default: $XDG_STATE_HOME/omp/secret-placeholder.key). Adopts a legacy key on first XDG resolution. */
export function getSecretPlaceholderKeyPath(): string {
	const keyPath = dirs.agentSubdir(undefined, "secret-placeholder.key", "state");
	adoptLegacyFile(path.join(dirs.agentDir, "secret-placeholder.key"), keyPath);
	return keyPath;
}

/** Runtime directory of the single per-user omp daemon (~/.omp/run/daemon; XDG default: $XDG_STATE_HOME/omp/run/daemon). Shared across profiles; holds its socket, token, sqlite store and unit logs. */
export function getDaemonDir(): string {
	return dirs.baseRootSubdir(path.join("run", "daemon"), "state");
}

/** Get the per-project runtime directory (~/.omp/run/daemons/<hash>; XDG default: $XDG_STATE_HOME/omp/run/daemons/<hash>). */
export function getDaemonRuntimeDir(projectDir: string): string {
	const key = Bun.hash.wyhash(path.resolve(projectDir)).toString(16).padStart(16, "0");
	return path.join(dirs.rootSubdir(path.join("run", "daemons"), "state"), key);
}

/**
 * Get the marketplaces registry path (~/.omp/marketplaces.json; XDG default: $XDG_DATA_HOME/omp/marketplaces.json).
 * Adopts a legacy registry on first XDG resolution. A `bun test` process gets a registry of its
 * own in place of the developer's (see testPluginStatePath).
 */
export function getMarketplacesRegistryPath(): string {
	const resolved = dirs.rootSubdir("marketplaces.json", "data");
	const registryPath = testPluginStatePath(resolved, "marketplaces.json");
	if (registryPath === resolved) adoptLegacyFile(path.join(dirs.configRoot, "marketplaces.json"), registryPath);
	return registryPath;
}

// =============================================================================
// Project subdirectories (.omp/*)
// =============================================================================

/** Get the project-level Python modules directory (.omp/modules). */
export function getProjectModulesDir(cwd: string = getProjectDir()): string {
	return path.join(getProjectAgentDir(cwd), "modules");
}

/** Get the project-level prompts directory (.omp/prompts). */
export function getProjectPromptsDir(cwd: string = getProjectDir()): string {
	return path.join(getProjectAgentDir(cwd), "prompts");
}

/** Get the project-level plugin overrides path (.omp/plugin-overrides.json). */
export function getProjectPluginOverridesPath(cwd: string = getProjectDir()): string {
	return path.join(getProjectAgentDir(cwd), "plugin-overrides.json");
}

// =============================================================================
// MCP config paths
// =============================================================================

/** Get the primary MCP config file path (first candidate). */
export function getMCPConfigPath(scope: "user" | "project", cwd: string = getProjectDir()): string {
	if (scope === "user") {
		return path.join(getAgentDir(), "mcp.json");
	}
	return path.join(getProjectAgentDir(cwd), "mcp.json");
}

/** Get the SSH config file path. */
export function getSSHConfigPath(scope: "user" | "project", cwd: string = getProjectDir()): string {
	if (scope === "user") {
		return path.join(getAgentDir(), "ssh.json");
	}
	return path.join(getProjectAgentDir(cwd), "ssh.json");
}

// =============================================================================
// Install identity
// =============================================================================

let cachedInstallId: string | null = null;

const INSTALL_ID_FILE = "install-id";
/**
 * Application label for usage attribution (`OMP_APP_NAME`), defaulting to
 * `omp`. Embedders that drive omp programmatically (robomp, CI bots, …) set
 * the env var so broker-side per-client burn tracking can answer "what did
 * app X use" instead of folding everything into one install-wide bucket.
 */
export function getAppName(): string {
	const value = process.env.OMP_APP_NAME?.trim();
	return value ? value : "omp";
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Persistent per-install UUID stored at `~/.omp/install-id`.
 *
 * Generated lazily on first call and persisted with `O_CREAT|O_EXCL` so
 * concurrent first-call races don't clobber each other (loser re-reads the
 * winner's id). Survives independently of agent state: deleting
 * `~/.omp/agent/` does not regenerate it. Server-side dedup for grievance
 * pushes (and similar telemetry) keys on this id.
 *
 * Anchored to the base config root (`~/.omp/install-id`) regardless of the
 * active profile: install identity is per-install, not per-profile, so every
 * profile shares one id and the global cache stays correct no matter the
 * profile / `getInstallId` call order.
 */
export function getInstallId(): string {
	if (cachedInstallId) return cachedInstallId;
	const filePath = path.join(getBaseConfigRoot(), INSTALL_ID_FILE);

	let observedInvalid = false;
	try {
		const existing = fs.readFileSync(filePath, "utf8").trim();
		if (UUID_RE.test(existing)) {
			cachedInstallId = existing;
			return existing;
		}
		// File present but unparseable — fall through and overwrite below.
		observedInvalid = existing.length > 0;
	} catch {}

	const next = crypto.randomUUID();
	try {
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		// If we already saw garbage in the file, unlink first so O_EXCL doesn't
		// trip on it. Ignored if the unlink races against another writer.
		if (observedInvalid) {
			try {
				fs.unlinkSync(filePath);
			} catch {}
		}
		const fd = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
		try {
			fs.writeSync(fd, `${next}\n`);
		} finally {
			fs.closeSync(fd);
		}
	} catch (err) {
		// Lost the create race — re-read whatever the winner wrote.
		if ((err as NodeJS.ErrnoException).code === "EEXIST") {
			try {
				const existing = fs.readFileSync(filePath, "utf8").trim();
				if (UUID_RE.test(existing)) {
					cachedInstallId = existing;
					return existing;
				}
			} catch {}
		}
		// Any other failure: keep the generated id in-memory so the rest of
		// this process has a stable value; future processes will retry.
	}

	cachedInstallId = next;
	return next;
}

/** Test-only: clear cached install id. Never call from production code. */
export function __resetInstallIdCacheForTests(): void {
	cachedInstallId = null;
}
