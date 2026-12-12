import { formatHashlineHeader, stripHashlinePrefixes } from "./hashline-format";
import { normalizeToLF } from "../edit/normalize";
import { getEditStore } from "../edit/store";
import { resolveFileDisplayMode } from "../utils/file-display-mode";
import type { ToolSession } from "./index";
import { formatPathRelativeToCwd } from "./path-utils";

const LOOSE_HASHLINE_HEADER_RE = /^\s*\[[^#\r\n]+#[^ \t\r\n]*\]\s*$/;
/**
 * The first non-empty row, past leading whitespace (JS `\s` plus U+0085, a superset of the native `\s`/`trim`),
 * starts with a character no hashline prefix, file header, loose header or read metadata row can start with.
 * Native stripping only fires when every row is prefixed, so such content cannot change.
 */
const PLAIN_FIRST_ROW_RE = /^\n*(?:[^\S\n]|\u0085)*[^\s\u0085[>+*\-.…\p{Nd}]/u;

/** Stripped `lines` joined, or `undefined` when unchanged; rows are compared first so plain content is never re-joined. */
function joinStrippedLines(lines: string[], text?: string): string | undefined {
	const cleaned = stripHashlinePrefixes(lines);
	if (cleaned.length === lines.length && cleaned.every((line, index) => line === lines[index])) return undefined;
	const cleanedText = cleaned.join("\n");
	return cleanedText === (text ?? lines.join("\n")) ? undefined : cleanedText;
}

/** A read/search row prefix (`12:`, `12|`, `+12:`, `>>12:`) and the text after it. */
const NUMBERED_ROW_RE = /^\s*(?:(?:>>>|>>)\s*)?(?:[+*-]\s*)?(\d+)[:|](.*)$/;

/**
 * Whether numbered rows are copied display prefixes rather than content (a TSV index column, `000:` rows): the
 * payload carries a `[path#TAG]` header, or two of its rows (its only one) repeat that line of the target's snapshot.
 */
function prefixesEvidenced(session: ToolSession, lines: string[], absolutePath: string | undefined): boolean {
	if (lines.some(line => LOOSE_HASHLINE_HEADER_RE.test(line))) return true;
	if (!absolutePath) return false;
	const head = getEditStore(session).headText(absolutePath);
	if (head === null) return false;
	const source = head.split("\n");
	let numbered = 0;
	let matched = 0;
	for (const line of lines) {
		const row = NUMBERED_ROW_RE.exec(line);
		if (!row) continue;
		numbered++;
		if (source[Number(row[1]) - 1] === row[2]) matched++;
	}
	return matched > 0 && matched >= Math.min(2, numbered);
}

/** What a whole-file write checks before it strips numbered rows; `targetPath` is the file written, when known. */
export interface WriteStripEvidence {
	targetPath: string | undefined;
}

/**
 * Strip copied hashline headers and `LINE:` prefixes from write content in hashline mode. With `evidence`, numbered
 * content is kept unless {@link prefixesEvidenced}; without it (conflict:// regions) every copied prefix goes.
 */
export function stripWriteContent(
	session: ToolSession,
	content: string,
	evidence?: WriteStripEvidence,
): { text: string; stripped: boolean } {
	const unchanged = { text: content, stripped: false };
	// Lone surrogates still take the native path: its UTF-8 round trip rewrites them.
	if (!resolveFileDisplayMode(session).hashLines || (PLAIN_FIRST_ROW_RE.test(content) && content.isWellFormed())) {
		return unchanged;
	}
	const lines = content.split("\n");
	const cleanedText = joinStrippedLines(lines, content);
	if (cleanedText !== undefined) {
		return evidence === undefined || prefixesEvidenced(session, lines, evidence.targetPath)
			? { text: cleanedText, stripped: true }
			: unchanged;
	}
	const headerIndex = lines.findIndex(line => line.trim().length > 0);
	if (headerIndex === -1 || !LOOSE_HASHLINE_HEADER_RE.test(lines[headerIndex])) return unchanged;
	const cleanedWithoutHeader = joinStrippedLines(lines.toSpliced(headerIndex, 1));
	return cleanedWithoutHeader === undefined ? unchanged : { text: cleanedWithoutHeader, stripped: true };
}

/**
 * Snapshot freshly written `content` and return its `[displayPath#TAG]` header; `undefined` outside hashline mode.
 * Seen-line provenance is EMPTY: the model authored every line, so a later partial read does not narrow the tag.
 */
export function maybeWriteSnapshotHeader(
	session: ToolSession,
	absolutePath: string,
	content: string,
	displayPath = formatPathRelativeToCwd(absolutePath, session.cwd),
): string | undefined {
	if (!resolveFileDisplayMode(session).hashLines) return undefined;
	return formatHashlineHeader(
		displayPath,
		getEditStore(session).recordSnapshot(absolutePath, normalizeToLF(content), []),
	);
}
