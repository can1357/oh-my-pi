/**
 * Structured metadata for tool outputs.
 *
 * Tools populate details.meta using the fluent OutputMetaBuilder.
 * The tool wrapper automatically formats and appends notices at message boundary.
 */
import type {
	AgentTool,
	AgentToolContext,
	AgentToolExecFn,
	AgentToolResult,
	AgentToolUpdateCallback,
} from "@oh-my-pi/pi-agent-core";
import type { UserContentBlock } from "@oh-my-pi/pi-ai";
import { joinTextContent } from "@oh-my-pi/pi-ai/utils/text-content";
import type { EditStore } from "@oh-my-pi/pi-natives";
import { countNewlines, isRecord, logger } from "@oh-my-pi/pi-utils";
import type { Setting } from "../config/registry";
import type { Settings } from "../config/settings";
import { type OutputRows, recordOutputRows } from "../edit/store";

import {
	type OutputSinkOptions,
	type OutputSummary,
	type TruncationResult,
	truncateMiddle,
	truncateTail,
} from "./streaming-output";
import {
	formatOutputNotice,
	type MinimizedMeta,
	type OutputMeta,
	stripOutputNotice,
	type TruncationMeta,
} from "./output-meta-format";
import { renderError } from "./tool-errors";
import {
	cfgToolsArtifactHeadBytes,
	cfgToolsArtifactMaxBytes,
	cfgToolsArtifactSpillThreshold,
	cfgToolsArtifactTailBytes,
	cfgToolsArtifactTailLines,
	cfgToolsOutputMaxColumns,
} from "./settings";

/** The sink's middle-elision marker line (`formatMiddleElisionMarker`): head lines above it, tail lines below. */
const MIDDLE_ELISION_MARKER = /^\[…\d+(?:ln|B) elided…\]$/;

/** Input for {@link OutputMetaBuilder.limits}. `columnUnit` defaults to `chars`. */
export interface LimitsInput {
	matchLimit?: number;
	/** A bare number doubles as its suggestion; an object may pass `suggestion: null` to suppress the advice when the tool is already at its hard cap (#13263), and `requested` to report a caller `limit` clamped to that cap. */
	resultLimit?: number | { reached: number; suggestion?: number | null; requested?: number };
	headLimit?: number;
	columnMax?: number;
	columnUnit?: "bytes" | "chars";
	/** First and last lines the column cap cut, for the `:raw` recovery selector. */
	columnLines?: { first: number; last: number };
	/** Target the `:raw:<first>-<last>` recovery selector is appended to. */
	columnSelectorBase?: string;
	/** Bytes a `:raw` read of the first cut line returns when that line is larger, so the hint names the cap. */
	columnRawByteCap?: number;
}

// =============================================================================
// OutputMetaBuilder - Fluent API for building OutputMeta
// =============================================================================

/** Metadata supplied when recording a truncated tool result. */
export interface TruncationMetaInput {
	direction: "head" | "tail" | "middle";
	startLine?: number;
	totalFileLines?: number;
	artifactId?: string;
	/** Byte budget that stopped the read, when truncation is byte-limited. */
	maxBytes?: number;
	/** Override the derived continuation line; `null` suppresses an unsafe continuation hint. */
	nextOffset?: number | null;
}

export interface TruncationSummaryOptions {
	direction: "head" | "tail" | "middle";
	startLine?: number;
	totalFileLines?: number;
}

/**
 * Fluent builder for OutputMeta.
 *
 * @example
 * ```ts
 * details.meta = outputMeta()
 *   .truncation(truncation, { direction: "head" })
 *   .matchLimit(limitReached ? effectiveLimit : 0)
 *   .columnTruncated(linesTruncated ? DEFAULT_MAX_COLUMN : 0)
 *   .get();
 * ```
 */
export class OutputMetaBuilder {
	#meta: OutputMeta = {};

	/** Add truncation info from TruncationResult. No-op if not truncated. */
	truncation(result: TruncationResult, options: TruncationMetaInput): this {
		if (!result.truncated) return this;

		const { direction, startLine = 1, totalFileLines, artifactId, maxBytes } = options;
		const outputLines = result.outputLines ?? result.totalLines;
		const outputBytes = result.outputBytes ?? result.totalBytes;
		const isMiddle = direction === "middle" || result.truncatedBy === "middle";
		const truncatedBy: "lines" | "bytes" | "middle" = isMiddle
			? "middle"
			: result.truncatedBy === "lines"
				? "lines"
				: "bytes";

		const effectiveTotalLines = totalFileLines ?? result.totalLines;

		if (result.firstLineExceedsLimit) {
			// The window collected no complete line; the body is a byte-capped
			// preview of one oversized line. Describe that partial line instead of
			// deriving an empty range that renders "Showing 0 of N lines".
			this.#meta.truncation = {
				direction,
				truncatedBy: "bytes",
				totalLines: effectiveTotalLines,
				totalBytes: result.totalBytes,
				outputLines,
				outputBytes,
				shownRange: { start: startLine, end: startLine },
				partialLine: true,
				artifactId,
			};
			return this;
		}

		if (isMiddle) {
			const elidedLines = result.elidedLines ?? Math.max(0, effectiveTotalLines - outputLines);
			const elidedBytes = result.elidedBytes ?? Math.max(0, result.totalBytes - outputBytes);
			// Reconstruct head/tail line ranges. The kept output spans the first
			// `headLines` lines and the last `tailLines` lines of the source; lines
			// in the middle (count == elidedLines) are dropped.
			const keptLines = Math.max(0, outputLines - 1); // -1 for marker line
			const headLines = result.headLines ?? Math.ceil(keptLines / 2);
			const tailLines = result.tailLines ?? keptLines - headLines;
			this.#meta.truncation = {
				direction: "middle",
				truncatedBy: "middle",
				totalLines: effectiveTotalLines,
				totalBytes: result.totalBytes,
				outputLines,
				outputBytes,
				...(effectiveTotalLines > 1 && !result.partialByteWindows
					? {
							headRange: headLines > 0 ? { start: 1, end: headLines } : undefined,
							tailRange:
								tailLines > 0
									? { start: effectiveTotalLines - tailLines + 1, end: effectiveTotalLines }
									: undefined,
						}
					: {}),
				elidedLines,
				elidedBytes,
				artifactId,
			};
			return this;
		}

		let shownStart: number;
		let shownEnd: number;

		if (direction === "tail") {
			shownStart = result.totalLines - outputLines + 1;
			shownEnd = result.totalLines;
		} else {
			shownStart = startLine;
			shownEnd = startLine + outputLines - 1;
		}

		this.#meta.truncation = {
			direction,
			truncatedBy,
			totalLines: effectiveTotalLines,
			totalBytes: result.totalBytes,
			outputLines,
			outputBytes,
			maxBytes,
			shownRange: { start: shownStart, end: shownEnd },
			artifactId,
			nextOffset:
				direction === "head"
					? options.nextOffset === null
						? undefined
						: (options.nextOffset ?? shownEnd + 1)
					: undefined,
		};

		return this;
	}

	/** Add truncation, column limits, and capture failures from OutputSummary. */
	truncationFromSummary(summary: OutputSummary, options: TruncationSummaryOptions): this {
		if (summary.artifactError) this.#meta.artifactError = summary.artifactError;
		// A per-line column cap only trims individual lines (with a `…` marker);
		// it is not a window/byte truncation, so surface it as its own limit
		// notice rather than a "Showing lines X-Y … limit" range. This runs even
		// when the output is otherwise complete (`truncated === false`). The sink
		// enforces the cap in UTF-8 bytes, so the notice must say "bytes".
		if (summary.columnMax != null && summary.columnMax > 0 && (summary.columnTruncatedLines ?? 0) > 0) {
			this.columnTruncated(summary.columnMax, "bytes", summary.artifactId, summary.artifactElidedBytes, {
				lines: summary.columnTruncatedRange,
			});
		}
		if (!summary.truncated) return this;

		const { direction, startLine = 1, totalFileLines } = options;
		const totalLines = totalFileLines ?? summary.totalLines;
		const artifactId = summary.artifactError ? undefined : summary.artifactId;
		// A capped artifact holds only a head/tail sample; the notice must say so.
		const artifactElidedBytes = artifactId ? summary.artifactElidedBytes : undefined;

		// Middle elision: the sink retained head + tail with an elision marker; the marker's line splits them.
		if (summary.elidedBytes != null && summary.elidedBytes > 0) {
			const elidedLines = summary.elidedLines ?? Math.max(0, totalLines - summary.outputLines);
			const shown = summary.output.split("\n");
			const markerAt = shown.findIndex(line => MIDDLE_ELISION_MARKER.test(line));
			// Output ending in a newline has no line after it, though the counts carry an empty one.
			const trailing = markerAt >= 0 && shown.length > markerAt + 1 && shown.at(-1) === "" ? 1 : 0;
			const lastLine = totalLines - trailing;
			const keptLines = Math.max(0, summary.outputLines - 1); // -1 for marker line
			// Lines from the marker on are the marker and the tail; the rest of `outputLines` is the head. A notice
			// `dump(notice)` put above the head is not in `outputLines`, so it never counts as a head line.
			const tailLines =
				markerAt >= 0 ? shown.length - markerAt - 1 - trailing : keptLines - Math.ceil(keptLines / 2);
			const headLines =
				markerAt >= 0 ? Math.max(0, summary.outputLines - (shown.length - markerAt)) : Math.ceil(keptLines / 2);
			this.#meta.truncation = {
				direction: "middle",
				truncatedBy: "middle",
				totalLines: lastLine,
				totalBytes: summary.totalBytes,
				outputLines: summary.outputLines,
				outputBytes: summary.outputBytes,
				headRange: headLines > 0 ? { start: 1, end: headLines } : undefined,
				tailRange: tailLines > 0 ? { start: lastLine - tailLines + 1, end: lastLine } : undefined,
				elidedBytes: summary.elidedBytes,
				elidedLines,
				artifactId,
				...(artifactElidedBytes ? { artifactElidedBytes } : {}),
			};
			return this;
		}

		const truncatedBy: "lines" | "bytes" =
			summary.outputBytes < summary.totalBytes
				? "bytes"
				: summary.outputLines < summary.totalLines
					? "lines"
					: "bytes";

		let shownStart: number;
		let shownEnd: number;

		if (direction === "tail") {
			shownStart = totalLines - summary.outputLines + 1;
			shownEnd = totalLines;
		} else {
			shownStart = startLine;
			shownEnd = startLine + summary.outputLines - 1;
		}

		this.#meta.truncation = {
			direction,
			truncatedBy,
			totalLines,
			totalBytes: summary.totalBytes,
			outputLines: summary.outputLines,
			outputBytes: summary.outputBytes,
			shownRange: { start: shownStart, end: shownEnd },
			artifactId,
			...(artifactElidedBytes ? { artifactElidedBytes } : {}),
			nextOffset: direction === "head" ? shownEnd + 1 : undefined,
		};

		return this;
	}

	/** Add match limit notice. No-op if reached <= 0. */
	matchLimit(reached: number, suggestion = reached * 2): this {
		if (reached <= 0) return this;
		this.#meta.limits = { ...this.#meta.limits, matchLimit: { reached, suggestion } };
		return this;
	}

	/** Add limit notices in one call. */
	limits(limits: LimitsInput): this {
		if (limits.matchLimit !== undefined) {
			this.matchLimit(limits.matchLimit);
		}
		if (limits.resultLimit !== undefined) {
			if (typeof limits.resultLimit === "number") {
				this.resultLimit(limits.resultLimit);
			} else {
				this.resultLimit(limits.resultLimit.reached, limits.resultLimit.suggestion, limits.resultLimit.requested);
			}
		}
		if (limits.headLimit !== undefined) {
			this.headLimit(limits.headLimit);
		}
		if (limits.columnMax !== undefined) {
			this.columnTruncated(limits.columnMax, limits.columnUnit, undefined, undefined, {
				lines: limits.columnLines,
				selectorBase: limits.columnSelectorBase,
				rawByteCap: limits.columnRawByteCap,
			});
		}
		return this;
	}

	/** Add result limit notice. No-op if reached <= 0. `suggestion: null` omits the "Use limit=" advice (hard cap reached); omitted suggestion defaults to doubling. `requested` reports a caller limit clamped to `reached`. */
	resultLimit(reached: number, suggestion?: number | null, requested?: number): this {
		if (reached <= 0) return this;
		const resolved = suggestion === null ? undefined : (suggestion ?? reached * 2);
		this.#meta.limits = {
			...this.#meta.limits,
			resultLimit: {
				reached,
				...(resolved !== undefined ? { suggestion: resolved } : {}),
				...(requested !== undefined ? { requested } : {}),
			},
		};
		return this;
	}

	/** Add limit notice for head truncation. No-op if reached <= 0. */
	headLimit(reached: number, suggestion = reached * 2): this {
		if (reached <= 0) return this;
		this.#meta.limits = { ...this.#meta.limits, headLimit: { reached, suggestion } };
		return this;
	}

	/**
	 * Add column truncation notice. No-op if maxColumn <= 0. `unit` names the
	 * unit the producer enforced the cap in — `"bytes"` for the streaming sink
	 * and grep's UTF-8 caps, `"chars"` (UTF-16 code units) for the read path.
	 *
	 * When `artifactId` is supplied the sink mirrored the raw, uncapped stream
	 * into that artifact; the rendered notice then advertises it as a recovery
	 * pointer (see {@link formatOutputNotice}), matching the tail-truncation notice.
	 * `artifactElidedBytes` marks an artifact the size cap cut to a head/tail sample.
	 * `recovery.lines` (first to last cut line) lets the notice name the
	 * `<selectorBase>:raw:<first>-<last>` read that returns those lines whole;
	 * the base defaults to `local://<artifactId>.log`.
	 */
	columnTruncated(
		maxColumn: number,
		unit: "bytes" | "chars" = "chars",
		artifactId?: string,
		artifactElidedBytes?: number,
		recovery?: { lines?: { first: number; last: number }; selectorBase?: string; rawByteCap?: number },
	): this {
		if (maxColumn <= 0) return this;
		// Lines matter only with a target the recovery selector can read them from.
		const lines = artifactId || recovery?.selectorBase !== undefined ? recovery?.lines : undefined;
		this.#meta.limits = {
			...this.#meta.limits,
			columnTruncated: {
				maxColumn,
				unit,
				artifactId,
				...(artifactId && artifactElidedBytes ? { artifactElidedBytes } : {}),
				...(lines ? { lines } : {}),
				...(lines && recovery?.selectorBase !== undefined ? { selectorBase: recovery.selectorBase } : {}),
				...(lines && recovery?.rawByteCap !== undefined ? { rawByteCap: recovery.rawByteCap } : {}),
			},
		};
		return this;
	}

	/** Add source path info. */
	sourcePath(value: string): this {
		this.#meta.source = { type: "path", value };
		return this;
	}

	/** Add source URL info. */
	sourceUrl(value: string): this {
		this.#meta.source = { type: "url", value };
		return this;
	}

	/** Add internal URL source info (skill://, agent://, local://). */
	sourceInternal(value: string): this {
		this.#meta.source = { type: "internal", value };
		return this;
	}

	/** Mark the output as a bounded page of a file or artifact its source re-reads with line selectors ({@link OutputMeta.pagedSource}). */
	pagedSource(): this {
		this.#meta.pagedSource = true;
		return this;
	}

	/** Add LSP diagnostics. No-op if no messages. */
	diagnostics(summary: string, messages: string[]): this {
		if (messages.length === 0) return this;
		this.#meta.diagnostics = { summary, messages };
		return this;
	}

	/** Record the bash minimizer's rewrite. No-op when the output was not minimized. */
	minimized(value: MinimizedMeta | undefined): this {
		if (value) this.#meta.minimized = value;
		return this;
	}

	/** Get the built OutputMeta, or undefined if empty. */
	get(): OutputMeta | undefined {
		return Object.keys(this.#meta).length > 0 ? this.#meta : undefined;
	}
}

/** Create a new OutputMetaBuilder. */
export function outputMeta(): OutputMetaBuilder {
	return new OutputMetaBuilder();
}

// =============================================================================
// Notice formatting
// =============================================================================

// =============================================================================
// Tool wrapper
// =============================================================================

const noticeAppliedMeta = new WeakMap<OutputMeta, string>();
const noticeAppliedBlocks = new WeakMap<UserContentBlock, string>();

function extractOutputMeta(result: AgentToolResult): OutputMeta | undefined {
	return isRecord(result.details) && isRecord(result.details.meta) ? (result.details.meta as OutputMeta) : undefined;
}

/**
 * Find the index of the text block carrying an already-applied `details.meta`
 * notice, preferring a tracked block over a rebuilt block whose metadata was
 * previously noticed. Returns `-1` when no applied notice survives.
 */
function findAppliedNoticeBlockIndex(result: AgentToolResult): number {
	const meta = extractOutputMeta(result);
	if (!meta) return -1;

	const appliedForMeta = noticeAppliedMeta.get(meta);
	let fallbackIndex = -1;
	for (let i = result.content.length - 1; i >= 0; i--) {
		const item = result.content[i];
		if (item.type !== "text") continue;
		const applied = noticeAppliedBlocks.get(item);
		if (applied && item.text.includes(applied.trim())) return i;
		if (!applied && appliedForMeta && fallbackIndex === -1 && item.text.includes(appliedForMeta.trim()))
			fallbackIndex = i;
	}
	return fallbackIndex;
}

// A wrapper can change the metadata after delegation. Remove the old notice before redaction
// can rewrite it, so the spill and append steps see only the body and the current metadata.
function prepareToolResult(result: AgentToolResult, toolName: string, context?: AgentToolContext): AgentToolResult {
	const index = findAppliedNoticeBlockIndex(result);
	let body = result;
	if (index !== -1) {
		const meta = extractOutputMeta(result);
		const previous = noticeAppliedBlocks.get(result.content[index]) ?? (meta && noticeAppliedMeta.get(meta));
		if (previous && previous !== formatOutputNotice(meta)) body = stripAppliedOutputNotice(result, index, previous);
	}
	const safe = context?.toolSecrets?.transformResult(body, toolName) ?? body;
	if (index !== -1 && body === result && safe !== body) markNoticeApplied(safe, index);
	return safe;
}

/** Carry notice-applied tracking onto the same block index after secret redaction clones a result. */
function markNoticeApplied(result: AgentToolResult, blockIndex: number): void {
	const meta = extractOutputMeta(result);
	if (!meta) return;
	const notice = formatOutputNotice(meta);
	if (!notice) return;
	noticeAppliedMeta.set(meta, notice);
	const block = result.content[blockIndex];
	if (block?.type === "text") noticeAppliedBlocks.set(block, notice);
}

/**
 * Remove an already-applied notice from `targetIndex` before
 * `spillLargeResultToArtifact` measures and saves the body. Handles both
 * trailing notices and notices embedded when an extension appended text after
 * the notice, without touching unrelated content blocks.
 */
function stripAppliedOutputNotice<T extends AgentToolResult>(result: T, targetIndex: number, previous?: string): T {
	const meta = extractOutputMeta(result);
	const target = result.content[targetIndex];
	if (!meta || target?.type !== "text") return result;
	const notice = previous ?? formatOutputNotice(meta);
	if (!notice) return result;

	const trimmedNotice = notice.trim();
	let stripped = previous ? target.text : stripOutputNotice(target.text, meta);
	if (stripped === target.text) {
		const idx = target.text.lastIndexOf(notice);
		if (idx !== -1) {
			stripped = target.text.slice(0, idx) + target.text.slice(idx + notice.length);
		} else {
			const trimmedIdx = target.text.lastIndexOf(trimmedNotice);
			if (trimmedIdx !== -1) {
				stripped = target.text.slice(0, trimmedIdx) + target.text.slice(trimmedIdx + trimmedNotice.length);
			}
		}
	}
	if (stripped === target.text) return result;

	const nextContent = [...result.content];
	if (stripped.length === 0 && target.text.trim() === trimmedNotice) {
		nextContent.splice(targetIndex, 1);
	} else {
		nextContent[targetIndex] = { ...target, text: stripped };
	}
	return { ...result, content: nextContent };
}

async function spillAndApplyOutputNotice(
	result: AgentToolResult,
	toolName: string,
	context: AgentToolContext | undefined,
	onCut?: (kept: boolean[]) => void,
): Promise<AgentToolResult> {
	const noticedIndex = findAppliedNoticeBlockIndex(result);
	const spillInput = noticedIndex !== -1 ? stripAppliedOutputNotice(result, noticedIndex) : result;
	const spilled = await spillLargeResultToArtifact(spillInput, toolName, context, onCut);
	if (noticedIndex !== -1 && spilled === spillInput) return result;
	return applyOutputNotice(spilled);
}

/**
 * Append output notice to tool result content if meta is present and has not
 * already been applied to the surviving content. Preserves `result.details.meta`
 * for downstream transcript renderers and session persistence.
 */
function applyOutputNotice<T extends AgentToolResult>(result: T): T {
	const meta = extractOutputMeta(result);
	if (!meta) return result;

	const notice = formatOutputNotice(meta);
	if (!notice) return result;

	const nextContent = [...result.content];
	let updatedBlock: UserContentBlock | undefined;
	for (let i = nextContent.length - 1; i >= 0; i--) {
		const item = nextContent[i];
		if (item.type === "text") {
			updatedBlock = { ...item, text: item.text + notice };
			nextContent[i] = updatedBlock;
			break;
		}
	}
	if (!updatedBlock) {
		updatedBlock = { type: "text", text: notice.trim() };
		nextContent.push(updatedBlock);
	}

	noticeAppliedMeta.set(meta, notice);
	noticeAppliedBlocks.set(updatedBlock, notice);
	return { ...result, content: nextContent };
}

const kUnwrappedExecute = Symbol("OutputMeta.UnwrappedExecute");

/** Rows of a wrapped tool's result, held until the wrapper knows which of them the agent gets. */
const kPendingRows = Symbol("OutputMeta.PendingRows");
type ResultWithRows = AgentToolResult & { [kPendingRows]?: { store: EditStore; files: readonly OutputRows[] } };

/**
 * Count the rows `tool` returns as seen by the edit guard, once the wrapper has spilled and shaped the result: a row
 * either one hides or shortens stays unseen. Nothing cuts an unwrapped tool's result.
 */
export function creditOutputRows(
	tool: object,
	result: ResultWithRows,
	store: EditStore,
	files: readonly OutputRows[],
): void {
	if (kUnwrappedExecute in tool) result[kPendingRows] = { store, files };
	else recordOutputRows(store, files);
}

/**
 * Which lines of `own` Spotlight's cut of it, `shown`, still holds whole. The cut leaves a marker for every gap, so a
 * run of equal lines grown from one that `own` holds once is the same run, unless it touches another of `own`'s lines:
 * that one is a rewritten line that came to equal a hidden one.
 */
function linesKeptByShaping(own: readonly string[], shown: readonly string[]): boolean[] {
	const index = new Map<string, number>();
	for (const [i, line] of own.entries()) index.set(line, index.has(line) ? -1 : i);
	const kept = own.map(() => false);
	for (const [j, line] of shown.entries()) {
		const i = index.get(line) ?? -1;
		if (i < 0 || kept[i]) continue;
		let up = 0;
		while (up < i && up < j && own[i - up - 1] === shown[j - up - 1]) up++;
		let down = 0;
		while (i + down + 1 < own.length && own[i + down + 1] === shown[j + down + 1]) down++;
		const above = shown[j - up - 1];
		const below = shown[j + down + 1];
		if ((above && index.has(above)) || (below && index.has(below))) continue;
		kept.fill(true, i - up, i + down + 1);
	}
	return kept;
}

// =============================================================================
// Centralized artifact spill for large tool results
// =============================================================================

/** Resolved artifact spill config sourced from the session settings (or schema defaults). */
function getSpillConfig(s: Settings | undefined) {
	const get = (setting: Setting<number>) => (s ? setting.get(s) : setting.default);
	return {
		threshold: get(cfgToolsArtifactSpillThreshold) * 1024,
		tailBytes: get(cfgToolsArtifactTailBytes) * 1024,
		tailLines: get(cfgToolsArtifactTailLines),
		headBytes: get(cfgToolsArtifactHeadBytes) * 1024,
	};
}

/**
 * Resolve the OutputSink inline windows from session settings: the spill
 * threshold and the head/tail windows kept once output exceeds it. Streaming
 * executors (bash/python/ssh/eval) spread these into their sink so their
 * inline result honors the same `tools.artifact*` settings as
 * {@link spillLargeResultToArtifact}, which skips their self-spilled results.
 */
export function resolveOutputSinkWindows(
	s: Settings | undefined,
): Pick<OutputSinkOptions, "spillThreshold" | "headBytes" | "tailBytes" | "tailLines"> {
	const { threshold, headBytes, tailBytes, tailLines } = getSpillConfig(s);
	return { spillThreshold: threshold, headBytes, tailBytes, tailLines };
}

/**
 * Slack on top of the configured spill threshold before the final-defense
 * inline byte cap fires. The OutputSink already bounds inline bodies to the
 * threshold; only notice slop (wall time, exit code, elision marker,
 * `[raw output: local://N.log]` footer) rides above it. The slack keeps the
 * cap a genuine last resort for paths that bypass the sink (e.g. ACP
 * client-bridge terminals) instead of re-truncating — and re-saving — every
 * sink-elided result (a second spill `N+1` while the footer still names
 * `local://N.log`).
 */
const INLINE_CAP_SLACK_BYTES = 2 * 1024;

/**
 * Resolve the spill threshold (bytes) from session settings. Results above it
 * spill to an artifact; `read` caps its line pages at it so a file read pages
 * at a line boundary instead of being middle-elided.
 */
export function resolveArtifactSpillThreshold(s: Settings | undefined): number {
	return getSpillConfig(s).threshold;
}

/**
 * Resolve the `enforceInlineByteCap` budget for streaming tools (bash/ssh)
 * from session settings: the user's spill threshold plus notice slack.
 */
export function resolveInlineByteCapBudget(s: Settings | undefined): number {
	return resolveArtifactSpillThreshold(s) + INLINE_CAP_SLACK_BYTES;
}

/**
 * Resolve the per-line column cap from session settings. Shared by streaming
 * executors (bash/python/ssh/eval via OutputSink) and the `read` tool's
 * line-buffer post-processing, so one setting controls both surfaces.
 */
export function resolveOutputMaxColumns(s: Settings | undefined): number {
	return s ? cfgToolsOutputMaxColumns.get(s) : cfgToolsOutputMaxColumns.default;
}

/**
 * Resolve the OutputSink `artifactMaxBytes` cap (bytes) from session settings
 * (`tools.artifactMaxBytes`, in MB). `0` keeps artifact files unbounded.
 */
export function resolveOutputSinkArtifactMaxBytes(s: Settings | undefined): number {
	const megabytes = s ? cfgToolsArtifactMaxBytes.get(s) : cfgToolsArtifactMaxBytes.default;
	return Math.max(0, Math.floor(megabytes * 1024 * 1024));
}

/**
 * If the tool result text exceeds the spill threshold, save the full output
 * as a session artifact and replace the content with a head+tail (middle
 * elision) view plus an artifact reference. When `tools.artifactHeadBytes`
 * is 0, falls back to tail-only truncation. Skips when the tool already
 * saved its own artifact (e.g. bash/python via OutputSink). A cut reports to
 * `onCut` which lines of the full text it left whole.
 */
async function spillLargeResultToArtifact(
	result: AgentToolResult,
	toolName: string,
	context: AgentToolContext | undefined,
	onCut?: (kept: boolean[]) => void,
): Promise<AgentToolResult> {
	const sessionManager = context?.sessionManager;
	if (!sessionManager) return result;
	const { threshold, tailBytes, tailLines, headBytes } = getSpillConfig(context?.settings);

	// Skip if tool already saved an artifact
	const existingMeta: OutputMeta | undefined = result.details?.meta;
	if (existingMeta?.truncation?.artifactId) return result;

	// A bounded page its source re-reads with `:N-M` is already recoverable. Spilling it
	// would middle-elide a page that already names its exact continuation, or duplicate
	// an artifact's page into another artifact (repeatedly, on subsequent artifact reads).
	if (existingMeta?.pagedSource) return result;

	// Measure total text content. `totalLength` is the UTF-16 length of the "\n"-joined text.
	const textParts: string[] = [];
	let totalLength = -1;
	for (const block of result.content) {
		if (block.type === "text" && block.text) {
			textParts.push(block.text);
			totalLength += block.text.length + 1;
		}
	}
	if (textParts.length === 0) return result;

	// UTF-8 takes 1–3 bytes per UTF-16 code unit (a surrogate pair is 4 bytes for 2 units), so
	// the length alone settles short and long results. In between, per-part byte lengths sum
	// to the joined length: the "\n" joiner keeps lone surrogates from pairing across parts.
	if (totalLength * 3 <= threshold) return result;
	if (totalLength <= threshold) {
		let totalBytes = textParts.length - 1;
		for (const part of textParts) totalBytes += Buffer.byteLength(part, "utf-8");
		if (totalBytes <= threshold) return result;
	}
	const joined = textParts.length === 1 ? textParts[0] : textParts.join("\n");
	// This join can reconstruct a multiline secret split across content blocks.
	const fullText = context?.toolSecrets?.sanitizeText(joined) ?? joined;

	// Save the full output as an artifact so the elided bytes stay recoverable.
	// In a persistent session this hits `Bun.write`, which can throw (disk full,
	// permissions). The spill wraps arbitrary tools (built-in, MCP, extension,
	// RPC-host); a save failure must never convert a successful call into an
	// error, nor re-expose the full (possibly context-blowing) output. Mirror
	// `enforceInlineByteCap`: always truncate past the threshold, and only
	// attach the `local://N.log` recovery link when the save actually succeeded.
	let artifactId: string | undefined;
	// A failed stream capture only left a preview here. Saving that preview
	// would invent a misleading full-output recovery link, not recover the log.
	if (!existingMeta?.artifactError) {
		try {
			artifactId = await sessionManager.saveArtifact(fullText);
		} catch (error) {
			logger.warn("Failed to spill large tool result to artifact", {
				tool: toolName,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	// Truncate: middle elision when a head budget is configured, otherwise tail-only.
	const useMiddle = headBytes > 0;
	const truncated = useMiddle
		? truncateMiddle(fullText, {
				maxBytes: headBytes + tailBytes,
				maxLines: tailLines * 2,
				maxHeadBytes: headBytes,
				maxHeadLines: tailLines,
			})
		: truncateTail(fullText, {
				maxBytes: tailBytes,
				maxLines: tailLines,
			});

	// Replace text blocks with single truncated block, keep non-text media blocks
	const newContent: UserContentBlock[] = [];
	for (const block of result.content) {
		if (block.type !== "text") {
			newContent.push(block);
		}
	}
	newContent.push({ type: "text", text: truncated.content });

	// Build truncation meta
	const outputLines = truncated.outputLines ?? truncated.totalLines;
	const outputBytes = truncated.outputBytes ?? truncated.totalBytes;
	if (onCut) {
		const headOnly = useMiddle && tailLines > 0 && tailBytes <= 0;
		const maxHead = truncated.headLines ?? (headOnly ? outputLines : 0);
		const maxTail = truncated.tailLines ?? (headOnly ? 0 : outputLines);
		const own = fullText.split("\n");
		const cut = truncated.content.split("\n");
		// A byte window can shorten the line on either side of the gap.
		let head = 0;
		while (head < maxHead && own[head] === cut[head]) head++;
		let tail = 0;
		while (tail < maxTail && own.at(-1 - tail) === cut.at(-1 - tail)) tail++;
		onCut(own.map((_, i) => i < head || i >= own.length - tail));
	}
	let truncationMeta: TruncationMeta;
	if (truncated.truncatedBy === "middle") {
		const elidedLines = truncated.elidedLines ?? Math.max(0, truncated.totalLines - outputLines);
		const elidedBytes = truncated.elidedBytes ?? Math.max(0, truncated.totalBytes - outputBytes);
		const keptLines = Math.max(0, outputLines - 1); // -1 for marker line
		const headLines = truncated.headLines ?? Math.ceil(keptLines / 2);
		const tailLineCount = truncated.tailLines ?? keptLines - headLines;
		truncationMeta = {
			direction: "middle",
			truncatedBy: "middle",
			totalLines: truncated.totalLines,
			totalBytes: truncated.totalBytes,
			outputLines,
			outputBytes,
			maxBytes: headBytes + tailBytes,
			...(truncated.totalLines > 1 && !truncated.partialByteWindows
				? {
						headRange: headLines > 0 ? { start: 1, end: headLines } : undefined,
						tailRange:
							tailLineCount > 0
								? { start: truncated.totalLines - tailLineCount + 1, end: truncated.totalLines }
								: undefined,
					}
				: {}),
			elidedLines,
			elidedBytes,
			artifactId,
			nextOffset: existingMeta?.truncation?.nextOffset,
		};
	} else {
		const shownStart = truncated.totalLines - outputLines + 1;
		truncationMeta = {
			direction: "tail",
			truncatedBy: truncated.truncatedBy ?? "bytes",
			totalLines: truncated.totalLines,
			totalBytes: truncated.totalBytes,
			outputLines,
			outputBytes,
			maxBytes: tailBytes,
			shownRange: { start: shownStart, end: truncated.totalLines },
			artifactId,
			nextOffset: existingMeta?.truncation?.nextOffset,
		};
	}

	const newMeta: OutputMeta = { ...existingMeta, truncation: truncationMeta };
	const newDetails = { ...result.details, meta: newMeta };

	// Prune the raw payload only MCP results duplicate into `details.rawContent`.
	// Identify them by the required `serverName` + `mcpToolName` markers (the same
	// signature the MCP renderer uses) so a property-name collision on an
	// SDK/extension tool's intentionally unconstrained details can never trigger
	// this transformation. Everything already stored elsewhere is dropped so
	// `rawContent` cannot re-inflate the on-disk size: text blocks and
	// `resource.text` are captured verbatim by the artifact, and image data
	// survives on the result content (and eval's `images`). Resource URI/MIME/blob
	// metadata has no other home, so it is retained.
	if (
		typeof newDetails.serverName === "string" &&
		typeof newDetails.mcpToolName === "string" &&
		Array.isArray(newDetails.rawContent)
	) {
		const structuredContent: unknown[] = [];
		for (const block of newDetails.rawContent) {
			if (!isRecord(block)) {
				structuredContent.push(block);
				continue;
			}
			// Text and image payloads live in the artifact / result content.
			if (block.type === "text" || block.type === "image") continue;
			// Resource text is folded into the artifact; keep the rest of the resource.
			if (block.type === "resource" && isRecord(block.resource) && "text" in block.resource) {
				const resource = { ...block.resource };
				delete resource.text;
				structuredContent.push({ ...block, resource });
				continue;
			}
			structuredContent.push(block);
		}
		if (structuredContent.length > 0) {
			newDetails.rawContent = structuredContent;
		} else {
			delete newDetails.rawContent;
		}
	}

	return { ...result, content: newContent, details: newDetails };
}

// =============================================================================
// Tool wrapper
// =============================================================================

export async function postProcessToolResult(
	result: AgentToolResult,
	toolName: string,
	context?: AgentToolContext,
): Promise<AgentToolResult> {
	return spillAndApplyOutputNotice(prepareToolResult(result, toolName, context), toolName, context);
}

async function wrappedExecute(
	this: AgentTool & { [kUnwrappedExecute]: AgentToolExecFn },
	toolCallId: string,
	params: any,
	signal?: AbortSignal,
	onUpdate?: AgentToolUpdateCallback,
	context?: AgentToolContext,
): Promise<AgentToolResult> {
	const originalExecute = this[kUnwrappedExecute];

	let own: AgentToolResult;
	let result: AgentToolResult;
	let raw: ResultWithRows;
	let rows: ResultWithRows[typeof kPendingRows];
	let kept: boolean[] | undefined;
	try {
		raw = await originalExecute.call(this, toolCallId, params, signal, onUpdate, context);
		rows = raw[kPendingRows];
		delete raw[kPendingRows];
		own = prepareToolResult(raw, this.name, context);
		// A program parses the result: elision markers and notices would corrupt its payload, so it
		// gets the tool's own result with truncation left structured in `details.meta`.
		if (context?.programmatic) {
			if (rows) recordOutputRows(rows.store, rows.files);
			return own;
		}

		result = await spillAndApplyOutputNotice(own, this.name, context, rows && (lines => (kept = lines)));
	} catch (e) {
		// Re-throw with formatted message so agent-loop sets isError flag
		throw new Error(renderError(e));
	}
	// The Spotlight experiment shapes what the agent's own calls return; calls a tool or script makes stay whole.
	const shape = context?.spotlightShape;
	if (shape && isAgentCall(this, toolCallId, context)) {
		const plain = result;
		result = await shape({
			tool: this.name,
			toolCallId,
			args: context.toolSecrets?.sanitizeArguments(params, this.name) ?? params,
			own,
			result,
			signal,
		});
		if (rows && result.content !== plain.content) {
			kept = linesKeptByShaping(
				joinTextContent(own.content).split("\n"),
				joinTextContent(result.content).split("\n"),
			);
		}
	}
	if (rows) {
		// Redacting a multi-line secret moves the lines below it: none can then be placed.
		if (kept && kept.length !== countNewlines(joinTextContent(raw.content)) + 1) kept = [];
		recordOutputRows(rows.store, rows.files, kept);
	}
	return result;
}

/**
 * Whether call `toolCallId` of `tool` is one the agent made: the loop's batch lists it under this tool's name. Calls
 * dispatched under another tool's call (a tool command inside `bash`) or outside the loop (eval's tool bridge, an
 * advisor) are not.
 */
export function isAgentCall(
	tool: Pick<AgentTool, "name" | "customWireName">,
	toolCallId: string,
	context: AgentToolContext,
): boolean {
	const calls = context.toolCall?.toolCalls;
	if (!calls) return false;
	for (const call of calls) {
		if (call.id === toolCallId) return call.name === tool.name || call.name === tool.customWireName;
	}
	return false;
}

/**
 * Wrap a tool to:
 * 1. Automatically append output notices based on details.meta
 * 2. Handle ToolError rendering
 */
export function wrapToolWithMetaNotice<T extends AgentTool<any, any, any>>(tool: T): T {
	if (kUnwrappedExecute in tool) {
		return tool;
	}

	const originalExecute = tool.execute;

	return Object.defineProperties(tool, {
		[kUnwrappedExecute]: {
			value: originalExecute,
			enumerable: false,
			configurable: true,
		},
		execute: {
			value: wrappedExecute,
			enumerable: false,
			configurable: true,
			writable: true,
		},
	});
}
