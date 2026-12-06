import * as fs from "node:fs";
import type { AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import { formatBytes, materializeString, sanitizeText } from "@oh-my-pi/pi-utils";
import { sanitizeWithOptionalSixelPassthrough } from "../utils/sixel-passthrough";
import { formatRawOutputNotice } from "./output-meta-format";
import type { ToolSession } from "./registry";

// =============================================================================
// Constants
// =============================================================================

/** Default maximum number of inline output lines. */
export const DEFAULT_MAX_LINES = 3000;

/** Default inline output budget in UTF-8 bytes. */
export const DEFAULT_MAX_BYTES = 50 * 1024;

/** Default UTF-8 byte budget per match line. */
export const DEFAULT_MAX_COLUMN = 512;

/**
 * Default artifact-on-disk cap for {@link OutputSink}: 16 MiB, split into a
 * {@link ARTIFACT_DEFAULT_HEAD_BYTES} head and a rolling tail. `0` means
 * unbounded (the complete raw stream is preserved).
 */
export const ARTIFACT_DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

// 16 MiB
/** Default head budget; the remainder becomes the rolling tail window. */
export const ARTIFACT_DEFAULT_HEAD_BYTES = 3 * 1024 * 1024;

// 3 MiB
/** Upper bound on how far the rolling artifact tail may outgrow its budget between trims. */
const ARTIFACT_TAIL_MAX_SLACK_BYTES = 4 * 1024 * 1024;

const NL = "\n";

const CR = "\r";

const ELLIPSIS = "…";

// =============================================================================
// Interfaces
// =============================================================================

/** First failed artifact I/O operation; safe to persist without exposing filesystem errors. */
export type OutputArtifactError = "open" | "write" | "flush" | "end";

/** Captured output with inline truncation and artifact storage metadata. */
export interface OutputSummary {
	output: string;
	truncated: boolean;
	totalLines: number;
	totalBytes: number;
	outputLines: number;
	outputBytes: number;
	/** Bytes elided from the middle when head-retain mode is active. */
	elidedBytes?: number;
	/** Lines elided from the middle when head-retain mode is active. */
	elidedLines?: number;
	/** Bytes dropped by the per-line column cap (sum across all lines). */
	columnDroppedBytes?: number;
	/** Number of distinct lines that hit the per-line column cap. */
	columnTruncatedLines?: number;
	/**
	 * 1-indexed first and last lines the column cap cut, numbered as in the
	 * artifact. Absent when the numbering cannot match the artifact (an inline
	 * substitute was capped, or `replace()` rewrote the buffer).
	 */
	columnTruncatedRange?: { first: number; last: number };
	/** Configured per-line column cap in effect (UTF-8 bytes), when > 0. */
	columnMax?: number;
	/** Spill id of the full output (`local://<id>.log`) when truncated */
	artifactId?: string;
	/**
	 * Bytes the artifact cap dropped from the middle of the saved file. When
	 * set, `local://<id>.log` holds a head/tail sample, not the full output.
	 */
	artifactElidedBytes?: number;
	/** Full raw output was not completely saved; artifactId is unavailable. */
	artifactError?: OutputArtifactError;
}

/**
 * Claims a spill file (`local://<id>.log`). An empty result means no spill can
 * be saved (e.g. the owning session was released); the sink then keeps only
 * its inline view.
 */
export type ArtifactAllocator = () => Promise<{ id?: string; path?: string }>;

/** Inline capture, artifact storage, and streaming callback options. */
export interface OutputSinkOptions {
	/**
	 * Called at most once, when output first stops fitting the inline view
	 * (overflow, column cap, or `inline` substitution). Output that fits never
	 * claims a spill file.
	 */
	allocateArtifact?: ArtifactAllocator;
	/** Sanitize the assembled preview and the complete retained artifact before exposing either. */
	sanitizeOutput?: (text: string) => string;
	/**
	 * Where `sanitizeOutput`'s masking of a still-growing text is settled, scanning from `from` (see
	 * `SecretObfuscator.streamPrefixEnd`): {@link OutputSink.livePreview} reports output past it only once a
	 * later frame settles it.
	 */
	streamPrefixEnd?: (text: string, from?: number) => number;
	/**
	 * Total inline body budget (bytes). Default DEFAULT_MAX_BYTES. The head
	 * window and rolling tail window share this budget, so a composed
	 * `dump()` body never exceeds it (plus the elision marker).
	 */
	spillThreshold?: number;
	/**
	 * When > 0, the sink keeps the first `headBytes` of output in addition to
	 * the rolling tail window. Output between the two windows is elided
	 * (middle elision). Clamped to a third of `spillThreshold` so the tail keeps
	 * at least two-thirds of the inline budget: a build's header survives and so
	 * does its final summary or stack trace. Default 0 = tail-only behavior.
	 */
	headBytes?: number;
	/**
	 * Per-line byte cap. When > 0, lines wider than `maxColumns` bytes are
	 * truncated with an ellipsis at write time; remaining bytes up to the next
	 * `\n` are dropped. Cap state persists across chunks so split-mid-line
	 * writes still respect the budget. Default 0 = no per-line cap.
	 */
	maxColumns?: number;
	onChunk?: (chunk: string) => void;
	/** Minimum ms between onChunk calls. 0 = every chunk (default). */
	chunkThrottleMs?: number;
	/**
	 * Cap on bytes written to the artifact-on-disk file. When the cap is hit,
	 * the head window is preserved verbatim and subsequent output feeds a
	 * rolling tail window; on close, the sink writes a single
	 * `[ARTIFACT TRUNCATED: …]` notice between them. Default
	 * {@link ARTIFACT_DEFAULT_MAX_BYTES} (16 MiB); `0` = unbounded.
	 */
	artifactMaxBytes?: number;
	/**
	 * Bytes reserved for the head window of the capped artifact file. The
	 * tail window receives `artifactMaxBytes - artifactHeadBytes`. Default
	 * {@link ARTIFACT_DEFAULT_HEAD_BYTES}, but at most half of
	 * `artifactMaxBytes`; clamped to `[0, artifactMaxBytes]`.
	 */
	artifactHeadBytes?: number;
}

/** Retained text and measurements describing a truncated output window. */
export interface TruncationResult {
	content: string;
	truncated?: boolean;
	truncatedBy?: "lines" | "bytes" | "middle";
	totalLines: number;
	totalBytes: number;
	outputLines?: number;
	outputBytes?: number;
	/** Bytes elided from the middle (truncateMiddle only). */
	elidedBytes?: number;
	/** Lines elided from the middle (truncateMiddle only). */
	elidedLines?: number;
	/** Exact source-line counts retained before/after the middle marker. */
	headLines?: number;
	tailLines?: number;
	/** True when either retained side is a partial byte range of a source line. */
	partialByteWindows?: boolean;
	/** True when the retained suffix ends with a partial final source line. */
	lastLinePartial?: boolean;
	firstLineExceedsLimit?: boolean;
}

/** Line and byte budgets for head, tail, or middle truncation. */
export interface TruncationOptions {
	/** Maximum number of lines (default: 3000) */
	maxLines?: number;
	/** Maximum number of bytes (default: 50KB) */
	maxBytes?: number;
	/**
	 * For `truncateMiddle`: bytes reserved for the head window. The tail
	 * window receives `maxBytes - maxHeadBytes`. Default `floor(maxBytes/2)`.
	 */
	maxHeadBytes?: number;
	/**
	 * For `truncateMiddle`: lines reserved for the head window. The tail
	 * window receives `maxLines - maxHeadLines`. Default `floor(maxLines/2)`.
	 */
	maxHeadLines?: number;
}

/** Result from byte-level truncation helpers. */
export interface ByteTruncationResult {
	text: string;
	bytes: number;
}

/** Context included in a notice for tail-retained output. */
export interface TailTruncationNoticeOptions {
	fullOutputPath?: string;
	originalContent?: string;
	suffix?: string;
}

/** File coordinates included in a notice for head-retained output. */
export interface HeadTruncationNoticeOptions {
	startLine?: number;
	totalFileLines?: number;
}

// =============================================================================
// Internal low-level helpers
// =============================================================================

/** Count newline characters via native substring search. */
function countNewlines(text: string): number {
	let count = 0;
	let pos = text.indexOf(NL);
	while (pos !== -1) {
		count++;
		pos = text.indexOf(NL, pos + 1);
	}
	return count;
}

/** Zero-copy view of a Uint8Array as a Buffer (copies only if already a Buffer). */
function asBuffer(data: Uint8Array): Buffer {
	return Buffer.isBuffer(data) ? (data as Buffer) : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

/** Advance past UTF-8 continuation bytes (10xxxxxx) to a leading byte. */
function findUtf8BoundaryForward(buf: Buffer, pos: number): number {
	let i = Math.max(0, pos);
	while (i < buf.length && (buf[i] & 0xc0) === 0x80) i++;
	return i;
}

/** Retreat past UTF-8 continuation bytes to land on a leading byte. */
function findUtf8BoundaryBackward(buf: Buffer, cut: number): number {
	let i = Math.min(buf.length, Math.max(0, cut));
	// If the cut is at end-of-buffer, it's already a valid boundary.
	if (i >= buf.length) return buf.length;
	while (i > 0 && (buf[i] & 0xc0) === 0x80) i--;
	return i;
}

// =============================================================================
// Byte-level truncation (windowed encoding)
// =============================================================================

function truncateBytesWindowed(
	data: string | Uint8Array,
	maxBytesRaw: number,
	mode: "head" | "tail",
): ByteTruncationResult {
	const maxBytes = maxBytesRaw;
	if (maxBytes === 0) return { text: "", bytes: 0 };

	// --------------------------
	// String path (windowed)
	// --------------------------
	if (typeof data === "string") {
		// Fast non-truncation check only when it *might* fit.
		if (data.length <= maxBytes) {
			const len = Buffer.byteLength(data, "utf-8");
			if (len <= maxBytes) return { text: data, bytes: len };
			// else: multibyte-heavy string; fall through to truncation using full string as window.
		}

		const window =
			mode === "head"
				? data.substring(0, Math.min(data.length, maxBytes))
				: data.substring(Math.max(0, data.length - maxBytes));

		// All-ASCII window: one byte per char, so it is exactly `maxBytes` bytes on a boundary.
		const windowBytes = Buffer.byteLength(window, "utf-8");
		if (windowBytes === window.length) return { text: window, bytes: windowBytes };

		return sliceUtf8Window(Buffer.from(window, "utf-8"), maxBytes, mode);
	}

	// --------------------------
	// Uint8Array / Buffer path
	// --------------------------
	const buf = asBuffer(data);
	if (buf.length <= maxBytes) return { text: buf.toString("utf-8"), bytes: buf.length };
	return sliceUtf8Window(buf, maxBytes, mode);
}

/** The first (`head`) or last (`tail`) at most `maxBytes` of `buf`, cut on a UTF-8 character boundary. */
function sliceUtf8Window(buf: Buffer, maxBytes: number, mode: "head" | "tail"): ByteTruncationResult {
	if (mode === "head") {
		const end = findUtf8BoundaryBackward(buf, maxBytes);
		if (end <= 0) return { text: "", bytes: 0 };
		const slice = buf.subarray(0, end);
		return { text: slice.toString("utf-8"), bytes: slice.length };
	}
	const start = findUtf8BoundaryForward(buf, Math.max(0, buf.length - maxBytes));
	const slice = buf.subarray(start);
	return { text: slice.toString("utf-8"), bytes: slice.length };
}

/**
 * Truncate a string/buffer to fit within a byte limit, keeping the tail.
 * Handles multi-byte UTF-8 boundaries correctly.
 */
export function truncateTailBytes(data: string | Uint8Array, maxBytes: number): ByteTruncationResult {
	return truncateBytesWindowed(data, maxBytes, "tail");
}

/**
 * Truncate a string/buffer to fit within a byte limit, keeping the head.
 * Handles multi-byte UTF-8 boundaries correctly.
 */
export function truncateHeadBytes(data: string | Uint8Array, maxBytes: number): ByteTruncationResult {
	return truncateBytesWindowed(data, maxBytes, "head");
}

// =============================================================================
// Line-level utilities
// =============================================================================

/**
 * Truncate a single line to max characters, appending '…' if truncated.
 */
export function truncateLine(
	line: string,
	maxChars: number = DEFAULT_MAX_COLUMN,
): { text: string; wasTruncated: boolean } {
	if (line.length <= maxChars) return { text: line, wasTruncated: false };
	return { text: materializeString(`${line.slice(0, maxChars)}…`), wasTruncated: true };
}

/**
 * Truncate a single line to a UTF-8 byte budget, appending '…' if truncated.
 * Mirrors the native grep `truncate_line` (reserves 3 bytes for the marker and
 * cuts on a char boundary) so JS-side virtual-resource matches truncate in the
 * same unit as on-disk matches from the Rust searcher.
 */
export function truncateLineBytes(
	line: string,
	maxBytes: number = DEFAULT_MAX_COLUMN,
): { text: string; wasTruncated: boolean } {
	if (Buffer.byteLength(line, "utf-8") <= maxBytes) return { text: line, wasTruncated: false };
	const head = truncateHeadBytes(line, Math.max(0, maxBytes - 3)).text;
	return { text: materializeString(`${head}…`), wasTruncated: true };
}

/** Leading characters of a text's first line {@link findColumnCapped} searches for. */
const CAPPED_PROBE_CHARS = 16;

/**
 * Where `text` shows in `output` written through an {@link OutputSink} with
 * `maxColumns`, searching from `from`: each of its lines whole, or, where the
 * cap cut the output line, a head of it and `…` ending that output line.
 * Only the first line can be cut short of its first 16 characters (after
 * other text on its output line); such text is not found.
 */
export function findColumnCapped(output: string, text: string, from = 0): { start: number; end: number } | undefined {
	if (!text) return undefined;
	const lines = text.split(NL);
	const probe = lines[0] ? lines[0].slice(0, CAPPED_PROBE_CHARS) : NL;
	for (let at = output.indexOf(probe, from); at !== -1; at = output.indexOf(probe, at + 1)) {
		const end = cappedLinesEnd(output, at, lines);
		if (end !== undefined) return { start: at, end };
	}
	return undefined;
}

/** End of `lines` shown in column-capped `output` from `at`, if they show there. */
function cappedLinesEnd(output: string, at: number, lines: readonly string[]): number | undefined {
	let pos = at;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const last = i === lines.length - 1;
		if (output.startsWith(line, pos) && (last || output[pos + line.length] === NL)) {
			pos += last ? line.length : line.length + 1;
			continue;
		}
		let eol = output.indexOf(NL, pos);
		if (eol === -1) eol = output.length;
		if (eol === pos || output[eol - 1] !== ELLIPSIS || !line.startsWith(output.slice(pos, eol - 1))) return undefined;
		if (last) return eol;
		if (eol === output.length) return undefined;
		pos = eol + 1;
	}
	return pos;
}

// =============================================================================
// Content truncation (line + byte aware, no full Buffer allocation)
// =============================================================================

/** Shared helper to build a no-truncation result. */
export function noTruncResult(content: string, totalLines?: number, totalBytes?: number): TruncationResult {
	if (totalLines == null) totalLines = countNewlines(content) + 1;
	if (totalBytes == null) totalBytes = Buffer.byteLength(content, "utf-8");
	return { content, totalLines, totalBytes };
}

/**
 * Truncate content from the head (keep first N lines/bytes).
 * Never returns partial lines. If the first line exceeds the byte limit,
 * returns empty content with firstLineExceedsLimit=true.
 *
 * This implementation avoids Buffer.from(content) for the whole input.
 * It only computes UTF-8 byteLength for candidate lines that can still fit.
 */
export function truncateHead(content: string, options: TruncationOptions = {}): TruncationResult {
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

	const totalBytes = Buffer.byteLength(content, "utf-8");
	const totalLines = countNewlines(content) + 1;

	if (totalLines <= maxLines && totalBytes <= maxBytes) {
		return noTruncResult(content, totalLines, totalBytes);
	}

	let includedLines = 0;
	let bytesUsed = 0;
	let cutIndex = 0; // char index where we cut (exclusive)
	let cursor = 0;

	let truncatedBy: "lines" | "bytes" = "lines";

	while (includedLines < maxLines) {
		const nl = content.indexOf(NL, cursor);
		const lineEnd = nl === -1 ? content.length : nl;

		const sepBytes = includedLines > 0 ? 1 : 0;
		const remaining = maxBytes - bytesUsed - sepBytes;

		// No room even for separators / bytes.
		if (remaining < 0) {
			truncatedBy = "bytes";
			break;
		}

		// Fast reject huge lines without slicing/encoding: UTF-8 bytes >= UTF-16 code units, so code units
		// over `remaining` already overflow. Otherwise a small slice (bounded by remaining <= maxBytes) gives the
		// exact UTF-8 byte count.
		const lineCodeUnits = lineEnd - cursor;
		const lineBytes =
			lineCodeUnits > remaining ? lineCodeUnits : Buffer.byteLength(content.slice(cursor, lineEnd), "utf-8");

		if (lineBytes > remaining) {
			truncatedBy = "bytes";
			if (includedLines === 0) {
				return {
					content: "",
					truncated: true,
					truncatedBy: "bytes",
					totalLines,
					totalBytes,
					outputLines: 0,
					outputBytes: 0,
					lastLinePartial: false,
					firstLineExceedsLimit: true,
				};
			}
			break;
		}

		// Include the line (join semantics: no trailing newline after the last included line).
		bytesUsed += sepBytes + lineBytes;
		includedLines++;

		cutIndex = nl === -1 ? content.length : nl; // exclude the newline after the last included line
		if (nl === -1) break;
		cursor = nl + 1;
	}

	if (includedLines >= maxLines && bytesUsed <= maxBytes) truncatedBy = "lines";

	return {
		content: materializeString(content.slice(0, cutIndex)),
		truncated: true,
		truncatedBy,
		totalLines,
		totalBytes,
		outputLines: includedLines,
		outputBytes: bytesUsed,
		lastLinePartial: false,
		firstLineExceedsLimit: false,
	};
}

/**
 * Truncate content from the tail (keep last N lines/bytes).
 * May return a partial first line if the last line exceeds the byte limit.
 *
 * Also avoids Buffer.from(content) for the whole input.
 */
export function truncateTail(content: string, options: TruncationOptions = {}): TruncationResult {
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

	const totalBytes = Buffer.byteLength(content, "utf-8");
	const totalLines = countNewlines(content) + 1;

	if (totalLines <= maxLines && totalBytes <= maxBytes) {
		return noTruncResult(content, totalLines, totalBytes);
	}

	let includedLines = 0;
	let bytesUsed = 0;
	let startIndex = content.length; // char index where output starts
	let end = content.length; // char index where current line ends (exclusive)

	let truncatedBy: "lines" | "bytes" = "lines";

	while (includedLines < maxLines) {
		const nl = content.lastIndexOf(NL, end - 1);
		const lineStart = nl === -1 ? 0 : nl + 1;

		const sepBytes = includedLines > 0 ? 1 : 0;
		const remaining = maxBytes - bytesUsed - sepBytes;

		if (remaining < 0) {
			truncatedBy = "bytes";
			break;
		}

		const lineCodeUnits = end - lineStart;
		let partialLine: ByteTruncationResult | undefined;

		// Fast reject a giant line without slicing/encoding.
		if (lineCodeUnits > maxBytes) {
			truncatedBy = "bytes";
			// Window the line substring to avoid materializing a giant string.
			const windowStart = Math.max(lineStart, end - remaining);
			const window = content.substring(windowStart, end);
			partialLine = truncateTailBytes(window, remaining);
		} else {
			const lineText = content.slice(lineStart, end);
			const lineBytes = Buffer.byteLength(lineText, "utf-8");

			if (lineBytes > remaining) {
				truncatedBy = "bytes";
				if (lineBytes > maxBytes) partialLine = truncateTailBytes(lineText, remaining);
			} else {
				bytesUsed += sepBytes + lineBytes;
				includedLines++;
				startIndex = lineStart;

				if (nl === -1) break;
				end = nl; // exclude the newline itself; it'll be accounted as sepBytes in the next iteration
				continue;
			}
		}

		if (partialLine && (partialLine.bytes > 0 || includedLines === 0)) {
			const hasCompleteLines = includedLines > 0;
			const separator = hasCompleteLines && partialLine.bytes > 0 ? NL : "";
			const completeTail = hasCompleteLines ? content.slice(startIndex) : "";
			const output = materializeString(`${partialLine.text}${separator}${completeTail}`);
			return {
				content: output,
				truncated: true,
				truncatedBy: "bytes",
				totalLines,
				totalBytes,
				outputLines: includedLines + (partialLine.bytes > 0 ? 1 : 0),
				outputBytes: bytesUsed + separator.length + partialLine.bytes,
				partialByteWindows: partialLine.bytes > 0,
				lastLinePartial: partialLine.bytes > 0 && !hasCompleteLines,
				firstLineExceedsLimit: false,
			};
		}
		break;
	}

	if (includedLines >= maxLines && bytesUsed <= maxBytes) truncatedBy = "lines";

	return {
		content: materializeString(content.slice(startIndex)),
		truncated: true,
		truncatedBy,
		totalLines,
		totalBytes,
		outputLines: includedLines,
		outputBytes: bytesUsed,
		lastLinePartial: false,
		firstLineExceedsLimit: false,
	};
}

// =============================================================================
// Middle elision (keep head + tail, drop middle)
// =============================================================================

/**
 * Format the inline marker substituted for the elided middle region.
 * Returned without surrounding newlines so callers can position it freely.
 */
export function formatMiddleElisionMarker(elidedLines: number, elidedBytes: number): string {
	// A 0/1-line elision (e.g. one giant single line) would read as
	// "[…0ln elided…]"; fall back to a byte count there.
	if (elidedLines <= 1) return `[…${elidedBytes}B elided…]`;
	return `[…${elidedLines}ln elided…]`;
}

/**
 * Truncate content keeping a head window and a tail window, eliding the middle.
 *
 * The combined output is `<head>\n<marker>\n<tail>` when truncation is needed.
 * `maxHeadBytes` defaults to `floor(maxBytes / 2)`; the tail receives the
 * remainder. Falls back to `truncateTail` / `truncateHead` if either side's
 * budget is empty or the content already fits.
 */
export function truncateMiddle(content: string, options: TruncationOptions = {}): TruncationResult {
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const headBytes = options.maxHeadBytes ?? Math.floor(maxBytes / 2);
	const tailBytes = Math.max(0, maxBytes - headBytes);
	const headLines = options.maxHeadLines ?? Math.max(1, Math.floor(maxLines / 2));
	const tailLines = Math.max(0, maxLines - headLines);

	const totalBytes = Buffer.byteLength(content, "utf-8");
	const totalLines = countNewlines(content) + 1;

	if (totalBytes <= maxBytes && totalLines <= maxLines) {
		return noTruncResult(content, totalLines, totalBytes);
	}

	// Degenerate budgets → fall back to one-sided truncation.
	if (headBytes <= 0 || headLines <= 0) {
		return truncateTail(content, { maxBytes: tailBytes || maxBytes, maxLines: tailLines || maxLines });
	}
	if (tailBytes <= 0 || tailLines <= 0) {
		return truncateHead(content, { maxBytes: headBytes, maxLines: headLines });
	}

	const head = truncateHead(content, { maxBytes: headBytes, maxLines: headLines });
	const tail = truncateTail(content, { maxBytes: tailBytes, maxLines: tailLines });

	const headLinesKept = head.outputLines ?? 0;
	const tailLinesKept = tail.outputLines ?? 0;
	const headBytesKept = head.outputBytes ?? Buffer.byteLength(head.content, "utf-8");
	const tailBytesKept = tail.outputBytes ?? Buffer.byteLength(tail.content, "utf-8");
	const tailHasPartialWindow = tail.partialByteWindows === true || tail.lastLinePartial === true;

	// A giant first/last line cannot use one of the line-preserving windows. Use
	// a byte window only for that side and retain the normal line cap on the other.
	if (headLinesKept === 0 || head.firstLineExceedsLimit || tailLinesKept === 0) {
		const useByteHead = headLinesKept === 0 || head.firstLineExceedsLimit;
		const byteHead = useByteHead
			? truncateHeadBytes(content, Math.min(headBytes, totalBytes))
			: { text: head.content, bytes: headBytesKept };
		const actualHeadLines = useByteHead ? 1 : headLinesKept;
		const remainingBytes = Math.max(0, totalBytes - byteHead.bytes);
		const useByteTail = tailLinesKept === 0;
		const byteTail = useByteTail
			? truncateTailBytes(content, Math.min(tailBytes, remainingBytes))
			: (() => {
					const limited = truncateTail(content, {
						maxBytes: Math.min(tailBytes, remainingBytes),
						maxLines: tailLines,
					});
					return { text: limited.content, bytes: limited.outputBytes ?? Buffer.byteLength(limited.content) };
				})();
		const actualTailLines = useByteTail ? 1 : Math.min(tailLinesKept, tailLines);
		const elidedBytes = Math.max(0, totalBytes - byteHead.bytes - byteTail.bytes);
		if (elidedBytes === 0) return noTruncResult(content, totalLines, totalBytes);
		const marker = formatMiddleElisionMarker(0, elidedBytes);
		const composed = `${byteHead.text}\n${marker}\n${byteTail.text}`;
		return {
			content: composed,
			truncated: true,
			truncatedBy: "middle",
			totalLines,
			totalBytes,
			outputLines: actualHeadLines + actualTailLines + 1,
			outputBytes: Buffer.byteLength(composed, "utf-8"),
			elidedLines: Math.max(0, totalLines - actualHeadLines - actualTailLines),
			headLines: actualHeadLines,
			tailLines: actualTailLines,
			partialByteWindows: useByteHead || useByteTail || tailHasPartialWindow,
			elidedBytes,
			lastLinePartial: tail.lastLinePartial,
			firstLineExceedsLimit: false,
		};
	}
	// Fully retained line windows need no marker. A partial tail still omitted
	// bytes from its source line even when the windows account for every line.
	if (headLinesKept + tailLinesKept >= totalLines && !tailHasPartialWindow) {
		return noTruncResult(content, totalLines, totalBytes);
	}

	const elidedLines = totalLines - headLinesKept - tailLinesKept;
	// `totalBytes - headBytesKept - tailBytesKept` includes newline separators
	// between the kept windows and the elided region; close enough for a notice.
	const elidedBytes = Math.max(0, totalBytes - headBytesKept - tailBytesKept);
	const marker = formatMiddleElisionMarker(elidedLines, elidedBytes);
	const composed = `${head.content}\n${marker}\n${tail.content}`;
	const markerBytes = Buffer.byteLength(marker, "utf-8");

	return {
		content: composed,
		truncated: true,
		truncatedBy: "middle",
		totalLines,
		totalBytes,
		outputLines: headLinesKept + tailLinesKept + 1,
		outputBytes: headBytesKept + tailBytesKept + markerBytes + 2,
		elidedLines,
		elidedBytes,
		headLines: headLinesKept,
		tailLines: tailLinesKept,
		partialByteWindows: tailHasPartialWindow,
		lastLinePartial: tail.lastLinePartial,
		firstLineExceedsLimit: false,
	};
}

// =============================================================================
// Inline byte cap — final defense at the tool-result boundary
// =============================================================================

/** Options for {@link enforceInlineByteCap}. */
export interface InlineByteCapOptions {
	/** Inline byte budget. Defaults to {@link DEFAULT_MAX_BYTES}. */
	maxBytes?: number;
	/**
	 * Persist the full text as a session artifact. When an artifact id is
	 * returned, a `[raw output: local://<id>.log]` footer is appended so the
	 * elided bytes stay recoverable.
	 */
	saveArtifact?: (full: string) => string | undefined | Promise<string | undefined>;
}

/** Drop the partial last line of a head window (keep it if there is no newline at all). */
function trimHeadToLineBoundary(text: string): string {
	const idx = text.lastIndexOf(NL);
	return idx > 0 ? text.substring(0, idx) : text;
}

/** Drop the partial first line of a tail window (keep it if there is no newline at all). */
function trimTailToLineBoundary(text: string): string {
	const idx = text.indexOf(NL);
	if (idx < 0 || idx === text.length - 1) return text;
	return text.substring(idx + 1);
}

/**
 * Final-defense inline size guard for tool results.
 *
 * No-op when `text` fits within `maxBytes` (the common path). Otherwise keeps
 * ~60% of the budget from the head and ~25% from the tail — cut on line
 * boundaries, never splitting a multi-byte UTF-8 sequence — with an elision
 * marker between. The remaining ~15% is slack for the marker and the optional
 * `[raw output: local://<id>.log]` footer, so the result stays under `maxBytes`.
 */
export async function enforceInlineByteCap(text: string, options: InlineByteCapOptions): Promise<string> {
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	if (maxBytes <= 0) return text;
	const totalBytes = Buffer.byteLength(text, "utf-8");
	if (totalBytes <= maxBytes) return text;

	const head = trimHeadToLineBoundary(truncateHeadBytes(text, Math.floor(maxBytes * 0.6)).text);
	const tail = trimTailToLineBoundary(truncateTailBytes(text, Math.floor(maxBytes * 0.25)).text);
	const elidedBytes = Math.max(0, totalBytes - Buffer.byteLength(head, "utf-8") - Buffer.byteLength(tail, "utf-8"));
	const marker = `[…${elidedBytes}B elided…]`;
	let composed = `${head}\n${marker}\n${tail}`;

	const artifactId = await options.saveArtifact?.(text);
	if (artifactId) {
		const sep = composed.endsWith(NL) ? "" : NL;
		composed += `${sep}${formatRawOutputNotice(artifactId)}`;
	}
	return composed;
}

/** Write `text` to a new session output artifact and return its id; undefined when none can be allocated or written. */
export async function saveOutputArtifact(session: ToolSession, text: string): Promise<string | undefined> {
	try {
		const alloc = await session.allocateOutputArtifact?.();
		if (!alloc?.path || !alloc.id) return undefined;
		await Bun.write(alloc.path, text);
		return alloc.id;
	} catch {
		return undefined;
	}
}

// =============================================================================
// Rolling-window overlap
// =============================================================================

/**
 * Length of the longest end of `previous` that `next` begins with: the part of a rolling output
 * window's newer copy (a log tail fetched again) that a reader of the older copy already has.
 * Linear in the shorter text, so a long run of one repeated character costs no more than any window.
 */
export function windowOverlap(previous: string, next: string): number {
	const span = Math.min(previous.length, next.length);
	if (span === 0) return 0;
	// Knuth-Morris-Pratt: the fallback table of the first `span` characters of `next`, then a scan of
	// the last `span` characters of `previous` that ends on the longest prefix of `next` matched there.
	const fallback = new Int32Array(span);
	for (let at = 1, prefix = 0; at < span; at++) {
		const code = next.charCodeAt(at);
		while (prefix > 0 && next.charCodeAt(prefix) !== code) prefix = fallback[prefix - 1];
		if (next.charCodeAt(prefix) === code) prefix++;
		fallback[at] = prefix;
	}
	let matched = 0;
	for (let at = previous.length - span; at < previous.length; at++) {
		const code = previous.charCodeAt(at);
		while (matched > 0 && next.charCodeAt(matched) !== code) matched = fallback[matched - 1];
		if (next.charCodeAt(matched) === code) matched++;
	}
	return matched;
}

// =============================================================================
// Live output frames
// =============================================================================

/** Where a live frame's output that no earlier frame reported lies, counted from the end of its text. */
export interface LiveOutputCounts {
	/** Characters of output no earlier frame reported, ending {@link heldChars} before the end of the text. */
	newChars: number;
	/**
	 * Characters at the end of the text whose masking more output can still change (a secret may be arriving
	 * there): a later frame reports them once settled, so no frame reports the start of a secret unmasked.
	 */
	heldChars: number;
}

/** A live frame of a growing output: its view with secrets masked, and the output in it no earlier frame reported. */
export interface LiveOutputFrame extends LiveOutputCounts {
	text: string;
}

/** A live frame's counts as an update's `details` carry them: `heldOutputChars` only when it holds output back. */
export function liveOutputDetails(counts: LiveOutputCounts): { newOutputChars: number; heldOutputChars?: number } {
	return counts.heldChars > 0
		? { newOutputChars: counts.newChars, heldOutputChars: counts.heldChars }
		: { newOutputChars: counts.newChars };
}

/**
 * Length of the start of `text` (`view` masked by `sanitize`) that shows the first `cut` characters of `view`.
 */
function maskedLength(view: string, text: string, cut: number, sanitize: (text: string) => string): number {
	if (cut >= view.length) return text.length;
	if (cut <= 0) return 0;
	const rest = sanitize(view.slice(cut));
	if (text.endsWith(rest)) return text.length - rest.length;
	// The rest masks differently on its own (a secret straddles the cut, or a match needs what precedes it): the
	// cut sits where `text` stops repeating the masked start.
	const start = sanitize(view.slice(0, cut));
	let same = 0;
	while (same < start.length && start.charCodeAt(same) === text.charCodeAt(same)) same++;
	return same;
}

/**
 * Per-output memory turning successive views of a growing output into {@link LiveOutputFrame}s, for a consumer
 * that appends each frame's new output instead of keeping its repeated view. A frame's report starts where the
 * previous one's ended and ends where the view's masking is settled, both found in the raw view and carried into
 * the masked one: a mask that changes a secret's length shifts neither, and a secret that arrives across two
 * frames is reported once, masked, by the frame that completes it.
 */
export class LiveOutputFrames {
	readonly #sanitize?: (text: string) => string;
	readonly #settledEnd?: (text: string, from?: number) => number;
	/** Characters at the end of the previous view that no frame reported; undefined before the first frame. */
	#unreported: number | undefined;

	/**
	 * `sanitize` masks a view's secrets; `settledEnd` is where its masking is settled, scanning from `from` (see
	 * `SecretObfuscator.streamPrefixEnd`). Without `settledEnd` every view is settled to its end.
	 */
	constructor(sanitize?: (text: string) => string, settledEnd?: (text: string, from?: number) => number) {
		this.#sanitize = sanitize;
		this.#settledEnd = settledEnd;
	}

	/**
	 * The frame of `view`, whose last `fresh` characters are output the stream gained since the previous view.
	 * `verbatim`: characters at the end of `view` that are the stream as written (a head window and an elision
	 * marker may precede them); output that rolled out of them between two frames is never reported.
	 */
	frame(view: string, fresh: number, verbatim = view.length): LiveOutputFrame {
		const unreported = this.#unreported;
		const start = unreported === undefined ? 0 : Math.max(view.length - verbatim, view.length - fresh - unreported);
		const end = this.#settledEnd?.(view, start) ?? view.length;
		this.#unreported = view.length - end;
		const sanitize = this.#sanitize;
		const text = sanitize?.(view) ?? view;
		if (!sanitize || text === view) return { text, newChars: end - start, heldChars: view.length - end };
		const reportedEnd = maskedLength(view, text, end, sanitize);
		const reportedStart = start === end ? reportedEnd : maskedLength(view, text, start, sanitize);
		return { text, newChars: reportedEnd - reportedStart, heldChars: text.length - reportedEnd };
	}

	/** Forget earlier frames: the next one reports its whole settled view, as for output that was replaced. */
	reset(): void {
		this.#unreported = undefined;
	}
}

// =============================================================================
// TailBuffer — ring-style tail buffer with lazy joining
// =============================================================================

const MAX_PENDING = 10;

/** Byte-bounded rolling text window with lazy chunk joining. */
export class TailBuffer {
	#pending: string[] = [];
	#pos = 0; // byte count of the currently-held tail (after trims)
	// `#pending[0]` and its byte count. Clean = well-formed and `#headBytes` is its exact
	// UTF-8 length (a head compacted from chunks that split a surrogate pair is neither).
	#headBytes = 0;
	#headClean = true;
	// Every chunk after `#pending[0]` is well-formed (no lone surrogates).
	#restWellFormed = true;
	#written = 0;

	constructor(readonly maxBytes: number) {}

	/**
	 * UTF-16 code units appended so far, counting what the window dropped. For a `mark` read earlier, the
	 * last `written - mark` code units of {@link text} (as many as it holds) are the output appended since,
	 * even when the window reads the same as at the mark: a repeated line rolled it.
	 */
	get written(): number {
		return this.#written;
	}

	append(text: string): void {
		if (!text) return;
		this.#written += text.length;

		const max = this.maxBytes;
		if (max === 0) {
			this.#setHead("", 0, true);
			return;
		}

		const n = Buffer.byteLength(text, "utf-8");

		// If the incoming chunk alone is >= budget, it fully dominates the tail.
		if (n >= max) {
			const { text: t, bytes } = truncateTailBytes(text, max);
			// A chunk of exactly `max` bytes comes back verbatim, lone surrogates included.
			this.#setHead(t, bytes, t.isWellFormed());
			return;
		}

		if (this.#pending.length === 0) {
			this.#setHead(text, n, text.isWellFormed());
		} else {
			this.#pos += n;
			this.#pending.push(text);
			if (this.#restWellFormed && !text.isWellFormed()) this.#restWellFormed = false;
			if (this.#pending.length > MAX_PENDING) this.#compact();
		}

		// Trim when we exceed 2× budget to amortize cost.
		if (this.#pos > max * 2) this.#trimTo(max);
	}

	text(): string {
		const max = this.maxBytes;
		this.#trimTo(max);
		return this.#flush();
	}

	bytes(): number {
		const max = this.maxBytes;
		this.#trimTo(max);
		return this.#pos;
	}

	// -- private ---------------------------------------------------------------

	/** Replace the whole buffer with a single chunk. */
	#setHead(text: string, bytes: number, clean: boolean): void {
		this.#pending[0] = text;
		this.#pending.length = 1;
		this.#pos = bytes;
		this.#headBytes = bytes;
		this.#headClean = clean;
		this.#restWellFormed = true;
	}

	#compact(): void {
		this.#pending[0] = this.#pending.join("");
		this.#pending.length = 1;
		this.#headBytes = this.#pos;
		this.#headClean = this.#headClean && this.#restWellFormed;
		this.#restWellFormed = true;
	}

	#flush(): string {
		if (this.#pending.length === 0) return "";
		if (this.#pending.length > 1) this.#compact();
		return this.#pending[0];
	}

	#trimTo(max: number): void {
		if (max === 0) {
			this.#setHead("", 0, true);
			return;
		}
		if (this.#pos <= max) return;

		// Steady state (one `text()` per appended chunk): the overflow lies inside the
		// already-trimmed head, so only the head's front is cut and the chunks after it
		// are kept verbatim instead of re-encoding the whole window. Those chunks must be
		// well-formed: the full path round-trips them through UTF-8, which rewrites lone
		// surrogates (and heals pairs split across chunk boundaries).
		const restBytes = this.#pos - this.#headBytes;
		if (restBytes < max && this.#restWellFormed) {
			const head = this.#pending[0];
			const keep = max - restBytes;
			const drop = this.#headBytes - keep;
			if (head.length === this.#headBytes) {
				// All-ASCII head: byte offsets are char offsets and every byte is a boundary.
				this.#pending[0] = head.slice(drop);
				this.#headBytes = keep;
			} else if (this.#headClean && drop <= keep) {
				// Walk code points to the first boundary at or after `drop` bytes.
				let dropped = 0;
				let index = 0;
				while (dropped < drop) {
					const code = head.charCodeAt(index);
					if (code < 0x80) {
						dropped += 1;
						index += 1;
					} else if (code < 0x800) {
						dropped += 2;
						index += 1;
					} else if (code >= 0xd800 && code <= 0xdbff) {
						// Well-formed, so a high surrogate always starts a pair.
						dropped += 4;
						index += 2;
					} else {
						dropped += 3;
						index += 1;
					}
				}
				this.#pending[0] = head.slice(index);
				this.#headBytes -= dropped;
			} else {
				// A head that already fits comes back verbatim, lone surrogates included.
				const { text, bytes } = truncateTailBytes(head, keep);
				this.#pending[0] = text;
				this.#headBytes = bytes;
				this.#headClean = text.isWellFormed();
				this.#pos = this.#headBytes + restBytes;
				return;
			}
			this.#headClean = true;
			this.#pos = this.#headBytes + restBytes;
			return;
		}

		const { text, bytes } = truncateTailBytes(this.#flush(), max);
		this.#setHead(text, bytes, text.isWellFormed());
	}
}

// =============================================================================
// OutputSink — line-buffered output with file spill support
// =============================================================================

/** Captures bounded inline output while optionally preserving a full artifact. */
export class OutputSink {
	#buffer = "";
	#bufferBytes = 0;
	/** The overflowed tail window may exceed its budget until {@link #trimTail} runs. */
	#tailUntrimmed = false;
	#head = "";
	#headBytes = 0;
	#headLines = 0; // newline count inside #head
	#headRetentionDisabled = false;
	#totalLines = 0; // newline count
	#totalBytes = 0;
	/** Inline characters stored so far (head and tail windows), counting what the windows later dropped. */
	#storedChars = 0;
	/** `#storedChars` at the last {@link livePreview}. */
	#previewedChars = 0;
	/** What earlier {@link livePreview} frames reported. */
	readonly #liveFrames: LiveOutputFrames;
	#sawData = false;
	#truncated = false;
	#lastChunkTime = 0;
	#pendingChunk = "";
	#pendingCarriageReturn = false;
	#pendingChunkTimer: Timer | undefined;

	// Per-line column cap streaming state (persists across `push` calls so a
	// long line split across chunks still trips the same trigger).
	#currentLineBytes = 0;
	#columnEllipsisAdded = false;
	#columnDroppedBytes = 0;
	#columnTruncatedLines = 0;
	#columnFirstCutLine = 0;
	#columnLastCutLine = 0;
	/** Set once a cut line's number may not match the artifact; the range is then withheld. */
	#columnCutLinesUnmapped = false;
	#file?: {
		artifactId: string;
		sink: Bun.FileSink;
	};

	/** Set by the first chunk that needs the artifact; every later chunk is mirrored too. */
	#spilling = false;
	/** Capped artifact bytes held while the spill file is claimed and opened. */
	#pendingFileWrites?: string[];
	/** In-flight claim and open, awaited by finalize/dispose so a fd opened by a late chunk is still released. */
	#fileCreation?: Promise<void>;
	/** Set once the spill file has been closed; guards double-close and post-finalize resurrection. */
	#finalized = false;
	#fileFinalization?: Promise<void>;
	#artifactError?: OutputArtifactError;
	#pendingArtifactWrites?: Set<Promise<void>>;

	/** Cleared when a claim comes back empty, so later chunks stop mirroring. */
	#allocateArtifact?: ArtifactAllocator;
	readonly #sanitizeOutput?: (text: string) => string;
	#privateArtifactChunks?: string[];
	readonly #spillThreshold: number;
	readonly #headLimit: number;
	readonly #onChunk?: (chunk: string) => void;
	readonly #chunkThrottleMs: number;
	readonly #maxColumns: number;

	// Artifact-on-disk cap. When `#artifactMaxBytes > 0` the file sink owns a
	// head budget + a rolling tail buffer; once the head is closed, subsequent
	// chunks are diverted into `#artifactTailRing` (trimmed back to
	// `#artifactTailBudget` whenever it outgrows the budget by
	// `#artifactTailSlack`). On `dump()` the tail is flushed back to the sink
	// behind a `[ARTIFACT TRUNCATED: …]` notice. `0` disables the cap.
	readonly #artifactMaxBytes: number;
	readonly #artifactHeadBudget: number;
	readonly #artifactTailBudget: number;
	/** Overshoot tolerated before trimming, so trimming costs amortized O(1) per byte instead of O(budget) per chunk. */
	readonly #artifactTailSlack: number;
	#artifactHeadBytesWritten = 0;
	#artifactHeadClosed = false;
	#artifactTailRing = "";
	#artifactTailRingBytes = 0;
	#artifactTailIncomingBytes = 0;
	/** Bytes the cap dropped from the artifact middle, recorded when the tail is flushed. */
	#artifactElidedBytes = 0;
	constructor(options?: OutputSinkOptions) {
		const {
			allocateArtifact,
			sanitizeOutput,
			streamPrefixEnd,
			spillThreshold = DEFAULT_MAX_BYTES,
			headBytes = 0,
			maxColumns = 0,
			onChunk,
			chunkThrottleMs = 0,
			artifactMaxBytes = ARTIFACT_DEFAULT_MAX_BYTES,
			artifactHeadBytes,
		} = options ?? {};
		this.#allocateArtifact = allocateArtifact;
		this.#sanitizeOutput = sanitizeOutput;
		this.#liveFrames = new LiveOutputFrames(sanitizeOutput, streamPrefixEnd);
		this.#spillThreshold = spillThreshold;
		this.#headLimit = Math.max(0, Math.min(headBytes, Math.floor(spillThreshold / 3)));
		this.#maxColumns = Math.max(0, maxColumns);
		this.#onChunk = onChunk;
		this.#chunkThrottleMs = chunkThrottleMs;
		this.#artifactMaxBytes = Math.max(0, artifactMaxBytes);
		// The default head yields to the rolling tail on small caps: it takes at
		// most half, so the most recent output is always kept.
		const headBytesRequested =
			artifactHeadBytes ?? Math.min(ARTIFACT_DEFAULT_HEAD_BYTES, Math.floor(this.#artifactMaxBytes / 2));
		this.#artifactHeadBudget = Math.max(0, Math.min(headBytesRequested, this.#artifactMaxBytes));
		this.#artifactTailBudget = Math.max(0, this.#artifactMaxBytes - this.#artifactHeadBudget);
		this.#artifactTailSlack = Math.min(this.#artifactTailBudget, ARTIFACT_TAIL_MAX_SLACK_BYTES);
	}

	/**
	 * Converts carriage-return progress updates into line boundaries while
	 * collapsing CRLF to one newline. A trailing CR is held until the next
	 * chunk so split CRLF sequences do not create blank lines.
	 */
	#normalizeCarriageReturns(text: string): string {
		if (text.length === 0 || (!this.#pendingCarriageReturn && !text.includes(CR))) return text;

		let cursor = 0;
		let normalized = "";
		if (this.#pendingCarriageReturn) {
			this.#pendingCarriageReturn = false;
			normalized = NL;
			if (text.startsWith(NL)) cursor = 1;
		}

		while (cursor < text.length) {
			const carriageReturn = text.indexOf(CR, cursor);
			if (carriageReturn === -1) {
				normalized += text.substring(cursor);
				break;
			}
			normalized += text.substring(cursor, carriageReturn);
			if (carriageReturn === text.length - 1) {
				this.#pendingCarriageReturn = true;
				break;
			}
			normalized += NL;
			cursor = text.startsWith(NL, carriageReturn + 1) ? carriageReturn + 2 : carriageReturn + 1;
		}
		return normalized;
	}

	/**
	 * Push a chunk of output. The buffer management and onChunk callback run
	 * synchronously; onChunk fires after the chunk is stored, so {@link preview}
	 * already includes it. File sink writes are deferred and serialized internally.
	 *
	 * `inline` substitutes a bounded representation for the in-memory buffer and
	 * live preview while the complete chunk is mirrored to the artifact.
	 * `emitInline: false` keeps that representation out of the live callback.
	 */
	push(chunk: string, options?: { inline?: string; emitInline?: boolean }): void {
		if (this.#finalized) return;
		chunk = sanitizeWithOptionalSixelPassthrough(chunk, text => sanitizeText(this.#normalizeCarriageReturns(text)));
		const inline = options?.inline;
		const substituted = inline !== undefined;
		const inlineChunk = inline === undefined ? chunk : sanitizeText(inline);

		this.#store(chunk, inlineChunk, substituted);

		// Throttled onChunk: coalesce chunks arriving inside the throttle window.
		// A timer flushes quiet tails at the throttle boundary; dump() catches a
		// final pending chunk when the process exits before that timer fires.
		// Live preview gets the inline (pre-cap) chunk so the TUI never lags behind
		// what reached the in-memory sink — the column cap is for the persisted LLM view.
		if (this.#onChunk && options?.emitInline !== false && inlineChunk.length > 0) {
			const now = Date.now();
			if (now - this.#lastChunkTime >= this.#chunkThrottleMs) {
				this.#emitPendingChunkWith(inlineChunk, now);
			} else {
				this.#pendingChunk += inlineChunk;
				this.#schedulePendingChunkFlush();
			}
		}
	}

	/** Count, cap, mirror, and retain one sanitized chunk. */
	#store(chunk: string, inlineChunk: string, substituted: boolean): void {
		const rawBytes = Buffer.byteLength(chunk, "utf-8");
		this.#totalBytes += rawBytes;
		// Line the chunk starts on, as numbered in the artifact; 0 when the capped
		// inline text is a substitute whose lines do not map onto the artifact.
		const firstLine = substituted ? 0 : this.#totalLines + 1;

		if (chunk.length > 0) {
			this.#sawData = true;
			this.#totalLines += countNewlines(chunk);
		}

		const inlineBytes = substituted ? Buffer.byteLength(inlineChunk, "utf-8") : rawBytes;
		// Per-line column cap. State persists across chunks so a mid-line split
		// still respects the budget. Operates on the inline chunk; the complete
		// chunk is mirrored to the artifact before any cap is applied.
		const capped = this.#maxColumns > 0 ? this.#applyColumnCap(inlineChunk, firstLine) : inlineChunk;
		const cappedBytes = capped === inlineChunk ? inlineBytes : Buffer.byteLength(capped, "utf-8");
		const cappedThisChunk = cappedBytes < inlineBytes;
		if (substituted) this.#truncated = true;

		// Mirror the complete chunk to the artifact file whenever the inline
		// representation differs, overflows memory, hits the column cap, or a
		// prior chunk already started the spill.
		if (
			this.#allocateArtifact &&
			(this.#spilling || substituted || cappedThisChunk || this.#willOverflow(cappedBytes))
		) {
			this.#writeToFile(chunk);
		}
		if (cappedBytes === 0) return;
		this.#storedChars += capped.length;

		// Head retention: drain the (capped) chunk into #head until the budget is
		// exhausted, then forward any leftover to the tail buffer.
		let tailChunk = capped;
		let tailBytes = cappedBytes;
		if (this.#headLimit > 0 && !this.#headRetentionDisabled && this.#headBytes < this.#headLimit) {
			const room = this.#headLimit - this.#headBytes;
			if (cappedBytes <= room) {
				this.#head += capped;
				this.#headBytes += cappedBytes;
				this.#headLines += countNewlines(capped);
				return;
			}
			// Split: head takes a UTF-8-safe prefix; remainder flows to tail.
			const headSlice = truncateHeadBytes(capped, room);
			if (headSlice.bytes > 0) {
				this.#head += headSlice.text;
				this.#headBytes += headSlice.bytes;
				this.#headLines += countNewlines(headSlice.text);
				tailChunk = capped.substring(headSlice.text.length);
				tailBytes = cappedBytes - headSlice.bytes;
			}
		}

		this.#pushTail(tailChunk, tailBytes);
	}

	/**
	 * Apply the per-line byte cap to `chunk`, dropping bytes that would push the
	 * current line beyond `#maxColumns`. Emits a single `…` once a line trips the
	 * cap; subsequent bytes are skipped until the next `\n`. State persists
	 * across calls so a long line split across chunks still produces one marker.
	 */
	#applyColumnCap(chunk: string, firstLine: number): string {
		if (chunk.length === 0) return chunk;
		if (!this.#columnEllipsisAdded && this.#fitsColumnCap(chunk)) return chunk;
		const max = this.#maxColumns;
		const parts: string[] = [];
		let cursor = 0;
		let line = firstLine;
		while (cursor < chunk.length) {
			const nlIdx = chunk.indexOf(NL, cursor);
			const segEnd = nlIdx === -1 ? chunk.length : nlIdx;
			if (segEnd > cursor) {
				const segment = chunk.substring(cursor, segEnd);
				if (this.#columnEllipsisAdded) {
					// Past the cap; drop until newline.
					this.#columnDroppedBytes += Buffer.byteLength(segment, "utf-8");
				} else {
					const segBytes = Buffer.byteLength(segment, "utf-8");
					const remaining = max - this.#currentLineBytes;
					if (segBytes <= remaining) {
						parts.push(segment);
						this.#currentLineBytes += segBytes;
					} else {
						// First overflow on this line: keep what fits, append ellipsis,
						// arm the skip-until-newline flag.
						const ellipsisBytes = 3; // "…" in UTF-8
						const headRoom = Math.max(0, remaining - ellipsisBytes);
						let kept = "";
						let keptBytes = 0;
						if (headRoom > 0) {
							const sliced = truncateHeadBytes(segment, headRoom);
							kept = sliced.text;
							keptBytes = sliced.bytes;
							parts.push(kept);
						}
						parts.push(ELLIPSIS);
						this.#columnDroppedBytes += segBytes - keptBytes;
						this.#columnTruncatedLines++;
						if (line > 0) {
							if (this.#columnFirstCutLine === 0) this.#columnFirstCutLine = line;
							this.#columnLastCutLine = line;
						} else {
							this.#columnCutLinesUnmapped = true;
						}
						this.#currentLineBytes += keptBytes + ellipsisBytes;
						this.#columnEllipsisAdded = true;
					}
				}
			}
			if (nlIdx === -1) break;
			parts.push(NL);
			this.#currentLineBytes = 0;
			this.#columnEllipsisAdded = false;
			cursor = nlIdx + 1;
			if (line > 0) line++;
		}
		return parts.join("");
	}

	/**
	 * Fast path for {@link #applyColumnCap}: when every line segment fits the
	 * remaining cap even at the 3-bytes-per-code-unit UTF-8 worst case, the
	 * chunk passes through unchanged and only the trailing line width is
	 * measured. Returns false (state untouched) when any line might trip the cap.
	 */
	#fitsColumnCap(chunk: string): boolean {
		const max = this.#maxColumns;
		let room = max - this.#currentLineBytes;
		let cursor = 0;
		for (;;) {
			const nlIdx = chunk.indexOf(NL, cursor);
			const segEnd = nlIdx === -1 ? chunk.length : nlIdx;
			if ((segEnd - cursor) * 3 > room) return false;
			if (nlIdx === -1) break;
			cursor = nlIdx + 1;
			room = max;
		}
		if (cursor === 0) {
			this.#currentLineBytes += Buffer.byteLength(chunk, "utf-8");
		} else {
			this.#currentLineBytes = cursor === chunk.length ? 0 : Buffer.byteLength(chunk.substring(cursor), "utf-8");
		}
		return true;
	}

	// The rolling tail budget is whatever the head window has not consumed of
	// the inline budget: `spillThreshold - #headBytes`. While the head window
	// fills it shrinks toward `spillThreshold - headLimit`; after `replace()`
	// (head cleared) it grows back to the full threshold. This keeps
	// `head + tail <= spillThreshold`, so the composed dump body fits the
	// inline byte cap by construction.

	#willOverflow(dataBytes: number): boolean {
		// Triggers file mirroring as soon as the next chunk would push us over
		// the tail budget — i.e. the first byte that could be lost from memory.
		return this.#bufferBytes + dataBytes > this.#spillThreshold - this.#headBytes;
	}

	#pushTail(chunk: string, dataBytes: number): void {
		if (dataBytes === 0) return;

		const threshold = Math.max(0, this.#spillThreshold - this.#headBytes);
		const willOverflow = this.#bufferBytes + dataBytes > threshold;

		if (!willOverflow) {
			this.#buffer += chunk;
			this.#bufferBytes += dataBytes;
			return;
		}

		// Overflow: keep only a tail window in memory.
		this.#truncated = true;

		// Avoid creating a giant intermediate string when chunk alone dominates.
		if (dataBytes >= threshold) {
			const { text, bytes } = truncateTailBytes(chunk, threshold);
			this.#buffer = text;
			this.#bufferBytes = bytes;
			this.#tailUntrimmed = false;
			return;
		}
		// Amortize the trim: let the window grow to 2× the budget before cutting it
		// back, so steady-state chunks cost an append instead of a window copy.
		// `#trimTail()` restores the exact budget before the buffer is read.
		this.#buffer += chunk;
		this.#bufferBytes += dataBytes;
		this.#tailUntrimmed = true;
		if (this.#bufferBytes > threshold * 2) this.#trimTail();
	}

	/** Cut an overflowed tail window back to the current tail budget. */
	#trimTail(): void {
		if (!this.#tailUntrimmed) return;
		this.#tailUntrimmed = false;
		const threshold = Math.max(0, this.#spillThreshold - this.#headBytes);
		if (this.#bufferBytes <= threshold) return;
		const { text, bytes } = truncateTailBytes(this.#buffer, threshold);
		this.#buffer = text;
		this.#bufferBytes = bytes;
	}

	/**
	 * Write a chunk to the artifact file. The first call claims the file
	 * asynchronously; every byte flows through {@link #emitToSink}, which owns
	 * the head + tail cap, so artifacts cannot grow beyond `#artifactMaxBytes`
	 * on disk and bytes queued during the claim stay bounded the same way.
	 */
	#writeToFile(chunk: string): void {
		if (this.#artifactError) return;
		if (!this.#spilling && this.#allocateArtifact) {
			this.#spilling = true;
			this.#pendingFileWrites = [];
			// Nothing was cut before the first spill, so the inline windows still
			// hold every earlier byte verbatim; they lead the artifact.
			this.#emitToSink(this.#head);
			this.#emitToSink(this.#buffer);
			this.#fileCreation = this.#createFileSink(this.#allocateArtifact);
		}
		this.#emitToSink(chunk);
	}

	/**
	 * Cap-aware sink writer. Bytes flow into the head window verbatim until the
	 * budget is exhausted; subsequent bytes are diverted into a rolling tail
	 * ring, evicted from the front so total RAM stays bounded by
	 * `#artifactTailBudget`. `dump()` replays the ring behind a single notice
	 * line before closing the sink.
	 *
	 * When the cap is disabled (`#artifactMaxBytes === 0`) this collapses to a
	 * straight pass-through, preserving the historical "stream everything"
	 * contract.
	 */
	#emitToSink(chunk: string): void {
		if (this.#artifactError || chunk.length === 0) return;
		if (this.#artifactMaxBytes === 0) {
			this.#writeArtifact(chunk);
			return;
		}
		const chunkBytes = Buffer.byteLength(chunk, "utf-8");
		const room = this.#artifactHeadClosed ? 0 : this.#artifactHeadBudget - this.#artifactHeadBytesWritten;
		if (room >= chunkBytes) {
			this.#writeArtifact(chunk);
			this.#artifactHeadBytesWritten += chunkBytes;
			return;
		}
		let overflow = chunk;
		if (room > 0) {
			const headSlice = truncateHeadBytes(chunk, room);
			if (headSlice.bytes > 0) {
				this.#writeArtifact(headSlice.text);
				this.#artifactHeadBytesWritten += headSlice.bytes;
			}
			// Even when UTF-8 boundary safety leaves a few bytes of nominal room,
			// this chunk has already overflowed the head window. Close it now so a
			// later small ASCII chunk cannot be written before this overflow tail.
			this.#artifactHeadClosed = true;
			overflow = chunk.substring(headSlice.text.length);
		}
		if (overflow.length === 0 || this.#artifactTailBudget === 0) {
			// No tail budget: count the dropped bytes so the notice reflects them.
			if (overflow.length > 0) {
				this.#artifactTailIncomingBytes += Buffer.byteLength(overflow, "utf-8");
			}
			return;
		}
		this.#pushArtifactTail(overflow);
	}

	#pushArtifactTail(chunk: string): void {
		if (this.#artifactError) return;
		const chunkBytes = Buffer.byteLength(chunk, "utf-8");
		this.#artifactTailIncomingBytes += chunkBytes;
		const budget = this.#artifactTailBudget;
		if (chunkBytes >= budget) {
			// Chunk alone dominates — keep only its tail slice.
			const { text, bytes } = truncateTailBytes(chunk, budget);
			this.#artifactTailRing = text;
			this.#artifactTailRingBytes = bytes;
			return;
		}
		this.#artifactTailRing += chunk;
		this.#artifactTailRingBytes += chunkBytes;
		if (this.#artifactTailRingBytes > budget + this.#artifactTailSlack) this.#trimArtifactTail();
	}

	#trimArtifactTail(): void {
		if (this.#artifactTailRingBytes <= this.#artifactTailBudget) return;
		const { text, bytes } = truncateTailBytes(this.#artifactTailRing, this.#artifactTailBudget);
		this.#artifactTailRing = text;
		this.#artifactTailRingBytes = bytes;
	}

	#recordArtifactError(operation: OutputArtifactError): void {
		this.#artifactError ??= operation;
		this.#pendingFileWrites = undefined;
		this.#privateArtifactChunks = undefined;
		this.#artifactTailRing = "";
		this.#artifactTailRingBytes = 0;
	}

	#writeArtifact(chunk: string, operation: OutputArtifactError = "write"): void {
		if (this.#artifactError) return;
		if (this.#sanitizeOutput) {
			// Chunk boundaries are not credential boundaries. Hold the retained
			// artifact in memory, under the same head/tail capture budget, until
			// it can be masked as one string. Never send these bytes to the writer.
			if (this.#file || this.#pendingFileWrites) (this.#privateArtifactChunks ??= []).push(chunk);
			return;
		}
		this.#writeArtifactChunk(chunk, operation);
	}

	#writeArtifactChunk(chunk: string, operation: OutputArtifactError): void {
		if (!this.#file) {
			// Still claiming the spill file; dropped if the claim comes back empty.
			this.#pendingFileWrites?.push(chunk);
			return;
		}
		try {
			const written = this.#file.sink.write(chunk);
			if (typeof written !== "number") {
				const writes = (this.#pendingArtifactWrites ??= new Set());
				const pending = written.then(
					() => {
						writes.delete(pending);
					},
					() => {
						writes.delete(pending);
						this.#recordArtifactError(operation);
					},
				);
				writes.add(pending);
			}
		} catch {
			this.#recordArtifactError(operation);
		}
	}

	/** Claim and open the spill file, then drain the bytes queued meanwhile. An empty claim stops mirroring. */
	async #createFileSink(allocate: ArtifactAllocator): Promise<void> {
		try {
			const { id, path } = await allocate();
			if (!id || !path) {
				this.#allocateArtifact = undefined;
				this.#pendingFileWrites = undefined;
				this.#privateArtifactChunks = undefined;
				return;
			}
			// Bun's Windows FileSink defers the open: an unopenable target (e.g. a
			// directory) only fails on the first write, misreported as a write
			// failure. Probe the open eagerly so it stays classified — and terminal.
			if (process.platform === "win32") fs.closeSync(fs.openSync(path, "w"));
			this.#file = { artifactId: id, sink: Bun.file(path).writer() };
			const queued = this.#pendingFileWrites ?? [];
			this.#pendingFileWrites = undefined;
			for (const chunk of queued) this.#writeArtifact(chunk);
		} catch {
			this.#recordArtifactError("open");
		}
	}

	createInput(): WritableStream<Uint8Array | string> {
		const dec = new TextDecoder("utf-8", { ignoreBOM: true });
		const finalize = () => {
			this.push(dec.decode());
		};
		return new WritableStream({
			write: chunk => {
				this.push(typeof chunk === "string" ? chunk : dec.decode(chunk, { stream: true }));
			},
			close: finalize,
			abort: finalize,
		});
	}

	/**
	 * Replace the in-memory buffer with the given text. Used when an upstream
	 * minimizer rewrites the captured output after the raw bytes have already
	 * been streamed.
	 * The replacement is held to the per-line column cap like streamed output.
	 *
	 * After this call the buffer is authoritative: streaming counters realign
	 * to the replacement, the retained head window is cleared, and head
	 * retention is disabled so subsequent `push()` calls append directly to the
	 * tail buffer instead of repopulating the (now meaningless) head window
	 * — which would otherwise reorder content and trip the middle-elision
	 * branch in `dump()` against stale totals.
	 */
	replace(text: string): void {
		this.#clearPendingChunkTimer();
		this.#currentLineBytes = 0;
		this.#columnEllipsisAdded = false;
		this.#columnDroppedBytes = 0;
		this.#columnTruncatedLines = 0;
		// The artifact keeps the replaced stream, so later line numbers no longer match it.
		this.#columnCutLinesUnmapped = true;
		const capped = this.#maxColumns > 0 ? this.#applyColumnCap(text, 0) : text;
		this.#buffer = capped;
		this.#bufferBytes = Buffer.byteLength(capped, "utf-8");
		this.#tailUntrimmed = false;
		this.#head = "";
		this.#headBytes = 0;
		this.#headLines = 0;
		this.#headRetentionDisabled = true;
		this.#totalBytes = Buffer.byteLength(text, "utf-8");
		this.#totalLines = countNewlines(text);
		this.#sawData = text.length > 0;
		this.#truncated = false;
		this.#pendingChunk = "";
		this.#pendingCarriageReturn = false;
		// The view no longer extends what live frames showed: the next one reports it whole.
		this.#liveFrames.reset();
	}

	#clearPendingChunkTimer(): void {
		if (!this.#pendingChunkTimer) return;
		clearTimeout(this.#pendingChunkTimer);
		this.#pendingChunkTimer = undefined;
	}

	#emitPendingChunkWith(chunk: string, now: number): void {
		this.#clearPendingChunkTimer();
		this.#lastChunkTime = now;
		const merged = this.#pendingChunk + chunk;
		this.#pendingChunk = "";
		this.#onChunk?.(merged);
	}

	#flushPendingChunk(): void {
		if (this.#pendingChunk.length === 0) {
			this.#clearPendingChunkTimer();
			return;
		}
		this.#emitPendingChunkWith("", Date.now());
	}

	#schedulePendingChunkFlush(): void {
		if (this.#chunkThrottleMs <= 0 || this.#pendingChunkTimer) return;
		const elapsed = Date.now() - this.#lastChunkTime;
		const delay = Math.max(0, this.#chunkThrottleMs - elapsed);
		this.#pendingChunkTimer = setTimeout(() => {
			this.#pendingChunkTimer = undefined;
			this.#flushPendingChunk();
		}, delay);
	}

	/**
	 * Replay the rolling tail ring back into the artifact sink. When bytes
	 * were actually dropped from the middle (the head budget was exhausted
	 * *and* the tail ring evicted), a single `[ARTIFACT TRUNCATED: …]`
	 * notice is injected between head and tail so a reader of
	 * `local://<id>.log` understands the gap. When the total stream simply
	 * spilled past the head budget but still fits below `artifactMaxBytes`,
	 * `droppedBytes` is zero — head + tail together are the verbatim stream
	 * and the notice is suppressed so we don't corrupt the artifact with a
	 * misleading "0 B elided" marker (PR #2083 review by codex).
	 *
	 * No-op when the cap was never hit at all (head budget never exhausted,
	 * tail ring empty).
	 */
	#flushArtifactTailIfCapped(): void {
		if (!this.#file || this.#artifactError) return;
		if (this.#artifactMaxBytes === 0) return;
		this.#trimArtifactTail();
		const tailBytes = this.#artifactTailRingBytes;
		const droppedBytes = Math.max(0, this.#artifactTailIncomingBytes - tailBytes);
		if (tailBytes === 0 && droppedBytes === 0) return;

		if (droppedBytes > 0) {
			this.#artifactElidedBytes = droppedBytes;
			const headWritten = this.#artifactHeadBytesWritten;
			const totalCapped = headWritten + this.#artifactTailIncomingBytes;
			const headSep = headWritten > 0 ? "\n" : "";
			const tailSep = tailBytes > 0 && !this.#artifactTailRing.startsWith("\n") ? "\n" : "";
			const notice =
				`${headSep}[ARTIFACT TRUNCATED: kept first ${formatBytes(headWritten)} + last ${formatBytes(tailBytes)} ` +
				`of ${formatBytes(totalCapped)}; ${formatBytes(droppedBytes)} elided from the middle]${tailSep}`;
			this.#writeArtifact(notice, "flush");
		}
		if (tailBytes > 0) {
			this.#writeArtifact(this.#artifactTailRing, "flush");
		}
	}

	/**
	 * Current inline view without finalizing: the body {@link dump} would
	 * return right now (head + elision marker + rolling tail), minus any notice
	 * and minus the newline `dump()` appends after output that ends in a bare
	 * carriage return. Each call trims the rolling tail to its budget (a copy
	 * of the tail window once it overflowed), so call it from a throttled
	 * onChunk (`chunkThrottleMs`), not once per raw chunk.
	 */
	preview(): string {
		const { body } = this.#composeBody();
		return this.#sanitizeOutput?.(body) ?? body;
	}

	/**
	 * {@link preview} as a live frame ({@link LiveOutputFrames}), with the output in it no earlier call
	 * reported: the whole view the first time and after {@link replace}, then what the stream gained since,
	 * as far back as the view keeps the stream verbatim (output that passed through the rolling tail between
	 * two calls never shows), up to where `streamPrefixEnd` settles the masking.
	 */
	livePreview(): LiveOutputFrame {
		const { body, tailChars } = this.#composeBody();
		const fresh = this.#storedChars - this.#previewedChars;
		this.#previewedChars = this.#storedChars;
		return this.#liveFrames.frame(body, fresh, tailChars);
	}

	/**
	 * Compose the visible output. With head retention, splice head + marker +
	 * tail when content was elided. Otherwise return the rolling buffer.
	 */
	#composeBody(): {
		body: string;
		/** Length of the end of `body` that is the stream's latest output verbatim. */
		tailChars: number;
		outputBytes: number;
		outputLines: number;
		elidedBytes?: number;
		elidedLines?: number;
	} {
		this.#trimTail();
		const totalLines = this.#sawData ? this.#totalLines + 1 : 0;
		const headBytes = this.#headBytes;
		const tailBuf = this.#buffer;
		const tailBytes = this.#bufferBytes;
		const headLines = this.#headLines + (headBytes > 0 && !this.#head.endsWith("\n") ? 1 : 0);
		const tailLines = tailBuf.length > 0 ? countNewlines(tailBuf) + 1 : 0;

		// Bytes that survived the column cap. Middle elision operates on these,
		// so column-dropped bytes don't inflate the "elided from middle" count.
		const effectiveTotalBytes = Math.max(0, this.#totalBytes - this.#columnDroppedBytes);

		if (headBytes > 0 && effectiveTotalBytes > headBytes + tailBytes) {
			// Middle was elided. Emit head + marker + tail, each window cut back to whole lines (a window that is one
			// line fragment stays as is): a line split at the marker reads as two lines, and the counts below would
			// no longer name the source lines shown.
			const headCut = this.#head.endsWith("\n") ? -1 : this.#head.lastIndexOf("\n");
			const head = headCut >= 0 ? this.#head.slice(0, headCut + 1) : this.#head;
			const tailCut = tailBuf.indexOf("\n");
			const tail = tailCut >= 0 && tailCut < tailBuf.length - 1 ? tailBuf.slice(tailCut + 1) : tailBuf;
			const keptHeadBytes = head === this.#head ? headBytes : Buffer.byteLength(head, "utf-8");
			const keptTailBytes = tail === tailBuf ? tailBytes : Buffer.byteLength(tail, "utf-8");
			const keptHeadLines = head === this.#head ? headLines : countNewlines(head);
			const keptTailLines = tail === tailBuf ? tailLines : countNewlines(tail) + 1;
			const elidedBytes = Math.max(0, effectiveTotalBytes - keptHeadBytes - keptTailBytes);
			const elidedLines = Math.max(0, totalLines - keptHeadLines - keptTailLines);
			const marker = formatMiddleElisionMarker(elidedLines, elidedBytes);
			const markerBytes = Buffer.byteLength(marker, "utf-8");
			const headSep = head.endsWith("\n") ? "" : "\n";
			const tailSep = tail.startsWith("\n") ? "" : "\n";
			return {
				body: `${head}${headSep}${marker}${tailSep}${tail}`,
				tailChars: tail.length,
				outputBytes: keptHeadBytes + markerBytes + keptTailBytes + headSep.length + tailSep.length,
				outputLines: keptHeadLines + 1 + keptTailLines,
				elidedBytes,
				elidedLines,
			};
		}
		if (headBytes > 0) {
			// Head + tail combine into the full buffered output (no overlap or elision).
			const body = `${this.#head}${tailBuf}`;
			return {
				body,
				tailChars: body.length,
				outputBytes: headBytes + tailBytes,
				outputLines: body.length > 0 ? countNewlines(body) + 1 : 0,
			};
		}
		return { body: tailBuf, tailChars: tailBuf.length, outputBytes: tailBytes, outputLines: tailLines };
	}

	async dump(notice?: string): Promise<OutputSummary> {
		if (this.#pendingCarriageReturn) {
			this.#pendingCarriageReturn = false;
			this.push(NL);
		}
		const noticeLine = notice ? `[${notice}]\n` : "";

		// Flush any chunk still held back by the throttle so the live preview
		// ends with the complete stream.
		this.#flushPendingChunk();
		const totalLines = this.#sawData ? this.#totalLines + 1 : 0;

		await this.#finalizeFile();

		const { body, outputBytes, outputLines, elidedBytes, elidedLines } = this.#composeBody();
		if (elidedBytes !== undefined) this.#truncated = true;

		const output = `${noticeLine}${body}`;
		return {
			output: this.#sanitizeOutput?.(output) ?? output,
			truncated: this.#truncated,
			totalLines,
			totalBytes: this.#totalBytes,
			outputLines,
			outputBytes,
			elidedBytes,
			elidedLines,
			columnDroppedBytes: this.#columnDroppedBytes > 0 ? this.#columnDroppedBytes : undefined,
			columnTruncatedLines: this.#columnTruncatedLines > 0 ? this.#columnTruncatedLines : undefined,
			columnMax: this.#columnTruncatedLines > 0 ? this.#maxColumns : undefined,
			columnTruncatedRange:
				this.#columnFirstCutLine > 0 && !this.#columnCutLinesUnmapped
					? { first: this.#columnFirstCutLine, last: this.#columnLastCutLine }
					: undefined,
			artifactId: this.#artifactError ? undefined : this.#file?.artifactId,
			artifactElidedBytes:
				this.#artifactError || !this.#file?.artifactId || this.#artifactElidedBytes === 0
					? undefined
					: this.#artifactElidedBytes,
			artifactError: this.#artifactError,
		};
	}

	/**
	 * Flush any capped artifact tail and close the spill file descriptor,
	 * awaiting an in-flight sink creation so a descriptor opened by a late
	 * chunk is still released. Idempotent via {@link #fileFinalization}: the artifact
	 * is finalized exactly once whether the caller reached {@link dump} or
	 * bailed through {@link dispose}. `#file` is left set so {@link dump} can
	 * still read `artifactId` for its summary.
	 */
	#finalizeFile(): Promise<void> {
		if (this.#fileFinalization) return this.#fileFinalization;
		this.#finalized = true;
		return (this.#fileFinalization = this.#closeFile());
	}

	async #closeFile(): Promise<void> {
		if (this.#fileCreation) {
			await this.#fileCreation;
		}
		if (this.#pendingArtifactWrites?.size) await Promise.all(this.#pendingArtifactWrites);
		const file = this.#file;
		if (!file) return;
		// Capture failures must not replace the command's result. Always close,
		// even when tail replay or flushing fails, and never advertise that file.
		try {
			this.#flushArtifactTailIfCapped();
			if (this.#privateArtifactChunks && this.#sanitizeOutput) {
				const chunks = this.#privateArtifactChunks;
				this.#privateArtifactChunks = undefined;
				this.#writeArtifactChunk(this.#sanitizeOutput(chunks.join("")), "flush");
			}
			if (this.#pendingArtifactWrites?.size) await Promise.all(this.#pendingArtifactWrites);
			if (!this.#artifactError) await file.sink.flush();
		} catch {
			this.#recordArtifactError("flush");
		} finally {
			try {
				await file.sink.end();
			} catch {
				this.#recordArtifactError("end");
			}
		}
	}

	/**
	 * Release the artifact spill descriptor on an exit path that skips
	 * {@link dump} — a thrown error or abort. Idempotent and safe in a
	 * `finally`: if {@link dump} already ran this is a no-op, otherwise it
	 * flushes the capped tail and closes the sink so the descriptor is not
	 * leaked until a later unrelated read hits `EMFILE` (issue #6463).
	 */
	async dispose(): Promise<void> {
		this.#clearPendingChunkTimer();
		await this.#finalizeFile();
	}
}

// =============================================================================
// Truncation notice formatting
// =============================================================================

/**
 * Format a truncation notice for tail-truncated output (bash, python, ssh).
 * Returns empty string if not truncated.
 */
export function formatTailTruncationNotice(
	truncation: TruncationResult,
	options: TailTruncationNoticeOptions = {},
): string {
	if (!truncation.truncated) return "";

	const { fullOutputPath, originalContent, suffix = "" } = options;
	const startLine = truncation.totalLines - (truncation.outputLines ?? truncation.totalLines) + 1;
	const endLine = truncation.totalLines;
	const fullOutputPart = fullOutputPath ? `. Full output: ${fullOutputPath}` : "";

	let notice: string;
	if (truncation.lastLinePartial) {
		let lastLineSizePart = "";
		if (originalContent) {
			const lastNl = originalContent.lastIndexOf(NL);
			const lastLine = lastNl === -1 ? originalContent : originalContent.substring(lastNl + 1);
			lastLineSizePart = ` (line is ${formatBytes(Buffer.byteLength(lastLine, "utf-8"))})`;
		}
		notice = `[Showing last ${formatBytes(truncation.outputBytes ?? truncation.totalBytes)} of line ${endLine}${lastLineSizePart}${fullOutputPart}${suffix}]`;
	} else if (truncation.partialByteWindows) {
		notice = `[Showing last ${formatBytes(truncation.outputBytes ?? truncation.totalBytes)} across lines ${startLine}-${endLine} of ${truncation.totalLines}; line ${startLine} is partial${fullOutputPart}${suffix}]`;
	} else {
		notice = `[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}${fullOutputPart}${suffix}]`;
	}

	return `\n\n${notice}`;
}

/**
 * Format a truncation notice for head-truncated output (read tool).
 * Returns empty string if not truncated.
 */
export function formatHeadTruncationNotice(
	truncation: TruncationResult,
	options: HeadTruncationNoticeOptions = {},
): string {
	if (!truncation.truncated) return "";

	const startLineDisplay = options.startLine ?? 1;
	const totalFileLines = options.totalFileLines ?? truncation.totalLines;
	const endLineDisplay = startLineDisplay + (truncation.outputLines ?? truncation.totalLines) - 1;
	const nextOffset = endLineDisplay + 1;
	const notice = `[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines}. Use :${nextOffset}- to continue]`;
	return `\n\n${notice}`;
}

// =============================================================================
// Streaming tail update helper (shared by bash/ssh tools)
// =============================================================================

/**
 * Build an onChunk handler that appends to a TailBuffer and emits a streaming
 * update (when `onUpdate` is defined) with the buffer's current text.
 */
export function streamTailUpdates<TDetails, TInput = unknown>(
	tailBuffer: TailBuffer,
	onUpdate: AgentToolUpdateCallback<TDetails, TInput> | undefined,
): (chunk: string) => void {
	return chunk => {
		tailBuffer.append(chunk);
		if (onUpdate) {
			onUpdate({
				content: [{ type: "text", text: tailBuffer.text() }],
				details: {} as TDetails,
			});
		}
	};
}
