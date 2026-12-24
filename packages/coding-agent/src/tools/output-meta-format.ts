import { formatBytes, spillUrl } from "@oh-my-pi/pi-utils";
import { formatGroupedFiles } from "./grouped-file-output";
import type { OutputArtifactError } from "./streaming-output";

type LineRange = { start: number; end: number };

/** Truncation metadata for the output notice. */
export interface TruncationMeta {
	direction: "head" | "tail" | "middle";
	truncatedBy: "lines" | "bytes" | "middle";
	totalLines: number;
	totalBytes: number;
	outputLines: number;
	outputBytes: number;
	maxBytes?: number;
	/** Line range shown (1-indexed, inclusive). Omitted for middle elision. */
	shownRange?: LineRange;
	/** Head/tail line ranges shown when direction === "middle". */
	headRange?: LineRange;
	tailRange?: LineRange;
	elidedBytes?: number;
	elidedLines?: number;
	/** Artifact ID if full output was saved */
	artifactId?: string;
	/** Bytes the artifact cap dropped from the saved file's middle; the artifact is then a head/tail sample. */
	artifactElidedBytes?: number;
	/** Next offset for pagination (head truncation only) */
	nextOffset?: number;
	/** The single shown line is a byte-capped preview of one oversized line; renders a "partial" notice. */
	partialLine?: boolean;
}

/** Source resolution info for the output; `report` is a complete aggregate whose entries may hold incomplete captures. */
export type SourceMeta = { type: "path" | "url" | "internal" | "report"; value: string };

/** Limit-specific notices. */
export interface LimitsMeta {
	matchLimit?: { reached: number; suggestion: number };
	/** `suggestion` is omitted at the tool's hard cap; `requested` is a caller limit clamped down to `reached`. */
	resultLimit?: { reached: number; suggestion?: number; requested?: number };
	headLimit?: { reached: number; suggestion: number };
	/**
	 * `unit` is absent in sessions persisted before it was recorded. `lines` spans the cut lines;
	 * `selectorBase` is what a `:raw:<line>-<line>` selector reads one whole from (else the spill).
	 */
	columnTruncated?: {
		maxColumn: number;
		unit?: "bytes" | "chars";
		artifactId?: string;
		artifactElidedBytes?: number;
		lines?: { first: number; last: number };
		selectorBase?: string;
		/** The first cut line exceeds what one `:raw` read returns; that read stops at this many bytes. */
		rawByteCap?: number;
	};
}

/** The bash minimizer rewrote this output (`filter` label, raw vs minimized bytes); `artifactId` holds the raw capture. */
export interface MinimizedMeta {
	filter: string;
	inputBytes: number;
	outputBytes: number;
	artifactId: string;
}

/** Structured metadata for tool outputs. */
export interface OutputMeta {
	truncation?: TruncationMeta;
	/** Capture failure of this output itself; aggregate reports keep source failures on their entries. */
	artifactError?: OutputArtifactError;
	source?: SourceMeta;
	/** The output is a bounded page its `source` re-reads with line selectors; spill-to-artifact skips it. */
	pagedSource?: true;
	/** LSP diagnostic info (for edit/write tools). */
	diagnostics?: { summary: string; messages: string[] };
	limits?: LimitsMeta;
	minimized?: MinimizedMeta;
}

// Split on the first `:digits:digits` boundary to separate path from the rest.
const DIAG_PATH_RE = /^(.+?):(\d+:\d+\s+.*)$/;

/**
 * Group `path:line:col [sev] msg` diagnostics into a prefix-folded directory/file tree
 * (see `formatGroupedFiles`); non-matching messages are appended ungrouped at the end.
 */
export function formatGroupedDiagnosticMessages(messages: string[]): string {
	const byFile = new Map<string, string[]>();
	const ungrouped: string[] = [];
	for (const msg of messages) {
		const match = DIAG_PATH_RE.exec(msg);
		if (!match) {
			ungrouped.push(msg);
			continue;
		}
		const filePath = match[1].replace(/\\/g, "/");
		const diagnostics = byFile.get(filePath);
		if (diagnostics) diagnostics.push(`  ${match[2]}`);
		else byFile.set(filePath, [`  ${match[2]}`]);
	}
	if (byFile.size === 0) return ungrouped.join("\n");
	const lines = formatGroupedFiles([...byFile.keys()], filePath => ({ modelLines: byFile.get(filePath) ?? [] })).model;
	if (ungrouped.length > 0) lines.push("", ...ungrouped);
	return lines.join("\n");
}

/** Format a recoverable output artifact link; a size-capped artifact is labeled as its head/tail sample. */
export function formatFullOutputReference(artifactId: string, artifactElidedBytes?: number): string {
	if (artifactElidedBytes !== undefined && artifactElidedBytes > 0) {
		return `Read ${spillUrl(artifactId)} for a head/tail sample of the output; ${formatBytes(artifactElidedBytes)} from its middle was not saved`;
	}
	return `Read ${spillUrl(artifactId)} for full output`;
}

const EXPIRED_OUTPUT = "[Output expired: omp gc removed this old subagent tool output and kept only its end";

/** The text block `omp gc --subagent-output` puts before the kept end of a result; `logs` name its saved output. */
export function formatExpiredOutputNotice(logs: readonly string[]): string {
	return `${EXPIRED_OUTPUT}${logs.length > 0 ? `. Logs it referred to: ${logs.join(", ")}` : ""}]`;
}

/** Whether a result's `content` starts with {@link formatExpiredOutputNotice} as a block of its own, then the kept end. */
export function isExpiredOutput([notice, end]: readonly { type: string; text?: string }[]): boolean {
	const text = notice?.type === "text" ? notice.text : undefined;
	return end?.type === "text" && !!text?.startsWith(EXPIRED_OUTPUT) && text.endsWith("]") && !text.includes("\n");
}

/** Strip the last literal notice or a matching final line; optionally preserve surrounding whitespace. */
export function stripTrailingNotice(
	text: string,
	notice: string | ((line: string) => boolean),
	trimResult = true,
): string {
	let start: number;
	let end: number;
	if (typeof notice === "string") {
		start = text.lastIndexOf(notice);
		if (start === -1) return text;
		end = start + notice.length;
	} else {
		const trimmed = text.trimEnd();
		start = trimmed.lastIndexOf("\n") + 1;
		if (!notice(trimmed.slice(start))) return text;
		end = text.length;
	}
	if (trimResult && text[start - 1] === "\n") start -= 1;
	if (trimResult && text[end] === "\n") end += 1;
	const stripped = text.slice(0, start) + text.slice(end);
	return trimResult ? stripped.trimEnd() : stripped;
}

/** The `:raw` read selector: bare spill reads are paged and column-capped like any read. */
export const RAW_SELECTOR = ":raw";

/** The footer naming the spill that holds the raw output a tool result was cut from, with the `:raw` selector for verbatim reads. */
export function formatRawOutputNotice(artifactId: string): string {
	return `[raw output: ${spillUrl(artifactId)}${RAW_SELECTOR}]`;
}

const COLUMN_TRUNCATION_CLAUSE = "Some lines truncated to ";

/**
 * Match a bracketed notice whose column-cap clause follows `prefix`. The cap prints as JavaScript prints
 * a finite number (the setting takes any, `768.5` included), then its unit and a `. ` suffix or the bracket.
 */
const columnTruncationPattern = (prefix: string): RegExp =>
	new RegExp(
		String.raw`^\[${prefix}${COLUMN_TRUNCATION_CLAUSE}-?\d+(?:\.\d+)?(?:e[+-]\d+)? (?:chars|bytes)(?:\. .*)?\]$`,
		"u",
	);

const COLUMN_TRUNCATION_NOTICE = columnTruncationPattern("");
const COLUMN_TRUNCATION_IN_NOTICE = columnTruncationPattern(String.raw`(?:.*\. )?`);

/** Whether `line` is the column-cap notice {@link formatOutputNotice} emits (`[Some lines truncated to 768 chars…]`). */
export function isColumnTruncationNotice(line: string): boolean {
	return COLUMN_TRUNCATION_NOTICE.test(line.trim());
}

/** Whether the bracketed notice `line` carries the column-cap clause, alone or after other joined parts. */
export function hasColumnTruncationClause(line: string): boolean {
	return COLUMN_TRUNCATION_IN_NOTICE.test(line.trim());
}

/** Remove a trailing generated output notice when metadata is unavailable. */
export function stripGeneratedOutputNotice(text: string): string {
	return stripTrailingNotice(text, line => {
		if (!line.startsWith("[") || !line.endsWith("]")) return false;
		const body = line.slice(1, -1);
		return (
			body.startsWith("Showing ") ||
			/^\d+ matches limit reached\. Use limit=\d+ for more/u.test(body) ||
			/^\d+ results limit reached(?: \(limit=\d+ clamped to the max of \d+\))?(?:\.|$)/u.test(body) ||
			isColumnTruncationNotice(line)
		);
	});
}

/** Format truncation ranges and recovery hints. */
export function formatTruncationMetaNotice(truncation: TruncationMeta, source?: SourceMeta): string {
	const { totalLines, outputLines, outputBytes, totalBytes, shownRange } = truncation;
	let notice: string;
	if (truncation.direction === "middle") {
		const { headRange: head, tailRange: tail } = truncation;
		const elidedBytes = truncation.elidedBytes ?? Math.max(0, totalBytes - outputBytes);
		const elidedLines = truncation.elidedLines ?? Math.max(0, totalLines - outputLines);
		if (head && tail) {
			notice = `Showing lines ${head.start}-${head.end} and ${tail.start}-${tail.end} of ${totalLines}; ${elidedLines.toLocaleString()} middle line${elidedLines === 1 ? "" : "s"} (${formatBytes(elidedBytes)}) elided`;
		} else if (elidedBytes > 0) {
			notice = `Showing head and tail bytes of ${totalLines.toLocaleString()} line${totalLines === 1 ? "" : "s"}; ${formatBytes(elidedBytes)} elided`;
		} else {
			notice = `Showing ${Math.min(outputLines, totalLines)} of ${totalLines} lines; middle elided`;
		}
	} else if (truncation.partialLine) {
		notice = `Showing line ${shownRange?.start ?? 1} (partial, ${formatBytes(outputBytes)} of ${formatBytes(totalBytes)}) of ${totalLines}`;
	} else {
		notice =
			shownRange && shownRange.end >= shownRange.start
				? `Showing lines ${shownRange.start}-${shownRange.end} of ${totalLines}`
				: `Showing ${outputLines} of ${totalLines} lines`;
		if (truncation.truncatedBy === "bytes") notice += ` (${formatBytes(truncation.maxBytes ?? outputBytes)} limit)`;
	}
	// A partial-line preview has no continuation offset.
	if (truncation.nextOffset != null && (truncation.direction === "middle" || !truncation.partialLine)) {
		notice += `. Use :${truncation.nextOffset}- to continue`;
	}
	if (truncation.artifactId != null) {
		notice +=
			source?.type === "report"
				? `. Read ${spillUrl(truncation.artifactId)} for full report (${source.value})`
				: `. ${formatFullOutputReference(truncation.artifactId, truncation.artifactElidedBytes)}`;
	}
	return notice;
}

/** Describe an incomplete artifact capture. */
export function formatArtifactErrorNotice(error: OutputArtifactError): string {
	return `Full output was not saved completely (artifact ${error} failed)`;
}

function formatLimitNotice(reached: number, noun: string, suggestion: number | undefined, clamp = ""): string {
	const advice = suggestion === undefined ? "" : `. Use limit=${suggestion} for more`;
	return `${reached} ${noun} limit reached${clamp}${advice}`;
}

/** Format notices from OutputMeta for LLM consumption; empty when none apply. */
export function formatOutputNotice(meta: OutputMeta | undefined): string {
	if (!meta) return "";
	const parts: string[] = [];
	if (meta.truncation) parts.push(formatTruncationMetaNotice(meta.truncation, meta.source));
	if (meta.artifactError) parts.push(formatArtifactErrorNotice(meta.artifactError));

	const { matchLimit, resultLimit, headLimit, columnTruncated: c }: LimitsMeta = meta.limits ?? {};
	if (matchLimit) parts.push(formatLimitNotice(matchLimit.reached, "matches", matchLimit.suggestion));
	if (resultLimit) {
		// At the hard cap, "Use limit=" would name a value that gets clamped right back (#13263).
		const { reached, requested } = resultLimit;
		const clamp = requested === undefined ? "" : ` (limit=${requested} clamped to the max of ${reached})`;
		parts.push(formatLimitNotice(reached, "results", resultLimit.suggestion, clamp));
	}
	if (headLimit) parts.push(formatLimitNotice(headLimit.reached, "results", headLimit.suggestion));
	if (c) {
		// Legacy sessions lack `unit` and always read "chars"; anything else breaks stripOutputNotice on resume.
		let columnNotice = `${COLUMN_TRUNCATION_CLAUSE}${c.maxColumn} ${c.unit ?? "chars"}`;
		// An artifact cut to a head/tail sample renumbers its lines, so only a complete one names a line.
		const selectorBase =
			c.selectorBase ?? (c.artifactId != null && !c.artifactElidedBytes ? spillUrl(c.artifactId) : undefined);
		if (c.lines && selectorBase !== undefined) {
			// One line per selector: a span of cut lines can exceed what one read returns.
			const { first, last } = c.lines;
			const cap = c.rawByteCap === undefined ? "whole" : `uncut, byte-capped at ${formatBytes(c.rawByteCap)}`;
			columnNotice += `. Use ${selectorBase}:raw:${first}-${first} to read line ${first} ${cap}`;
			if (last > first) columnNotice += `; cut lines run to line ${last}, each read the same way`;
		} else if (c.artifactId != null) {
			columnNotice += `. ${formatFullOutputReference(c.artifactId, c.artifactElidedBytes)}`;
		}
		parts.push(columnNotice);
	}

	const notice = parts.length ? `\n\n[${parts.join(". ")}]` : "";
	const d = meta.diagnostics;
	if (!d || d.messages.length === 0) return notice;
	return `${notice}\n\nLSP Diagnostics (${d.summary}):\n${formatGroupedDiagnosticMessages(d.messages)}`;
}

/**
 * Strip the trailing notice {@link formatOutputNotice} bakes into the LLM-facing body, so TUI renderers
 * that print their own styled warning don't show it twice. Returns `text` unchanged when absent.
 */
export function stripOutputNotice(text: string, meta: OutputMeta | undefined): string {
	const notice = formatOutputNotice(meta).trimEnd();
	if (!notice) return text;
	// Match regardless of trailing whitespace on either side (callers trim, diagnostics/OutputSink pad).
	const trimmedText = text.trimEnd();
	return trimmedText.endsWith(notice) ? stripTrailingNotice(trimmedText, notice, false) : text;
}
