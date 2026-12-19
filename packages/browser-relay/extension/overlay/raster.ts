import type { OverlayAppearance } from "../messages";

/** Vertical sprite strips for the arrow and its press ring. Each cell has the same hotspot. */
const BLADE = [
	"##",
	"###",
	"####",
	"######",
	"#######",
	"########",
	"##########",
	"###########",
	"############",
	"##############",
	"###############",
	"################",
	"##################",
	"##########",
	"##########",
	"#####.#####",
	"####..#####",
	"###....#####",
	"#......#####",
	"........#####",
	"........#####",
	".........#####",
];
// Two clear rows between poses keep Chrome from sampling the next tip at fractional zoom.
const ARROW_STRIDE = 26;
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
const OUTLINE = "#110d18";
const PAPER = "#fffaf2";
const INK = "#1c1523";
const HIGHLIGHT = "#fff3d6";
const HEAT = ["#ffbd71", "#ffa568", "#ff8d85", "#ff829d", "#ff78bd", "#ff79e6"];
const SHADOW = ["#c65a32", "#b73c62", "#b83e8d", "#7e357d"];

/** What one appearance paints in color; paper, ink and the outline are the same for every agent. */
interface Palette {
	/** The face's gradient, three stops along its diagonal. */
	fill: readonly string[];
	/** The ring's glow, inside to outside, as `#rrggbb`. */
	halo: readonly string[];
	/** The ring's dots, left to right. */
	orbit: readonly string[];
	/** The ring's three ticks, and the dark cap on each. */
	ticks: readonly string[];
	caps: readonly string[];
	/** The dark face's band between gradient and ink, in face column `u` whose gradient color is `color`. */
	dusk(u: number, color: string): string;
}

/** omp's own colors, amber to pink: Main's arrow, and every arrow an older omp draws. */
const PASS: Palette = {
	fill: ["#ffb46e", "#ff929c", "#ff7bef"],
	halo: ["#ff852c", "#ff7659", "#ff76b9"],
	orbit: HEAT.map((color, i) => `color-mix(in srgb, ${color} 75%, ${SHADOW[Math.round((i * 3) / 5)]})`),
	ticks: [HEAT[0], HEAT[4], HEAT[5]],
	caps: SHADOW,
	dusk: u => SHADOW[Math.min(3, Math.floor(u / 4))],
};

/** `color` darkened toward ink: an agent's marks, and its dark face's step from gradient to ink. */
function darken(color: string): string {
	return `color-mix(in srgb, ${color} 60%, ${INK})`;
}

/** Another agent's colors: its three stops make the gradient, the glow, the ticks and the dots. */
function palette(fill: OverlayAppearance["fill"]): Palette {
	if (!fill) return PASS;
	const stops = fill.map(rgb => `#${rgb.toString(16).padStart(6, "0")}`);
	const caps = stops.map(darken);
	return {
		fill: stops,
		halo: stops,
		orbit: stops.map((color, i) => `color-mix(in srgb, ${color} 75%, ${caps[i]})`),
		ticks: stops,
		caps,
		dusk: (_, color) => darken(color),
	};
}

/** Ordered dither, fixed to the pixel grid so moving marks don't shimmer. */
export function grain(x: number, y: number): number {
	return (BAYER[(x & 3) + (y & 3) * 4] + 0.5) / 16;
}

function diagonal(x: number, y: number): number {
	return Math.max(0, Math.min(1, (x + 0.214 * y - 3.4) / 14.6));
}

/** Sample a gradient once, not a new CSS color for every speck of every frame. */
function ramp(colors: readonly string[], stops: number[]) {
	const table = Array.from({ length: 32 }, (_, n) => {
		const t = n / 31;
		let i = 0;
		while (i < stops.length - 2 && t > stops[i + 1]) i++;
		const weight = (stops[i + 1] - t) / (stops[i + 1] - stops[i]);
		return `color-mix(in srgb, ${colors[i]} ${weight * 100}%, ${colors[i + 1]})`;
	});
	return (t: number) => table[Math.round(t * 31)];
}

function middle(face: readonly string[], caps: readonly string[]): string[] {
	return face.map(
		(color, i) => `color-mix(in srgb, ${color} 75%, ${caps[Math.round((i * (caps.length - 1)) / 2)]})`,
	);
}

/** The face sheds sparks and the caps shed embers. The trail cools from the heel back to the first cap. */
export function dragColors(fill: OverlayAppearance["fill"]) {
	const { fill: face, caps } = palette(fill);
	const mid = middle(face, caps);
	return {
		ink: INK,
		highlight: HIGHLIGHT,
		hot: ramp(face, [0, 0.52, 1]),
		mid: ramp(mid, [0, 0.52, 1]),
		deep: ramp(
			caps,
			caps.map((_, i) => i / (caps.length - 1)),
		),
		cool: ramp([mid[2], mid[1], mid[0], caps[0]], [0, 0.38, 0.74, 1]),
	};
}

/** The same three keycaps for all keyboard input. The struck cap never encodes the actual key. */
export function signalPainter(appearance?: OverlayAppearance) {
	const { fill, caps } = palette(appearance?.fill);
	const hot = ramp(fill, [0, 0.52, 1]);
	const center = ramp(middle(fill, caps), [0, 0.52, 1])(0.5);
	const paper = appearance?.dark ? HIGHLIGHT : PAPER;
	return (canvas: HTMLCanvasElement, kind: "key" | "wheel", strike: number | null): void => {
		const keys = kind === "key";
		const width = keys ? 18 : 11;
		const height = keys ? 9 : 15;
		const resize = canvas.width !== width;
		if (resize) {
			canvas.width = width;
			canvas.height = height;
		}
		const ctx = canvas.getContext("2d");
		if (!ctx) return;
		if (!resize) ctx.clearRect(0, 0, width, height);

		// Paint all outlines first so neighbouring cells can't cover each other's faces.
		for (const edge of [1, 0]) {
			if (keys) {
				for (let i = 0; i < 3; i++) {
					const x = 1 + 6 * i;
					const y = i === strike ? 2 : 1;
					ctx.fillStyle = edge ? OUTLINE : hot(i / 2);
					ctx.fillRect(x - edge, y - edge, 4 + 2 * edge, 5 + 2 * edge);
					if (!edge && i !== strike) {
						ctx.fillStyle = paper;
						ctx.fillRect(x, y, 4, 4);
					}
				}
			} else {
				// A wheel report has no direction. Kick both chevrons out together.
				const inset = strike === null ? 2 : 1;
				const side = 1 + 2 * edge;
				for (let x = 0; x < 7; x++) {
					const y = inset + Math.abs(x - 3);
					const length = x === 0 || x === 6 ? side : side + 1;
					ctx.fillStyle = edge ? OUTLINE : strike === null ? paper : hot(x / 6);
					ctx.fillRect(2 + x - edge, y - edge, side, length);
					ctx.fillStyle = edge ? OUTLINE : strike === null ? paper : hot(1 - x / 6);
					ctx.fillRect(2 + x - edge, 15 - y + edge - length, side, length);
				}
				ctx.fillStyle = edge ? OUTLINE : center;
				ctx.fillRect(4 - edge, 7 - edge, 3 + 2 * edge, side);
			}
		}
	};
}

/** WCAG relative luminance of one sRGB pixel. */
function luminance(r: number, g: number, b: number): number {
	const linear = (v: number) => (v < 11 ? v / 3294.6 : ((v / 255 + 0.055) / 1.055) ** 2.4);
	return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/**
 * Keep the dark face legible on dark pages, cell by cell: paper across the tip, and each rim pixel below row 3 that is
 * darker than 7:1 against the outline lifted toward paper by the first of 32 steps that reaches that contrast.
 */
function guard(ctx: CanvasRenderingContext2D): void {
	const { width, height } = ctx.canvas;
	const image = ctx.getImageData(0, 0, width, height);
	const p = image.data;
	const [[or, og, ob], paper] = [OUTLINE, PAPER].map(hex =>
		[1, 3, 5].map(i => Number.parseInt(hex.slice(i, i + 2), 16)),
	);
	const floor = (luminance(or, og, ob) + 0.05) * 7 - 0.05;
	const outline = (i: number) => p[i] === or && p[i + 1] === og && p[i + 2] === ob;
	const neighbors = [-width - 1, -width, -width + 1, -1, 1, width - 1, width, width + 1].map(d => d * 4);
	for (let row = 0; row < height; row++) {
		const y = row % ARROW_STRIDE;
		if (y < 1 || y > 22) continue;
		for (let x = 1; x < width - 1; x++) {
			const i = (row * width + x) * 4;
			if (!p[i + 3] || outline(i)) continue;
			if (y + 0.58 * x <= 7.5) {
				p.set(paper, i);
				continue;
			}
			if (y <= 3 || luminance(p[i], p[i + 1], p[i + 2]) >= floor) continue;
			if (!neighbors.some(d => outline(i + d))) continue;
			const from = [p[i], p[i + 1], p[i + 2]];
			for (let n = 1; n <= 32; n++) {
				for (let k = 0; k < 3; k++) p[i + k] = from[k] + ((paper[k] - from[k]) * n) / 32;
				if (luminance(p[i], p[i + 1], p[i + 2]) >= floor) break;
			}
		}
	}
	ctx.putImageData(image, 0, 0);
}

function blade(press: number) {
	const scale = 1 - (0.13 * press) / 4;
	const w = Math.round(18 * scale);
	const h = Math.round(22 * scale);
	const mask = new Set<number>();
	for (const [y, row] of BLADE.entries()) {
		for (let x = 0; x < row.length; x++) {
			if (row[x] === "#") mask.add(Math.round((y * (h - 1)) / 21) * w + Math.round((x * (w - 1)) / 17));
		}
	}
	return { w, h, mask };
}

/** One pixel beyond the outline of each pose. The extra pixel on every side makes each cell 22×26. */
interface GripPixel {
	x: number;
	y: number;
	close: number;
	grain: number;
	shade: number;
}

const GRIP_STRIDE = 28;
export const GRIP_HEIGHT = 26 + 4 * GRIP_STRIDE;

function rims(): GripPixel[] {
	const pixels: GripPixel[] = [];
	for (let press = 0; press <= 4; press++) {
		const { w, mask } = blade(press);
		const outline = new Set<number>();
		const rim = new Set<number>();
		for (const i of mask) {
			const center = (Math.floor(i / w) + 2) * 22 + (i % w) + 2;
			for (let y = -2; y <= 2; y++) {
				for (let x = -2; x <= 2; x++) {
					const at = center + y * 22 + x;
					if (Math.abs(x) < 2 && Math.abs(y) < 2) outline.add(at);
					else rim.add(at);
				}
			}
		}
		for (const i of rim) {
			if (outline.has(i)) continue;
			const x = (i % 22) - 2;
			const y = Math.floor(i / 22) - 2;
			pixels.push({
				x: x + 2,
				y: press * GRIP_STRIDE + y + 2,
				close: (x + 1.1 * y + 4) / 44,
				grain: grain(x, y),
				shade: diagonal(x, y),
			});
		}
	}
	return pixels;
}

let gripPixels: GripPixel[] | undefined;

/** The same press animation selects a cell in both the arrow and the rim. */
export function paintGrip(
	ctx: CanvasRenderingContext2D,
	mid: (t: number) => string,
	closed: number,
	live: number,
): void {
	ctx.clearRect(0, 0, 22, GRIP_HEIGHT);
	for (const pixel of (gripPixels ??= rims())) {
		if (pixel.close > closed || pixel.grain >= live) continue;
		ctx.fillStyle = mid(pixel.shade);
		ctx.fillRect(pixel.x, pixel.y, 1, 1);
	}
}

/**
 * Five poses, each with a one-pixel outline around an 18×22 face. The tip stays at (1, 1). The light face fills from
 * the heel over paper; the dark one keeps a paper tip and a bright inside rim around an ink center, guarded against
 * dark pages.
 */
export function paintArrow(canvas: HTMLCanvasElement, appearance?: OverlayAppearance): void {
	// Sizing the canvas also clears it, so a new appearance paints from scratch.
	canvas.width = 20;
	canvas.height = 24 + 4 * ARROW_STRIDE;
	const ctx = canvas.getContext("2d");
	if (!ctx) return;
	const { fill, dusk } = palette(appearance?.fill);
	const dark = appearance?.dark === true;
	const shade = (u: number, v: number): string => {
		const s = diagonal(u, v);
		const i = s < 0.52 ? 0 : 1;
		const weight = i === 0 ? 1 - s / 0.52 : (1 - s) / 0.48;
		return `color-mix(in srgb, ${fill[i]} ${weight * 100}%, ${fill[i + 1]})`;
	};
	for (let press = 0; press <= 4; press++) {
		const { w, h, mask } = blade(press);
		const neighbors = [-w - 1, -w, -w + 1, -1, 1, w - 1, w, w + 1];
		// Outline after compression: shrinking an outlined bitmap drops whole edges at 1×.
		ctx.fillStyle = OUTLINE;
		for (const i of mask) ctx.fillRect(i % w, Math.floor(i / w), 3, 3);
		for (const i of mask) {
			const x = i % w;
			const y = Math.floor(i / w);
			// Keep the fill front on the original grid while the silhouette compresses.
			const u = (17 * x) / (w - 1);
			const v = (21 * y) / (h - 1);
			const front = v + 0.71 * u - 0.018 * u * u - 16.55 + 1.2 * press;
			const d = front + (0.5 - grain(x, y)) * 8;
			if (!dark) ctx.fillStyle = d >= 0 ? shade(u, v) : PAPER;
			else if (v < 3) ctx.fillStyle = PAPER;
			else if (x === 0 || x === w - 1 || neighbors.some(n => !mask.has(i + n))) {
				ctx.fillStyle = v < 7 ? HIGHLIGHT : shade(u, v);
			} else if (d >= 3.5) ctx.fillStyle = shade(u, v);
			else ctx.fillStyle = d > -0.6 ? dusk(u, shade(u, v)) : INK;
			ctx.fillRect(x + 1, y + 1, 1, 1);
		}
		ctx.translate(0, ARROW_STRIDE);
	}
	if (dark) guard(ctx);
}

/** The corona expands about the contact point. Its three ticks shorten into the ring itself. */
function corona(ctx: CanvasRenderingContext2D, t: number, colors: Palette): void {
	const r = 4 + 10 * (1 - (1 - t) ** 3);
	const glow = ctx.createRadialGradient(0, 0, r - 3, 0, 0, r + 3);
	glow.addColorStop(0, `${colors.halo[0]}00`);
	glow.addColorStop(0.5, `${colors.halo[1]}83`);
	glow.addColorStop(1, `${colors.halo[2]}00`);
	ctx.fillStyle = glow;
	ctx.fillRect(-18, -18, 36, 36);
	const radius = Math.round(r);
	const { orbit } = colors;
	for (let i = 0; i < 36; i++) {
		if (i % 9 === 0 || (i % 2 && i / 37 < t)) continue;
		const angle = (i * Math.PI) / 18;
		const d = radius + (i % 3 === 1 ? 1 : 0);
		const x = Math.round(Math.cos(angle) * d);
		const y = Math.round(Math.sin(angle) * d);
		const s = Math.max(0, Math.min(1, (x + 9 + (y + 5) * 0.18) / 19));
		ctx.fillStyle = orbit[Math.round(s * (orbit.length - 1))];
		ctx.fillRect(x, y, 1, 1);
		if (i % 3 === 1) ctx.fillRect(Math.round((d + 2) * Math.cos(angle)), Math.round((d + 2) * Math.sin(angle)), 1, 1);
	}
	const length = Math.round(3 * (1 - t)) + 1;
	const top = -radius - Math.ceil(length / 2);
	ctx.rotate(Math.PI);
	for (const [i, color] of colors.ticks.entries()) {
		ctx.rotate(Math.PI / 2);
		ctx.fillStyle = color;
		ctx.fillRect(-1, top, 2, length);
		ctx.fillStyle = colors.caps[i];
		ctx.fillRect(-1, top, 2, 1);
		if (t < 0.52) {
			ctx.fillStyle = HIGHLIGHT;
			ctx.fillRect(-1, top + length - 1, 2, 1);
		}
	}
}

/** One 36×36 cell per step of the ring animation, including its endpoints. Both faces share the ring of `fill`. */
export function paintRing(canvas: HTMLCanvasElement, fill?: OverlayAppearance["fill"]): void {
	canvas.width = 36;
	canvas.height = 36 * 25;
	const ctx = canvas.getContext("2d");
	if (!ctx) return;
	const colors = palette(fill);
	for (let frame = 0; frame <= 24; frame++) {
		ctx.setTransform(1, 0, 0, 1, 18, 18 + frame * 36);
		corona(ctx, frame / 24, colors);
	}
}
