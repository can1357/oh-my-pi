/**
 * A small animated GIF encoder for omp Wrapped's share GIF. Every frame maps to one fixed palette: 6 levels per
 * channel (216 colours) with a 4×4 ordered dither, the look Tern's retro filter gives the deck. The dither
 * depends only on the pixel's place, so an unchanged region maps to the same indices frame after frame: each
 * frame stores only the rectangle that changed, unchanged pixels inside it transparent, and a frame identical to
 * the one before extends that frame's delay instead.
 */

/** Palette index of transparent pixels (after the 216 colours). */
const TRANSPARENT = 216;
const LEVEL = 51;
/** The 4×4 Bayer matrix, as offsets of −½…+½ of one palette step. */
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(v => ((v + 0.5) / 16 - 0.5) * LEVEL);

/** GIF LZW limits: 12-bit codes, 8-bit pixels. */
const MAX_CODE = 4095;
const CLEAR = 256;
const END = 257;

/** Bytes appended to a growing buffer. */
class ByteSink {
	#bytes = new Uint8Array(1 << 16);
	length = 0;

	#room(n: number): void {
		if (this.length + n <= this.#bytes.length) return;
		let size = this.#bytes.length * 2;
		while (size < this.length + n) size *= 2;
		const grown = new Uint8Array(size);
		grown.set(this.#bytes.subarray(0, this.length));
		this.#bytes = grown;
	}

	byte(b: number): void {
		this.#room(1);
		this.#bytes[this.length++] = b;
	}

	u16(v: number): void {
		this.byte(v & 0xff);
		this.byte((v >> 8) & 0xff);
	}

	bytes(data: ArrayLike<number>): void {
		this.#room(data.length);
		this.#bytes.set(data, this.length);
		this.length += data.length;
	}

	/** The bytes written, copied out. */
	take(): Uint8Array<ArrayBuffer> {
		return this.#bytes.slice(0, this.length);
	}
}

/** A frame waiting for its delay to settle (the next frame may be identical and extend it). */
interface Pending {
	indices: Uint8Array;
	delayMs: number;
}

/** Writes a looping animated GIF of `width`×`height` frames of RGBA pixels. */
export class GifWriter {
	readonly width: number;
	readonly height: number;
	readonly #out = new ByteSink();
	/** The last frame written: what the viewer shows under the next one. */
	#shown: Uint8Array | undefined;
	#pending: Pending | undefined;
	/** LZW dictionary keyed by `prefix << 8 | byte`; an entry counts only when its stamp is the current one. */
	readonly #codes = new Uint16Array((MAX_CODE + 1) << 8);
	readonly #stamps = new Uint32Array((MAX_CODE + 1) << 8);
	#stamp = 0;

	constructor(width: number, height: number) {
		this.width = width;
		this.height = height;
		const out = this.#out;
		out.bytes(new TextEncoder().encode("GIF89a"));
		out.u16(width);
		out.u16(height);
		out.byte(0xf7); // global colour table of 256 entries, 8-bit colour resolution
		out.byte(0);
		out.byte(0);
		for (let i = 0; i < 256; i++) {
			if (i < TRANSPARENT) out.bytes([Math.floor(i / 36) * LEVEL, (Math.floor(i / 6) % 6) * LEVEL, (i % 6) * LEVEL]);
			else out.bytes([0, 0, 0]);
		}
		// NETSCAPE2.0: loop forever.
		out.bytes([0x21, 0xff, 0x0b]);
		out.bytes(new TextEncoder().encode("NETSCAPE2.0"));
		out.bytes([3, 1, 0, 0, 0]);
	}

	/** Add a frame of RGBA `pixels` (`width`×`height`, alpha ignored) shown for `delayMs`. */
	add(pixels: Uint8Array, delayMs: number): void {
		if (pixels.length !== this.width * this.height * 4)
			throw new Error(`GIF frame is ${pixels.length} bytes, expected ${this.width * this.height * 4}`);
		const indices = this.#quantize(pixels);
		const pending = this.#pending;
		if (pending && Buffer.compare(pending.indices, indices) === 0) {
			pending.delayMs += delayMs;
			return;
		}
		if (pending) this.#write(pending);
		this.#pending = { indices, delayMs };
	}

	/** The finished GIF. */
	finish(): Uint8Array<ArrayBuffer> {
		if (this.#pending) this.#write(this.#pending);
		this.#pending = undefined;
		this.#out.byte(0x3b);
		return this.#out.take();
	}

	#quantize(pixels: Uint8Array): Uint8Array {
		const { width, height } = this;
		const indices = new Uint8Array(width * height);
		for (let y = 0, p = 0; y < height; y++) {
			const row = (y & 3) << 2;
			for (let x = 0; x < width; x++, p++) {
				const d = BAYER[row | (x & 3)]!;
				const r = level(pixels[p * 4]! + d);
				const g = level(pixels[p * 4 + 1]! + d);
				const b = level(pixels[p * 4 + 2]! + d);
				indices[p] = r * 36 + g * 6 + b;
			}
		}
		return indices;
	}

	#write(frame: Pending): void {
		const { width } = this;
		const shown = this.#shown;
		let left = 0;
		let top = 0;
		let right = width - 1;
		let bottom = this.height - 1;
		if (shown) {
			left = width;
			top = this.height;
			right = -1;
			bottom = -1;
			for (let i = 0; i < frame.indices.length; i++) {
				if (frame.indices[i] === shown[i]) continue;
				const x = i % width;
				const y = (i - x) / width;
				if (x < left) left = x;
				if (x > right) right = x;
				if (y < top) top = y;
				bottom = y;
			}
			// Identical frames merge before they get here; keep one pixel so the delay still has a frame.
			if (right < 0) left = top = right = bottom = 0;
		}
		const w = right - left + 1;
		const h = bottom - top + 1;
		const rect = new Uint8Array(w * h);
		for (let y = 0; y < h; y++) {
			const from = (top + y) * width + left;
			for (let x = 0; x < w; x++) {
				const index = frame.indices[from + x]!;
				rect[y * w + x] = shown && shown[from + x] === index ? TRANSPARENT : index;
			}
		}
		const out = this.#out;
		// Graphic control: keep the frame under the next one, delay in centiseconds, transparent index.
		out.bytes([0x21, 0xf9, 4, (1 << 2) | 1]);
		out.u16(Math.max(2, Math.round(frame.delayMs / 10)));
		out.byte(TRANSPARENT);
		out.byte(0);
		out.byte(0x2c);
		out.u16(left);
		out.u16(top);
		out.u16(w);
		out.u16(h);
		out.byte(0);
		this.#lzw(rect);
		this.#shown = frame.indices;
	}

	/** `pixels` as LZW image data in sub-blocks (minimum code size 8). */
	#lzw(pixels: Uint8Array): void {
		const out = this.#out;
		out.byte(8);
		const block = new Uint8Array(255);
		let fill = 0;
		let bits = 0;
		let acc = 0;
		let size = 9;
		const emit = (code: number) => {
			acc |= code << bits;
			bits += size;
			while (bits >= 8) {
				block[fill++] = acc & 0xff;
				acc >>>= 8;
				bits -= 8;
				if (fill === 255) {
					out.byte(255);
					out.bytes(block);
					fill = 0;
				}
			}
		};
		const codes = this.#codes;
		const stamps = this.#stamps;
		let next = END + 1;
		let stamp = ++this.#stamp;
		emit(CLEAR);
		let prefix = pixels[0]!;
		for (let i = 1; i < pixels.length; i++) {
			const byte = pixels[i]!;
			const key = (prefix << 8) | byte;
			if (stamps[key] === stamp) {
				prefix = codes[key]!;
				continue;
			}
			emit(prefix);
			if (next <= MAX_CODE) {
				// The decoder grows its code size one code later than the encoder adds the entry.
				if (next === 1 << size && size < 12) size++;
				stamps[key] = stamp;
				codes[key] = next++;
			} else {
				emit(CLEAR);
				size = 9;
				next = END + 1;
				stamp = ++this.#stamp;
			}
			prefix = byte;
		}
		emit(prefix);
		emit(END);
		if (bits > 0) {
			block[fill++] = acc & 0xff;
			if (fill === 255) {
				out.byte(255);
				out.bytes(block);
				fill = 0;
			}
		}
		if (fill > 0) {
			out.byte(fill);
			out.bytes(block.subarray(0, fill));
		}
		out.byte(0);
	}
}

/** The nearest of the 6 palette levels to `v`. */
function level(v: number): number {
	return v <= 0 ? 0 : v >= 255 ? 5 : Math.round(v / LEVEL);
}
