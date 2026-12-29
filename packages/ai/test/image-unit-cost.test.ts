import { expect, test } from "bun:test";
import { generateImage } from "../src/images";
import { testModel } from "./helpers/uai7";

const data = Buffer.from("image bytes").toString("base64");
const model = testModel({
	id: "bytedance-seed/seedream-5-5",
	api: "openrouter-images",
	provider: "openrouter",
	baseUrl: "https://openrouter.ai/api/v1",
	kind: "image",
	input: ["text", "image"],
	cost: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		image: { output: 0.02, input: 0.008, unit: "image" },
	},
});
const inputImage = { data, mimeType: "image/png" };

function pngBase64(width: number, height: number): string {
	const header = Buffer.alloc(26);
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header);
	header.write("IHDR", 12, "ascii");
	header.writeUInt32BE(width, 16);
	header.writeUInt32BE(height, 20);
	header[24] = 8;
	header[25] = 6;
	return header.toString("base64");
}

test("estimates per-image cost when the provider reports none", async () => {
	const result = await generateImage(
		model,
		{ prompt: "forest", inputImages: [inputImage] },
		{ apiKey: "test", fetch: async () => Response.json({ data: [{ b64_json: data }] }) },
	);
	expect(result.usage.cost.output).toBeCloseTo(0.02, 6);
	expect(result.usage.cost.input).toBeCloseTo(0.008, 6);
	expect(result.usage.cost.total).toBeCloseTo(0.028, 6);
});

test("estimates megapixel cost from generated and input image dimensions", async () => {
	const megapixelModel = testModel({
		...model,
		cost: { ...model.cost, image: { output: 0.03, input: 0.06, unit: "megapixel" } },
	});
	const result = await generateImage(
		megapixelModel,
		{ prompt: "forest", inputImages: [{ data: pngBase64(1000, 1000), mimeType: "image/png" }] },
		{
			apiKey: "test",
			fetch: async () => Response.json({ data: [{ b64_json: pngBase64(2000, 1000) }] }),
		},
	);
	expect(result.usage.cost.output).toBeCloseTo(0.06, 6);
	expect(result.usage.cost.input).toBeCloseTo(0.06, 6);
	expect(result.usage.cost.total).toBeCloseTo(0.12, 6);
});

test("keeps the provider-reported cost when present", async () => {
	const result = await generateImage(
		model,
		{ prompt: "forest" },
		{
			apiKey: "test",
			fetch: async () => Response.json({ data: [{ b64_json: data }], usage: { cost: 0.02 } }),
		},
	);
	expect(result.usage.cost.total).toBeCloseTo(0.02, 6);
});

test("preserves an explicitly reported zero cost", async () => {
	const result = await generateImage(
		model,
		{ prompt: "forest" },
		{
			apiKey: "test",
			fetch: async () => Response.json({ data: [{ b64_json: data }], usage: { cost: 0 } }),
		},
	);
	expect(result.usage.cost.total).toBe(0);
	expect(result.usage.cost.output).toBe(0);
	expect(result.usage.cost.input).toBe(0);
});

test("charges a per-request cost once regardless of image count", async () => {
	const requestModel = testModel({
		...model,
		cost: { ...model.cost, image: { output: 0.03, unit: "request" } },
	});
	const result = await generateImage(
		requestModel,
		{ prompt: "forest" },
		{
			apiKey: "test",
			fetch: async () => Response.json({ data: [{ b64_json: data }, { b64_json: data }] }),
		},
	);
	expect(result.usage.cost.total).toBeCloseTo(0.03, 6);
});

test("does not guess megapixel cost when output dimensions are unavailable", async () => {
	const megapixelModel = testModel({
		...model,
		cost: { ...model.cost, image: { output: 0.03, unit: "megapixel" } },
	});
	const result = await generateImage(
		megapixelModel,
		{ prompt: "forest" },
		{ apiKey: "test", fetch: async () => Response.json({ data: [{ b64_json: data }] }) },
	);
	expect(result.usage.cost.total).toBe(0);
});
