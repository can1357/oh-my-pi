/**
 * Link targets of transcript images: the file an image opens when its
 * `[Image: …]` placeholder (or its undrawable fallback) is a link. An image
 * read from a file opens that file; any other (pasted, tool-produced) opens a
 * blob copy of its bytes the host writes once, the store that backs composer
 * chips. Looks ask only when the terminal draws links, so a terminal without
 * them never writes blobs.
 */
import { getBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import { readMediaPath } from "../../session/transcript/tool-execution";
import { blobExtensionForImageMimeType, blobExtensionForMediaMimeType } from "../../utils/image-format";

/**
 * Terminal role (`term.role`) of the result images a tool block appends under its view's body
 * (while images are on); the tool block draws them under the card.
 */
export const RESULT_IMAGE_ROLE = "omp.tool.image";

/** Wire role of the fallback image in a file read's body. */
export const READ_IMAGE_ROLE = "omp.tool.read.image";

/** Resolve attachment links for this view without writing relocated artifact paths into copied prompts. */
export function attachmentLinks(
	richText: readonly RichTextPart[],
	links: readonly (string | undefined)[] | undefined,
): readonly RichTextPart[] {
	if (!links?.some(link => link !== undefined)) return richText;
	return richText.map(part => {
		if (typeof part === "string" || (part.type !== "image" && part.type !== "video")) return part;
		const link = links[part.n - 1];
		return link && link !== part.link ? { ...part, link } : part;
	});
}

/** Writes `data` to the host's blob store; `hash` is its SHA-256 hex when known. */
export type ImageBlobWriter = (
	data: Buffer,
	options: { readonly extension?: string; readonly hash?: string },
) => { readonly displayPath: string };

let writer: ImageBlobWriter | undefined;
/** Copies already written: images by blob id (the bytes' SHA-256), audio and video by MIME type and payload hash. */
const written = new LRUCache<string, string>({ max: 256 });

/** Register the host's blob writer; the returned disposer unregisters it unless another replaced it since. */
export function setImageBlobWriter(next: ImageBlobWriter): () => void {
	writer = next;
	written.clear();
	mediaFileTargetsByBlock = new WeakMap();
	return () => {
		if (writer !== next) return;
		writer = undefined;
		written.clear();
		mediaFileTargetsByBlock = new WeakMap();
	};
}

/**
 * The file the image registered as `blob` opens: `source` when it was read
 * from one, else a blob copy written through the host. Undefined when neither
 * exists (no writer, unknown blob, a failed write).
 */
export function imageLinkTarget(blob: string | undefined, source?: string): string | undefined {
	if (source) return source;
	if (!blob || !writer) return undefined;
	const cached = written.get(blob);
	if (cached) return cached;
	const entry = getBlob(blob);
	if (!entry) return undefined;
	try {
		const extension = blobExtensionForImageMimeType(entry.mime);
		const { displayPath } = writer(Buffer.from(entry.bytes), { ...(extension ? { extension } : {}), hash: blob });
		written.set(blob, displayPath);
		return displayPath;
	} catch (error) {
		logger.warn("Failed to write a transcript image blob", {
			mime: entry.mime,
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
}

/** Written targets by content block, so re-rendering a block never re-hashes its payload. */
let mediaFileTargetsByBlock = new WeakMap<object, string>();

/**
 * Write an inline base64 media payload once via the registered blob writer and return its path,
 * suitable for native Tern `<media>` nodes.
 */
function mediaFileTarget(data: string, mimeType: string | undefined): string | undefined {
	if (!data || data.startsWith("blob:") || !writer) return undefined;
	const hash = Bun.hash(data).toString(16);
	const cacheKey = `${mimeType ?? ""}:${hash}`;
	const cached = written.get(cacheKey);
	if (cached) return cached;
	try {
		const buffer = Buffer.from(data, "base64");
		const extension = blobExtensionForMediaMimeType(mimeType);
		const { displayPath } = writer(buffer, extension ? { extension } : {});
		written.set(cacheKey, displayPath);
		return displayPath;
	} catch (error) {
		logger.warn("Failed to write a transcript media blob", {
			mimeType,
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
}

/**
 * The local file that plays an `audio` or `video_data` result block: `wholeFile` when the block stands for all of that
 * file, else the block's own bytes. Never its `sourcePath`: for a clip that is the uncut recording.
 */
export function mediaFileTargetFromContent(
	block: { readonly type: string; readonly data?: string; readonly mimeType?: string },
	wholeFile?: string,
): string | undefined {
	if (block.type !== "audio" && block.type !== "video_data") return undefined;
	if (wholeFile) return wholeFile;
	const cached = mediaFileTargetsByBlock.get(block);
	if (cached) return cached;
	const target = mediaFileTarget(block.data ?? "", block.mimeType);
	if (target) mediaFileTargetsByBlock.set(block, target);
	return target;
}

export interface ResultMediaFile {
	readonly kind: "video" | "audio";
	readonly path: string;
}

/** The files that play a tool result's audio and video blocks, in order. */
export function resultMediaFiles(result: {
	readonly content: readonly unknown[];
	readonly details?: unknown;
}): ResultMediaFile[] {
	const wholeFile = readMediaPath(result.details);
	const files: ResultMediaFile[] = [];
	for (const block of result.content) {
		if (!isRecord(block) || (block.type !== "audio" && block.type !== "video_data")) continue;
		const path = mediaFileTargetFromContent(block as { type: string; data?: string; mimeType?: string }, wholeFile);
		if (path) files.push({ kind: block.type === "video_data" ? "video" : "audio", path });
	}
	return files;
}
