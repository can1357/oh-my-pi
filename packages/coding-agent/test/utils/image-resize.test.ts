import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { decodePng } from "@oh-my-pi/pi-coding-agent/tools/browser/screenshot";
import {
	fitImage,
	formatDimensionNote,
	readImageHeaderDimensions,
	resizeImage,
	setImageResizeLimits,
} from "@oh-my-pi/pi-coding-agent/utils/image-resize";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";

describe("readImageHeaderDimensions", () => {
	it.each([
		["WebP VP8", "524946461600000057454250565038200a0000001000009d012a41018e02", "image/webp", 1],
		["WebP VP8L", "5249464612000000574542505650384c050000002f4041a300", "image/webp", 1],
		["WebP VP8X", "524946461600000057454250565038580a000000000000004001008d0200", "image/webp", 1],
		["GIF", "47494638396141018e02000000", "image/gif", 4],
	])(
		"supplies render dimensions and MIME type for %s, but not from a truncated header",
		(_format, hex, mimeType, cut) => {
			const header = Buffer.from(hex, "hex");
			expect(readImageHeaderDimensions(header)).toEqual({ width: 321, height: 654, mimeType });
			expect(readImageHeaderDimensions(header.subarray(0, -cut))).toBeUndefined();
		},
	);
});

// 1x1 red PNG (69 bytes) — used as a Bun.Image seed to synthesize larger fixtures
// without checking binary blobs into the repo.
const RED_1X1_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

async function makeRedPng(width: number, height: number): Promise<string> {
	const seed = Buffer.from(RED_1X1_PNG_BASE64, "base64");
	const upscaled = await new Bun.Image(seed).resize(width, height, { filter: "nearest" }).png().bytes();
	return Buffer.from(upscaled).toBase64();
}

async function makeRedWebP(width: number, height: number): Promise<string> {
	const seed = Buffer.from(RED_1X1_PNG_BASE64, "base64");
	const upscaled = await new Bun.Image(seed)
		.resize(width, height, { filter: "nearest" })
		.webp({ quality: 90 })
		.bytes();
	return Buffer.from(upscaled).toBase64();
}

// Shared read-only fixtures, each the smallest solid-red image crossing its threshold:
// a 1600×400 strip past the 1568 cap (uniform red keeps format selection deterministic),
// and 200×200 sources inside every default cap (fast path).
let oversizedPng: string;
let smallPng: string;
let smallWebp: string;

beforeAll(async () => {
	[oversizedPng, smallPng, smallWebp] = await Promise.all([
		makeRedPng(1600, 400),
		makeRedPng(200, 200),
		makeRedWebP(200, 200),
	]);
});

describe("resizeImage defaults", () => {
	it.each([
		[false, ["image/jpeg", "image/webp"]],
		[true, ["image/png", "image/jpeg"]],
	])(
		"downscales inputs past 1568px on the long edge, keeping the aspect (excludeWebP: %p → %p)",
		async (excludeWebP, formats) => {
			const result = await resizeImage(
				{ type: "image", data: oversizedPng, mimeType: "image/png" },
				{ excludeWebP },
			);
			expect(result.wasResized).toBe(true);
			expect(Math.max(result.width, result.height)).toBeLessThanOrEqual(1568);
			expect(Math.abs(result.width / result.height - 1600 / 400)).toBeLessThan(0.01);
			// A lossy encode of a solid strip beats PNG unless WebP is excluded.
			expect(formats).toContain(result.mimeType);
			expect(result.buffer.length).toBeLessThanOrEqual(500 * 1024);
		},
	);

	it("pads a thin read-image strip to the provider's short-edge floor without distorting its content", async () => {
		const pixels = new Uint8Array(320 * 8 * 4);
		for (let i = 0; i < pixels.length; i += 4) pixels.set([255, 0, 0, 255], i);
		pixels.set([0, 0, 255, 255], 0);

		const result = await resizeImage(encodeRawPng(pixels, 320, 8, 4));
		const decoded = decodePng(await new Bun.Image(result.buffer).png().bytes());
		expect([decoded.width, decoded.height]).toEqual([1568, 200]);
		expect([...decoded.pixels.subarray(800 * 4, 801 * 4)]).toEqual([0, 0, 255, 255]);
		const center = (100 * decoded.width + 800) * 4;
		expect([...decoded.pixels.subarray(center, center + 4)]).toEqual([255, 0, 0, 255]);
		expect(formatDimensionNote(result)).toContain("Subtract padding offset (0, 80)");
	});

	it("preserves inputs already within budget and dimensions (fast path)", async () => {
		const result = await resizeImage({ type: "image", data: smallPng, mimeType: "image/png" });
		expect(result).toMatchObject({ wasResized: false, width: 200, height: 200, mimeType: "image/png" });
	});

	it("respects custom maxWidth/maxHeight overrides (browser-tool case)", async () => {
		const result = await resizeImage(
			{ type: "image", data: oversizedPng, mimeType: "image/png" },
			{ maxWidth: 1024, maxHeight: 1024, maxBytes: 150 * 1024, jpegQuality: 70 },
		);
		expect(result.wasResized).toBe(true);
		expect(Math.max(result.width, result.height)).toBeLessThanOrEqual(1024);
		expect(result.buffer.length).toBeLessThanOrEqual(150 * 1024);
	});

	// A small WebP would pass through the fast path; exclusion must force a re-encode, read at call time.
	it.each([
		[undefined, true, false],
		["1", false, false],
		["", false, true],
		["0", false, true],
	])("with OMP_NO_WEBP=%p and excludeWebP=%p keeps a small WebP as WebP: %p", async (env, excludeWebP, keepsWebP) => {
		const prior = Bun.env.OMP_NO_WEBP;
		try {
			if (env === undefined) delete Bun.env.OMP_NO_WEBP;
			else Bun.env.OMP_NO_WEBP = env;
			const options = excludeWebP ? { excludeWebP } : undefined;
			const result = await resizeImage({ type: "image", data: smallWebp, mimeType: "image/webp" }, options);
			expect(result.mimeType === "image/webp").toBe(keepsWebP);
			if (!keepsWebP) expect(["image/png", "image/jpeg"]).toContain(result.mimeType);
		} finally {
			if (prior === undefined) delete Bun.env.OMP_NO_WEBP;
			else Bun.env.OMP_NO_WEBP = prior;
		}
	});
});

// Deterministic xorshift RGB noise as a PNG. Noise defeats every encoder, so a
// small budget reliably forces the quality and dimension fallback ladders.
function makeNoisePng(width: number, height: number): Uint8Array {
	const pixels = new Uint8Array(width * height * 3);
	let state = 0x12345678;
	for (let i = 0; i < pixels.length; i++) {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		pixels[i] = state & 0xff;
	}
	return encodeRawPng(pixels, width, height, 3);
}

describe("resizeImage configurable limits", () => {
	afterEach(() => {
		// Module-level state: restore the built-in defaults so other tests are unaffected.
		setImageResizeLimits({});
	});

	it("keeps an image the built-in cap would shrink once images.maxDimension is raised", async () => {
		// 1600px wide: downscaled under the default 1568 cap. Failure mode: users who raise the
		// limit (e.g. for OCR) still get 1568px images sent to the model.
		setImageResizeLimits({ maxDimension: 2000 });
		const result = await resizeImage({ type: "image", data: oversizedPng, mimeType: "image/png" });

		expect(result.wasResized).toBe(false);
		expect(result.width).toBe(1600);
		expect(result.height).toBe(400);
	});

	it("lets explicit per-call caps win over the configured limits", async () => {
		// Browser screenshots pass their own 1024px cap; a raised global limit must not loosen it.
		setImageResizeLimits({ maxDimension: 4000 });
		const result = await resizeImage(
			{ type: "image", data: oversizedPng, mimeType: "image/png" },
			{ maxWidth: 1024, maxHeight: 1024 },
		);

		expect(result.wasResized).toBe(true);
		expect(result.width).toBeLessThanOrEqual(1024);
		expect(result.height).toBeLessThanOrEqual(1024);
	});

	it("restores the built-in cap when the configured limit is not a positive number", async () => {
		// A 0 or negative value in config.yml must not disable resizing or produce a zero-size target.
		setImageResizeLimits({ maxDimension: 4000 });
		setImageResizeLimits({ maxDimension: 0, maxBytes: -1 });
		const result = await resizeImage({ type: "image", data: oversizedPng, mimeType: "image/png" });

		expect(result.wasResized).toBe(true);
		expect(result.width).toBe(1568);
	});

	it("treats a fractional limit that rounds down to zero as unset", async () => {
		// 0.5 is positive but floors to 0. Failure mode: a typo in config.yml yields a 0x0 image
		// sent to the provider instead of falling back to the default cap.
		setImageResizeLimits({ maxDimension: 0.5 });
		const result = await resizeImage({ type: "image", data: oversizedPng, mimeType: "image/png" });

		expect(result.wasResized).toBe(true);
		expect(result.width).toBe(1568);
	});
});

describe("resizeImage tight budget fallback", () => {
	const maxBytes = 20 * 1024;
	let noisePng: Uint8Array;

	beforeAll(() => {
		noisePng = makeNoisePng(400, 400);
	});

	for (const excludeWebP of [false, true]) {
		it(`returns bytes that decode at the reported size within budget (excludeWebP: ${excludeWebP})`, async () => {
			// Precondition: the first full-size encode misses the budget, so the result
			// must come from the fallback ladder.
			const firstJpeg = await new Bun.Image(noisePng).jpeg({ quality: 80 }).bytes();
			expect(firstJpeg.length).toBeGreaterThan(maxBytes);

			const result = await resizeImage({ bytes: noisePng, mimeType: "image/png" }, { maxBytes, excludeWebP });

			expect(result.wasResized).toBe(true);
			expect(result.buffer.length).toBeLessThanOrEqual(maxBytes);
			expect(result.width).toBeLessThan(400);
			expect(result.height).toBeLessThan(400);
			const decoded = await new Bun.Image(result.buffer).metadata();
			expect(decoded.width).toBe(result.width);
			expect(decoded.height).toBe(result.height);
			expect(`image/${decoded.format}`).toBe(result.mimeType);
			if (excludeWebP) expect(result.mimeType).not.toBe("image/webp");
		});
	}
});

describe("resizeImage decode fallback", () => {
	const png = Buffer.alloc(33);
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
	png.writeUInt32BE(13, 8);
	png.write("IHDR", 12, "ascii");
	png.writeUInt32BE(1900, 16);
	png.writeUInt32BE(2474, 20);
	png.set([8, 2], 24);
	const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 8, 8, 0, 0, 0, 0, 3]);
	jpeg.writeUInt16BE(2474, 7);
	jpeg.writeUInt16BE(1900, 9);

	it.each([
		["PNG IHDR", png, "image/png"],
		["JPEG SOF", jpeg, "image/jpeg"],
	])("reports %s dimensions when Bun.Image rejects after reading the header", async (_name, bytes, mimeType) => {
		const result = await resizeImage({ type: "image", data: bytes.toBase64(), mimeType });
		expect(result).toMatchObject({
			width: 1900,
			height: 2474,
			originalWidth: 1900,
			originalHeight: 2474,
			wasResized: false,
		});
		expect(result.buffer.length).toBe(bytes.length);
	});
});

describe("resizeImage minimum dimension", () => {
	// A 1x1 PNG (e.g. an empty chart render) would pass the fast path and trip a provider 400.
	it.each([
		[undefined, 200],
		[64, 64],
	])("upscales a degenerate 1x1 image to the floor (minDimension: %p → %p)", async (minDimension, side) => {
		const result = await resizeImage(
			{ type: "image", data: RED_1X1_PNG_BASE64, mimeType: "image/png" },
			minDimension ? { minDimension } : undefined,
		);
		expect(result).toMatchObject({ wasResized: true, width: side, height: side });
		const meta = await new Bun.Image(Buffer.from(result.data, "base64")).metadata();
		expect([meta.width, meta.height]).toEqual([side, side]);
	});
});

describe("fitImage", () => {
	// TypeSafe Jev's documented bounds.
	const JEV = { minSide: 280, maxSide: 1568, minPixels: 78_400, maxPixels: 2_458_624, maxBytes: 16 * 1024 * 1024 };

	async function size(data: string): Promise<[number, number]> {
		const { width, height } = await new Bun.Image(Buffer.from(data, "base64")).metadata();
		return [width, height];
	}

	it("downscales past the max side keeping the aspect ratio", async () => {
		const { image, content } = await fitImage(
			{ type: "image", data: await makeRedPng(2000, 1000), mimeType: "image/png" },
			JEV,
		);

		expect(await size(image.data)).toEqual([1568, 784]);
		expect(image.mimeType).toBe("image/png");
		// Scaling alone keeps the source on the whole canvas, so fractions of it still measure the source.
		expect(content).toEqual({ top: 0, bottom: 1, left: 0, right: 1 });
	});

	it("upscales a tiny image to the min side", async () => {
		const { image } = await fitImage({ type: "image", data: RED_1X1_PNG_BASE64, mimeType: "image/png" }, JEV);

		expect(await size(image.data)).toEqual([280, 280]);
	});

	it("pads a strip the max side stops short of the min with its top-left pixel, content centered", async () => {
		// 401x41 red strip with a blue top-left pixel: scaling stops at 1568x160, padding makes 1568x280.
		const pixels = new Uint8Array(401 * 41 * 4);
		for (let i = 0; i < pixels.length; i += 4) pixels.set([255, 0, 0, 255], i);
		pixels.set([0, 0, 255, 255], 0);
		const strip = encodeRawPng(pixels, 401, 41, 4).toBase64();

		const { image, content } = await fitImage({ type: "image", data: strip, mimeType: "image/png" }, JEV);

		const { width, height, pixels: out } = decodePng(Buffer.from(image.data, "base64"));
		expect([width, height]).toEqual([1568, 280]);
		const pixel = (x: number, y: number) => [...out.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)];
		expect(pixel(784, 0)).toEqual([0, 0, 255, 255]);
		expect(pixel(784, 279)).toEqual([0, 0, 255, 255]);
		expect(pixel(784, 140)).toEqual([255, 0, 0, 255]);
		// The content edges bound exactly the source rows: padding just outside, source just inside.
		expect(content).toEqual({ top: 60 / 280, bottom: 220 / 280, left: 0, right: 1 });
		expect(pixel(784, 59)).toEqual([0, 0, 255, 255]);
		expect(pixel(784, 60)).toEqual([255, 0, 0, 255]);
		expect(pixel(784, 219)).toEqual([255, 0, 0, 255]);
		expect(pixel(784, 220)).toEqual([0, 0, 255, 255]);
	});

	it("falls back to JPEG when the PNG exceeds the byte cap", async () => {
		const noise = makeNoisePng(400, 400);
		const maxBytes = noise.length / 2;

		const { image } = await fitImage(
			{ type: "image", data: noise.toBase64(), mimeType: "image/png" },
			{ ...JEV, maxBytes },
		);

		expect(image.mimeType).toBe("image/jpeg");
		expect(Buffer.byteLength(image.data, "base64")).toBeLessThanOrEqual(maxBytes);
		expect(await size(image.data)).toEqual([400, 400]);
	});

	it("trims a size within the patch area to whole 32x32 patches", async () => {
		// 321x319 is under 100 patches of area but covers 11x10 patches; trimming the width to 320 covers 10x10.
		const { image } = await fitImage(
			{ type: "image", data: await makeRedPng(321, 319), mimeType: "image/png" },
			{ maxPatches: 100 },
		);

		expect(await size(image.data)).toEqual([320, 319]);
	});

	it("throws when no encoding fits the byte cap", async () => {
		const noise = makeNoisePng(400, 400);

		await expect(
			fitImage({ type: "image", data: noise.toBase64(), mimeType: "image/png" }, { ...JEV, maxBytes: 64 }),
		).rejects.toThrow("no encoding fits 64 bytes");
	});
});

describe("resizeImage translucency", () => {
	// A white disk with an antialiased rim on transparent black, the way icons store it.
	function whiteDiskPng(side: number): Uint8Array {
		const pixels = new Uint8Array(side * side * 4);
		const center = side / 2;
		for (let y = 0; y < side; y++) {
			for (let x = 0; x < side; x++) {
				const coverage = Math.min(
					1,
					Math.max(0, center - 4 - Math.hypot(x + 0.5 - center, y + 0.5 - center) + 0.5),
				);
				if (coverage > 0) pixels.set([255, 255, 255, Math.round(coverage * 255)], (y * side + x) * 4);
			}
		}
		return encodeRawPng(pixels, side, side, 4);
	}

	// JPEG would show the transparent black; resampling straight alpha would gray the rim.
	// Both the first candidate and the ladders (an impossible budget) keep the disk white.
	for (const excludeWebP of [false, true]) {
		for (const maxBytes of [500 * 1024, 1]) {
			it(`keeps a small icon's alpha without dark rims (excludeWebP: ${excludeWebP}, maxBytes: ${maxBytes})`, async () => {
				const result = await resizeImage(
					{ bytes: whiteDiskPng(64), mimeType: "image/png" },
					{ excludeWebP, maxBytes },
				);

				expect(result.wasResized).toBe(true);
				expect(result.mimeType).not.toBe("image/jpeg");
				if (excludeWebP) expect(result.mimeType).toBe("image/png");
				const { width, height, pixels } = decodePng(await new Bun.Image(result.buffer).png().bytes());
				expect([width, height]).toEqual([result.width, result.height]);
				expect(pixels[3]).toBe(0);
				expect(pixels[((height >> 1) * width + (width >> 1)) * 4 + 3]).toBe(255);
				let darkest = 255;
				for (let i = 0; i < pixels.length; i += 4) {
					if (pixels[i + 3] >= 32) darkest = Math.min(darkest, pixels[i], pixels[i + 1], pixels[i + 2]);
				}
				// Lossy WebP shifts colors a little; a rim bleeding black would be far darker.
				expect(darkest).toBeGreaterThan(230);
			});
		}
	}
});
