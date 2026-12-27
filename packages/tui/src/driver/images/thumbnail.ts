import { centeredPng, readRgba, resizeRgba } from "@oh-my-pi/pi-utils/image-pixels";

/** Interior of a framed image, in terminal cells. */
export interface ThumbnailSize {
	readonly columns: number;
	readonly rows: number;
}

/** Fit the picture in display pixels, then centre it on the exact raster the terminal will draw. */
export async function thumbnailPng(
	input: Uint8Array,
	width: number,
	height: number,
	displayWidth: number,
	background?: number,
): Promise<Uint8Array> {
	if (width * height > 1024 * 1024) throw new RangeError("Thumbnail exceeds one megapixel");
	const image = new Bun.Image(input);
	const size = await image.metadata();
	// SIXEL drops the final incomplete six-pixel band. Leave the same margin at the top.
	const margin = background !== undefined && height >= 6 ? height % 6 : 0;
	const scale = Math.min(1, displayWidth / size.width, (height - 2 * margin) / size.height);
	const w = Math.max(1, Math.round((size.width * scale * width) / displayWidth));
	const h = Math.max(1, Math.round(size.height * scale));
	const pixels = w === size.width && h === size.height ? await readRgba(image) : await resizeRgba(input, w, h);
	if (!pixels) throw new Error("Could not read thumbnail pixels as RGB(A)");
	return centeredPng(pixels, width, height, background ?? "transparent");
}
