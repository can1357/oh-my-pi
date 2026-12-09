/**
 * The Pie brand for terminals and native surfaces: a cherry-pie half-block
 * mark, the plain wordmark, and the welcome intro's settling interval.
 */
import { bgSgr, type ColorDepth, fgSgr } from "@oh-my-pi/pi-tui/theme/color";

/** User-facing wordmark shared by the welcome and setup surfaces. */
export const BRAND_WORDMARK = "Pie";

/** Flat artwork colors of the cherry-pie mark, keyed by the grid characters below. */
const PALETTE: Record<string, string> = {
	o: "#F4900C", // crust rim
	d: "#A0041E", // filling
	r: "#BE1931", // cherries
	y: "#FFCC4D", // lattice
};

/**
 * Palette-indexed pixels of the cherry-pie slice, cropped flush to the artwork.
 * Two pixel rows make one terminal line (half blocks): a cell is roughly square
 * once the vertical doubling cancels the 1:2 cell aspect.
 */
const PIXELS: readonly string[] = [
	".....oo............",
	"...yyyooooo........",
	"...yyyooyyoooo.....",
	"...yyyyyyyyyyooo...",
	"..yyyyyyyyyyyyooo..",
	"..oooyyyoooyyyoooo.",
	"..oooyyyyyyyyyyyyyo",
	".yyyyyyyyyyyyyooooo",
	".yyyyyoyyyooooordro",
	".yyyyoooooorrdrrrro",
	"ooyoooorrrdrrdrrrro",
	"oorrdrrdrrrdddddroo",
	"rdrrddddrrdddrooo..",
	"rdrrdddddroooo.....",
	"rddrdroooo.........",
	"rrroooo............",
	".oo................",
	"...................",
];

/** Columns of {@link brandMarkLines}. */
export const BRAND_MARK_WIDTH = PIXELS[0]!.length;

const RESET = "\x1b[0m";

const cache = new Map<ColorDepth, readonly string[]>();

/**
 * The brand mark as ANSI half-block art: each cell carries the upper pixel as
 * the foreground color and the lower one as the background. Transparent pixels
 * fall back to the terminal default, so the mark sits flush on any background.
 */
export function brandMarkLines(depth: ColorDepth = "truecolor"): readonly string[] {
	const cached = cache.get(depth);
	if (cached) return cached;
	const fg = new Map<string, string>();
	const bg = new Map<string, string>();
	const fgOf = (ch: string): string => {
		let escape = fg.get(ch);
		if (escape === undefined) {
			escape = fgSgr(PALETTE[ch]!, depth);
			fg.set(ch, escape);
		}
		return escape;
	};
	const bgOf = (ch: string): string => {
		let escape = bg.get(ch);
		if (escape === undefined) {
			escape = bgSgr(PALETTE[ch]!, depth);
			bg.set(ch, escape);
		}
		return escape;
	};
	const lines: string[] = [];
	for (let y = 0; y < PIXELS.length; y += 2) {
		const top = PIXELS[y]!;
		const bottom = PIXELS[y + 1] ?? "";
		let line = "";
		for (let x = 0; x < BRAND_MARK_WIDTH; x++) {
			const upper = top[x] ?? ".";
			const lower = bottom[x] ?? ".";
			if (upper === "." && lower === ".") {
				line += " ";
			} else if (upper === ".") {
				line += `${fgOf(lower)}▄${RESET}`;
			} else if (lower === ".") {
				line += `${fgOf(upper)}▀${RESET}`;
			} else {
				line += `${fgOf(upper)}${bgOf(lower)}▀${RESET}`;
			}
		}
		lines.push(line);
	}
	cache.set(depth, lines);
	return lines;
}

/** Length of the welcome intro's transcript settling interval. */
export const INTRO_MS = 3000;
