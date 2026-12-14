/**
 * Subprocess environment scrubbing policy for agent bash commands (`bash.envPolicy`).
 *
 * The policy is opt-in: the default `{}` leaves every environment untouched
 * (see {@link isActiveBashEnvPolicy}). Under an active policy an agent command's
 * environment is layered, lowest precedence first:
 * 1. the host environment filtered by `inherit`, `exclude` and `include` ({@link filterShellEnv});
 * 2. OMP's launcher markers (`OMPCODE`, `CI`, …), restored after filtering;
 * 3. non-interactive defaults (pagers, `TERM`, the pinned locale);
 * 4. `.envrc` exports, minus the names {@link filterEnvAdditions} drops;
 * 5. caller-supplied env (session identity, tool-call ids, explicit per-call `env`);
 * 6. `set`.
 *
 * rc-file values the bash snapshot re-exports pass the same addition filter.
 * `set` is applied last to every environment built under the policy (the
 * persistent session, `.envrc` evaluation, each command), so its values win over
 * every layer above.
 */

export type BashEnvInheritMode = "all" | "core" | "none";

export interface BashEnvPolicy {
	inherit?: BashEnvInheritMode;
	ignoreDefaultExcludes?: boolean;
	exclude?: readonly string[];
	include?: readonly string[];
	set?: Readonly<Record<string, string>>;
}

export interface FilterShellEnvOptions {
	/** Target platform used for case-insensitive Windows core allowlist matching. Defaults to `process.platform`. */
	platform?: NodeJS.Platform;
}

export const DEFAULT_SECRET_ENV_EXCLUDES = ["*KEY*", "*SECRET*", "*TOKEN*"] as const;

export const CORE_SHELL_ENV_VARS: ReadonlySet<string> = new Set([
	"HOME",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"LOGNAME",
	"PATH",
	"SHELL",
	"TERM",
	"TMPDIR",
	"USER",
	"TZ",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_CACHE_HOME",
	"DIRENV_CONFIG",
	"XDG_STATE_HOME",
	"XDG_RUNTIME_DIR",
	"DISPLAY",
	"WAYLAND_DISPLAY",
	"DBUS_SESSION_BUS_ADDRESS",
	"COLORTERM",
	"PWD",
]);

/** Case-insensitive Windows core environment variables preserved under `inherit: "core"`. */
export const WINDOWS_CORE_SHELL_ENV_VARS: ReadonlySet<string> = new Set([
	"USERPROFILE",
	"LOCALAPPDATA",
	"APPDATA",
	"TEMP",
	"TMP",
	"SYSTEMROOT",
	"SYSTEMDRIVE",
	"COMSPEC",
	"WINDIR",
	"PATHEXT",
	"PROGRAMFILES",
	"PROGRAMFILES(X86)",
	"PROGRAMW6432",
	"PROGRAMDATA",
	"COMMONPROGRAMFILES",
	"COMMONPROGRAMFILES(X86)",
	"COMMONPROGRAMW6432",
	"HOMEDRIVE",
	"HOMEPATH",
	"USERNAME",
	"USERDOMAIN",
	"COMPUTERNAME",
	"OS",
	"NUMBER_OF_PROCESSORS",
	"PROCESSOR_ARCHITECTURE",
	"ALLUSERSPROFILE",
	"PUBLIC",
	"MSYSTEM",
]);

const VALID_INHERIT_MODES: Readonly<Record<BashEnvInheritMode, true>> = {
	all: true,
	core: true,
	none: true,
};

const ALLOWED_POLICY_KEYS: Readonly<Record<keyof BashEnvPolicy, true>> = {
	inherit: true,
	ignoreDefaultExcludes: true,
	exclude: true,
	include: true,
	set: true,
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateStringArray(value: unknown, field: string): string[] {
	if (!Array.isArray(value)) {
		throw new Error(`Invalid bash.envPolicy.${field}: expected an array of strings, got ${Bun.inspect(value)}`);
	}
	const normalized: string[] = [];
	for (let index = 0; index < value.length; index++) {
		const item = value[index];
		if (typeof item !== "string") {
			throw new Error(`Invalid bash.envPolicy.${field}[${index}]: expected a string, got ${Bun.inspect(item)}`);
		}
		normalized.push(item);
	}
	return normalized;
}

/**
 * Validates and normalizes a `bash.envPolicy` configuration value.
 *
 * @throws Error when `raw` is malformed or contains unknown/invalid fields.
 */
export function validateBashEnvPolicy(raw: unknown): BashEnvPolicy {
	if (raw === undefined) {
		return {};
	}
	if (!isPlainRecord(raw)) {
		throw new Error(`Invalid bash.envPolicy: expected an object, got ${Bun.inspect(raw)}`);
	}

	for (const key of Object.keys(raw)) {
		if (!Object.hasOwn(ALLOWED_POLICY_KEYS, key)) {
			throw new Error(
				`Invalid bash.envPolicy: unknown key ${JSON.stringify(key)} (expected inherit, ignoreDefaultExcludes, exclude, include, set)`,
			);
		}
	}

	const normalized: BashEnvPolicy = {};

	if (raw.inherit !== undefined) {
		if (typeof raw.inherit !== "string" || !Object.hasOwn(VALID_INHERIT_MODES, raw.inherit)) {
			throw new Error(
				`Invalid bash.envPolicy.inherit: expected "all", "core", or "none", got ${Bun.inspect(raw.inherit)}`,
			);
		}
		normalized.inherit = raw.inherit as BashEnvInheritMode;
	}

	if (raw.ignoreDefaultExcludes !== undefined) {
		if (typeof raw.ignoreDefaultExcludes !== "boolean") {
			throw new Error(
				`Invalid bash.envPolicy.ignoreDefaultExcludes: expected a boolean, got ${Bun.inspect(raw.ignoreDefaultExcludes)}`,
			);
		}
		normalized.ignoreDefaultExcludes = raw.ignoreDefaultExcludes;
	}

	if (raw.exclude !== undefined) {
		normalized.exclude = validateStringArray(raw.exclude, "exclude");
	}

	if (raw.include !== undefined) {
		normalized.include = validateStringArray(raw.include, "include");
	}

	if (raw.set !== undefined) {
		if (!isPlainRecord(raw.set)) {
			throw new Error(
				`Invalid bash.envPolicy.set: expected an object mapping variable names to strings, got ${Bun.inspect(raw.set)}`,
			);
		}
		const normalizedSet: Record<string, string> = {};
		for (const [key, value] of Object.entries(raw.set)) {
			if (key.length === 0) {
				throw new Error("Invalid bash.envPolicy.set: environment variable name must not be empty");
			}
			if (typeof value !== "string") {
				throw new Error(`Invalid bash.envPolicy.set.${key}: expected a string value, got ${Bun.inspect(value)}`);
			}
			normalizedSet[key] = value;
		}
		normalized.set = normalizedSet;
	}

	return normalized;
}

/**
 * Whether `policy` changes a subprocess environment. `bash.envPolicy` is opt-in:
 * `undefined` and the default `{}` are inactive. Configuring any field (`inherit`,
 * a non-empty `exclude`, `include` or `set`, or `ignoreDefaultExcludes: false`)
 * activates it, and an active policy also scrubs {@link DEFAULT_SECRET_ENV_EXCLUDES}
 * unless `ignoreDefaultExcludes: true`. A policy left with nothing to do once the
 * defaults are ignored (`{ inherit: "all", ignoreDefaultExcludes: true }`) stays inactive.
 */
export function isActiveBashEnvPolicy(policy: BashEnvPolicy | undefined): boolean {
	if (!policy) return false;
	if (policy.inherit !== undefined && policy.inherit !== "all") return true;
	if (policy.exclude !== undefined && policy.exclude.length > 0) return true;
	if (policy.include !== undefined && policy.include.length > 0) return true;
	if (policy.set !== undefined && Object.keys(policy.set).length > 0) return true;
	// Only `inherit: "all"` or `ignoreDefaultExcludes` is left; the default excludes are the whole policy.
	return (
		policy.ignoreDefaultExcludes === false || (policy.inherit !== undefined && policy.ignoreDefaultExcludes !== true)
	);
}

/**
 * Case-insensitive wildcard glob match supporting `*` (0+ chars) and `?` (1 char).
 * Iterative two-pointer matching avoids regex compilation and backtracking.
 */
function matchesGlobCaseInsensitive(text: string, pattern: string): boolean {
	const value = text.toLowerCase();
	const glob = pattern.toLowerCase();
	let valueIndex = 0;
	let globIndex = 0;
	let starIndex = -1;
	let matchIndex = 0;

	while (valueIndex < value.length) {
		if (globIndex < glob.length && (glob[globIndex] === "?" || glob[globIndex] === value[valueIndex])) {
			valueIndex++;
			globIndex++;
		} else if (globIndex < glob.length && glob[globIndex] === "*") {
			starIndex = globIndex;
			matchIndex = valueIndex;
			globIndex++;
		} else if (starIndex !== -1) {
			globIndex = starIndex + 1;
			matchIndex++;
			valueIndex = matchIndex;
		} else {
			return false;
		}
	}

	while (globIndex < glob.length && glob[globIndex] === "*") {
		globIndex++;
	}

	return globIndex === glob.length;
}

function matchesAnyGlob(key: string, patterns: readonly string[]): boolean {
	for (let index = 0; index < patterns.length; index++) {
		if (matchesGlobCaseInsensitive(key, patterns[index])) {
			return true;
		}
	}
	return false;
}

function buildExcludePatterns(policy: BashEnvPolicy): readonly string[] {
	if (policy.ignoreDefaultExcludes !== true) {
		return policy.exclude && policy.exclude.length > 0
			? [...DEFAULT_SECRET_ENV_EXCLUDES, ...policy.exclude]
			: DEFAULT_SECRET_ENV_EXCLUDES;
	}
	return policy.exclude ?? [];
}

function isCoreShellEnvVar(key: string, isWin32: boolean): boolean {
	if (CORE_SHELL_ENV_VARS.has(key)) return true;
	if (!isWin32) return false;
	const upper = key.toUpperCase();
	return CORE_SHELL_ENV_VARS.has(upper) || WINDOWS_CORE_SHELL_ENV_VARS.has(upper);
}

function isInheritedKeyAllowed(
	key: string,
	inherit: BashEnvInheritMode,
	excludePatterns: readonly string[],
	include: readonly string[],
	isWin32: boolean,
): boolean {
	if (inherit === "none") return false;
	if (inherit === "core" && !isCoreShellEnvVar(key, isWin32)) {
		return false;
	}
	if (excludePatterns.length > 0 && matchesAnyGlob(key, excludePatterns)) return false;
	if (include.length > 0 && !matchesAnyGlob(key, include)) return false;
	return true;
}

/**
 * Filters an inherited (host) environment according to `policy` without mutating `env`.
 *
 * Precedence:
 * 1. `inherit` (`"all"` default, `"core"`, or `"none"`)
 * 2. `exclude` (prepends {@link DEFAULT_SECRET_ENV_EXCLUDES} unless `ignoreDefaultExcludes === true`)
 * 3. `include` (when non-empty, keeps only keys matching at least one glob)
 * 4. `set` (explicit overrides applied last, winning over all filters)
 */
export function filterShellEnv(
	env: Readonly<Record<string, string>>,
	policy: BashEnvPolicy | undefined,
	options?: FilterShellEnvOptions,
): Record<string, string> {
	if (!isActiveBashEnvPolicy(policy) || !policy) {
		return { ...env };
	}

	const inherit = policy.inherit ?? "all";
	const excludePatterns = buildExcludePatterns(policy);
	const include = policy.include ?? [];
	const isWin32 = (options?.platform ?? process.platform) === "win32";
	const result: Record<string, string> = {};

	if (inherit !== "none") {
		for (const [key, value] of Object.entries(env)) {
			if (isInheritedKeyAllowed(key, inherit, excludePatterns, include, isWin32)) {
				result[key] = value;
			}
		}
	}

	if (policy.set) {
		for (const [key, value] of Object.entries(policy.set)) {
			result[key] = value;
		}
	}

	return result;
}

/**
 * Effective exclusion globs {@link filterEnvAdditions} applies (configured `exclude`
 * plus {@link DEFAULT_SECRET_ENV_EXCLUDES} unless `ignoreDefaultExcludes`), or an
 * empty list when `policy` is inactive or excludes nothing.
 */
export function getEnvExclusionPatterns(policy: BashEnvPolicy | undefined): readonly string[] {
	if (!policy || !isActiveBashEnvPolicy(policy)) return [];
	return buildExcludePatterns(policy);
}

/**
 * Drops the variables a project adds (`.envrc` exports, rc-file values the bash
 * snapshot re-exports) that `policy` excludes, matching {@link filterShellEnv} where
 * `exclude` always wins over `include`. Returns `env` itself when nothing can be dropped.
 */
export function filterEnvAdditions(
	env: Readonly<Record<string, string>>,
	policy: BashEnvPolicy | undefined,
): Readonly<Record<string, string>> {
	const exclude = getEnvExclusionPatterns(policy);
	if (exclude.length === 0) return env;
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (!matchesAnyGlob(key, exclude)) {
			result[key] = value;
		}
	}
	return result;
}

/**
 * SHA-256 over `env`'s defined entries in sorted key order: a stable cache key for
 * the environment a subprocess starts with.
 */
export function hashEnvRecord(env: Readonly<Record<string, string | undefined>>): string {
	const hasher = new Bun.CryptoHasher("sha256");
	for (const key of Object.keys(env).sort()) {
		const value = env[key];
		if (value === undefined) continue;
		hasher.update(key);
		hasher.update("\0");
		hasher.update(value);
		hasher.update("\0");
	}
	return hasher.digest("hex");
}
