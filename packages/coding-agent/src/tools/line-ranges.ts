import { ToolError } from "./tool-errors";

/** Inclusive line range of one selector segment (`50-100`, `301-`, `50+10`); `endLine` undefined is open-ended. */
export interface LineRange {
	startLine: number;
	endLine: number | undefined;
}

/** Shared line-range grammar for selector recognition and parsing. */
export const LINE_RANGE_CHUNK_SOURCE = String.raw`L?(\d+)(?:(\.\.|[-+])L?(\d+)?)?`;

const LINE_RANGE_CHUNK_RE = new RegExp(`^${LINE_RANGE_CHUNK_SOURCE}$`, "i");

/** Parse one `N`, `N-` (onward), `N-M`, `N+K`, or `..`-aliased (`N..M`, `N..`) chunk; throws on invalid bounds. */
export function parseLineRangeChunk(sel: string): LineRange | null {
	const lineMatch = LINE_RANGE_CHUNK_RE.exec(sel);
	if (!lineMatch) return null;
	const startLine = Number.parseInt(lineMatch[1]!, 10);
	if (startLine < 1) throw new ToolError("Line selector 0 is invalid; lines are 1-indexed. Use :1.");
	const sep = lineMatch[2];
	const rhs = lineMatch[3] ? Number.parseInt(lineMatch[3], 10) : undefined;
	if (sep === undefined) return { startLine, endLine: startLine };
	if (sep === "+") {
		if (rhs === undefined || rhs < 1) {
			throw new ToolError(`Invalid range ${startLine}+${rhs ?? 0}: count must be >= 1.`);
		}
		return { startLine, endLine: startLine + rhs - 1 };
	}
	// `-` or its forgiving alias `..`; without an end it reads onward.
	if (rhs !== undefined && rhs < startLine) {
		throw new ToolError(`Invalid range ${startLine}-${rhs}: end must be >= start.`);
	}
	return { startLine, endLine: rhs };
}

/** Parse a comma-separated list of line ranges (`5-16,960-973`, `19,59`), sorted and merged ({@link mergeLineRanges}). */
export function parseLineRanges(sel: string): [LineRange, ...LineRange[]] | null {
	const parsed: LineRange[] = [];
	for (const chunk of sel.split(",")) {
		const range = parseLineRangeChunk(chunk);
		if (!range) return null;
		parsed.push(range);
	}
	return mergeLineRanges(parsed);
}

/** Sort non-empty `ranges` by start and merge overlapping or touching ones; an open end absorbs every later one. */
export function mergeLineRanges(ranges: readonly LineRange[]): [LineRange, ...LineRange[]] {
	const [first, ...rest] = [...ranges].sort((a, b) => a.startLine - b.startLine);
	const merged: [LineRange, ...LineRange[]] = [first];
	for (const current of rest) {
		const last = merged[merged.length - 1];
		if (last.endLine === undefined) break;
		if (current.startLine > last.endLine + 1) merged.push(current);
		else if (current.endLine === undefined || current.endLine > last.endLine) {
			merged[merged.length - 1] = { startLine: last.startLine, endLine: current.endLine };
		}
	}
	return merged;
}

/**
 * Line ranges of a read selector that may also carry a display mode (`raw`, `conflicts`), alone or compounded
 * (`raw:50-100`); `undefined` when it names none. Content search filters by the ranges and ignores the modes.
 */
export function selectorLineRanges(sel: string | undefined): [LineRange, ...LineRange[]] | undefined {
	if (!sel) return undefined;
	for (const chunk of sel.split(":")) {
		const lower = chunk.toLowerCase();
		if (lower === "raw" || lower === "conflicts") continue;
		const ranges = parseLineRanges(chunk);
		if (ranges) return ranges;
	}
	return undefined;
}
