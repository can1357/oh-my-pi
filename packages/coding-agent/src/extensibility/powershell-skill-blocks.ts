export interface PowerShellSkillBlock {
	readonly start: number;
	readonly end: number;
	readonly command: string;
}

export const MAX_POWERSHELL_SKILL_BLOCKS = 64;
export const MAX_POWERSHELL_SKILL_SCAN_BYTES = 256 * 1024;

interface MarkdownRange {
	start: number;
	end: number;
}

interface FenceState {
	marker: "`" | "~";
	length: number;
	start: number;
	contentStart: number;
	synthetic: boolean;
}

interface FenceScan {
	ranges: MarkdownRange[];
	blocks: PowerShellSkillBlock[];
}

interface FenceLine {
	marker: "`" | "~";
	length: number;
	contentStart: number;
}

function utf8ByteLength(codePoint: number): number {
	if (codePoint <= 0x7f) return 1;
	if (codePoint <= 0x7ff) return 2;
	if (codePoint >= 0xd800 && codePoint <= 0xdfff) return 3;
	if (codePoint <= 0xffff) return 3;
	return 4;
}

function truncateToUtf8Bytes(text: string, maxBytes: number): string {
	let bytes = 0;
	let index = 0;
	while (index < text.length) {
		const codePoint = text.codePointAt(index) ?? 0;
		const size = utf8ByteLength(codePoint);
		if (bytes + size > maxBytes) break;
		bytes += size;
		index += codePoint > 0xffff ? 2 : 1;
	}
	return index === text.length ? text : text.slice(0, index);
}

function fenceAtLine(text: string, lineStart: number, lineEnd: number): FenceLine | undefined {
	let index = lineStart;
	let spaces = 0;
	while (index < lineEnd && text[index] === " ") {
		spaces += 1;
		if (spaces > 3) return undefined;
		index += 1;
	}
	const marker = text[index];
	if (marker !== "`" && marker !== "~") return undefined;
	let length = 0;
	while (index < lineEnd && text[index] === marker) {
		length += 1;
		index += 1;
	}
	if (length < 3) return undefined;
	return { marker, length, contentStart: index };
}

function blankFenceTail(text: string, start: number, end: number): boolean {
	for (let index = start; index < end; index += 1) {
		const character = text[index];
		if (character !== " " && character !== "\t") return false;
	}
	return true;
}

function syntheticFenceInfo(text: string, start: number, end: number): boolean {
	let index = start;
	while (index < end && (text[index] === " " || text[index] === "\t")) index += 1;
	if (text[index] !== "!") return false;
	index += 1;
	while (index < end && (text[index] === " " || text[index] === "\t")) index += 1;
	return index === end;
}

function scanFencedMarkdown(text: string): FenceScan {
	const ranges: MarkdownRange[] = [];
	const blocks: PowerShellSkillBlock[] = [];
	let fence: FenceState | undefined;
	let lineStart = 0;
	while (lineStart < text.length) {
		const newline = text.indexOf("\n", lineStart);
		const lineEnd = newline === -1 ? text.length : newline;
		const nextLineStart = newline === -1 ? text.length : newline + 1;
		const contentEnd = lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
		const candidate = fenceAtLine(text, lineStart, contentEnd);
		if (fence) {
			if (
				candidate?.marker === fence.marker &&
				candidate.length >= fence.length &&
				blankFenceTail(text, candidate.contentStart, contentEnd)
			) {
				const end = nextLineStart;
				ranges.push({ start: fence.start, end });
				if (fence.synthetic) {
					blocks.push({ start: fence.start, end, command: text.slice(fence.contentStart, lineStart) });
				}
				fence = undefined;
			}
		} else if (candidate) {
			fence = {
				marker: candidate.marker,
				length: candidate.length,
				start: lineStart,
				contentStart: nextLineStart,
				synthetic: candidate.marker === "`" && syntheticFenceInfo(text, candidate.contentStart, contentEnd),
			};
		}
		lineStart = nextLineStart;
	}
	if (fence) ranges.push({ start: fence.start, end: text.length });
	return { ranges, blocks };
}

function htmlCommentRanges(text: string): MarkdownRange[] {
	const ranges: MarkdownRange[] = [];
	let cursor = 0;
	while (cursor < text.length) {
		const start = text.indexOf("<!--", cursor);
		if (start === -1) break;
		const closeStart = text.indexOf("-->", start + 4);
		if (closeStart === -1) {
			ranges.push({ start, end: text.length });
			break;
		}
		const end = closeStart + 3;
		ranges.push({ start, end });
		cursor = end;
	}
	return ranges;
}

interface LineIndent {
	index: number;
	columns: number;
}

function leadingIndent(text: string, lineStart: number, lineEnd: number): LineIndent {
	let index = lineStart;
	let columns = 0;
	while (index < lineEnd) {
		const character = text[index];
		if (character === " ") {
			columns += 1;
		} else if (character === "\t") {
			columns += 4 - (columns % 4);
		} else {
			break;
		}
		index += 1;
	}
	return { index, columns };
}

function passiveMarkdownLineRanges(text: string): MarkdownRange[] {
	const ranges: MarkdownRange[] = [];
	let lineStart = 0;
	while (lineStart < text.length) {
		const newline = text.indexOf("\n", lineStart);
		const lineEnd = newline === -1 ? text.length : newline;
		const nextLineStart = newline === -1 ? text.length : newline + 1;
		const contentEnd = lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
		const indent = leadingIndent(text, lineStart, contentEnd);
		if (indent.index < contentEnd) {
			const quoted = indent.columns <= 3 && text[indent.index] === ">";
			if (quoted || indent.columns >= 4) ranges.push({ start: lineStart, end: nextLineStart });
		}
		lineStart = nextLineStart;
	}
	return ranges;
}

function mergeRanges(ranges: MarkdownRange[]): MarkdownRange[] {
	const sorted = ranges.slice().sort((left, right) => left.start - right.start || left.end - right.end);
	const merged: MarkdownRange[] = [];
	for (const range of sorted) {
		const last = merged[merged.length - 1];
		if (!last || range.start > last.end) {
			merged.push({ start: range.start, end: range.end });
		} else if (range.end > last.end) {
			last.end = range.end;
		}
	}
	return merged;
}

function rangeContains(ranges: MarkdownRange[], index: number): boolean {
	let low = 0;
	let high = ranges.length - 1;
	while (low <= high) {
		const middle = Math.floor((low + high) / 2);
		const range = ranges[middle];
		if (!range) return false;
		if (index < range.start) {
			high = middle - 1;
		} else if (index >= range.end) {
			low = middle + 1;
		} else {
			return true;
		}
	}
	return false;
}

function runEnd(text: string, start: number, end: number, character: string): number {
	let index = start;
	while (index < end && text[index] === character) index += 1;
	return index;
}

function isEscaped(text: string, index: number): boolean {
	let backslashes = 0;
	let cursor = index - 1;
	while (cursor >= 0 && text[cursor] === "\\") {
		backslashes += 1;
		cursor -= 1;
	}
	return backslashes % 2 === 1;
}

function findCodeSpanEnd(
	text: string,
	contentStart: number,
	end: number,
	delimiterLength: number,
): MarkdownRange | undefined {
	let cursor = contentStart;
	while (cursor < end) {
		const closeStart = text.indexOf("`", cursor);
		if (closeStart === -1 || closeStart >= end) return undefined;
		const closeEnd = runEnd(text, closeStart, end, "`");
		if (closeEnd - closeStart === delimiterLength) return { start: closeStart, end: closeEnd };
		cursor = closeEnd;
	}
	return undefined;
}

function hasInlineBoundary(text: string, index: number, segmentStart: number): boolean {
	if (index === segmentStart) return true;
	const previous = text[index - 1];
	return previous !== undefined && /\s/.test(previous);
}

function scanSegment(text: string, start: number, end: number, blocks: PowerShellSkillBlock[]): void {
	let index = start;
	while (index < end && blocks.length < MAX_POWERSHELL_SKILL_BLOCKS) {
		if (text[index] !== "`" || isEscaped(text, index)) {
			index += 1;
			continue;
		}

		const contentStart = runEnd(text, index, end, "`");
		const delimiterLength = contentStart - index;
		const closing = findCodeSpanEnd(text, contentStart, end, delimiterLength);
		if (!closing) {
			index = contentStart;
			continue;
		}

		const marker = index - 1;
		if (marker >= start && text[marker] === "!" && hasInlineBoundary(text, marker, start)) {
			blocks.push({ start: marker, end: closing.end, command: text.slice(contentStart, closing.start) });
		}
		index = closing.end;
	}
}

function scanInlineSegments(text: string, excluded: MarkdownRange[]): PowerShellSkillBlock[] {
	const blocks: PowerShellSkillBlock[] = [];
	let segmentStart = 0;
	for (const range of excluded) {
		scanSegment(text, segmentStart, range.start, blocks);
		if (blocks.length >= MAX_POWERSHELL_SKILL_BLOCKS) return blocks;
		segmentStart = Math.max(segmentStart, range.end);
	}
	scanSegment(text, segmentStart, text.length, blocks);
	return blocks;
}

export function findPowerShellSkillBlocks(body: string): PowerShellSkillBlock[] {
	const text = truncateToUtf8Bytes(body, MAX_POWERSHELL_SKILL_SCAN_BYTES);
	const fenced = scanFencedMarkdown(text);
	const comments = htmlCommentRanges(text).filter(comment => !rangeContains(fenced.ranges, comment.start));
	const excluded = mergeRanges([...fenced.ranges, ...comments, ...passiveMarkdownLineRanges(text)]);
	const inlineBlocks = scanInlineSegments(text, excluded);
	const fenceBlocks = fenced.blocks.filter(block => !rangeContains(comments, block.start));
	return [...fenceBlocks, ...inlineBlocks]
		.sort((left, right) => left.start - right.start || left.end - right.end)
		.slice(0, MAX_POWERSHELL_SKILL_BLOCKS);
}
