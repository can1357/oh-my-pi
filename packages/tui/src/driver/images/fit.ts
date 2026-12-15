/**
 * Cell geometry of inline images: how many columns and rows an image of a
 * given pixel size takes under optional cell caps.
 */

/** Cell size in pixels. */
export interface CellSize {
	readonly w: number;
	readonly h: number;
}

/** The cell size assumed until the terminal reports one. */
export const DEFAULT_CELL: CellSize = Object.freeze({ w: 9, h: 18 });

/** Caps on the cell box an image may take; absent caps leave that axis at the image's natural size. */
export interface ImageBounds {
	readonly maxColumns?: number;
	readonly maxRows?: number;
}

/**
 * The cell an image is laid out in: the protocol cell reshaped to the
 * displayed cell's aspect (width/height), keeping its height. Null aspect:
 * the terminal displays images at the protocol cell's own shape.
 */
export function layoutCell(cell: CellSize, aspect: number | null): CellSize {
	return aspect === null ? cell : { w: cell.h * aspect, h: cell.h };
}

/** The cell box an image is drawn into, plus the pixel size it is scaled to inside that box. */
export interface ImageBox {
	readonly columns: number;
	readonly rows: number;
	/**
	 * Scaled size in raster pixels (the protocol cell's pixels, what a SIXEL
	 * raster is encoded at), never larger than the box. The aspect ratio is
	 * kept as displayed: when the raster cell's shape differs from the layout
	 * cell's, the raster is stretched to match the terminal's cell stretch.
	 */
	readonly widthPx: number;
	readonly heightPx: number;
}

/**
 * Fit an image into cells. Columns and rows are laid out in `cell` (the cell
 * as displayed); pixel sizes come back in `raster` pixels (the protocol's
 * cell, default `cell`). Without caps the image keeps its displayed size
 * (rounded up to whole cells); with caps it scales (up or down) to the
 * largest size that fits both, keeping its aspect ratio. Columns round down
 * (a row never overflows its cap) and the image shrinks to fit them; rows
 * round up (no pixel row is lost).
 */
export function fitImage(
	widthPx: number,
	heightPx: number,
	bounds: ImageBounds,
	cell: CellSize,
	raster: CellSize = cell,
): ImageBox {
	const w = Math.max(1, widthPx);
	const h = Math.max(1, heightPx);
	const sx = raster.w / cell.w;
	const sy = raster.h / cell.h;
	const maxColumns = bounds.maxColumns === undefined ? undefined : Math.max(1, Math.floor(bounds.maxColumns));
	const maxRows = bounds.maxRows === undefined ? undefined : Math.max(1, Math.floor(bounds.maxRows));
	if (maxColumns === undefined && maxRows === undefined) {
		return {
			columns: Math.max(1, Math.ceil(w / cell.w - 1e-9)),
			rows: Math.max(1, Math.ceil(h / cell.h - 1e-9)),
			widthPx: Math.max(1, Math.round(w * sx)),
			heightPx: Math.max(1, Math.round(h * sy)),
		};
	}
	const scale = Math.min(
		maxColumns === undefined ? Number.POSITIVE_INFINITY : (maxColumns * cell.w) / w,
		maxRows === undefined ? Number.POSITIVE_INFINITY : (maxRows * cell.h) / h,
	);
	const fittedW = w * scale;
	const fittedH = h * scale;
	let columns = Math.max(1, Math.floor(fittedW / cell.w + 1e-9));
	if (maxColumns !== undefined) columns = Math.min(columns, maxColumns);
	// Shrink uniformly so the width fits the whole columns (never squeeze one axis).
	const shrink = Math.min(1, (columns * cell.w) / fittedW);
	const scaledW = fittedW * shrink;
	const scaledH = fittedH * shrink;
	let rows = Math.max(1, Math.ceil(scaledH / cell.h - 1e-9));
	if (maxRows !== undefined) rows = Math.min(rows, maxRows);
	return {
		columns,
		rows,
		widthPx: Math.max(1, Math.min(Math.round(scaledW * sx), columns * raster.w)),
		heightPx: Math.max(1, Math.min(Math.round(scaledH * sy), rows * raster.h)),
	};
}
