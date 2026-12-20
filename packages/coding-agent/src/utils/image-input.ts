import type { ImageContent, Model } from "@oh-my-pi/pi-ai";
import { decodeBase64ImageData, formatBytes, parseImageMetadata, SUPPORTED_IMAGE_MIME_TYPES } from "@oh-my-pi/pi-utils";
import { convertImageToPng } from "./png-conversion";

export const MAX_IMAGE_INPUT_BYTES = 20 * 1024 * 1024;

export const SUPPORTED_INPUT_IMAGE_MIME_TYPES = SUPPORTED_IMAGE_MIME_TYPES;

/**
 * Ollama and its local-backend family decode image input through llama.cpp /
 * `stb_image`, which is compiled without WebP support, so a WebP upload fails
 * with an opaque HTTP 400. Detect those models so the resize pipeline encodes
 * to PNG/JPEG instead — the automatic equivalent of `OMP_NO_WEBP=1`.
 */
export function modelLacksWebpSupport(
	model: Pick<Model, "provider" | "api" | "imageInputDecoder"> | undefined,
): boolean {
	if (!model) return false;
	return (
		model.imageInputDecoder === "stb" ||
		model.provider === "ollama" ||
		model.provider === "ollama-cloud" ||
		model.provider === "llama.cpp" ||
		model.provider === "lm-studio" ||
		model.provider === "local-server" ||
		model.api === "ollama-chat"
	);
}

/**
 * `true` when `model` cannot decode WebP, otherwise `undefined` so the
 * `OMP_NO_WEBP` env fallback in {@link resizeImage} still applies. Feed straight
 * into {@link ImageResizeOptions.excludeWebP}.
 */
export function webpExclusionForModel(model: Pick<Model, "provider" | "api"> | undefined): true | undefined {
	return modelLacksWebpSupport(model) ? true : undefined;
}

export class ImageInputTooLargeError extends Error {
	readonly bytes: number;
	readonly maxBytes: number;

	constructor(bytes: number, maxBytes: number) {
		super(`Image file too large: ${formatBytes(bytes)} exceeds ${formatBytes(maxBytes)} limit.`);
		this.name = "ImageInputTooLargeError";
		this.bytes = bytes;
		this.maxBytes = maxBytes;
	}
}

/**
 * Raised when image bytes cannot be decoded — a truncated stream, a payload
 * with a hole in the middle, or bytes that are not the container they claim.
 * Failing at ingress keeps them out of the transcript, where they would
 * otherwise be persisted and rejected by the provider on every later request,
 * with no way to resume the session.
 */
export class InvalidImageDataError extends Error {
	readonly reason: string;

	constructor(label: string, mimeType: string, reason: string) {
		super(`${label} is not a decodable ${mimeType} image: ${reason}`);
		this.name = "InvalidImageDataError";
		this.reason = reason;
	}
}

/**
 * Smallest raster the decode probe terminates into. The decode is the oracle,
 * so the output size cannot change the verdict — a 1x1 sink keeps the check
 * from allocating a full-size pixel buffer, a full-size PNG, and a base64
 * string for a payload that may be up to {@link MAX_IMAGE_INPUT_BYTES}.
 */
const DECODE_PROBE_EDGE_PX = 1;

/**
 * Whether a JPEG stream reaches an EOI marker.
 *
 * `Bun.Image` renders a truncated JPEG by padding the rows its missing scan
 * data never covered, so a successful decode cannot tell a complete file from
 * one cut mid-scan. Strict decoders — the ones behind vision providers — reject
 * those bytes with "unsupported image", and the provider fails the whole
 * request. Walk the marker structure instead: segments carry their length, and
 * entropy-coded scan data is skipped by JPEG's byte-stuffing rules, so an EOI
 * inside an embedded thumbnail cannot be mistaken for the file's end. Metadata
 * appended after the EOI (MPF, motion photos) still passes.
 */
function jpegStreamIsComplete(bytes: Uint8Array): boolean {
	if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
	let offset = 2;
	while (offset < bytes.length) {
		if (bytes[offset] !== 0xff) return false;
		let markOffset = offset + 1;
		while (markOffset < bytes.length && bytes[markOffset] === 0xff) markOffset++;
		if (markOffset >= bytes.length) return false;
		const marker = bytes[markOffset];
		if (marker === 0xd9) return true;
		offset = markOffset + 1;
		if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
		if (marker === 0xd8) return false;
		if (offset + 1 >= bytes.length) return false;
		const segmentLength = (bytes[offset] << 8) | bytes[offset + 1];
		if (segmentLength < 2) return false;
		offset += segmentLength;
		if (offset > bytes.length) return false;
		if (marker === 0xda) {
			// Entropy-coded data: 0xFF is stuffed as FF00, restart markers are
			// standalone, and every other following byte opens the next segment.
			while (true) {
				const next = bytes.indexOf(0xff, offset);
				if (next < 0) return false;
				let scan = next + 1;
				while (scan < bytes.length && bytes[scan] === 0xff) scan++;
				if (scan >= bytes.length) return false;
				const code = bytes[scan];
				if (code === 0x00 || (code >= 0xd0 && code <= 0xd7)) {
					offset = scan + 1;
					continue;
				}
				offset = next;
				break;
			}
		}
	}
	return false;
}

/** The `length` ASCII characters of `bytes` at `offset`: a format's magic or a chunk's type. */
function fourcc(bytes: Uint8Array, offset: number, length = 4): string {
	return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

/** The little-endian uint32 at `offset`. */
function readUint32LE(bytes: Uint8Array, offset: number): number {
	return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

/**
 * First frame of an animated (`VP8X` + `ANMF`) WebP as a standalone still image, or `undefined` when the bytes are not
 * an animated WebP with a parseable first frame.
 *
 * The probe decoder ({@link imageDecodeFailureReason}) reads only the first frame of an animation, but strict provider
 * decoders accept the whole file, so the probe decodes the frame it can see: the RIFF walk pulls the first `ANMF`
 * payload's bitstream chunk (`VP8 `/`VP8L`, after its optional `ALPH`) and rewraps it as a simple still WebP, whose
 * bitstream carries its own dimensions.
 */
export function animatedWebpFirstFrame(bytes: Uint8Array): Uint8Array | undefined {
	if (bytes.length < 16 || fourcc(bytes, 0) !== "RIFF" || fourcc(bytes, 8) !== "WEBP") return undefined;
	let offset = 12;
	while (offset + 8 <= bytes.length) {
		const type = fourcc(bytes, offset);
		const size = readUint32LE(bytes, offset + 4);
		const payload = offset + 8;
		if (payload + size > bytes.length) return undefined;
		if (type === "ANMF") {
			// Frame header: X, Y, width-1, height-1, duration (uint24 each) and a flags byte.
			let inner = payload + 16;
			const frameEnd = payload + size;
			while (inner + 8 <= frameEnd) {
				const innerType = fourcc(bytes, inner);
				const innerSize = readUint32LE(bytes, inner + 4);
				const chunkEnd = inner + 8 + innerSize;
				if (chunkEnd > frameEnd) return undefined;
				if (innerType === "VP8 " || innerType === "VP8L") {
					const padded = innerSize + (innerSize & 1);
					const out = new Uint8Array(12 + 8 + padded);
					out.set(Buffer.from("RIFF"));
					out[4] = (4 + 8 + padded) & 0xff;
					out[5] = ((4 + 8 + padded) >>> 8) & 0xff;
					out[6] = ((4 + 8 + padded) >>> 16) & 0xff;
					out[7] = ((4 + 8 + padded) >>> 24) & 0xff;
					out.set(Buffer.from("WEBP"), 8);
					out.set(bytes.subarray(inner, chunkEnd), 12);
					return out;
				}
				inner = chunkEnd + (innerSize & 1);
			}
			return undefined;
		}
		offset = payload + size + (size & 1);
	}
	return undefined;
}

/**
 * Why an image cannot be decoded, or `null` when it decodes.
 *
 * A full decode is the only check that matches what vision backends accept: a
 * middle-elided PNG keeps its signature, its header, and even a well-formed
 * `IEND` trailer, so header sniffing and chunk-framing walks both pass it —
 * while real-world images that decoders render happily do have odd framing, so
 * a structural walk rejects payloads providers accept. Decoding is the ground
 * truth on both sides. Callers on hot paths must cache the verdict.
 */
export async function imageDecodeFailureReason(image: ImageContent): Promise<string | null> {
	const decoded = decodeBase64ImageData(image.data);
	if (decoded.reason !== undefined) return decoded.reason;
	const { bytes } = decoded;
	const detected = parseImageMetadata(bytes);
	if (detected && detected.mimeType !== image.mimeType.toLowerCase()) {
		return `declared ${image.mimeType} but contains ${detected.mimeType}`;
	}
	if (image.mimeType.toLowerCase() === "image/jpeg" && !jpegStreamIsComplete(bytes)) {
		return "truncated JPEG data: no EOI marker";
	}
	try {
		// Decode in full (that is what catches a hole in the compressed stream),
		// then terminate into a 1x1 raster's bytes instead of re-encoding at the
		// source dimensions and base64-ing a result nobody reads.
		await new Bun.Image(bytes).resize(DECODE_PROBE_EDGE_PX, DECODE_PROBE_EDGE_PX).png().bytes();
		return null;
	} catch (error) {
		const raw = error instanceof Error ? error.message : String(error);
		// The probe decoder reads only the first frame of an animation, so a well-formed animated WebP fails it while
		// the strict decoders behind vision providers accept the whole file. Decode the first frame instead before
		// calling the file corrupt.
		if (image.mimeType.toLowerCase() === "image/webp") {
			const frame = animatedWebpFirstFrame(bytes);
			if (frame !== undefined) {
				try {
					await new Bun.Image(frame).resize(DECODE_PROBE_EDGE_PX, DECODE_PROBE_EDGE_PX).png().bytes();
					return null;
				} catch {
					return raw;
				}
			}
		}
		return raw;
	}
}

export async function ensureSupportedImageInput(image: ImageContent): Promise<ImageContent | null> {
	if (SUPPORTED_INPUT_IMAGE_MIME_TYPES.has(image.mimeType)) {
		return image;
	}
	try {
		return await convertImageToPng(image);
	} catch {
		return null;
	}
}
