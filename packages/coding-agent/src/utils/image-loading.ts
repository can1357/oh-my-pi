import * as fs from "node:fs/promises";
import {
	MAX_IMAGE_INPUT_BYTES,
	SUPPORTED_INPUT_IMAGE_MIME_TYPES,
	modelLacksWebpSupport,
	ImageInputTooLargeError,
	InvalidImageDataError,
	imageDecodeFailureReason,
} from "./image-input";
import * as path from "node:path";
import type { Context, ImageContent, Message, Model, ProviderPayload, TextContent } from "@oh-my-pi/pi-ai";
import { rasterizeSvg } from "@oh-my-pi/pi-natives";
import { $which, isRecord, logger, readImageMetadata } from "@oh-my-pi/pi-utils";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { resolveReadPath } from "../tools/path-utils";
import { formatDimensionNote, type ImageResizeOptions, resizeImage } from "./image-resize";
import { imageAttachmentSource } from "./image-source";
import { decodeStillImageJpeg, VideoError, videoMimeForPath } from "./video";

/**
 * Largest video attached inline as base64. Model Studio caps a video Data URL
 * at 10 MB of base64 text, so the raw bytes may not exceed three quarters of
 * that; a longer clip must be sent as a public URL instead and keeps its
 * contact-sheet preview.
 */
const MAX_VIDEO_INPUT_BYTES = 7_500_000;

/** Largest edge rasterized from SVG before it enters the image pipeline. */
const SVG_IMAGE_MAX_EDGE_PX = 2048;
const MODEL_BOUNDARY_IMAGE_CACHE_MAX_SIZE = 64 * 1024 * 1024;
const MODEL_BOUNDARY_IMAGE_CACHE_MAX_ENTRIES = 128;
type NormalizedImagePayload = Pick<ImageContent, "data" | "mimeType">;
const modelBoundaryImageCache = new LRUCache<string, NormalizedImagePayload | null>({
	max: MODEL_BOUNDARY_IMAGE_CACHE_MAX_ENTRIES,
	maxSize: MODEL_BOUNDARY_IMAGE_CACHE_MAX_SIZE,
	sizeCalculation: payload => Math.max(1, payload?.data.length ?? 1),
});
const modelBoundaryImageNormalizations = new Map<string, Promise<NormalizedImagePayload | null>>();
const UNDECODABLE_STB_IMAGE_OMISSION_TEXT = "[image omitted: WebP could not be decoded for this model]";

function createUndecodableStbImageOmission(): TextContent {
	return { type: "text", text: UNDECODABLE_STB_IMAGE_OMISSION_TEXT };
}

function createNativeUndecodableStbImageOmission(): Record<string, unknown> {
	return { type: "input_text", text: UNDECODABLE_STB_IMAGE_OMISSION_TEXT };
}

function hasWebPMagic(data: string): boolean {
	const header = Buffer.from(data.slice(0, 16), "base64");
	return (
		header.length >= 12 && header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WEBP"
	);
}

function isWebPImage(image: ImageContent): boolean {
	if (typeof image.data !== "string") return false;
	const mimeType = typeof image.mimeType === "string" ? image.mimeType.toLowerCase() : undefined;
	return mimeType === "image/webp" || hasWebPMagic(image.data);
}

function imageFromBase64DataUrl(imageUrl: unknown): ImageContent | undefined {
	if (typeof imageUrl !== "string" || !imageUrl.toLowerCase().startsWith("data:")) return undefined;
	const separator = ";base64,";
	const separatorIndex = imageUrl.toLowerCase().indexOf(separator);
	if (separatorIndex < 5) return undefined;
	const mimeType = imageUrl.slice(5, separatorIndex);
	if (!mimeType.toLowerCase().startsWith("image/")) return undefined;
	return { type: "image", mimeType, data: imageUrl.slice(separatorIndex + separator.length) };
}

function modelBoundaryImageCacheKey(image: ImageContent, resize: ImageResizeOptions | undefined): string {
	// String, not JSON: JSON.stringify turns Infinity into null, which would collide with an unset cap.
	const resizeKey = [
		resize?.maxWidth,
		resize?.maxHeight,
		resize?.minDimension,
		resize?.maxBytes,
		resize?.jpegQuality,
	].join(",");
	return `${resizeKey}:${image.mimeType}:${image.data.length}:${image.data.slice(0, 32)}:${image.data.slice(-32)}:${String(Bun.hash(image.data))}`;
}

async function memoizedStbImageNormalization(
	image: ImageContent,
	resize: ImageResizeOptions | undefined,
): Promise<ImageContent | null> {
	const key = modelBoundaryImageCacheKey(image, resize);
	const cached = modelBoundaryImageCache.get(key);
	if (cached !== undefined) return cached ? { ...image, ...cached } : null;

	let pending = modelBoundaryImageNormalizations.get(key);
	if (!pending) {
		pending = resizeImage(image, { ...resize, excludeWebP: true })
			.then(resized => {
				if (resized.mimeType === "image/webp" || hasWebPMagic(resized.data)) {
					throw new Error("Image normalization retained WebP for an STB-backed model");
				}
				return { data: resized.data, mimeType: resized.mimeType };
			})
			.catch(error => {
				logger.warn("Dropping undecodable WebP for an STB-backed model", { error: String(error) });
				return null;
			})
			.then(payload => {
				modelBoundaryImageCache.set(key, payload);
				return payload;
			})
			.finally(() => modelBoundaryImageNormalizations.delete(key));
		modelBoundaryImageNormalizations.set(key, pending);
	}
	const normalized = await pending;
	return normalized ? { ...image, ...normalized } : null;
}

async function normalizeNativeResponsesImagePart(part: unknown, autoResize: boolean): Promise<unknown> {
	if (!isRecord(part) || part.type !== "input_image") return part;
	const image = imageFromBase64DataUrl(part.image_url);
	if (!image || !isWebPImage(image)) return part;
	const normalized = await memoizedStbImageNormalization(image, webpConversionResize(autoResize));
	if (!normalized) return createNativeUndecodableStbImageOmission();
	return { ...part, image_url: `data:${normalized.mimeType};base64,${normalized.data}` };
}

async function normalizeNativeResponsesItem(
	item: Record<string, unknown>,
	autoResize: boolean,
): Promise<Record<string, unknown>> {
	const normalizedItem = await normalizeNativeResponsesImagePart(item, autoResize);
	if (normalizedItem !== item) return normalizedItem as Record<string, unknown>;
	if (!Array.isArray(item.content)) return item;

	let content: unknown[] | undefined;
	for (let index = 0; index < item.content.length; index++) {
		const part = item.content[index];
		const normalizedPart = await normalizeNativeResponsesImagePart(part, autoResize);
		if (normalizedPart !== part) content ??= item.content.slice(0, index);
		content?.push(normalizedPart);
	}
	return content ? { ...item, content } : item;
}

async function normalizeNativeResponsesHistoryPayload(
	payload: ProviderPayload | undefined,
	autoResize: boolean,
): Promise<ProviderPayload | undefined> {
	if (payload?.type !== "openaiResponsesHistory" || !Array.isArray(payload.items)) return payload;
	let items: Array<Record<string, unknown>> | undefined;
	for (let index = 0; index < payload.items.length; index++) {
		const item = payload.items[index]!;
		const normalizedItem = await normalizeNativeResponsesItem(item, autoResize);
		if (normalizedItem !== item) items ??= payload.items.slice(0, index);
		items?.push(normalizedItem);
	}
	return items ? { ...payload, items } : payload;
}

export interface LoadImageInputOptions {
	path: string;
	cwd: string;
	autoResize: boolean;
	maxBytes?: number;
	resolvedPath?: string;
	detectedMimeType?: string;
	/** Force non-WebP output (e.g. for Ollama). Leave unset to honor `OMP_NO_WEBP`. */
	excludeWebP?: boolean;
}

/** Options for loading an in-memory chat image attachment as a vision-model input. */
export interface LoadImageAttachmentInputOptions {
	image: ImageContent;
	label: string;
	uri: string;
	autoResize: boolean;
	maxBytes?: number;
	/** Force non-WebP output (e.g. for Ollama). Leave unset to honor `OMP_NO_WEBP`. */
	excludeWebP?: boolean;
}

export interface LoadedImageInput {
	resolvedPath: string;
	mimeType: string;
	data: string;
	textNote: string;
	dimensionNote?: string;
	bytes: number;
}

interface LoadInMemoryImageInputOptions {
	image: ImageContent;
	/** Raw bytes of `image.data` when the caller already holds them; skips a base64 decode in resize. */
	bytes?: Uint8Array;
	resolvedPath: string;
	textNotePrefix: string;
	/** Original file type when the display image was rasterized before loading. */
	sourceMimeType?: string;
	autoResize: boolean;
	maxBytes: number;
	excludeWebP: boolean | undefined;
}

async function loadInMemoryImageInput(options: LoadInMemoryImageInputOptions): Promise<LoadedImageInput> {
	const inputBytes = Buffer.byteLength(options.image.data, "base64");
	if (inputBytes > options.maxBytes) {
		throw new ImageInputTooLargeError(inputBytes, options.maxBytes);
	}

	// Decode before anything else: a payload that cannot be decoded is rejected
	// by the provider for the whole request, so it must fail here — where the
	// caller still has a path to act on — instead of entering the transcript.
	const decodeFailure = await imageDecodeFailureReason(options.image);
	if (decodeFailure !== null) {
		throw new InvalidImageDataError(options.resolvedPath, options.image.mimeType, decodeFailure);
	}

	let outputData = options.image.data;
	let outputMimeType = options.image.mimeType;
	let outputBytes = inputBytes;
	let dimensionNote: string | undefined;

	const shouldReencodeWebP = options.excludeWebP === true && options.image.mimeType === "image/webp";
	if (options.autoResize || shouldReencodeWebP) {
		try {
			const resized = await resizeImage(
				options.bytes
					? { bytes: options.bytes, mimeType: options.image.mimeType, data: options.image.data }
					: options.image,
				{ excludeWebP: options.excludeWebP },
			);
			outputData = resized.data;
			outputMimeType = resized.mimeType;
			outputBytes = resized.buffer.byteLength;
			dimensionNote = formatDimensionNote(resized);
		} catch {
			// Keep the original image when resize fails.
		}
	}

	const sourceMimeType = options.sourceMimeType ?? options.image.mimeType;
	let textNote = `${options.textNotePrefix} [${sourceMimeType}]`;
	if (outputMimeType !== sourceMimeType) {
		textNote += ` (displayed as ${outputMimeType})`;
	}
	if (dimensionNote) {
		textNote += `\n${dimensionNote}`;
	}

	return {
		resolvedPath: options.resolvedPath,
		mimeType: outputMimeType,
		data: outputData,
		textNote,
		dimensionNote,
		bytes: outputBytes,
	};
}

export interface NormalizeModelContextImagesOptions {
	/** Model the images are bound for; used to derive encoder constraints (WebP exclusion for Ollama). */
	model?: Model;
	resize?: ImageResizeOptions;
	/** Inverse of `images.noAutoResize`. When false, images keep their size except WebP for models that cannot decode it. */
	autoResize: boolean;
}

/**
 * Resize for the WebP re-encode a model that cannot decode WebP needs. With autoResize
 * off the re-encode still happens but carries no caps; minDimension 0 turns off the lift
 * floor so the image keeps its size. Admission and history replay both use it.
 */
function webpConversionResize(autoResize: boolean, resize?: ImageResizeOptions): ImageResizeOptions | undefined {
	if (autoResize) return resize;
	return { ...resize, maxWidth: Infinity, maxHeight: Infinity, maxBytes: Infinity, minDimension: 0 };
}

/**
 * Attach the native video a preview block stands for, when the target model
 * declares `video` input. Providers without video input keep the contact-sheet
 * image, and an oversized or unreadable file stays a preview too; the hidden
 * video-attachment notice still gives the model the file path.
 *
 * Runs once at admission: the payload rides the persisted user message, so a
 * later replay onto the same model re-sends the video without another read.
 */
async function attachModelBoundaryVideo(image: ImageContent, model: Model | undefined): Promise<ImageContent> {
	if (!model?.input.includes("video") || image.video) return image;
	const source = imageAttachmentSource(image);
	if (source?.kind !== "video") return image;
	try {
		const resolved = await resolveReadPath(source.path, process.cwd());
		const file = Bun.file(resolved);
		const stat = await file.stat();
		const mimeType = videoMimeForPath(resolved);
		if (!mimeType || stat.size === 0 || stat.size > MAX_VIDEO_INPUT_BYTES) {
			logger.warn("Video attachment kept as preview frames", {
				path: resolved,
				bytes: stat.size,
				limit: MAX_VIDEO_INPUT_BYTES,
				reason: mimeType ? "size" : "unsupported-container",
			});
			return image;
		}
		const data = Buffer.from(await file.arrayBuffer()).toBase64();
		return { ...image, video: { data, mimeType } };
	} catch (error) {
		logger.warn("Video attachment could not be loaded for native input", { path: source.path, err: error });
		return image;
	}
}

/**
 * Normalize image blocks before they enter agent/model context. This keeps
 * provider request construction from having to resize an unbounded batch of
 * large images on the streaming hot path. Images are processed sequentially on
 * purpose: `resizeImage` may fan out multiple encoders for one image, so the
 * outer image batch must stay bounded.
 */
export async function normalizeModelContextImages(
	images: ImageContent[] | undefined,
	options: NormalizeModelContextImagesOptions,
): Promise<ImageContent[] | undefined> {
	if (!images || images.length === 0) return undefined;
	const excludesWebP = modelLacksWebpSupport(options.model);
	const resize: ImageResizeOptions | undefined = excludesWebP
		? { ...options.resize, excludeWebP: true }
		: options.resize;
	const normalized: ImageContent[] = [];
	for (const image of images) {
		let entry = image;
		try {
			if (excludesWebP && isWebPImage(image)) {
				const converted = await memoizedStbImageNormalization(
					image,
					webpConversionResize(options.autoResize, options.resize),
				);
				// Mixed-content callers reassemble normalized images positionally, so
				// preserve one output slot per input. The provider-boundary pass replaces
				// an undecodable WebP with an omission note before dispatch.
				entry = converted ?? image;
			} else if (options.autoResize) {
				const resized = await resizeImage(image, resize);
				entry = { ...image, data: resized.data, mimeType: resized.mimeType };
			}
		} catch {
			// Preserve existing caller behavior for decode/resize failures: keep the
			// user's image block rather than dropping it from the turn.
		}
		// A video-backed preview carries the media a model with `video` input reads.
		normalized.push(await attachModelBoundaryVideo(entry, options.model));
	}
	return normalized;
}

/**
 * Rewrites historical/resumed WebP blocks in the ephemeral provider request.
 * Persisted session messages remain untouched, while STB-backed local servers
 * never receive a format they cannot decode.
 * `autoResize` is the inverse of `images.noAutoResize`: false keeps the re-encoded WebP at full size, as admission does.
 */
export async function normalizeModelContextMessages(
	messages: Message[],
	model: Model | undefined,
	autoResize: boolean,
): Promise<Message[]> {
	if (!modelLacksWebpSupport(model)) return messages;
	let output: Message[] | undefined;
	for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
		const message = messages[messageIndex]!;
		const hasNativePayload = message.role === "user" || message.role === "developer";
		const normalizedProviderPayload = hasNativePayload
			? await normalizeNativeResponsesHistoryPayload(message.providerPayload, autoResize)
			: undefined;
		const providerPayloadChanged = hasNativePayload && normalizedProviderPayload !== message.providerPayload;
		let content: Array<(typeof message.content)[number]> | undefined;
		if (typeof message.content !== "string") {
			for (let partIndex = 0; partIndex < message.content.length; partIndex++) {
				const part = message.content[partIndex]!;
				if (part.type !== "image" || !isWebPImage(part)) {
					content?.push(part);
					continue;
				}
				content ??= message.content.slice(0, partIndex);
				const normalized = await memoizedStbImageNormalization(part, webpConversionResize(autoResize));
				content.push(normalized ?? createUndecodableStbImageOmission());
			}
		}
		if (!content && !providerPayloadChanged) continue;
		output ??= messages.slice();
		const normalizedMessage = { ...message, ...(content ? { content } : {}) } as Message;
		if (normalizedMessage.role === "user" || normalizedMessage.role === "developer") {
			if (providerPayloadChanged) {
				normalizedMessage.providerPayload = normalizedProviderPayload;
			} else if (content) {
				// Native Responses history takes precedence over message content. If an
				// image changed but no matching native image was found, discard the opaque
				// replay payload rather than risk resending stale bytes.
				delete normalizedMessage.providerPayload;
			}
		}
		output[messageIndex] = normalizedMessage;
	}
	return output ?? messages;
}

/** Normalizes historical image blocks in an ephemeral provider request. */
export async function normalizeProviderContextImagesForModel(
	context: Context,
	model: Model,
	autoResize: boolean,
): Promise<Context> {
	const messages = await normalizeModelContextMessages(context.messages, model, autoResize);
	return messages === context.messages ? context : { ...context, messages };
}

export async function loadImageInput(options: LoadImageInputOptions): Promise<LoadedImageInput | null> {
	const maxBytes = options.maxBytes ?? MAX_IMAGE_INPUT_BYTES;
	const resolvedPath = options.resolvedPath ?? (await resolveReadPath(options.path, options.cwd));
	const metadata = options.detectedMimeType
		? { mimeType: options.detectedMimeType }
		: await readImageMetadata(resolvedPath);
	const mimeType = metadata?.mimeType;
	if (!mimeType) return null;

	const stat = await Bun.file(resolvedPath).stat();
	if (stat.size > maxBytes) {
		throw new ImageInputTooLargeError(stat.size, maxBytes);
	}

	const inputBuffer = await fs.readFile(resolvedPath);
	return loadInMemoryImageInput({
		image: { type: "image", data: inputBuffer.toBase64(), mimeType },
		bytes: inputBuffer,
		resolvedPath,
		textNotePrefix: "Read image file",
		autoResize: options.autoResize,
		maxBytes,
		excludeWebP: options.excludeWebP,
	});
}

/** Rasterizes an explicitly selected local SVG/SVGZ into a vision-model image input. */
export async function loadSvgImageInput(options: LoadImageInputOptions): Promise<LoadedImageInput | null> {
	const resolvedPath = options.resolvedPath ?? (await resolveReadPath(options.path, options.cwd));
	const extension = path.extname(resolvedPath).toLowerCase();
	if (extension !== ".svg" && extension !== ".svgz") return null;

	const maxBytes = options.maxBytes ?? MAX_IMAGE_INPUT_BYTES;
	const stat = await Bun.file(resolvedPath).stat();
	if (stat.size > maxBytes) {
		throw new ImageInputTooLargeError(stat.size, maxBytes);
	}

	const source = await fs.readFile(resolvedPath);
	if (source.byteLength > maxBytes) {
		throw new ImageInputTooLargeError(source.byteLength, maxBytes);
	}

	let png: Uint8Array;
	try {
		png = await rasterizeSvg(source, SVG_IMAGE_MAX_EDGE_PX, SVG_IMAGE_MAX_EDGE_PX);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Could not rasterize SVG: ${message}`);
	}

	return loadInMemoryImageInput({
		image: { type: "image", data: png.toBase64(), mimeType: "image/png" },
		bytes: png,
		resolvedPath,
		textNotePrefix: "Read SVG file",
		sourceMimeType: "image/svg+xml",
		autoResize: options.autoResize,
		maxBytes,
		excludeWebP: options.excludeWebP,
	});
}

/** Decodes a local HEIC, HEIF or AVIF still image with ffmpeg into a vision-model image input. */
export async function loadHeifImageInput(
	options: LoadImageInputOptions,
	signal?: AbortSignal,
): Promise<LoadedImageInput> {
	const resolvedPath = options.resolvedPath ?? (await resolveReadPath(options.path, options.cwd));
	const sourceMimeType = options.detectedMimeType ?? "image/heif";
	const maxBytes = options.maxBytes ?? MAX_IMAGE_INPUT_BYTES;
	const stat = await Bun.file(resolvedPath).stat();
	if (stat.size > maxBytes) {
		throw new ImageInputTooLargeError(stat.size, maxBytes);
	}

	let jpeg: Uint8Array;
	try {
		jpeg = await decodeStillImageJpeg(resolvedPath, maxBytes, signal);
	} catch (error) {
		if (!(error instanceof VideoError) || signal?.aborted) throw error;
		const format = sourceMimeType.slice("image/".length).toUpperCase();
		const cause = $which("ffmpeg") ? error.message : "Decoding it needs ffmpeg 8.1 or newer, which is not on PATH.";
		throw new Error(
			`Could not decode ${format} image. Convert it to PNG or JPEG (e.g. \`sips -s format jpeg -Z 4096\` on macOS) and read that file.\n${cause}`,
		);
	}

	return loadInMemoryImageInput({
		image: { type: "image", data: jpeg.toBase64(), mimeType: "image/jpeg" },
		bytes: jpeg,
		resolvedPath,
		textNotePrefix: "Read image file",
		sourceMimeType,
		autoResize: options.autoResize,
		maxBytes,
		excludeWebP: options.excludeWebP,
	});
}

/** BMP DIB header sizes (core, info, v2–v5): a text file starting with `BM` matches none of them. */
const BMP_DIB_HEADER_SIZES = new Set([12, 40, 52, 56, 64, 108, 124]);

/** `image/bmp` or `image/tiff` from a file header: formats vision models do not take, so reads transcode them. */
export function parseTranscodedImageMimeType(header: Uint8Array): "image/bmp" | "image/tiff" | null {
	if (header.length >= 18 && header[0] === 0x42 && header[1] === 0x4d) {
		const dibSize = header[14]! | (header[15]! << 8) | (header[16]! << 16) | (header[17]! << 24);
		if (BMP_DIB_HEADER_SIZES.has(dibSize)) return "image/bmp";
	}
	if (header.length >= 4) {
		const [a, b, c, d] = header;
		if ((a === 0x49 && b === 0x49 && c === 0x2a && d === 0) || (a === 0x4d && b === 0x4d && c === 0 && d === 0x2a)) {
			return "image/tiff";
		}
	}
	return null;
}

/** Decodes a local BMP or TIFF to PNG for a vision-model image input. */
export async function loadTranscodedImageInput(
	options: LoadImageInputOptions & { detectedMimeType: string },
): Promise<LoadedImageInput> {
	const resolvedPath = options.resolvedPath ?? (await resolveReadPath(options.path, options.cwd));
	const maxBytes = options.maxBytes ?? MAX_IMAGE_INPUT_BYTES;
	const stat = await Bun.file(resolvedPath).stat();
	if (stat.size > maxBytes) {
		throw new ImageInputTooLargeError(stat.size, maxBytes);
	}
	let png: Uint8Array;
	try {
		png = await new Bun.Image(await Bun.file(resolvedPath).bytes()).png().bytes();
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new InvalidImageDataError(resolvedPath, options.detectedMimeType, reason);
	}
	return loadInMemoryImageInput({
		image: { type: "image", data: png.toBase64(), mimeType: "image/png" },
		bytes: png,
		resolvedPath,
		textNotePrefix: "Read image file",
		sourceMimeType: options.detectedMimeType,
		autoResize: options.autoResize,
		maxBytes,
		excludeWebP: options.excludeWebP,
	});
}

/** Loads a chat attachment image through the same size and encoder policy as file-backed image inputs. */
export async function loadImageAttachmentInput(
	options: LoadImageAttachmentInputOptions,
): Promise<LoadedImageInput | null> {
	const image = { ...options.image, mimeType: options.image.mimeType.toLowerCase() };
	if (!SUPPORTED_INPUT_IMAGE_MIME_TYPES.has(image.mimeType)) {
		return null;
	}

	return loadInMemoryImageInput({
		image,
		resolvedPath: options.uri,
		textNotePrefix: `Read image attachment ${options.label}`,
		autoResize: options.autoResize,
		maxBytes: options.maxBytes ?? MAX_IMAGE_INPUT_BYTES,
		excludeWebP: options.excludeWebP,
	});
}
