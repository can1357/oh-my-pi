import { type LineRange, mergeLineRanges, parseLineRanges } from "./line-ranges";
import { parseTailCount } from "./path-utils";
import { ToolError } from "./tool-errors";

/** Parsed representation of a path-embedded selector. */
export type ParsedSelector =
	| { kind: "none" }
	| { kind: "raw" }
	| { kind: "conflicts" }
	| { kind: "image" }
	| { kind: "lines"; ranges: [LineRange, ...LineRange[]]; raw?: boolean }
	/** `:-N`, the last N lines; `ranges` holds the other chunks of a mixed list (`:1-12,-15`). */
	| { kind: "tail"; count: number; ranges?: [LineRange, ...LineRange[]]; raw?: boolean };

/** A selector with absolute bounds, so a tail cannot silently read from the head; see {@link resolveTailSelector}. */
export type ResolvedSelector = Exclude<ParsedSelector, { kind: "tail" }>;

/** Whether the selector requested verbatim/raw output (alone or combined with a range). */
export function isRawSelector(parsed: ParsedSelector): boolean {
	return parsed.kind === "raw" || ((parsed.kind === "lines" || parsed.kind === "tail") && parsed.raw === true);
}

/** Whether the selector requested multiple line ranges. */
export function isMultiRange(parsed: ParsedSelector): boolean {
	return (
		(parsed.kind === "lines" && parsed.ranges.length > 1) || (parsed.kind === "tail" && parsed.ranges !== undefined)
	);
}

/**
 * Pin a `:-N` tail selector to absolute lines against a source of `totalLines` lines; other selectors pass
 * through. The last N lines become one inclusive range clamped to the source, so downstream slicing behaves
 * exactly as for an explicit `:N-M`; ranges listed with the tail join it, merged where they overlap or touch.
 */
export function resolveTailSelector(parsed: ParsedSelector, totalLines: number): ResolvedSelector {
	if (parsed.kind !== "tail") return parsed;
	const startLine = Math.max(1, totalLines - parsed.count + 1);
	const tail = { startLine, endLine: Math.max(startLine, totalLines) };
	return { kind: "lines", ranges: mergeLineRanges([...(parsed.ranges ?? []), tail]), raw: parsed.raw };
}

/** Bare selector keywords and the selector each one names. */
const KEYWORD_SELECTORS: Record<string, ParsedSelector> = {
	raw: { kind: "raw" },
	conflicts: { kind: "conflicts" },
	img: { kind: "image" },
};

function selectorChunkLooksReadLike(chunk: string): boolean {
	return (
		Object.hasOwn(KEYWORD_SELECTORS, chunk.toLowerCase()) ||
		/^-\d+(?:[-+]\d+)?$/.test(chunk) ||
		parseLineRanges(chunk) !== null
	);
}

/** Parse a bare (non-compound) chunk as a line-range list, a tail count, or a list mixing both. */
function parseRangeOrTail(chunk: string, raw: boolean): ParsedSelector | null {
	const ranges = parseLineRanges(chunk);
	if (ranges) return { kind: "lines", ranges, ...(raw && { raw }) };
	// A list with tails (`1-12,-15`, `-15`) keeps the longest tail.
	let count = 0;
	const listed: string[] = [];
	for (const part of chunk.split(",")) {
		const partCount = parseTailCount(part);
		if (partCount !== null) count = Math.max(count, partCount);
		else listed.push(part);
	}
	if (count === 0) return null;
	const listedRanges = listed.length > 0 ? parseLineRanges(listed.join(",")) : undefined;
	if (listedRanges === null) return null;
	return { kind: "tail", count, ...(listedRanges && { ranges: listedRanges }), ...(raw && { raw }) };
}

export function parseSel(sel: string | undefined): ParsedSelector {
	if (!sel) return { kind: "none" };
	if (!sel.includes(":")) {
		const keyword = sel.toLowerCase();
		if (Object.hasOwn(KEYWORD_SELECTORS, keyword)) return { ...KEYWORD_SELECTORS[keyword]! };
		// Unrecognized selectors fall through; sqlite/archive/url readers consume their own colon syntax.
		return parseRangeOrTail(sel, false) ?? { kind: "none" };
	}
	// Compound selector: `1-50:raw`, `raw:1-50`, or `raw:-60` — one range list or tail plus the literal `raw`.
	// Other selector-like compounds are invalid rather than "none", or `read` would silently widen a
	// malformed selector like `local://5.log:conflicts:1-1` while `grep` rejects it.
	const chunks = sel.split(":");
	if (chunks.length === 2) {
		const [a, b] = chunks as [string, string];
		const rangeChunk = a.toLowerCase() === "raw" ? b : b.toLowerCase() === "raw" ? a : null;
		const parsed = rangeChunk === null ? null : parseRangeOrTail(rangeChunk, true);
		if (parsed) return parsed;
	}
	if (chunks.every(selectorChunkLooksReadLike)) {
		throw new ToolError(
			`Invalid selector ':${sel}'. Use :N, :N-M, :N+K, :N- (open-ended), :-N (last N lines), a comma-separated list of ranges, :raw, :img for SVG rendering, or a range combined with raw (e.g. :raw:50-100).`,
		);
	}
	// Unrecognized compound — fall through (sqlite/archive/url consume their own colon syntax).
	return { kind: "none" };
}

/** Parse `parseSel` without throwing on malformed bounds (e.g. `0`, `10-5`), returning `{ kind: "none" }`. */
export function parseSelSafe(sel: string | undefined): ParsedSelector {
	if (!sel) return { kind: "none" };
	try {
		return parseSel(sel);
	} catch {
		return { kind: "none" };
	}
}

/** Offset/limit of a selector's FIRST range for internal pagination; multi-range callers branch on `isMultiRange` first. */
export function selToOffsetLimit(parsed: ResolvedSelector): { offset?: number; limit?: number } {
	if (parsed.kind !== "lines") return {};
	const { startLine, endLine } = parsed.ranges[0];
	return { offset: startLine, limit: endLine !== undefined ? endLine - startLine + 1 : undefined };
}
