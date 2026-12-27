import { expect, it } from "bun:test";
import { thumbnailPng } from "@oh-my-pi/pi-tui/driver/images/thumbnail";
import { readRgba } from "@oh-my-pi/pi-utils/image-pixels";
import { encodeRawPng } from "@oh-my-pi/pi-utils/png-encode";

it("keeps the blue edge of a reduced image free of red from its transparent pixels", async () => {
	const rgba = new Uint8Array(64 * 24 * 4);
	for (let i = 0; i < 64 * 24; i++) {
		if (i % 64 < 33) rgba[i * 4] = 255;
		else rgba[i * 4 + 2] = rgba[i * 4 + 3] = 255;
	}
	const input = encodeRawPng(rgba, 64, 24, 4);
	const png = await thumbnailPng(input, 16, 6, 16);
	const { pixels } = (await readRgba(new Bun.Image(png)))!;
	// The boundary falls a quarter of the way through output column 8.
	const edge = 8 * 4;
	expect(pixels[edge + 3]).toBeGreaterThan(0);
	expect(pixels[edge + 3]).toBeLessThan(255);
	expect(Array.from(pixels.subarray(edge, edge + 3))).toEqual([0, 0, 255]);
});

it("centres a portrait to the nearest pixel when the spare width is odd", async () => {
	const input = encodeRawPng(new Uint8Array(98 * 160 * 3).fill(255), 98, 160, 3);
	const png = await thumbnailPng(input, 120, 80, 120);
	const { width, height, pixels } = (await readRgba(new Bun.Image(png)))!;
	expect([width, height]).toEqual([120, 80]);
	// 49 pixels wide, with 35 transparent pixels on the left and 36 on the right.
	expect([34, 35, 83, 84].map(x => pixels[x * 4 + 3])).toEqual([0, 255, 255, 0]);
});

it("centres a portrait above SIXEL's incomplete band and accounts for a wider displayed cell", async () => {
	const input = encodeRawPng(new Uint8Array(160 * 320 * 3).fill(255), 160, 320, 3);
	// 12×4 cells at 14×34 px. The last four rows cannot be drawn. A display stretching the
	// raster to twice its width must get half as many white pixels, with the same vertical extent.
	for (const [displayWidth, inset] of [
		[168, 52],
		[336, 68],
	] as const) {
		const png = await thumbnailPng(input, 168, 136, displayWidth, 0x123456);
		const { pixels, width } = (await readRgba(new Bun.Image(png)))!;
		const at = (x: number, y: number) => {
			const offset = (y * width + x) * 4;
			return Array.from(pixels.subarray(offset, offset + 4));
		};
		const background = [0x12, 0x34, 0x56, 255];
		const white = [255, 255, 255, 255];
		expect([at(inset - 1, 4), at(inset, 4), at(167 - inset, 131), at(168 - inset, 131)]).toEqual([
			background,
			white,
			white,
			background,
		]);
		expect([at(84, 3), at(84, 132)]).toEqual([background, background]);
	}
});
