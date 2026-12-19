import type * as Zlib from "node:zlib";

let zlib: typeof Zlib | undefined;

export const PNG_SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

/**
 * Encode 8-bit RGB (3 channels) or RGBA (4 channels) pixels as a non-interlaced PNG,
 * deflated at `level` (0 stores, for an intermediate decoded right away).
 */
export function encodeRawPng(pixels: Uint8Array, width: number, height: number, channels: 3 | 4, level = -1): Buffer {
	const stride = width * channels;
	const scanlines = Buffer.allocUnsafe((stride + 1) * height);
	const source = Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength);
	let previous: Buffer | undefined;
	let repeatedRows = 0;
	for (let row = 0; row < height; row++) {
		const offset = row * (stride + 1);
		const line = source.subarray(row * stride, (row + 1) * stride);
		if (level === 0 || !previous) {
			scanlines[offset] = 0;
			scanlines.set(line, offset + 1);
		} else {
			// PNG's Up filter turns flat UI regions into runs of zeroes and keeps photo
			// gradients compact even with the fast compressor.
			scanlines[offset] = 2;
			if (line.equals(previous)) {
				scanlines.fill(0, offset + 1, offset + 1 + stride);
				repeatedRows++;
			} else {
				for (let x = 0; x < stride; x++) scanlines[offset + 1 + x] = line[x] - previous[x];
			}
		}
		previous = line;
	}

	// zlib's match finder is faster and smaller for mostly repeated UI rows; use
	// fast libdeflate for mixed imagery. Honor explicit zlib levels, including
	// stored intermediates: allow for a 5-byte block header per 16 KiB plus framing
	// to emit those in one write rather than gathering many small output buffers.
	const rawDeflate = level === -1 && repeatedRows <= height / 2;
	let compressed: Uint8Array;
	if (rawDeflate) {
		compressed = Bun.deflateSync(scanlines, { library: "libdeflate", level: 1 });
	} else {
		zlib ??= require("node:zlib") as typeof Zlib;
		const chunkSize =
			level === 0 ? Math.max(64, scanlines.length + 5 * Math.ceil(scanlines.length / 16384) + 16) : undefined;
		compressed = zlib.deflateSync(scanlines, { level: level === -1 ? 4 : level, chunkSize });
	}
	const idatLength = compressed.length + (rawDeflate ? 6 : 0);
	const ihdr = PNG_SIGNATURE.length;
	const idat = ihdr + 12 + 13;
	const iend = idat + 12 + idatLength;
	const png = Buffer.allocUnsafe(iend + 12);
	png.set(PNG_SIGNATURE);
	png.writeUInt32BE(width, ihdr + 8);
	png.writeUInt32BE(height, ihdr + 12);
	png[ihdr + 16] = 8;
	png[ihdr + 17] = channels === 3 ? 2 : 6;
	png.fill(0, ihdr + 18, ihdr + 21);
	finishChunk(png, ihdr, "IHDR", 13);
	if (rawDeflate) {
		// Supply IDAT's zlib envelope: a 32 KiB window, no dictionary, and Adler-32.
		png.writeUInt16BE(0x7801, idat + 8);
		png.set(compressed, idat + 10);
		png.writeUInt32BE(Bun.hash.adler32(scanlines), idat + 10 + compressed.length);
	} else {
		png.set(compressed, idat + 8);
	}
	finishChunk(png, idat, "IDAT", idatLength);
	finishChunk(png, iend, "IEND", 0);
	return png;
}

function finishChunk(png: Buffer, offset: number, type: string, length: number): void {
	png.writeUInt32BE(length, offset);
	png.write(type, offset + 4, 4, "ascii");
	const end = offset + 8 + length;
	png.writeUInt32BE(Bun.hash.crc32(png.subarray(offset + 4, end)), end);
}
