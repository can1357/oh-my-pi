import { type ElidedRange, formatSingleLine, kReadRows, kSpotlightWindow } from "./details/read";
import * as path from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { joinTextContent } from "@oh-my-pi/pi-ai/utils/text-content";
import { countNewlines } from "@oh-my-pi/pi-utils";
import { getEditStore, type OutputRows, recordUnseenSnapshot } from "../edit/store";
import { formatHashlineHeader, formatNumberedLines, splitAddressableFileLines } from "./hashline-format";
import { normalizeToLF } from "../edit/normalize";
import { isMarkdownPath } from "../utils/lang-from-path";
import type { ToolSession } from "../sdk";
import { shapingExperiment } from "../spotlight";
import type { ShapeInput } from "../spotlight/types";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	noTruncResult,
	type TruncationResult,
	truncateHead,
	truncateHeadBytes,
} from "./streaming-output";
import {
	buildLineEntriesWithBlockContext,
	type LineEntry,
	lineEntriesToPlainText,
	spansCoverEveryLine,
	warmBlockContext,
} from "../utils/block-context";
import { type FileDisplayMode, resolveFileDisplayMode } from "../utils/file-display-mode";
import { formatPathRelativeToCwd } from "./path-utils";
import { type LineRange } from "./line-ranges";
import type { ReadToolDetails, ReadTruncationStats } from "./details/read";
import { isRawSelector, type ParsedSelector, resolveTailSelector, selToOffsetLimit } from "./read-selector";
import { formatBytes } from "@oh-my-pi/pi-utils";
import { shortenPath } from "../utils/render-utils";
import { ToolError } from "./tool-errors";
import { resolveArtifactSpillThreshold, resolveInlineByteCapBudget, type TruncationMetaInput } from "./output-meta";
import { toolResult } from "./tool-result";

import { cfgReadRenderMarkdown } from "./settings";

export function toReadTruncationStats(result: TruncationResult): ReadTruncationStats {
	const { content: _content, ...stats } = result;
	return stats;
}

/** Keep descriptive diagnostics out of raw source text while retaining them in the result. */
export function appendReadNotice(text: string, notice: string, details: ReadToolDetails, separator = "\n"): string {
	if (details.raw) {
		(details.notes ??= []).push(notice);
		return text;
	}
	return text ? `${text}${separator}${notice}` : notice;
}

/** Like {@link appendReadNotice}, except a model-facing read whose ranges all miss a non-empty source gets the notice as its body, raw or not. */
export function appendReadBoundsNotice(
	text: string,
	notice: string,
	details: ReadToolDetails,
	allPastNonEmptySource: boolean,
	programmatic = false,
): string {
	return allPastNonEmptySource && !programmatic ? notice : appendReadNotice(text, notice, details);
}

/** Carry raw mode through readers that pass suffix-resolution metadata to the shared prefix emitter. */
export function markRawSuffixResolution(resolution: ReadToolDetails["suffixResolution"], raw: boolean): void {
	if (resolution && raw) resolution.raw = true;
}

function prependLineNumbers(text: string, startNum: number): string {
	const textLines = text.split("\n");
	return textLines.map((line, i) => `${startNum + i}|${line}`).join("\n");
}

export interface HashlineHeaderContext {
	header: string;
	tag: string;
	fullText?: string;
}

export function formatReadHashlineHeader(displayPath: string, tag: string): string {
	// In-workspace reads keep their workspace-relative path (e.g.
	// `src/settings.json`), not just the basename: collapsing to the bare name
	// made a header ambiguous whenever another same-named file exists at cwd —
	// the edit tool would resolve the bare name against cwd, hit the wrong
	// file, and reject the valid edit via the snapshot-tag guard (the authored
	// path exists, so Patcher's tag-path recovery never runs). The relative
	// path stays directly resolvable against cwd and names the file uniquely.
	// Out-of-workspace reads use an absolute displayPath; `shortenPath` keeps
	// `~/.claude/...` (round-trips through resolveToCwd's ~ expansion) instead
	// of leaking the full home path into the read output.
	const anchor = path.isAbsolute(displayPath) ? shortenPath(displayPath) : displayPath;
	return formatHashlineHeader(anchor, tag);
}

function recordFullHashlineContext(
	session: ToolSession,
	absolutePath: string | undefined,
	displayPath: string,
	fullText: string,
	sourceStartLine?: number,
): HashlineHeaderContext | undefined {
	if (!absolutePath || !path.isAbsolute(absolutePath)) return undefined;
	// An excerpt must never replace the backing file's full edit snapshot.
	const normalized = sourceStartLine === undefined ? normalizeToLF(fullText) : undefined;
	const tag = recordUnseenSnapshot(getEditStore(session), absolutePath, normalized);
	if (!tag) return undefined;
	return {
		header: formatReadHashlineHeader(displayPath, tag),
		tag,
		fullText: normalized,
	};
}

export async function readHashlineHeaderContext(
	session: ToolSession,
	absolutePath: string,
	cwd: string,
	displayPath?: string,
): Promise<HashlineHeaderContext> {
	return hashlineHeaderContextForText(session, absolutePath, cwd, await Bun.file(absolutePath).text(), displayPath);
}

/**
 * {@link readHashlineHeaderContext} for a caller that already holds the file's
 * full text, so the file is not reopened just to hash it. Line endings are
 * normalized here, exactly as the reading variant does.
 */
export function hashlineHeaderContextForText(
	session: ToolSession,
	absolutePath: string,
	cwd: string,
	fullText: string,
	displayPath: string = formatPathRelativeToCwd(absolutePath, cwd),
): HashlineHeaderContext {
	const context = recordFullHashlineContext(session, absolutePath, displayPath, fullText);
	if (!context) throw new ToolError(`Cannot record hashline snapshot for non-absolute path: ${absolutePath}`);
	return context;
}

export function hashlineHeaderContext(displayPath: string, tag: string): HashlineHeaderContext {
	return { header: formatReadHashlineHeader(displayPath, tag), tag };
}

export function prependHashlineHeader(text: string, context: HashlineHeaderContext | undefined): string {
	return context ? `${context.header}\n${text}` : text;
}

export function formatTextWithMode(
	text: string,
	startNum: number,
	shouldAddHashLines: boolean,
	shouldAddLineNumbers: boolean,
): string {
	if (shouldAddHashLines) return formatNumberedLines(text, startNum);
	if (shouldAddLineNumbers) return prependLineNumbers(text, startNum);
	return text;
}

export const BRACKET_CONTEXT_ELLIPSIS = "…";

function formatLineEntryWithMode(entry: LineEntry, shouldAddHashLines: boolean, shouldAddLineNumbers: boolean): string {
	if (entry.kind === "ellipsis") return BRACKET_CONTEXT_ELLIPSIS;
	return formatSingleLine(entry.lineNumber, entry.text, shouldAddHashLines, shouldAddLineNumbers);
}

export function formatLineEntriesWithMode(
	entries: readonly LineEntry[],
	shouldAddHashLines: boolean,
	shouldAddLineNumbers: boolean,
): string {
	return entries.map(entry => formatLineEntryWithMode(entry, shouldAddHashLines, shouldAddLineNumbers)).join("\n");
}

/** Line count of file content: 0 for empty text, otherwise N newlines ⇒ N+1 lines. */
export function countTextLines(text: string): number {
	return text.length === 0 ? 0 : countNewlines(text) + 1;
}

/** Count addressable lines without splitting; a terminal LF closes the last line. */
function countSplitLines(text: string): number {
	if (text.length === 0) return 0;
	return countNewlines(text) + (text.endsWith("\n") ? 0 : 1);
}

/** Raw reads retain the addressable empty line of an empty source, as disk reads do. */
function countRawLines(text: string): number {
	return text.length === 0 ? 1 : countSplitLines(text);
}

/** `lines.slice(start, end).join("\n")` as a substring of the `text` that `lines` was split from. */
function sliceLineRange(text: string, lines: readonly string[], start: number, end: number): string {
	let from = 0;
	for (let i = 0; i < start; i++) from += lines[i].length + 1;
	let to = from;
	for (let i = start; i < end; i++) to += lines[i].length + 1;
	return text.slice(from, Math.max(from, to - 1));
}

/**
 * Slice a raw range without splitting the whole text, keeping its last line's terminator
 * so consecutive ranges concatenate to the source.
 */
function sliceRawLineRange(text: string, start: number, end: number): string {
	let from = 0;
	for (let i = 0; i < start; i++) from = text.indexOf("\n", from) + 1;
	let to = from;
	for (let i = start; i < end; i++) {
		const newlineAt = text.indexOf("\n", to);
		to = newlineAt === -1 ? text.length + 1 : newlineAt + 1;
	}
	return text.slice(from, to);
}

export function contiguousLineNumbers(startLine: number, count: number): number[] {
	const lines: number[] = [];
	for (let offset = 0; offset < count; offset++) lines.push(startLine + offset);
	return lines;
}

export function lineNumbersFromSpans(spans: readonly { startLine: number; endLine: number }[]): number[] {
	const lines: number[] = [];
	for (const span of spans) {
		for (let line = span.startLine; line <= span.endLine; line++) lines.push(line);
	}
	return lines;
}

/** Build Spotlight's source window for a raw result from its `spans`' known row count. */
export function rawSpotlightWindow(
	text: string,
	displayPath: string,
	spans: readonly { startLine: number; endLine: number }[],
): ShapeInput["read"] {
	if (!text || spans.length === 0) return undefined;
	const lineNumbers = lineNumbersFromSpans(spans);
	const lines = text.split("\n");
	// A sliced range keeps its last row's terminator, adding an empty split entry beyond the known rows.
	// truncateHead joins its rows without a final terminator, so an ending LF after that many rows is a blank row.
	if (lines.length === lineNumbers.length + 1 && lines.at(-1) === "") lines.pop();
	if (lines.length === 0 || lines.length !== lineNumbers.length) return undefined;
	return {
		path: displayPath,
		lines,
		shown: lines,
		firstLine: lineNumbers[0],
		lineNumbers,
		selected: true,
	};
}

/**
 * Note the source `lines` a raw read of an editable file returned as `body`. A raw read emits no header, but a
 * same-content hashline tag inherits them. `text` is the whole file, read from disk when absent.
 */
export function noteRawRows(
	session: ToolSession,
	details: ReadToolDetails,
	absolutePath: string,
	text: string | undefined,
	body: string,
	lines: number[],
): void {
	if (!path.isAbsolute(absolutePath) || lines.length === 0) return;
	const tag = recordUnseenSnapshot(getEditStore(session), absolutePath, text);
	if (tag) details[kReadRows] = [{ path: absolutePath, tag, at: 0, body, lines }];
}

/**
 * The rows a read noted on its result, placed in the call's text, where the result's text starts at line `start`.
 * Where Spotlight cut the text, only the rows it left whole remain: a numbered row is told by its number, and a cut raw
 * text keeps its first rows.
 */
export function placeReadRows(result: AgentToolResult<ReadToolDetails>, start = 0): OutputRows[] {
	const files = result.details?.[kReadRows];
	if (!files?.length) return [];
	const text = joinTextContent(result.content);
	return files.map(file => {
		const offset = text.indexOf(file.body);
		if (offset >= 0) return { ...file, at: start + countNewlines(text.slice(0, offset)) };
		const own = file.body.split("\n");
		const shown = text.split("\n");
		if (file.lines) {
			const cut = own.findIndex((row, i) => row !== shown[i]);
			return { ...file, at: start, lines: file.lines.slice(0, cut) };
		}
		const rows = new Set(own);
		return { ...file, at: start, body: shown.map(row => (rows.has(row) ? row : "")).join("\n") };
	});
}

/** {@link noteRawRows} for lines of an in-memory text, which may be an excerpt of its file. */
function noteInMemoryRawRows(
	session: ToolSession,
	details: ReadToolDetails,
	text: string,
	{ sourcePath, sourceStartLine, immutable }: Omit<InMemoryTextOptions, "ignoreResultLimits">,
	body: string,
	lines: number[],
): void {
	if (!sourcePath || immutable) return;
	if (sourceStartLine === undefined) {
		noteRawRows(session, details, sourcePath, normalizeToLF(text), body, lines);
	} else {
		const fileLines = lines.map(line => line + sourceStartLine - 1);
		noteRawRows(session, details, sourcePath, undefined, body, fileLines);
	}
}

/** `entries` renumbered by `offset` lines, mapping an excerpt's lines onto its backing file. */
function offsetLineEntries(entries: readonly LineEntry[], offset: number): readonly LineEntry[] {
	if (offset === 0) return entries;
	return entries.map(entry => (entry.kind === "line" ? { ...entry, lineNumber: entry.lineNumber + offset } : entry));
}

/**
 * How an in-memory read prefixes its rows (hashlines win over line numbers), stamped on `details`, and the hashline
 * context it records for `options.sourcePath`.
 */
function inMemoryRowFormat(
	session: ToolSession,
	text: string,
	options: Pick<InMemoryTextOptions, "sourcePath" | "hashlinePath" | "sourceStartLine">,
	displayMode: FileDisplayMode,
	details: ReadToolDetails,
): { hashLines: boolean; lineNumbers: boolean; hashContext: HashlineHeaderContext | undefined } {
	const hashLines = displayMode.hashLines;
	const lineNumbers = hashLines ? false : displayMode.lineNumbers;
	details.rowPrefixes = hashLines || lineNumbers;
	const hashContext =
		hashLines && options.sourcePath
			? recordFullHashlineContext(
					session,
					options.sourcePath,
					options.hashlinePath ?? formatPathRelativeToCwd(options.sourcePath, session.cwd),
					text,
					options.sourceStartLine,
				)
			: undefined;
	return { hashLines, lineNumbers, hashContext };
}

/** Sample ranges shown in the footer to demonstrate the multi-range syntax. */
const FOOTER_RANGE_SAMPLES = 2;

/**
 * Footer appended to summarized reads telling the model how to recover the
 * elided body. Without this hint, agents either ignore the `…`/`{ … }`
 * markers or burn a turn guessing the right selector (see issue #1046). The
 * footer demonstrates the multi-range selector syntax with concrete sample
 * ranges drawn from the actual elision so the model re-reads only what it
 * needs instead of falling back to `:raw` or whole-file reads.
 */
export function formatSummaryElisionFooter(
	readPath: string,
	elidedRanges: ReadonlyArray<ElidedRange>,
	elidedLines: number,
): string {
	if (elidedRanges.length === 0) return "";
	const sampleCount = Math.min(elidedRanges.length, FOOTER_RANGE_SAMPLES);
	const selector = elidedRanges
		.slice(0, sampleCount)
		.map(r => `${r.start}-${r.end}`)
		.join(",");
	const example = `${readPath}:${selector}`;
	const tail = elidedRanges.length > sampleCount ? `, e.g. ${example}` : ` with ${example}`;
	return `[…${elidedLines}ln elided; re-read needed ranges${tail}]`;
}
export const READ_CHUNK_SIZE = 8 * 1024;

/**
 * Context lines added around an explicit range read. Anchor-stale failures
 * cluster on edits whose anchors land just outside the most recent read
 * window, but the data (`scripts/session-stats/analyze_selector_reads.py`)
 * shows most follow-up reads are disjoint hops, not adjacent extensions —
 * so symmetric padding rarely pays for itself.
 *
 * Leading=1 catches accidental single-line reads where the anchor is the
 * line immediately above the requested start. Trailing=3 buffers the
 * common case where the agent asks for a narrow range and then needs the
 * next few lines to disambiguate an anchor.
 */
export const RANGE_LEADING_CONTEXT_LINES = 1;
export const RANGE_TRAILING_CONTEXT_LINES = 3;

/**
 * Expand a [start, end) range with leading/trailing context lines on the
 * sides where the user actually constrained the range. A start of 0 (no
 * explicit offset) does not get leading context — that's already an
 * open-ended read from the top.
 */
function expandRangeWithContext(
	requestedStart: number,
	requestedEnd: number,
	totalLines: number,
	expandStart: boolean,
	expandEnd: boolean,
): { startLine: number; endLine: number } {
	return {
		startLine: expandStart ? Math.max(0, requestedStart - RANGE_LEADING_CONTEXT_LINES) : requestedStart,
		endLine: expandEnd ? Math.min(totalLines, requestedEnd + RANGE_TRAILING_CONTEXT_LINES) : requestedEnd,
	};
}

/** Options shared by the in-memory text builders; `raw` flips the line split to verbatim `\n` segments. */
export interface InMemoryTextOptions {
	details?: ReadToolDetails;
	sourcePath?: string;
	/** Path the `[PATH#TAG]` header names when it is not `sourcePath` (a remote URL read through a local mirror). */
	hashlinePath?: string;
	/** Excerpt provenance: input line 1 maps to this backing-file line. */
	sourceStartLine?: number;
	sourceUrl?: string;
	sourceInternal?: string;
	entityLabel: string;
	ignoreResultLimits?: boolean;
	programmatic?: boolean;
	raw?: boolean;
	immutable?: boolean;
}

function inMemorySpotlightPath(session: ToolSession, options: InMemoryTextOptions): string {
	return (
		options.sourceInternal ??
		options.sourceUrl ??
		(options.sourcePath ? formatPathRelativeToCwd(options.sourcePath, session.cwd) : "")
	);
}

/**
 * Render any read selector against in-memory text. Pins `:-N` tails to the
 * text's addressable line count, then dispatches multi-range selectors to
 * {@link buildInMemoryMultiRangeResult} and everything else to
 * {@link buildInMemoryTextResult}. Raw mode is derived from the selector.
 */
export async function buildInMemorySelectorResult(
	session: ToolSession,
	text: string,
	parsed: ParsedSelector,
	options: Omit<InMemoryTextOptions, "raw">,
): Promise<AgentToolResult<ReadToolDetails>> {
	const raw = isRawSelector(parsed);
	const totalLines = raw ? countRawLines(text) : countSplitLines(text);
	const sel = resolveTailSelector(parsed, totalLines);
	if (sel.kind === "lines" && sel.ranges.length > 1) {
		return buildInMemoryMultiRangeResult(session, text, sel.ranges, { ...options, raw });
	}
	const { offset, limit } = selToOffsetLimit(sel);
	return buildInMemoryTextResult(session, text, offset, limit, { ...options, raw });
}

export async function buildInMemoryTextResult(
	session: ToolSession,
	text: string,
	offset: number | undefined,
	limit: number | undefined,
	options: InMemoryTextOptions,
): Promise<AgentToolResult<ReadToolDetails>> {
	const displayMode = resolveFileDisplayMode(session, { raw: options.raw, immutable: options.immutable });
	const details = options.details ?? {};
	const rawDisplay = options.raw === true;
	if (rawDisplay) details.raw = true;
	// Raw mode addresses verbatim `\n` segments and shows no block context, so it
	// slices the window straight out of `text`; only addressable reads need every line.
	const allLines = rawDisplay ? undefined : splitAddressableFileLines(text);
	const totalLines = allLines ? allLines.length : countRawLines(text);
	details.totalLines = totalLines;
	// User-requested 0-indexed range start. Lines BEFORE this are leading
	// context (added below if offset is explicit).
	const requestedStart = offset ? Math.max(0, offset - 1) : 0;
	const ignoreResultLimits = options.ignoreResultLimits ?? false;
	const requestedEnd = limit !== undefined ? Math.min(requestedStart + limit, totalLines) : totalLines;
	// Expand only on sides the user actually constrained: leading context
	// when offset>1, trailing context when a finite limit was set. Raw mode
	// never expands — without line numbers the padding is indistinguishable
	// from requested content, so `raw:31-31` must return line 31 and nothing
	// else (verbatim-extraction contract).
	const expanded = expandRangeWithContext(
		requestedStart,
		requestedEnd,
		totalLines,
		!rawDisplay && offset !== undefined && offset > 1,
		!rawDisplay && limit !== undefined,
	);
	let startLine = expanded.startLine;
	const endLine = expanded.endLine;
	// Reserve row prefixes as the filesystem reader does, capped at half the spill threshold.
	const spillThreshold = resolveArtifactSpillThreshold(session.settings);
	const pageLines = Math.min(endLine - startLine, DEFAULT_MAX_LINES);
	const prefixWidth = displayMode.lineNumbers ? String(startLine + pageLines).length + 1 : 0;
	const maxBytes = Math.min(
		DEFAULT_MAX_BYTES,
		spillThreshold - Math.min(pageLines * prefixWidth, Math.floor(spillThreshold / 2)),
	);

	const resultBuilder = toolResult(details);
	if (options.sourcePath) {
		resultBuilder.sourcePath(options.sourcePath);
	}
	if (options.sourceUrl) {
		resultBuilder.sourceUrl(options.sourceUrl);
	}
	if (options.sourceInternal) {
		resultBuilder.sourceInternal(options.sourceInternal);
	}

	if (requestedStart >= totalLines) {
		const suggestion =
			totalLines === 0
				? `The ${options.entityLabel} is empty.`
				: `Use :1- to read from the start, or :${totalLines} to read the last line.`;
		const notice = `Line ${requestedStart + 1} is beyond end of ${options.entityLabel} (${totalLines} lines total). ${suggestion}`;
		return resultBuilder
			.text(appendReadBoundsNotice("", notice, details, text.length > 0, options.programmatic))
			.done();
	}

	// Measure the range as a substring of `text` (equal to joining it) so a large range isn't
	// copied only for `truncateHead` to keep its head. Branches that emit the whole range
	// re-join it so the result never pins `text` through a substring.
	let selectedRange = allLines
		? sliceLineRange(text, allLines, startLine, endLine)
		: sliceRawLineRange(text, startLine, endLine);
	let truncation = ignoreResultLimits ? noTruncResult(selectedRange) : truncateHead(selectedRange, { maxBytes });
	// The leading context line must not cost the requested start line: when the byte budget
	// stops at or inside it, `:<start>` would widen to the same context and repeat this page.
	// The whole text is in memory, so drop the context and page from the requested line.
	if (
		allLines &&
		startLine < requestedStart &&
		(truncation.firstLineExceedsLimit ||
			(truncation.truncated && (truncation.outputLines ?? 0) <= requestedStart - startLine))
	) {
		startLine = requestedStart;
		selectedRange = sliceLineRange(text, allLines, startLine, endLine);
		truncation = truncateHead(selectedRange, { maxBytes });
	}
	const startLineDisplay = startLine + 1;
	const joinSelectedLines = (): string =>
		(allLines ? allLines.slice(startLine, endLine) : selectedRange.split("\n")).join("\n");
	const userLimitedLines = limit !== undefined ? endLine - startLine : undefined;
	// Any numbered display short of the whole text shows block context around it; plain rows could not tell
	// an off-window block boundary from the selection.
	if (
		displayMode.lineNumbers &&
		options.sourcePath &&
		options.sourceStartLine === undefined &&
		!truncation.firstLineExceedsLimit &&
		(startLine > 0 || endLine < totalLines || truncation.truncated)
	) {
		await warmBlockContext({ path: options.sourcePath, text });
	}

	const {
		hashLines: shouldAddHashLines,
		lineNumbers: shouldAddLineNumbers,
		hashContext,
	} = inMemoryRowFormat(session, text, options, displayMode, details);
	let emittedHashlineHeader = false;
	let rawSeenLines: number[] | undefined;
	// Callers pass the displayed line count: raw content keeps its last line's terminator,
	// so the count cannot be derived from the text.
	const formatText = (content: string, startNum: number, lineCount: number): string => {
		startNum += (options.sourceStartLine ?? 1) - 1;
		details.displayContent = {
			text: content,
			startLine: startNum,
			lineNumbers: Array.from({ length: lineCount }, (_, i) => startNum + i),
		};
		const formatted = formatTextWithMode(content, startNum, shouldAddHashLines, shouldAddLineNumbers);
		if (!hashContext || emittedHashlineHeader) return formatted;
		emittedHashlineHeader = true;
		return prependHashlineHeader(formatted, hashContext);
	};
	const formatLineEntries = (entries: readonly LineEntry[], startNum: number): string => {
		const sourceOffset = (options.sourceStartLine ?? 1) - 1;
		entries = offsetLineEntries(entries, sourceOffset);
		startNum += sourceOffset;
		const firstLine = entries.find(entry => entry.kind === "line");
		details.displayContent = {
			text: lineEntriesToPlainText(entries, BRACKET_CONTEXT_ELLIPSIS),
			startLine: firstLine?.kind === "line" ? firstLine.lineNumber : startNum,
			lineNumbers: entries.map(entry => (entry.kind === "line" ? entry.lineNumber : null)),
		};
		const formatted = formatLineEntriesWithMode(entries, shouldAddHashLines, shouldAddLineNumbers);
		if (!hashContext || emittedHashlineHeader) return formatted;
		emittedHashlineHeader = true;
		return prependHashlineHeader(formatted, hashContext);
	};
	const buildLineEntries = (lines: readonly string[], endLineDisplay: number): LineEntry[] =>
		buildLineEntriesWithBlockContext(
			lines,
			[{ startLine: startLineDisplay, endLine: endLineDisplay }],
			{ path: options.sourceStartLine === undefined ? options.sourcePath : undefined, text },
			{ blockContext: displayMode.lineNumbers },
		);

	let outputText: string;
	let truncationInfo: { result: TruncationResult; options: TruncationMetaInput } | undefined;

	if (truncation.firstLineExceedsLimit) {
		const firstLine = allLines ? (allLines[startLine] ?? "") : selectedRange.split("\n", 1)[0];
		const firstLineBytes = Buffer.byteLength(firstLine, "utf-8");
		const snippet = truncateHeadBytes(firstLine, maxBytes);

		if (shouldAddHashLines) {
			outputText = `[Line ${startLineDisplay} is ${formatBytes(
				firstLineBytes,
			)}, exceeds ${formatBytes(maxBytes)} limit. Hashline output requires full lines; cannot emit an editable numbered preview for a truncated line.]`;
		} else {
			outputText = formatText(snippet.text, startLineDisplay, countTextLines(snippet.text));
		}

		if (snippet.text.length === 0) {
			outputText = `[Line ${startLineDisplay} is ${formatBytes(
				firstLineBytes,
			)}, exceeds ${formatBytes(maxBytes)} limit. Unable to display a valid UTF-8 snippet.]`;
		}

		details.truncation = toReadTruncationStats(truncation);
		truncationInfo = {
			result: truncation,
			options: { direction: "head", startLine: startLineDisplay, totalFileLines: totalLines },
		};
	} else if (truncation.truncated) {
		const outputLines = truncation.outputLines ?? countTextLines(truncation.content);
		const endLineDisplay = startLineDisplay + Math.max(0, outputLines - 1);
		if (!allLines) {
			rawSeenLines = contiguousLineNumbers(startLineDisplay, outputLines);
			outputText = formatText(truncation.content, startLineDisplay, outputLines);
		} else {
			outputText = formatLineEntries(buildLineEntries(allLines, endLineDisplay), startLineDisplay);
		}
		details.truncation = toReadTruncationStats(truncation);
		truncationInfo = {
			result: truncation,
			// Without `maxBytes` the notice reports the bytes shown as the limit.
			options: {
				direction: "head",
				startLine: startLineDisplay,
				totalFileLines: totalLines,
				maxBytes,
			},
		};
	} else if (
		!rawDisplay &&
		// A program parses the page's text, so it gets no footer saying how to continue.
		!(options.programmatic && options.sourceUrl) &&
		userLimitedLines !== undefined &&
		startLine + userLimitedLines < totalLines
	) {
		const remaining = totalLines - (startLine + userLimitedLines);
		const nextOffset = startLine + userLimitedLines + 1;

		if (!allLines) {
			rawSeenLines = contiguousLineNumbers(startLineDisplay, userLimitedLines);
			outputText = formatText(joinSelectedLines(), startLineDisplay, userLimitedLines);
		} else {
			outputText = formatLineEntries(buildLineEntries(allLines, endLine), startLineDisplay);
		}
		outputText += `\n\n[${remaining} more lines in ${options.entityLabel}. Use :${nextOffset}- to continue]`;
	} else {
		if (!allLines) {
			rawSeenLines = contiguousLineNumbers(startLineDisplay, endLine - startLine);
			outputText = formatText(joinSelectedLines(), startLineDisplay, endLine - startLine);
		} else {
			outputText = formatLineEntries(buildLineEntries(allLines, endLine), startLineDisplay);
		}
	}

	if (rawDisplay && !options.programmatic && shapingExperiment(session) && !truncation.firstLineExceedsLimit) {
		const display = details.displayContent;
		const lineNumbers = display?.lineNumbers;
		if (display && lineNumbers && lineNumbers.length > 0 && lineNumbers.every(line => typeof line === "number")) {
			const window = rawSpotlightWindow(display.text, inMemorySpotlightPath(session, options), [
				{ startLine: startLineDisplay, endLine: startLineDisplay + lineNumbers.length - 1 },
			]);
			if (window) {
				window.selected = offset !== undefined || limit !== undefined;
				details[kSpotlightWindow] = window;
			}
		}
	}
	if (hashContext && options.sourcePath) {
		details[kReadRows] = [{ path: options.sourcePath, tag: hashContext.tag, at: 0, body: outputText }];
	}
	if (options.raw === true && rawSeenLines)
		noteInMemoryRawRows(session, details, text, options, outputText, rawSeenLines);
	resultBuilder.text(outputText);
	// Like filesystem pages, converted documents and URL text can be re-read by source
	// line. Preserve that continuation rather than spilling an already bounded page.
	if (
		!ignoreResultLimits &&
		!truncation.firstLineExceedsLimit &&
		Buffer.byteLength(outputText, "utf-8") <= resolveInlineByteCapBudget(session.settings)
	) {
		resultBuilder.pagedSource();
	}
	if (truncationInfo) {
		resultBuilder.truncation(truncationInfo.result, truncationInfo.options);
	}
	return resultBuilder.done();
}

/**
 * Render a multi-range read against in-memory text. Each range emits a
 * formatted block with its own anchors / line numbers, blocks are joined
 * with an elision separator, and ranges past EOF surface as `[…]` notices
 * so the model can correct the next call. No leading/trailing context is
 * added — multi-range callers always specify exact bounds.
 */
export async function buildInMemoryMultiRangeResult(
	session: ToolSession,
	text: string,
	ranges: readonly LineRange[],
	options: Omit<InMemoryTextOptions, "ignoreResultLimits">,
): Promise<AgentToolResult<ReadToolDetails>> {
	const displayMode = resolveFileDisplayMode(session, { raw: options.raw, immutable: options.immutable });
	const details = options.details ?? {};
	if (options.raw) details.raw = true;
	// Raw mode only emits the requested windows, so it never splits the whole text.
	const allLines = options.raw === true ? undefined : splitAddressableFileLines(text);
	const totalLines = allLines ? allLines.length : countRawLines(text);
	details.totalLines = totalLines;
	const {
		hashLines: shouldAddHashLines,
		lineNumbers: shouldAddLineNumbers,
		hashContext,
	} = inMemoryRowFormat(session, text, options, displayMode, details);
	let emittedHashlineHeader = false;

	const resultBuilder = toolResult(details);
	if (options.sourcePath) resultBuilder.sourcePath(options.sourcePath);
	if (options.sourceUrl) resultBuilder.sourceUrl(options.sourceUrl);
	if (options.sourceInternal) resultBuilder.sourceInternal(options.sourceInternal);

	const outOfBounds: LineRange[] = [];
	const visibleSpans: Array<{ startLine: number; endLine: number }> = [];
	const rawParts: string[] = [];
	for (const range of ranges) {
		if (range.startLine > totalLines) {
			outOfBounds.push(range);
			continue;
		}
		const effectiveEnd = Math.min(range.endLine ?? totalLines, totalLines);
		visibleSpans.push({ startLine: range.startLine, endLine: effectiveEnd });
		if (!allLines) {
			// Re-join (as the split path did) so the part never pins `text` through a substring.
			rawParts.push(
				sliceRawLineRange(text, range.startLine - 1, effectiveEnd)
					.split("\n")
					.join("\n"),
			);
		}
	}

	let outputText = "";
	if (!allLines) {
		// Each part carries its own terminator, so the parts concatenate to the selected bytes.
		outputText = rawParts.join("");
	} else if (visibleSpans.length > 0) {
		if (
			displayMode.lineNumbers &&
			options.sourcePath &&
			options.sourceStartLine === undefined &&
			!spansCoverEveryLine(visibleSpans, totalLines)
		) {
			await warmBlockContext({ path: options.sourcePath, text });
		}
		const entries = offsetLineEntries(
			buildLineEntriesWithBlockContext(
				allLines,
				visibleSpans,
				{ path: options.sourceStartLine === undefined ? options.sourcePath : undefined, text },
				{ blockContext: displayMode.lineNumbers },
			),
			(options.sourceStartLine ?? 1) - 1,
		);
		const firstLine = entries.find(entry => entry.kind === "line");
		if (firstLine?.kind === "line") {
			details.displayContent = {
				text: lineEntriesToPlainText(entries, BRACKET_CONTEXT_ELLIPSIS),
				startLine: firstLine.lineNumber,
				lineNumbers: entries.map(entry => (entry.kind === "line" ? entry.lineNumber : null)),
			};
		}
		const formatted = formatLineEntriesWithMode(entries, shouldAddHashLines, shouldAddLineNumbers);
		outputText = hashContext && !emittedHashlineHeader ? prependHashlineHeader(formatted, hashContext) : formatted;
		if (hashContext) emittedHashlineHeader = true;
	}
	const notices: string[] = [];
	for (const range of outOfBounds) {
		const bound = range.endLine !== undefined ? `${range.startLine}-${range.endLine}` : `${range.startLine}-`;
		notices.push(`[Range ${bound} is beyond end of ${options.entityLabel} (${totalLines} lines total); skipped]`);
	}
	if (notices.length > 0) {
		const notice = notices.join("\n");
		const allRangesSkipped = outOfBounds.length === ranges.length;
		outputText = appendReadBoundsNotice(
			outputText,
			notice,
			details,
			allRangesSkipped && text.length > 0,
			options.programmatic,
		);
	}
	if (options.raw === true && !options.programmatic && shapingExperiment(session)) {
		const window = rawSpotlightWindow(outputText, inMemorySpotlightPath(session, options), visibleSpans);
		if (window) details[kSpotlightWindow] = window;
	}
	if (hashContext && options.sourcePath) {
		details[kReadRows] = [{ path: options.sourcePath, tag: hashContext.tag, at: 0, body: outputText }];
	}
	if (options.raw === true) {
		noteInMemoryRawRows(session, details, text, options, outputText, lineNumbersFromSpans(visibleSpans));
	}
	resultBuilder.text(outputText);
	return resultBuilder.done();
}
export function decodeUtf8Text(bytes: Uint8Array): string | null {
	if (bytes.indexOf(0) !== -1) return null;

	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return null;
	}
}

export function prependSuffixResolutionNotice(
	text: string,
	suffixResolution?: ReadToolDetails["suffixResolution"],
): string {
	if (!suffixResolution || suffixResolution.raw) return text;

	const notice = `[Path '${suffixResolution.from}' not found; resolved to '${suffixResolution.to}' via suffix match]`;
	return text ? `${notice}\n${text}` : notice;
}
/**
 * Tag Markdown reads for the TUI's formatted preview, gated on the opt-in
 * `read.renderMarkdown` setting. Off by default; when disabled, no local
 * read is tagged `text/markdown`, so the renderer output is identical to
 * the pre-setting behavior. Internal-URL reads keep their protocol-supplied
 * `contentType` and render as Markdown regardless of the setting.
 */
export function markMarkdownContentType(
	session: ToolSession,
	details: ReadToolDetails,
	filePath: string,
): ReadToolDetails {
	if (!details.contentType && cfgReadRenderMarkdown.get(session.settings) && isMarkdownPath(filePath)) {
		details.contentType = "text/markdown";
	}
	return details;
}
