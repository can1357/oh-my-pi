/**
 * Snapcompact frame variant geometries and names.
 *
 * Kept in a zero-dependency leaf module so settings/schema modules can validate
 * variant names without importing the native renderer or catalog dependencies.
 */

/** Geometry half of a snapcompact frame shape: everything except provider billing. */
export interface ShapeGeometry {
	/** Target cell advance in pixels. */
	cellWidth: number;
	/** Target cell pitch in pixels. */
	cellHeight: number;
	/** CJK grids use one cell per glyph; narrower grids use two for wide glyphs. */
	wideCells?: false;
	/** Ink: `sent` cycles six hues at sentence boundaries; `bw` is black. */
	variant: "sent" | "bw";
	/** Print stopwords in dim ink (research `dim`/`sent-dim` variants). */
	stopwordDim?: boolean;
	/** 1/undefined = row-major grid; 2 = two word-wrapped newspaper columns
	 *  (research `doc`). */
	columns?: number;
	/** Each text line is printed this many times; copies after the first sit
	 *  on a pale highlight band (redundancy coding). */
	lineRepeat: number;
	/** Frame edge in pixels. */
	frameSize: number;
}

/** Grid variants retain their historical names; all render with one installed face. */
export const SHAPE_VARIANTS = {
	"8x8r-bw": { cellWidth: 8, cellHeight: 8, variant: "bw", lineRepeat: 2, frameSize: 1568 },
	"8x8r-sent": { cellWidth: 8, cellHeight: 8, variant: "sent", lineRepeat: 2, frameSize: 1568 },
	"8x8u-bw": { cellWidth: 8, cellHeight: 8, variant: "bw", lineRepeat: 1, frameSize: 1568 },
	"8x8u-sent": { cellWidth: 8, cellHeight: 8, variant: "sent", lineRepeat: 1, frameSize: 1568 },
	"6x6u-bw": { cellWidth: 6, cellHeight: 6, variant: "bw", lineRepeat: 1, frameSize: 1568 },
	"6x6u-sent": { cellWidth: 6, cellHeight: 6, variant: "sent", lineRepeat: 1, frameSize: 1568 },
	"5x8-bw": { cellWidth: 5, cellHeight: 8, variant: "bw", lineRepeat: 1, frameSize: 2576 },
	"5x8-sent": { cellWidth: 5, cellHeight: 8, variant: "sent", lineRepeat: 1, frameSize: 2576 },
	"6x12-dim": {
		cellWidth: 6,
		cellHeight: 12,
		variant: "bw",
		stopwordDim: true,
		lineRepeat: 1,
		frameSize: 1568,
	},
	"8x13-bw": { cellWidth: 8, cellHeight: 13, variant: "bw", lineRepeat: 1, frameSize: 1568 },
	"8on16-bw": {
		cellWidth: 8,
		cellHeight: 16,
		variant: "bw",
		lineRepeat: 1,
		frameSize: 1568,
	},
	"8on22-bw": {
		cellWidth: 8,
		cellHeight: 22,
		variant: "bw",
		lineRepeat: 1,
		frameSize: 1568,
	},
	"11on16-bw": {
		cellWidth: 11,
		cellHeight: 16,
		variant: "bw",
		lineRepeat: 1,
		frameSize: 1568,
	},
	"cjk16-bw": {
		wideCells: false,
		cellWidth: 16,
		// Extra leading makes the row direction unambiguous to vision readers.
		cellHeight: 22,
		variant: "bw",
		lineRepeat: 1,
		frameSize: 1568,
	},
	"doc-8on16-bw": {
		cellWidth: 8,
		cellHeight: 16,
		variant: "bw",
		columns: 2,
		lineRepeat: 1,
		frameSize: 1568,
	},
	"doc-8on16-sent": {
		cellWidth: 8,
		cellHeight: 16,
		variant: "sent",
		columns: 2,
		lineRepeat: 1,
		frameSize: 1568,
	},
	"doc-8on16-sent-dim": {
		cellWidth: 8,
		cellHeight: 16,
		variant: "sent",
		stopwordDim: true,
		columns: 2,
		lineRepeat: 1,
		frameSize: 1568,
	},
} as const satisfies Record<string, ShapeGeometry>;

/** Research name of one renderable frame variant. */
export type ShapeVariantName = keyof typeof SHAPE_VARIANTS;

/** All variant names, in declaration order (for settings enums). */
export const SHAPE_VARIANT_NAMES = Object.keys(SHAPE_VARIANTS) as readonly ShapeVariantName[];

/** Runtime guard for variant names loaded from config. */
export function isShapeVariantName(value: unknown): value is ShapeVariantName {
	return typeof value === "string" && value in SHAPE_VARIANTS;
}

/** Smallest configurable frame edge: the renderer's 64px floor, which still
 *  fits at least one row and column of every variant's cell. */
export const MIN_CONFIGURED_FRAME_SIZE = 64;
/** Largest configurable frame edge: the largest any variant renders at. */
export const MAX_CONFIGURED_FRAME_SIZE = 2576;

/** Whether `value` is a frame edge a configured shape may set: an integer in
 *  [{@link MIN_CONFIGURED_FRAME_SIZE}, {@link MAX_CONFIGURED_FRAME_SIZE}]. */
export function isConfigurableFrameSize(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isSafeInteger(value) &&
		value >= MIN_CONFIGURED_FRAME_SIZE &&
		value <= MAX_CONFIGURED_FRAME_SIZE
	);
}
