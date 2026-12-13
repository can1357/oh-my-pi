import { expect, it } from "bun:test";
import { unicodeCompactionGlyphs } from "@oh-my-pi/pi-tui/theme/compaction-symbols";

/**
 * Pictograph wide ranges of xterm.js's Unicode 11 provider (`@xterm/addon-unicode11`,
 * `HIGH_WIDE`), the table VS Code and Orca measure with. A pictograph outside it
 * advances one cell there while `Bun.stringWidth` counts two.
 */
const XTERM_UNICODE11_WIDE_PICTOGRAPHS: readonly (readonly [number, number])[] = [
	[0x1f300, 0x1f320],
	[0x1f32d, 0x1f335],
	[0x1f337, 0x1f37c],
	[0x1f37e, 0x1f393],
	[0x1f3a0, 0x1f3ca],
	[0x1f3cf, 0x1f3d3],
	[0x1f3e0, 0x1f3f0],
	[0x1f3f4, 0x1f3f4],
	[0x1f3f8, 0x1f43e],
	[0x1f440, 0x1f440],
	[0x1f442, 0x1f4fc],
	[0x1f4ff, 0x1f53d],
	[0x1f54b, 0x1f54e],
	[0x1f550, 0x1f567],
	[0x1f57a, 0x1f57a],
	[0x1f595, 0x1f596],
	[0x1f5a4, 0x1f5a4],
	[0x1f5fb, 0x1f64f],
	[0x1f680, 0x1f6c5],
	[0x1f6cc, 0x1f6cc],
	[0x1f6d0, 0x1f6d2],
	[0x1f6d5, 0x1f6d5],
	[0x1f6eb, 0x1f6ec],
	[0x1f6f4, 0x1f6fa],
	[0x1f7e0, 0x1f7eb],
	[0x1f90d, 0x1f971],
	[0x1f973, 0x1f976],
	[0x1f97a, 0x1f9a2],
	[0x1f9a5, 0x1f9aa],
	[0x1f9ae, 0x1f9ca],
	[0x1f9cd, 0x1f9ff],
	[0x1fa70, 0x1fa73],
	[0x1fa78, 0x1fa7a],
	[0x1fa80, 0x1fa82],
	[0x1fa90, 0x1fa95],
];

// The pending-compaction badge sits on the composer's caret row (#22804): a glyph the
// terminal advances narrower than omp measures leaves the caret a cell past the text.
it("draws every wide compaction glyph wide in xterm.js's Unicode 11 table", () => {
	const narrowInXterm: string[] = [];
	for (const key in unicodeCompactionGlyphs) {
		const glyph = unicodeCompactionGlyphs[key]!;
		if (Bun.stringWidth(glyph) !== 2) continue;
		const cp = glyph.codePointAt(0)!;
		if (!XTERM_UNICODE11_WIDE_PICTOGRAPHS.some(([lo, hi]) => cp >= lo && cp <= hi)) narrowInXterm.push(key);
	}
	expect(narrowInXterm).toEqual([]);
});
