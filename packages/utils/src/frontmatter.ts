import { truncate } from "./format";
import * as logger from "./logger";

function stripLeadingHtmlComments(content: string): string {
	const leading = /^(?:(?:\s*<!--[\s\S]*?-->)+)/.exec(content);
	if (!leading) return content;
	const rest = content.slice(leading[0].length);
	// Only repair a comment that precedes frontmatter; leave a plain document
	// (and every body) byte-identical so HTML comments inside it survive.
	return /^\s*---/.test(rest) ? rest.replace(/^\s+/, "") : content;
}

/** Convert kebab-case to camelCase (e.g. "thinking-level" -> "thinkingLevel") */
function kebabToCamel(key: string): string {
	if (!key.includes("-")) return key;
	return key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

/**
 * Recursively normalize object keys from kebab-case to camelCase — the
 * representation convention for frontmatter consumed inside this codebase.
 * Exported for loaders that parse with `rawKeys: true` to validate exact
 * spec-defined keys, then normalize for storage.
 */
export function normalizeFrontmatterKeys<T>(obj: T): T {
	if (obj === null || typeof obj !== "object") return obj;
	if (Array.isArray(obj)) {
		let changed = false;
		// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
		const out: unknown[] = new Array(obj.length);
		for (let i = 0; i < obj.length; i++) {
			const v = obj[i];
			const nv = normalizeFrontmatterKeys(v);
			out[i] = nv;
			if (nv !== v) changed = true;
		}
		return (changed ? (out as unknown) : obj) as T;
	}
	let changed = false;
	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
		const nk = key.includes("-") ? kebabToCamel(key) : key;
		const nv = normalizeFrontmatterKeys(value);
		result[nk] = nv;
		if (nk !== key || nv !== value) changed = true;
	}
	return (changed ? result : obj) as T;
}

const PLAIN_SCALAR_KEY_VALUE = /^(\s*[A-Za-z_][\w-]*:\s+)(\S.*?)(\s*)$/;
const FLOW_OR_EXPLICIT_VALUE_START = new Set(['"', "'", "[", "{", "|", ">", "!", "&", "*", "#"]);

function quoteAmbiguousPlainScalars(metadata: string): string | undefined {
	let changed = false;
	const lines = metadata.split("\n").map(line => {
		const match = line.match(PLAIN_SCALAR_KEY_VALUE);
		if (!match) return line;
		const [, prefix, rawValue, suffix] = match;
		const value = rawValue.trimEnd();
		if (!value.includes(": ")) return line;
		if (FLOW_OR_EXPLICIT_VALUE_START.has(value[0])) return line;
		changed = true;
		return `${prefix}${JSON.stringify(value)}${suffix}`;
	});
	return changed ? lines.join("\n") : undefined;
}

function parseYamlRecord(metadata: string, repairTabs: boolean): Record<string, unknown> | null {
	const loaded = Bun.YAML.parse(repairTabs ? metadata.replaceAll("\t", "  ") : metadata);
	if (loaded === null || loaded === undefined) return null;
	if (typeof loaded !== "object" || Array.isArray(loaded)) return null;
	return loaded as Record<string, unknown>;
}

/** A parse failure that keeps its source; `toString` adds the source and the cause's stack, so loaders can log one detailed report. */
export class SourceParseError extends Error {
	constructor(
		message: string,
		error: Error,
		readonly source?: unknown,
	) {
		super(message, { cause: error });
	}

	override toString(): string {
		// Format the error with stack and detail, including the error message, stack, and source if present
		const details: string[] = [this.message];
		if (this.source !== undefined) {
			details.push(`Source: ${JSON.stringify(this.source)}`);
		}
		if (this.cause && typeof this.cause === "object" && "stack" in this.cause && this.cause.stack) {
			details.push(`Stack:\n${this.cause.stack}`);
		} else if (this.stack) {
			details.push(`Stack:\n${this.stack}`);
		}
		return details.join("\n\n");
	}
}

export class FrontmatterError extends SourceParseError {
	constructor(error: Error, source?: unknown) {
		super(`Failed to parse YAML frontmatter (${source}): ${error.message}`, error, source);
		this.name = "FrontmatterError";
	}
}

export interface FrontmatterOptions {
	/** Source of the content (alias: source) */
	location?: unknown;
	/** Source of the content (alias for location) */
	source?: unknown;
	/** Fallback frontmatter values */
	fallback?: Record<string, unknown>;
	/**
	 * Convert CRLF and CR line endings in the returned body to LF. Default `true`.
	 * `false` keeps the body's own endings; the metadata is parsed with LF either way.
	 */
	normalize?: boolean;
	/** Level of error handling */
	level?: "off" | "warn" | "fatal";
	/**
	 * Attempt lenient recovery of near-miss input before failing: quote
	 * ambiguous plain scalars, replace tabs with spaces, and strip leading HTML
	 * comments ahead of the opening delimiter (also with `normalize: false`). Default `true`. Spec-conformant
	 * loaders set `false` so malformed input is rejected instead of silently
	 * repaired (CRLF newline normalization still applies).
	 */
	repair?: boolean;
	/**
	 * Preserve frontmatter keys verbatim instead of normalizing kebab-case to
	 * camelCase. Default `false`. Strict spec loaders use this so a standard
	 * key (e.g. `allowed-tools`) is never aliased with its camelCase form.
	 */
	rawKeys?: boolean;
	/**
	 * Accept only whole-line `---` delimiters (trailing spaces allowed). Default
	 * `false`, which matches delimiters by prefix. Callers that strip a block
	 * destructively set it so a Markdown rule such as `----` is never read as
	 * a delimiter.
	 */
	strictDelimiters?: boolean;
}

interface FrontmatterBlock {
	metadataStart: number;
	metadataEnd: number;
	bodyStart: number;
}

// Either newline character, so content that keeps its CRLF or CR endings closes too.
const CLOSING_DELIMITER = /[\r\n]---/g;

/** Delimiters matched by prefix: `---` opens the content and the first line starting with `---` closes it. */
function findFrontmatterBlock(content: string): FrontmatterBlock | undefined {
	if (!content.startsWith("---")) return undefined;
	CLOSING_DELIMITER.lastIndex = 3;
	const closing = CLOSING_DELIMITER.exec(content);
	if (!closing) return undefined;
	return { metadataStart: 4, metadataEnd: closing.index, bodyStart: closing.index + 4 };
}

const STRICT_OPENING_DELIMITER = /^---[ \t]*\r?\n/;
const STRICT_CLOSING_DELIMITER = /\r?\n---[ \t]*(?:\r?\n|$)/g;

/** Whole-line delimiters only, so a longer Markdown rule (`----`) or `---text` never counts. */
function findStrictFrontmatterBlock(content: string): FrontmatterBlock | undefined {
	const opening = STRICT_OPENING_DELIMITER.exec(content);
	if (!opening) return undefined;
	const metadataStart = opening[0].length;
	// Start at the opening line's own newline so an empty block (`---\n---`) still closes.
	STRICT_CLOSING_DELIMITER.lastIndex = metadataStart - (opening[0].endsWith("\r\n") ? 2 : 1);
	const closing = STRICT_CLOSING_DELIMITER.exec(content);
	if (!closing) return undefined;
	return {
		metadataStart,
		metadataEnd: Math.max(metadataStart, closing.index),
		bodyStart: closing.index + closing[0].length,
	};
}

/**
 * Parse YAML frontmatter from markdown content
 * Returns { frontmatter, body } where body has frontmatter stripped
 */
export function parseFrontmatter(
	content: string,
	options?: FrontmatterOptions,
): { frontmatter: Record<string, unknown>; body: string } {
	const {
		location,
		source,
		fallback,
		normalize = true,
		level = "warn",
		repair = true,
		rawKeys = false,
		strictDelimiters = false,
	} = options ?? {};
	const finalizeKeys = (fm: Record<string, unknown>): Record<string, unknown> =>
		rawKeys ? fm : normalizeFrontmatterKeys(fm);
	const loc = location ?? source;
	const frontmatter: Record<string, unknown> = { ...fallback };

	const newlineNormalized = normalize ? content.replace(/\r\n?/g, "\n") : content;
	const repairHtmlComments = repair;
	const normalized = repairHtmlComments ? stripLeadingHtmlComments(newlineNormalized) : newlineNormalized;
	const block = strictDelimiters ? findStrictFrontmatterBlock(normalized) : findFrontmatterBlock(normalized);
	if (!block) {
		return { frontmatter, body: normalized };
	}

	const metadataSlice = normalized.slice(block.metadataStart, block.metadataEnd);
	// The recovery paths below split on `\n`, so only the body may keep other endings.
	const rawMetadata = normalize ? metadataSlice : metadataSlice.replace(/\r\n?/g, "\n");
	const metadata = repairHtmlComments ? rawMetadata.replace(/<!--[\s\S]*?-->/g, "") : rawMetadata;
	const body = normalized.slice(block.bodyStart).trim();

	try {
		const loaded = parseYamlRecord(metadata, repair);
		return { frontmatter: finalizeKeys({ ...frontmatter, ...loaded }), body };
	} catch (error) {
		const quotedMetadata = repair ? quoteAmbiguousPlainScalars(metadata) : undefined;
		if (quotedMetadata) {
			try {
				const loaded = parseYamlRecord(quotedMetadata, true);
				return { frontmatter: finalizeKeys({ ...frontmatter, ...loaded }), body };
			} catch {
				// Fall through to the existing warning + simple key/value fallback.
			}
		}

		const err = new FrontmatterError(
			error instanceof Error ? error : new Error(`YAML: ${error}`),
			loc ?? `Inline '${truncate(content, 64)}'`,
		);
		if (level === "warn" || level === "fatal") {
			logger.warn("Failed to parse YAML frontmatter", { err: err.toString() });
		}
		if (level === "fatal") {
			throw err;
		}

		// Simple key: value fallback. Reparse each value on its own so one
		// malformed line (e.g. `scope: "text","thinking"`) can't leave sibling
		// values wrapped in literal quotes; values that don't parse as YAML fall
		// back to the raw trimmed string (issue #4796).
		for (const line of metadata.split("\n")) {
			const match = line.match(/^([\w-]+):\s*(.*)$/);
			if (!match) continue;
			const raw = match[2].trim();
			let value: unknown = raw;
			if (raw.length > 0) {
				try {
					const parsed = Bun.YAML.parse(raw);
					if (parsed !== null && typeof parsed !== "object") value = parsed;
					else if (Array.isArray(parsed)) value = parsed;
				} catch {
					// keep the raw string
				}
			}
			frontmatter[match[1]] = value;
		}

		return { frontmatter: finalizeKeys(frontmatter), body };
	}
}
