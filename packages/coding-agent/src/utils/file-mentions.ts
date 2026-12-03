/**
 * Auto-read file mentions from user prompts.
 *
 * When users reference files with @path syntax (e.g., "@src/foo.ts"),
 * we automatically inject the file contents as a FileMentionMessage
 * so the agent doesn't need to read them manually.
 */
import * as fs from "node:fs/promises";
import path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { EditStore } from "@oh-my-pi/pi-natives";
import { countNewlines, formatAge, formatBytes, isProbablyBinary, readImageMetadata } from "@oh-my-pi/pi-utils";
import { splitMentionNamespace } from "../autocomplete/mentions/parse";
import { normalizeToLF } from "../edit/normalize";
import type { FileMentionMessage } from "../session/messages";
import { splitPathAndSel } from "../tools/details/read";
import {
	formatHashlineHeader,
	formatNumberedLines,
	HL_LINE_BODY_SEP,
	splitAddressableFileLines,
} from "../tools/hashline-format";
import { resolveReadPath, splitPathAndSelPreferringLiteral } from "../tools/path-utils";
import { type ParsedSelector, parseSel, resolveTailSelector } from "../tools/read-selector";
import {
	DEFAULT_MAX_BYTES,
	formatHeadTruncationNotice,
	truncateHead,
	truncateHeadBytes,
} from "../tools/streaming-output";
import { ToolError } from "../tools/tool-errors";
import { formatDimensionNote, resizeImage } from "./image-resize";
import { CONVERTIBLE_EXTENSIONS, convertFileWithMarkit } from "./markit";
import { VideoError, buildVideoContactSheetPng, formatVideoDetails, probeVideo, videoMimeForPath } from "./video";
import { createVideoPreviewImage, isVideoPath } from "./video-preview";

/** Regex to match @filepath patterns in text */
const FILE_MENTION_REGEX = /@(?:"([^"]+)"|'([^']+)'|([^\s@]+))/g;
const LEADING_PUNCTUATION_REGEX = /^[`"'([{<]+/;
const TRAILING_PUNCTUATION_REGEX = /[)\]}>.,;:!?"'`]+$/;
const MENTION_BOUNDARY_REGEX = /[\s([{<"'`]/;
const QUOTED_SELECTOR_TAIL_RE = /^:([^\s]+)/;
const DEFAULT_DIR_LIMIT = 500;

// Avoid OOM when users @mention very large files. Above these limits we skip
// auto-reading and only include the path in the message.
const MAX_AUTO_READ_TEXT_BYTES = 5 * 1024 * 1024; // 5MB
const MAX_AUTO_READ_IMAGE_BYTES = 25 * 1024 * 1024; // 25MB

function isMentionBoundary(text: string, index: number): boolean {
	if (index === 0) return true;
	return MENTION_BOUNDARY_REGEX.test(text[index - 1]);
}

async function resolveMentionPath(
	filePath: string,
	cwd: string,
): Promise<{ resolvedPath: string; absolutePath: string } | null> {
	// Exact resolution only. The TUI @-selector inserts the real, complete path, so a
	// mention that does not resolve to an existing file or directory is prose, not a file
	// reference. Fuzzy/prefix guessing here previously dragged in unrelated same-named
	// files; that disambiguation belongs to the selector's display, not post-send.
	// Resolution itself can throw (an internal-scheme URL such as `@local://x` is not a
	// filesystem path), so it stays inside the try: an unresolvable mention is prose too.
	try {
		const absolutePath = await resolveReadPath(filePath, cwd);
		await Bun.file(absolutePath).stat();
		return { resolvedPath: filePath, absolutePath };
	} catch {
		return null;
	}
}

/** A mention selector that picks lines: ranges, a `-N` tail, or a list mixing both. */
type LineSelector = Extract<ParsedSelector, { kind: "lines" | "tail" }>;

interface ResolvedMention {
	/** The mention as typed, selector included; labels the injected file. */
	displayPath: string;
	/** The mention path without its selector; names the file in the hashline header. */
	filePath: string;
	absolutePath: string;
	/** Line selection; `undefined` injects the whole file. */
	selector: LineSelector | undefined;
}

/**
 * Parse a mention selector with the read tool's grammar (`15` is that one line, `15-` runs to EOF).
 * Returns `undefined` without a selector, and `null` for malformed bounds (`:0`, `:3-1`) or display-only
 * selectors (`raw`, `conflicts`, `img`), so the mention degrades to prose instead of aborting the prompt.
 */
function parseMentionSelector(sel: string | undefined): LineSelector | undefined | null {
	if (!sel) return undefined;
	try {
		const parsed = parseSel(sel);
		return (parsed.kind === "lines" || parsed.kind === "tail") && !parsed.raw ? parsed : null;
	} catch (error) {
		if (error instanceof ToolError) return null;
		throw error;
	}
}

async function resolveMention(mention: string, cwd: string): Promise<ResolvedMention | null> {
	const split = await splitPathAndSelPreferringLiteral(mention, cwd);
	const resolved = await resolveMentionPath(split.path, cwd);
	if (!resolved) return null;
	const selector = parseMentionSelector(split.sel);
	if (selector === null) return null;
	return { displayPath: mention, filePath: split.path, absolutePath: resolved.absolutePath, selector };
}

interface TextOutput {
	/** Source text shown: the head of the file, or a byte prefix of line 1 when `firstLineCut`. */
	body: string;
	/** Truncation notice appended after `body`; never source text, so never numbered. */
	notice: string;
	lineCount: number;
	/** Line 1 alone exceeds the byte cap: `body` is a partial line with no whole row to anchor. */
	firstLineCut: boolean;
	/** Whole lines in `body` (1..N) when the file was head-truncated; undefined when every line is shown. */
	shownLines?: number;
}

/** Position of `textContent` in its file, for truncation notices of a line selection. */
interface TextView {
	startLine: number;
	totalFileLines: number;
}

function buildTextOutput(textContent: string, view?: TextView): TextOutput {
	const allLines = textContent.split("\n");
	const totalFileLines = view?.totalFileLines ?? allLines.length;
	const startLine = view?.startLine ?? 1;
	const truncation = truncateHead(textContent);

	if (truncation.firstLineExceedsLimit) {
		const firstLine = allLines[0] ?? "";
		const firstLineBytes = Buffer.byteLength(firstLine, "utf-8");
		const snippet = truncateHeadBytes(firstLine, DEFAULT_MAX_BYTES);
		const notice =
			snippet.text.length > 0
				? `\n\n[Line ${startLine} is ${formatBytes(firstLineBytes)}, exceeds ${formatBytes(
						DEFAULT_MAX_BYTES,
					)} limit. Showing first ${formatBytes(snippet.bytes)} of the line.]`
				: `[Line ${startLine} is ${formatBytes(firstLineBytes)}, exceeds ${formatBytes(
						DEFAULT_MAX_BYTES,
					)} limit. Unable to display a valid UTF-8 snippet.]`;
		return { body: snippet.text, notice, lineCount: totalFileLines, firstLineCut: true };
	}

	return {
		body: truncation.content,
		notice: formatHeadTruncationNotice(truncation, { startLine, totalFileLines }),
		lineCount: totalFileLines,
		firstLineCut: false,
		shownLines: truncation.truncated ? countNewlines(truncation.content) + 1 : undefined,
	};
}

interface MentionText {
	output: string;
	lineCount: number;
}

/**
 * Render the selected lines numbered with their file positions, or `null` when the selection is past EOF.
 * Hashline mode uses the edit anchor separator and records exactly the whole rows shown, so the patcher's
 * unseen-line guard still rejects anchors on hidden lines; plain mode keeps `|` so content colons stay unambiguous.
 */
function buildSelectionOutput(
	normalized: string,
	mention: ResolvedMention,
	selector: LineSelector,
	snapshotStore: EditStore | undefined,
): MentionText | null {
	const lines = splitAddressableFileLines(normalized);
	const pinned = resolveTailSelector(selector, lines.length);
	if (pinned.kind !== "lines") return null;
	const lineNumbers = pinned.ranges.flatMap(range => {
		const endLine = Math.min(range.endLine ?? lines.length, lines.length);
		return Array.from({ length: Math.max(0, endLine - range.startLine + 1) }, (_, i) => range.startLine + i);
	});
	if (lineNumbers.length === 0) return null;
	const separator = snapshotStore ? HL_LINE_BODY_SEP : "|";
	const text = lineNumbers.map(lineNumber => `${lineNumber}${separator}${lines[lineNumber - 1]}`).join("\n");
	const view = { startLine: lineNumbers[0], totalFileLines: lines.length };
	const { body, notice, firstLineCut, shownLines } = buildTextOutput(text, view);
	const lineCount = lineNumbers.length;
	if (!snapshotStore || firstLineCut) return { output: body + notice, lineCount };
	const seenLines = lineNumbers.slice(0, shownLines ?? lineCount);
	const tag = snapshotStore.recordSnapshot(mention.absolutePath, normalized, seenLines);
	return { output: `${formatHashlineHeader(mention.filePath, tag)}\n${body}${notice}`, lineCount };
}

async function buildDirectoryListing(absolutePath: string): Promise<{ output: string; lineCount: number }> {
	let entries: string[];
	try {
		entries = await Array.fromAsync(new Bun.Glob("*").scan({ cwd: absolutePath, dot: true, onlyFiles: false }));
	} catch {
		return { output: "(empty directory)", lineCount: 1 };
	}

	entries.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));

	const results: string[] = [];
	let entryLimitReached = false;

	for (const entry of entries) {
		if (results.length >= DEFAULT_DIR_LIMIT) {
			entryLimitReached = true;
			break;
		}

		const fullPath = path.join(absolutePath, entry);
		let suffix = "";
		let age = "";

		try {
			const stat = await Bun.file(fullPath).stat();
			if (stat.isDirectory()) {
				suffix = "/";
			}
			const ageSeconds = Math.floor((Date.now() - stat.mtimeMs) / 1000);
			age = formatAge(ageSeconds);
		} catch {
			continue;
		}

		const line = age ? `${entry}${suffix} (${age})` : `${entry}${suffix}`;
		results.push(line);
	}

	if (results.length === 0) {
		return { output: "(empty directory)", lineCount: 1 };
	}

	const rawOutput = results.join("\n");
	const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
	let output = truncation.content;

	const notices: string[] = [];
	if (entryLimitReached) {
		notices.push(`${DEFAULT_DIR_LIMIT} entries limit reached. Use limit=${DEFAULT_DIR_LIMIT * 2} for more`);
	}
	if (truncation.truncated) {
		notices.push(`${formatBytes(DEFAULT_MAX_BYTES)} limit reached`);
	}
	if (notices.length > 0) {
		output += `\n\n[${notices.join(". ")}]`;
	}

	return { output, lineCount: output.split("\n").length };
}

/** Extract all @filepath mentions from text */
export function extractFileMentions(text: string): string[] {
	const mentions = new Set<string>();

	for (const match of text.matchAll(FILE_MENTION_REGEX)) {
		const index = match.index ?? 0;
		if (!isMentionBoundary(text, index)) continue;

		const rawPath = match[1] ?? match[2] ?? match[3];
		if (!rawPath) continue;

		const quoted = match[1] !== undefined || match[2] !== undefined;
		const body = quoted ? rawPath.trim() : rawPath.replace(LEADING_PUNCTUATION_REGEX, "");
		// Check before stripping trailing punctuation, which would turn a bare `@s:` into `@s`.
		if (splitMentionNamespace(body).namespace === "s") continue;
		const cleaned = quoted
			? withQuotedSelector(body, text, match)
			: body.replace(TRAILING_PUNCTUATION_REGEX, "").trim();
		if (cleaned) mentions.add(cleaned);
	}

	return [...mentions];
}

/**
 * The regex stops a quoted mention at its closing quote, so a typed selector (`@"My Folder/app.ts":10-20`)
 * lands outside the capture; recover an immediately following tail the read tool's splitter peels off whole.
 */
function withQuotedSelector(cleaned: string, text: string, match: RegExpMatchArray): string {
	if (!cleaned) return cleaned;
	const tail = QUOTED_SELECTOR_TAIL_RE.exec(text.slice((match.index ?? 0) + match[0].length));
	const sel = tail?.[1].replace(TRAILING_PUNCTUATION_REGEX, "");
	if (!sel) return cleaned;
	const withSel = `${cleaned}:${sel}`;
	return splitPathAndSel(withSel).sel === sel ? withSel : cleaned;
}

/**
 * Generate a FileMentionMessage containing the contents of mentioned files.
 * Returns empty array if no files could be read.
 */
export interface FileMentionOptions {
	autoResizeImages?: boolean;
	useHashLines?: boolean;
	snapshotStore?: EditStore;
	signal?: AbortSignal;
}

export async function generateFileMentionMessages(
	filePaths: string[],
	cwd: string,
	options?: FileMentionOptions,
): Promise<FileMentionMessage[]> {
	if (filePaths.length === 0) return [];

	const autoResizeImages = options?.autoResizeImages ?? true;

	const files: FileMentionMessage["files"] = [];

	for (const filePath of filePaths) {
		if (options?.signal?.aborted) return [];
		const resolved = await resolveMention(filePath, cwd);
		if (!resolved) {
			continue;
		}
		const { displayPath: resolvedPath, absolutePath, selector } = resolved;
		try {
			const stat = await Bun.file(absolutePath).stat();
			// Line selectors on a directory are a no-op: listings have no lines to select.
			if (stat.isDirectory() && selector) continue;
			if (stat.isDirectory()) {
				const { output, lineCount } = await buildDirectoryListing(absolutePath);
				files.push({ path: resolvedPath, content: output, lineCount });
				continue;
			}

			const imageMetadata = await readImageMetadata(absolutePath);
			const mimeType = imageMetadata?.mimeType;
			if (mimeType) {
				if (stat.size > MAX_AUTO_READ_IMAGE_BYTES) {
					files.push({
						path: resolvedPath,
						content: `(skipped auto-read: too large, ${formatBytes(stat.size)})`,
						byteSize: stat.size,
						skippedReason: "tooLarge",
					});
					continue;
				}
				const buffer = await fs.readFile(absolutePath);
				if (buffer.length === 0) {
					continue;
				}

				const base64Content = buffer.toBase64();
				let image: ImageContent = { type: "image", mimeType, data: base64Content };
				let dimensionNote: string | undefined;

				if (autoResizeImages) {
					try {
						const resized = await resizeImage({ type: "image", data: base64Content, mimeType });
						dimensionNote = formatDimensionNote(resized);
						image = {
							type: "image",
							mimeType: resized.mimeType,
							data: resized.data,
						};
					} catch {
						image = { type: "image", mimeType, data: base64Content };
					}
				}

				files.push({ path: resolvedPath, content: dimensionNote ?? "", image });
				continue;
			}

			if (isVideoPath(absolutePath)) {
				try {
					const meta = await probeVideo(absolutePath);
					const sheet = await buildVideoContactSheetPng(absolutePath, meta);
					let image: ImageContent = { type: "image", data: sheet.png.data, mimeType: sheet.png.mimeType };
					let dimensionNote: string | undefined;
					if (autoResizeImages) {
						try {
							const resized = await resizeImage(image);
							dimensionNote = formatDimensionNote(resized);
							image = { type: "image", mimeType: resized.mimeType, data: resized.data };
						} catch {
							// Keep the extracted sheet when resize fails.
						}
					}
					const details = formatVideoDetails(resolvedPath, meta, stat.size, videoMimeForPath(absolutePath));
					files.push({
						path: resolvedPath,
						content: `${details}\nPreview grid: ${sheet.thumbs} frames (${sheet.cols}x${sheet.rows})${dimensionNote ? `\n${dimensionNote}` : ""}`,
						image: createVideoPreviewImage(image, absolutePath),
					});
				} catch (error) {
					const reason = error instanceof VideoError ? error.message : "video preview failed";
					files.push({
						path: resolvedPath,
						content: `(skipped auto-read: ${reason})`,
						byteSize: stat.size,
						skippedReason: "binary",
					});
				}
				continue;
			}

			if (stat.size > MAX_AUTO_READ_TEXT_BYTES) {
				files.push({
					path: resolvedPath,
					content: `(skipped auto-read: too large, ${formatBytes(stat.size)})`,
					byteSize: stat.size,
					skippedReason: "tooLarge",
				});
				continue;
			}
			const ext = path.extname(absolutePath).toLowerCase();
			if (CONVERTIBLE_EXTENSIONS.has(ext)) {
				const result = await convertFileWithMarkit(absolutePath, options?.signal);
				if (options?.signal?.aborted) {
					return [];
				}
				if (result.ok && result.content.trim().length > 0) {
					const { body, notice, lineCount } = buildTextOutput(result.content);
					files.push({ path: resolvedPath, content: body + notice, lineCount });
				} else {
					const reason = result.error || `cannot read ${ext} file`;
					files.push({
						path: resolvedPath,
						content: `(skipped auto-read: ${reason})`,
						byteSize: stat.size,
						skippedReason: "binary",
					});
				}
				continue;
			}
			if (await isProbablyBinary(absolutePath)) {
				files.push({
					path: resolvedPath,
					content: `(skipped auto-read: binary file, ${formatBytes(stat.size)})`,
					byteSize: stat.size,
					skippedReason: "binary",
				});
				continue;
			}

			const content = await Bun.file(absolutePath).text();
			const snapshotStore = options?.useHashLines ? options.snapshotStore : undefined;
			const normalized = snapshotStore ? normalizeToLF(content) : content;
			const selection = selector && buildSelectionOutput(normalized, resolved, selector, snapshotStore);
			if (selection) {
				files.push({ path: resolvedPath, content: selection.output, lineCount: selection.lineCount });
				continue;
			}
			// A selection past EOF injects nothing rather than the whole file.
			if (selector) continue;
			const displayText = snapshotStore ? splitAddressableFileLines(normalized).join("\n") : normalized;
			const { body, notice, lineCount, firstLineCut, shownLines } = buildTextOutput(displayText);
			let output = body + notice;
			// A cut line 1 has no whole row to anchor, so it gets no tag (as `read` emits no
			// editable row for it). A head-truncated view records only the rows it shows, so
			// the hashline guard refuses anchors past them.
			if (snapshotStore && !firstLineCut) {
				const seenLines =
					shownLines === undefined ? undefined : Array.from({ length: shownLines }, (_, i) => i + 1);
				const tag = snapshotStore.recordSnapshot(absolutePath, normalized, seenLines);
				output = `${formatHashlineHeader(resolvedPath, tag)}\n${formatNumberedLines(body)}${notice}`;
			}
			files.push({ path: resolvedPath, content: output, lineCount });
		} catch {
			if (options?.signal?.aborted) return [];
			// File doesn't exist or isn't readable - skip silently
		}
	}

	if (options?.signal?.aborted || files.length === 0) return [];

	const message: FileMentionMessage = {
		role: "fileMention",
		files,
		timestamp: Date.now(),
	};

	return [message];
}
