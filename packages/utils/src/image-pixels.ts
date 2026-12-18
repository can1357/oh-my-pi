import { encodeRawPng } from "./png-encode";

function readUint32BE(buffer: Uint8Array, offset: number): number {
	return ((buffer[offset] << 24) | (buffer[offset + 1] << 16) | (buffer[offset + 2] << 8) | buffer[offset + 3]) >>> 0;
}

/** Read a PNG's declared dimensions without decoding its pixels. */
export function readPngHeaderDimensions(buffer: Uint8Array) {
	if (buffer.length < 24) return undefined;
	if (readUint32BE(buffer, 0) !== 0x89504e47 || readUint32BE(buffer, 4) !== 0x0d0a1a0a) return undefined;
	if (readUint32BE(buffer, 8) !== 13 || readUint32BE(buffer, 12) !== 0x49484452) return undefined;
	const width = readUint32BE(buffer, 16);
	const height = readUint32BE(buffer, 20);
	if (width === 0 || height === 0) return undefined;
	return { width, height, mimeType: "image/png" };
}

/**
 * Whether `input`'s container can hold translucent pixels: anything but a JPEG or a PNG
 * without an alpha channel or `tRNS` transparency.
 */
function mayHaveAlpha(input: Uint8Array): boolean {
	if (input[0] === 0xff && input[1] === 0xd8) return false;
	if (!readPngHeaderDimensions(input)) return true;
	const colorType = input[25];
	if (colorType === 4 || colorType === 6) return true;
	for (let offset = 33; offset + 8 <= input.length; offset += 12 + readUint32BE(input, offset)) {
		const type = String.fromCharCode(...input.subarray(offset + 4, offset + 8));
		if (type === "tRNS") return true;
		if (type === "IDAT") return false;
	}
	return false;
}

/** 8-bit RGBA pixels, row-major. */
export interface RgbaPixels {
	width: number;
	height: number;
	pixels: Uint8Array;
}

/**
 * `image`'s pixels as RGBA (opaque when it decodes to RGB). `Bun.Image` has no raw output,
 * so this reads its uncompressed PNG, whose rows it leaves unfiltered; `undefined` for any
 * other layout.
 */
export async function readRgba(image: Bun.Image): Promise<RgbaPixels | undefined> {
	const png = (await image.png({ compressionLevel: 0 }).bytes()) as Uint8Array<ArrayBuffer>;
	const width = readUint32BE(png, 16);
	const height = readUint32BE(png, 20);
	const channels = png[25] === 6 ? 4 : png[25] === 2 ? 3 : 0;
	if (!channels || png[24] !== 8 || png[28] !== 0) return undefined;
	// Bun emits many small IDAT chunks. The PNG is private to this readback; gather
	// their zlib stream in its own buffer, always writing behind the next chunk.
	let length = 0;
	for (let offset = 33; offset + 12 <= png.length;) {
		const size = readUint32BE(png, offset);
		if (readUint32BE(png, offset + 4) === 0x49444154) {
			png.copyWithin(length, offset + 8, offset + 8 + size);
			length += size;
		}
		offset += 12 + size;
	}
	const stride = width * channels;
	// This is our native encoder's zlib stream, not untrusted input. Skip its
	// two-byte header and four-byte Adler-32 footer for one-shot raw inflate.
	const raw = Bun.inflateSync(png.subarray(2, length - 4), { library: "libdeflate" });
	if (raw.length !== (stride + 1) * height) return undefined;
	if (channels === 4) {
		for (let y = 0; y < height; y++) {
			const row = y * (stride + 1);
			if (raw[row] !== 0) return undefined;
			raw.copyWithin(y * stride, row + 1, row + 1 + stride);
		}
		return { width, height, pixels: raw.subarray(0, height * stride) };
	}
	const pixels = new Uint8Array(width * 4 * height);
	let out = 0;
	for (let row = 0; row < raw.length; row += stride + 1) {
		if (raw[row] !== 0) return undefined;
		for (let i = row + 1, end = i + stride; i < end; i += 3) {
			pixels[out++] = raw[i];
			pixels[out++] = raw[i + 1];
			pixels[out++] = raw[i + 2];
			pixels[out++] = 255;
		}
	}
	return { width, height, pixels };
}

/** Centre an image on the requested canvas, extending its corner, padding with transparency or filling holes. */
export function centeredPng(
	source: RgbaPixels,
	width: number,
	height: number,
	background: "corner" | "transparent" | number,
): Uint8Array {
	let pixels = source.pixels;
	if (source.width !== width || source.height !== height) {
		const left = (width - source.width) >> 1;
		const top = (height - source.height) >> 1;
		pixels = new Uint8Array(width * height * 4);
		if (background === "corner") {
			pixels.set(source.pixels.subarray(0, 4));
			const fill = new Uint32Array(pixels.buffer);
			fill.fill(fill[0]);
		}
		const stride = source.width * 4;
		for (let y = 0; y < source.height; y++) {
			pixels.set(source.pixels.subarray(y * stride, (y + 1) * stride), ((top + y) * width + left) * 4);
		}
	}
	if (typeof background === "number") {
		// Only fill fully transparent holes. The output encoder composites partial coverage.
		for (let i = 0; i < pixels.length; i += 4) {
			if (pixels[i + 3] !== 0) continue;
			pixels[i] = background >> 16;
			pixels[i + 1] = (background >> 8) & 255;
			pixels[i + 2] = background & 255;
			pixels[i + 3] = 255;
		}
	}
	return encodeRawPng(pixels, width, height, 4);
}

/**
 * `input` with its color premultiplied by alpha, as an uncompressed PNG for `Bun.Image` to
 * resample, when some pixel is translucent; `undefined` when every pixel is opaque.
 */
export async function premultipliedPng(input: Uint8Array): Promise<Uint8Array | undefined> {
	if (!mayHaveAlpha(input)) return undefined;
	const source = await readRgba(new Bun.Image(input));
	if (!source) return undefined;
	const { pixels } = source;
	let translucent = false;
	for (let i = 0; i < pixels.length; i += 4) {
		const alpha = pixels[i + 3];
		if (alpha === 255) continue;
		translucent = true;
		for (let c = i; c < i + 3; c++) pixels[c] = Math.round((pixels[c] * alpha) / 255);
	}
	return translucent ? encodeRawPng(pixels, source.width, source.height, 4, 0) : undefined;
}

/** Undoes premultiplication on resampled RGBA; a channel the kernel's overshoot left above alpha clamps to full. */
function unpremultiply(pixels: Uint8Array): void {
	for (let i = 0; i < pixels.length; i += 4) {
		const alpha = pixels[i + 3];
		if (alpha === 255) continue;
		for (let c = i; c < i + 3; c++) {
			pixels[c] = alpha === 0 ? 0 : Math.min(255, Math.round((pixels[c] * 255) / alpha));
		}
	}
}

/** Resize with coverage-weighted colour. A caller trying several sizes can reuse the premultiplied source. */
export async function resizeRgba(
	input: Uint8Array,
	width: number,
	height: number,
	premultiplied?: Uint8Array,
): Promise<RgbaPixels> {
	const weighted = premultiplied ?? (await premultipliedPng(input));
	const resized = await readRgba(new Bun.Image(weighted ?? input).resize(width, height));
	if (!resized) throw new Error("Could not read the resized image as RGB(A)");
	if (weighted) unpremultiply(resized.pixels);
	return resized;
}
