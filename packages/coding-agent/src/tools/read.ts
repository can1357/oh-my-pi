import { isReadableUrlPath, type ReadToolDetails } from "./details/read";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { notebookToEditableText } from "@oh-my-pi/pi-natives";
import { type } from "@oh-my-pi/omptype";
import type {
	AgentTool,
	AgentToolContext,
	AgentToolResult,
	AgentToolUpdateCallback,
	ReadTarget,
	ToolTier,
} from "@oh-my-pi/pi-agent-core";
import { completeSimple, type ImageContent, type TextContent, type UserContentBlock } from "@oh-my-pi/pi-ai";
import {
	countNewlines,
	BINARY_SNIFF_BYTES,
	type ImageMetadata,
	IMAGE_METADATA_HEADER_BYTES,
	hasFsCode,
	isProbablyBinary,
	isProbablyBinaryHeader,
	isEnoent,
	logger,
	parseHeifImageMimeType,
	parseImageMetadata,
	parseSpillUrl,
	prompt,
	readImageMetadata,
	splitPathAndSel,
} from "@oh-my-pi/pi-utils";
import { parseArchivePathCandidates } from "@oh-my-pi/pi-utils/ar";
import { peekFile } from "@oh-my-pi/pi-utils/peek-file";
import { cfgDisasmBackend, databaseOwner, isExecutableFile } from "../disasm";
import { normalizeToLF } from "../edit/normalize";
import { isRemoteTextWritable, writeRemoteMirror } from "../edit/remote-mirror";
import { writeResourceBackingFile } from "../internal-urls/filesystem-resource";
import { getEditStore, type OutputRows, recordUnseenSnapshot } from "../edit/store";
import {
	extractUriScheme,
	type InternalUrl,
	InternalUrlRouter,
	type SchemeSpec,
	sessionResolveContext,
} from "../internal-urls";
import { elicitHandler } from "../mcp/elicitation";
import { isMarkdownPath } from "../utils/lang-from-path";
import readDescription from "../prompts/tools/read.md" with { type: "text" };
import type { ToolSession } from "../sdk";
import { McpResourceNotFoundError } from "../internal-urls/mcp-protocol";
import { parseInternalUrl } from "../internal-urls/parse";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type TruncationResult,
	truncateHead,
	truncateHeadBytes,
	truncateLine,
} from "./streaming-output";
import {
	buildLineEntriesWithBlockContext,
	lineEntriesToPlainText,
	spansCoverEveryLine,
	warmBlockContext,
} from "../utils/block-context";
import { isCpuProfilePath, renderCpuProfile } from "../utils/cpuprofile";
import { resolveFileDisplayMode } from "../utils/file-display-mode";
import {
	loadHeifImageInput,
	loadImageInput,
	loadSvgImageInput,
	loadTranscodedImageInput,
	parseTranscodedImageMimeType,
} from "../utils/image-loading";
import { storeOriginalImage } from "../session/blob-store";
import {
	ImageInputTooLargeError,
	InvalidImageDataError,
	MAX_IMAGE_INPUT_BYTES,
	webpExclusionForModel,
} from "../utils/image-input";
import { askImageQuestion, resolveImageQuestionModel } from "../utils/image-question";
import { CONVERTIBLE_EXTENSIONS, convertFileWithMarkit } from "../utils/markit";
import { isSampleProfilePath, renderSampleProfile } from "../utils/sample-profile";
import { buildDirectoryTree, type DirectoryTree } from "../workspace-tree";
import {
	formatConflictSummary,
	formatConflictWarning,
	formatScanCapNote,
	getConflictHistory,
	recoverConflictUriPrefix,
	scanConflictLines,
	scanFileForConflicts,
} from "./conflict-detect";
import {
	type FetchedMedia,
	type FetchMediaKinds,
	fetchReadUrl,
	parseReadUrlTarget,
	type ReadUrlEntry,
	readUrlEntryResult,
} from "./fetch";
import { isFailedReadUrlMethod, LITERAL_URL_NOTE_PREFIX } from "./details/fetch";
import { earlierCalls, type FileTouchingTool, fileOrder } from "./earlier-calls";
import { truncateForPrompt } from "./approval";
import { approvalDirectoryKey } from "./approval-cache";
import { approvalTargetKey, approvalTargetNamesFile, isApprovalPublicUrl } from "./approval-targets";
import {
	creditOutputRows,
	resolveArtifactSpillThreshold,
	resolveInlineByteCapBudget,
	resolveOutputMaxColumns,
} from "./output-meta";
import {
	expandPath,
	formatPathRelativeToCwd,
	probeLiteralPathExists,
	resolveReadPath,
	specialFileKind,
	splitDelimitedPathEntry,
	splitMixedUrlPathList,
	splitPathAndSelPreferringLiteral,
	splitPathAndSelPreferringLiteralSync,
} from "./path-utils";
import { type LineRange } from "./line-ranges";
import { isClaimedArchive, type ResolvedArchiveReadPath, resolveArchiveReadPath } from "./read-archive-path";
import { getReadDocTopics } from "./read-doc-topics";
import {
	appendReadBoundsNotice,
	appendReadNotice,
	BRACKET_CONTEXT_ELLIPSIS,
	buildInMemoryMultiRangeResult,
	buildInMemorySelectorResult,
	buildInMemoryTextResult,
	contiguousLineNumbers,
	countTextLines,
	formatLineEntriesWithMode,
	formatReadHashlineHeader,
	formatSummaryElisionFooter,
	formatTextWithMode,
	type HashlineHeaderContext,
	hashlineHeaderContext,
	hashlineHeaderContextForText,
	lineNumbersFromSpans,
	markRawSuffixResolution,
	markMarkdownContentType,
	prependHashlineHeader,
	prependSuffixResolutionNotice,
	RANGE_LEADING_CONTEXT_LINES,
	RANGE_TRAILING_CONTEXT_LINES,
	READ_CHUNK_SIZE,
	noteRawRows,
	placeReadRows,
	readHashlineHeaderContext,
	toReadTruncationStats,
} from "./read-format";
import {
	findSuffixMatchCached,
	isNotFoundError,
	isRemoteMountPath,
	type SuffixMatchCache,
} from "./read-path-resolution";
import {
	type PdfImageReadTarget,
	type PdfPageReadOptions,
	renderPdfPageScreenshot,
	splitPdfImageReadPath,
} from "./read-pdf";
import { ternShowsMedia } from "./tern-media";
import { formatDimensionNote, resizeImage } from "../utils/image-resize";
import {
	VideoError,
	buildVideoContactSheetPng,
	extractVideoFramePng,
	formatVideoDetails,
	isInlineVideoMime,
	type MediaRange,
	parseMediaRange,
	parseTranscriptSelector,
	parseVideoSelector,
	probeVideo,
	splitVideoReadTarget,
	videoMimeForPath,
	type VideoMetadata,
	type VideoPng,
	writeMp4,
} from "../utils/video";
import { AudioError, type AudioMetadata, formatAudioDetails, prepareAudioContent, probeAudio } from "../utils/audio";
import { resolveTranscriptModel, transcribeRecording, transcriptHint } from "../utils/media-transcript";
import { audioMimeForPath, isAudioPath } from "../utils/audio-preview";
import { isVideoPath } from "../utils/video-preview";
import { base64Length, inlineMediaBudget, sendsVideoInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { takesVideoReferences } from "../session/messages";
import {
	isMultiRange,
	isRawSelector,
	type ParsedSelector,
	parseSel,
	type ResolvedSelector,
	resolveTailSelector,
	selToOffsetLimit,
} from "./read-selector";
import { splitAddressableFileLines } from "./hashline-format";
import { formatSingleLine, kReadRows } from "./details/read";
import {
	nativeShapingOff,
	type ShapePart,
	shapesOutput,
	shapeToolParts,
	shapeToolResult,
	shapingExperiment,
} from "../spotlight";
import type { ShapeInput } from "../spotlight/types";
import { readBinary, resolveBinaryViewPath } from "./read-binary";
import { readSqlite, resolveSqliteReadPath } from "./read-sqlite";
import {
	type JsonSelector,
	isJsonQueryText,
	parseJsonSelector,
	readJson,
	resolveJsonReadPath,
	resolveLocatedJsonReadPath,
	splitJsonQueryTarget,
} from "./read-json";
import {
	isProseSummaryPath,
	MAX_SUMMARY_BYTES,
	MAX_SUMMARY_LINES,
	renderSummary,
	routeReadThroughBridge,
	trySummarize,
} from "./read-summary";
import { isSqliteFile, parseSqlitePathCandidates } from "./sqlite-reader";
import { formatBytes } from "@oh-my-pi/pi-utils";
import { shortenPath } from "../utils/render-utils";
import { snapcompactRecoveryHint } from "../session/snapcompact-recovery";
import { ToolAbortError, throwIfAborted } from "./tool-errors";
import { getToolConversationState } from "./tool-state";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";

import {
	cfgFetchEnabled,
	cfgImagesQuestionRouting,
	cfgReadDefaultLimit,
	cfgReadRenderMarkdown,
	cfgReadSummarizeEnabled,
	cfgReadSummarizeProse,
} from "./settings";
import { cfgImagesNoAutoResize } from "../modes/settings";

/** Largest profile (`*.sample.txt`, `*.cpuprofile`) converted to a bottleneck summary; bigger files read as plain text. */
const MAX_PROFILE_SUMMARY_BYTES = 32 * 1024 * 1024;
/** Largest URL-located file a bare `:raw` read inlines; bigger ones must page with bounded ranges. */
const MAX_URL_RAW_INLINE_BYTES = DEFAULT_MAX_BYTES;
/** Largest file buffered whole for the local read path. */
export const SNAPSHOT_MAX_BYTES = 4 * 1024 * 1024;
/** LF byte, scanned natively to find line boundaries in a buffered file. */
const LF_BYTE = 0x0a;

/**
 * Whole-file bytes plus every view the local text read path consumes,
 * materialized exactly once.
 *
 * The binary sniff, the structural summary, the emitted line window, bracket
 * context and the snapshot hash all want the same bytes. Each used to open the
 * file for itself, so a single ranged read cost up to four opens, three UTF-8
 * decodes and two CRLF normalization passes over identical content.
 *
 * Only files at or below {@link SNAPSHOT_MAX_BYTES} are buffered: past that cap
 * bracket context and the snapshot are skipped anyway, so streaming a window
 * stays strictly cheaper than materializing the file.
 */
interface BufferedFileText {
	/** File bytes, verbatim. */
	readonly bytes: Buffer;
	/** Verbatim UTF-8 decode: a leading BOM and CRLF line endings both survive. */
	readonly rawText: string;
	/** {@link rawText} split on LF, CR retained, so segments stay byte-faithful. */
	readonly rawSegments: readonly string[];
	/** BOM-stripped, CRLF-preserving text: what `Bun.file(path).text()` returns. */
	readonly strippedText: string;
	/** {@link strippedText} normalized to LF — the exact text the snapshot store hashes. */
	readonly normalizedText: string;
	/** Addressable lines of {@link normalizedText}; bracket context indexes these. */
	readonly addressableLines: readonly string[];
	/** Whether the final byte is LF. */
	readonly endsWithNewline: boolean;
}

/**
 * Read the whole file, or `undefined` when the bytes cannot be read — which
 * drops the caller back to the streaming reader and reproduces today's error
 * surface.
 *
 * Kept separate from {@link deriveBufferedFileText} so the binary sniff can run
 * on the bytes first: a file that decodes to mojibake is refused, and building
 * three string views of it before finding that out would be pure waste.
 */
async function readWholeFile(absolutePath: string): Promise<Buffer | undefined> {
	try {
		return await fs.readFile(absolutePath);
	} catch {
		return undefined;
	}
}

/**
 * Derive every view of `bytes` the read path needs, decoding exactly once.
 *
 * `Bun.file(path).text()` strips a leading BOM while `Buffer.toString` keeps it,
 * and the snapshot store plus the patcher's live-file read both go through the
 * stripping decoder. {@link BufferedFileText.strippedText} therefore reproduces
 * that decode for hashing while {@link BufferedFileText.rawText} stays verbatim
 * for the emitted lines and their byte accounting.
 */
function deriveBufferedFileText(bytes: Buffer): BufferedFileText {
	const rawText = bytes.toString("utf-8");
	const strippedText = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
	// `normalizeToLF` allocates a copy; skip it outright for the common LF file.
	const normalizedText = strippedText.includes("\r") ? normalizeToLF(strippedText) : strippedText;
	const rawSegments = rawText.split("\n");
	let addressableLines: readonly string[];
	if (normalizedText === rawText) {
		// Nothing was rewritten, so display and bracket context share one array;
		// the terminal newline sentinel is dropped exactly as
		// `splitAddressableFileLines` does.
		const last = rawSegments.length - 1;
		addressableLines = last > 0 && rawSegments[last] === "" ? rawSegments.slice(0, last) : rawSegments;
	} else {
		addressableLines = splitAddressableFileLines(normalizedText);
	}
	return {
		bytes,
		rawText,
		rawSegments,
		strippedText,
		normalizedText,
		addressableLines,
		endsWithNewline: bytes.length > 0 && bytes[bytes.length - 1] === LF_BYTE,
	};
}

/** The line window a range read renders, with the budget accounting behind it. */
interface ReadLineWindow {
	lines: string[];
	totalFileLines: number;
	collectedBytes: number;
	selectedBytes: number;
	stoppedByByteLimit: boolean;
	/** First source line that could not fit in the remaining byte budget. */
	byteLimitLine?: { index: number; byteLength: number };
	firstLinePreview?: { text: string; bytes: number };
	firstLineByteLength?: number;
	/**
	 * Rows that are only the head of a column-capped line, not the whole source line: index into
	 * `lines` to the source line's byte length.
	 */
	prefixLines?: Map<number, number>;
	/** Whether the fully scanned source ended in a newline. */
	hasTrailingNewline: boolean;
	/** False when `stopScanAfterCollect` cut the scan short — `totalFileLines` is then a lower bound. */
	reachedEof: boolean;
}

function omittedRequestedLine(
	line: ReadLineWindow["byteLimitLine"],
	requestedStart: number,
	rawSelector: boolean,
	leadingContext: number,
	collectedLineCount: number,
): ReadLineWindow["byteLimitLine"] {
	if (rawSelector || !line || leadingContext === 0) return undefined;
	return line.index === requestedStart && collectedLineCount === leadingContext ? line : undefined;
}

function formatOmittedRequestedLineNotice(
	line: NonNullable<ReadLineWindow["byteLimitLine"]>,
	maxBytes: number,
	rawTarget: string,
): string {
	return `[Line ${line.index + 1} is ${formatBytes(
		line.byteLength,
	)} and could not fit after preceding context in the ${formatBytes(maxBytes)} read budget. Use ${rawTarget} to read that line without context (byte-capped if it exceeds the budget), or widen the requested range to increase the budget.]`;
}

/**
 * Column-cap cuts of one read: the cap, the first-to-last cut line, and the first one's source
 * size, for the `:raw` recovery notice.
 */
interface ColumnCut {
	maxColumn: number;
	first: number;
	last: number;
	firstBytes: number;
}

function addColumnCut(
	cut: ColumnCut | undefined,
	maxColumn: number,
	lineNumber: number,
	sourceBytes: number,
): ColumnCut {
	if (!cut) return { maxColumn, first: lineNumber, last: lineNumber, firstBytes: sourceBytes };
	const last = Math.max(cut.last, lineNumber);
	if (lineNumber < cut.first) return { maxColumn, first: lineNumber, last, firstBytes: sourceBytes };
	return { ...cut, maxColumn, last };
}

/** The column cuts one read's display applied: their merged range and the cut line numbers. */
interface ColumnCutLog {
	cut: ColumnCut | undefined;
	lines: Set<number> | undefined;
}

function logColumnCut(log: ColumnCutLog, maxColumns: number, lineNumber: number, sourceBytes: number): void {
	log.cut = addColumnCut(log.cut, maxColumns, lineNumber, sourceBytes);
	(log.lines ??= new Set()).add(lineNumber);
}

/**
 * `lines` (numbered from `startLine`) as displayed within `maxColumns`, logging each cut. Column truncation is
 * display-only: `lines` must stay byte-for-byte with the source, so a cut clones the array instead of editing it.
 * `prefixLines` gives a line's source size when only its head was collected.
 */
function cutDisplayLines(
	log: ColumnCutLog,
	maxColumns: number,
	lines: string[],
	startLine: number,
	prefixLines: Map<number, number> | undefined,
): string[] {
	let cloned: string[] | undefined;
	for (let i = 0; i < lines.length; i++) {
		const { text, wasTruncated } = truncateLine(lines[i], maxColumns);
		if (!wasTruncated) continue;
		cloned ??= lines.slice();
		cloned[i] = text;
		logColumnCut(log, maxColumns, startLine + i, prefixLines?.get(i) ?? Buffer.byteLength(lines[i], "utf-8"));
	}
	return cloned ?? lines;
}

/**
 * The `lineText` of bracket-context rendering: a displayed line as already cut, any context line cut within
 * `maxColumns` (logged) unless the columns are uncapped.
 */
function blockContextLineText(
	log: ColumnCutLog,
	maxColumns: number,
	displayLineByNumber: ReadonlyMap<number, string>,
): (lineNumber: number, sourceText: string) => string {
	return (lineNumber, sourceText) => {
		const visibleText = displayLineByNumber.get(lineNumber);
		if (visibleText !== undefined) return visibleText;
		if (maxColumns <= 0) return sourceText;
		const truncated = truncateLine(sourceText, maxColumns);
		if (truncated.wasTruncated) {
			logColumnCut(log, maxColumns, lineNumber, Buffer.byteLength(sourceText, "utf-8"));
		}
		return truncated.text;
	};
}

/** Prefix the suffix-match notice to the first text block of `content` when the path was suffix-resolved. */
function noteSuffixResolution(
	content: ReadonlyArray<UserContentBlock>,
	suffixResolution: ReadToolDetails["suffixResolution"],
): void {
	if (!suffixResolution) return;
	const firstText = content.find((entry): entry is TextContent => entry.type === "text");
	if (firstText) firstText.text = prependSuffixResolutionNotice(firstText.text, suffixResolution);
}

/**
 * Bytes a line costs against the page budget: its column-capped display when a
 * cap applies, so a cut line is charged what the reader sees rather than its
 * source size. `displayColumns` 0 charges source bytes (raw reads, cap off).
 */
function lineBudgetBytes(line: string, sourceBytes: number, displayColumns: number): number {
	// UTF-16 length never exceeds the UTF-8 source length, so a line within the cap in bytes is within it in columns.
	if (displayColumns <= 0 || sourceBytes <= displayColumns) return sourceBytes;
	const { text, wasTruncated } = truncateLine(line, displayColumns);
	return wasTruncated ? Buffer.byteLength(text, "utf-8") : sourceBytes;
}

/**
 * Slice the window {@link streamLinesFromFile} would have collected out of an
 * already-buffered file, under the identical line and byte budgets.
 *
 * Line byte lengths are walked out of the buffer rather than measured on the
 * decoded strings: a file that is not valid UTF-8 decodes to U+FFFD, whose
 * encoded length differs from the bytes on disk, and those lengths decide both
 * the reported byte counts and where truncation lands.
 */
function collectLineWindowFromBuffer(
	file: BufferedFileText,
	startLine: number,
	maxLinesToCollect: number,
	maxBytes: number,
	selectedLineLimit: number,
	displayColumns: number,
): ReadLineWindow {
	const { bytes, rawSegments, endsWithNewline } = file;
	// A trailing LF closes the last addressable line.
	const totalFileLines = endsWithNewline && rawSegments.length > 1 ? rawSegments.length - 1 : rawSegments.length;
	const window: ReadLineWindow = {
		lines: [],
		totalFileLines,
		collectedBytes: 0,
		selectedBytes: 0,
		stoppedByByteLimit: false,
		hasTrailingNewline: endsWithNewline,
		reachedEof: true,
	};
	if (startLine >= totalFileLines) return window;

	let lineStart = 0;
	for (let index = 0; index < startLine; index++) {
		const newlineAt = bytes.indexOf(LF_BYTE, lineStart);
		if (newlineAt === -1) {
			lineStart = bytes.length;
			break;
		}
		lineStart = newlineAt + 1;
	}

	let doneCollecting = false;
	let selectedLinesSeen = 0;
	for (let index = startLine; index < totalFileLines; index++) {
		const newlineAt = bytes.indexOf(LF_BYTE, lineStart);
		const lineEnd = newlineAt === -1 ? bytes.length : newlineAt;
		const lineByteLength = lineEnd - lineStart;

		if (selectedLinesSeen < selectedLineLimit) {
			window.selectedBytes += (selectedLinesSeen > 0 ? 1 : 0) + lineByteLength;
			selectedLinesSeen++;
		}
		// Preview covers the first selected line only, capped at the byte budget:
		// the oversized-first-line branch renders it when no full line fits.
		if (window.lines.length === 0 && window.firstLinePreview === undefined && lineByteLength > 0) {
			const previewEnd = Math.min(lineEnd, lineStart + maxBytes);
			const { text, bytes: previewBytes } = truncateHeadBytes(bytes.subarray(lineStart, previewEnd), maxBytes);
			window.firstLinePreview = { text, bytes: previewBytes };
		}

		if (!doneCollecting) {
			const separatorBytes = window.lines.length > 0 ? 1 : 0;
			if (window.lines.length >= maxLinesToCollect) {
				doneCollecting = true;
			} else {
				const lineText = rawSegments[index] ?? "";
				const lineCost = lineBudgetBytes(lineText, lineByteLength, displayColumns);
				// A first line is collected when its cut display or its source fits; if only its source
				// fits (stray bytes widen on decode), the page ends after it.
				if (window.lines.length === 0 && Math.min(lineCost, lineByteLength) > maxBytes) {
					window.stoppedByByteLimit = true;
					window.byteLimitLine = { index, byteLength: lineByteLength };
					doneCollecting = true;
					window.firstLineByteLength ??= lineByteLength;
				} else if (window.lines.length > 0 && window.collectedBytes + separatorBytes + lineCost > maxBytes) {
					window.stoppedByByteLimit = true;
					window.byteLimitLine = { index, byteLength: lineByteLength };
					doneCollecting = true;
				} else {
					window.lines.push(lineText);
					window.collectedBytes += separatorBytes + lineCost;
					window.firstLineByteLength ??= lineByteLength;
					if (window.collectedBytes > maxBytes) {
						window.stoppedByByteLimit = true;
						doneCollecting = true;
					} else if (window.lines.length >= maxLinesToCollect) {
						doneCollecting = true;
					}
				}
			}
		} else if (window.firstLineByteLength === undefined) {
			window.firstLineByteLength = lineByteLength;
		}

		if (doneCollecting && selectedLinesSeen >= selectedLineLimit) break;
		lineStart = lineEnd + 1;
	}
	return window;
}

/** What a seek offset was measured against; a file that no longer matches is rescanned from byte zero. */
interface SeekFileIdentity {
	ino: number;
	size: number;
	mtimeMs: number;
	ctimeMs: number;
}

function sameSeekFileIdentity(identity: SeekFileIdentity, stat: SeekFileIdentity): boolean {
	return (
		identity.ino === stat.ino &&
		identity.size === stat.size &&
		identity.mtimeMs === stat.mtimeMs &&
		identity.ctimeMs === stat.ctimeMs
	);
}

interface StreamFileLinesOptions {
	stopScanAfterCollect?: boolean;
	/**
	 * Start scanning at byte `byte`, which begins 0-indexed line `line` (`line <= startLine`).
	 * Lines before `startLine` contribute nothing but their count, so skipping them is exact.
	 * Ignored (full scan) when the opened file no longer matches `identity`.
	 */
	seek?: { line: number; byte: number; identity: SeekFileIdentity };
	/** Column cap the window is displayed under; lines are charged their capped width. 0 charges source bytes. */
	displayColumns?: number;
}

async function streamLinesFromFile(
	filePath: string,
	startLine: number,
	maxLinesToCollect: number,
	maxBytes: number,
	selectedLineLimit: number | null,
	signal?: AbortSignal,
	options: StreamFileLinesOptions = {},
): Promise<ReadLineWindow> {
	const { stopScanAfterCollect = false, seek, displayColumns = 0 } = options;
	const bufferChunk = Buffer.allocUnsafe(READ_CHUNK_SIZE);
	const collectedLines: string[] = [];
	let lineIndex = seek?.line ?? 0;
	let position = seek?.byte ?? 0;
	let collectedBytes = 0;
	let selectedBytes = 0;
	let stoppedByByteLimit = false;
	let byteLimitLine: { index: number; byteLength: number } | undefined;
	let doneCollecting = false;
	let reachedEof = true;
	let fileHandle: fs.FileHandle | null = null;
	let currentLineLength = 0;
	/** Copies of the current line's parts from earlier chunks. */
	let currentLineChunks: Buffer[] = [];
	/** The current line's part in this chunk: a view into the reused read buffer, copied only if the line continues. */
	let pendingSegment: Buffer | undefined;
	// A seek lands just past an LF, so the bytes it skipped already end in a newline.
	let sawAnyByte = position > 0;
	let endedWithNewline = position > 0;
	let firstLinePreviewBytes = 0;
	const firstLinePreviewChunks: Buffer[] = [];
	let firstLineByteLength: number | undefined;
	let selectedLinesSeen = 0;
	let captureLine = false;
	let discardLineChunks = false;
	let lineCaptureLimit = 0;
	/** The current line is kept as a head long enough for its column-capped display, not whole. */
	let capturedPrefix = false;
	let prefixLines: Map<number, number> | undefined;

	const setupLineState = () => {
		captureLine = !doneCollecting && lineIndex >= startLine;
		discardLineChunks = !captureLine;
		if (captureLine) {
			const separatorBytes = collectedLines.length > 0 ? 1 : 0;
			lineCaptureLimit = maxBytes - collectedBytes - separatorBytes;
			if (lineCaptureLimit <= 0) {
				discardLineChunks = true;
			} else if (displayColumns > 0) {
				// A head of 3 bytes per UTF-16 unit, plus 3 for a sequence the cut splits, decodes to
				// more than `displayColumns` units identical to the whole line's, so it caps to the same
				// display. Every longer line is cut, so only that head is kept, however much budget remains.
				lineCaptureLimit = 3 * displayColumns + 6;
			}
		} else {
			lineCaptureLimit = 0;
		}
	};

	const decodeLine = (): string => {
		if (currentLineLength === 0) return "";
		if (currentLineChunks.length === 0) return pendingSegment?.toString("utf-8") ?? "";
		if (pendingSegment) currentLineChunks.push(pendingSegment);
		return Buffer.concat(currentLineChunks).toString("utf-8");
	};

	const maybeCapturePreview = (segment: Uint8Array) => {
		if (doneCollecting || lineIndex < startLine || collectedLines.length !== 0) return;
		if (firstLinePreviewBytes >= maxBytes || segment.length === 0) return;
		const remaining = maxBytes - firstLinePreviewBytes;
		const slice = segment.length > remaining ? segment.subarray(0, remaining) : segment;
		if (slice.length === 0) return;
		firstLinePreviewChunks.push(Buffer.from(slice));
		firstLinePreviewBytes += slice.length;
	};

	const appendSegment = (segment: Buffer) => {
		const previousLength = currentLineLength;
		currentLineLength += segment.length;
		maybeCapturePreview(segment);
		if (!captureLine || discardLineChunks || segment.length === 0) return;
		if (currentLineLength <= lineCaptureLimit) {
			pendingSegment = segment;
		} else {
			discardLineChunks = true;
			if (displayColumns > 0) {
				currentLineChunks.push(Buffer.from(segment.subarray(0, lineCaptureLimit - previousLength)));
				capturedPrefix = true;
			}
		}
	};

	const finalizeLine = () => {
		if (lineIndex >= startLine && (selectedLineLimit === null || selectedLinesSeen < selectedLineLimit)) {
			selectedBytes += (selectedLinesSeen > 0 ? 1 : 0) + currentLineLength;
			selectedLinesSeen++;
		}

		if (!doneCollecting && lineIndex >= startLine) {
			const separatorBytes = collectedLines.length > 0 ? 1 : 0;
			if (collectedLines.length >= maxLinesToCollect) {
				doneCollecting = true;
			} else {
				// A line kept whole or as a display head is charged its capped display; a dropped one cannot fit.
				const lineText = currentLineLength === 0 || !discardLineChunks || capturedPrefix ? decodeLine() : undefined;
				const lineCost =
					lineText === undefined
						? currentLineLength
						: lineBudgetBytes(lineText, currentLineLength, displayColumns);
				if (collectedLines.length === 0 && Math.min(lineCost, currentLineLength) > maxBytes) {
					stoppedByByteLimit = true;
					byteLimitLine = { index: lineIndex, byteLength: currentLineLength };
					doneCollecting = true;
					if (firstLineByteLength === undefined) {
						firstLineByteLength = currentLineLength;
					}
				} else if (
					lineText === undefined ||
					(collectedLines.length > 0 && collectedBytes + separatorBytes + lineCost > maxBytes)
				) {
					stoppedByByteLimit = true;
					byteLimitLine = { index: lineIndex, byteLength: currentLineLength };
					doneCollecting = true;
				} else {
					collectedLines.push(lineText);
					collectedBytes += separatorBytes + lineCost;
					if (capturedPrefix) (prefixLines ??= new Map()).set(collectedLines.length - 1, currentLineLength);
					if (firstLineByteLength === undefined) {
						firstLineByteLength = currentLineLength;
					}
					if (collectedBytes > maxBytes) {
						stoppedByByteLimit = true;
						doneCollecting = true;
					} else if (collectedLines.length >= maxLinesToCollect) {
						doneCollecting = true;
					}
				}
			}
		} else if (lineIndex >= startLine && firstLineByteLength === undefined) {
			firstLineByteLength = currentLineLength;
		}

		lineIndex++;
		currentLineLength = 0;
		currentLineChunks = [];
		pendingSegment = undefined;
		capturedPrefix = false;
		setupLineState();
	};

	setupLineState();

	try {
		fileHandle = await fs.open(filePath, "r");
		// Offsets from an earlier scan only hold for the same, unchanged file.
		if (seek && !sameSeekFileIdentity(seek.identity, await fileHandle.stat())) {
			lineIndex = 0;
			position = 0;
			sawAnyByte = false;
			endedWithNewline = false;
			setupLineState();
		}

		while (true) {
			throwIfAborted(signal);
			const { bytesRead } = await fileHandle.read(bufferChunk, 0, bufferChunk.length, position);
			position += bytesRead;
			if (bytesRead === 0) break;

			sawAnyByte = true;
			const chunk = bufferChunk.subarray(0, bytesRead);
			endedWithNewline = chunk[bytesRead - 1] === 0x0a;

			// Once collection and selected-line accounting are both finished, the
			// remaining scan only computes `totalFileLines` — count newlines with
			// native indexOf instead of the per-byte JS loop (a multi-GB tail
			// otherwise stalls the read for seconds to minutes).
			if (doneCollecting && selectedLineLimit !== null && selectedLinesSeen >= selectedLineLimit) {
				if (stopScanAfterCollect) {
					reachedEof = false;
					break;
				}
				let searchFrom = 0;
				let newlineAt = chunk.indexOf(0x0a);
				while (newlineAt !== -1) {
					lineIndex++;
					searchFrom = newlineAt + 1;
					newlineAt = chunk.indexOf(0x0a, searchFrom);
				}
				if (searchFrom === 0) {
					currentLineLength += chunk.length;
				} else {
					currentLineLength = chunk.length - searchFrom;
				}
				continue;
			}

			let start = 0;
			for (let newlineAt = chunk.indexOf(0x0a); newlineAt !== -1; newlineAt = chunk.indexOf(0x0a, start)) {
				if (newlineAt > start) {
					appendSegment(chunk.subarray(start, newlineAt));
				}
				finalizeLine();
				start = newlineAt + 1;
			}

			if (start < chunk.length) {
				appendSegment(chunk.subarray(start));
			}
			if (pendingSegment) {
				// The line continues into the next read, which reuses the buffer.
				currentLineChunks.push(Buffer.from(pendingSegment));
				pendingSegment = undefined;
			}
		}
	} finally {
		if (fileHandle) {
			await fileHandle.close();
		}
	}

	if (reachedEof && (currentLineLength > 0 || !sawAnyByte)) {
		finalizeLine();
	}

	let firstLinePreview: { text: string; bytes: number } | undefined;
	if (firstLinePreviewBytes > 0) {
		const { text, bytes } = truncateHeadBytes(Buffer.concat(firstLinePreviewChunks, firstLinePreviewBytes), maxBytes);
		firstLinePreview = { text, bytes };
	}

	return {
		lines: collectedLines,
		totalFileLines: lineIndex,
		collectedBytes,
		selectedBytes,
		stoppedByByteLimit,
		byteLimitLine,
		firstLinePreview,
		firstLineByteLength,
		prefixLines,
		reachedEof,
		hasTrailingNewline: reachedEof && endedWithNewline,
	};
}

/** Byte reads of the newline-counting tail scan. */
const TAIL_SCAN_CHUNK_SIZE = 64 * 1024;
/** Most trailing line starts a tail scan retains; longer tails rescan from the top of the file. */
const TAIL_SEEK_MAX_LINES = 64 * 1024;

/** A resolved `:-N` selector, plus where the window starts in an unbuffered file when known. */
interface ResolvedFileTail {
	sel: ResolvedSelector;
	/** Streamer seek for a window starting at 0-indexed `line`, when the tail scan retained its offset. */
	seekTo?: (line: number) => StreamFileLinesOptions["seek"];
}

/**
 * Pin a `:-N` tail selector against a file's line count. Buffered files count
 * their already-split lines; larger files take one native newline-counting
 * pass that also keeps the byte offsets of the last lines, so the window read
 * can seek straight to them instead of rescanning the whole file. The count
 * matches {@link streamLinesFromFile}'s `totalFileLines` exactly.
 */
async function resolveFileTailSelector(
	parsed: ParsedSelector,
	filePath: string,
	buffered: BufferedFileText | undefined,
	signal?: AbortSignal,
): Promise<ResolvedFileTail> {
	if (parsed.kind !== "tail") return { sel: parsed };
	if (buffered) {
		const totalLines = collectLineWindowFromBuffer(buffered, 0, 0, 0, 0, 0).totalFileLines;
		return { sel: resolveTailSelector(parsed, totalLines) };
	}

	// The window starts at most `count` lines plus leading context before EOF.
	const wanted = parsed.count + RANGE_LEADING_CONTEXT_LINES + 1;
	const keep = wanted <= TAIL_SEEK_MAX_LINES ? wanted : 0;
	// `starts[k % keep]` holds the byte offset of line `k` (k >= 1) for the last `keep` lines.
	const starts = new Float64Array(keep);
	const chunk = Buffer.allocUnsafe(TAIL_SCAN_CHUNK_SIZE);
	let newlines = 0;
	let position = 0;
	let lastByte = -1;
	const handle = await fs.open(filePath, "r");
	let identity: SeekFileIdentity;
	try {
		const stat = await handle.stat();
		identity = { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
		while (true) {
			throwIfAborted(signal);
			const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
			if (bytesRead === 0) break;
			const view = chunk.subarray(0, bytesRead);
			for (let at = view.indexOf(LF_BYTE); at !== -1; at = view.indexOf(LF_BYTE, at + 1)) {
				newlines++;
				if (keep > 0) starts[newlines % keep] = position + at + 1;
			}
			position += bytesRead;
			lastByte = view[bytesRead - 1];
		}
	} finally {
		await handle.close();
	}
	// A write during the scan leaves offsets that the identity no longer vouches for.
	if (position !== identity.size) identity = { ...identity, ino: -1 };
	// Mirror the streamer's final-line rule: an empty file or an unterminated
	// last line contributes one line; a terminal newline closes the last line.
	const totalLines = newlines + (position === 0 || lastByte !== LF_BYTE ? 1 : 0);
	return {
		sel: resolveTailSelector(parsed, totalLines),
		seekTo: line =>
			line > 0 && line <= newlines && newlines - line < keep
				? { line, byte: starts[line % keep], identity }
				: undefined,
	};
}

const IMAGE_QUESTION_SELECTOR_ERROR =
	"The ?q= selector only supports images (raster files, .svg:img, file-backed image URLs, PDF page screenshots).";

/** A routed URL located to a local file, read through the filesystem pipeline under the URL's identity. */
interface LocatedRead {
	/** The URL as written, selector peeled: names the read in hints and `sourceInternal`. */
	url: string;
	/** Absolute backing file (or directory). */
	path: string;
	sel?: string;
	spec: SchemeSpec;
	jsonSelector?: JsonSelector;
	/** A member of the archive at `path`: read as is, never re-parsed from a joined path. */
	archive?: ResolvedArchiveReadPath;
}

const JSON_SELECTOR_QUERY_KEYS = new Set(["q", "query", "raw", "compact", "offset", "limit"]);

/** Percent-decoded URL text; a bare `%` (in a query or fragment the handler never decodes) stays verbatim. */
function decodeUrlText(text: string): string {
	try {
		return decodeURIComponent(text);
	} catch {
		return text;
	}
}

/** Do not take a selector from a URL with a protocol-owned query or fragment. */
function parseUrlJsonSelector(url: InternalUrl, queryString: string): JsonSelector | null {
	if (url.hash) return null;
	for (const key of url.searchParams.keys()) {
		if (!JSON_SELECTOR_QUERY_KEYS.has(key)) return null;
	}
	return parseJsonSelector(queryString);
}

interface FilesystemReadOptions {
	located?: LocatedRead;
	question?: string;
	/** Model-facing path for `?q=` hints; defaults to the displayed file path. */
	questionPath?: string;
	signal?: AbortSignal;
	/** The read's tool context: `rawImages` keeps image routing under `:raw`, and split reads pass it on. */
	toolContext?: AgentToolContext;
	/** Page a whole-file read as the plain result does, though the session shapes output (a held-out result). */
	plainWindow?: boolean;
}

/**
 * Workflow hint for a large located file: page it through its URL, search/copy its backing
 * file. `rawBlocked` explains a refused whole-file `:raw` read.
 */
function formatLocatedFileNotice(url: string, backingPath: string, size: number, rawBlocked: boolean): string {
	const workflows = `Use ${url}:raw:1-3000 for bounded verbatim chunks, ${url}:1-3000 for numbered exploration, and the backing file path for search/copy workflows`;
	return rawBlocked
		? `Unbounded raw read blocked for ${url} (${formatBytes(size)}). Reading the whole file verbatim can exhaust memory. ${workflows}: ${shortenPath(backingPath)}`
		: `Backing file: ${shortenPath(backingPath)} (${formatBytes(size)}). ${workflows}.`;
}

/**
 * Peel `?q=<question>` (ask a vision model about an image) from a plain path or a URL whose
 * scheme declares {@link SchemeSpec.imageQuestion}; every other URL owns its query string.
 */
export function splitImageQuestionTarget(readPath: string): { path: string; question?: string } {
	if (readPath.includes("://")) {
		const scheme = extractUriScheme(readPath);
		if (!scheme || !InternalUrlRouter.instance().spec(scheme)?.imageQuestion) return { path: readPath };
	}
	if (parseSqlitePathCandidates(readPath).length > 0) return { path: readPath };
	const jsonTarget = splitJsonQueryTarget(readPath);
	if (jsonTarget && /\.(?:jsonl?|ndjson)$/i.test(jsonTarget.jsonPath)) return { path: readPath };

	const queryIndex = readPath.indexOf("?");
	if (queryIndex === -1) return { path: readPath };
	const question = new URLSearchParams(readPath.slice(queryIndex + 1)).get("q");
	return question ? { path: readPath.slice(0, queryIndex), question } : { path: readPath };
}

/** A `?q=` target whose path before the query names media a vision question applies to, never JSON. */
const MEDIA_QUESTION_TARGET =
	/(?::img|:page\d+\.png|\.(?:png|jpe?g|gif|webp|bmp|tiff?|svg|heic|heif|avif|ico|mp4|m4v|mov|webm|mkv|avi))$/i;

function isMediaQuestionTarget(readPath: string): boolean {
	const queryIndex = readPath.indexOf("?");
	return queryIndex !== -1 && MEDIA_QUESTION_TARGET.test(readPath.slice(0, queryIndex));
}

// Maximum image file size (20MB) - larger images will be rejected to prevent OOM during serialization
const MAX_IMAGE_SIZE = MAX_IMAGE_INPUT_BYTES;

const readSchema = type({
	path: type("string").describe("Local path, internal URI, or URL; selectors inline."),
});

/** Range and display arguments other harnesses' read tools take, translated into inline `path` selectors. */
const RANGE_ARGUMENT_KEYS = [
	"offset",
	"limit",
	"start_line",
	"end_line",
	"startLine",
	"endLine",
	"from",
	"to",
	"lines",
	"line_range",
	"lineRange",
	"view_range",
	"viewRange",
	"range",
	"raw",
] as const;

/** A finite integer sent as a number or a numeric string (accepts negative integers for tails and `-1` sentinels). */
function intArgument(value: unknown): number | undefined {
	const n = typeof value === "string" && /^\s*-?\d+\s*$/.test(value) ? Number(value) : value;
	return typeof n === "number" && Number.isInteger(n) ? n : undefined;
}

/** A positive 1-based line number or count sent as a number or a numeric string. */
function positiveIntArgument(value: unknown): number | undefined {
	const n = intArgument(value);
	return n !== undefined && n > 0 ? n : undefined;
}

/** Parse a `start`/`end` pair where `end: -1` (or `null`/omitted) means to EOF; rejects non-positive or reversed bounds. */
function boundsToSelector(rawStart: unknown, rawEnd: unknown): string | undefined {
	const hasStart = rawStart != null;
	const hasEnd = rawEnd != null;
	if (!hasStart && !hasEnd) return undefined;
	const start = hasStart ? positiveIntArgument(rawStart) : undefined;
	if (hasStart && start === undefined) return undefined;
	let end: number | undefined;
	if (hasEnd) {
		const parsedEnd = intArgument(rawEnd);
		if (parsedEnd === undefined || parsedEnd === 0 || parsedEnd < -1) return undefined;
		end = parsedEnd === -1 ? undefined : parsedEnd;
	}
	const resolvedStart = start ?? 1;
	if (end !== undefined && end < resolvedStart) return undefined;
	return `${resolvedStart}-${end ?? ""}`;
}

/** Parse a range value in string (`"20-24"`, `"L20-L24"`, `"20..24"`, `"20+5"`, `"-20"`, `"5-10,20-30"`), `[a, b]` tuple, or `{ start, end }` object form. */
function rangeValueToSelector(value: unknown): string | undefined {
	if (typeof value === "string") {
		const trimmed = value.trim().replace(/^:/, "");
		if (!trimmed) return undefined;
		// Normalize whitespace around separators (`"20 - 24"`, `"1-5, 10-15"`).
		const compact = trimmed.replace(/\s*([,-]|(?:\.\.)|\+)\s*/g, "$1");
		const parsed = parseSelSafe(compact);
		if (parsed.kind === "lines" || parsed.kind === "tail") return compact;
		return undefined;
	}
	if (Array.isArray(value)) {
		if (value.length === 1) return boundsToSelector(value[0], value[0]);
		if (value.length === 2) return boundsToSelector(value[0], value[1]);
		return undefined;
	}
	if (typeof value === "object" && value !== null) {
		const obj = value as Record<string, unknown>;
		const rawStart = obj.start ?? obj.start_line ?? obj.startLine ?? obj.from ?? obj.offset;
		const rawEnd = obj.end ?? obj.end_line ?? obj.endLine ?? obj.to;
		if (rawStart != null || rawEnd != null) {
			if (obj.limit != null && rawEnd == null) {
				return offsetLimitToSelector(rawStart, obj.limit);
			}
			return boundsToSelector(rawStart, rawEnd);
		}
		if (obj.limit != null) return offsetLimitToSelector(undefined, obj.limit);
	}
	return undefined;
}

/** Parse `parseSel` without throwing on malformed bounds (e.g. `0`, `10-5`), returning `{ kind: "none" }`. */
function parseSelSafe(sel: string | undefined): ParsedSelector {
	if (!sel) return { kind: "none" };
	try {
		return parseSel(sel);
	} catch {
		return { kind: "none" };
	}
}

/** Parse `offset`/`limit` into `A-B`, `A-`, or `-N` (when `offset < 0` without `limit`). */
function offsetLimitToSelector(rawOffset: unknown, rawLimit: unknown): string | undefined {
	const hasOffset = rawOffset != null;
	const hasLimit = rawLimit != null;
	if (!hasOffset && !hasLimit) return undefined;
	let offset: number | undefined;
	if (hasOffset) {
		offset = intArgument(rawOffset);
		if (offset === undefined || offset === 0) return undefined;
	}
	let limit: number | undefined;
	if (hasLimit) {
		limit = positiveIntArgument(rawLimit);
		if (limit === undefined) return undefined;
	}
	if (offset !== undefined && offset < 0) {
		// Negative offset without limit is a tail read (`:-N`); with limit it needs total line count.
		return limit === undefined ? `${offset}` : undefined;
	}
	const start = offset ?? 1;
	const end = limit === undefined ? undefined : start + limit - 1;
	return `${start}-${end ?? ""}`;
}

/**
 * Translate range and `raw` arguments sent alongside `path` into inline `path` selectors whenever unambiguous.
 *
 * Returns `path` unchanged when no extra arguments were sent. Throws a {@link ToolError} naming the inline selector
 * to use when an argument is malformed (e.g. `limit: "all"`, `start_line > end_line`), when multiple range styles
 * disagree, or when `path` already has an incompatible selector.
 */
export function translateReadRangeArguments(args: Record<string, unknown>, readPath: string, cwd?: string): string {
	const sent = RANGE_ARGUMENT_KEYS.filter(key => args[key] != null);
	if (sent.length === 0) return readPath;

	const rawArg = args.raw;
	let wantRaw = false;
	if (rawArg != null) {
		if (typeof rawArg === "boolean") {
			wantRaw = rawArg;
		} else if (typeof rawArg === "string" && /^\s*(?:true|false)\s*$/i.test(rawArg)) {
			wantRaw = rawArg.trim().toLowerCase() === "true";
		} else {
			throw new ToolError(`read takes no \`raw\` argument. Put \`:raw\` in path instead: ${readPath}:raw`);
		}
	}
	const rangeKeys = sent.filter(key => key !== "raw");

	// Extract one selector per range family present; multiple families may agree or conflict.
	const extracted: string[] = [];
	let invalid = false;

	const tupleKeys = (["view_range", "viewRange", "line_range", "lineRange", "range", "lines"] as const).filter(
		key => args[key] != null,
	);
	for (const key of tupleKeys) {
		const sel = rangeValueToSelector(args[key]);
		if (sel === undefined) invalid = true;
		else extracted.push(sel);
	}

	const startVal = args.start_line ?? args.startLine ?? args.from;
	const endVal = args.end_line ?? args.endLine ?? args.to;
	const hasStartEnd = startVal != null || endVal != null;
	// Also tolerate `start_line` paired with `limit` when no `end_line` is given.
	const startWithLimit = startVal != null && endVal == null && args.offset == null && args.limit != null;
	if (hasStartEnd) {
		// Reject conflicting aliases for the same bound (e.g. start_line: 1, startLine: 5).
		const startCandidates = [args.start_line, args.startLine, args.from].filter(v => v != null);
		const endCandidates = [args.end_line, args.endLine, args.to].filter(v => v != null);
		const startNums = startCandidates.map(positiveIntArgument);
		const endNums = endCandidates.map(intArgument);
		if (
			startNums.some(n => n === undefined) ||
			new Set(startNums).size > 1 ||
			endNums.some(n => n === undefined) ||
			new Set(endNums).size > 1
		) {
			invalid = true;
		} else {
			const sel = startWithLimit ? offsetLimitToSelector(startVal, args.limit) : boundsToSelector(startVal, endVal);
			if (sel === undefined) invalid = true;
			else extracted.push(sel);
		}
	}

	if (!startWithLimit && (args.offset != null || args.limit != null)) {
		const sel = offsetLimitToSelector(args.offset, args.limit);
		if (sel === undefined) invalid = true;
		else extracted.push(sel);
	}

	// Normalize extracted selectors via parseSel so equivalent spellings (e.g. start_line: 20, end_line: 24 + range: "20-24") agree.
	const canonical = extracted.map(canonicalSelector);
	const uniqueSelectors = new Set(canonical);
	const rangeSel = !invalid && uniqueSelectors.size === 1 ? extracted[0] : undefined;

	if (rangeKeys.length > 0 && rangeSel === undefined) {
		throw buildRangeRefusalError(sent, readPath, extracted[0]);
	}

	if (rangeSel === undefined && !wantRaw) {
		// Only `raw: false` was sent; nothing to attach.
		return readPath;
	}

	const composed = attachSelectorToReadPath(readPath, rangeSel, wantRaw, cwd);
	if (composed === undefined) {
		throw buildRangeRefusalError(sent, readPath, rangeSel);
	}
	return composed;
}

/** Canonical string for a parsed range/tail selector so equivalent forms compare equal. */
function canonicalSelector(sel: string): string {
	const parsed = parseSelSafe(sel);
	if (parsed.kind === "lines") {
		return parsed.ranges.map(r => `${r.startLine}-${r.endLine ?? ""}`).join(",");
	}
	if (parsed.kind === "tail") {
		const ranges = parsed.ranges ? `${parsed.ranges.map(r => `${r.startLine}-${r.endLine ?? ""}`).join(",")},` : "";
		return `${ranges}-${parsed.count}`;
	}
	return sel;
}

function buildRangeRefusalError(sent: readonly string[], readPath: string, fallbackSel: string | undefined): ToolError {
	const names = sent.map(key => `\`${key}\``).join(", ");
	const router = InternalUrlRouter.instance();
	const { path: basePath, sel } = router.canResolve(readPath) ? router.split(readPath) : splitPathAndSel(readPath);
	const raw = sel?.toLowerCase().split(":").includes("raw") ? ":raw" : "";
	const example = `${basePath}${raw}:${fallbackSel ?? "A-B"}`;
	return new ToolError(`read takes no ${names} argument. Put the line range in path instead: ${example}`);
}

/**
 * Attach a translated line selector and/or `:raw` to `readPath`, preserving existing `:raw` and URL/query structure.
 * Returns `undefined` when `readPath` already carries a conflicting or incompatible selector (e.g. a different line
 * range, `:conflicts`, `:img`, a selector-less internal scheme, or a multi-path `;` list).
 */
function attachSelectorToReadPath(
	readPath: string,
	rangeSel: string | undefined,
	wantRaw: boolean,
	cwd?: string,
): string | undefined {
	// Never silently attach a range to a multi-path `;` list (which entry would it apply to?).
	if (readPath.includes(";") && splitTopLevelSemicolons(readPath).length > 1) return undefined;

	// Preserve trailing `?q=...` image questions (external/local paths).
	const { path: withoutQuestion, question } = splitImageQuestionTarget(readPath);
	const questionSuffix = question !== undefined ? `?q=${question}` : "";

	// External HTTP(S)/www URLs: parse via parseReadUrlTarget so host:port and existing selectors stay intact.
	// A bare `https://host:port` (no `/` after authority) has a port, not a line selector, so add `/` first
	// before handing it to `parseReadUrlTarget`, unless it ends in `:raw` (which is a valid bare-host selector).
	const urlInput =
		/^(?:https?:\/\/|www\.)[^/?#]+$/i.test(withoutQuestion) && !/:raw$/i.test(withoutQuestion)
			? `${withoutQuestion}/`
			: withoutQuestion;
	const urlTarget = parseReadUrlTarget(urlInput);
	if (urlTarget) {
		const merged = mergeParsedSelector(urlTarget.sel, rangeSel, wantRaw);
		if (merged === undefined) return undefined;
		let base = urlTarget.path;
		if (merged && /^(?:https?:\/\/|www\.)[^/?#]+$/i.test(base)) base = `${base}/`;
		return `${base}${merged ? `:${merged}` : ""}${questionSuffix}`;
	}

	// Internal URLs (`local://`, `skill://`, `git://`, etc.): peel through InternalUrlRouter.
	const router = InternalUrlRouter.instance();
	if (router.canResolve(withoutQuestion)) {
		const normalized = router.normalize(withoutQuestion);
		const scheme = extractUriScheme(normalized);
		const spec = scheme ? router.spec(scheme) : undefined;
		if (spec && spec.selectors !== "lines") return undefined;
		const peeled = router.split(withoutQuestion);
		const parsed = parseSelSafe(peeled.sel);
		if (peeled.sel !== undefined && parsed.kind === "none") return undefined;
		const merged = mergeParsedSelector(parsed, rangeSel, wantRaw);
		if (merged === undefined) return undefined;
		// Schemes with `portAuthority` (e.g. `ssh://host`) require a `/` before `:selector` so `:N` isn't a port.
		let base = peeled.path;
		if (merged && spec?.portAuthority && !base.slice(base.indexOf("://") + 3).includes("/")) {
			base = `${base}/`;
		}
		return `${base}${merged ? `:${merged}` : ""}${questionSuffix}`;
	}

	// Local paths (including archive members, JSON queries): prefer literal colon filenames when cwd is known.
	const split = cwd ? splitPathAndSelPreferringLiteralSync(withoutQuestion, cwd) : splitPathAndSel(withoutQuestion);
	const parsed = parseSelSafe(split.sel);
	if (split.sel !== undefined && parsed.kind === "none") return undefined;
	const merged = mergeParsedSelector(parsed, rangeSel, wantRaw);
	if (merged === undefined) return undefined;
	return `${split.path}${merged ? `:${merged}` : ""}${questionSuffix}`;
}

/** Combine an existing parsed selector with a translated range selector and/or `raw` flag; `undefined` on conflict. */
function mergeParsedSelector(
	existing: ParsedSelector,
	rangeSel: string | undefined,
	wantRaw: boolean,
): string | undefined {
	if (existing.kind === "conflicts" || existing.kind === "image") {
		// Neither `:conflicts` nor `:img` accepts a line range or `:raw`.
		return undefined;
	}
	if (existing.kind === "none") {
		if (wantRaw && rangeSel) return `raw:${rangeSel}`;
		if (wantRaw) return "raw";
		return rangeSel ?? "";
	}
	if (existing.kind === "raw") {
		return rangeSel ? `raw:${rangeSel}` : "raw";
	}
	// Existing selector already has a line range or tail.
	const existingRaw = existing.raw === true || wantRaw;
	const existingRange =
		existing.kind === "lines"
			? existing.ranges.map(r => `${r.startLine}-${r.endLine ?? ""}`).join(",")
			: `${existing.ranges ? `${existing.ranges.map(r => `${r.startLine}-${r.endLine ?? ""}`).join(",")},` : ""}-${existing.count}`;
	if (rangeSel !== undefined && canonicalSelector(rangeSel) !== canonicalSelector(existingRange)) {
		return undefined;
	}
	return existingRaw ? `raw:${existingRange}` : existingRange;
}

export type ReadToolInput = typeof readSchema.infer;

type ReadParams = ReadToolInput;

/**
 * The source window a text read showed, on the result's details (never serialized), for the Spotlight
 * experiment's shaping. Recorded only while the session shapes tool output.
 */
const kSpotlightWindow = Symbol("read.spotlightWindow");

/**
 * Marks a result whose file was gathered past the plain window for shaping (a whole-file read): its plain
 * equivalent, which the trace sizes and a held-out result shows, takes a read of its own. A whole file that fits
 * the plain read's smallest page is not marked: the plain read is the same.
 */
const kSpotlightWide = Symbol("read.spotlightWide");

/** Split `text` on `;` outside quotes and `()`/`[]`/`{}` nesting, where a jq filter keeps its own `;`. */
function splitTopLevelSemicolons(text: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let quoted = false;
	let start = 0;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (quoted) {
			if (ch === "\\") i++;
			else if (ch === '"') quoted = false;
		} else if (ch === '"') quoted = true;
		else if (ch === "(" || ch === "[" || ch === "{") depth++;
		else if ((ch === ")" || ch === "]" || ch === "}") && depth > 0) depth--;
		else if (ch === ";" && depth === 0) {
			parts.push(text.slice(start, i).trim());
			start = i + 1;
		}
	}
	parts.push(text.slice(start).trim());
	return parts.filter(part => part.length > 0);
}

/**
 * Split a `;` list whose parts carry `?q=` queries (`a.json?q=.x;b.json?q=.y`) before query routing claims the
 * rest of the list as one filter. Every part must name an existing file or a routed URL.
 */
async function splitQueryPathList(readPath: string, cwd: string): Promise<string[] | null> {
	if (!readPath.includes("?") || !readPath.includes(";")) return null;
	if ((await probeLiteralPathExists(readPath, cwd)) !== "missing") return null;
	const parts = splitTopLevelSemicolons(readPath);
	if (parts.length < 2) return null;
	const router = InternalUrlRouter.instance();
	for (const part of parts) {
		if (router.canResolve(part)) continue;
		const query = part.indexOf("?");
		const filePath = splitPathAndSel(query < 0 ? part : part.slice(0, query)).path;
		if ((await probeLiteralPathExists(filePath, cwd)) !== "exists") return null;
	}
	return parts;
}

/**
 * A `;`/`,` path list's structure, on its joined result: {@link ReadTool.execute} shapes its parts as blocks of one
 * call and joins them again ({@link joinReadList}).
 */
const kReadList = Symbol("read.list");

interface ReadDetailsWithWindow extends ReadToolDetails {
	[kSpotlightWindow]?: ShapeInput["read"];
	[kSpotlightWide]?: true;
	[kReadList]?: ReadList;
}

/** A `;`/`,` path list as read: its note, then in order each part read, a nested list, or a part that failed. */
interface ReadList {
	notice: string;
	entries: ({ part: ShapePart<ReadToolDetails> } | { list: ReadList } | { error: string })[];
}

/**
 * The content of `list` with each part's result as `resultOf` gives it, and the layout of its joined text: the list's
 * notes, the blank lines between entries and each part's repeat-read hint (`hints`, after its text) are literal text,
 * each part with text is a slot (its index in `parts`), its editable rows placed in `rows`. Entries' texts join with a
 * blank line into one text block until an image ends it; a nested list's entries join as the outer list's. A part's
 * text is placed whole where its first text block was, its images after it.
 */
function joinReadList(
	list: ReadList,
	resultOf: (part: ShapePart<ReadToolDetails>) => AgentToolResult<ReadToolDetails>,
	hints?: ReadonlyMap<ShapePart<ReadToolDetails>, string>,
): {
	content: Array<UserContentBlock>;
	layout: (string | number)[];
	parts: ShapePart<ReadToolDetails>[];
	rows: OutputRows[];
} {
	const content: Array<UserContentBlock> = [];
	const layout: (string | number)[] = [];
	const parts: ShapePart<ReadToolDetails>[] = [];
	const rows: OutputRows[] = [];
	let flushedLines = 0;
	let block: (string | number)[] = [];
	let pendingText = "";
	let wroteText = false;
	const append = (piece: string | number, text: string) => {
		if (pendingText.length > 0) {
			pendingText += "\n\n";
			block.push("\n\n");
		}
		if (typeof piece === "number") {
			rows.push(...placeReadRows(resultOf(parts[piece]), flushedLines + countNewlines(pendingText)));
		}
		pendingText += text;
		block.push(piece);
	};
	const flush = () => {
		if (pendingText.length > 0) {
			// The joined text of a result's text blocks puts a newline between blocks.
			if (wroteText) layout.push("\n");
			content.push({ type: "text", text: pendingText });
			layout.push(...block);
			wroteText = true;
			flushedLines += countNewlines(pendingText) + 1;
		}
		block = [];
		pendingText = "";
	};
	const walk = (current: ReadList) => {
		append(current.notice, current.notice);
		for (const entry of current.entries) {
			if ("error" in entry) append(`[${entry.error}]`, `[${entry.error}]`);
			else if ("list" in entry) walk(entry.list);
			else {
				const result = resultOf(entry.part);
				const texts = result.content.filter((item): item is TextContent => item.type === "text");
				if (texts.length) {
					parts.push(entry.part);
					append(parts.length - 1, texts.map(item => item.text).join("\n"));
					const hint = hints?.get(entry.part);
					if (hint) {
						pendingText += `\n\n${hint}`;
						block.push(`\n\n${hint}`);
					}
				}
				for (const item of result.content) {
					if (item.type === "text") continue;
					flush();
					content.push(item);
				}
			}
		}
	};
	walk(list);
	flush();
	return { content, layout, parts, rows };
}

/**
 * Resolve the filesystem path a read result should hyperlink to: the explicit
 * `resolvedPath` when the read corrected/resolved the input, else the absolute
 * path plain-file reads record only in `meta.source`. Returns `null` for
 * URL/internal sources that are not fs paths.
 */
function readDetailsLinkPath(details: ReadToolDetails | undefined): string | null {
	if (typeof details?.resolvedPath === "string") return details.resolvedPath;
	const source = details?.meta?.source;
	return source?.type === "path" && typeof source.value === "string" ? source.value : null;
}

/** Identical reads tolerated before the loop hint is appended. */
const REPEAT_READ_HINT_THRESHOLD = 3;
/** Per-session cap on tracked read keys; the map resets when exceeded. */
const REPEAT_READ_TRACKER_CAP = 64;

/**
 * Append a loop-breaking hint when the same read selector returns
 * byte-identical output repeatedly. Weak models re-issue an unchanged read
 * dozens of times (observed: 29 bare re-reads of one file, ~645k tokens);
 * naming the repetition breaks the loop the same way the edit no-op guard
 * does. Tracking is per session and resets whenever the output changes.
 */
function appendRepeatReadHint(session: ToolSession, path: string, result: AgentToolResult<ReadToolDetails>): void {
	const notice = repeatReadNotice(session, path, result);
	const block = result.content.find(entry => entry.type === "text");
	if (notice && block) block.text = appendReadNotice(block.text, notice, (result.details ??= {}), "\n\n");
}

/** Counts `result` as a read of `path`; the loop-breaking hint when it repeats identical output often enough. */
function repeatReadNotice(
	session: ToolSession,
	path: string,
	result: AgentToolResult<ReadToolDetails>,
): string | undefined {
	const block = result.content?.find(entry => entry.type === "text");
	if (!block || typeof block.text !== "string" || block.text.length === 0 || result.isError) return;

	const state = getToolConversationState(session);
	state.repeatReads ??= new Map();
	const tracker = state.repeatReads;
	if (tracker.size > REPEAT_READ_TRACKER_CAP) tracker.clear();

	let hash = BigInt(result.content.length);
	for (const content of result.content) {
		hash = Bun.hash.wyhash(content.type, hash);
		if (content.type === "text") {
			hash = Bun.hash.wyhash(content.text, hash);
		} else if (content.type === "image" || content.type === "audio") {
			hash = Bun.hash.wyhash(content.mimeType, hash);
			hash = Bun.hash.wyhash(content.data, hash);
		} else if (content.type === "video") {
			// The id tracks the file's revision, so it covers the source and preview.
			hash = Bun.hash.wyhash(content.videoId, hash);
		}
	}
	const entry = tracker.get(path);
	if (!entry || entry.hash !== hash) {
		tracker.set(path, { hash, count: 1 });
		return;
	}
	entry.count++;
	if (entry.count < REPEAT_READ_HINT_THRESHOLD) return;
	const next = acceptsLineSelector(path, result.details?.contentType)
		? "use a narrower selector (path:A-B), or proceed"
		: "proceed";
	return `[You have received this identical output ${entry.count} times. Re-reading '${path}' will not change it — ${next} with the edit.]`;
}

/**
 * Whether `path` takes a trailing `:A-B` line selector: filesystem paths, web
 * URLs and `lines` schemes do; selector-free schemes (`attachment://`),
 * opaque MCP resources and unregistered schemes would read the tail as part of the URL.
 */
function acceptsLineSelector(path: string, contentType: string | undefined): boolean {
	if (contentType?.startsWith("audio/") || contentType?.startsWith("video/")) return false;
	const router = InternalUrlRouter.instance();
	if (!router.canResolve(path)) return true;
	const scheme = extractUriScheme(router.normalize(path));
	return scheme !== undefined && router.spec(scheme)?.selectors === "lines";
}

/** Whether `readPath` is one web URL, whose fetch reads nothing an earlier call could have changed. */
function isSingleWebUrl(readPath: string): boolean {
	if (readPath.includes(";")) return false;
	try {
		return parseReadUrlTarget(readPath) !== null;
	} catch {
		// A malformed URL selector: the read reports it.
		return false;
	}
}

/**
 * Read tool implementation.
 *
 * Reads files with support for images, converted documents (via markit), and text.
 * Directories return a formatted listing with modification times.
 */
export class ReadTool implements AgentTool<typeof readSchema, ReadToolDetails>, FileTouchingTool {
	readonly name = "read";
	readonly readsSkillUris = true;
	readonly approval = (args: unknown): ToolTier => {
		let readPath = "";
		if (args && typeof args === "object" && "path" in args) readPath = String(args.path ?? "");
		const urlTier = InternalUrlRouter.instance().readTier(readPath);
		if (urlTier !== "read") return urlTier;
		readPath = splitImageQuestionTarget(readPath).path;
		const target = splitPathAndSel(readPath);
		return target.sel === undefined && splitPdfImageReadPath(readPath) ? "exec" : "read";
	};
	/**
	 * `always-ask-cached` key: the file this read targets, with every selector
	 * (`:120-140`, `:raw`, `:img`, `?q=`) peeled, so all reads of one file share
	 * a single grant. Internal-URL targets keep their normalized form.
	 *
	 * Public web reads (`http(s)://`, `www.`) report no key at all: their
	 * contents are already public, so the cached mode allows them like a
	 * listing instead of asking, and there is nothing to remember. The legacy
	 * PDF image-member syntax keeps its target — that read is exec-tier, and
	 * its remembered grant is what silences the prompt.
	 */
	readonly approvalCacheTargets = (args: unknown): readonly string[] | undefined => {
		const rawPath = args && typeof args === "object" && "path" in args ? String(args.path ?? "") : "";
		if (rawPath.length === 0) return undefined;
		const withoutImageQuestion = splitImageQuestionTarget(rawPath).path;
		const router = InternalUrlRouter.instance();
		// Authorization must key what execution reads: an existing literal file like `notes:1` is
		// read literally, so its grant belongs to `notes:1`, not to `notes`.
		const { path: selectorless, sel } = router.canHandle(withoutImageQuestion)
			? router.split(withoutImageQuestion)
			: splitPathAndSelPreferringLiteralSync(withoutImageQuestion, this.session.cwd);
		if (isReadableUrlPath(selectorless) && !(sel === undefined && splitPdfImageReadPath(withoutImageQuestion))) {
			// Nobody needs permission to read a public page, so those stay ungated. A private host —
			// loopback, a private or link-local address, a single-label intranet name — is reachable
			// only from inside this machine or network, so it is gated like a file.
			if (isApprovalPublicUrl(selectorless)) return undefined;
		}
		const key = approvalTargetKey(this.session.cwd, selectorless);
		if (key === undefined) return undefined;
		// A directory read lists that folder itself, so it keys as the folder grant: approving it
		// covers the folder's own entries, and a parent folder's grant never authorizes reading a
		// subfolder's contents.
		if (path.isAbsolute(key) && !approvalTargetNamesFile(key)) return [approvalDirectoryKey(key)];
		return [key];
	};
	readonly formatApprovalDetails = (args: unknown): string[] => {
		const rawPath = args && typeof args === "object" && "path" in args ? String(args.path ?? "") : "";
		return [`Path: ${rawPath.length > 0 ? truncateForPrompt(rawPath) : "(missing)"}`];
	};
	/**
	 * The file or folder this read looks at, keyed as {@link approvalCacheTargets} keys it; none for one web URL;
	 * unknown for a `;` list. A URL whose handler rewrites a local file (`conflict://N`) names that file, so reads
	 * stay ordered with writes to that file and its conflict URLs; `undefined` when the handler cannot name it.
	 */
	touchedFiles(args: unknown): readonly string[] | undefined {
		const readPath = args && typeof args === "object" && "path" in args ? String(args.path ?? "") : "";
		if (isSingleWebUrl(readPath)) return [];
		if (readPath.includes(";")) return undefined;
		let rewritten: string | undefined | null;
		try {
			const router = InternalUrlRouter.instance();
			const target = recoverConflictUriPrefix(splitImageQuestionTarget(readPath).path);
			rewritten = router.rewrittenFile(router.split(target.path).path, this.session);
		} catch {
			return undefined;
		}
		if (rewritten !== null) {
			const key = rewritten === undefined ? undefined : approvalTargetKey(this.session.cwd, rewritten);
			return key === undefined ? undefined : [key];
		}
		return this.approvalCacheTargets(args);
	}
	readonly label = "Read";
	readonly loadMode = "essential";
	/** Rendered per access so the hashline guidance follows a live `edit.mode` change. */
	get description(): string {
		const displayMode = resolveFileDisplayMode(this.session);
		return prompt.render(readDescription, {
			IS_HL_MODE: displayMode.hashLines,
			HAS_LINE_NUMBERS: displayMode.lineNumbers,
		});
	}
	/**
	 * `help://read/sources`: selector reference for the sources the description only names.
	 * `help://read/urls`: internal-URL grammar the system prompt's one-line entries leave out.
	 */
	docTopics(): Record<string, string> {
		return getReadDocTopics(this.session.settings, InternalUrlRouter.instance().reference());
	}
	readonly parameters = readSchema;
	readonly strict = true;

	constructor(
		private readonly session: ToolSession,
		private readonly completeModelRequest: typeof completeSimple = completeSimple,
	) {}

	/** Live `read.defaultLimit`, clamped to `[1, DEFAULT_MAX_LINES]`. */
	get #defaultLimit(): number {
		return Math.max(1, Math.min(cfgReadDefaultLimit.get(this.session.settings), DEFAULT_MAX_LINES));
	}

	/**
	 * Recover the active approved plan when a model rewrites its internal URL
	 * as a same-basename path in the working-directory root.
	 *
	 * Only missing cwd-root paths qualify, so a real working-tree file always
	 * wins and unrelated paths cannot escape into the session artifact sandbox.
	 */
	async #approvedPlanAlias(missingAbsolutePath: string, signal?: AbortSignal): Promise<string | undefined> {
		const planReferencePath = this.session.getPlanReferencePath?.();
		if (!planReferencePath) return undefined;

		const requestedPath = path.resolve(missingAbsolutePath);
		if (path.dirname(requestedPath) !== path.resolve(this.session.cwd)) return undefined;

		let approvedPlanPath: string | null;
		try {
			approvedPlanPath = await InternalUrlRouter.instance().locate(
				planReferencePath,
				sessionResolveContext(this.session, { signal }),
			);
		} catch {
			return undefined;
		}
		return approvedPlanPath !== null && path.basename(requestedPath) === path.basename(approvedPlanPath)
			? approvedPlanPath
			: undefined;
	}

	async #tryReadDelimitedPaths(
		readPath: string,
		signal: AbortSignal | undefined,
		toolContext: AgentToolContext | undefined,
		routedUrlPredicate?: (entry: string) => boolean,
	): Promise<AgentToolResult<ReadToolDetails> | null> {
		const parts = await splitDelimitedPathEntry(readPath, this.session.cwd, { routedUrlPredicate });
		return parts ? this.#readDelimitedParts(parts, signal, toolContext) : null;
	}

	/**
	 * Read each part as its own read, unshaped: {@link execute} shapes the parts as blocks of the list's one call.
	 * `toolContext` carries flags such as `rawImages` into every part.
	 */
	async #readDelimitedParts(
		parts: string[],
		signal: AbortSignal | undefined,
		toolContext: AgentToolContext | undefined,
	): Promise<AgentToolResult<ReadToolDetails>> {
		const notice = `Note: interpreted as ${parts.length} paths: ${parts.join(", ")}`;
		const notes = [notice];
		const list: ReadList = { notice, entries: [] };
		const displayReadTargets: string[] = [];
		const displayReadTargetLinks: Array<string | null> = [];
		const readPart = (part: string, plainWindow?: boolean) =>
			this.#executeInner("read-delimited-part", { path: part }, signal, undefined, toolContext, plainWindow);

		for (const part of parts) {
			try {
				const result = await readPart(part);
				const partDetails: ReadDetailsWithWindow | undefined = result.details;
				const nested = partDetails?.[kReadList];
				list.entries.push(
					nested
						? { list: nested }
						: {
								part: {
									request: { path: part, raw: partDetails?.raw, read: partDetails?.[kSpotlightWindow] },
									result,
									plain: partDetails?.[kSpotlightWide] ? () => readPart(part, true) : undefined,
								},
							},
				);
				const nestedTargets = result.details?.displayReadTargets;
				if (nestedTargets?.length) {
					const nestedLinks = result.details?.displayReadTargetLinks;
					for (const [index, target] of nestedTargets.entries()) {
						displayReadTargets.push(target);
						displayReadTargetLinks.push(nestedLinks?.[index] ?? null);
					}
				} else {
					displayReadTargets.push(result.details?.suffixResolution?.to ?? part);
					displayReadTargetLinks.push(readDetailsLinkPath(result.details));
				}
			} catch (error) {
				if (error instanceof ToolAbortError || signal?.aborted) throw error;
				const message = error instanceof Error ? error.message : String(error);
				const errorNote = `Could not read ${part}: ${message}`;
				notes.push(errorNote);
				displayReadTargets.push(part);
				displayReadTargetLinks.push(null);
				list.entries.push({ error: errorNote });
			}
		}

		const joined = joinReadList(list, part => part.result);
		const details: ReadDetailsWithWindow = {
			notes,
			displayReadTargets,
			displayReadTargetLinks,
			[kReadList]: list,
			[kReadRows]: joined.rows,
		};
		return toolResult<ReadToolDetails>(details).content(joined.content).done();
	}

	/**
	 * Reinterpret a read target pointing at a video file. Timestamp selectors
	 * (`clip.mp4:1h5m42s`, `clip.mp4:0:05`) never survive line-selector parsing,
	 * so peel one off the raw path whenever it parses as a video frame or
	 * timestamp selector; a literal file named by the peeled path wins, and
	 * `splitPathAndSelPreferringLiteral` already reports the full entry as the
	 * peeled path whenever that entry exists. The base does not have to sit in
	 * the session cwd: unique workspace suffixes still resolve it, and a genuinely
	 * missing file then reports its path instead of a colon-mangled one.
	 */
	async #applyVideoSelectorFallback(
		literalSplit: { path: string; sel?: string },
		readPath: string,
	): Promise<{ path: string; sel?: string }> {
		const videoSplit = splitVideoReadTarget(readPath);
		if (!videoSplit) return literalSplit;
		if ((await probeLiteralPathExists(literalSplit.path, this.session.cwd)) === "exists") return literalSplit;
		return videoSplit;
	}

	/**
	 * Read a video file as a contact-sheet preview grid (bare read) or a single
	 * frame (`:412` frame index, `:1h5m42s`/`:90s` timestamp). Both ride the
	 * image pipeline so model context sees real pixels plus a metadata block.
	 */
	async #readAudioFile(
		absolutePath: string,
		fileSize: number,
		suffixResolution: { from: string; to: string } | undefined,
		range: MediaRange | undefined,
		signal?: AbortSignal,
		/** Where the file was downloaded from; the file itself is then temporary. */
		url?: string,
	): Promise<AgentToolResult<ReadToolDetails>> {
		const resolvedDisplayPath = url ?? formatPathRelativeToCwd(absolutePath, this.session.cwd);
		const mimeType = audioMimeForPath(absolutePath);
		const applySuffix = (text: string): string =>
			suffixResolution ? prependSuffixResolutionNotice(text, suffixResolution) : text;
		let meta: AudioMetadata;
		try {
			meta = await probeAudio(absolutePath, signal);
		} catch (error) {
			if (error instanceof AudioError) throw new ToolError(error.message);
			throw error;
		}
		const detailsLine = formatAudioDetails(resolvedDisplayPath, meta, fileSize, mimeType);
		const activeModel = this.session.getActiveModel?.();
		const supportsAudio = activeModel?.input.includes("audio") === true;
		if (!supportsAudio) {
			const target = range ? `${resolvedDisplayPath}:${range.start}-${range.end}` : resolvedDisplayPath;
			const speech = transcriptHint(this.session, target);
			return toolResult<ReadToolDetails>({
				resolvedPath: absolutePath,
				contentType: mimeType,
				fileSize,
				suffixResolution,
			})
				.text(applySuffix(`${detailsLine}\n(active model does not support native audio input)${speech}`))
				.sourcePath(absolutePath)
				.done();
		}
		try {
			const prepared = await prepareAudioContent(absolutePath, {
				signal,
				meta,
				mimeType,
				range,
			});
			// Only now: a refused recording must not leave a copy behind.
			const kept = range ? undefined : await this.session.keepMediaFile?.(absolutePath, "audio");
			const audio = { ...prepared.audio, sourcePath: kept?.url ?? url ?? absolutePath };
			const clip = range ? `\nClip: ${range.start}s to ${range.end}s` : "";
			const note = `${clip}${prepared.transcoded ? "\n(converted to MP3)" : ""}`;
			return toolResult<ReadToolDetails>({
				resolvedPath: absolutePath,
				contentType: prepared.audio.mimeType,
				fileSize,
				suffixResolution,
			})
				.content([{ type: "text", text: applySuffix(`${detailsLine}${note}`) }, audio])
				.sourcePath(absolutePath)
				.done();
		} catch (error) {
			if (error instanceof AudioError) throw new ToolError(error.message);
			throw error;
		}
	}

	/** Read what is said in an audio file or a video's soundtrack, from one request to a model that takes audio. */
	async #readTranscript(
		absolutePath: string,
		fileSize: number,
		suffixResolution: { from: string; to: string } | undefined,
		range: MediaRange | undefined,
		signal?: AbortSignal,
		/** Where the file was downloaded from; the file itself is then temporary. */
		url?: string,
	): Promise<AgentToolResult<ReadToolDetails>> {
		const displayPath = url ?? formatPathRelativeToCwd(absolutePath, this.session.cwd);
		const resolved = resolveTranscriptModel(this.session);
		let isVideo: boolean;
		let transcript: string | undefined;
		try {
			// Audio-only WebM containers share the `.webm` extension with video.
			isVideo = isVideoPath(absolutePath) && (await probeVideo(absolutePath, signal)).videoCodec !== undefined;
			transcript = await transcribeRecording(
				this.session,
				resolved,
				absolutePath,
				range,
				signal,
				this.completeModelRequest,
			);
		} catch (error) {
			if (error instanceof AudioError || error instanceof VideoError) throw new ToolError(error.message);
			throw error;
		}
		const clip = range ? ` from ${range.start}s to ${range.end}s` : "";
		const frames = isVideo ? `; read ${displayPath}:<time> for the frame at one` : "";
		const text =
			transcript === undefined
				? `The audio of ${displayPath}${clip} is silent, so there is nothing to transcribe.`
				: `Transcript of ${displayPath}${clip} by ${resolved.model.provider}/${resolved.model.id}. Times are from the start of the file${frames}.\n\n${transcript}`;
		return toolResult<ReadToolDetails>({
			resolvedPath: absolutePath,
			contentType: isVideo ? videoMimeForPath(absolutePath) : audioMimeForPath(absolutePath),
			fileSize,
			suffixResolution,
		})
			.text(suffixResolution ? prependSuffixResolutionNotice(text, suffixResolution) : text)
			.sourcePath(absolutePath)
			.done();
	}

	async #readVideoFile(
		sourceFile: string,
		sel: string | undefined,
		fileSize: number,
		suffixResolution: { from: string; to: string } | undefined,
		question: string | undefined,
		signal?: AbortSignal,
		/** Where the file was downloaded from; the file itself is then temporary. */
		url?: string,
	): Promise<AgentToolResult<ReadToolDetails>> {
		let absolutePath = sourceFile;
		if (question !== undefined) throw new ToolError(IMAGE_QUESTION_SELECTOR_ERROR);
		const filePath = url ?? formatPathRelativeToCwd(sourceFile, this.session.cwd);
		const selector = parseVideoSelector(sel);
		const resolvedDisplayPath = selector?.kind === "range" ? `${filePath}:${sel?.trim()}` : filePath;
		let mimeType = videoMimeForPath(absolutePath);
		if (selector === null && sel !== undefined) {
			throw new ToolError(
				`Invalid selector ':${sel}' on '${resolvedDisplayPath}'. Use :<frame> (e.g. :412) or :<timestamp> (e.g. :1h5m42s, :90s) to extract a frame, :<start>-<end> (e.g. :90-150, :1:30-2:30) for a clip, :transcript for what is said, or read without a selector for a preview grid.`,
			);
		}
		const applySuffix = (text: string): string =>
			suffixResolution ? prependSuffixResolutionNotice(text, suffixResolution) : text;
		let meta: VideoMetadata;
		try {
			meta = await probeVideo(absolutePath, signal);
		} catch (error) {
			if (error instanceof VideoError) throw new ToolError(error.message);
			throw error;
		}
		const range = selector?.kind === "range" ? selector : undefined;
		// Audio-only WebM containers share the `.webm` extension with video.
		if (!meta.videoCodec && meta.audioCodec && (selector === null || range)) {
			return this.#readAudioFile(absolutePath, fileSize, suffixResolution, range, signal, url);
		}
		const activeModel = this.session.getActiveModel?.();
		const inline = activeModel !== undefined && sendsVideoInputOnWire(activeModel);
		const inlineBudget = inline ? inlineMediaBudget(activeModel) : Infinity;
		const frame = selector?.kind === "range" ? null : selector;
		// A clip, or a container the model cannot read, becomes an MP4 the rest of this read works on.
		const convert =
			range !== undefined ||
			(inline && frame === null && !isInlineVideoMime(mimeType) && base64Length(fileSize) <= inlineBudget);
		using tmp = convert ? TempDir.createSync("@pi-video-clip-") : undefined;
		if (tmp) {
			const output = tmp.join(`${path.basename(absolutePath, path.extname(absolutePath))}.mp4`);
			try {
				await writeMp4(absolutePath, output, meta, range, signal);
				meta = await probeVideo(output, signal);
			} catch (error) {
				if (error instanceof VideoError) throw new ToolError(error.message);
				throw error;
			}
			if (!meta.videoCodec)
				throw new ToolError(`No video at :${sel}; it may be past the end of '${resolvedDisplayPath}'.`);
			absolutePath = output;
			mimeType = "video/mp4";
			fileSize = Bun.file(output).size;
		}
		const fits = base64Length(fileSize) <= inlineBudget;
		const sizeNote = fits
			? ""
			: "\nToo large to send as video: read a shorter clip with :<start>-<end> (e.g. :0-60).";
		if (activeModel && takesVideoReferences(activeModel) && frame === null && fits) {
			const kept = await this.session.keepMediaFile?.(absolutePath, "video");
			if ((tmp || url) && !kept) throw new ToolError("The video could not be stored in the session.");
			const sourcePath = kept?.url ?? absolutePath;
			// A kept copy is content-addressed; the live path is not, so key it on the file's revision.
			const identity = kept ? sourcePath : `${sourcePath}\0${(await fs.stat(absolutePath)).mtimeMs}\0${fileSize}`;
			const videoId = `vid_r_${Bun.hash(identity).toString(36).slice(0, 12)}`;
			let preview: ImageContent | undefined;
			try {
				const sheet = await buildVideoContactSheetPng(absolutePath, meta, signal);
				preview = { type: "image", data: sheet.png.data, mimeType: sheet.png.mimeType };
			} catch {
				// Contact sheet is only needed as a fallback when switching to a model that takes no video.
			}
			const text = applySuffix(
				`Video: ${formatVideoDetails(resolvedDisplayPath, meta, fileSize, mimeType)}\n${inline ? "Attached as video." : `Attached for native video_read inspection (video_id: ${videoId}).`}`,
			);
			return toolResult<ReadToolDetails>({
				resolvedPath: sourceFile,
				contentType: mimeType,
				fileSize,
				suffixResolution,
			})
				.content([
					{ type: "text", text },
					{
						type: "video",
						videoId,
						sourcePath,
						mimeType: mimeType ?? "video/mp4",
						...(preview ? { preview } : {}),
						metadata: {
							...(meta.durationSec !== undefined ? { durationSeconds: meta.durationSec } : {}),
							...(meta.width !== undefined ? { width: meta.width } : {}),
							...(meta.height !== undefined ? { height: meta.height } : {}),
							...(meta.fps !== undefined ? { sourceFps: meta.fps } : {}),
							hasAudio: meta.audioCodec !== undefined,
							fileSize,
						},
					},
				])
				.sourcePath(sourceFile)
				.done();
		}
		// Neither the preview nor the metadata carries the soundtrack.
		const speech =
			frame === null && meta.audioCodec !== undefined && (!url || isVideoPath(filePath))
				? transcriptHint(this.session, resolvedDisplayPath)
				: "";
		if (!(activeModel?.input.includes("image") ?? true)) {
			const hint =
				"\n\nIf you want to see the video, read a frame with " +
				`${filePath}:<timestamp> (e.g. :0:05) or ${filePath}:<frame> (e.g. :412).${speech}`;
			return toolResult<ReadToolDetails>({
				resolvedPath: sourceFile,
				contentType: mimeType,
				fileSize,
				suffixResolution,
			})
				.text(
					applySuffix(`${formatVideoDetails(resolvedDisplayPath, meta, fileSize, mimeType)}${frame ? "" : hint}`),
				)
				.sourcePath(sourceFile)
				.done();
		}
		let png: VideoPng;
		let label: string;
		try {
			if (frame) {
				png = await extractVideoFramePng(absolutePath, frame, signal);
				label =
					frame.kind === "time"
						? `Video frame: ${resolvedDisplayPath} @ ${frame.raw}`
						: `Video frame: ${resolvedDisplayPath} (frame ${frame.frame})`;
			} else {
				const sheet = await buildVideoContactSheetPng(absolutePath, meta, signal);
				png = sheet.png;
				label = `Video preview grid: ${resolvedDisplayPath} (${sheet.thumbs} frames, ${sheet.cols}x${sheet.rows})`;
			}
		} catch (error) {
			if (error instanceof VideoError) throw new ToolError(error.message);
			throw error;
		}
		let image: ImageContent = { type: "image", data: png.data, mimeType: png.mimeType };
		let dimensionNote: string | undefined;
		if (!cfgImagesNoAutoResize.get(this.session.settings)) {
			try {
				const resized = await resizeImage(image, {
					excludeWebP: webpExclusionForModel(this.session.getActiveModel?.()),
				});
				dimensionNote = formatDimensionNote(resized);
				image = { type: "image", data: resized.data, mimeType: resized.mimeType };
			} catch {
				// Fall back to the extracted PNG when resize fails.
			}
		}
		const previewBytes = Buffer.from(image.data, "base64").length;
		if (previewBytes > MAX_IMAGE_SIZE) {
			throw new ToolError(
				`Video preview too large: ${formatBytes(previewBytes)} exceeds ${formatBytes(MAX_IMAGE_SIZE)} limit.`,
			);
		}
		const text = applySuffix(
			`${label}\n${formatVideoDetails(resolvedDisplayPath, meta, fileSize, mimeType)}${dimensionNote ? `\n${dimensionNote}` : ""}${frame ? "" : sizeNote}${speech}`,
		);
		return toolResult<ReadToolDetails>({
			resolvedPath: sourceFile,
			contentType: mimeType,
			fileSize,
			suffixResolution,
		})
			.content([{ type: "text", text }, image])
			.sourcePath(sourceFile)
			.done();
	}

	/** Audio and video a URL read downloads: what the active model is sent, or either for a transcript. */
	#fetchableMedia(sel?: string): FetchMediaKinds {
		if (parseTranscriptSelector(sel)) return { audio: true, video: true };
		const model = this.session.getActiveModel?.();
		return {
			audio: model?.input.includes("audio") === true,
			video: model !== undefined && takesVideoReferences(model),
		};
	}

	/** Read a downloaded recording or video as a local file; `sel` is its clip or frame selector. */
	async #readFetchedMedia(
		{ details: { url, ...entry } }: ReadUrlEntry,
		{ bytes, extension }: FetchedMedia,
		sel: string | undefined,
		signal: AbortSignal | undefined,
	): Promise<AgentToolResult<ReadToolDetails>> {
		using tmp = TempDir.createSync("@pi-fetch-media-");
		const file = tmp.join(`media${extension}`);
		await Bun.write(file, bytes);
		const transcript = parseTranscriptSelector(sel);
		const { content, details } = transcript
			? await this.#readTranscript(file, bytes.byteLength, undefined, transcript.range, signal, url)
			: isVideoPath(file)
				? await this.#readVideoFile(file, sel, bytes.byteLength, undefined, undefined, signal, url)
				: await this.#readAudioFile(
						file,
						bytes.byteLength,
						undefined,
						parseMediaRange(sel) ?? undefined,
						signal,
						url,
					);
		const method = details?.contentType?.startsWith("audio/") ? "audio" : "video";
		return toolResult<ReadToolDetails>({
			...entry,
			url,
			contentType: details?.contentType ?? entry.contentType,
			method,
		})
			.content(content)
			.sourceUrl(entry.finalUrl)
			.done();
	}

	async #readPdfPageScreenshot(options: PdfPageReadOptions): Promise<AgentToolResult<ReadToolDetails>> {
		const { readPath, absolutePdfPath, page, pdfFileSize, question, suffixResolution, signal } = options;
		const screenshot = await renderPdfPageScreenshot(this.session, absolutePdfPath, page, signal);
		const screenshotFile = Bun.file(screenshot.dest);
		const screenshotMetadata = await readImageMetadata(screenshot.dest);
		const loaded = await this.#loadImageContent({
			readPath,
			absolutePath: screenshot.dest,
			mimeType: screenshot.mimeType,
			imageMetadata: screenshotMetadata,
			fileSize: screenshotFile.size,
			question,
			questionPath: readPath,
			signal,
		});
		noteSuffixResolution(loaded.content, suffixResolution);
		const image = loaded.content.find((entry): entry is ImageContent => entry.type === "image");
		const details: ReadToolDetails = {
			...loaded.details,
			resolvedPath: absolutePdfPath,
			contentType: image?.mimeType ?? screenshot.mimeType,
			fileSize: pdfFileSize,
			suffixResolution,
		};
		return toolResult(details).content(loaded.content).sourcePath(loaded.sourcePath).done();
	}

	/**
	 * Build content for an image: answer an explicit question, return metadata
	 * to text-only models, or inline pixels for image-capable models.
	 */
	async #loadImageContent(options: {
		readPath: string;
		absolutePath: string;
		mimeType: string;
		imageMetadata: ImageMetadata | null;
		fileSize: number;
		imageKind?: "svg" | "heif" | "transcoded";
		question?: string;
		questionPath?: string;
		signal?: AbortSignal;
	}): Promise<{ content: Array<TextContent | ImageContent>; details: ReadToolDetails; sourcePath: string }> {
		const { readPath, absolutePath, mimeType, imageMetadata, fileSize, imageKind, question, questionPath, signal } =
			options;
		if (!question && !(this.session.getActiveModel?.()?.input.includes("image") ?? true)) {
			const outputMime = imageMetadata?.mimeType ?? mimeType;
			const imageQuestionPath = questionPath ?? formatPathRelativeToCwd(absolutePath, this.session.cwd);
			const metadataLines = [
				"Image metadata:",
				`- MIME: ${outputMime}`,
				`- Bytes: ${fileSize} (${formatBytes(fileSize)})`,
				imageMetadata?.width !== undefined && imageMetadata.height !== undefined
					? `- Dimensions: ${imageMetadata.width}x${imageMetadata.height}`
					: "- Dimensions: unknown",
				imageMetadata?.channels !== undefined ? `- Channels: ${imageMetadata.channels}` : "- Channels: unknown",
				imageMetadata?.hasAlpha === true
					? "- Alpha: yes"
					: imageMetadata?.hasAlpha === false
						? "- Alpha: no"
						: "- Alpha: unknown",
			];
			// Under `images.questionRouting: active` a text-only active model cannot answer `?q=` either.
			if (cfgImagesQuestionRouting.get(this.session.settings) !== "active") {
				metadataLines.push(
					"",
					`To analyze the image, read \`${imageQuestionPath}?q=<question>\` — the question is answered by a vision model and returned as text.`,
				);
			}
			return { content: [{ type: "text", text: metadataLines.join("\n") }], details: {}, sourcePath: absolutePath };
		}
		if (fileSize > MAX_IMAGE_SIZE) {
			const sizeStr = formatBytes(fileSize);
			const maxStr = formatBytes(MAX_IMAGE_SIZE);
			throw new ToolError(`Image file too large: ${sizeStr} exceeds ${maxStr} limit.`);
		}
		try {
			const resolved = question ? resolveImageQuestionModel(this.session) : undefined;
			const imageLoadOptions = {
				path: readPath,
				cwd: this.session.cwd,
				autoResize: !cfgImagesNoAutoResize.get(this.session.settings),
				maxBytes: MAX_IMAGE_SIZE,
				resolvedPath: absolutePath,
				excludeWebP: webpExclusionForModel(resolved?.model ?? this.session.getActiveModel?.()),
			};
			const imageInput =
				imageKind === "svg"
					? await loadSvgImageInput(imageLoadOptions)
					: imageKind === "heif"
						? await loadHeifImageInput({ ...imageLoadOptions, detectedMimeType: mimeType }, signal)
						: imageKind === "transcoded"
							? await loadTranscodedImageInput({ ...imageLoadOptions, detectedMimeType: mimeType })
							: await loadImageInput({ ...imageLoadOptions, detectedMimeType: mimeType });
			if (!imageInput) {
				throw new ToolError(
					imageKind === "svg"
						? "The ':img' selector only rasterizes .svg and .svgz files. Read a raster image such as PNG or JPEG without ':img'."
						: `Read image file [${mimeType}] failed: unsupported image format.`,
				);
			}
			if (question && resolved) {
				const answer = await askImageQuestion(
					this.session,
					resolved,
					imageInput,
					question,
					signal,
					this.completeModelRequest,
				);
				return {
					content: [{ type: "text", text: answer.text }],
					details: { resolvedPath: absolutePath, contentType: imageInput.mimeType },
					sourcePath: imageInput.resolvedPath,
				};
			}
			const original = imageInput.original && (await storeOriginalImage(imageInput.original));
			return {
				content: [
					{ type: "text", text: imageInput.textNote },
					{
						type: "image",
						data: imageInput.data,
						mimeType: imageInput.mimeType,
						...(original ? { original } : {}),
					},
				],
				details: {},
				sourcePath: imageInput.resolvedPath,
			};
		} catch (error) {
			// Both surface as an actionable tool error so the model can fix the input
			// instead of the corrupt/oversized payload entering the transcript.
			if (error instanceof ImageInputTooLargeError || error instanceof InvalidImageDataError) {
				throw new ToolError(error.message);
			}
			throw error;
		}
	}

	/**
	 * Render multiple non-contiguous ranges of a local file. ACP bridge takes
	 * priority when present (editor buffer is source of truth); otherwise ranges
	 * are sliced out of `buffered` when the caller already materialized the file,
	 * and streamed independently with their own line/byte budget when it did not.
	 * Out-of-bounds ranges surface as inline notices rather than aborting the read.
	 */
	async #readLocalFileMultiRange(
		absolutePath: string,
		ranges: readonly LineRange[],
		fileSize: number,
		buffered: BufferedFileText | undefined,
		parsed: ParsedSelector,
		displayMode: { hashLines: boolean; lineNumbers: boolean },
		suffixResolution: { from: string; to: string } | undefined,
		/** Target the in-body continuation hints name (a located read's URL, else empty). */
		selectorBase: string,
		signal: AbortSignal | undefined,
		contextMaxColumns: number,
		/** Spill reads keep full lines and share one byte budget across ranges. */
		spillTarget: string | undefined,
		allowBridge = true,
		immutable = false,
	): Promise<{
		outputText: string;
		columnCut: ColumnCut | undefined;
		details?: ReadToolDetails;
		bridgeResult?: AgentToolResult<ReadToolDetails>;
	}> {
		const rawSelector = isRawSelector(parsed);

		// ACP bridge first — the editor's in-memory buffer is source of truth.
		if (allowBridge) {
			try {
				const bridgeText = await routeReadThroughBridge(this.session, absolutePath);
				if (bridgeText !== undefined) {
					const bridgeResult = await buildInMemoryMultiRangeResult(this.session, bridgeText, ranges, {
						details: markMarkdownContentType(
							this.session,
							{ resolvedPath: absolutePath, suffixResolution },
							absolutePath,
						),
						sourcePath: absolutePath,
						entityLabel: "file",
						raw: rawSelector,
					});
					noteSuffixResolution(bridgeResult.content, suffixResolution);
					return { outputText: "", columnCut: undefined, bridgeResult };
				}
			} catch (error) {
				logger.warn("ACP fs readTextFile failed; falling back to disk", { path: absolutePath, error });
			}
		}

		const shouldAddHashLines = !rawSelector && displayMode.hashLines;
		const shouldAddLineNumbers = rawSelector ? false : shouldAddHashLines ? false : displayMode.lineNumbers;
		const rowPrefixes = shouldAddHashLines || shouldAddLineNumbers;

		const blocks: string[] = [];
		const notices: string[] = [];
		let skippedRanges = 0;
		const visibleSpans: Array<{ startLine: number; endLine: number }> = [];
		const displayLineByNumber = new Map<number, string>();
		const fullLines = rawSelector ? undefined : buffered?.addressableLines;
		const cuts: ColumnCutLog = { cut: undefined, lines: undefined };
		const maxColumns = spillTarget ? 0 : contextMaxColumns;
		const rangeBound = (range: LineRange, start = range.startLine) =>
			range.endLine !== undefined ? `${start}-${range.endLine}` : `${start}-`;
		// Spill reads skip the outer inline cap, so their ranges share the budget one range of the same length gets.
		const spillBudget = Math.max(
			DEFAULT_MAX_BYTES,
			Math.min(
				ranges.reduce(
					(sum, range) =>
						sum + (range.endLine !== undefined ? range.endLine - range.startLine + 1 : this.#defaultLimit),
					0,
				),
				DEFAULT_MAX_LINES,
			) * 512,
		);
		let spillBytes = 0;
		let displayContent: { text: string; startLine: number; lineNumbers?: Array<number | null> } | undefined;

		for (let rangeIndex = 0; rangeIndex < ranges.length; rangeIndex++) {
			const range = ranges[rangeIndex];
			const rangeStart = range.startLine - 1; // 0-indexed
			const requestedLength = range.endLine !== undefined ? range.endLine - range.startLine + 1 : this.#defaultLimit;
			const maxLines = Math.min(requestedLength, DEFAULT_MAX_LINES);

			// The file is already in memory for everything within the snapshot byte
			// cap, so slice ranges out of it instead of re-streaming per range. Raw
			// mode keeps CR bytes and spill reads charge full lines to the budget,
			// so both collect byte-bounded windows instead.
			let collectedLines: string[];
			let totalFileLines: number;
			let scannedToEof = true;
			let endsTerminated = false;
			let prefixLines: Map<number, number> | undefined;
			let stoppedInRange = false;
			let oversizedLine: ReadLineWindow["byteLimitLine"];
			const readBudget = spillTarget ? spillBudget : Math.max(DEFAULT_MAX_BYTES, maxLines * 512);
			const maxBytesForRead = readBudget - spillBytes;
			if (fullLines && !spillTarget) {
				totalFileLines = fullLines.length;
				collectedLines = fullLines.slice(rangeStart, rangeStart + maxLines);
			} else {
				const displayColumns = rawSelector ? 0 : maxColumns;
				const window = buffered
					? collectLineWindowFromBuffer(buffered, rangeStart, maxLines, maxBytesForRead, maxLines, displayColumns)
					: await streamLinesFromFile(absolutePath, rangeStart, maxLines, maxBytesForRead, maxLines, signal, {
							stopScanAfterCollect: fileSize > SNAPSHOT_MAX_BYTES,
							displayColumns,
						});
				totalFileLines = window.totalFileLines;
				scannedToEof = window.reachedEof;
				collectedLines = window.lines;
				prefixLines = window.prefixLines;
				// The read budget can end a range early (a line too large for it, or one whose cut display overflows it).
				stoppedInRange =
					window.stoppedByByteLimit &&
					rangeStart + collectedLines.length < Math.min(rangeStart + maxLines, totalFileLines);
				// A raw range keeps its last line's terminator: every line has one but an unterminated final line.
				endsTerminated =
					!window.reachedEof || rangeStart + collectedLines.length < totalFileLines || window.hasTrailingNewline;
				if (spillTarget) spillBytes += window.collectedBytes;
				// A line larger than the whole budget cannot be continued by line range.
				const limitLine = window.byteLimitLine;
				if (
					spillTarget &&
					!rawSelector &&
					stoppedInRange &&
					collectedLines.length === 0 &&
					limitLine &&
					limitLine.byteLength > readBudget
				) {
					oversizedLine = limitLine;
				}
			}

			const bound = rangeBound(range);
			if (rangeStart >= totalFileLines) {
				skippedRanges++;
				notices.push(`[Range ${bound} is beyond end of file (${totalFileLines} lines total); skipped]`);
				continue;
			}
			let budgetSpent = false;
			const nextLine = range.startLine + collectedLines.length;
			if (oversizedLine) {
				const lineNumber = oversizedLine.index + 1;
				notices.push(
					`[Line ${lineNumber} is ${formatBytes(oversizedLine.byteLength)}, exceeds the ${formatBytes(
						readBudget,
					)} read budget. Use ${selectorBase}:raw:${lineNumber}-${lineNumber} to read it byte-capped]`,
				);
			} else if (stoppedInRange) {
				// A spill read's ranges share the budget, so the continuation carries every later range too.
				budgetSpent = spillTarget !== undefined;
				const rest = [rangeBound(range, nextLine)];
				if (budgetSpent) for (const later of ranges.slice(rangeIndex + 1)) rest.push(rangeBound(later));
				notices.push(
					`[Range ${bound} stopped before line ${nextLine} at the ${formatBytes(readBudget)} read budget. Use ${selectorBase}:${rawSelector ? "raw:" : ""}${rest.join(",")} to continue]`,
				);
			} else if (
				(range.endLine === undefined || requestedLength > maxLines) &&
				collectedLines.length === maxLines &&
				(!scannedToEof || nextLine <= totalFileLines)
			) {
				const total = scannedToEof
					? `${totalFileLines} lines total`
					: `${formatBytes(fileSize)} total; not scanned to EOF`;
				notices.push(
					`[Range ${bound} stopped before line ${nextLine} at the ${maxLines}-line limit (${total}). Use ${selectorBase}:${rawSelector ? "raw:" : ""}${rangeBound(range, nextLine)} to continue]`,
				);
			}

			const displayLines =
				!rawSelector && maxColumns > 0
					? cutDisplayLines(cuts, maxColumns, collectedLines, range.startLine, prefixLines)
					: collectedLines;
			if (displayLines.length > 0) {
				const endLine = range.startLine + displayLines.length - 1;
				visibleSpans.push({ startLine: range.startLine, endLine });
				for (let i = 0; i < displayLines.length; i++) {
					displayLineByNumber.set(range.startLine + i, displayLines[i] ?? "");
				}
				if (!fullLines || rawSelector) {
					const blockText = displayLines.join("\n") + (rawSelector && endsTerminated ? "\n" : "");
					blocks.push(formatTextWithMode(blockText, range.startLine, shouldAddHashLines, shouldAddLineNumbers));
				}
			}
			if (budgetSpent) break;
		}

		let outputText: string;
		if (!rawSelector && fullLines && visibleSpans.length > 0) {
			if (rowPrefixes && buffered && !spansCoverEveryLine(visibleSpans, fullLines.length)) {
				await warmBlockContext({ path: absolutePath, text: buffered.normalizedText });
			}
			const entries = buildLineEntriesWithBlockContext(
				fullLines,
				visibleSpans,
				{ path: absolutePath, text: buffered?.normalizedText },
				// Plain rows could not tell an off-window block boundary from the selection.
				{ lineText: blockContextLineText(cuts, contextMaxColumns, displayLineByNumber), blockContext: rowPrefixes },
			);
			const firstLine = entries.find(entry => entry.kind === "line");
			displayContent = {
				text: lineEntriesToPlainText(entries, BRACKET_CONTEXT_ELLIPSIS),
				startLine: firstLine?.kind === "line" ? firstLine.lineNumber : (visibleSpans[0]?.startLine ?? 1),
				lineNumbers: entries.map(entry => (entry.kind === "line" ? entry.lineNumber : null)),
			};
			outputText = formatLineEntriesWithMode(entries, shouldAddHashLines, shouldAddLineNumbers);
		} else {
			// Raw blocks carry their own terminators, so they concatenate to the selected bytes.
			outputText = blocks.join(rawSelector ? "" : "\n\n…\n\n");
		}
		const details: ReadToolDetails = {
			...(displayContent && { displayContent }),
			rowPrefixes,
			raw: rawSelector || undefined,
		};
		if (shouldAddHashLines && outputText) {
			const tag = recordUnseenSnapshot(getEditStore(this.session), absolutePath, buffered?.normalizedText);
			if (tag) {
				outputText = `${formatReadHashlineHeader(formatPathRelativeToCwd(absolutePath, this.session.cwd), tag)}\n${outputText}`;
				details[kReadRows] = [{ path: absolutePath, tag, at: 0, body: outputText, cutLines: cuts.lines }];
			}
		} else if (rawSelector && !immutable) {
			const lines = lineNumbersFromSpans(visibleSpans);
			noteRawRows(this.session, details, absolutePath, buffered?.normalizedText, outputText, lines);
		}
		if (notices.length > 0) {
			const notice = notices.join("\n");
			const allRangesSkipped = skippedRanges === ranges.length;
			outputText = appendReadBoundsNotice(outputText, notice, details, allRangesSkipped && fileSize > 0);
		}
		return { outputText, columnCut: cuts.cut, details };
	}

	async execute(
		toolCallId: string,
		params: ReadParams,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<ReadToolDetails>,
		toolContext?: AgentToolContext,
	): Promise<AgentToolResult<ReadToolDetails>> {
		const effectivePath = translateReadRangeArguments(
			params as Record<string, unknown>,
			params.path,
			this.session.cwd,
		);
		const effectiveParams: ReadParams = effectivePath === params.path ? params : { ...params, path: effectivePath };
		// Beside an earlier call that may change files (a `bash` before this read in the same message), wait for it
		// so the read returns the file as it left it. The model sees the batch's results only after every call ends,
		// so waiting costs no turn latency. A single web fetch reads nothing an earlier call could change.
		const earlier = isSingleWebUrl(effectiveParams.path)
			? undefined
			: earlierCalls(toolContext, signal, fileOrder("read", this.touchedFiles(effectiveParams)));
		if (earlier) await earlier;
		const inner = await this.#executeInner(toolCallId, effectiveParams, signal, onUpdate, toolContext);
		const innerDetails: ReadDetailsWithWindow | undefined = inner.details;
		// A program parses the result: Spotlight's markers, cut lines, and repeat-read notice would corrupt it.
		const programmatic = toolContext?.programmatic === true;
		const list = innerDetails?.[kReadList];
		let result = inner;
		if (!programmatic) {
			result = list
				? await this.#shapeList(toolCallId, effectiveParams, inner, list, signal)
				: await shapeToolResult(
						this.session,
						toolCallId,
						{
							tool: "read",
							source: `read ${effectiveParams.path}`,
							path: effectiveParams.path,
							raw: innerDetails?.raw,
							read: innerDetails?.[kSpotlightWindow],
						},
						inner,
						signal,
						{
							plain: innerDetails?.[kSpotlightWide]
								? () => this.#executeInner(toolCallId, effectiveParams, signal, undefined, toolContext, true)
								: undefined,
						},
					);
		}
		const displayTarget = InternalUrlRouter.instance().locateSync(effectiveParams.path);
		if (displayTarget && result.details) result.details.displayTarget = displayTarget;
		if (!programmatic) appendRepeatReadHint(this.session, effectiveParams.path, result);
		if (result.details?.[kReadRows]) {
			const rows = list ? result.details[kReadRows] : placeReadRows(result);
			delete result.details[kReadRows];
			creditOutputRows(this, result, getEditStore(this.session), rows);
		}
		return result;
	}

	/**
	 * A `;`/`,` path list's parts shaped as blocks of one call (each part file-aware: its window, `:raw` or bounded
	 * range decides for it), joined again with each part's repeat-read hint after it; the list carries the call's one
	 * trace. A hint is literal text of the list, outside the part it follows, so the trace's map counts its lines.
	 */
	async #shapeList(
		toolCallId: string,
		params: ReadParams,
		inner: AgentToolResult<ReadToolDetails>,
		list: ReadList,
		signal: AbortSignal | undefined,
	): Promise<AgentToolResult<ReadToolDetails>> {
		const read = joinReadList(list, part => part.result);
		const hints = new Map<ShapePart<ReadToolDetails>, string>();
		for (const part of read.parts) {
			const notice = repeatReadNotice(this.session, part.request.path ?? "", part.result);
			// A raw part's notice goes to notes, not its bytes (`appendReadNotice`); a list keeps no part's notes.
			if (notice && !part.request.raw) hints.set(part, notice);
		}
		const layout = read.layout.flatMap(piece => {
			const hint = typeof piece === "number" ? hints.get(read.parts[piece]) : undefined;
			return hint ? [piece, `\n\n${hint}`] : [piece];
		});
		const shaped = await shapeToolParts(
			this.session,
			toolCallId,
			{ tool: "read", source: `read ${params.path}` },
			layout,
			read.parts,
			signal,
		);
		const results = new Map(read.parts.map((part, i) => [part, shaped.results[i]]));
		const { content, rows } = joinReadList(list, part => results.get(part) ?? part.result, hints);
		const details: ReadToolDetails = {
			...inner.details,
			...(shaped.spotlight && { spotlight: shaped.spotlight }),
			[kReadRows]: rows,
		};
		return { ...inner, content, details };
	}

	async #executeInner(
		_toolCallId: string,
		params: ReadParams,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<ReadToolDetails>,
		toolContext?: AgentToolContext,
		plainWindow?: boolean,
	): Promise<AgentToolResult<ReadToolDetails>> {
		const programmatic = toolContext?.programmatic === true;
		let { path: readPath } = params;
		if (readPath.startsWith("file://")) {
			readPath = expandPath(readPath);
		}
		readPath = recoverConflictUriPrefix(readPath).path;
		// A `;` list mixing URLs with local paths must split before URL detection
		// claims the whole string as one fetch or one internal/MCP resource.
		const mixedParts = await splitMixedUrlPathList(
			readPath,
			this.session.cwd,
			part => parseReadUrlTarget(part) !== null || InternalUrlRouter.instance().canResolve(part),
		);
		if (mixedParts) return this.#readDelimitedParts(mixedParts, signal, toolContext);
		const queryParts = await splitQueryPathList(readPath, this.session.cwd);
		if (queryParts) return this.#readDelimitedParts(queryParts, signal, toolContext);
		// Filesystem-backed reads choose JSON versus image questions after resolving
		// the literal file and sniffing its content, not from its final extension.
		// A `local://` URL is resolved by its handler first, so a question
		// on a media target (`:img`, an image, video or PDF page) is peeled here as before.
		const scheme = extractUriScheme(readPath);
		const imageQuestion =
			!scheme || (scheme === "local" && !isMediaQuestionTarget(readPath))
				? { path: readPath }
				: splitImageQuestionTarget(readPath);
		readPath = imageQuestion.path;
		const question = imageQuestion.question;

		// `https://host/clip.mp4:1:30-2:30`: a clip or frame of a recording, not lines of a page.
		const split = isReadableUrlPath(readPath) ? splitVideoReadTarget(readPath) : null;
		// `https://site.mov:8443` is a host and port.
		const mediaTarget = split && /[^/]\/[^/]/.test(split.path) ? split : null;
		const parsedUrlTarget = mediaTarget
			? { path: mediaTarget.path, sel: { kind: "none" as const } }
			: parseReadUrlTarget(readPath);
		if (parsedUrlTarget) {
			if (!cfgFetchEnabled.get(this.session.settings)) {
				throw new ToolError("URL reads are disabled by settings.");
			}
			const urlSel = parsedUrlTarget.sel;
			const urlRaw = isRawSelector(urlSel);
			if (urlSel.kind === "lines" || urlSel.kind === "tail") {
				// `…/A8:A1:59` or `?pid=diva2:2075459` names a resource, not line 59 of what precedes the colon.
				// The whole string is tried as a URL only when the selector-free fetch yields no usable
				// document, and its result is kept only when it fetched one: a failed literal fetch reports
				// the selector-free failure (or the range error), never the selector-suffixed URL's 404.
				// A kept literal result leads with a note naming the URL read and why, so a page the
				// site serves for any path is not mistaken for the requested selection.
				const literal = async (reason: string) => {
					const literalEntry = await fetchReadUrl(this.session, { path: readPath, raw: false }, signal);
					if (isFailedReadUrlMethod(literalEntry.details.method)) throw new ToolError("literal URL fetch failed");
					const note = `${LITERAL_URL_NOTE_PREFIX} ${readPath} (selector included) because ${parsedUrlTarget.path} ${reason}`;
					return readUrlEntryResult(
						this.session,
						{
							...literalEntry,
							details: { ...literalEntry.details, notes: [note, ...literalEntry.details.notes] },
							output: `[${note}]\n${literalEntry.output}`,
						},
						{ programmatic },
					);
				};
				let entry: ReadUrlEntry;
				try {
					entry = await fetchReadUrl(this.session, { path: parsedUrlTarget.path, raw: urlRaw }, signal, {
						ensureArtifact: !programmatic,
						media: this.#fetchableMedia(),
					});
				} catch (error) {
					if (error instanceof ToolAbortError || signal?.aborted) throw error;
					return await literal("could not be fetched").catch(() => {
						throw error;
					});
				}
				if (entry.media) {
					// A URL without a file extension, such as a signed link: the range is seconds after all.
					const range = urlSel.kind === "lines" ? urlSel.ranges[0] : undefined;
					const end = range?.endLine === range?.startLine ? "" : `-${range?.endLine ?? ""}`;
					const clip = range && `${range.startLine}${end}`;
					return this.#readFetchedMedia(entry, entry.media, clip, signal);
				}
				if (isFailedReadUrlMethod(entry.details.method) || entry.content === "") {
					// No document to select from: show the response header with its status and notes.
					const reason = isFailedReadUrlMethod(entry.details.method)
						? "could not be fetched"
						: "returned no content";
					return await literal(reason).catch(() => readUrlEntryResult(this.session, entry, { programmatic }));
				}
				const selected = () =>
					buildInMemorySelectorResult(this.session, entry.content, urlSel, {
						details: { ...entry.details },
						sourceUrl: entry.details.finalUrl,
						entityLabel: "URL output",
						ignoreResultLimits: programmatic,
						programmatic,
						immutable: true,
					});
				const lineCount = entry.content.split("\n").length;
				if (urlSel.kind === "lines" && urlSel.ranges[0].startLine > lineCount) {
					return await literal(`has only ${lineCount} lines`).catch(selected);
				}
				return selected();
			}
			const entry = await fetchReadUrl(this.session, { path: parsedUrlTarget.path, raw: urlRaw }, signal, {
				media: this.#fetchableMedia(mediaTarget?.sel),
			});
			if (entry.media) return this.#readFetchedMedia(entry, entry.media, mediaTarget?.sel, signal);
			return readUrlEntryResult(this.session, entry, { programmatic });
		}

		// Handle native OMP URLs and custom-scheme resources advertised by MCP servers.
		const internalRouter = InternalUrlRouter.instance();
		const delimitedInternalResult = internalRouter.canResolve(readPath)
			? await this.#tryReadDelimitedPaths(readPath, signal, toolContext, entry => internalRouter.canResolve(entry))
			: null;
		if (delimitedInternalResult) return delimitedInternalResult;

		let located: LocatedRead | undefined;
		let normalizedPath = internalRouter.normalize(readPath);
		// Eval's read() asks every delegated URL for `:raw`; a scheme that takes no selectors (mcp://) reads whole.
		const normalizedScheme = extractUriScheme(normalizedPath);
		const schemeSpec = normalizedScheme ? internalRouter.spec(normalizedScheme) : undefined;
		const selectorFreeRaw =
			programmatic && /:raw$/i.test(normalizedPath) && schemeSpec !== undefined && schemeSpec.selectors !== "lines";
		if (selectorFreeRaw) normalizedPath = normalizedPath.slice(0, -":raw".length);
		// An archive member is located before any selector is peeled, so an existing member wins over a
		// selector of the same spelling, as it does for a filesystem path.
		if (schemeSpec?.backing === "file" && internalRouter.canResolve(normalizedPath)) {
			located = await this.#locateArchiveMember(normalizedPath, schemeSpec, signal);
		}
		if (!located && internalRouter.canResolve(normalizedPath)) {
			// Reject a malformed peeled selector before any handler resolves the URL.
			const peeled = internalRouter.split(normalizedPath);
			const parsed: ParsedSelector = selectorFreeRaw ? { kind: "raw" } : parseSel(peeled.sel);
			if (peeled.sel !== undefined && parsed.kind === "none") {
				throw new ToolError(
					`Invalid selector ':${peeled.sel}' on '${peeled.path}'. Use :N, :N-M, :N+K, :N- (open-ended), :-N (last N lines), a comma-separated list of ranges, :raw, :img for SVG rendering, or a range combined with raw (e.g. :raw:50-100).`,
				);
			}
			// Only the file view of git:// takes JSON selectors; log, diff, and other views own their queries.
			// Resolve the file without its query so the filter never reaches the protocol handler.
			const urlQuery =
				normalizedScheme === "ssh" || normalizedScheme === "git" ? splitJsonQueryTarget(peeled.path) : null;
			if (urlQuery) {
				const url = parseInternalUrl(peeled.path);
				const selector =
					normalizedScheme === "ssh" || url.rawHost.toLowerCase() === "show"
						? parseUrlJsonSelector(url, urlQuery.queryString)
						: null;
				if (selector) {
					const resource = await internalRouter.resolve(
						urlQuery.jsonPath,
						sessionResolveContext(this.session, { signal }),
					);
					if (resource.isDirectory) {
						const kind = normalizedScheme === "ssh" ? "SSH file" : "file";
						throw new ToolError(`JSON selectors require a regular ${kind}, not a directory.`);
					}
					// A Git blob that is not JSON text (an image, PDF, or source file) keeps its usual route below.
					if (
						normalizedScheme === "ssh" ||
						(typeof resource.content === "string" && isJsonQueryText(urlQuery.jsonPath, resource.content))
					) {
						const content =
							typeof resource.content === "string" ? resource.content : resource.content.toString("utf-8");
						return readJson(
							this.session,
							{ url: peeled.path, content, selector },
							peeled.sel,
							signal,
							programmatic,
						);
					}
				}
			}
			const target = await internalRouter.target(normalizedPath, sessionResolveContext(this.session, { signal }));
			if (target) {
				const url = target.url.rawHref ?? target.url.href;
				if (target.kind === "resource") {
					try {
						return await this.#handleInternalUrl(
							{ url, spec: target.spec, sel: selectorFreeRaw ? "raw" : target.sel },
							parsed,
							question,
							signal,
							toolContext,
						);
					} catch (error) {
						// An opaque `name:rest` that no MCP server advertises is most likely a plain
						// path (`Dockerfile:5`), so read it as one instead of reporting an MCP miss.
						if (!(error instanceof McpResourceNotFoundError) || url.includes("://")) throw error;
					}
				} else {
					// Only a located file can take this selector, not a virtual view of a file-backed scheme.
					// Like a plain file, it ignores query keys that are not selector keys.
					const query = target.url.hash ? null : splitJsonQueryTarget(url);
					const selector = query && parseJsonSelector(query.queryString);
					located = {
						url,
						path: target.path,
						sel: target.sel,
						spec: target.spec,
						jsonSelector: selector ?? undefined,
					};
				}
			}
		}
		if (!located) {
			return this.#readFilesystemPath(readPath, {
				question,
				signal,
				toolContext,
				plainWindow,
			});
		}
		// A located URL reads its backing file through the filesystem pipeline (images, `:img`,
		// `?q=`, archives, sqlite, streaming, paging) while the URL stays the read's identity.
		const result = await this.#readFilesystemPath(located.path, {
			located,
			question,
			questionPath: readPath,
			signal,
			toolContext,
			plainWindow,
		});
		const details: ReadToolDetails = result.details ?? {};
		details.resolvedPath ??= located.path;
		// Protocol reads render Markdown regardless of `read.renderMarkdown`, as their resources always did.
		if (!details.contentType && isMarkdownPath(located.archive?.archiveSubPath ?? located.path)) {
			details.contentType = "text/markdown";
		}
		details.meta = { ...details.meta, source: { type: "internal", value: located.url } };
		// Nested skill reads need their own provenance: the outer invocation may belong to another plugin.
		// An archive-root selector (`a.zip:raw`) travels as the member path.
		const shownSel = parseSelSafe(located.sel ?? located.archive?.archiveSubPath);
		if (extractUriScheme(located.url) === "skill" && !isRawSelector(shownSel)) {
			const provenance = `[Skill file: ${located.path}]`;
			const firstText = result.content.find((block): block is TextContent => block.type === "text");
			// The TUI falls back to this block when no structured display content exists.
			if (firstText) firstText.text = `${provenance}\n${firstText.text}`;
			else result.content.unshift({ type: "text", text: provenance });
		}
		return { ...result, details };
	}

	/**
	 * The filesystem read pipeline: directories, archives, sqlite, PDFs, video,
	 * images, documents, notebooks, and streamed/paged text. `located` carries
	 * the URL a routed read resolved to `readPath`; its hints name that URL.
	 * A whole read of a file Tern's media viewer shows records it as display-only
	 * `details.mediaPath`, whatever content the model receives.
	 */
	async #readFilesystemPath(
		readPath: string,
		options: FilesystemReadOptions,
	): Promise<AgentToolResult<ReadToolDetails>> {
		const media: { path?: string; readTarget?: ReadTarget } = {};
		const result = await this.#readFilesystemPipeline(readPath, options, media);
		const suffixResolution = result.details?.suffixResolution;
		let readTarget =
			!options.located && media.readTarget && !result.details?.displayReadTargets ? media.readTarget : undefined;
		if (readTarget && suffixResolution) {
			const resolvedBase =
				readTarget.path === suffixResolution.from
					? suffixResolution.to
					: readTarget.path.startsWith(`${suffixResolution.from}:`)
						? `${suffixResolution.to}${readTarget.path.slice(suffixResolution.from.length)}`
						: readTarget.path;
			if (resolvedBase !== readTarget.path) {
				readTarget = { ...readTarget, path: resolvedBase };
			}
		}
		const includeMedia = media.path !== undefined && !result.isError;
		if (!includeMedia && readTarget === undefined) return result;
		return {
			...result,
			details: {
				...result.details,
				...(readTarget ? { readTarget } : {}),
				...(includeMedia ? { mediaPath: media.path } : {}),
			},
		};
	}

	/** {@link #readFilesystemPath}'s body; sets `media.path` once the read is known to be a whole Tern-viewable file. */
	async #readFilesystemPipeline(
		readPath: string,
		options: FilesystemReadOptions,
		media: { path?: string; readTarget?: ReadTarget },
	): Promise<AgentToolResult<ReadToolDetails>> {
		const { located, questionPath, signal, toolContext, plainWindow } = options;
		let { question } = options;
		const rawImages = toolContext?.rawImages === true;
		const programmatic = toolContext?.programmatic === true;
		const immutable = located?.spec.immutable === true;
		const displayMode = resolveFileDisplayMode(this.session, { immutable });
		// Spill reads (`local://<N>.log`) keep the full lines the column cap elided from the original output.
		const spillTarget = located && parseSpillUrl(located.url) !== undefined ? located.url : undefined;
		const contextMaxColumns = resolveOutputMaxColumns(this.session.settings);
		const maxColumns = spillTarget ? 0 : contextMaxColumns;
		// In-body continuation hints name the URL for located reads, so paging stays on the URL.
		const selectorBase = located?.url ?? "";

		// One suffix-glob memo per read call — archive, sqlite, and plain-path
		// resolution share misses instead of re-globbing the workspace.
		const suffixCache: SuffixMatchCache = new Map();

		// Prefer a literal filesystem match over selector interpretation so real
		// POSIX filenames containing selector-looking suffixes win over structured
		// archive / sqlite / unsupported PDF-image dispatch. A located URL's selector
		// stays separate so it cannot be mistaken for part of the resolved path.
		let literalSplit = located
			? { path: readPath, sel: located.sel }
			: await splitPathAndSelPreferringLiteral(readPath, this.session.cwd);
		if (!located) {
			media.readTarget =
				literalSplit.sel !== undefined
					? { path: literalSplit.path, sel: literalSplit.sel }
					: { path: literalSplit.path };
		}
		const rawPathIsLiteral =
			!located &&
			literalSplit.sel === undefined &&
			(splitPathAndSel(readPath).sel !== undefined ||
				(readPath.includes("?") && (await probeLiteralPathExists(readPath, this.session.cwd)) !== "missing"));

		let pdfImageRead: PdfImageReadTarget | null = null;

		if (!rawPathIsLiteral) {
			const archivePath =
				located?.archive ?? (await resolveArchiveReadPath(this.session, readPath, suffixCache, signal));
			if (archivePath?.suffixResolution) {
				markRawSuffixResolution(archivePath.suffixResolution, isRawSelector(parseSel(literalSplit.sel)));
			}
			if (archivePath) {
				if (question !== undefined) throw new ToolError(IMAGE_QUESTION_SELECTOR_ERROR);
				const archiveSubPath = located
					? { path: archivePath.archiveSubPath, sel: located.sel }
					: splitPathAndSel(archivePath.archiveSubPath);
				// Only a resolved archive needs the member reader and its index cache.
				const { readArchive } = await import("./read-archive");
				return readArchive(
					this.session,
					located?.url ?? readPath,
					archiveSubPath.sel,
					{ ...archivePath, archiveSubPath: archiveSubPath.path },
					options => this.#readPdfPageScreenshot(options),
					async options => {
						const { content, details, sourcePath } = await this.#loadImageContent(options);
						return toolResult(details).content(content).sourcePath(sourcePath).done();
					},
					signal,
					programmatic,
				);
			}

			const sqlitePath = await resolveSqliteReadPath(this.session, readPath, suffixCache, signal);
			// A disassembler database stored as SQLite (Binary Ninja `.bndb`) belongs to its backend:
			// views take the disassembler route below and a bare read shows database metadata.
			if (sqlitePath && !databaseOwner(sqlitePath.absolutePath)) {
				return readSqlite(sqlitePath, signal);
			}
			const jsonPath = located
				? located.jsonSelector && (await resolveLocatedJsonReadPath(literalSplit.path, located.jsonSelector))
				: await resolveJsonReadPath(this.session, literalSplit.path, suffixCache, signal);
			if (jsonPath) {
				if (jsonPath.suffixResolution) {
					markRawSuffixResolution(jsonPath.suffixResolution, isRawSelector(parseSel(literalSplit.sel)));
				}
				return readJson(this.session, jsonPath, literalSplit.sel, signal, programmatic);
			}

			// JSON admission has ruled out this target (for example, raster image
			// bytes or an SVG/PDF image selector). Preserve the existing vision route.
			const questionTarget = splitJsonQueryTarget(located?.url ?? readPath);
			const imageQuestion = questionTarget ? new URLSearchParams(questionTarget.queryString).get("q") : null;
			if (questionTarget && imageQuestion) {
				question = imageQuestion;
				if (!located) {
					readPath = questionTarget.jsonPath;
					literalSplit = await splitPathAndSelPreferringLiteral(readPath, this.session.cwd);
				}
			}

			// `bin:main`, `bin:imports`, `bin:main:10-40`: an executable/IDB prefix
			// routes to a disassembler view; `:raw` keeps the byte-verbatim escape hatch.
			// Its selector is parsed only once the file is known to be one: the end of a
			// media time (`a.mp3:0-7`) is no line selector.
			if (question === undefined) {
				const binaryView = await resolveBinaryViewPath(this.session, literalSplit.path);
				if (binaryView) {
					const binaryParsed = parseSel(literalSplit.sel);
					if (!isRawSelector(binaryParsed)) return readBinary(this.session, binaryView, binaryParsed, signal);
				}
			}

			const pdfCandidate = literalSplit.sel === undefined ? splitPdfImageReadPath(readPath) : null;
			pdfImageRead =
				pdfCandidate && (await probeLiteralPathExists(readPath, this.session.cwd)) === "missing"
					? pdfCandidate
					: null;
		}

		const localTarget = pdfImageRead
			? { path: pdfImageRead.pdfPath, sel: undefined }
			: await this.#applyVideoSelectorFallback(literalSplit, readPath);
		const localReadPath = localTarget.path;
		const transcript =
			isVideoPath(localTarget.path) || isAudioPath(localTarget.path)
				? parseTranscriptSelector(localTarget.sel)
				: null;
		// Video frame selectors (`:412`, `:1h5m42s`, `:0:05`) and `:transcript` are not line
		// selectors; keep them out of the line parser so they reach the media readers intact.
		const parsed =
			transcript ||
			(isVideoPath(localTarget.path) &&
				(localTarget.sel === undefined || parseVideoSelector(localTarget.sel) !== null)) ||
			(isAudioPath(localTarget.path) && parseMediaRange(localTarget.sel) !== null)
				? { kind: "none" as const }
				: parseSel(localTarget.sel);

		let absolutePath = await resolveReadPath(localReadPath, this.session.cwd);
		let suffixResolution: { from: string; to: string } | undefined;

		let isDirectory = false;
		let fileSize = 0;
		let specialKind: string | undefined;
		try {
			const stat = await Bun.file(absolutePath).stat();
			fileSize = stat.size;
			isDirectory = stat.isDirectory();
			specialKind = specialFileKind(stat);
		} catch (error) {
			// An explicit list can exceed NAME_MAX while each member is valid.
			// Only list admission treats that error as recoverable, after the
			// literal/archive/SQLite paths above; a single filename keeps its error.
			if (!located && readPath.includes(";") && (isNotFoundError(error) || hasFsCode(error, "ENAMETOOLONG"))) {
				const delimitedResult = await this.#tryReadDelimitedPaths(readPath, signal, toolContext);
				if (delimitedResult) return delimitedResult;
			}
			// A located file vanished after routing: the handler owns the canonical not-found error.
			if (located && isNotFoundError(error)) {
				return this.#handleInternalUrl(located, parsed, question, signal, toolContext);
			}
			if (isNotFoundError(error)) {
				// Attempt unique suffix resolution before falling back to the approved-plan
				// alias or fuzzy suggestions. Existing workspace files retain precedence.
				if (!isRemoteMountPath(absolutePath)) {
					const suffixMatch = await findSuffixMatchCached(this.session, suffixCache, localReadPath, signal);
					if (suffixMatch) {
						try {
							const retryStat = await Bun.file(suffixMatch.absolutePath).stat();
							absolutePath = suffixMatch.absolutePath;
							fileSize = retryStat.size;
							isDirectory = retryStat.isDirectory();
							specialKind = specialFileKind(retryStat);
							suffixResolution = { from: localReadPath, to: suffixMatch.displayPath };
						} catch {
							// Suffix match candidate no longer stats — continue through
							// approved-plan recovery and the original not-found error.
						}
					}
				}

				let recoveredApprovedPlan = false;
				if (!suffixResolution) {
					const approvedPlanPath = await this.#approvedPlanAlias(absolutePath, signal);
					if (approvedPlanPath) {
						try {
							const approvedPlanStat = await Bun.file(approvedPlanPath).stat();
							absolutePath = approvedPlanPath;
							fileSize = approvedPlanStat.size;
							isDirectory = approvedPlanStat.isDirectory();
							specialKind = specialFileKind(approvedPlanStat);
							recoveredApprovedPlan = true;
						} catch {
							// The referenced plan disappeared after resolution; continue through
							// the ordinary delimited-path fallback and not-found error.
						}
					}
				}

				if (!recoveredApprovedPlan && !suffixResolution) {
					const delimitedResult = await this.#tryReadDelimitedPaths(readPath, signal, toolContext);
					if (delimitedResult) return delimitedResult;
					// A numeric pair can also be a literal filename plus a selector. Diagnose it only after lookup
					// failed, and find the base the way a corrected read would: literally, else by unique suffix.
					if (localTarget.sel && /^\d+$/.test(localTarget.sel)) {
						const prefix = splitPathAndSel(localReadPath);
						if (
							prefix.sel &&
							/^\d+$/.test(prefix.sel) &&
							((await probeLiteralPathExists(prefix.path, this.session.cwd)) === "exists" ||
								(!isRemoteMountPath(absolutePath) &&
									(await findSuffixMatchCached(this.session, suffixCache, prefix.path, signal)) !== null))
						) {
							// `file:10:5` is usually a line and column; a reversed range would only fail again.
							const range =
								Number(localTarget.sel) > Number(prefix.sel)
									? ` or :${prefix.sel}-${localTarget.sel} for a range`
									: "";
							throw new ToolError(
								`Invalid line selector ':${prefix.sel}:${localTarget.sel}'. Use :${prefix.sel} for a single line${range}.`,
							);
						}
					}
					const hint = snapcompactRecoveryHint(this.session, [localReadPath]);
					throw new ToolError(`Path '${localReadPath}' not found${hint}`);
				}
			} else {
				throw error;
			}
		}
		if (specialKind) {
			throw new ToolError(
				`Cannot read '${localReadPath}': it is a ${specialKind}, not a regular file or directory.`,
			);
		}
		markRawSuffixResolution(suffixResolution, isRawSelector(parsed));

		if (isDirectory) {
			if (question !== undefined) throw new ToolError(IMAGE_QUESTION_SELECTOR_ERROR);
			// A located directory lists through its handler, which names entries by URL.
			if (located) return this.#handleInternalUrl(located, parsed, undefined, signal, toolContext);
			if (isMultiRange(parsed)) {
				throw new ToolError("Multi-range line selectors are not supported for directory listings.");
			}
			// Directory listings are deterministic and fast; never abort them mid-scan
			// (an interrupt would otherwise surface a misleading "Operation aborted").
			const dirResult = await this.#readDirectory(absolutePath, parsed, undefined);
			if (suffixResolution) {
				dirResult.details ??= {};
				dirResult.details.suffixResolution = suffixResolution;
			}
			return dirResult;
		}

		if (parsed.kind === "conflicts") {
			return this.#readFileConflicts(absolutePath, suffixResolution, signal);
		}

		if (pdfImageRead) {
			return this.#readPdfPageScreenshot({
				readPath,
				absolutePdfPath: absolutePath,
				page: pdfImageRead.page,
				pdfFileSize: fileSize,
				question,
				suffixResolution,
				signal,
			});
		}

		// Located files are often large session storage (spilled tool output): a bare
		// `:raw` read inlines one only below the budget; bigger ones page with ranges.
		if (
			located &&
			!located.spec.unbounded &&
			!programmatic &&
			parsed.kind === "raw" &&
			fileSize > MAX_URL_RAW_INLINE_BYTES
		) {
			return toolResult<ReadToolDetails>({ resolvedPath: absolutePath })
				.text(formatLocatedFileNotice(located.url, absolutePath, fileSize, true))
				.done();
		}

		// Whole-file reads only (no selector, `:raw`, `:img`); line ranges and video frames show their slice.
		if (
			(localTarget.sel === undefined || parsed.kind === "raw" || parsed.kind === "image") &&
			ternShowsMedia(absolutePath)
		) {
			media.path = absolutePath;
		}

		// Metadata inspection precedes whole-file snapshots and never starts analysis.
		// Raw/image reads retain their existing safety/fallback routes.
		if (
			question === undefined &&
			!isRawSelector(parsed) &&
			parsed.kind !== "image" &&
			(databaseOwner(absolutePath) !== undefined || (await isExecutableFile(absolutePath)))
		) {
			const backend = cfgDisasmBackend.get(this.session.settings);
			return readBinary(this.session, { backend, absolutePath, view: "" }, parsed, signal);
		}

		const ext = path.extname(absolutePath).toLowerCase();
		// Buffer once for every consumer below: the image sniff, the binary sniff,
		// the structural summary, the rendered window, bracket context, and the
		// snapshot hash all want the same bytes. Magic bytes come from the
		// in-memory header whenever the file is buffered (no extra open/read),
		// so a PNG stored as `.txt` still resolves at any size under the cap;
		// unbuffered files keep one centralized 256KB peek regardless of
		// extension, since only magic bytes — never the name — decide.
		const wholeFileBytes = fileSize <= SNAPSHOT_MAX_BYTES ? await readWholeFile(absolutePath) : undefined;
		const imageHeader =
			isRawSelector(parsed) && !rawImages
				? undefined
				: (wholeFileBytes?.subarray(0, IMAGE_METADATA_HEADER_BYTES) ??
					(await peekFile(absolutePath, IMAGE_METADATA_HEADER_BYTES, header => header)));
		const imageMetadata = imageHeader ? parseImageMetadata(imageHeader) : null;
		const mimeType = imageMetadata?.mimeType;
		// HEIC, AVIF and other HEIF stills reach the model decoded by ffmpeg instead of as binary.
		const heifMimeType = imageHeader && !mimeType ? parseHeifImageMimeType(imageHeader) : null;
		// BMP and TIFF reach the model transcoded to PNG.
		const transcodedMimeType =
			imageHeader && !mimeType && !heifMimeType ? parseTranscodedImageMimeType(imageHeader) : null;
		const resolvedDisplayPath = located?.url ?? formatPathRelativeToCwd(absolutePath, this.session.cwd);
		const shouldConvertWithMarkit = CONVERTIBLE_EXTENSIONS.has(ext);
		// Profiler reports (macOS `sample` call trees, V8 `.cpuprofile` JSON):
		// a whole-file read gets a bottleneck summary (hot paths, top self
		// time/samples) instead of the raw dump. Line selectors and `:raw` read the
		// file itself, so their line numbers and snapshot tag are the file's; text
		// that merely wears the extension falls through to the plain-text path.
		if (!mimeType && parsed.kind === "none" && fileSize <= MAX_PROFILE_SUMMARY_BYTES) {
			let rendered: string | null = null;
			if (isSampleProfilePath(absolutePath)) rendered = renderSampleProfile(await Bun.file(absolutePath).text());
			else if (isCpuProfilePath(absolutePath)) rendered = renderCpuProfile(await Bun.file(absolutePath).text());
			if (rendered) {
				// One unnumbered document: `:N` addresses the file, so the summary carries no row
				// numbers, snapshot tag or `:N` continuation, and no line count that would mark it a
				// complete read of the file. An oversized summary goes to the central artifact spill.
				return toolResult<ReadToolDetails>({ resolvedPath: absolutePath })
					.text(rendered)
					.sourcePath(absolutePath)
					.done();
			}
		}
		// Read the file based on type
		let content: Array<TextContent | ImageContent> | undefined;
		let details: ReadToolDetails = {};
		let sourcePath: string | undefined;
		let pagedSource = false;
		const cuts: ColumnCutLog = { cut: undefined, lines: undefined };
		let truncationInfo:
			| {
					result: TruncationResult;
					options: {
						direction: "head";
						startLine?: number;
						totalFileLines?: number;
						nextOffset?: number | null;
						maxBytes?: number;
					};
			  }
			| undefined;

		if (transcript) {
			if (question !== undefined) throw new ToolError(IMAGE_QUESTION_SELECTOR_ERROR);
			return this.#readTranscript(absolutePath, fileSize, suffixResolution, transcript.range, signal);
		}
		if (isVideoPath(absolutePath)) {
			return this.#readVideoFile(absolutePath, localTarget.sel, fileSize, suffixResolution, question, signal);
		}
		if (isAudioPath(absolutePath)) {
			const range = parseMediaRange(localTarget.sel) ?? undefined;
			return this.#readAudioFile(absolutePath, fileSize, suffixResolution, range, signal);
		}
		if (parsed.kind === "image") {
			({ content, details, sourcePath } = await this.#loadImageContent({
				readPath: localReadPath,
				absolutePath,
				mimeType: "image/svg+xml",
				imageMetadata: null,
				fileSize,
				imageKind: "svg",
				question,
				questionPath: questionPath ?? `${resolvedDisplayPath}:img`,
				signal,
			}));
		} else if (mimeType) {
			({ content, details, sourcePath } = await this.#loadImageContent({
				readPath,
				absolutePath,
				mimeType,
				imageMetadata,
				fileSize,
				question,
				questionPath,
				signal,
			}));
		} else if (heifMimeType) {
			({ content, details, sourcePath } = await this.#loadImageContent({
				readPath,
				absolutePath,
				mimeType: heifMimeType,
				imageMetadata: null,
				fileSize,
				imageKind: "heif",
				question,
				questionPath,
				signal,
			}));
		} else if (transcodedMimeType) {
			({ content, details, sourcePath } = await this.#loadImageContent({
				readPath,
				absolutePath,
				mimeType: transcodedMimeType,
				imageMetadata: null,
				fileSize,
				imageKind: "transcoded",
				question,
				questionPath,
				signal,
			}));
		} else if (question !== undefined) {
			throw new ToolError(IMAGE_QUESTION_SELECTOR_ERROR);
		} else if (absolutePath.toLowerCase().endsWith(".ipynb") && !isRawSelector(parsed)) {
			let notebookJson: string;
			try {
				notebookJson = await Bun.file(absolutePath).text();
			} catch (error) {
				if (isEnoent(error)) {
					const hint = snapcompactRecoveryHint(this.session, [localReadPath]);
					throw new Error(`File not found: ${resolvedDisplayPath}${hint}`);
				}
				throw error;
			}
			const notebookText = notebookToEditableText(notebookJson, resolvedDisplayPath);
			return buildInMemorySelectorResult(this.session, notebookText, parsed, {
				details: { resolvedPath: absolutePath },
				sourcePath: absolutePath,
				entityLabel: "notebook",
				immutable,
			});
		} else if (shouldConvertWithMarkit) {
			// Convert document via markit.
			const result = await convertFileWithMarkit(absolutePath, signal);
			if (result.ok) {
				const renderedContent = result.content;
				// Route the converted markdown through the in-memory text builder
				// so line-range selectors (`file.pdf:50-100`, `:5-16,40-80`) and
				// raw mode apply against the converted output. Without this,
				// `file.pdf:50-100` silently returned the head of the document
				// because only `truncateHead` was being applied.
				return buildInMemorySelectorResult(this.session, renderedContent, parsed, {
					details: {
						resolvedPath: absolutePath,
						contentType: cfgReadRenderMarkdown.get(this.session.settings) ? "text/markdown" : undefined,
					},
					sourcePath: absolutePath,
					entityLabel: "document",
					programmatic,
					immutable,
				});
			} else if (result.error) {
				content = [{ type: "text", text: `[Cannot read ${ext} file: ${result.error || "conversion failed"}]` }];
			} else {
				content = [{ type: "text", text: `[Cannot read ${ext} file: conversion failed]` }];
			}
		} else {
			// `wholeFileBytes` was materialized once above for the image sniff;
			// reuse it here instead of a second full read.
			// Binary sniff before any UTF-8 text materialization. A binary file
			// (font, object, archive, packed blob) decodes to NUL/control bytes and
			// U+FFFD mojibake that corrupts the terminal and burns context. Images,
			// notebooks, and markit-convertible documents were already routed above;
			// everything reaching here is meant to be plain text. `:raw` stays the
			// explicit escape hatch for reading bytes verbatim. This single guard
			// covers both the multi-range and single-range disk paths below.
			const looksBinary =
				!isRawSelector(parsed) &&
				(wholeFileBytes
					? isProbablyBinaryHeader(wholeFileBytes.subarray(0, BINARY_SNIFF_BYTES))
					: await isProbablyBinary(absolutePath));
			if (looksBinary) {
				// A database without a `.db`/`.sqlite` name (`state.vscdb`, Chrome's `History`) lists its tables.
				if (parsed.kind === "none" && (await isSqliteFile(absolutePath))) {
					return readSqlite({ absolutePath, sqliteSubPath: "", queryString: "", suffixResolution }, signal);
				}
				return toolResult<ReadToolDetails>({ resolvedPath: absolutePath, suffixResolution })
					.text(
						prependSuffixResolutionNotice(
							`[Cannot read binary file '${resolvedDisplayPath}' (${formatBytes(fileSize)}); not valid UTF-8 text. Use ':raw' to read bytes verbatim.]`,
							suffixResolution,
						),
					)
					.sourcePath(absolutePath)
					.done();
			}
			// Decode only what survived the sniff.
			const buffered = wholeFileBytes ? deriveBufferedFileText(wholeFileBytes) : undefined;

			// Unbounded schemes (instruction documents) read whole: no summary, no result limits.
			// So does a program's `:raw` read: it parses the bytes, so a page or a cut line would corrupt them.
			// Only model-facing raw calls reach the disk range formatters below.
			if (located?.spec.unbounded || (programmatic && isRawSelector(parsed))) {
				const text = buffered?.strippedText ?? (await Bun.file(absolutePath).text());
				return buildInMemorySelectorResult(this.session, text, parsed, {
					details: { resolvedPath: absolutePath },
					sourcePath: absolutePath,
					entityLabel: "file",
					ignoreResultLimits: true,
					programmatic,
					immutable,
				});
			}

			if (
				parsed.kind === "none" &&
				cfgReadSummarizeEnabled.get(this.session.settings) &&
				!nativeShapingOff(this.session) &&
				(cfgReadSummarizeProse.get(this.session.settings) || !isProseSummaryPath(absolutePath))
			) {
				const summary = await trySummarize(this.session, absolutePath, fileSize, signal, buffered?.strippedText);
				if (summary?.parsed && summary.elided) {
					const renderedSummary = renderSummary(this.session, summary);
					const footer = formatSummaryElisionFooter(
						resolvedDisplayPath,
						renderedSummary.elidedRanges,
						renderedSummary.elidedLines,
					);
					const summaryDisplayPath = formatPathRelativeToCwd(absolutePath, this.session.cwd);
					const summaryHashContext = displayMode.hashLines
						? buffered
							? hashlineHeaderContextForText(
									this.session,
									absolutePath,
									this.session.cwd,
									buffered.normalizedText,
									summaryDisplayPath,
								)
							: await readHashlineHeaderContext(this.session, absolutePath, this.session.cwd, summaryDisplayPath)
						: undefined;
					const bodyText = footer ? `${renderedSummary.text}\n\n${footer}` : renderedSummary.text;
					const modelText = prependHashlineHeader(bodyText, summaryHashContext);
					details = {
						[kReadRows]: summaryHashContext && [
							{ path: absolutePath, tag: summaryHashContext.tag, at: 0, body: modelText },
						],
						displayContent: { text: renderedSummary.displayText, startLine: 1 },
						rowPrefixes: renderedSummary.rowPrefixes,
						summary: {
							lines: countTextLines(renderedSummary.text),
							elidedSpans: renderedSummary.elidedRanges.length,
							elidedLines: renderedSummary.elidedLines,
						},
					};

					sourcePath = absolutePath;
					content = [{ type: "text", text: modelText }];
				}
			}

			if (!content) {
				const { sel, seekTo: tailSeekTo } = await resolveFileTailSelector(parsed, absolutePath, buffered);
				if (sel.kind === "lines" && sel.ranges.length > 1) {
					const multiResult = await this.#readLocalFileMultiRange(
						absolutePath,
						sel.ranges,
						fileSize,
						buffered,
						sel,
						displayMode,
						suffixResolution,
						selectorBase,
						undefined, // plain-file read: deterministic and fast, never abort mid-read
						contextMaxColumns,
						spillTarget,
						!located, // located URLs read their backing file directly, as their handlers do
						immutable,
					);
					if (multiResult.bridgeResult) return multiResult.bridgeResult;
					content = [{ type: "text", text: multiResult.outputText }];
					sourcePath = absolutePath;
					details = multiResult.details ?? {};
					cuts.cut = multiResult.columnCut;
				} else {
					// Raw text or line-range mode
					const { offset, limit } = selToOffsetLimit(sel);
					// Try ACP bridge first — editor's in-memory buffer is source of truth.
					// Request full text so local range rendering keeps normal context and line numbers.
					// Located URLs read their backing file directly, as their handlers do.
					if (!located) {
						try {
							const bridgeText = await routeReadThroughBridge(this.session, absolutePath);
							if (bridgeText !== undefined) {
								const bridgeResult = await buildInMemoryTextResult(this.session, bridgeText, offset, limit, {
									details: markMarkdownContentType(
										this.session,
										{ resolvedPath: absolutePath, suffixResolution },
										absolutePath,
									),
									sourcePath: absolutePath,
									entityLabel: "file",
									raw: isRawSelector(sel),
								});
								noteSuffixResolution(bridgeResult.content, suffixResolution);
								return bridgeResult;
							}
						} catch (error) {
							logger.warn("ACP fs readTextFile failed; falling back to disk", { path: absolutePath, error });
						}
					}

					// User-requested 0-indexed range start. Lines BEFORE this become
					// leading context (added below if offset is explicit). Raw mode
					// never adds context: without line numbers the padding is
					// indistinguishable from requested content, so `raw:31-31` must
					// return line 31 and nothing else.
					const rawSelector = isRawSelector(sel);
					const requestedStart = offset ? Math.max(0, offset - 1) : 0;
					const expandStart = !rawSelector && offset !== undefined && offset > 1;
					const expandEnd = !rawSelector && limit !== undefined;
					let leadingContext = expandStart ? Math.min(requestedStart, RANGE_LEADING_CONTEXT_LINES) : 0;
					const trailingContext = expandEnd ? RANGE_TRAILING_CONTEXT_LINES : 0;
					let startLine = requestedStart - leadingContext;
					let startLineDisplay = startLine + 1;

					// Spotlight shaping outlines a whole-file read in place of the summarizer, so it collects
					// the file up to the summarizer's own caps instead of one page; the shaped text then goes
					// through the inline cap and spill like any result.
					const wholeFileShaping =
						!programmatic &&
						offset === undefined &&
						limit === undefined &&
						!rawSelector &&
						fileSize <= MAX_SUMMARY_BYTES &&
						!plainWindow &&
						shapesOutput(this.session, "read");
					const lineCap = wholeFileShaping ? MAX_SUMMARY_LINES : DEFAULT_MAX_LINES;
					const DEFAULT_LIMIT = wholeFileShaping ? MAX_SUMMARY_LINES : this.#defaultLimit;
					const effectiveLimit = limit ?? DEFAULT_LIMIT;
					let maxLinesToCollect = Math.min(effectiveLimit + leadingContext + trailingContext, lineCap);
					let selectedLineLimit = effectiveLimit + leadingContext + trailingContext;
					// Scale byte budget with line limit so the configured line count actually fits
					// (~512 bytes/line, never below the shared default). Pages that would otherwise
					// spill also stop at the spill threshold: past it the page would be middle-elided
					// into an artifact, while stopping here pages at a line boundary with an exact
					// `:N` continuation. Row prefixes (`N|`/`N:`) count against that threshold, so
					// their worst-case width is reserved (at most half the threshold). Pages of a scheme
					// whose files never spill (`unspilledPages`) keep the full budget.
					const budgetFor = (firstLine: number, lineCount: number): number => {
						if (wholeFileShaping) return MAX_SUMMARY_BYTES;
						const scaled = Math.max(DEFAULT_MAX_BYTES, lineCount * 512);
						if (located?.spec.unspilledPages) return scaled;
						const threshold = resolveArtifactSpillThreshold(this.session.settings);
						const prefixWidth =
							!rawSelector && displayMode.lineNumbers ? String(firstLine + lineCount).length + 1 : 0;
						const prefixReserve = Math.min(lineCount * prefixWidth, Math.floor(threshold / 2));
						return Math.min(scaled, threshold - prefixReserve);
					};
					// Per-line column cap. Skipped in raw mode so `:raw` always returns
					// verbatim bytes for paste-back-into-tool workflows, and for spill reads.
					// Numbered pages charge a cut line its capped width, so the budget bounds what is shown.
					const displayColumns = rawSelector ? 0 : maxColumns;
					const collectWindow = async (
						firstLine: number,
						lineCount: number,
						maxBytes: number,
						selectedLimit: number,
					) =>
						buffered
							? collectLineWindowFromBuffer(
									buffered,
									firstLine,
									lineCount,
									maxBytes,
									selectedLimit,
									displayColumns,
								)
							: await streamLinesFromFile(
									absolutePath,
									firstLine,
									lineCount,
									maxBytes,
									selectedLimit,
									undefined,
									{
										stopScanAfterCollect: fileSize > SNAPSHOT_MAX_BYTES,
										seek: tailSeekTo?.(firstLine),
										displayColumns,
									},
								);
					let maxBytesForRead = budgetFor(startLine, maxLinesToCollect);

					let lineWindow = await collectWindow(startLine, maxLinesToCollect, maxBytesForRead, selectedLineLimit);

					// Leading context is optional padding. If the byte budget stopped
					// before any requested line, retry from the requested start so an
					// oversized context line cannot hide the page that was asked for.
					// When the context itself fit (a cut wide line can), keep it unless
					// the retry shows the requested line: a requested line too large
					// alone keeps its "could not fit after preceding context" notice.
					if (leadingContext > 0 && lineWindow.stoppedByByteLimit && lineWindow.lines.length <= leadingContext) {
						const retryLinesToCollect = Math.min(effectiveLimit + trailingContext, DEFAULT_MAX_LINES);
						const retryBytes = budgetFor(requestedStart, retryLinesToCollect);
						const retryWindow = await collectWindow(
							requestedStart,
							retryLinesToCollect,
							retryBytes,
							effectiveLimit + trailingContext,
						);
						if (lineWindow.lines.length < leadingContext || retryWindow.lines.length > 0) {
							leadingContext = 0;
							startLine = requestedStart;
							startLineDisplay = startLine + 1;
							maxLinesToCollect = retryLinesToCollect;
							selectedLineLimit = effectiveLimit + trailingContext;
							maxBytesForRead = retryBytes;
							lineWindow = retryWindow;
						}
					}

					const {
						lines: collectedLines,
						totalFileLines,
						collectedBytes,
						selectedBytes,
						stoppedByByteLimit,
						byteLimitLine,
						firstLinePreview,
						firstLineByteLength,
						reachedEof,
						prefixLines,
						hasTrailingNewline,
					} = lineWindow;

					// Check if offset is out of bounds - return graceful message instead of throwing
					if (requestedStart >= totalFileLines) {
						const suggestion =
							totalFileLines === 0
								? "The file is empty."
								: `Use ${selectorBase}:1- to read from the start, or ${selectorBase}:${totalFileLines} to read the last line.`;
						const boundsDetails: ReadToolDetails = {
							resolvedPath: absolutePath,
							suffixResolution,
							raw: rawSelector || undefined,
						};
						const notice = `Line ${requestedStart + 1} is beyond end of file (${totalFileLines} lines total). ${suggestion}`;
						return toolResult(boundsDetails)
							.text(appendReadBoundsNotice("", notice, boundsDetails, fileSize > 0))
							.done();
					}

					// `truncation.totalBytes` keeps reflecting the source; `outputBytes`
					// counts the capped view, the bytes the page budget charged.
					// Column truncation is display-only. `collectedLines` MUST stay
					// byte-for-byte with the on-disk content (above the snapshot cap a
					// cut line may be only the head its display needs: `prefixLines`)
					// so the snapshot recorded below can be verified against the live
					// file. Mutating it with ellipsis-truncated text made every long-line
					// file uneditable on the next edit attempt.
					const displayLines =
						!rawSelector && maxColumns > 0
							? cutDisplayLines(cuts, maxColumns, collectedLines, startLineDisplay, prefixLines)
							: collectedLines;

					const displayLineByNumber = new Map<number, string>();
					for (let i = 0; i < displayLines.length; i++) {
						displayLineByNumber.set(startLineDisplay + i, displayLines[i] ?? "");
					}
					// Plain rows could not tell an off-window block boundary from the selection.
					const bracketContextFullLines =
						!rawSelector && displayMode.lineNumbers ? buffered?.addressableLines : undefined;
					const displayedEndLine = startLineDisplay + Math.max(0, displayLines.length - 1);

					let selectedContent = displayLines.join("\n");
					// Raw output keeps the last line's terminator, so consecutive ranges concatenate to the file:
					// every line has one but an unterminated final line.
					if (
						rawSelector &&
						displayLines.length > 0 &&
						(!reachedEof || startLine + displayLines.length < totalFileLines || hasTrailingNewline)
					) {
						selectedContent += "\n";
					}
					const userLimitedLines = collectedLines.length;

					const totalSelectedLines = totalFileLines - startLine;
					const selectedWindowLines =
						rawSelector && limit !== undefined ? Math.min(limit, totalSelectedLines) : totalSelectedLines;
					// A byte stop truncates the page only when it left a line out: a sole last line whose cut
					// display overflows the budget is still shown whole in its cut form.
					const wasTruncated = reachedEof && collectedLines.length < selectedWindowLines;
					// The collector rejects a first line only when neither its source nor its cut display fits.
					const firstLineExceedsLimit = collectedLines.length === 0 && stoppedByByteLimit;
					if (
						bracketContextFullLines &&
						buffered &&
						!firstLineExceedsLimit &&
						!spansCoverEveryLine(
							[{ startLine: startLineDisplay, endLine: displayedEndLine }],
							bracketContextFullLines.length,
						)
					) {
						await warmBlockContext({ path: absolutePath, text: buffered.normalizedText });
					}
					const omittedSelectedLine = omittedRequestedLine(
						byteLimitLine,
						requestedStart,
						rawSelector,
						leadingContext,
						collectedLines.length,
					);
					// A first line larger than the byte budget collects no complete
					// line, yet the window still renders a byte-capped preview.
					// Account for that preview so the notice/meta describe the
					// delivered partial line rather than reporting zero over the
					// ~50 KB shown on screen.
					const previewBytes = firstLineExceedsLimit ? (firstLinePreview?.bytes ?? 0) : 0;

					const truncation: TruncationResult | undefined = reachedEof
						? {
								content: selectedContent,
								truncated: wasTruncated,
								truncatedBy: stoppedByByteLimit ? "bytes" : wasTruncated ? "lines" : undefined,
								totalLines: totalSelectedLines,
								totalBytes: firstLineExceedsLimit ? (firstLineByteLength ?? previewBytes) : selectedBytes,
								outputLines: firstLineExceedsLimit ? (previewBytes > 0 ? 1 : 0) : collectedLines.length,
								outputBytes: firstLineExceedsLimit ? previewBytes : collectedBytes,
								lastLinePartial: false,
								firstLineExceedsLimit,
							}
						: undefined;

					const shouldAddHashLines = !rawSelector && displayMode.hashLines;
					const shouldAddLineNumbers = rawSelector ? false : shouldAddHashLines ? false : displayMode.lineNumbers;
					let hashContext: HashlineHeaderContext | undefined;
					if (shouldAddHashLines && collectedLines.length > 0 && !firstLineExceedsLimit) {
						// The tag is a content hash of the WHOLE file, so any anchor the
						// model returns validates while the live file is unchanged. The
						// buffered text is that whole file; above the snapshot cap only a
						// non-truncated whole-file window of whole lines can supply it.
						const isWholeFile =
							reachedEof &&
							offset === undefined &&
							limit === undefined &&
							!wasTruncated &&
							prefixLines === undefined;
						const wholeText =
							buffered?.normalizedText ??
							(isWholeFile
								? normalizeToLF(`${collectedLines.join("\n")}${hasTrailingNewline ? "\n" : ""}`)
								: undefined);
						const tag = recordUnseenSnapshot(getEditStore(this.session), absolutePath, wholeText);
						if (tag) {
							hashContext = hashlineHeaderContext(formatPathRelativeToCwd(absolutePath, this.session.cwd), tag);
						}
					}

					let capturedDisplayContent:
						| { text: string; startLine: number; lineNumbers?: Array<number | null> }
						| undefined;
					let emittedHashlineHeader = false;
					// Callers pass the displayed line count: raw text keeps its last line's terminator,
					// so the count cannot be derived from the text.
					const formatText = (text: string, startNum: number, lineCount: number): string => {
						capturedDisplayContent = {
							text,
							startLine: startNum,
							lineNumbers: Array.from({ length: lineCount }, (_, i) => startNum + i),
						};
						const formatted = formatTextWithMode(text, startNum, shouldAddHashLines, shouldAddLineNumbers);
						if (!hashContext || emittedHashlineHeader) return formatted;
						emittedHashlineHeader = true;
						return prependHashlineHeader(formatted, hashContext);
					};
					const formatBracketAwareText = (): string | undefined => {
						if (!bracketContextFullLines) return undefined;
						const entries = buildLineEntriesWithBlockContext(
							bracketContextFullLines,
							[{ startLine: startLineDisplay, endLine: displayedEndLine }],
							{ path: absolutePath, text: buffered?.normalizedText },
							{ lineText: blockContextLineText(cuts, contextMaxColumns, displayLineByNumber) },
						);
						const firstLine = entries.find(entry => entry.kind === "line");
						capturedDisplayContent = {
							text: lineEntriesToPlainText(entries, BRACKET_CONTEXT_ELLIPSIS),
							startLine: firstLine?.kind === "line" ? firstLine.lineNumber : startLineDisplay,
							lineNumbers: entries.map(entry => (entry.kind === "line" ? entry.lineNumber : null)),
						};
						const formatted = formatLineEntriesWithMode(entries, shouldAddHashLines, shouldAddLineNumbers);
						if (!hashContext || emittedHashlineHeader) return formatted;
						emittedHashlineHeader = true;
						return prependHashlineHeader(formatted, hashContext);
					};

					let outputText: string;

					if (firstLineExceedsLimit) {
						const firstLineBytes = firstLineByteLength ?? 0;
						const snippet = firstLinePreview ?? { text: "", bytes: 0 };

						if (shouldAddHashLines) {
							outputText = `[Line ${startLineDisplay} is ${formatBytes(
								firstLineBytes,
							)}, exceeds ${formatBytes(maxBytesForRead)} limit. Hashline output requires full lines; cannot emit an editable numbered preview for a truncated line.]`;
						} else {
							outputText = formatText(snippet.text, startLineDisplay, countTextLines(snippet.text));
						}
						if (snippet.text.length === 0) {
							outputText = `[Line ${startLineDisplay} is ${formatBytes(
								firstLineBytes,
							)}, exceeds ${formatBytes(maxBytesForRead)} limit. Unable to display a valid UTF-8 snippet.]`;
						}
						sourcePath = absolutePath;
						if (truncation) {
							details = { truncation: toReadTruncationStats(truncation) };
							truncationInfo = {
								result: truncation,
								options: {
									direction: "head",
									startLine: startLineDisplay,
									totalFileLines,
									maxBytes: maxBytesForRead,
								},
							};
						} else {
							outputText += shouldAddHashLines
								? "\n\n[File not scanned to EOF]"
								: `\n\n[Showing line ${startLineDisplay} (partial, ${formatBytes(
										snippet.bytes,
									)} of ${formatBytes(firstLineBytes)}); file not scanned to EOF]`;
							details = {};
						}
					} else if (!reachedEof) {
						const nextOffset = startLine + userLimitedLines + 1;
						outputText =
							formatBracketAwareText() ?? formatText(selectedContent, startLineDisplay, displayLines.length);
						if (omittedSelectedLine) {
							const lineNumber = omittedSelectedLine.index + 1;
							outputText += `\n\n${formatOmittedRequestedLineNotice(
								omittedSelectedLine,
								maxBytesForRead,
								`${selectorBase}:raw:${lineNumber}-${lineNumber}`,
							)}`;
						} else if (!rawSelector || limit === undefined || userLimitedLines < limit) {
							outputText += `\n\n[More lines in file (${formatBytes(
								fileSize,
							)} total; not scanned to EOF). Use ${selectorBase}:${nextOffset}- to continue]`;
						}
						details = {};
						sourcePath = absolutePath;
					} else if (truncation?.truncated) {
						outputText =
							formatBracketAwareText() ?? formatText(truncation.content, startLineDisplay, displayLines.length);
						if (omittedSelectedLine) {
							const lineNumber = omittedSelectedLine.index + 1;
							outputText += `\n\n${formatOmittedRequestedLineNotice(
								omittedSelectedLine,
								maxBytesForRead,
								`${selectorBase}:raw:${lineNumber}-${lineNumber}`,
							)}`;
						}
						details = { truncation: toReadTruncationStats(truncation) };
						sourcePath = absolutePath;
						truncationInfo = {
							result: truncation,
							options: {
								direction: "head",
								startLine: startLineDisplay,
								totalFileLines,
								nextOffset: omittedSelectedLine ? null : undefined,
								maxBytes: maxBytesForRead,
							},
						};
					} else if (!rawSelector && startLine + userLimitedLines < totalFileLines) {
						const nextOffset = startLine + userLimitedLines + 1;

						outputText =
							formatBracketAwareText() ?? formatText(selectedContent, startLineDisplay, displayLines.length);
						outputText += `\n\n[${
							totalFileLines - (startLine + userLimitedLines)
						} more lines in file. Use ${selectorBase}:${nextOffset}- to continue]`;
						details = {};
						sourcePath = absolutePath;
					} else {
						// No truncation, no user limit exceeded
						outputText =
							formatBracketAwareText() ?? formatText(selectedContent, startLineDisplay, displayLines.length);
						details = {};
						sourcePath = absolutePath;
					}
					if (reachedEof) details.totalLines = totalFileLines;
					details.rowPrefixes = shouldAddHashLines || shouldAddLineNumbers;
					if (
						wholeFileShaping &&
						(collectedLines.length < totalFileLines ||
							collectedLines.length > this.#defaultLimit ||
							collectedBytes >
								Math.min(DEFAULT_MAX_BYTES, resolveArtifactSpillThreshold(this.session.settings) / 2))
					) {
						(details as ReadDetailsWithWindow)[kSpotlightWide] = true;
					}

					if (hashContext) {
						details[kReadRows] = [
							{ path: absolutePath, tag: hashContext.tag, at: 0, body: outputText, cutLines: cuts.lines },
						];
					}
					if (rawSelector && !immutable && !firstLineExceedsLimit) {
						const lines = contiguousLineNumbers(startLineDisplay, collectedLines.length);
						noteRawRows(this.session, details, absolutePath, buffered?.normalizedText, outputText, lines);
					}

					if (capturedDisplayContent) {
						details.displayContent = capturedDisplayContent;
					}

					// Immutable sources have no edit path, so their markers are content, not conflicts.
					if (!immutable && !firstLineExceedsLimit && collectedLines.length > 0) {
						// A block holding a line kept only as its display head would register a cut side.
						const blocks = scanConflictLines(collectedLines, startLineDisplay).filter(
							block =>
								!prefixLines ||
								![...prefixLines.keys()].some(
									index =>
										block.startLine <= startLineDisplay + index && startLineDisplay + index <= block.endLine,
								),
						);
						if (blocks.length > 0) {
							const history = getConflictHistory(this.session);
							const displayPathForWarning = formatPathRelativeToCwd(absolutePath, this.session.cwd);
							const entries = blocks.map(block =>
								history.register({
									absolutePath,
									displayPath: displayPathForWarning,
									...block,
								}),
							);
							// Cheap full-file scan only when the window already showed
							// at least one conflict — otherwise pay nothing on clean files.
							let totalInFile = entries.length;
							let truncatedAtLine: number | undefined;
							try {
								const fileScan = await scanFileForConflicts(absolutePath);
								totalInFile = Math.max(entries.length, fileScan.blocks.length);
								truncatedAtLine = fileScan.truncatedAtLine;
							} catch {
								// Best-effort enrichment; fall back to window-only count.
							}
							const warning = formatConflictWarning(entries, {
								totalInFile,
								displayPath: displayPathForWarning,
								truncatedAtLine,
							});
							if (rawSelector) details.notes = [...(details.notes ?? []), warning];
							else outputText += warning;
							details.conflictCount = entries.length;
						}
					}

					content = [{ type: "text", text: outputText }];
					const experiment = shapingExperiment(this.session);
					if (experiment && !programmatic && collectedLines.length) {
						const shown = rawSelector
							? displayLines
							: displayLines.map((line, i) =>
									formatSingleLine(startLineDisplay + i, line, shouldAddHashLines, shouldAddLineNumbers),
								);
						// Shaping replaces the window where it appears verbatim in the text; a window the text
						// renders otherwise is shaped as plain text.
						if (outputText.includes(shown.join("\n"))) {
							(details as ReadDetailsWithWindow)[kSpotlightWindow] = {
								path: resolvedDisplayPath,
								lines: collectedLines,
								shown,
								firstLine: startLineDisplay,
								selected: offset !== undefined || limit !== undefined,
							};
						}
					}
					// `maxBytesForRead` bounds only the selected source lines; row prefixes and
					// off-window block context ride on top. Skip the spill only while the final page
					// still fits the inline cap, so block context can never bypass the bound.
					pagedSource =
						Buffer.byteLength(outputText, "utf-8") <= resolveInlineByteCapBudget(this.session.settings);
				}
			}
			// A page of `unspilledPages` storage is re-readable with selectors: spilling it would only
			// duplicate it into another spill. Every other unpaged located read spills like a plain file.
			if (located?.spec.unspilledPages) pagedSource = true;
			// Immutable sources have no write path, so the hint never lands in a written-back file.
			if (located && immutable && !isRawSelector(parsed) && fileSize > MAX_URL_RAW_INLINE_BYTES) {
				const firstText = content.find((c): c is TextContent => c.type === "text");
				if (firstText) {
					firstText.text += `\n\n[${formatLocatedFileNotice(located.url, absolutePath, fileSize, false)}]`;
				}
			}
		}

		details.fileSize = fileSize;
		if (isRawSelector(parsed)) details.raw = true;
		markMarkdownContentType(this.session, details, absolutePath);
		if (suffixResolution) {
			details.suffixResolution = suffixResolution;
			const firstText = content.find((c): c is TextContent => c.type === "text");
			if (firstText) {
				firstText.text = prependSuffixResolutionNotice(firstText.text, suffixResolution);
			} else {
				const notice = prependSuffixResolutionNotice("", suffixResolution);
				if (notice) content = [{ type: "text", text: notice }, ...content];
			}
		}
		const resultBuilder = toolResult(details).content(content);
		if (sourcePath) {
			resultBuilder.sourcePath(sourcePath);
		}
		if (pagedSource) {
			resultBuilder.pagedSource();
		}
		if (truncationInfo) {
			resultBuilder.truncation(truncationInfo.result, truncationInfo.options);
		}
		const columnCut = cuts.cut;
		if (columnCut) {
			// A `:raw:N-N` read gets the budget of a one-line raw page; a cut line past it comes back byte-capped.
			const rawLineBudget = located?.spec.unspilledPages
				? DEFAULT_MAX_BYTES
				: Math.min(DEFAULT_MAX_BYTES, resolveArtifactSpillThreshold(this.session.settings));
			resultBuilder.limits({
				columnMax: columnCut.maxColumn,
				columnLines: { first: columnCut.first, last: columnCut.last },
				columnSelectorBase: selectorBase,
				columnRawByteCap: columnCut.firstBytes > rawLineBudget ? rawLineBudget : undefined,
			});
		}
		return resultBuilder.done();
	}

	/**
	 * Implement the `<path>:conflicts` read selector: scan the whole file once, register
	 * every block in the session's conflict history, and return a compact
	 * `#N L_a-L_b` index instead of file content. Designed for heavily
	 * conflicted files where dumping every body would be wasteful.
	 */
	async #readFileConflicts(
		absolutePath: string,
		suffixResolution: { from: string; to: string } | undefined,
		signal: AbortSignal | undefined,
	): Promise<AgentToolResult<ReadToolDetails>> {
		throwIfAborted(signal);
		const scan = await scanFileForConflicts(absolutePath);
		const displayPath = formatPathRelativeToCwd(absolutePath, this.session.cwd);
		const history = getConflictHistory(this.session);
		history.reconcilePath(absolutePath, scan);
		const entries = scan.blocks.map(block =>
			history.register({
				absolutePath,
				displayPath,
				...block,
			}),
		);

		let summary: string;
		if (entries.length > 0) {
			summary = formatConflictSummary(entries, { displayPath, truncatedAtLine: scan.truncatedAtLine });
		} else if (scan.truncatedAtLine !== undefined) {
			summary = `No unresolved git merge conflicts before line ${scan.truncatedAtLine} of ${displayPath}.\n${formatScanCapNote(displayPath, scan.truncatedAtLine)}`;
		} else {
			summary = `No unresolved git merge conflicts in ${displayPath}.`;
		}

		const details: ReadToolDetails = {
			resolvedPath: absolutePath,
			suffixResolution,
			conflictCount: entries.length,
		};
		return toolResult<ReadToolDetails>(details).text(summary).sourcePath(absolutePath).done();
	}

	/**
	 * The located read of a URL addressing inside an archive (`local://a.zip:b.txt`), else undefined.
	 * Only the router locates the container, so its containment checks apply. Member, line selector,
	 * and JSON query split as they do for a filesystem path, on the still-encoded URL.
	 */
	async #locateArchiveMember(
		url: string,
		spec: LocatedRead["spec"],
		signal?: AbortSignal,
	): Promise<LocatedRead | undefined> {
		// An escaped unreserved character is equivalent to the character (RFC 3986), so `%2Ezip` names a zip.
		const normalized = url.replace(/%[0-9a-f]{2}/gi, escape => {
			const char = String.fromCharCode(Number.parseInt(escape.slice(1), 16));
			return /[\w.~-]/.test(char) ? char : escape;
		});
		const candidates = parseArchivePathCandidates(normalized).filter(candidate => candidate.subPath);
		if (candidates.length === 0) return undefined;
		const router = InternalUrlRouter.instance();
		const context = sessionResolveContext(this.session, { signal });
		// A file the whole URL names literally keeps that reading; only the archive itself (`a.zip:5`) may split.
		const whole = await router.target(url, context);
		for (const { archivePath, subPath } of candidates) {
			const container = await router.target(archivePath, context);
			if (container?.kind !== "file" || (whole?.kind === "file" && whole.path !== container.path)) continue;
			if (!(await fs.stat(container.path)).isFile()) continue;
			if (!(await isClaimedArchive(container.path, container.path))) continue;
			const { path: member, sel } = splitPathAndSel(subPath);
			const query = splitJsonQueryTarget(member);
			const selector = query && parseJsonSelector(query.queryString);
			return {
				url: normalized.slice(0, normalized.length - subPath.length) + member,
				path: container.path,
				sel,
				spec,
				archive: {
					absolutePath: container.path,
					// File-backed handlers percent-decode the container path, so the member decodes the same way.
					archiveSubPath: decodeUrlText(member),
					jsonQuery: query && selector ? { memberPath: decodeUrlText(query.jsonPath), selector } : null,
				},
			};
		}
		return undefined;
	}

	/**
	 * Read a routed URL through its handler: virtual, remote, and device schemes,
	 * plus located URLs whose target is a directory or has no local file.
	 * Discrete values (`shape: "value"`) return as-is; documents page through
	 * line selectors; byte content reads as a file of the same name and type.
	 */
	async #handleInternalUrl(
		target: Pick<LocatedRead, "url" | "spec" | "sel">,
		parsedSel: ParsedSelector,
		question: string | undefined,
		signal?: AbortSignal,
		toolContext?: AgentToolContext,
	): Promise<AgentToolResult<ReadToolDetails>> {
		const { url, spec } = target;
		const programmatic = toolContext?.programmatic === true;
		if (parsedSel.kind === "image") {
			// A file-backed URL that locate deferred to a remote resolve (an unknown skill:// while
			// MCP is available) reports its local miss (`Unknown skill`), not the selector refusal.
			if (spec.backing === "file") {
				await InternalUrlRouter.instance().locate(url, sessionResolveContext(this.session, { signal }), {
					localOnly: true,
				});
			}
			throw new ToolError("The ':img' selector requires a file-backed path.");
		}
		// An MCP resource read may ask the user, as a tool call may.
		const resource = await InternalUrlRouter.instance().resolve(url, {
			...sessionResolveContext(this.session, { signal, elicit: elicitHandler(toolContext) }),
			linePage: {
				selector: parsedSel,
				maxLines: parsedSel.kind === "none" ? this.#defaultLimit : DEFAULT_MAX_LINES,
				numbered: resolveFileDisplayMode(this.session, { raw: isRawSelector(parsedSel), immutable: true })
					.lineNumbers,
			},
		});
		if (typeof resource.content !== "string") {
			// Bytes take the file pipeline under the URL's identity: images and documents by their
			// content and type, anything else as a binary file (`:raw` reads it verbatim).
			const backing = await writeResourceBackingFile(url, resource.content, resource.contentType);
			const result = await this.#readFilesystemPath(backing, {
				located: { ...target, path: backing },
				question,
				signal,
				toolContext,
			});
			const details: ReadToolDetails = result.details ?? {};
			details.meta = { ...details.meta, source: { type: "internal", value: url } };
			return { ...result, details };
		}
		if (question !== undefined) throw new ToolError(IMAGE_QUESTION_SELECTOR_ERROR);
		const details: ReadToolDetails = {
			resolvedPath: resource.sourcePath,
			contentType: resource.contentType,
			...resource.details,
		};

		if (resource.linePage) {
			details.totalLines = resource.linePage.totalLines;
			if (isRawSelector(parsedSel)) details.raw = true;
			const parts = resource.content ? [resource.content, ...(resource.notes ?? [])] : (resource.notes ?? []);
			return toolResult(details)
				.content(parts.map(text => ({ type: "text", text })))
				.sourceInternal(url)
				.pagedSource()
				.done();
		}
		if (resource.shape === "value") {
			if (parsedSel.kind !== "none" && parsedSel.kind !== "raw") {
				throw new ToolError("Cannot combine query extraction with line selectors");
			}
			if (parsedSel.kind === "raw") details.raw = true;
			return toolResult(details).text(resource.content).sourceInternal(url).done();
		}

		// A remote file `edit` can patch is tagged through its local mirror, under its canonical
		// URL, so every spelling of the file shares one mirror and one tag.
		const remote =
			isRemoteTextWritable(spec) && !resource.isDirectory && resource.immutable !== true
				? InternalUrlRouter.instance().remoteEdit(url)
				: undefined;
		const location = remote
			? await remote.hooks.locate(remote.url, sessionResolveContext(this.session, { signal }))
			: undefined;
		const canonical = location?.url;
		const mirror = location === undefined ? undefined : await writeRemoteMirror(location, resource.content);
		// A remote notebook reads as the cell projection `edit` patches, like a local one; `:raw` keeps the JSON.
		const notebook =
			canonical !== undefined &&
			new URL(canonical).pathname.toLowerCase().endsWith(".ipynb") &&
			!isRawSelector(parsedSel);
		const text = notebook ? notebookToEditableText(resource.content, canonical) : resource.content;
		return buildInMemorySelectorResult(this.session, text, parsedSel, {
			details,
			sourcePath: mirror ?? resource.sourcePath,
			hashlinePath: canonical,
			sourceStartLine: resource.sourceStartLine,
			sourceInternal: url,
			entityLabel: notebook ? "notebook" : "resource",
			ignoreResultLimits:
				(resource.unbounded ?? spec.unbounded === true) || (programmatic && isRawSelector(parsedSel)),
			programmatic,
			immutable: resource.immutable,
		});
	}

	/**
	 * Read directory contents as a formatted listing, sliced by a single-range or tail selector.
	 *
	 * The root level is uncapped; long listings page through line selectors and the
	 * byte-truncation `:N` continuation. Child directories cap at
	 * `READ_DIRECTORY_CHILD_LIMIT` entries and render an inline `… N more` marker;
	 * reading the sub-path expands it, so no trailing limit notice is emitted.
	 */
	async #readDirectory(
		absolutePath: string,
		parsed: ParsedSelector,
		signal?: AbortSignal,
	): Promise<AgentToolResult<ReadToolDetails>> {
		const READ_DIRECTORY_MAX_DEPTH = 2;
		const READ_DIRECTORY_CHILD_LIMIT = 12;

		throwIfAborted(signal);
		let tree: DirectoryTree;
		try {
			tree = await buildDirectoryTree(absolutePath, {
				maxDepth: READ_DIRECTORY_MAX_DEPTH,
				perDirLimit: READ_DIRECTORY_CHILD_LIMIT,
				rootLimit: null,
				// `lineCap` truncates the rendered tree itself; selectors slice the full
				// rendering below instead so `:N-M` and `:-N` see the same listing.
				lineCap: null,
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new ToolError(`Cannot read directory: ${message}`);
		}
		throwIfAborted(signal);

		const output = tree.totalLines <= 1 ? "(empty directory)" : tree.rendered;
		const details: ReadToolDetails = {
			isDirectory: true,
			resolvedPath: tree.rootPath,
		};

		// Slice the rendered listing when the caller passed an offset/limit. We do this
		// instead of passing the selector down to `buildDirectoryTree` because the tree
		// builder lays out entries hierarchically (per-dir caps, recent-then-elided
		// summaries); line-based slicing operates on the formatted text and matches what
		// users expect from `:N-M` on long listings.
		if (parsed.kind === "lines" || parsed.kind === "tail") {
			const allLines = output.split("\n");
			const { offset, limit } = selToOffsetLimit(resolveTailSelector(parsed, allLines.length));
			const start = offset ? Math.max(0, offset - 1) : 0;
			if (start >= allLines.length) {
				const suggestion =
					allLines.length === 0
						? "The listing is empty."
						: `Use :1- to read from the start, or :${allLines.length} to read the last line.`;
				return toolResult(details)
					.text(`Line ${start + 1} is beyond end of listing (${allLines.length} lines total). ${suggestion}`)
					.sourcePath(tree.rootPath)
					.done();
			}
			const end = limit !== undefined ? Math.min(start + limit, allLines.length) : allLines.length;
			const sliced = allLines.slice(start, end).join("\n");
			const resultBuilder = toolResult(details).sourcePath(tree.rootPath);
			let text = sliced;
			if (end < allLines.length) {
				const remaining = allLines.length - end;
				text += `\n\n[${remaining} more lines in listing. Use :${end + 1}- to continue]`;
			}
			return resultBuilder.text(text).done();
		}

		const truncation = truncateHead(output, { maxLines: Number.MAX_SAFE_INTEGER });
		const resultBuilder = toolResult(details).text(truncation.content).sourcePath(tree.rootPath);
		if (truncation.truncated) {
			resultBuilder.truncation(truncation, { direction: "head" });
			details.truncation = toReadTruncationStats(truncation);
		}

		return resultBuilder.done();
	}
}
