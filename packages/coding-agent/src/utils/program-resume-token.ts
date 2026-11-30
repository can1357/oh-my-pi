// Import only side-effect-free modules here: `cli.ts` loads this file before `--profile` is applied, and
// `@oh-my-pi/pi-utils` (barrel) or `pi-utils/env` would load the default profile's `.env` first.
import * as path from "node:path";
import { dotenvDefinesKey, readLaunchEnv } from "@oh-my-pi/pi-utils/launch-env";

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
	const words: string[] = [];
	for (const word of value as unknown[]) {
		if (typeof word !== "string" || hasControlChar(word)) return undefined;
		words.push(word);
	}
	return isValidProgram(words[0]) ? words : undefined;
}

/**
 * Capture `OMP_RESUME_PREFIX` once and delete it from `process.env`. Later calls
 * do nothing. A value a project dotenv file supplied is rejected, since the
 * terminal would run it on restore: it must be in the environment omp was
 * exec'd with. `readLaunch` supplies that environment (a seam for tests); with
 * `requireLaunchEnv`, a value is ignored when no launch environment is available
 * instead of falling back to checking the cwd's dotenv files.
 */
export function captureProgramResumePrefix(
	readLaunch: () => ReadonlyMap<string, string> | undefined = readLaunchEnv,
	options?: { requireLaunchEnv?: boolean },
): void {
	if (prefixCaptured) return;
	prefixCaptured = true;
	const raw = process.env[RESUME_PREFIX_ENV];
	if (raw === undefined) return;
	// Read the launch environment before deleting: without procfs it is a snapshot of this very env.
	const launched = readLaunch();
	try {
		delete process.env[RESUME_PREFIX_ENV];
	} catch {}
	const fromLauncher = launched
		? launched.get(RESUME_PREFIX_ENV) === raw
		: !options?.requireLaunchEnv && !dotenvDefinesKey(process.cwd(), RESUME_PREFIX_ENV, process.env.NODE_ENV);
	prefix = fromLauncher ? parseResumePrefix(raw) : undefined;
}

/**
 * Capture `OSC7577_TOKEN` from `process.env` into memory and immediately delete
 * it from `process.env`. Safe to call multiple
 * times; a newly set env value replaces any previously captured token.
 */
export function captureProgramResumeToken(): string | undefined {
	const raw = process.env[OSC_7577_TOKEN_ENV];
	if (raw !== undefined) {
		try {
			delete process.env[OSC_7577_TOKEN_ENV];
		} catch {}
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

/** Reset bootstrap state between isolated CLI sessions in tests. */
export function resetProgramResumeTokenForTests(): void {
	token = undefined;
	prefix = undefined;
	prefixCaptured = false;
}
