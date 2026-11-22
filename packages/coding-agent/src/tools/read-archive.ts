import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { TextContent } from "@oh-my-pi/pi-ai";
import { formatBytes, type ImageMetadata, parseImageMetadata, TempDir } from "@oh-my-pi/pi-utils";
import {
	type ArchiveFormat,
	ArchiveError,
	type ArchiveReader,
	archiveFormatFromPath,
	formatArchiveEntryLines,
	openArchive,
} from "@oh-my-pi/pi-utils/ar";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { containedFileAccess, openReadableByteSource, outsideContainedFileAccess } from "../sandbox/file-access";
import type { ToolSession } from "../sdk";
import { convertBufferWithMarkit } from "../utils/markit";
import type { ReadToolDetails } from "./details/read";
import { RACY_STAMP_WINDOW_MS } from "./racy-stamp";
import type { ResolvedArchiveReadPath } from "./read-archive-path";
import {
	buildInMemorySelectorResult,
	decodeUtf8Text,
	markMarkdownContentType,
	prependSuffixResolutionNotice,
} from "./read-format";
import { parseJsonSelector, readJson, splitJsonQueryTarget } from "./read-json";
import { headTruncatedResult } from "./read-sqlite";
import { type PdfImageReadTarget, type PdfPageReadOptions, splitPdfImageReadPath } from "./read-pdf";
import { isMultiRange, parseSel, resolveTailSelector, selToOffsetLimit } from "./read-selector";
import { cfgReadRenderMarkdown } from "./settings";
import { ToolError, throwIfAborted } from "./tool-errors";
import { toolResult } from "./tool-result";

/** An image member, materialized for the read tool's image loader. */
export interface ArchiveImageReadOptions {
	readPath: string;
	absolutePath: string;
	mimeType: string;
	imageMetadata: ImageMetadata;
	fileSize: number;
	signal?: AbortSignal;
}

/** Formats whose reader retains only the member index (payloads are ranged disk reads); stream containers
 *  buffer the whole archive and RAR/7z keep decoded solid blocks, so caching those would pin their memory. */
const CACHEABLE_ARCHIVE_FORMATS: Partial<Record<ArchiveFormat, true>> = { tar: true, zip: true, asar: true, iso: true };

interface CachedArchiveReader {
	reader: ArchiveReader;
	/** Inode, mtime, ctime (moves on every write and permission change and cannot be set back) and size. */
	identity: string;
	entryCount: number;
}

/** Recently opened archives, so paging members skips re-indexing; bounded by count and total indexed entries,
 *  reused only while the file's identity holds, so a rewrite or permission change reopens the archive. */
const archiveReaderCache = new LRUCache<string, CachedArchiveReader>({
	max: 4,
	maxSize: 200_000,
	sizeCalculation: cached => Math.max(1, cached.entryCount),
});

async function openArchiveCached(absolutePath: string, format?: ArchiveFormat): Promise<ArchiveReader> {
	const source = format ? { path: absolutePath, format } : absolutePath;
	// The clock is read before the stat, so a change landing between the two counts as recent.
	const checkedAtMs = Date.now();
	// A vanished or unreadable archive is reported by the opener, as it always has been.
	const stat = await Bun.file(absolutePath)
		.stat()
		.catch(() => null);
	if (!stat) return openArchive(source);
	const identity = `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
	const cached = archiveReaderCache.get(absolutePath);
	if (cached?.identity === identity) return cached.reader;
	const reader = await openArchive(source);
	if (!CACHEABLE_ARCHIVE_FORMATS[reader.format] || checkedAtMs - stat.ctimeMs < RACY_STAMP_WINDOW_MS) {
		archiveReaderCache.delete(absolutePath);
		return reader;
	}
	let entryCount = 0;
	for (const _entry of reader.indexEntries()) entryCount++;
	archiveReaderCache.set(absolutePath, { reader, identity, entryCount });
	return reader;
}

export interface ReadableArchive {
	archive: ArchiveReader;
	[Symbol.asyncDispose](): Promise<void>;
}

/**
 * Opens an archive to read. In a contained call its bytes are read through the container-verified
 * handle, bypassing the path-keyed cache (a cached reader reads by path, which the container never
 * decided); disposing the result closes that handle.
 */
export async function openReadableArchive(
	absolutePath: string,
	sniffedFormat?: ArchiveFormat,
): Promise<ReadableArchive> {
	if (!containedFileAccess()) {
		return { archive: await openArchiveCached(absolutePath, sniffedFormat), [Symbol.asyncDispose]: async () => {} };
	}
	const format = sniffedFormat ?? archiveFormatFromPath(absolutePath);
	if (!format) throw new ArchiveError(`Unsupported archive format: ${absolutePath}`);
	const { source, close } = await openReadableByteSource(absolutePath);
	try {
		// An ASAR reads its `.unpacked` payloads by path next to the archive: contained, they are refused.
		const archive = await openArchive({ source, format, path: format === "asar" ? undefined : absolutePath });
		return { archive, [Symbol.asyncDispose]: close };
	} catch (error) {
		await close();
		throw error;
	}
}

export async function readArchive(
	session: ToolSession,
	readPath: string,
	lineSelector: string | undefined,
	resolvedArchivePath: ResolvedArchiveReadPath,
	readPdfPage: (options: PdfPageReadOptions) => Promise<AgentToolResult<ReadToolDetails>>,
	readImage: (options: ArchiveImageReadOptions) => Promise<AgentToolResult<ReadToolDetails>>,
	signal?: AbortSignal,
	programmatic?: boolean,
): Promise<AgentToolResult<ReadToolDetails>> {
	throwIfAborted(signal);
	const { absolutePath, suffixResolution } = resolvedArchivePath;
	await using opened = await openReadableArchive(absolutePath, resolvedArchivePath.format);
	const { archive } = opened;
	throwIfAborted(signal);

	const noticeResult = (resultDetails: ReadToolDetails, text: string, sourcePath: string) =>
		toolResult<ReadToolDetails>(resultDetails)
			.text(prependSuffixResolutionNotice(text, suffixResolution))
			.sourcePath(sourcePath)
			.done();

	let archiveSubPath = resolvedArchivePath.archiveSubPath;
	const details = markMarkdownContentType(session, { resolvedPath: absolutePath, suffixResolution }, archiveSubPath);
	let sel = parseSel(lineSelector);
	let pdfImageRead: PdfImageReadTarget | null = null;
	let node = archive.getNode(archiveSubPath);
	// A literal member containing `?` wins; only a miss admits a JSON query.
	const jsonTarget = node ? null : splitJsonQueryTarget(archiveSubPath);
	const jsonSelector = jsonTarget ? parseJsonSelector(jsonTarget.queryString) : null;
	if (jsonTarget && jsonSelector) {
		archiveSubPath = jsonTarget.jsonPath;
		node = archive.getNode(archiveSubPath);
	}
	if (!node && archiveSubPath) {
		// `archive.zip:500` / `archive.zip:raw`: a subPath naming no member is a selector on the archive root.
		const wholeSel = parseSel(archiveSubPath);
		if (wholeSel.kind !== "none") {
			node = archive.getNode("");
			archiveSubPath = "";
			sel = wholeSel;
		}
	}
	if (!node && sel.kind === "none") {
		const candidate = splitPdfImageReadPath(archiveSubPath);
		const pdfNode = candidate ? archive.getNode(candidate.pdfPath) : undefined;
		if (candidate && pdfNode && !pdfNode.isDirectory) {
			pdfImageRead = candidate;
			archiveSubPath = candidate.pdfPath;
			node = pdfNode;
		}
	}
	if (!node) throw new ToolError(`Path '${readPath}' not found inside archive`);
	const requireTextMember = (kind: string) => {
		if (jsonSelector) throw new ToolError(`JSON selectors require a text archive member, not ${kind}.`);
	};

	if (node.isDirectory) {
		requireTextMember("a directory");
		if (isMultiRange(sel)) {
			throw new ToolError("Multi-range line selectors are not supported for archive directory listings.");
		}
		const allEntries = archive.listDirectory(archiveSubPath);
		// Selectors address entries with line semantics: `a.zip:dir:50-` starts the
		// listing at the 50th entry, `a.zip:dir:-20` lists the last 20.
		const { offset = 1, limit } = selToOffsetLimit(resolveTailSelector(sel, allEntries.length));
		const entries = offset > 1 ? allEntries.slice(offset - 1) : allEntries;
		const shown = entries.slice(0, limit ?? 500);
		throwIfAborted(signal);
		const lines = formatArchiveEntryLines(shown);
		let output = lines.length > 0 ? lines.join("\n") : "(empty archive directory)";
		const remaining = limit === undefined ? entries.length - shown.length : 0;
		if (remaining > 0) {
			output += `\n\n[${remaining} more entries in listing. Use :${offset + shown.length}- to continue]`;
		}
		const text = prependSuffixResolutionNotice(output, suffixResolution);
		return headTruncatedResult({ ...details, isDirectory: true }, text, absolutePath);
	}

	const entry = await archive.readFile(archiveSubPath);
	throwIfAborted(signal);
	const memberPath = `${absolutePath}:${entry.path}`;
	// File loaders get only the selected, extraction-bounded member, under an owned name rather than its untrusted archive path.
	const loadScratchMember = async (
		prefix: string,
		name: string,
		memberDetails: ReadToolDetails,
		load: (filePath: string) => Promise<AgentToolResult<ReadToolDetails>>,
	) => {
		await using scratch = await TempDir.create(prefix);
		const filePath = scratch.join(name);
		await Bun.write(filePath, entry.bytes);
		// The scratch copy is omp's own, made from the verified member bytes: load it outside the contained call.
		const result = await outsideContainedFileAccess(() => load(filePath));
		return toolResult<ReadToolDetails>({ ...result.details, ...memberDetails })
			.content(result.content)
			.sourcePath(memberPath)
			.done();
	};
	// Archive members are immutable: no edit path reaches bytes inside an archive, and a hashline
	// tag keyed to the archive file would invite failing edits and clobber siblings' snapshots.
	const readInMemory = async (
		content: string,
		resultDetails: ReadToolDetails,
		sourcePath: string,
		entityLabel: string,
	) => {
		const result = await buildInMemorySelectorResult(session, content, sel, {
			details: resultDetails,
			sourcePath,
			entityLabel,
			programmatic,
			immutable: true,
		});
		const firstText = result.content.find((part): part is TextContent => part.type === "text");
		if (firstText) firstText.text = prependSuffixResolutionNotice(firstText.text, suffixResolution);
		return result;
	};

	if (entry.path.toLowerCase().endsWith(".pdf")) {
		requireTextMember("a PDF");
		const pdfDetails: ReadToolDetails = { ...details, resolvedPath: memberPath, fileSize: entry.size };
		if (pdfImageRead) {
			const { page } = pdfImageRead;
			return loadScratchMember("omp-read-archive-pdf-", "member.pdf", pdfDetails, async absolutePdfPath => {
				throwIfAborted(signal);
				return readPdfPage({ readPath, absolutePdfPath, page, pdfFileSize: entry.size, suffixResolution, signal });
			});
		}
		const converted = await convertBufferWithMarkit(entry.bytes, ".pdf", signal);
		if (!converted.ok) {
			return noticeResult(
				pdfDetails,
				`[Cannot read .pdf file: ${converted.error || "conversion failed"}]`,
				memberPath,
			);
		}
		pdfDetails.contentType = cfgReadRenderMarkdown.get(session.settings) ? "text/markdown" : undefined;
		return readInMemory(converted.content, pdfDetails, memberPath, "document");
	}

	const text = decodeUtf8Text(entry.bytes);
	if (text === null) {
		requireTextMember("a binary entry");
		const imageMetadata = sel.kind === "none" ? parseImageMetadata(entry.bytes) : null;
		if (imageMetadata?.mimeType) {
			const { mimeType } = imageMetadata;
			const imageDetails = { ...details, resolvedPath: memberPath };
			return loadScratchMember("omp-read-archive-image-", "member", imageDetails, imagePath =>
				readImage({ readPath, absolutePath: imagePath, mimeType, imageMetadata, fileSize: entry.size, signal }),
			);
		}
		const message = `[Cannot read binary archive entry '${entry.path}' (${formatBytes(entry.size)})]`;
		return noticeResult(details, message, absolutePath);
	}
	if (jsonSelector) {
		const target = { absolutePath: memberPath, content: text, selector: jsonSelector, suffixResolution };
		return readJson(session, target, lineSelector, signal, programmatic);
	}
	return readInMemory(text, details, absolutePath, "archive entry");
}
