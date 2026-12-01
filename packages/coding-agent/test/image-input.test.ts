import { afterEach, describe, expect, it } from "bun:test";
import { InvalidImageDataError } from "@oh-my-pi/pi-coding-agent/utils/image-input";
import { readImageMetadata, TempDir } from "@oh-my-pi/pi-utils";
import { loadImageAttachmentInput, loadImageInput } from "../src/utils/image-loading";

const GRAY_1X1_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
	"base64",
);

const dirs: TempDir[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) dir.removeSync();
});
/** Writes `bytes` to a fresh temp file; returns its dir and path. */
async function fixture(name: string, bytes: Uint8Array | string) {
	const dir = TempDir.createSync("@omp-image-input-");
	dirs.push(dir);
	await Bun.write(dir.join(name), bytes);
	return { cwd: dir.path(), path: dir.join(name) };
}

describe("readImageMetadata", () => {
	it.each([
		[
			"header-only.png",
			[
				0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 4, 0, 0, 0,
				3, 8, 6, 0, 0, 0,
			],
			{ mimeType: "image/png", width: 4, height: 3, channels: 4, hasAlpha: true },
		],
		[
			"header-only.jpg",
			[0xff, 0xd8, 0xff, 0xc0, 0, 0x11, 8, 0, 2, 0, 3, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0, 0xff, 0xd9],
			{ mimeType: "image/jpeg", width: 3, height: 2, channels: 3, hasAlpha: false },
		],
	])("reads %s metadata from the header", async (name, header, metadata) => {
		const file = await fixture(name, Buffer.from(header));
		expect(await readImageMetadata(file.path)).toMatchObject(metadata);
	});

	it("returns null for non-image content", async () => {
		expect(await readImageMetadata((await fixture("not-image.bin", "plain text")).path)).toBeNull();
	});
});

describe("loadImageInput", () => {
	it.each([
		[
			"a PNG whose compressed stream is missing bytes",
			"middle-elided.png",
			async () => Buffer.concat([GRAY_1X1_PNG.subarray(0, 20), GRAY_1X1_PNG.subarray(40)]),
		],
		// Bun.Image pads a truncated JPEG's scan rows and decodes it, so the read path checks the EOI marker itself.
		[
			"a JPEG truncated before its EOI marker",
			"truncated.jpg",
			async () => (await new Bun.Image(GRAY_1X1_PNG).jpeg().bytes()).subarray(0, -8),
		],
	])("rejects %s", async (_name, name, bytes) => {
		const file = await fixture(name, await bytes());
		await expect(loadImageInput({ ...file, autoResize: false })).rejects.toBeInstanceOf(InvalidImageDataError);
	});

	it("labels the file as PNG when its display image is re-encoded as WebP", async () => {
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2Z0AAAAASUVORK5CYII=";
		const file = await fixture("known.png", Buffer.from(png, "base64"));
		const result = await loadImageInput({ ...file, autoResize: true, excludeWebP: false });
		expect(result?.mimeType).toBe("image/webp");
		expect(result?.textNote).toContain("Read image file [image/png] (displayed as image/webp)");
	});
});

describe("loadImageAttachmentInput", () => {
	const paddedPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
	const load = (data: string, mimeType = "image/png") =>
		loadImageAttachmentInput({
			image: { type: "image", data, mimeType },
			label: "fixture.png",
			uri: "fixture",
			autoResize: false,
		});

	it("fully decodes real PNG attachments with padded and unpadded base64", async () => {
		for (const data of [paddedPng, paddedPng.slice(0, -2)]) {
			expect(await load(data)).toMatchObject({ data, bytes: Buffer.from(data, "base64").byteLength });
		}
	});

	it("normalizes supported attachment MIME types case-insensitively without mutating the input", async () => {
		const image = { type: "image" as const, data: paddedPng, mimeType: "IMAGE/PNG", detail: "high" as const };
		const attachment = { image, label: "fixture.png", uri: "fixture", autoResize: false };

		expect(await loadImageAttachmentInput(attachment)).toMatchObject({
			mimeType: "image/png",
			data: paddedPng,
			bytes: Buffer.from(paddedPng, "base64").byteLength,
		});
		expect(attachment.image).toBe(image);
		expect(image).toEqual({ type: "image", data: paddedPng, mimeType: "IMAGE/PNG", detail: "high" });
		expect(await load(paddedPng, "IMAGE/HEIC")).toBeNull();
	});

	it.each([
		[paddedPng.slice(0, -1), "image/png", "invalid base64 image data"],
		[`${paddedPng}=`, "image/png", "invalid base64 image data"],
		[`${paddedPng.slice(0, 8)}=${paddedPng.slice(8)}`, "image/png", "invalid base64 image data"],
		[paddedPng, "image/jpeg", "declared image/jpeg but contains image/png"],
	])("rejects %p declared %s: %s", async (data, mimeType, reason) => {
		await expect(load(data, mimeType)).rejects.toMatchObject({ name: "InvalidImageDataError", reason });
	});
});
