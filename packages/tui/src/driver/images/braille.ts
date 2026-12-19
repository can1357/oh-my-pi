import { encodeRawPng } from "@oh-my-pi/pi-utils/png-encode";
import type { CellSize } from "./fit";
import type { ImageSource } from "./store";

// Unicode numbers the first three dots down each column, then the bottom pair.
const LEFT = [1, 2, 4, 64] as const;
const RIGHT = [8, 16, 32, 128] as const;

interface Cycle {
	readonly glyphs: string;
	readonly first: number;
	readonly last: number;
}

const cycles = new WeakMap<readonly string[], Cycle | null>();

/** Measure the entire cycle, never an individual frame: a travelling dot must keep travelling. */
export function brailleCycle(frames: readonly string[]): Cycle | null {
	const cached = cycles.get(frames);
	if (cached !== undefined) return cached;
	let dots = 0;
	for (const frame of frames) {
		const bits = frame.charCodeAt(0) - 0x2800;
		if (frame.length !== 1 || bits < 0 || bits > 0xff) {
			cycles.set(frames, null);
			return null;
		}
		dots |= bits;
	}
	const occupied = (left: number, row: number) => (dots & (left | RIGHT[row]!)) !== 0;
	const first = LEFT.findIndex(occupied);
	const last = LEFT.findLastIndex(occupied);
	// Empty and already centered cycles are better left as ordinary, selectable text.
	const cycle = first < 0 || first + last === 3 ? null : { glyphs: frames.join(""), first, last };
	cycles.set(frames, cycle);
	return cycle;
}

/** One transparent column of cells with Ghostty's square dots and integer spacing. */
export function brailleSheet(key: string, { w, h }: CellSize, cycle: Cycle, color: string): ImageSource {
	// Match Ghostty's font/sprite/draw/braille.zig: spare pixels grow gaps before margins.
	const gapX = Math.floor(w / 4);
	const gapY = Math.floor(h / 8);
	const dot = Math.min(gapX, gapY);
	const roomX = w - 2 * dot - gapX;
	const marginX = Math.min(Math.floor(roomX / 2), Math.max(1, Math.floor(gapX / 2)));
	const spareX = roomX - 2 * marginX;
	const spareY = h - 4 * dot - 3 * gapY - 2 * Math.max(1, Math.floor(gapY / 2));
	const dx = dot + gapX + (spareX >= 1 ? 1 : 0);
	const dy = dot + gapY + (spareY >= 3 ? 1 : 0);
	const left = marginX + (spareX >= 3 ? 1 : 0);
	const { glyphs, first, last } = cycle;
	const top = Math.floor((h - dot - (last - first) * dy) / 2);
	const heightPx = h * glyphs.length;
	const pixels = Buffer.alloc(w * heightPx * 4);
	const { r, g, b } = Bun.color(color, "{rgb}")!;
	const rgba = Buffer.of(r, g, b, 255);
	for (let frame = 0; frame < glyphs.length; frame++) {
		const bits = glyphs.charCodeAt(frame) - 0x2800;
		for (let row = first; row <= last; row++) {
			const y = frame * h + top + (row - first) * dy;
			for (let column = 0; column < 2; column++) {
				if (!(bits & (column === 0 ? LEFT : RIGHT)[row]!)) continue;
				const x = left + column * dx;
				for (let py = y; py < y + dot; py++) {
					const start = (py * w + x) * 4;
					pixels.fill(rgba, start, start + dot * 4);
				}
			}
		}
	}
	const data = encodeRawPng(pixels, w, heightPx, 4).toString("base64");
	return { key, data, mime: "image/png", widthPx: w, heightPx };
}
