// Import only side-effect-free modules here: `cli.ts` loads this file before `--profile` is applied, and
// `@oh-my-pi/pi-utils` (barrel) or `pi-utils/env` would load the default profile's `.env` first.
import * as path from "node:path";
import { bunEnvFiles, deleteEnvName, dotenvDefinesKey, readLaunchEnv } from "@oh-my-pi/pi-utils/launch-env";
import { unsetEnv } from "@oh-my-pi/pi-utils/unset-env";

/** Environment variable carrying the per-terminal OSC 7577 token. */
export const OSC_7577_TOKEN_ENV = "OSC7577_TOKEN";

/**
 * Environment variable a wrapper sets to a JSON array of argv words that must
 * precede omp in the OSC 7577 resume command (for example
 * `["tern-kata","agent","--route","x","--"]`).
 */
export const RESUME_PREFIX_ENV = "OMP_RESUME_PREFIX";

/** Token grammar: 22 to 64 characters of `[A-Za-z0-9_-]`. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{22,64}$/;

let token: string | undefined;
let prefix: string[] | undefined;
let prefixCaptured = false;

/** Whether `text` contains a control character forbidden by OSC 7577 (U+0000–U+001F, U+007F, U+0080–U+009F). */
export function hasControlChar(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
	}
	return false;
}

/** Whether `arg0` may start an OSC 7577 argv: an absolute path or a bare command name. */
export function isValidProgram(arg0: string): boolean {
	if (!arg0 || hasControlChar(arg0)) return false;
	if (path.isAbsolute(arg0)) return true;
	const hasSep = process.platform === "win32" ? /[/\\:]/.test(arg0) : arg0.includes("/");
	return !hasSep && !arg0.startsWith("-") && arg0 !== "." && arg0 !== "..";
}

/** Parse a launcher resume prefix; returns undefined when it is malformed. Length is left to the report size limits. */
function parseResumePrefix(raw: string): string[] | undefined {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!Array.isArray(value) || value.length === 0) return undefined;
	const words: unknown[] = value;
	if (!words.every((word): word is string => typeof word === "string" && !hasControlChar(word))) return undefined;
	return isValidProgram(words[0]) ? words : undefined;
}

/**
 * Capture `OMP_RESUME_PREFIX` once and remove it from `process.env` and the OS environment. Later calls
 * do nothing. A value a project dotenv file supplied is rejected, since the
 * terminal would run it on restore: it must be in the environment omp was
 * exec'd with. `readLaunch` supplies that environment and `execArgv` Bun's flags (seams for
 * tests). A launch snapshot match is refused when a file a `--env-file` flag names defines the
 * value, since Bun loads those even under `--no-env-file`; without a launch environment the value
 * is accepted only if no dotenv file Bun loaded (the cwd's, or the files `--env-file` names) defines it.
 */
export function captureProgramResumePrefix(
	readLaunch: () => ReadonlyMap<string, string> | undefined = readLaunchEnv,
	execArgv: readonly string[] = process.execArgv,
): void {
	if (prefixCaptured) return;
	prefixCaptured = true;
	const raw = process.env[RESUME_PREFIX_ENV];
	if (raw === undefined) return;
	// Read the launch environment before deleting: without procfs it is a snapshot of this very env.
	const launched = readLaunch();
	unsetEnv([RESUME_PREFIX_ENV]);
	const fileDefines = () =>
		dotenvDefinesKey(process.cwd(), RESUME_PREFIX_ENV, process.env.NODE_ENV, process.platform, execArgv);
	const fromLauncher = launched
		? launched.get(RESUME_PREFIX_ENV) === raw && !(bunEnvFiles(execArgv) && fileDefines())
		: !fileDefines();
	prefix = fromLauncher ? parseResumePrefix(raw) : undefined;
}

/**
 * Capture `OSC7577_TOKEN` from `process.env` into memory and immediately remove
 * it from `process.env` and the OS environment so no child process (native
 * shell, PTY, `ptree`/`child_process` spawns) inherits it. Safe to call multiple
 * times; a newly set env value replaces any previously captured token.
 */
export function captureProgramResumeToken(): string | undefined {
	const raw = process.env[OSC_7577_TOKEN_ENV];
	if (raw !== undefined) {
		unsetEnv([OSC_7577_TOKEN_ENV]);
		token = TOKEN_PATTERN.test(raw) ? raw : undefined;
	}
	return token;
}

/**
 * Returns the captured OSC 7577 token solely so an in-place `/restart` can
 * pass it to the replacement omp process sharing the same PTY.
 */
export function getProgramResumeToken(): string | undefined {
	return token;
}

/**
 * Returns the launcher prefix captured by `captureProgramResumePrefix`
 * (placed before omp in the OSC 7577 report, and handed to the replacement
 * process by an in-place `/restart`).
 */
export function getProgramResumePrefix(): readonly string[] | undefined {
	return prefix;
}

/**
 * Environment for the replacement omp on this PTY (`/restart`, the Windows
 * restart launcher): `process.env` with the captured token and launcher prefix put back.
 */
export function programResumeChildEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const key in process.env) {
		const value = process.env[key];
		if (value !== undefined) env[key] = value;
	}
	// A dotenv file can put the prefix back into process.env after startup; only the captured value may reach the replacement.
	deleteEnvName(env, RESUME_PREFIX_ENV);
	if (token) env[OSC_7577_TOKEN_ENV] = token;
	if (prefix) env[RESUME_PREFIX_ENV] = JSON.stringify(prefix);
	return env;
}

/** Reset bootstrap state between isolated CLI sessions in tests. */
export function resetProgramResumeTokenForTests(): void {
	token = undefined;
	prefix = undefined;
	prefixCaptured = false;
}
