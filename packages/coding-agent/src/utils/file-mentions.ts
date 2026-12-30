/**
 * Auto-read file mentions from user prompts.
 *
 * When users reference files with @path syntax (e.g., "@src/foo.ts"),
 * we automatically inject the file contents as a FileMentionMessage
 * so the agent doesn't need to read them manually.
 */
import * as fs from "node:fs/promises";
import path from "node:path";
import type { Api, ImageContent, Model } from "@oh-my-pi/pi-ai";
import { AudioError, formatAudioDetails, prepareAudioContent } from "./audio";
import { audioMimeForPath, isAudioPath } from "./audio-preview";
import type { EditStore } from "@oh-my-pi/pi-natives";
import { countNewlines, formatAge, formatBytes, isProbablyBinary, readImageMetadata } from "@oh-my-pi/pi-utils";
import { splitMentionNamespace } from "../autocomplete/mentions/parse";
import { normalizeToLF } from "../edit/normalize";
import type { FileMentionMessage } from "../session/messages";
import { formatHashlineHeader, formatNumberedLines, splitAddressableFileLines } from "../tools/hashline-format";
import { resolveReadPath } from "../tools/path-utils";
import {
	DEFAULT_MAX_BYTES,
	formatHeadTruncationNotice,
	truncateHead,
	truncateHeadBytes,
} from "../tools/streaming-output";
import { formatDimensionNote, resizeImage } from "./image-resize";
import { CONVERTIBLE_EXTENSIONS, convertFileWithMarkit } from "./markit";
import { VideoError, buildVideoContactSheetPng, formatVideoDetails, probeVideo, videoMimeForPath } from "./video";
import { createVideoPreviewImage, isVideoPath } from "./video-preview";

/** Regex to match @filepath patterns in text */
const FILE_MENTION_REGEX = /@(?:"([^"]+)"|'([^']+)'|([^\s@]+))/g;
const LEADING_PUNCTUATION_REGEX = /^[`"'([{<]+/;
const TRAILING_PUNCTUATION_REGEX = /[)\]}>.,;:!?"'`]+$/;
const MENTION_BOUNDARY_REGEX = /[\s([{<"'`]/;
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

function buildTextOutput(textContent: string): TextOutput {
	const allLines = textContent.split("\n");
	const totalFileLines = allLines.length;
	const truncation = truncateHead(textContent);

	if (truncation.firstLineExceedsLimit) {
		const firstLine = allLines[0] ?? "";
		const firstLineBytes = Buffer.byteLength(firstLine, "utf-8");
		const snippet = truncateHeadBytes(firstLine, DEFAULT_MAX_BYTES);
		const notice =
			snippet.text.length > 0
				? `\n\n[Line 1 is ${formatBytes(firstLineBytes)}, exceeds ${formatBytes(
						DEFAULT_MAX_BYTES,
					)} limit. Showing first ${formatBytes(snippet.bytes)} of the line.]`
				: `[Line 1 is ${formatBytes(firstLineBytes)}, exceeds ${formatBytes(
						DEFAULT_MAX_BYTES,
					)} limit. Unable to display a valid UTF-8 snippet.]`;
		return { body: snippet.text, notice, lineCount: totalFileLines, firstLineCut: true };
	}

	return {
		body: truncation.content,
		notice: formatHeadTruncationNotice(truncation, { startLine: 1, totalFileLines }),
		lineCount: totalFileLines,
		firstLineCut: false,
		shownLines: truncation.truncated ? countNewlines(truncation.content) + 1 : undefined,
	};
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
		const cleaned = quoted ? body : body.replace(TRAILING_PUNCTUATION_REGEX, "").trim();
		if (cleaned) mentions.add(cleaned);
	}

	return [...mentions];
}

/**
 * Generate a FileMentionMessage containing the contents of mentioned files.
 * Returns empty array if no files could be read.
 */
export interface FileMentionOptions {
	autoResizeImages?: boolean;
	useHashLines?: boolean;
	snapshotStore?: EditStore;
	keepMediaFile?: (
		absolutePath: string,
		kind: "video" | "audio",
	) => Promise<{ url: string; filePath: string } | undefined>;
	/** Told why a mentioned recording or video was not attached; the model reads it in the file's place. */
	onMediaSkipped?: (message: string) => void;
	/** Model the mentions are for, whose limits decide which recordings fit. */
	model?: Model<Api>;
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
		const resolved = await resolveMentionPath(filePath, cwd);
		if (!resolved) {
			continue;
		}
		const { resolvedPath, absolutePath } = resolved;
		try {
			const stat = await Bun.file(absolutePath).stat();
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

			if (isAudioPath(absolutePath)) {
				try {
					const prepared = await prepareAudioContent(absolutePath, {
						signal: options?.signal,
						model: options?.model,
					});
					// Only now: a refused recording must not leave a copy behind.
					const kept = await options?.keepMediaFile?.(absolutePath, "audio");
					const audio = { ...prepared.audio, sourcePath: kept?.url ?? absolutePath };
					const details = formatAudioDetails(
						resolvedPath,
						prepared.meta,
						stat.size,
						audioMimeForPath(absolutePath),
					);
					files.push({
						path: resolvedPath,
						content: details,
						audio,
					});
				} catch (error) {
					const reason = error instanceof AudioError ? error.message : "audio attachment failed";
					if (!options?.signal?.aborted) options?.onMediaSkipped?.(`${resolvedPath} was not attached: ${reason}`);
					files.push({
						path: resolvedPath,
						content: `(skipped auto-read: ${reason})`,
						byteSize: stat.size,
						skippedReason: "binary",
					});
				}
				continue;
			}

			if (isVideoPath(absolutePath)) {
				try {
					const meta = await probeVideo(absolutePath, options?.signal);
					if (!meta.videoCodec && meta.audioCodec) {
						const prepared = await prepareAudioContent(absolutePath, {
							signal: options?.signal,
							mimeType: audioMimeForPath(absolutePath),
							model: options?.model,
						});
						const kept = await options?.keepMediaFile?.(absolutePath, "audio");
						const audio = { ...prepared.audio, sourcePath: kept?.url ?? absolutePath };
						const details = formatAudioDetails(
							resolvedPath,
							prepared.meta,
							stat.size,
							audioMimeForPath(absolutePath),
						);
						files.push({
							path: resolvedPath,
							content: details,
							audio,
						});
						continue;
					}
					const kept = await options?.keepMediaFile?.(absolutePath, "video");
					const sheet = await buildVideoContactSheetPng(absolutePath, meta, options?.signal);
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
					const sourcePath = kept?.url ?? absolutePath;
					const videoId = `vid_m_${Bun.hash(sourcePath).toString(36).slice(0, 12)}`;
					const details = formatVideoDetails(resolvedPath, meta, stat.size, videoMimeForPath(absolutePath));
					files.push({
						path: resolvedPath,
						content: `${details}\nPreview grid: ${sheet.thumbs} frames (${sheet.cols}x${sheet.rows})${dimensionNote ? `\n${dimensionNote}` : ""}`,
						image: createVideoPreviewImage(image, absolutePath, { keptPath: kept?.url, videoId }),
						video: {
							type: "video",
							videoId,
							sourcePath,
							mimeType: videoMimeForPath(absolutePath) ?? "video/mp4",
							preview: image,
							metadata: {
								...(meta.durationSec !== undefined ? { durationSeconds: meta.durationSec } : {}),
								...(meta.width !== undefined ? { width: meta.width } : {}),
								...(meta.height !== undefined ? { height: meta.height } : {}),
								...(meta.fps !== undefined ? { sourceFps: meta.fps } : {}),
								hasAudio: meta.audioCodec !== undefined,
								fileSize: stat.size,
							},
						},
					});
				} catch (error) {
					const reason = error instanceof VideoError ? error.message : "video preview failed";
					if (!options?.signal?.aborted) options?.onMediaSkipped?.(`${resolvedPath} was not attached: ${reason}`);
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
