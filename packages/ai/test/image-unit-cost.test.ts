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
