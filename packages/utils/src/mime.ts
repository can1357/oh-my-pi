import { peekFile, peekFileSync } from "./peek-file";

export const IMAGE_METADATA_HEADER_BYTES = 256 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const WEBP_RIFF_MAGIC = Buffer.from([0x52, 0x49, 0x46, 0x46]);
const WEBP_MAGIC = Buffer.from([0x57, 0x45, 0x42, 0x50]);
const PNG_IHDR = Buffer.from("IHDR");
const GIF87A = Buffer.from("GIF87a");
const GIF89A = Buffer.from("GIF89a");
const WEBP_VP8X = Buffer.from("VP8X");
const WEBP_VP8L = Buffer.from("VP8L");
const WEBP_VP8 = Buffer.from("VP8 ");
const FTYP = Buffer.from("ftyp");

export const SUPPORTED_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export type ImageMetadata =
	| { mimeType: "image/png"; width?: number; height?: number; channels?: number; hasAlpha?: boolean }
	| { mimeType: "image/jpeg"; width?: number; height?: number; channels?: number; hasAlpha?: false }
	| { mimeType: "image/gif"; width?: number; height?: number; channels?: 3; hasAlpha?: never }
	| { mimeType: "image/webp"; width?: number; height?: number; channels?: number; hasAlpha?: boolean };

function magicEquals(header: Uint8Array, offset: number, magic: Buffer): boolean {
	if (header.length < offset + magic.length) {
		return false;
	}
	return magic.equals(header.subarray(offset, offset + magic.length));
}

function parsePngMetadata(header: Uint8Array): ImageMetadata | null {
	if (!magicEquals(header, 0, PNG_MAGIC)) return null;
	if (!magicEquals(header, 12, PNG_IHDR)) return { mimeType: "image/png" };
	if (header.length < 26) return { mimeType: "image/png" };

	const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
	const width = view.getUint32(16, false);
	const height = view.getUint32(20, false);
	const colorType = view.getUint8(25);
	if (colorType === 0) return { mimeType: "image/png", width, height, channels: 1, hasAlpha: false };
	if (colorType === 2) return { mimeType: "image/png", width, height, channels: 3, hasAlpha: false };
	if (colorType === 3) return { mimeType: "image/png", width, height, channels: 3 };
	if (colorType === 4) return { mimeType: "image/png", width, height, channels: 2, hasAlpha: true };
	if (colorType === 6) return { mimeType: "image/png", width, height, channels: 4, hasAlpha: true };
	return { mimeType: "image/png", width, height };
}

function parseJpegMetadata(byteAt: (offset: number) => number | undefined): ImageMetadata {
	const readUint16 = (offset: number) => {
		const high = byteAt(offset);
		const low = byteAt(offset + 1);
		return high === undefined || low === undefined ? undefined : (high << 8) | low;
	};

	let offset = 2;
	while (byteAt(offset++) === 0xff) {
		let marker = byteAt(offset++);
		// Marker prefixes can be padded with any number of 0xff bytes.
		while (marker === 0xff) marker = byteAt(offset++);
		if (marker === undefined || marker === 0 || marker === 0xd9 || marker === 0xda) break;
		if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;

		const segmentLength = readUint16(offset);
		if (segmentLength === undefined || segmentLength < 2) break;

		const isStartOfFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
		if (isStartOfFrame) {
			if (segmentLength < 8) break;
			const height = readUint16(offset + 3);
			const width = readUint16(offset + 5);
			const channels = byteAt(offset + 7);
			if (width === undefined || height === undefined || channels === undefined) break;
			return { mimeType: "image/jpeg", width, height, channels, hasAlpha: false };
		}

		offset += segmentLength;
	}

	return { mimeType: "image/jpeg" };
}

function parseGifMetadata(header: Uint8Array): ImageMetadata | null {
	if (!magicEquals(header, 0, GIF87A) && !magicEquals(header, 0, GIF89A)) return null;
	if (header.length < 10) return { mimeType: "image/gif" };
	const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
	return {
		mimeType: "image/gif",
		width: view.getUint16(6, true),
		height: view.getUint16(8, true),
		channels: 3,
	};
}

function parseWebpMetadata(header: Uint8Array): ImageMetadata | null {
	if (!magicEquals(header, 0, WEBP_RIFF_MAGIC)) return null;
	if (!magicEquals(header, 8, WEBP_MAGIC)) return null;

	if (magicEquals(header, 12, WEBP_VP8X)) {
		if (header.length < 30) return { mimeType: "image/webp" };
		const hasAlpha = (header[20] & 0x10) !== 0;
		const width = (header[24] | (header[25] << 8) | (header[26] << 16)) + 1;
		const height = (header[27] | (header[28] << 8) | (header[29] << 16)) + 1;
		return { mimeType: "image/webp", width, height, channels: hasAlpha ? 4 : 3, hasAlpha };
	}

	const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
	if (magicEquals(header, 12, WEBP_VP8L)) {
		if (header.length < 25) return { mimeType: "image/webp" };
		const bits = view.getUint32(21, true);
		const width = (bits & 0x3fff) + 1;
		const height = ((bits >> 14) & 0x3fff) + 1;
		const hasAlpha = ((bits >> 28) & 0x1) === 1;
		return { mimeType: "image/webp", width, height, channels: hasAlpha ? 4 : 3, hasAlpha };
	}

	if (magicEquals(header, 12, WEBP_VP8)) {
		if (header.length < 30) return { mimeType: "image/webp" };
		const width = view.getUint16(26, true) & 0x3fff;
		const height = view.getUint16(28, true) & 0x3fff;
		return { mimeType: "image/webp", width, height, channels: 3, hasAlpha: false };
	}

	return { mimeType: "image/webp" };
}

export function parseImageMetadata(header: Uint8Array): ImageMetadata | null {
	if (magicEquals(header, 0, JPEG_MAGIC)) return parseJpegMetadata(offset => header[offset]);
	return parsePngMetadata(header) ?? parseGifMetadata(header) ?? parseWebpMetadata(header);
}

/** Read image metadata directly from base64 without decoding the pixel data or skipped JPEG segments. */
export function parseBase64ImageMetadata(data: string): ImageMetadata | null {
	// 44 base64 chars yield 33 bytes; every non-JPEG header needs at most 30.
	let window = Buffer.from(data.slice(0, 44), "base64");
	if (!magicEquals(window, 0, JPEG_MAGIC)) return parseImageMetadata(window);

	let start = 0;
	return parseJpegMetadata(offset => {
		if (offset >= start + window.length) {
			// A quartet encodes three bytes. Start on its boundary and cache enough for a SOF header.
			const group = Math.floor(offset / 3);
			const encoded = 4 * group;
			if (encoded >= data.length) return undefined;
			start = 3 * group;
			window = Buffer.from(data.slice(encoded, encoded + 16), "base64");
		}
		return window[offset - start];
	});
}

/** Still images in a HEIF (ISO BMFF) container, which the image pipeline cannot decode itself. */
export type HeifImageMimeType = "image/heic" | "image/heif" | "image/avif";

const HEIF_BRAND_MIME_TYPES: Readonly<Record<string, HeifImageMimeType>> = {
	heic: "image/heic",
	heix: "image/heic",
	heim: "image/heic",
	heis: "image/heic",
	hevc: "image/heic",
	hevx: "image/heic",
	avif: "image/avif",
	avis: "image/avif",
	mif1: "image/heif",
	msf1: "image/heif",
};

/**
 * MIME type of a HEIC, AVIF or other HEIF image from the brands of its leading `ftyp` box:
 * the major brand, then the compatible brands, with the generic `mif1`/`msf1` brands last.
 */
export function parseHeifImageMimeType(header: Uint8Array): HeifImageMimeType | null {
	if (!magicEquals(header, 4, FTYP)) return null;
	const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
	const boxEnd = Math.min(view.getUint32(0, false), header.length);
	let generic: HeifImageMimeType | null = null;
	// The major brand sits at 8 and the compatible brands start at 16, after the minor version.
	for (let offset = 8; offset + 4 <= boxEnd; offset += offset === 8 ? 8 : 4) {
		const mimeType = HEIF_BRAND_MIME_TYPES[String.fromCharCode(...header.subarray(offset, offset + 4))];
		if (mimeType === "image/heif") generic ??= mimeType;
		else if (mimeType) return mimeType;
	}
	return generic;
}

/** Why base64 image data is unusable; `undefined` when it is canonical and non-empty. */
export type Base64ImageDataFailure = "invalid base64 image data" | "empty image data";

/**
 * Non-empty decoded bytes on success, or a validation failure reason, never both.
 * Check `reason` before using `bytes`; successful base64 decoding does not establish
 * that the bytes represent a supported or decodable image.
 */
export type Base64ImageDecodeResult =
	| { bytes: Buffer; reason?: never }
	| { bytes?: never; reason: Base64ImageDataFailure };

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * Validate standard base64 image data without decoding it. Padding may be omitted, but
 * present padding must be canonical, the trailing bits must be zero, and the data non-empty.
 */
export function base64ImageDataFailureReason(data: string): Base64ImageDataFailure | undefined {
	if (data.length === 0) return "empty image data";

	const match = /^([A-Za-z0-9+/]+)(={0,2})$/.exec(data);
	if (!match) return "invalid base64 image data";
	const encoded = match[1];
	const paddingLength = match[2].length;
	const remainder = encoded.length % 4;
	if (remainder === 1 || (paddingLength === 1 && remainder !== 3) || (paddingLength === 2 && remainder !== 2)) {
		return "invalid base64 image data";
	}

	const lastSextet = BASE64_ALPHABET.indexOf(encoded[encoded.length - 1]);
	if ((remainder === 2 && (lastSextet & 0b1111) !== 0) || (remainder === 3 && (lastSextet & 0b11) !== 0)) {
		return "invalid base64 image data";
	}
	return undefined;
}

/** Decode standard base64 image data under the {@link base64ImageDataFailureReason} rules. */
export function decodeBase64ImageData(data: string): Base64ImageDecodeResult {
	const reason = base64ImageDataFailureReason(data);
	if (reason) return { reason };
	return { bytes: Buffer.from(data, "base64") };
}

export function readImageMetadataSync(filePath: string, maxBytes = IMAGE_METADATA_HEADER_BYTES): ImageMetadata | null {
	return peekFileSync(filePath, maxBytes, parseImageMetadata);
}

export function readImageMetadata(
	filePath: string,
	maxBytes = IMAGE_METADATA_HEADER_BYTES,
): Promise<ImageMetadata | null> {
	return peekFile(filePath, maxBytes, parseImageMetadata);
}
