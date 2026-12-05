import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getSecretPlaceholderKeyPath, isEnoent, logger } from "@oh-my-pi/pi-utils";
import { getAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { YAML } from "bun";
import type { Settings } from "../config/settings";
import { type NamedSecretEntry, type SecretEntry, SecretObfuscator } from "./obfuscator";
import { CONNECTION_URL_PASSWORD_RE, CREDENTIAL_PATTERNS, SECRET_ENV_PATTERNS } from "./patterns";
import { sanitizeSecretFriendlyName, secretEntriesNeedPlaceholderKey } from "./placeholder";
import { compileSecretRegex } from "./regex";
import { regexHasUnresolvableShortMatchFallback } from "./replacement";
import { cfgSecretsEnabled, isSecretsPasteEnabled, isSecretsScannerEnabled } from "./settings";

const PLACEHOLDER_KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const cachedPlaceholderKeys = new Map<string, string>();

/**
 * Per-install secret key for the placeholder digest. Persisted under XDG state
 * and never sent to a provider, so model-visible placeholders cannot be reversed
 * by dictionary-hashing candidate secrets. Stable across sessions so persisted
 * transcripts deobfuscate consistently. Defaults to `getSecretPlaceholderKeyPath()`
 * — `$XDG_STATE_HOME/omp/secret-placeholder.key` (or `~/.omp/agent/secret-placeholder.key`
 * without XDG), per docs/secrets.md.
 */
export async function getSecretPlaceholderKey(keyDir?: string): Promise<string> {
	const keyPath = keyDir ? path.join(keyDir, "secret-placeholder.key") : getSecretPlaceholderKeyPath();
	const cached = cachedPlaceholderKeys.get(keyPath);
	if (cached !== undefined) return cached;

	const existing = await readPlaceholderKeyFile(keyPath, false);
	if (existing !== undefined) {
		cachedPlaceholderKeys.set(keyPath, existing);
		return existing;
	}

	const generated = crypto.randomBytes(32).toString("base64url");
	await fs.promises.mkdir(path.dirname(keyPath), { recursive: true });
	try {
		await fs.promises.writeFile(keyPath, generated, { flag: "wx", mode: 0o600 });
		cachedPlaceholderKeys.set(keyPath, generated);
		return generated;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
		// Another process won the create race but may still be mid-write: `wx`
		// creates the file empty before the bytes land. Wait for non-empty content
		// instead of caching an empty key (which would be a known, dictionaryable
		// key and would not match tokens other processes persist with the real key).
		const winner = await readPlaceholderKeyFile(keyPath, true);
		if (winner === undefined) {
			throw new Error(`secret placeholder key at ${keyPath} exists but is empty or unreadable`);
		}
		cachedPlaceholderKeys.set(keyPath, winner);
		return winner;
	}
}

/** Return an existing placeholder key for redaction without creating a new key file. */
export async function getExistingSecretPlaceholderKey(keyDir?: string): Promise<string | undefined> {
	const keyPath = keyDir ? path.join(keyDir, "secret-placeholder.key") : getSecretPlaceholderKeyPath();
	const cached = cachedPlaceholderKeys.get(keyPath);
	if (cached !== undefined) return cached;
	// Redaction-only: this key is loaded solely to redact an existing key file from
	// provider-visible tool output, never to mint placeholders. A truncated/corrupt
	// or unreadable key must NOT block startup for replace-only/no-secret sessions —
	// an invalid key is not a usable HMAC anyway, and a tool reading the same file
	// gets the same bytes, so there is nothing sensitive to redact.
	let existing: string | undefined;
	try {
		existing = await readPlaceholderKeyFile(keyPath, true);
	} catch {
		return undefined;
	}
	if (existing !== undefined) cachedPlaceholderKeys.set(keyPath, existing);
	return existing;
}

// Process-stable fallback for the sync lazy path when the key file cannot be
// persisted (e.g. unwritable config root on a headless run). Memoized so
// re-obfuscation within the process stays idempotent; placeholders simply lose
// cross-session stability, matching `defaultPlaceholderKey()` in obfuscator.ts.
let ephemeralSyncPlaceholderKey: string | undefined;

/**
 * Synchronous variant of `getSecretPlaceholderKey` for the lazy key provider
 * `SecretObfuscator` invokes inside its synchronous `obfuscate()` path when a
 * built-in credential-pattern entry first matches session content. Never
 * throws: an unreadable or unwritable key file degrades to a process-ephemeral
 * key (with a warning) instead of breaking the session.
 */
export function getSecretPlaceholderKeySync(keyDir?: string): string {
	const keyPath = keyDir ? path.join(keyDir, "secret-placeholder.key") : getSecretPlaceholderKeyPath();
	const cached = cachedPlaceholderKeys.get(keyPath);
	if (cached !== undefined) return cached;
	try {
		const existing = fs.readFileSync(keyPath, "utf8").trim();
		if (PLACEHOLDER_KEY_RE.test(existing)) {
			cachedPlaceholderKeys.set(keyPath, existing);
			return existing;
		}
	} catch {
		// Missing or unreadable — attempt creation below.
	}
	const generated = crypto.randomBytes(32).toString("base64url");
	try {
		fs.mkdirSync(path.dirname(keyPath), { recursive: true });
		fs.writeFileSync(keyPath, generated, { flag: "wx", mode: 0o600 });
		cachedPlaceholderKeys.set(keyPath, generated);
		return generated;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "EEXIST") {
			// Another process won the create race; accept its key if valid.
			try {
				const winner = fs.readFileSync(keyPath, "utf8").trim();
				if (PLACEHOLDER_KEY_RE.test(winner)) {
					cachedPlaceholderKeys.set(keyPath, winner);
					return winner;
				}
			} catch {
				// Fall through to the ephemeral key.
			}
		}
		logger.warn("Could not persist secret placeholder key, using a process-ephemeral key", {
			path: keyPath,
			error: String(err),
		});
		ephemeralSyncPlaceholderKey ??= crypto.randomBytes(32).toString("base64url");
		return ephemeralSyncPlaceholderKey;
	}
}

/** Read and validate the key file, optionally retrying briefly until a valid key lands. */
async function readPlaceholderKeyFile(keyPath: string, retry: boolean): Promise<string | undefined> {
	const attempts = retry ? 50 : 1;
	let invalidValue: string | undefined;
	for (let attempt = 0; attempt < attempts; attempt++) {
		if (attempt > 0) await Bun.sleep(10);
		try {
			const value = (await Bun.file(keyPath).text()).trim();
			if (PLACEHOLDER_KEY_RE.test(value)) return value;
			if (value.length > 0) invalidValue = value;
		} catch (err) {
			if (isEnoent(err)) return undefined;
			throw err;
		}
	}
	if (invalidValue !== undefined) {
		throw new Error(`secret placeholder key at ${keyPath} is invalid`);
	}
	return undefined;
}

type RawSecretEntry = Omit<SecretEntry, "friendlyName"> & { friendlyName?: unknown };

export * from "./detect";
export * from "./id";
export {
	deobfuscateToolArguments,
	obfuscateMessages,
	obfuscateProviderContext,
	obfuscateToolResult,
	obfuscateToolArguments,
	redactToolResult,
	type ToolDetailsRedaction,
	schemaHasSecretConstraint,
} from "./message-transform";
export { type NamedSecretEntry, type SecretEntry, SecretObfuscator, type SecretPlaceholderInfo } from "./obfuscator";
export * from "./patterns";
export { secretEntriesNeedPlaceholderKey, secretEntryNeedsPlaceholderKey } from "./placeholder";
export {
	buildBranchSecretObfuscator,
	collectBranchSecretIds,
	collectRetainedInheritedSecrets,
} from "./session-secrets";
export {
	completePreparedWithSecretBoundary,
	completeWithSecretBoundary,
	getScopedSideCompletionBoundary,
	obfuscateTextsWithBoundary,
	obfuscateTextWithBoundary,
	obfuscateValueWithBoundary,
	type PreparedSideCompletion,
	prepareSideCompletionContext,
	type ScopedSideCompletionBoundary,
	type SideCompletionBoundaryOptions,
	withScopedSideCompletionBoundary,
} from "./side-completion";
export * from "./store";

/**
 * Load secrets from project-local and global secrets.yml files.
 * Project-local entries override global entries with matching content.
 */
export async function loadSecrets(cwd: string, agentDir: string): Promise<SecretEntry[]> {
	const projectPath = path.join(cwd, ".omp", "secrets.yml");
	const globalPath = path.join(agentDir, "secrets.yml");

	const globalEntries = await loadSecretsFile(globalPath);
	const projectEntries = await loadSecretsFile(projectPath);

	if (globalEntries.length === 0) return projectEntries;
	if (projectEntries.length === 0) return globalEntries;

	// Merge: project overrides global by content match
	const projectContents = new Set(projectEntries.map(e => e.content));
	const merged = [...globalEntries.filter(e => !projectContents.has(e.content)), ...projectEntries];
	return merged;
}

/** Minimum env var value length to consider as a secret. */
const MIN_ENV_VALUE_LENGTH = 8;

/** Collect environment variable values that look like secrets. */
export function collectEnvSecrets(): SecretEntry[] {
	const entries: SecretEntry[] = [];
	const seen = new Set<string>();
	for (const [name, value] of Object.entries(process.env)) {
		if (!value || value.length < MIN_ENV_VALUE_LENGTH) continue;
		if (!SECRET_ENV_PATTERNS.test(name)) continue;
		if (seen.has(value)) continue;
		seen.add(value);
		entries.push({ type: "plain", content: value, mode: "obfuscate" });
	}
	// Second pass: extract passwords embedded in connection-URL values
	// (e.g. scheme://user:password@host) regardless of the variable name.
	for (const [, value] of Object.entries(process.env)) {
		const match = CONNECTION_URL_PASSWORD_RE.exec(value ?? "");
		if (!match) continue;
		const password = match[1];
		if (password.length >= MIN_ENV_VALUE_LENGTH && !seen.has(password)) {
			seen.add(password);
			entries.push({ type: "plain", content: password, mode: "obfuscate" });
		}
		try {
			const decoded = decodeURIComponent(password);
			if (decoded !== password && decoded.length >= MIN_ENV_VALUE_LENGTH && !seen.has(decoded)) {
				seen.add(decoded);
				entries.push({ type: "plain", content: decoded, mode: "obfuscate" });
			}
		} catch {
			// Malformed percent-encoding — the raw password is already registered.
		}
	}
	return entries;
}

/**
 * Built-in entries covering the credential-shaped tokens declared in
 * `patterns.ts` (GitHub/GitLab/OpenAI-style API keys and other vendor-prefixed
 * credentials) that are NOT configured via secrets.yml or the environment. Without
 * these, such a token in a tool result falls through to pi-ai's irreversible
 * provider-boundary redaction (`[openai_token_redacted]`); the model then echoes
 * that placeholder into edit-tool `old_string`, which can never match the real
 * bytes on disk (issue #6968). Routing the same shapes through the obfuscator
 * mints reversible keyed placeholders that `deobfuscateToolArguments` restores
 * before tool execution, keeping exact-match edits working while the credential
 * bytes still never reach the provider. Unlike the pi-ai redaction there is no
 * entropy gate here — a false positive only over-obfuscates, which stays
 * transparent because the round trip is lossless.
 */
export function builtinCredentialSecretEntries(): SecretEntry[] {
	return CREDENTIAL_PATTERNS.map(pattern => ({
		type: "regex",
		content: pattern.source,
		flags: pattern.flags,
		mode: "obfuscate",
		friendlyName: pattern.name,
		literalPrefixes: pattern.literalPrefixes,
	}));
}

export interface BuildSecretObfuscatorOptions {
	cwd: string;
	agentDir: string;
	/** Explicit agent directory for the placeholder key; otherwise use the default state directory. */
	keyDir?: string;
	includeScanner: boolean;
	/** Only secrets the user has introduced in this session. */
	namedSecrets?: readonly NamedSecretEntry[];
	extraEntries?: readonly SecretEntry[];
}

/**
 * Build a session's obfuscator without loading any other named secrets. Explicit
 * entries that need stable tokens force key creation; built-in patterns resolve
 * the key lazily.
 */
export async function buildSecretObfuscator({
	cwd,
	agentDir,
	keyDir,
	includeScanner,
	namedSecrets,
	extraEntries,
}: BuildSecretObfuscatorOptions): Promise<SecretObfuscator | undefined> {
	const entries = includeScanner ? collectEnvSecrets() : [];
	if (includeScanner) {
		entries.push(...(await logger.time("loadSecrets", loadSecrets, cwd, agentDir)));
		if (extraEntries?.length) entries.push(...extraEntries);
	}
	const placeholderKey =
		namedSecrets?.length || secretEntriesNeedPlaceholderKey(entries)
			? await getSecretPlaceholderKey(keyDir)
			: await getExistingSecretPlaceholderKey(keyDir);
	if (includeScanner) entries.push(...builtinCredentialSecretEntries());
	else if (entries.length === 0 && !namedSecrets?.length && placeholderKey !== undefined) {
		entries.push({ type: "plain", mode: "replace", content: placeholderKey });
	}

	if (entries.length === 0 && !namedSecrets?.length) return undefined;
	const obfuscator = new SecretObfuscator(entries, placeholderKey ?? (() => getSecretPlaceholderKeySync(keyDir)));
	for (const entry of namedSecrets ?? []) obfuscator.registerNamedSecret(entry.id, entry.value, entry);
	return obfuscator;
}

/**
 * Build an obfuscator for standalone/headless callers running outside a live session
 * (`omp commit`, `openStandaloneJudge`) using the project's `secrets.enabled` mode.
 */
export async function buildStandaloneObfuscator(
	settings: Settings,
	cwd: string,
	agentDir: string = getAgentDir(),
): Promise<SecretObfuscator | undefined> {
	const mode = cfgSecretsEnabled.get(settings);
	if (!isSecretsPasteEnabled(mode)) return undefined;
	return buildSecretObfuscator({
		cwd,
		agentDir,
		includeScanner: isSecretsScannerEnabled(mode),
	});
}

function isPlainErrorRecord(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function safeErrorText(value: unknown): string {
	try {
		return String(value);
	} catch {
		return "Unknown error";
	}
}

function errorNeedsSanitization(value: unknown, sanitize: (text: string) => string, visited: WeakSet<object>): boolean {
	if (typeof value === "string") return sanitize(value) !== value;
	if (value === null || typeof value !== "object") return false;
	if (visited.has(value)) return false;
	visited.add(value);
	if (value instanceof Error) {
		if (sanitize(value.message) !== value.message) return true;
		if (sanitize(value.name) !== value.name) return true;
		if (value.stack !== undefined && sanitize(value.stack) !== value.stack) return true;
		const descriptors = Object.getOwnPropertyDescriptors(value);
		for (const key of Reflect.ownKeys(descriptors)) {
			if (key === "message" || key === "name" || key === "stack") continue;
			const desc = descriptors[key as keyof typeof descriptors];
			if (!desc || !("value" in desc)) continue;
			if (errorNeedsSanitization(desc.value, sanitize, visited)) return true;
		}
		return false;
	}
	if (Array.isArray(value)) {
		for (const item of value) {
			if (errorNeedsSanitization(item, sanitize, visited)) return true;
		}
		return false;
	}
	if (isPlainErrorRecord(value)) {
		for (const key of Object.keys(value)) {
			if (sanitize(key) !== key) return true;
			if (errorNeedsSanitization(value[key], sanitize, visited)) return true;
		}
		return false;
	}
	return false;
}

function cloneSanitizedErrorValue(
	value: unknown,
	sanitize: (text: string) => string,
	cloned: WeakMap<object, unknown>,
): unknown {
	if (typeof value === "string") return sanitize(value);
	if (value === null || typeof value !== "object") return value;
	if (cloned.has(value)) return cloned.get(value);
	if (value instanceof Error) {
		const message = sanitize(value.message);
		const name = sanitize(value.name);
		const stack = value.stack === undefined ? undefined : sanitize(value.stack);
		const isDomException = typeof DOMException !== "undefined" && value instanceof DOMException;
		const clone = isDomException
			? new DOMException(message, name)
			: (Object.create(Object.getPrototypeOf(value)) as Error);
		cloned.set(value, clone);
		const descriptors = Object.getOwnPropertyDescriptors(value);
		for (const key of Reflect.ownKeys(descriptors)) {
			if (key === "message" || key === "name" || key === "stack") continue;
			const desc = descriptors[key as keyof typeof descriptors];
			if (!desc) continue;
			if ("value" in desc) {
				Object.defineProperty(clone, key, {
					...desc,
					value: cloneSanitizedErrorValue(desc.value, sanitize, cloned),
				});
			} else {
				Object.defineProperty(clone, key, desc);
			}
		}
		if (!isDomException || clone.message !== message) {
			Object.defineProperty(clone, "message", {
				value: message,
				writable: true,
				enumerable: descriptors.message?.enumerable ?? false,
				configurable: true,
			});
		}
		if (!isDomException && (Object.hasOwn(value, "name") || name !== value.name)) {
			Object.defineProperty(clone, "name", {
				value: name,
				writable: true,
				enumerable: descriptors.name?.enumerable ?? false,
				configurable: true,
			});
		}
		if (stack !== undefined) {
			Object.defineProperty(clone, "stack", {
				value: stack,
				writable: true,
				enumerable: descriptors.stack?.enumerable ?? false,
				configurable: true,
			});
		}
		return clone;
	}
	if (Array.isArray(value)) {
		const out: unknown[] = new Array(value.length);
		cloned.set(value, out);
		for (let i = 0; i < value.length; i++) {
			out[i] = cloneSanitizedErrorValue(value[i], sanitize, cloned);
		}
		return out;
	}
	if (isPlainErrorRecord(value)) {
		const out: Record<string, unknown> = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
		cloned.set(value, out);
		for (const key of Object.keys(value)) {
			out[sanitize(key)] = cloneSanitizedErrorValue(value[key], sanitize, cloned);
		}
		return out;
	}
	return value;
}

/**
 * Redact secrets from a thrown error while preserving its prototype, subclass
 * properties (such as `code`, `errno`, `context`, `refusal`), and `cause` chain.
 * Returns the original error unchanged when nothing needs redaction.
 */
export function sanitizeError(error: unknown, sanitize: ((text: string) => string) | undefined): unknown {
	if (!sanitize) return error;
	if (error instanceof Error) {
		if (!errorNeedsSanitization(error, sanitize, new WeakSet())) return error;
		return cloneSanitizedErrorValue(error, sanitize, new WeakMap());
	}
	if (typeof error === "string") {
		const safe = sanitize(error);
		return safe === error ? error : new Error(safe);
	}
	if (error === null || typeof error !== "object") return error;
	return new Error(sanitize(safeErrorText(error)));
}

async function loadSecretsFile(filePath: string): Promise<SecretEntry[]> {
	try {
		const text = await Bun.file(filePath).text();
		const raw = YAML.parse(text);
		if (!Array.isArray(raw)) {
			logger.warn("secrets.yml must be a YAML array", { path: filePath });
			return [];
		}
		const entries: SecretEntry[] = [];
		for (let i = 0; i < raw.length; i++) {
			const entry = raw[i];
			if (!validateEntry(entry, filePath, i)) continue;
			const friendlyName = loadFriendlyName(entry, filePath, i);
			entries.push({
				type: entry.type,
				content: entry.content,
				mode: entry.mode ?? "obfuscate",
				replacement: entry.replacement,
				flags: entry.flags,
				friendlyName,
			});
		}
		return entries;
	} catch (err) {
		if (isEnoent(err)) return [];
		logger.warn("Failed to load secrets.yml", { path: filePath, error: String(err) });
		return [];
	}
}

// Validates the friendlyName but returns it UNSANITIZED: `SecretObfuscator`'s
// own `#createPlaceholder` sanitizes it again and, critically, needs the raw
// string for `#friendlyNameCollidesWithSecret`'s regex-collision check — a
// case-sensitive/punctuated regex pattern (e.g. `tok_[a-z0-9]+`) only matches
// the label as it was actually written, not an already-uppercased,
// separator-stripped rendering of it. Pre-sanitizing here would silently
// defeat that check for every `secrets.yml`-loaded entry.
function loadFriendlyName(entry: RawSecretEntry, filePath: string, index: number): string | undefined {
	if (entry.friendlyName === undefined) return undefined;
	if (typeof entry.friendlyName !== "string") {
		logger.warn(`secrets.yml[${index}]: friendlyName must be a string`, { path: filePath });
		return undefined;
	}
	if (sanitizeSecretFriendlyName(entry.friendlyName) === undefined) {
		logger.warn(`secrets.yml[${index}]: friendlyName must contain at least one letter or digit`, { path: filePath });
		return undefined;
	}
	return entry.friendlyName;
}

function validateEntry(entry: unknown, filePath: string, index: number): entry is RawSecretEntry {
	if (entry === null || typeof entry !== "object") {
		logger.warn(`secrets.yml[${index}]: entry must be an object`, { path: filePath });
		return false;
	}
	const e = entry as Record<string, unknown>;
	if (e.type !== "plain" && e.type !== "regex") {
		logger.warn(`secrets.yml[${index}]: type must be "plain" or "regex"`, { path: filePath });
		return false;
	}
	if (typeof e.content !== "string" || e.content.length === 0) {
		logger.warn(`secrets.yml[${index}]: content must be a non-empty string`, { path: filePath });
		return false;
	}
	if (e.mode !== undefined && e.mode !== "obfuscate" && e.mode !== "replace") {
		logger.warn(`secrets.yml[${index}]: mode must be "obfuscate" or "replace"`, { path: filePath });
		return false;
	}
	if (e.replacement !== undefined && typeof e.replacement !== "string") {
		logger.warn(`secrets.yml[${index}]: replacement must be a string`, { path: filePath });
		return false;
	}
	if (e.flags !== undefined && typeof e.flags !== "string") {
		logger.warn(`secrets.yml[${index}]: flags must be a string`, { path: filePath });
		return false;
	}
	if (e.type === "regex") {
		let regex: RegExp;
		try {
			regex = compileSecretRegex(e.content as string, e.flags as string | undefined);
		} catch (error) {
			logger.warn(`secrets.yml[${index}]: invalid regex pattern`, {
				path: filePath,
				pattern: e.content,
				error: String(error),
			});
			return false;
		}
		const mode = (e.mode as "obfuscate" | "replace" | undefined) ?? "obfuscate";
		if (mode === "replace" && e.replacement === undefined && regexHasUnresolvableShortMatchFallback(regex)) {
			logger.warn(
				`secrets.yml[${index}]: regex matches every 1-2 character candidate with no custom replacement, so a match can never be redacted distinctly from itself`,
				{ path: filePath, pattern: e.content },
			);
			return false;
		}
	}
	return true;
}
