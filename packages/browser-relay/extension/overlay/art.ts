/**
 * The agent cursor art, exported by the native addon that draws the desktop cursor (`bun run gen:cursor-art`): the
 * arrow and click-ring sheets, the trail's ramps, Grip's rim and the shared constants. The page only places, steps and
 * fades them; the one drawing here is the keycap and scroll symbols, which only the page shows.
 */
import type { OverlayAppearance } from "../messages";
import art from "./cursor-art.generated.json" with { type: "json" };

export const ART = art;

/** One rim pixel: offset from the contact, how closed Grip must be to light it, its grain, its step of `mid`. */
type RimPixel = [x: number, y: number, close: number, grain: number, shade: number];

/** A palette's 32-step ramps, as the CSS colors the canvas paints. */
export interface Ramps {
	/** The face's gradient: sparks and keycaps. */
	hot: readonly string[];
	/** The gradient a quarter toward its caps: Grip's rim and the wheel's center. */
	mid: readonly string[];
	/** The caps: embers. */
	deep: readonly string[];
	/** The ribbon, from the heel at the contact back to the first cap. */
	cool: readonly string[];
}

export function css(rgb: number): string {
	return `#${rgb.toString(16).padStart(6, "0")}`;
}

export const INK = css(ART.ink);
export const HIGHLIGHT = css(ART.highlight);
const PAPER = css(ART.paper);
const OUTLINE = css(ART.outline);

/** The palette an input names, or Main's for one this extension's art does not have (a newer relay). */
export function paletteOf(appearance: OverlayAppearance): number {
	const { palette } = appearance;
	return Number.isInteger(palette) && palette >= 0 && palette < ART.palettes.length ? palette : 0;
}

const ramps: Ramps[] = [];

export function rampsOf(palette: number): Ramps {
	const cached = ramps[palette];
	if (cached) return cached;
	const { hot, mid, deep, cool } = ART.palettes[palette]!;
	const made = { hot: hot.map(css), mid: mid.map(css), deep: deep.map(css), cool: cool.map(css) };
	ramps[palette] = made;
	return made;
}

/** The ramp step `u`, 0 to 1, samples. */
export function step(u: number): number {
	return Math.round(Math.min(1, Math.max(0, u)) * 31);
}

/** Ordered dither, fixed to the pixel grid so moving marks don't shimmer. */
export function grain(x: number, y: number): number {
	return ART.grain[(x & 3) + (y & 3) * 4]!;
}

const bitmaps = new Map<string, Promise<ImageBitmap | null>>();
/** The sheet each canvas should show: a later paint wins over a decode still in flight. */
const wanted = new WeakMap<HTMLCanvasElement, string>();

/** Each sheet decodes once per page; a failed decode is forgotten so the next paint tries again. */
function decode(png: string): Promise<ImageBitmap | null> {
	let bitmap = bitmaps.get(png);
	if (!bitmap) {
		const bytes = Uint8Array.from(atob(png), c => c.charCodeAt(0));
		bitmap = createImageBitmap(new Blob([bytes], { type: "image/png" })).catch(() => {
			bitmaps.delete(png);
			return null;
		});
		bitmaps.set(png, bitmap);
	}
	return bitmap;
}

/**
 * Show `png` on `canvas` once it is decoded. A `keep` canvas shows its last sheet until then (the arrow never blinks
 * out); any other is cleared, so it never shows a previous agent's colors.
 */
function paintSheet(canvas: HTMLCanvasElement, png: string, width: number, height: number, keep: boolean): void {
	if (wanted.get(canvas) === png) return;
	wanted.set(canvas, png);
	if (canvas.width !== width || canvas.height !== height) {
		canvas.width = width;
		canvas.height = height;
	} else if (!keep) canvas.getContext("2d")?.clearRect(0, 0, width, height);
	void decode(png).then(bitmap => {
		if (!bitmap || wanted.get(canvas) !== png) return;
		const ctx = canvas.getContext("2d");
		if (!ctx) return;
		ctx.clearRect(0, 0, width, height);
		ctx.drawImage(bitmap, 0, 0);
	});
}

/** Five press poses, 20 wide and `arrowStride` apart, tip at (1, 1). Starts decoding the same agent's ring too. */
export function paintArrow(canvas: HTMLCanvasElement, appearance: OverlayAppearance): void {
	const sheets = ART.palettes[paletteOf(appearance)]!;
	paintSheet(canvas, appearance.dark ? sheets.arrow.dark : sheets.arrow.light, 20, 24 + 4 * ART.arrowStride, true);
	void decode(sheets.ring);
}

/** One cell per step of the click ring, centered on the contact, at full opacity: the page fades it. */
export function paintRing(canvas: HTMLCanvasElement, appearance: OverlayAppearance): void {
	const sheet = ART.palettes[paletteOf(appearance)]!.ring;
	paintSheet(canvas, sheet, ART.ringCell, ART.ringCell * ART.ringFrames, false);
}

/** Grip's cells: one per press pose, one pixel beyond the outline on every side. */
const GRIP_STRIDE = 28;
export const GRIP_WIDTH = 22;
export const GRIP_HEIGHT = 26 + 4 * GRIP_STRIDE;

/** Light the rim pixels Grip has closed over and not yet let go of, in every pose. */
export function paintGrip(ctx: CanvasRenderingContext2D, mid: readonly string[], closed: number, live: number): void {
	ctx.clearRect(0, 0, GRIP_WIDTH, GRIP_HEIGHT);
	for (const [pose, rim] of (ART.grip as RimPixel[][]).entries()) {
		for (const [x, y, close, grain, shade] of rim) {
			if (close > closed || grain >= live) continue;
			ctx.fillStyle = mid[shade]!;
			ctx.fillRect(x + 2, pose * GRIP_STRIDE + y + 2, 1, 1);
		}
	}
}

/** The same three keycaps for all keyboard input. The struck cap never encodes the actual key. */
export function signalPainter(appearance: OverlayAppearance) {
	const { hot, mid } = rampsOf(paletteOf(appearance));
	const heat = (u: number) => hot[step(u)]!;
	const center = mid[step(0.5)]!;
	const paper = appearance.dark ? HIGHLIGHT : PAPER;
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
					ctx.fillStyle = edge ? OUTLINE : heat(i / 2);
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
					ctx.fillStyle = edge ? OUTLINE : strike === null ? paper : heat(x / 6);
					ctx.fillRect(2 + x - edge, y - edge, side, length);
					ctx.fillStyle = edge ? OUTLINE : strike === null ? paper : heat(1 - x / 6);
					ctx.fillRect(2 + x - edge, 15 - y + edge - length, side, length);
				}
				ctx.fillStyle = edge ? OUTLINE : center;
				ctx.fillRect(4 - edge, 7 - edge, 3 + 2 * edge, side);
			}
		}
	};
}
