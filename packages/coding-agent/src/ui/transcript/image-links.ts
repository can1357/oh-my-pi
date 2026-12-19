/**
 * Link targets of transcript images: the file an image opens when its
 * `[Image: …]` placeholder (or its undrawable fallback) is a link. An image
 * read from a file opens that file; any other (pasted, tool-produced) opens a
 * blob copy of its bytes the host writes once, the store that backs composer
 * chips. Looks ask only when the terminal draws links, so a terminal without
 * them never writes blobs.
 */
import { getBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { logger } from "@oh-my-pi/pi-utils";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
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
	audioLinks?: readonly (string | undefined)[],
): readonly RichTextPart[] {
	const hasImageLinks = links?.some(link => link !== undefined) ?? false;
	const hasAudioLinks = audioLinks?.some(link => link !== undefined) ?? false;
	if (!hasImageLinks && !hasAudioLinks) return richText;
	return richText.map(part => {
		if (typeof part === "string") return part;
		let link: string | undefined;
		if (part.type === "image" || part.type === "video") link = links?.[part.n - 1];
		else if (part.type === "audio") link = audioLinks?.[part.n - 1];
		else return part;
		return link && link !== part.link ? { ...part, link } : part;
	});
}

/** Writes `data` to the host's blob store; `hash` is its SHA-256 hex when known. */
export type ImageBlobWriter = (
	data: Buffer,
	options: { readonly extension?: string; readonly hash?: string },
) => { readonly displayPath: string };

let writer: ImageBlobWriter | undefined;
/** Blob copies already written, by blob id (the bytes' SHA-256). */
const written = new Map<string, string>();
const WRITTEN_LIMIT = 256;

/** Register the host's blob writer; the returned disposer unregisters it unless another replaced it since. */
export function setImageBlobWriter(next: ImageBlobWriter): () => void {
	writer = next;
	written.clear();
	mediaFileTargets.clear();
	mediaFileTargetsByBlock = new WeakMap();
	return () => {
		if (writer !== next) return;
		writer = undefined;
		written.clear();
		mediaFileTargets.clear();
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
		if (written.size >= WRITTEN_LIMIT) {
			const oldest = written.keys().next();
			if (!oldest.done) written.delete(oldest.value);
		}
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

/** Whether `target` points to a local file path (bare path, Windows drive path, or `file://` URL). */
export function isLocalFilePath(target: string | undefined): target is string {
	if (!target) return false;
	return !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target) || /^[a-zA-Z]:[\\/]/.test(target) || target.startsWith("file://");
}

/** Resolve a bare local filesystem path or `file://` URL, returning undefined for other URL schemes. */
export function resolveLocalMediaPath(target: string | undefined): string | undefined {
	if (!target) return undefined;
	if (target.startsWith("file://")) {
		try {
			return Bun.fileURLToPath(target);
		} catch {
			return undefined;
		}
	}
	return isLocalFilePath(target) ? target : undefined;
}

const mediaFileTargets = new Map<string, string>();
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
	const cached = mediaFileTargets.get(cacheKey);
	if (cached) return cached;
	try {
		const buffer = Buffer.from(data, "base64");
		const extension = blobExtensionForMediaMimeType(mimeType);
		const { displayPath } = writer(buffer, extension ? { extension } : {});
		if (mediaFileTargets.size >= WRITTEN_LIMIT) {
			const oldest = mediaFileTargets.keys().next();
			if (!oldest.done) mediaFileTargets.delete(oldest.value);
		}
		mediaFileTargets.set(cacheKey, displayPath);
		return displayPath;
	} catch (error) {
		logger.warn("Failed to write a transcript media blob", {
			mimeType,
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
}

/** Resolve the local file target for an `audio` or `video_data` content block. */
export function mediaFileTargetFromContent(
	block: { readonly type: string; readonly data?: string; readonly mimeType?: string; readonly sourcePath?: string },
	fallbackSource?: string,
): string | undefined {
	if (block.type !== "audio" && block.type !== "video_data") return undefined;
	const localSource = resolveLocalMediaPath(block.sourcePath) ?? resolveLocalMediaPath(fallbackSource);
	if (localSource) return localSource;
	const cached = mediaFileTargetsByBlock.get(block);
	if (cached) return cached;
	const target = mediaFileTarget(block.data ?? "", block.mimeType);
	if (target) mediaFileTargetsByBlock.set(block, target);
	return target;
}
