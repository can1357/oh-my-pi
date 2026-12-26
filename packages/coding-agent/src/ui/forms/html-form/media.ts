/**
 * Pictures of a form and of its `<booldeck>` cards: an inline `<svg>` is ready
 * at once (its markup in the theme's colors, sized from its viewBox) and
 * rasterized in the background for terminals; an `<img>` loads from its source (an http(s) or
 * `data:` URL, a `file:` URL, or a path relative to the working directory).
 * A card's pictures also decode to a few pixels, which the terminal draws
 * onto the card as characters.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { signal } from "@oh-my-pi/pi-tui";
import { getBlob, registerBlob, releaseBlob } from "@oh-my-pi/pi-tui/native/blobs";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { FormBlock, HtmlForm } from "../../../tools/html-form/parse";
import { decodePixels, type RgbaPixels, readImageHeaderDimensions } from "../../../utils/image-resize";
import {
	DEFAULT_FIGURE_CELL,
	type FigureCell,
	type FigureRaster,
	figurePalette,
	prepareSvg,
	rasterizeFigure,
	trackFigureWork,
} from "../../transcript/figures/svg";

/** What became of one picture. */
export type MediaState =
	| { readonly kind: "loading" }
	| {
			readonly kind: "ready";
			readonly blob: string;
			readonly mime: string;
			/** An `<img>`'s size in pixels, when its header says. */
			readonly w?: number;
			readonly h?: number;
			/** An svg's terminal raster: absent while drawing, null when it does not draw. */
			readonly raster?: FigureRaster | null;
			/** A card picture's pixels, at most {@link CARD_PIXELS} on a side, once decoded. */
			readonly pixels?: RgbaPixels;
	  }
	| { readonly kind: "failed"; readonly message: string };

type ReadyMedia = Extract<MediaState, { readonly kind: "ready" }>;

/**
 * An inline svg as a standalone document drawn in `theme`: its figure tokens (`var(--fg)` …) resolved
 * ({@link prepareSvg}), since a native host draws the markup as is, and a size from its viewBox when it has none.
 * The ask panel and the terminal's streaming ask preview draw form pictures from it.
 */
export function standaloneSvg(markup: string, theme: Theme): string {
	const open = /<svg\b[^>]*>/i.exec(markup)?.[0];
	const box =
		open && !/\swidth\s*=/i.test(open) && !/\sheight\s*=/i.test(open)
			? /\bviewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*["']/i.exec(open)
			: null;
	const sized = box ? markup.replace(/<svg\b/i, `<svg width="${box[1]}" height="${box[2]}"`) : markup;
	return prepareSvg(sized, figurePalette(theme));
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".svg": "image/svg+xml",
};

async function loadImage(src: string, cwd: string): Promise<{ bytes: Uint8Array; mime: string }> {
	if (/^https?:/i.test(src) || src.startsWith("data:")) {
		const response = await fetch(src);
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		return {
			bytes: new Uint8Array(await response.arrayBuffer()),
			mime: response.headers.get("content-type") ?? "image/png",
		};
	}
	const file = src.startsWith("file:") ? new URL(src).pathname : path.resolve(cwd, src);
	const bytes = new Uint8Array(await fs.readFile(file));
	return { bytes, mime: MIME_BY_EXT[path.extname(file).toLowerCase()] ?? "image/png" };
}

/** Rows a picture takes on a tall terminal. */
export const MAX_PICTURE_ROWS = 14;

/** Longest side of a card picture's pixels: more than a terminal card has character cells for it. */
const CARD_PIXELS = 128;

/** Rows a picture may take on a terminal `terminalRows` tall: at most 14, fewer when the card (70% of it) is short. */
export function pictureRowLimit(terminalRows: number): number {
	return Math.max(1, Math.min(MAX_PICTURE_ROWS, Math.floor(terminalRows * 0.7) - 4));
}

/** How svg rasters are drawn for the terminal. */
export interface FormMediaOptions {
	/** The terminal cell in device pixels (the default figure cell when unknown). */
	readonly cell?: FigureCell;
	/** Most rows a picture may take. */
	readonly maxRows?: number;
}

/**
 * The pictures of `form` by content key (`c<section>.<block>`, and `k<card>.<block>` in its cards), loading in
 * the background: `states` follows them, `release` gives up their bytes once the form is done with (a load
 * that lands afterwards gives its bytes up at once).
 */
export function formMedia(form: HtmlForm, cwd: string, options: FormMediaOptions = {}) {
	const states = signal<ReadonlyMap<string, MediaState>>(new Map());
	const set = (key: string, state: MediaState): void => {
		const next = new Map(states.peek());
		next.set(key, state);
		states.set(next);
	};
	let done = false;
	/** The registrations this form's pictures hold, by blob id: each is released once. */
	const owned = new Map<string, number>();
	/** Count `id` (just registered) as held by this form, or drop it at once when the form is already done. */
	const hold = (id: string): string => {
		if (done) releaseBlob(id);
		else owned.set(id, (owned.get(id) ?? 0) + 1);
		return id;
	};
	/** Release every blob this form's pictures registered; loads still running keep nothing. */
	const release = (): void => {
		done = true;
		for (const [id, count] of owned) for (let n = 0; n < count; n++) releaseBlob(id);
		owned.clear();
	};
	/** Ready `state` gains the pixels of `bytes`; one that does not decode keeps none (the card shows its alt). */
	const decode = (key: string, state: ReadyMedia, bytes: Uint8Array | undefined): void => {
		if (!bytes) return;
		void trackFigureWork(
			decodePixels(bytes, CARD_PIXELS).then(
				pixels => {
					if (pixels) set(key, { ...state, pixels });
				},
				(error: unknown) => logger.debug("Card picture does not decode to pixels", { key, error: String(error) }),
			),
		);
	};
	const load = (key: string, block: FormBlock, { pixels }: { pixels: boolean }): void => {
		if (block.kind === "svg") {
			const svg = standaloneSvg(block.markup, currentTheme());
			const ready = {
				kind: "ready",
				blob: hold(registerBlob(new TextEncoder().encode(svg), "image/svg+xml")),
				mime: "image/svg+xml",
			} as const;
			set(key, ready);
			void trackFigureWork(
				rasterizeFigure(svg, options.cell ?? DEFAULT_FIGURE_CELL, options.maxRows).then(
					raster => {
						const rastered = { ...ready, raster: { ...raster, blob: hold(raster.blob) } };
						set(key, rastered);
						if (pixels) decode(key, rastered, getBlob(raster.blob)?.bytes);
					},
					() => set(key, { ...ready, raster: null }),
				),
			);
		} else if (block.kind === "image") {
			set(key, { kind: "loading" });
			void trackFigureWork(
				loadImage(block.src, cwd).then(
					({ bytes, mime }) => {
						const size = readImageHeaderDimensions(bytes);
						const ready: ReadyMedia = {
							kind: "ready",
							blob: hold(registerBlob(bytes, mime)),
							mime,
							...(size ? { w: size.width, h: size.height } : {}),
						};
						set(key, ready);
						if (pixels) decode(key, ready, bytes);
					},
					(error: unknown) =>
						set(key, { kind: "failed", message: error instanceof Error ? error.message : String(error) }),
				),
			);
		}
	};
	form.sections.forEach((section, s) =>
		section.blocks.forEach((block, b) => load(`c${s}.${b}`, block, { pixels: false })),
	);
	form.cards.forEach((card, k) => card.blocks.forEach((block, b) => load(`k${k}.${b}`, block, { pixels: true })));
	return { states, release };
}
