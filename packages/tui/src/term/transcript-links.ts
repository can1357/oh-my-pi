/** Link detection on painted fullscreen transcript rows: OSC 8 hyperlinks, plain URLs, and local file paths. */
import type { UiNode } from "../node";
import { tokens } from "../text/ansi";
import { EXTENSION_LINK_ID } from "../text/markdown/links";
import { pieces, visibleWidth } from "../text/width";
import { isTranscriptImage, transcriptLine } from "./transcript-cells";

export type TranscriptLinkKind = "osc8" | "url" | "path";

export interface TranscriptLinkSpan {
	readonly target: string;
	readonly kind: TranscriptLinkKind;
	readonly label: string;
	readonly startCol: number;
	readonly endCol: number;
}

export interface TranscriptLinkHit extends TranscriptLinkSpan {
	readonly node: UiNode;
	/** Document row index in the fullscreen transcript. */
	readonly row: number;
}

const OSC8_PREFIX = "\x1b]8;";
/** CJK/fullwidth sentence delimiters and wrappers that terminate plain URLs and local paths. */
const FULLWIDTH_DELIM = "，。；：！？、（）【】《》「」『』“”‘’〔〕〈〉";
const URL_PATTERN =
	/(?:https?:\/\/|file:\/\/|mailto:|vscode:\/\/|[a-z][a-z0-9+.-]{1,20}:\/\/)[^\s<>"'`\x00-\x1f，。；：！？、（）【】《》「」『』“”‘’〔〕〈〉]+/giu;
const URI_SCHEME_PREFIX = /^[a-z][a-z0-9+.-]+:/i;
const PATH_HARD_BREAK = /[\s"'`<>\x00-\x1f，。；：！？、（）【】《》「」『』“”‘’〔〕〈〉]/;
const PATH_TRAILING_PUNCT = /[.,;!?，。；：！？、（）【】《》「」『』“”‘’〔〕〈〉]+$/;
const EXTENSION_MARKER_PARAMS = `id=${EXTENSION_LINK_ID}`;

function sizedPayload(span: string): string {
	return span.slice(span.indexOf(";", 5) + 1, span.endsWith("\x07") ? -1 : -2);
}

function parseOsc8(seq: string): { readonly params: string; readonly uri: string } | undefined {
	if (!seq.startsWith(OSC8_PREFIX)) return undefined;
	const end = seq.endsWith("\x07") ? seq.length - 1 : seq.endsWith("\x1b\\") ? seq.length - 2 : -1;
	if (end < OSC8_PREFIX.length) return undefined;
	const sep = seq.indexOf(";", OSC8_PREFIX.length);
	if (sep < 0 || sep > end) return undefined;
	return { params: seq.slice(OSC8_PREFIX.length, sep), uri: seq.slice(sep + 1, end) };
}

function extractOsc8Link(rawRow: string, col: number): TranscriptLinkSpan | undefined {
	if (!rawRow.includes(OSC8_PREFIX) || isTranscriptImage(rawRow)) return undefined;
	let cursorCol = 0;
	let run = "";
	let open: { uri: string; startCol: number; label: string } | undefined;
	// Segment merged visible text across SGR boundaries so split combining marks/ZWJ keep exact cell offsets.
	const flushRun = (): void => {
		if (!run) return;
		for (const piece of pieces(run)) {
			if (open) open.label += piece.text;
			cursorCol += piece.width;
		}
		run = "";
	};
	const finish = (): TranscriptLinkSpan | undefined => {
		flushRun();
		if (!open) return undefined;
		const span =
			open.uri && col >= open.startCol && col < cursorCol
				? { target: open.uri, kind: "osc8" as const, label: open.label, startCol: open.startCol, endCol: cursorCol }
				: undefined;
		open = undefined;
		return span;
	};
	for (const token of tokens(rawRow)) {
		if (token.escape) {
			const osc = parseOsc8(token.text);
			if (osc) {
				if (osc.uri === "") {
					const matched = finish();
					if (matched) return matched;
				} else if (osc.params !== EXTENSION_MARKER_PARAMS) {
					const matched = finish();
					if (matched) return matched;
					open = { uri: osc.uri, startCol: cursorCol, label: "" };
				}
				continue;
			}
			if (token.text.startsWith("\x1b]66;")) {
				flushRun();
				const width = visibleWidth(token.text);
				if (open) open.label += sizedPayload(token.text);
				cursorCol += width;
			}
			continue;
		}
		run += token.text;
	}
	return finish();
}

function countChar(text: string, ch: string): number {
	let count = 0;
	for (let i = 0; i < text.length; i++) if (text[i] === ch) count++;
	return count;
}

/** True when `text` starts with `open`, ends with `close`, and that leading `open` pairs with the final `close`. */
function wrappedByPair(text: string, open: string, close: string): boolean {
	if (text.length < 2 || text[0] !== open || text[text.length - 1] !== close) return false;
	let depth = 0;
	for (let i = 0; i < text.length; i++) {
		if (text[i] === open) depth++;
		else if (text[i] === close) {
			depth--;
			if (depth === 0) return i === text.length - 1;
		}
	}
	return false;
}

function trimUrlEnd(raw: string): string {
	let out = raw;
	while (out.length > 0) {
		const last = out[out.length - 1]!;
		if (`.,;:!?'"${FULLWIDTH_DELIM}`.includes(last)) {
			out = out.slice(0, -1);
			continue;
		}
		if (last === ")" && countChar(out, ")") > countChar(out, "(")) {
			out = out.slice(0, -1);
			continue;
		}
		if (last === "]" && countChar(out, "]") > countChar(out, "[")) {
			out = out.slice(0, -1);
			continue;
		}
		if (last === "}" && countChar(out, "}") > countChar(out, "{")) {
			out = out.slice(0, -1);
			continue;
		}
		break;
	}
	return out;
}

function hasMeaningfulUriTarget(candidate: string): boolean {
	const colon = candidate.indexOf(":");
	if (colon < 2) return false;
	const scheme = candidate.slice(0, colon).toLowerCase();
	const rest = candidate.slice(colon + 1);
	if (scheme === "mailto") {
		const recipient = rest.split("?", 1)[0]?.trim() ?? "";
		return recipient.length > 0;
	}
	if (!rest.startsWith("//")) return rest.trim().length > 0;
	const afterSlashes = rest.slice(2);
	if (!afterSlashes || /^\/+$/.test(afterSlashes)) return false;
	if (scheme === "http" || scheme === "https") {
		try {
			return new URL(candidate).hostname.length > 0;
		} catch {
			return false;
		}
	}
	return true;
}

function cellRangeForOffsets(
	cells: readonly { readonly start: number; readonly end: number; readonly col: number; readonly width: number }[],
	startOffset: number,
	endOffset: number,
): { readonly startCol: number; readonly endCol: number } | undefined {
	const left = cells.find(cell => cell.end > startOffset);
	const right = cells.findLast(cell => cell.start < endOffset);
	if (!left || !right) return undefined;
	return { startCol: left.col, endCol: right.col + right.width };
}

function extractUrlLink(
	text: string,
	cells: readonly { readonly start: number; readonly end: number; readonly col: number; readonly width: number }[],
	offset: number,
): TranscriptLinkSpan | undefined {
	URL_PATTERN.lastIndex = 0;
	for (const match of text.matchAll(URL_PATTERN)) {
		const start = match.index;
		const trimmed = trimUrlEnd(match[0]);
		if (!hasMeaningfulUriTarget(trimmed)) continue;
		const end = start + trimmed.length;
		if (offset < start || offset >= end) continue;
		const range = cellRangeForOffsets(cells, start, end);
		if (!range) return undefined;
		return { target: trimmed, kind: "url", label: trimmed, ...range };
	}
	return undefined;
}

function looksLikeLocalPath(candidate: string): boolean {
	if (!candidate || candidate.length < 2) return false;
	if (URI_SCHEME_PREFIX.test(candidate)) return false;
	if (!/[\p{L}\p{N}]/u.test(candidate)) return false;
	if (/^[\\/]{2}/.test(candidate)) return false;
	if (/^[a-z]:[\\/]/i.test(candidate)) return true;
	if (
		candidate.startsWith("/") ||
		candidate.startsWith("~/") ||
		candidate.startsWith("./") ||
		candidate.startsWith("../")
	) {
		return true;
	}
	if (!candidate.includes("/")) return false;
	return !PATH_HARD_BREAK.test(candidate);
}

function trimPathCandidate(raw: string, rawStart: number): { readonly candidate: string; readonly start: number } {
	let start = rawStart;
	let candidate = raw;
	while (candidate.length > 0) {
		const before = candidate;
		const stripped = candidate.replace(PATH_TRAILING_PUNCT, "");
		if (stripped.length !== candidate.length) {
			candidate = stripped;
		}
		while (candidate.endsWith(":") && !/:\d+$/.test(candidate)) candidate = candidate.slice(0, -1);
		for (const [open, close] of [
			["(", ")"],
			["[", "]"],
			["{", "}"],
		] as const) {
			if (wrappedByPair(candidate, open, close)) {
				candidate = candidate.slice(1, -1);
				start += 1;
				continue;
			}
			if (candidate.endsWith(close) && countChar(candidate, close) > countChar(candidate, open)) {
				candidate = candidate.slice(0, -1);
				continue;
			}
			if (candidate.startsWith(open) && countChar(candidate, open) > countChar(candidate, close)) {
				candidate = candidate.slice(1);
				start += 1;
			}
		}
		if (candidate === before) break;
	}
	return { candidate, start };
}

function extractPathLink(
	text: string,
	cells: readonly { readonly start: number; readonly end: number; readonly col: number; readonly width: number }[],
	offset: number,
): TranscriptLinkSpan | undefined {
	if (PATH_HARD_BREAK.test(text[offset] ?? "")) return undefined;
	let rawStart = offset;
	while (rawStart > 0 && !PATH_HARD_BREAK.test(text[rawStart - 1]!)) rawStart--;
	let rawEnd = offset + 1;
	while (rawEnd < text.length && !PATH_HARD_BREAK.test(text[rawEnd]!)) rawEnd++;
	// Split Markdown inline-link syntax `[label](path)` around `](` when clicking inside the target.
	const mdSep = text.lastIndexOf("](", offset);
	if (mdSep >= rawStart && mdSep + 2 <= offset) rawStart = mdSep + 1;
	const { candidate, start } = trimPathCandidate(text.slice(rawStart, rawEnd), rawStart);
	const end = start + candidate.length;
	if (offset < start || offset >= end || !looksLikeLocalPath(candidate)) return undefined;
	const range = cellRangeForOffsets(cells, start, end);
	if (!range) return undefined;
	return { target: candidate, kind: "path", label: candidate, ...range };
}

/** Extract the clickable link or local file path under `col` on painted row `rawRow`, if any. */
export function extractTranscriptLink(rawRow: string, col: number): TranscriptLinkSpan | undefined {
	if (col < 0 || isTranscriptImage(rawRow)) return undefined;
	const osc = extractOsc8Link(rawRow, col);
	if (osc) return osc;
	const { text, cells } = transcriptLine(rawRow);
	const hit = cells.find(cell => cell.col + cell.width > col);
	if (!hit || col < hit.col) return undefined;
	return extractUrlLink(text, cells, hit.start) ?? extractPathLink(text, cells, hit.start);
}
