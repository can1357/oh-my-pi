/** Fenced and XML regions that `/shake` can replace with recovery placeholders. */
import { parseSpillUrl, spillUrl } from "./spill-url";

// Match prompt formatting: XML tags start at column zero and use lowercase names.
const OPENING_XML = /^<([a-z_-]+)(?:\s+[^>]*)?>$/;
const CLOSING_XML = /^<\/([a-z_-]+)>$/;
const PLACEHOLDER = /\[shaken ~\d+ tokens(?: — recover: ([^\s]+) \(region [1-9]\d*\))?\](?=\r?\n|$)/y;
const WHOLE_PLACEHOLDER = /^\[shaken ~(\d+) tokens(?: — recover: ([^\s]+) \(region [1-9]\d*\))?\]$/;
const COMPACT_FOOTER =
	/\[… \d+ lines? compacted \(~\d+ tokens\)(?: — recover: ([^\s]+) \(region [1-9]\d*\))?\](?=\r?\n|$)/;
const WHOLE_COMPACT_FOOTER =
	/\[… (\d+) (line|lines) compacted \(~(\d+) tokens\)(?: — recover: ([^\s]+) \(region [1-9]\d*\))?\]$/;
const SIGNAL_LINE =
	/(?:^|\s)(?:error|fail(?:ed|ure)?|panic|exception|traceback|assertion|warn(?:ing)?)\b|^(?:@@\s|---\s|\+\+\+\s|#{1,3}\s|(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|const|enum)\s|(?:pub\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl|mod)\s|(?:async\s+)?def\s)/i;
const DEFAULT_COMPACT_MAX_LINES = 20;
const DEFAULT_COMPACT_HEAD_LINES = 6;
const DEFAULT_COMPACT_TAIL_LINES = 4;
const DEFAULT_COMPACT_MAX_LINE_CHARS = 240;
/** Default minimum tokens for a prose block to be considered during Stage 4 deep trim. */
export const DEFAULT_PROSE_MIN_TOKENS = 600;

/** Find complete, outermost blocks; spans include delimiter lines but not the final newline. */
export function shakeBlockRanges(text: string): Array<{ start: number; end: number }> {
	const ranges: Array<{ start: number; end: number }> = [];
	let fenceStart = -1;
	const tagStack: string[] = [];
	let xmlStart = -1;
	let lineStart = 0;
	for (let i = 0; i <= text.length; i++) {
		if (i !== text.length && text[i] !== "\n") continue;
		const line = text.slice(lineStart, i);
		const trimmedStart = line.trimStart();
		if (trimmedStart.startsWith("```") || trimmedStart.startsWith("~~~")) {
			if (fenceStart < 0) {
				fenceStart = lineStart;
			} else {
				ranges.push({ start: fenceStart, end: i });
				fenceStart = -1;
			}
		} else if (fenceStart < 0) {
			const open = line.length === trimmedStart.length ? OPENING_XML.exec(line) : null;
			if (open) {
				if (tagStack.length === 0) xmlStart = lineStart;
				tagStack.push(open[1]);
			} else {
				const close = CLOSING_XML.exec(trimmedStart);
				if (close && tagStack.at(-1) === close[1]) {
					tagStack.pop();
					if (tagStack.length === 0) ranges.push({ start: xmlStart, end: i });
				}
			}
		}
		lineStart = i + 1;
	}
	if (ranges.length <= 1) return ranges;
	// Completed XML spans can contain fences or nested XML. Keep only the outer span.
	ranges.sort((a, b) => a.start - b.start);
	let kept = 1;
	for (let i = 1; i < ranges.length; i++) {
		if (ranges[i].start >= ranges[kept - 1].end) ranges[kept++] = ranges[i];
	}
	ranges.length = kept;
	return ranges;
}

/** Render the replacement for one elided region, optionally linking its saved original. */
export function shakePlaceholder(tokens: number, regionNumber: number, artifactId: string | undefined): string {
	return artifactId
		? `[shaken ~${tokens} tokens — recover: ${spillUrl(artifactId)} (region ${regionNumber})]`
		: `[shaken ~${tokens} tokens]`;
}

/** Render the footer for one structurally compacted shake region, optionally linking its saved original. */
export function shakeCompactFooter(
	omittedLines: number,
	originalTokens: number,
	regionNumber: number,
	artifactId: string | undefined,
): string {
	const lineLabel = omittedLines === 1 ? "line" : "lines";
	return artifactId
		? `[… ${omittedLines} ${lineLabel} compacted (~${originalTokens} tokens) — recover: ${spillUrl(artifactId)} (region ${regionNumber})]`
		: `[… ${omittedLines} ${lineLabel} compacted (~${originalTokens} tokens)]`;
}

/** Options for {@link compactShakeText}. */
export interface CompactShakeTextOptions {
	footer: string | ((omittedLines: number) => string);
	maxLines?: number;
	headLines?: number;
	tailLines?: number;
	maxLineChars?: number;
}

function clampLine(line: string, maxChars: number): string {
	return line.length <= maxChars ? line : `${line.slice(0, maxChars - 1)}…`;
}

/**
 * Structurally compact a heavy tool result or fenced/XML block into a dense digest.
 *
 * Preserves head context, tail outcome, and high-signal structural anchor lines
 * (errors, diff headers, headings, top-level declarations) in original order,
 * capped to `maxLines`. Returns `undefined` when the output is not meaningfully
 * shorter than the original (caller should keep verbatim or fully elide).
 */
export function compactShakeText(text: string, options: CompactShakeTextOptions): string | undefined {
	const maxLines = Math.max(4, options.maxLines ?? DEFAULT_COMPACT_MAX_LINES);
	const headLines = Math.min(options.headLines ?? DEFAULT_COMPACT_HEAD_LINES, Math.floor(maxLines / 2));
	const tailLines = Math.min(options.tailLines ?? DEFAULT_COMPACT_TAIL_LINES, Math.floor(maxLines / 3));
	const maxLineChars = Math.max(60, options.maxLineChars ?? DEFAULT_COMPACT_MAX_LINE_CHARS);

	const rawLines = text.split("\n");
	const totalLines = rawLines.length;
	const budgetForMiddle = Math.max(0, maxLines - headLines - tailLines);

	const renderFooter = (omitted: number) =>
		typeof options.footer === "function" ? options.footer(omitted) : options.footer;

	// Single-line or very few lines: only worth compacting when a single line is massive.
	if (totalLines <= headLines + tailLines + 2) {
		if (text.length < maxLineChars * 3) return undefined;
		const shortened = rawLines.map(line => clampLine(line, maxLineChars)).join("\n");
		const candidate = `${shortened}\n${renderFooter(0)}`;
		return candidate.length < text.length * 0.6 ? candidate : undefined;
	}

	const keep = new Set<number>();
	for (let i = 0; i < headLines && i < totalLines; i++) keep.add(i);
	for (let i = Math.max(headLines, totalLines - tailLines); i < totalLines; i++) keep.add(i);

	if (budgetForMiddle > 0) {
		const signalIndices: number[] = [];
		const midStart = headLines;
		const midEnd = totalLines - tailLines;
		for (let i = midStart; i < midEnd; i++) {
			const trimmed = rawLines[i].trim();
			if (trimmed.length === 0) continue;
			if (SIGNAL_LINE.test(trimmed)) signalIndices.push(i);
		}
		if (signalIndices.length <= budgetForMiddle) {
			for (const idx of signalIndices) keep.add(idx);
		} else {
			// Sample evenly across structural signals so both early and late sections stay represented.
			for (let k = 0; k < budgetForMiddle; k++) {
				const idx = signalIndices[Math.floor((k * signalIndices.length) / budgetForMiddle)];
				keep.add(idx);
			}
		}
	}

	const keptSorted = [...keep].sort((a, b) => a - b);
	const out: string[] = [];
	let prev = -1;
	for (const idx of keptSorted) {
		const skipped = idx - prev - 1;
		if (skipped > 0) out.push(`… [${skipped} ${skipped === 1 ? "line" : "lines"} omitted]`);
		out.push(clampLine(rawLines[idx], maxLineChars));
		prev = idx;
	}
	const omittedTotal = Math.max(0, totalLines - keptSorted.length);
	if (omittedTotal === 0) {
		const joined = out.join("\n");
		const candidate = `${joined}\n${renderFooter(0)}`;
		return candidate.length < text.length * 0.6 ? candidate : undefined;
	}
	out.push(renderFooter(omittedTotal));
	const candidate = out.join("\n");
	return candidate.length < text.length * 0.6 ? candidate : undefined;
}

function isValidSpillUrl(url: string | undefined): boolean {
	if (url === undefined) return true;
	const id = parseSpillUrl(url);
	return id !== undefined && url === spillUrl(id);
}

function matchesShakenBlocks(original: string, candidate: string): boolean {
	let start = 0;
	let offset = 0;
	const ranges = shakeBlockRanges(original);
	for (let i = 0; i < ranges.length; i++) {
		const range = ranges[i];
		if (!candidate.startsWith(original.slice(start, range.start), offset)) return false;
		offset += range.start - start;
		const block = original.slice(range.start, range.end);
		if (candidate.startsWith(block, offset)) {
			offset += block.length;
		} else {
			PLACEHOLDER.lastIndex = offset;
			const match = PLACEHOLDER.exec(candidate);
			if (match) {
				if (!isValidSpillUrl(match[1])) return false;
				offset += match[0].length;
			} else {
				const nextLiteral =
					i + 1 < ranges.length ? original.slice(range.end, ranges[i + 1].start) : original.slice(range.end);
				const footerMatch = COMPACT_FOOTER.exec(candidate.slice(offset));
				if (!footerMatch) return false;
				if (!isValidSpillUrl(footerMatch[1])) return false;
				const endOfCompact = offset + footerMatch.index + footerMatch[0].length;
				if (!candidate.startsWith(nextLiteral, endOfCompact)) return false;
				offset = endOfCompact;
			}
		}
		start = range.end;
	}
	return candidate.length - offset === original.length - start && candidate.startsWith(original.slice(start), offset);
}

function matchesWholeProseShake(original: string, candidate: string): boolean {
	const placeholderMatch = WHOLE_PLACEHOLDER.exec(candidate);
	if (placeholderMatch) {
		const claimedTokens = Number(placeholderMatch[1]);
		if (claimedTokens < DEFAULT_PROSE_MIN_TOKENS || !isValidSpillUrl(placeholderMatch[2])) return false;
		return Buffer.byteLength(original, "utf8") >= claimedTokens;
	}
	const footerMatch = WHOLE_COMPACT_FOOTER.exec(candidate);
	if (!footerMatch || footerMatch.index === 0 || candidate[footerMatch.index - 1] !== "\n") return false;
	const omittedLines = Number(footerMatch[1]);
	if (footerMatch[2] !== (omittedLines === 1 ? "line" : "lines")) return false;
	const originalTokens = Number(footerMatch[3]);
	if (originalTokens < 1 || !isValidSpillUrl(footerMatch[4])) return false;
	if (Buffer.byteLength(original, "utf8") < originalTokens) return false;
	let expectedOmitted = -1;
	const expected = compactShakeText(original, {
		footer: omitted => {
			expectedOmitted = omitted;
			return footerMatch[0];
		},
	});
	return expected === candidate && expectedOmitted === omittedLines;
}

/**
 * Match unchanged text or in-place shake replacements of whole eligible blocks or Stage 4a prose, never surrounding edits.
 * Prose compaction is verified directly against `original`, so consecutive shakes with no committed turn between them
 * (for example, compacting a block first and then compacting the whole prose block) fail closed and return `false`.
 */
export function matchesShakenText(original: string, candidate: string): boolean {
	if (original === candidate) return true;
	if (!candidate.includes("[shaken ~") && !candidate.includes("compacted (~")) return false;
	return matchesShakenBlocks(original, candidate) || matchesWholeProseShake(original, candidate);
}
