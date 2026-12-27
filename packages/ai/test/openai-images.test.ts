import { expect, test } from "bun:test";
import { generateOpenAIImage } from "../src/images/openai-images";
import type { ImageGenerationRequest } from "../src/images/types";
import type { FetchImpl } from "../src/types";
import { testModel } from "./helpers/uai7";

const data = Buffer.from("image bytes").toString("base64");
const image = { data, mimeType: "image/png" };

function generate(
	provider: string,
	id: string,
	fetch: FetchImpl,
	count = 0,
	options: Pick<ImageGenerationRequest, "background" | "quality"> = {},
) {
	const model = testModel({
		id,
		api: "openai-images",
		provider,
		baseUrl: `https://${provider}.example/v1`,
		kind: "image",
		input: ["text", "image"],
	});
	return generateOpenAIImage(
		model,
		{ prompt: "paint", inputImages: count ? Array.from({ length: count }, () => image) : undefined, ...options },
		{ apiKey: "test", fetch },
	);
}

const success = () => Response.json({ data: [{ b64_json: data }] });
const badFormat = () => Response.json({ error: { message: "response_format is not supported" } }, { status: 400 });

test.each([
	["gpt-image-2.5-2026-08-01", 0, "generations"],
	["chatgpt-image-latest", 1, "edits"],
] as const)("omits response_format for %s JSON requests to a strict gateway", async (id, count, route) => {
	const result = await generate(
		"gateway",
		id,
		async (input, init) => {
			expect(String(input)).toBe(`https://gateway.example/v1/images/${route}`);
			const body = JSON.parse(String(init?.body));
			expect(body.model).toBe(id);
			if (count) {
				expect(body.images).toEqual([{ image_url: `data:image/png;base64,${data}` }]);
				expect(body).not.toHaveProperty("input_references");
			}
			return "response_format" in body ? badFormat() : success();
		},
		count,
	);
	expect(result.images[0]?.data).toBe(data);
});

test.each([0, 1])(
	"sends background and quality to GPT Image models and reports what was rendered (%d inputs)",
	async count => {
		const result = await generate(
			"openai",
			"gpt-image-2.6-sunburst",
			async (_input, init) => {
				const body = init?.body;
				const sent =
					body instanceof FormData
						? { background: body.get("background"), quality: body.get("quality") }
						: JSON.parse(String(body));
				expect(sent).toMatchObject({ background: "transparent", quality: "max" });
				return Response.json({
					data: [{ b64_json: data }],
					size: "1536x1024",
					quality: "high",
					background: "transparent",
				});
			},
			count,
			{ background: "transparent", quality: "max" },
		);
		expect(result.images).toMatchObject([{ size: "1536x1024", quality: "high", background: "transparent" }]);
	},
);

test("does not send GPT Image options to other models on the Images API", async () => {
	await generate(
		"gateway",
		"flux-1",
		async (_input, init) => {
			const body = JSON.parse(String(init?.body));
			expect(body).not.toHaveProperty("background");
			expect(body).not.toHaveProperty("quality");
			return success();
		},
		0,
		{ background: "opaque", quality: "high" },
	);
});

test.each([
	[1, "image"],
	[2, "image[]"],
] as const)("sends %d GPT Image edit inputs as multipart %s", async (count, key) => {
	const result = await generate(
		"openai",
		"gpt-image-1",
		async (_input, init) => {
			const form = init?.body;
			if (!(form instanceof FormData)) throw new Error("Expected multipart image edit");
			expect(form.get("model")).toBe("gpt-image-1");
			const files = form.getAll(key);
			expect(files).toHaveLength(count);
			for (const file of files) expect(file).toBeInstanceOf(File);
			expect(form.has(key === "image" ? "image[]" : "image")).toBe(false);
			return form.has("response_format") ? badFormat() : success();
		},
		count,
	);
	expect(result.images[0]?.data).toBe(data);
});

test.each([
	["gateway", "flux-1", 0],
	["gateway", "flux-1", 1],
	["xai", "grok-imagine-image", 0],
] as const)("preserves legacy JSON response_format on %s/%s with %d inputs", async (provider, id, count) => {
	let body: Record<string, unknown> | undefined;
	await generate(
		provider,
		id,
		async (_input, init) => {
			body = JSON.parse(String(init?.body));
			return success();
		},
		count,
	);
	expect(body?.response_format).toBe("b64_json");
	if (provider === "xai") expect(body?.resolution).toBe("1k");
});

test("preserves legacy response_format for multipart DALL-E edits", async () => {
	let form: FormData | undefined;
	await generate(
		"openai",
		"dall-e-2",
		async (_input, init) => {
			if (!(init?.body instanceof FormData)) throw new Error("Expected multipart image edit");
			form = init.body;
			return success();
		},
		1,
	);
	expect(form?.get("response_format")).toBe("b64_json");
});

test("sends Stencil Cloud its aspect ratio, resolution and references, at most five", async () => {
	const requests: { url: string; body: Record<string, unknown> }[] = [];
	const model = testModel({
		id: "xai/grok-imagine-image-2.0",
		api: "openai-images",
		provider: "stencil",
		baseUrl: "https://cloud.example.test/v1",
		kind: "image",
		input: ["text", "image"],
	});
	const run = (count: number, imageSize?: string, aspectRatio?: string) =>
		generateOpenAIImage(
			model,
			{
				prompt: "paint",
				aspectRatio,
				imageSize,
				inputImages: Array.from({ length: count }, () => image),
			},
			{
				apiKey: "test",
				fetch: async (input, init) => {
					requests.push({ url: String(input), body: JSON.parse(String(init?.body)) });
					return success();
				},
			},
		);
	const body = {
		model: "xai/grok-imagine-image-2.0",
		prompt: "paint",
		n: 1,
		response_format: "b64_json",
	};
	await run(0, "1024x1024", "16:9");
	await run(5, "1536x1024");
	await expect(run(6)).rejects.toThrow("stencil image edits accept up to 5 reference images; got 6");
	expect(requests).toEqual([
		{
			url: "https://cloud.example.test/v1/images/generations",
			body: { ...body, aspect_ratio: "16:9", resolution: "1k" },
		},
		{
			url: "https://cloud.example.test/v1/images/edits",
			body: {
				...body,
				aspect_ratio: "3:2",
				resolution: "2k",
				images: Array.from({ length: 5 }, () => ({ image_url: `data:image/png;base64,${data}` })),
			},
		},
	]);
});

test("merges compat.extraBody into generations and JSON edit bodies", async () => {
	const extraBody = { watermark: false, seed: 7 };
	const model = testModel({
		id: "sensenova-u1.6-lite",
		api: "openai-images",
		provider: "sensenova",
		baseUrl: "https://sensenova.example/v1",
		kind: "image",
		input: ["text"],
		compat: { extraBody },
	});

	const bodies: Array<Record<string, unknown>> = [];
	const fetch: FetchImpl = async (input, init) => {
		expect(String(input)).toContain("/images/");
		bodies.push(JSON.parse(String(init?.body)));
		return success();
	};

	await generateOpenAIImage(model, { prompt: "paint" }, { apiKey: "test", fetch });
	await generateOpenAIImage(model, { prompt: "paint", inputImages: [image] }, { apiKey: "test", fetch });

	expect(bodies).toHaveLength(2);
	for (const body of bodies) {
		expect(body.watermark).toBe(false);
		expect(body.seed).toBe(7);
		expect(body.model).toBe("sensenova-u1.6-lite");
	}
	// Edit references stay authoritative over extraBody.
	expect(bodies[1]?.images).toEqual([{ image_url: `data:image/png;base64,${data}` }]);
});
