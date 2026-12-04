// Side-effect-free on import: `coding-agent/src/utils/program-resume-token.ts` loads before
// the profile bootstrap, so it may import this module but never the `env` module.
import * as fs from "node:fs";
import * as path from "node:path";
import { parseEnv } from "node:util";

/**
 * Bun autoloads the project's dotenv files into `process.env` before user code
 * runs — including inside `bun build --compile` binaries — so a snapshot of
 * `Bun.env` is only pre-dotenv when autoloading was explicitly disabled (files
 * a `--env-file` flag names are loaded into it all the same; see
 * {@link bunEnvFiles}). Linux keeps the original exec environment in procfs,
 * which is authoritative. Returns `undefined` when no pre-dotenv snapshot is
 * available. Keys are folded with {@link foldEnvName}, so look names up folded too.
 */
export function readLaunchEnv(options?: {
	/** Read procfs on Linux (default true); tests turn it off to run the snapshot branch. */
	procfs?: boolean;
	/** Fall back to a `Bun.env` snapshot under `--no-env-file` (default true). */
	snapshot?: boolean;
	execArgv?: readonly string[];
	platform?: NodeJS.Platform;
}): ReadonlyMap<string, string> | undefined {
	const platform = options?.platform ?? process.platform;
	if (platform === "linux" && options?.procfs !== false) {
		try {
			const values = new Map<string, string>();
			for (const entry of fs.readFileSync("/proc/self/environ", "utf8").split("\0")) {
				const separator = entry.indexOf("=");
				if (separator > 0) values.set(entry.slice(0, separator), entry.slice(separator + 1));
			}
			return values;
		} catch {}
	}
	if (options?.snapshot === false || !(options?.execArgv ?? process.execArgv).includes("--no-env-file"))
		return undefined;
	const values = new Map<string, string>();
	for (const key in Bun.env) {
		const value = Bun.env[key];
		if (value !== undefined) values.set(foldEnvName(key, platform), value);
	}
	return values;
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Strict shell-identifier shape. Used for dotenv keys we accept into
 * `Bun.env` — those should be referenceable as `$NAME` from POSIX shells,
 * so we reject anything outside `[A-Za-z_][A-Za-z0-9_]*`.
 */
export function isValidEnvName(name: string): boolean {
	return ENV_NAME_RE.test(name);
}

export function isSafeEnvValue(value: string): boolean {
	return !value.includes("\0");
}

/**
 * Parses a complete .env file with the runtime's dotenv grammar, then retains
 * only shell-identifier names and spawn-safe values before mirroring valid
 * `OMP_` variables to their `PI_` aliases.
 */
export function parseEnvFile(filePath: string): Record<string, string> {
	const result: Record<string, string> = {};
	try {
		const parsed = parseEnv(fs.readFileSync(filePath, "utf-8"));
		for (const key in parsed) {
			const value = parsed[key];
			if (value !== undefined && isValidEnvName(key) && isSafeEnvValue(value)) result[key] = value;
		}
	} catch {
		// File doesn't exist or can't be read - return empty result
	}

	// OMP_ overrides PI_
	for (const k in result) {
		if (k.startsWith("OMP_")) {
			result[`PI_${k.slice(4)}`] = result[k];
		}
	}

	return result;
}

/**
 * Environment names compare case-insensitively on Windows, so fold them to upper
 * case there and leave them exact on POSIX (names are case-sensitive).
 */
export function foldEnvName(name: string, platform: NodeJS.Platform = process.platform): string {
	return platform === "win32" ? name.toUpperCase() : name;
}

/** Delete `name` from the copied env `env`, matching case-insensitively on Windows. */
export function deleteEnvName(
	env: Record<string, string>,
	name: string,
	platform: NodeJS.Platform = process.platform,
): void {
	const wanted = foldEnvName(name, platform);
	for (const key of Object.keys(env)) {
		if (foldEnvName(key, platform) === wanted) delete env[key];
	}
}

/** Dotenv file names Bun autoloads from the launch directory, in precedence-ascending order, for `nodeEnv` (default `development`). */
export function dotenvFileNames(
	nodeEnv: string | undefined,
): [project: string, mode: string, local: string, modeLocal: string] {
	const mode = `.env.${nodeEnv || "development"}`;
	return [".env", mode, ".env.local", `${mode}.local`];
}

/**
 * Files Bun's `--env-file` flags name (`--env-file <files>`, `--env-file=<files>`, also via
 * `BUN_OPTIONS`), each value a comma-separated list as Bun reads it; `undefined` without such a
 * flag. Any such flag, even an empty one, stops Bun's autoload, and Bun loads the named files even
 * under `--no-env-file`.
 */
export function bunEnvFiles(execArgv: readonly string[] = process.execArgv): string[] | undefined {
	let values: string[] | undefined;
	for (let i = 0; i < execArgv.length; i++) {
		const arg = execArgv[i];
		if (arg === "--env-file" && i + 1 < execArgv.length) (values ??= []).push(execArgv[++i]);
		else if (arg.startsWith("--env-file=")) (values ??= []).push(arg.slice("--env-file=".length));
	}
	return values?.flatMap(value => value.split(",")).filter(Boolean);
}

/**
 * Whether a dotenv file Bun may have loaded defines `key`: the files `--env-file` flags in
 * `execArgv` name when there is such a flag (Bun then skips its autoload), else the files it
 * autoloads from `cwd`. Without a launch snapshot `NODE_ENV` may itself come from dotenv, so the
 * default `development` mode files are checked as well.
 */
export function dotenvDefinesKey(
	cwd: string,
	key: string,
	nodeEnv: string | undefined,
	platform: NodeJS.Platform = process.platform,
	execArgv: readonly string[] = process.execArgv,
): boolean {
	// On Windows `omp_resume_prefix` in a dotenv file sets `OMP_RESUME_PREFIX`.
	const wanted = foldEnvName(key, platform);
	const files = bunEnvFiles(execArgv) ?? new Set([...dotenvFileNames(nodeEnv), ...dotenvFileNames(undefined)]);
	for (const file of files) {
		if (Object.keys(parseEnvFile(path.resolve(cwd, file))).some(k => foldEnvName(k, platform) === wanted))
			return true;
	}
	return false;
}
