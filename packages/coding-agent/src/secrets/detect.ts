import { parseBlobRef } from "@oh-my-pi/pi-ai/utils/blob-ref";
import { SEMVER_RE } from "../utils/semver";
import { normalizeSecretId } from "./id";
import { CONNECTION_URL_PASSWORD_RE, CREDENTIAL_PATTERNS, SECRET_ENV_PATTERNS } from "./patterns";

export interface DetectedSecretSpan {
	readonly start: number;
	readonly end: number;
	readonly value: string;
	readonly kind: "pattern" | "url-password" | "env-assignment" | "high-entropy";
	readonly label: string;
	readonly suggestedName?: string;
}

const PATTERNS = CREDENTIAL_PATTERNS.map(pattern => ({
	name: pattern.name,
	regex: new RegExp(pattern.source, `${pattern.flags ?? ""}g`),
	suggestedName: normalizeSecretId(
		pattern.name.replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2").replace(/([a-z0-9])([A-Z])/g, "$1-$2"),
	),
}));
const URL_PASSWORD_RE = new RegExp(CONNECTION_URL_PASSWORD_RE.source.slice(1), "dgi");
const ENV_ASSIGNMENT_RE =
	/(?:^|[\s;,])(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(?:"([^"\n]{8,})"|'([^'\n]{8,})'|([^\s"'`;#]{8,}))/dg;
const PLACEHOLDER_RE = /^\$\$[\s\S]*\$\$$/;
const ENV_REFERENCE_RE = /^\$(?:[a-z_]\w*|\{[a-z_]\w*\})$/i;
const DUMMY_VALUE_RE = /^(?:change[-_ ]?me|your[-_ ](?:api[-_ ]?key|token|password)|replace[-_ ]?me|<[^>]*>|(.)\1*)$/iu;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NON_SECRET_TOKEN_RE = /^(?:@s:|[a-z][a-z0-9+.-]*:\/\/|\.{1,2}\/|~\/|[a-z]:[\\/]|[a-z_]\w*=(?=[^=]))/i;
const EMAIL_RE = /^[^@]+@[^@]+\.[^@]+$/;
const PATH_SEGMENTS_RE = /[^/\\]+[/\\][^/\\]+/;
/** Content digest labels must identify the algorithm and its exact hex length. */
const LABELLED_DIGEST_RE =
	/^(?:md5:[a-f0-9]{32}|sha1:[a-f0-9]{40}|sha256:[a-f0-9]{64}|sha384:[a-f0-9]{96}|sha512:[a-f0-9]{128})$/i;
/** A DNS name with a port, including an optional root dot. */
const HOST_PORT_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?\.?:\d{1,5}$/i;
/** SRI hashes have algorithm-specific encoded lengths and padding. */
const INTEGRITY_RE =
	/^(?:sha1-[A-Za-z0-9+/]{27}=?|sha256-[A-Za-z0-9+/]{43}=?|sha384-[A-Za-z0-9+/]{64}|sha512-[A-Za-z0-9+/]{86}(?:==)?)$/;
/**
 * One `-`/`_`/`.`/`::`-delimited part of an identifier, slug, or file stem: a lowercase or UPPERCASE word or a
 * mixed-case word of 4+ letters, each optionally ending in a number; a number; or a tag like 1080p.
 * Short mixed-case groups and digits between letters stay suspicious: grouped recovery codes and generated keys use that shape.
 */
const NAME_SEGMENT_RE = /^(?:(?:[a-z]+|[A-Z]+|[a-zA-Z]{4,})\d*|\d+|\d{3,4}[a-zA-Z])$/;
// A readable name has at least one part with lowercase words in it.
const NAME_WORD_RE = /[a-z]{3}/;
const NAME_SEPARATOR_RE = /[-_.]+|::/;
// A suffix can support a filename match, but does not make an opaque stem readable.
const FILE_EXTENSION_RE = /\.(?:[a-z][a-z0-9]{0,4}|[A-Z][A-Z0-9]{0,4})$/;
const PRIORITY = { pattern: 0, "url-password": 1, "env-assignment": 2, "high-entropy": 3 } as const;
// Generated credentials are printable ASCII; this also rejects whitespace and unspaced non-Latin prose.
const TOKEN_CHARS_RE = /^[\x21-\x7e]+$/;

/** Find likely secrets in pasted text, without consulting the environment or mutating any store. */
export function detectPastedSecrets(text: string): DetectedSecretSpan[] {
	const spans: DetectedSecretSpan[] = [];
	for (const { name, regex, suggestedName } of PATTERNS) {
		for (const match of text.matchAll(regex)) {
			const value = match[0];
			spans.push({
				start: match.index,
				end: match.index + value.length,
				value,
				kind: "pattern",
				label: name,
				suggestedName,
			});
		}
	}
	for (const match of text.matchAll(URL_PASSWORD_RE)) {
		const value = match[1];
		if (value.length < 8) continue;
		const [start, end] = match.indices![1]!;
		const scheme = match[0].slice(0, match[0].indexOf(":"));
		spans.push({
			start,
			end,
			value,
			kind: "url-password",
			label: "URL password",
			suggestedName: normalizeSecretId(`${scheme}-password`),
		});
	}
	for (const match of text.matchAll(ENV_ASSIGNMENT_RE)) {
		const key = match[1];
		if (!SECRET_ENV_PATTERNS.test(key)) continue;
		const group = match[2] !== undefined ? 2 : match[3] !== undefined ? 3 : 4;
		const value = match[group];
		if (PLACEHOLDER_RE.test(value) || ENV_REFERENCE_RE.test(value) || DUMMY_VALUE_RE.test(value)) continue;
		const [start, end] = match.indices![group]!;
		spans.push({
			start,
			end,
			value,
			kind: "env-assignment",
			label: "Environment assignment",
			suggestedName: normalizeSecretId(key),
		});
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
		HOST_PORT_RE.test(value) ||
		SEMVER_RE.test(value) ||
		INTEGRITY_RE.test(value) ||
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
