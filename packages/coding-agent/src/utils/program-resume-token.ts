import * as fs from "node:fs";
import * as path from "node:path";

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

/** Most prefix words that still leave room in the 64-entry argv for omp (up to 2 words) and `--restore <session>`. */
const MAX_PREFIX_WORDS = 60;

/** Parse a launcher resume prefix; returns undefined when it cannot start a valid resume command. */
function parseResumePrefix(raw: string): string[] | undefined {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!Array.isArray(value) || value.length === 0 || value.length > MAX_PREFIX_WORDS) return undefined;
	const words: string[] = [];
	for (const word of value as unknown[]) {
		if (typeof word !== "string" || hasControlChar(word)) return undefined;
		words.push(word);
	}
	return isValidProgram(words[0]) ? words : undefined;
}

/** Dotenv files Bun autoloads from the launch directory. */
function dotenvDefinesKey(key: string): boolean {
	const mode = process.env.NODE_ENV || "development";
	const line = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`, "m");
	for (const name of [".env", ".env.local", `.env.${mode}`, `.env.${mode}.local`]) {
		try {
			if (line.test(fs.readFileSync(path.join(process.cwd(), name), "utf8"))) return true;
		} catch {}
	}
	return false;
}

/** Whether `raw` was in the environment omp was exec'd with, rather than injected by a dotenv file Bun autoloaded. */
function isLaunchValue(raw: string, launchEnv?: Readonly<Record<string, string | undefined>>): boolean {
	if (launchEnv) return launchEnv[RESUME_PREFIX_ENV] === raw;
	if (process.platform === "linux") {
		try {
			for (const entry of fs.readFileSync("/proc/self/environ", "utf8").split("\0")) {
				if (entry === `${RESUME_PREFIX_ENV}=${raw}`) return true;
			}
			return false;
		} catch {}
	}
	return !dotenvDefinesKey(RESUME_PREFIX_ENV);
}

/**
 * Capture `OMP_RESUME_PREFIX` once at process start and delete it from
 * `process.env` so no child process inherits it. Later calls do nothing, and a
 * value a project dotenv file supplied is rejected: the terminal would run it
 * on restore. `launchEnv` overrides the exec-time environment, for tests.
 */
export function captureProgramResumePrefix(launchEnv?: Readonly<Record<string, string | undefined>>): void {
	if (prefixCaptured) return;
	prefixCaptured = true;
	const raw = process.env[RESUME_PREFIX_ENV];
	if (raw === undefined) return;
	try {
		delete process.env[RESUME_PREFIX_ENV];
	} catch {}
	prefix = isLaunchValue(raw, launchEnv) ? parseResumePrefix(raw) : undefined;
}

/**
 * Capture `OSC7577_TOKEN` from `process.env` into memory and immediately delete
 * it from `process.env` so no child process inherits it. Safe to call multiple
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
