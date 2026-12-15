import { describe, expect, test } from "bun:test";
import { ensureSupportedImageInput } from "@oh-my-pi/pi-coding-agent/utils/image-input";
import { normalizeModelContextImages } from "@oh-my-pi/pi-coding-agent/utils/image-loading";

// 1x1 red PNG. Bun.Image sniffs format from bytes, so a non-supported MIME type runs the real conversion.
const RED_1X1_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

describe("ensureSupportedImageInput", () => {
	test("converts unsupported image input to png", async () => {
		const result = await ensureSupportedImageInput({
			type: "image",
			data: RED_1X1_PNG_BASE64,
			mimeType: "image/bmp",
		});
		expect(result?.mimeType).toBe("image/png");
		expect([...Buffer.from(result!.data, "base64").subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
	});

	test("returns null when input bytes are not a decodable image", async () => {
		const data = Buffer.from("not an image").toString("base64");
		expect(await ensureSupportedImageInput({ type: "image", data, mimeType: "image/bmp" })).toBeNull();
	});
});

describe("normalizeModelContextImages", () => {
	test("downscales multiple large images before model context", async () => {
		const seed = Buffer.from(RED_1X1_PNG_BASE64, "base64");
		const images = await Promise.all(
			[
				[2000, 1500],
				[1200, 2200],
			].map(async ([width, height]) => {
				const bytes = await new Bun.Image(seed).resize(width!, height!, { filter: "nearest" }).png().bytes();
				return { type: "image" as const, data: Buffer.from(bytes).toBase64(), mimeType: "image/png" };
			}),
		);

		const result = await normalizeModelContextImages(images, { autoResize: true });
		expect(result).toHaveLength(2);
		for (const image of result!) {
			expect(image.type).toBe("image");
			if (image.type !== "image") continue;
			const { width, height } = await new Bun.Image(Buffer.from(image.data, "base64")).metadata();
			expect(Math.max(width, height)).toBeLessThanOrEqual(1568);
		}
	});
});
