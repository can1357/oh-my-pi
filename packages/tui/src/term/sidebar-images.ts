import { RESERVED_ROW } from "../driver/images/anchor";
import { KITTY_PLACEHOLDER } from "../driver/images/kitty";
import type { ImageSource } from "../driver/images/store";
import { column } from "../driver/output/ansi";
import { blobId } from "../native/blobs";
import { padTo, sliceColumns } from "../text/width";
import type { PaintImages } from "./paint";

/** A zero-based rectangle in sidebar cells. Reuse immutable PNG bytes across frames. */
export interface SidebarImage {
	readonly row: number;
	readonly col: number;
	readonly width: number;
	readonly height: number;
	readonly png: Uint8Array;
	readonly pixelWidth: number;
	readonly pixelHeight: number;
}

const sources = new WeakMap<Uint8Array, ImageSource>();

function source({ png, pixelWidth, pixelHeight }: SidebarImage): ImageSource {
	let picture = sources.get(png);
	if (!picture) {
		picture = {
			key: blobId(png),
			mime: "image/png",
			data: Buffer.from(png.buffer, png.byteOffset, png.byteLength).toString("base64"),
			widthPx: pixelWidth,
			heightPx: pixelHeight,
		};
		sources.set(png, picture);
	}
	return picture;
}

/** Acquire from the frame's reactive owner: pending encodes invalidate the frame and closing releases references. */
export function sidebarImages(
	store: PaintImages,
	images: readonly SidebarImage[],
	width: number,
	height: number,
	origin: number,
) {
	if (!images.length) return;
	const ready: { image: SidebarImage; rows: readonly string[] }[] = [];
	for (const image of images) {
		const { col, row, width: w, height: h, pixelWidth, pixelHeight } = image;
		// Never let a stale rectangle from before a resize spill into another pane or scroll the screen.
		if (
			!Number.isInteger(col) ||
			!Number.isInteger(row) ||
			!Number.isInteger(w) ||
			!Number.isInteger(h) ||
			col < 0 ||
			row < 0 ||
			w < 1 ||
			h < 1 ||
			col + w > width ||
			row + h > height ||
			!Number.isSafeInteger(pixelWidth) ||
			pixelWidth < 1 ||
			!Number.isSafeInteger(pixelHeight) ||
			pixelHeight < 1 ||
			!image.png.byteLength
		)
			continue;
		const result = store.rows(source(image), { maxColumns: w, maxRows: h, fallback: "" });
		if (result.state === "image") ready.push({ image, rows: result.rows });
	}
	if (!ready.length) return;
	return {
		// Unicode Kitty placeholders are cells. All other protocols draw over blank cells, after the text.
		cells(y: number, line: string): string {
			for (const { image, rows } of ready) {
				const { col, row, width: w, height: h } = image;
				if (y < row || y >= row + h) continue;
				const band = rows[y - row];
				const cells = band?.includes(KITTY_PLACEHOLDER) ? band : "";
				line = padTo(sliceColumns(line, 0, col), col) + padTo(cells, w) + sliceColumns(line, col + w, width);
			}
			return line;
		},
		draw(frame: string[]): void {
			for (const { image, rows } of ready) {
				if (rows[0]?.includes(KITTY_PLACEHOLDER)) continue;
				for (let i = 0; i < rows.length; i++) {
					const band = rows[i]!;
					if (band !== RESERVED_ROW) frame[image.row + i] += column(origin + image.col) + band;
				}
			}
		},
	};
}
