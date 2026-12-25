import { parseBlobRef } from "@oh-my-pi/pi-ai/utils/blob-ref";
import { countTokens, Encoding } from "@oh-my-pi/pi-natives";
import { SEMVER_RE } from "../utils/semver";
import { CONNECTION_URL_PASSWORD_RE, CREDENTIAL_PATTERNS } from "./patterns";

export interface DetectedSecretSpan {
	readonly start: number;
	readonly end: number;
	readonly value: string;
	readonly kind: "pattern" | "url-password" | "high-entropy";
	readonly label: string;
}

/**
 * The first and last characters of a detected secret `value` that may show while the user decides what it is
 * (a quarter at the front, at most 8; an eighth at the back, at most 4), whitespace runs as one space; the body
 * between them stays hidden.
 */
export function secretEnds(value: string): { head: string; tail: string } {
	const chars = [...value.replace(/\s+/g, " ")];
	const head = Math.min(8, Math.floor(chars.length / 4));
	const tail = Math.min(4, Math.floor(chars.length / 8));
	return { head: chars.slice(0, head).join(""), tail: chars.slice(chars.length - tail).join("") };
}

const PATTERNS = CREDENTIAL_PATTERNS.map(pattern => ({
	name: pattern.name,
	regex: new RegExp(pattern.source, `${pattern.flags ?? ""}g`),
}));
const URL_PASSWORD_RE = new RegExp(CONNECTION_URL_PASSWORD_RE.source.slice(1), "dgi");
const PLACEHOLDER_RE = /^\$\$[\s\S]*\$\$$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NON_SECRET_TOKEN_RE = /^(?:@s:|[a-z][a-z0-9+.-]*:\/\/|\.{1,2}\/|~\/|[a-z]:[\\/]|[a-z_]\w*=(?=[^=]))/i;
const EMAIL_RE = /^[^@]+@[^@]+\.[^@]+$/;
const PATH_SEGMENTS_RE = /[^/\\]+[/\\][^/\\]+/;
/** Content digest labels must identify the algorithm and its exact hex length. */
const LABELLED_DIGEST_RE =
	/^(?:md5:[a-f0-9]{32}|sha1:[a-f0-9]{40}|sha256:[a-f0-9]{64}|sha384:[a-f0-9]{96}|sha512:[a-f0-9]{128})$/i;
/** SRI hashes have algorithm-specific encoded lengths and padding. */
const INTEGRITY_RE =
	/^(?:sha1-[A-Za-z0-9+/]{27}=?|sha256-[A-Za-z0-9+/]{43}=?|sha384-[A-Za-z0-9+/]{64}|sha512-[A-Za-z0-9+/]{86}(?:==)?)$/;
/** An abbreviated commit hash in a version (`canary.119+sha.5114f85`, `nightly.20261201.g1a2b3c4d`), not a date. */
const VERSION_COMMIT_RE = /[-.+]g?(?=\d*[a-f])[a-f0-9]{7,12}(?=[-.+]|$)/;
/**
 * One `-`/`_`/`.`/`::`-delimited part of an identifier, slug, or file stem: a lowercase or UPPERCASE word or a
 * mixed-case word of 4+ letters (`getUserId`, `XMLHttpRequest`), each optionally ending in a number (`v2`, `Q4`,
 * `ia32`, `sha256`, `pmovmskb128`); a number; or a tag like `1080p` or `580xx`. Short mixed-case groups and digits
 * between letters (`Xk3`, `mRt`, `aZ2`, `k3j9`) stay suspicious: grouped recovery codes and generated keys use that
 * shape.
 */
const NAME_SEGMENT_RE = /^(?:(?:[a-z]+|[A-Z]+|[a-zA-Z]{4,})\d*|\d+|\d{3,4}(?:[a-z]{1,2}|[A-Z]{1,2}))$/;
// A readable name has at least one part with lowercase words in it.
const NAME_WORD_RE = /[a-z]{3}/;
const NAME_SEPARATOR_RE = /[-_.,()<>[\]{}&]+|::/;
// A suffix can support a filename match, but does not make an opaque stem readable.
const FILE_EXTENSION_RE = /\.(?:[a-z][a-z0-9]{0,4}|[A-Z][A-Z0-9]{0,4})$/;
const PRIORITY = { pattern: 0, "url-password": 1, "high-entropy": 2 } as const;
// Generated credentials are printable ASCII; this also rejects whitespace and unspaced non-Latin prose.
const TOKEN_CHARS_RE = /^[\x21-\x7e]+$/;
/**
 * Most characters per cl100k token a generated credential averages. BPE vocabularies are built from text and code, so
 * identifiers and type expressions (`HashMap<String,Vec<u8>>`: 3.3) pack into long tokens, while generated keys fall
 * apart into one- and two-character pieces (1.3–2.0, hex keys included). At 20–60 characters Shannon entropy cannot
 * separate the two; this is Betterleaks' token-efficiency filter.
 */
const MAX_CHARS_PER_TOKEN = 2.5;

/** Find likely secrets in pasted text, without consulting the environment or mutating any store. */
export function detectPastedSecrets(text: string): DetectedSecretSpan[] {
	const spans: DetectedSecretSpan[] = [];
	for (const { name, regex } of PATTERNS) {
		for (const match of text.matchAll(regex)) {
			const value = match[0];
			spans.push({
				start: match.index,
				end: match.index + value.length,
				value,
				kind: "pattern",
				label: name,
			});
		}
	}
	for (const match of text.matchAll(URL_PASSWORD_RE)) {
		const value = match[1];
		if (value.length < 8) continue;
		const [start, end] = match.indices![1]!;
		spans.push({ start, end, value, kind: "url-password", label: "URL password" });
	}
	if (spans.length > 1) return deduplicateSpans(spans);
	if (spans.length === 0) {
		const token = detectHighEntropyToken(text);
		if (token) spans.push(token);
	}
	return spans;
}

function detectHighEntropyToken(text: string): DetectedSecretSpan | undefined {
	const value = text.trim();
	const length = value.length;
	if (length < 20 || length > 512 || !TOKEN_CHARS_RE.test(value)) return;
	if (
		PLACEHOLDER_RE.test(value) ||
		NON_SECRET_TOKEN_RE.test(value) ||
		EMAIL_RE.test(value) ||
		PATH_SEGMENTS_RE.test(value) ||
		UUID_RE.test(value) ||
		isHexDigest(value) ||
		LABELLED_DIGEST_RE.test(value) ||
		parseBlobRef(value) !== null ||
		INTEGRITY_RE.test(value) ||
		isReadableVersion(value) ||
		// An `@` file mention is as readable as the name it mentions.
		isReadableName(value.startsWith("@") ? value.slice(1) : value)
	) {
		return;
	}

	const lower = /[a-z]/.test(value);
	const upper = /[A-Z]/.test(value);
	const digit = /[0-9]/.test(value);
	const symbol = /[^a-zA-Z0-9]/.test(value);
	if (
		Number(lower) + Number(upper) + Number(digit) + Number(symbol) < 3 &&
		!(length >= 32 && digit && (lower || upper))
	) {
		return;
	}

	const counts = new Map<string, number>();
	let size = 0;
	for (const char of value) {
		counts.set(char, (counts.get(char) ?? 0) + 1);
		size++;
	}
	let entropy = 0;
	for (const count of counts.values()) {
		const probability = count / size;
		entropy -= probability * Math.log2(probability);
	}
	if (entropy < 3.6) return;
	// Last, so only tokens that pass every cheaper check reach the tokenizer.
	if (length / countTokens(value, Encoding.Cl100kBase) >= MAX_CHARS_PER_TOKEN) return;
	const start = text.length - text.trimStart().length;
	return { start, end: start + length, value, kind: "high-entropy", label: "High-entropy token" };
}

function isHexDigest(value: string): boolean {
	const length = value.length;
	return (length === 32 || length === 40 || length === 64) && /^[a-f0-9]+$/i.test(value);
}

/**
 * An identifier, slug, or file name (`PrayStation_POEM_6_DOME_v2.mp4`, a digest with an extension): every part of its
 * stem is a word, number, or tag, and one part has lowercase words, so all-caps-and-digit codes (`ABCD-1234-EFGH`) stay
 * suspicious.
 */
function isReadableName(value: string): boolean {
	const extension = FILE_EXTENSION_RE.exec(value);
	const stem = extension ? value.slice(0, extension.index) : value;
	if (extension && isHexDigest(stem)) return true;
	let worded = false;
	for (const segment of stem.split(NAME_SEPARATOR_RE)) {
		if (segment === "") continue;
		if (!NAME_SEGMENT_RE.test(segment)) return false;
		worded ||= NAME_WORD_RE.test(segment);
	}
	return worded;
}

/**
 * A SemVer string whose prerelease and build parts read as a name, apart from one commit hash. SemVer alone proves
 * nothing: `1.2.3-<any alphanumeric key>` is valid.
 */
function isReadableVersion(value: string): boolean {
	return SEMVER_RE.test(value) && isReadableName(value.replace(VERSION_COMMIT_RE, "").replace("+", "-"));
}

function deduplicateSpans(spans: DetectedSecretSpan[]): DetectedSecretSpan[] {
	spans.sort((a, b) => a.start - b.start);
	const result: DetectedSecretSpan[] = [];
	for (let i = 0; i < spans.length;) {
		const first = spans[i];
		let end = first.end;
		let next = i + 1;
		while (next < spans.length && spans[next].start < end) {
			end = Math.max(end, spans[next++].end);
		}
		if (next === i + 1) {
			result.push(first);
		} else {
			// Only spans in this group can compete. Prefer higher priority and then longer matches.
			const group = spans
				.slice(i, next)
				.sort((a, b) => PRIORITY[a.kind] - PRIORITY[b.kind] || b.end - b.start - (a.end - a.start));
			const accepted: DetectedSecretSpan[] = [];
			for (const span of group) {
				if (!accepted.some(other => span.start < other.end && span.end > other.start)) accepted.push(span);
			}
			for (const span of accepted.sort((a, b) => a.start - b.start)) result.push(span);
		}
		i = next;
	}
	return result;
}

/** Refuse names that resemble credentials or encode the value they would label. */
export function isUnsafeSecretName(rawName: string, secretValue: string): boolean {
	if (detectPastedSecrets(rawName).length > 0) return true;
	const name = rawName.toLowerCase().replace(/[^a-z0-9]/g, "");
	if (name.length < 8) return false;
	const value = secretValue.toLowerCase().replace(/[^a-z0-9]/g, "");
	return value.length > 0 && (value.includes(name) || name.includes(value));
}
