/**
 * Pictures of a form and of its `<booldeck>` cards: an inline `<svg>` is ready
 * at once (its markup in the theme's colors, sized from its viewBox) and
 * rasterized in the background for terminals; an `<img>` loads from its source (an http(s) or
 * `data:` URL, a `file:` URL, or a path relative to the working directory).
 * A card's pictures also decode to a few pixels, which the terminal draws
 * onto the card as characters.
 */
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { signal } from "@oh-my-pi/pi-tui";
import { getBlob, registerBlob } from "@oh-my-pi/pi-tui/native/blobs";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { FormBlock, HtmlForm } from "../../../tools/html-form/parse";
import { decodePixels, type RgbaPixels, readImageHeaderDimensions } from "../../../utils/image-resize";
import {
	decodeBoundedImageDataUrl,
	readBoundedImageFile,
	readBoundedImageResponse,
} from "../../../utils/bounded-image-source";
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

async function loadImage(src: string, cwd: string, signal: AbortSignal): Promise<{ bytes: Uint8Array; mime: string }> {
	const data = decodeBoundedImageDataUrl(src);
	if (data) return { bytes: data.bytes, mime: data.mime ?? "image/png" };
	if (/^https?:/i.test(src)) {
		const response = await fetch(src, { signal });
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		return {
			bytes: await readBoundedImageResponse(response, signal),
			mime: response.headers.get("content-type") ?? "image/png",
		};
	}
	const file = src.startsWith("file:") ? new URL(src).pathname : path.resolve(cwd, src);
	const bytes = await readBoundedImageFile(file, signal);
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
 * the background. All image loads share one 30-second deadline starting at this call; callers must call
 * `dispose()` on close to abort pending loads and drop late results.
 */
export function formMedia(form: HtmlForm, cwd: string, options: FormMediaOptions = {}) {
	const controller = new AbortController();
	const loadSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
	const states = signal<ReadonlyMap<string, MediaState>>(new Map());
	const set = (key: string, state: MediaState): void => {
		if (controller.signal.aborted) return;
		const next = new Map(states.peek());
		next.set(key, state);
		states.set(next);
	};
	/** Ready `state` gains the pixels of `bytes`; one that does not decode keeps none (the card shows its alt). */
	const decode = (key: string, state: ReadyMedia, bytes: Uint8Array | undefined): void => {
		if (!bytes || controller.signal.aborted) return;
		void trackFigureWork(
			decodePixels(bytes, CARD_PIXELS).then(
				pixels => {
					if (!controller.signal.aborted && pixels) set(key, { ...state, pixels });
				},
				(error: unknown) => {
					if (!controller.signal.aborted) {
						logger.debug("Card picture does not decode to pixels", { key, error: String(error) });
					}
				},
			),
		);
	};
	const load = (key: string, block: FormBlock, { pixels }: { pixels: boolean }): void => {
		if (block.kind === "svg") {
			const svg = standaloneSvg(block.markup, currentTheme());
			const ready = {
				kind: "ready",
				blob: registerBlob(new TextEncoder().encode(svg), "image/svg+xml"),
				mime: "image/svg+xml",
			} as const;
			set(key, ready);
			void trackFigureWork(
				rasterizeFigure(svg, options.cell ?? DEFAULT_FIGURE_CELL, options.maxRows).then(
					raster => {
						if (controller.signal.aborted) return;
						const rastered = { ...ready, raster };
						set(key, rastered);
						if (pixels) decode(key, rastered, getBlob(raster.blob)?.bytes);
					},
					() => {
						if (!controller.signal.aborted) set(key, { ...ready, raster: null });
					},
				),
			);
		} else if (block.kind === "image") {
			set(key, { kind: "loading" });
			void trackFigureWork(
				loadImage(block.src, cwd, loadSignal).then(
					({ bytes, mime }) => {
						if (controller.signal.aborted) return;
						const size = readImageHeaderDimensions(bytes);
						const ready: ReadyMedia = {
							kind: "ready",
							blob: registerBlob(bytes, mime),
							mime,
							...(size ? { w: size.width, h: size.height } : {}),
						};
						set(key, ready);
						if (pixels) decode(key, ready, bytes);
					},
					(error: unknown) => {
						if (!controller.signal.aborted) {
							set(key, { kind: "failed", message: error instanceof Error ? error.message : String(error) });
						}
					},
				),
			);
		}
	};
	form.sections.forEach((section, s) =>
		section.blocks.forEach((block, b) => load(`c${s}.${b}`, block, { pixels: false })),
	);
	form.cards.forEach((card, k) => card.blocks.forEach((block, b) => load(`k${k}.${b}`, block, { pixels: true })));
	return Object.assign(states, { dispose: () => controller.abort() });
}
