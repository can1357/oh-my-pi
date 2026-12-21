import { describe, expect, it } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { ImageContent, Model, ProviderSessionState, StreamOptions } from "@oh-my-pi/pi-ai/types";
import { assistantMessage, testModel, toolResultMessage } from "./helpers/uai2";

const RED_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const MB = 1024 * 1024;

const makeModel = (compat?: { maxImageDimension?: number }) =>
	testModel("anthropic-messages", "minimax", "MiniMax-M3", {
		baseUrl: "https://api.minimax.io/anthropic",
		reasoning: false,
		input: ["text", "image"],
		compat,
	});

type ImageSource = { type: "base64"; data: string } | { type: "url"; url: string } | { type: "file"; file_id: string };
type WireImage = { type: "image"; source: ImageSource };

async function redPngBytes(width: number, height: number): Promise<Uint8Array> {
	return new Bun.Image(Buffer.from(RED_1X1, "base64")).resize(width, height, { filter: "nearest" }).png().bytes();
}
const redPng = async (width: number, height: number) =>
	Buffer.from(await redPngBytes(width, height)).toString("base64");
const png = (data: string, extra: Partial<ImageContent> = {}): ImageContent => ({
	type: "image",
	data,
	mimeType: "image/png",
	...extra,
});
const dims = (data: string) => new Bun.Image(Buffer.from(data, "base64")).metadata();

/** Image blocks of the tool_result carrying `images`, as sent on the wire. */
async function sentImages(
	images: ImageContent[],
	model: Model<"anthropic-messages"> = makeModel(),
	options: Pick<StreamOptions, "providerSessionState" | "onProviderLatch"> = {},
): Promise<WireImage[]> {
	const { promise, resolve } = Promise.withResolvers<{ messages: Array<{ content: unknown }> }>();
	const controller = new AbortController();
	controller.abort();
	void streamAnthropic(
		model,
		{
			messages: [
				{ role: "user", content: "Render plots.", timestamp: 1 },
				assistantMessage([{ type: "toolCall", id: "toolu_test", name: "plot", arguments: {} }]),
				toolResultMessage("toolu_test", "plots", {
					toolName: "plot",
					content: [{ type: "text", text: "plots" }, ...images],
				}),
			],
		},
		{
			apiKey: "sk-ant-test",
			isOAuth: false,
			signal: controller.signal,
			onPayload: payload => resolve(payload as never),
			...options,
		},
	);
	const content = (await promise).messages.at(-1)?.content as Array<{ type: string; content: WireImage[] }>;
	return content.find(block => block.type === "tool_result")!.content.filter(block => block.type === "image");
}

const base64 = (image: WireImage | undefined) => (image?.source.type === "base64" ? image.source.data : "");

describe("Anthropic many-image payload resizing", () => {
	it.each([
		[20, true],
		[19, false],
	])("with %i extra images, downscales the oversized one: %p", async (extra, resized) => {
		const largeData = await redPng(2400, 1200);
		const large = png(largeData);
		const images = await sentImages([large, ...Array.from({ length: extra }, () => png(RED_1X1))]);
		expect(images).toHaveLength(extra + 1);
		expect(large.data).toBe(largeData);
		if (!resized) {
			expect(base64(images[0])).toBe(largeData);
			return;
		}
		expect(base64(images[1])).toBe(RED_1X1);
		const { width, height } = await dims(base64(images[0]));
		expect(width).toBeLessThanOrEqual(2000);
		expect(height).toBeLessThanOrEqual(2000);
	});

	it("keeps already-sent images capped after the count drops back under the threshold", async () => {
		const large = png(await redPng(2400, 1200));
		const smalls = Array.from({ length: 20 }, () => png(RED_1X1));
		const latches: string[] = [];
		const options = {
			providerSessionState: new Map<string, ProviderSessionState>(),
			onProviderLatch: (latch: { name: string }) => latches.push(latch.name),
		};
		const [crossed] = await sentImages([large, ...smalls], makeModel(), options);
		expect((await dims(base64(crossed))).width).toBeLessThanOrEqual(2000);
		// Stepped eviction leaves 20 images: the earlier image keeps its capped bytes.
		const [dropped] = await sentImages([large, ...smalls.slice(1)], makeModel(), options);
		expect(base64(dropped)).toBe(base64(crossed));
		expect(latches).toEqual(["image-cap"]);
	});

	it("sends Claude's earlier images unchanged when the 21st arrives", async () => {
		const smalls = Array.from({ length: 20 }, () => png(RED_1X1));
		const images = [png(await redPng(2400, 1200)), png(await redPng(3600, 40)), ...smalls];
		const claude = testModel("anthropic-messages", "anthropic", "claude-opus-5-6", {
			baseUrl: "https://api.anthropic.com",
			input: ["text", "image"],
		});
		const options = { providerSessionState: new Map<string, ProviderSessionState>() };
		const twenty = await sentImages(images.slice(0, 20), claude, options);
		const twentyOne = await sentImages(images.slice(0, 21), claude, options);
		expect(twentyOne.slice(0, 20)).toEqual(twenty);
		expect((await dims(base64(twentyOne[0]))).width).toBe(2400);
		// Claude rejects an edge over 3,000 px in a request of more than 20 images.
		expect((await dims(base64(twentyOne[1]))).width).toBe(3000);
	});

	// Reproduces the 400 "At least one of the image dimensions exceed max allowed size: 8000 pixels"
	// from a full-page screenshot; the cap is resolved model policy (`max-image-dimension`).
	it.each([
		[undefined, 8000, 224],
		[4000, 4000, 112],
	])("clamps a tall image to maxImageDimension=%p", async (maxImageDimension, height, width) => {
		const tallData = await redPng(240, 8570);
		const tall = png(tallData);
		const model = makeModel(maxImageDimension ? { maxImageDimension } : undefined);
		const [image, ...rest] = await sentImages([tall], model);
		expect(rest).toHaveLength(0);
		expect(tall.data).toBe(tallData);
		expect(await dims(base64(image))).toMatchObject({ width, height });
	});

	it("re-encodes an image past Anthropic's 10 MB payload limit", async () => {
		// Trailing bytes after IEND stand in for a dense screenshot: inside the 8000px cap, over the byte cap.
		const heavyData = Buffer.concat([await redPngBytes(1200, 900), Buffer.alloc(8 * MB, 7)]).toString("base64");
		expect(heavyData.length).toBeGreaterThan(10 * MB);
		const heavy = png(heavyData);
		const [image] = await sentImages([heavy]);
		expect(base64(image).length).toBeLessThanOrEqual(9 * MB);
		expect(heavy.data).toBe(heavyData);
		// Only the payload was over the limit, so the pixels survive intact.
		expect(await dims(base64(image))).toMatchObject({ width: 1200, height: 900 });
	});

	it("clamps referenced images and drops the reference when the bytes change", async () => {
		// Anthropic validates fetched URL/file references too, so oversized ones 400 like inline bytes.
		const tallData = await redPng(240, 8570);
		const mirrored = png(tallData, { url: "https://blobs.test/tall.png" });
		const referenced = png(tallData, { providerFile: { provider: "anthropic", id: "file_tall" } });
		const images = await sentImages([mirrored, referenced]);
		expect(images).toHaveLength(2);
		for (const image of images) expect((await dims(base64(image))).height).toBe(8000);
		expect(mirrored.url).toBe("https://blobs.test/tall.png");
		expect(referenced.providerFile?.id).toBe("file_tall");
	});

	it("keeps the reference on a referenced image already inside the caps", async () => {
		const images = await sentImages([png(RED_1X1, { url: "https://blobs.test/small.png" })]);
		expect(images.map(block => block.source)).toEqual([{ type: "url", url: "https://blobs.test/small.png" }]);
	});
});
