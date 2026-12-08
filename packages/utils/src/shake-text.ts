/** Fenced and XML regions that `/shake` can replace with recovery placeholders. */
import { parseSpillUrl, spillUrl } from "./spill-url";

// Match prompt formatting: XML tags start at column zero and use lowercase names.
const OPENING_XML = /^<([a-z_-]+)(?:\s+[^>]*)?>$/;
const CLOSING_XML = /^<\/([a-z_-]+)>$/;
const PLACEHOLDER = /\[shaken ~\d+ tokens(?: — recover: ([^\s]+) \(region [1-9]\d*\))?\](?=\r?\n|$)/y;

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

/** Match unchanged text or in-place shake replacements of whole eligible blocks, never surrounding edits. */
export function matchesShakenText(original: string, candidate: string): boolean {
	if (original === candidate) return true;
	if (!candidate.includes("[shaken ~")) return false;
	let start = 0;
	let offset = 0;
	for (const range of shakeBlockRanges(original)) {
		if (!candidate.startsWith(original.slice(start, range.start), offset)) return false;
		offset += range.start - start;
		const block = original.slice(range.start, range.end);
		if (candidate.startsWith(block, offset)) {
			offset += block.length;
		} else {
			PLACEHOLDER.lastIndex = offset;
			const match = PLACEHOLDER.exec(candidate);
			if (!match) return false;
			if (match[1] !== undefined) {
				const id = parseSpillUrl(match[1]);
				if (id === undefined || match[1] !== spillUrl(id)) return false;
			}
			offset += match[0].length;
		}
		start = range.end;
	}
	return candidate.length - offset === original.length - start && candidate.startsWith(original.slice(start), offset);
}
