import { expect, it } from "bun:test";
import { createPngDiff, decodePng, ScreenshotHistory } from "@oh-my-pi/pi-coding-agent/tools/browser/screenshot";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";

it("highlights beyond-tolerance differences including alpha across the full union canvas", async () => {
	const before = encodeRawPng(Uint8Array.of(10, 20, 30, 255, 9, 9, 9, 0), 2, 1, 4);
	const after = encodeRawPng(Uint8Array.of(12, 18, 30, 253, 0, 0, 0, 3), 1, 2, 4);
	const diff = await createPngDiff(before, after);
	expect(diff.pixelChangeRatio).toBe(0.5);
	const { width, height, pixels } = await decodePng(diff.png);
	expect([width, height]).toEqual([2, 2]);
	expect([...pixels]).toEqual([20, 20, 20, 128, 255, 0, 180, 255, 255, 0, 180, 255, 0, 0, 0, 128]);
});

it("uses the preceding capture even when its change was suppressed and requests overlap", async () => {
	const history = new ScreenshotHistory();
	const frame = (red: number) => encodeRawPng(Uint8Array.of(red, 0, 0, 0, 0, 0), 2, 1, 3);
	const changes = await Promise.all([
		history.record("page", frame(0), 0),
		history.record("page", frame(20), 0.5),
		history.record("page", frame(22), 0),
		history.record("page", frame(25), 0),
	]);
	expect(changes).toEqual([
		{ changed: true, revision: 1, pixelChangeRatio: 1 },
		{ changed: false, revision: 1, pixelChangeRatio: 0.5 },
		{ changed: false, revision: 1, pixelChangeRatio: 0 },
		{ changed: true, revision: 2, pixelChangeRatio: 0.5 },
	]);
});

it("compares RGB samples as opaque even if PNG metadata marks a color transparent", async () => {
	const rgb = Uint8Array.of(10, 20, 30);
	const png = encodeRawPng(rgb, 1, 1, 3);
	const key = Buffer.from("0000000674524e53000a0014001e00000000", "hex");
	key.writeUInt32BE(Bun.hash.crc32(key.subarray(4, -4)), key.length - 4);
	const keyed = Buffer.concat([png.subarray(0, 33), key, png.subarray(33)]);
	expect([...(await decodePng(keyed)).pixels]).toEqual([10, 20, 30, 255]);
});
