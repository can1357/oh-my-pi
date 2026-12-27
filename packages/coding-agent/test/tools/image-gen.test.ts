import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import { type Api, type FetchImpl, type Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type ImageGenParams, imageGenTool } from "@oh-my-pi/pi-coding-agent/tools/image-gen";
import { readRgba } from "@oh-my-pi/pi-coding-agent/utils/image-resize";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { hasFsCode, removeWithRetries, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const generatedImagePaths: string[] = [];
const PNG_DATA = Buffer.from("catalog-image").toString("base64");
const WEBP_DATA = Buffer.from("hosted-image").toString("base64");
/** A real 3x2 PNG, for the paths that decode the image. */
const REAL_PNG_DATA = encodeRawPng(new Uint8Array(3 * 2 * 3), 3, 2, 3).toBase64();

afterAll(async () => {
	await Promise.all(generatedImagePaths.map(imagePath => removeWithRetries(imagePath)));
});

function catalogModel(provider: string, id: string, api: Api, kind: "chat" | "image" = "image"): Model<Api> {
	return buildModel({
		id,
		name: `${provider}/${id}`,
		api,
		provider,
		baseUrl: `https://${provider}.example/v1`,
		kind,
		reasoning: false,
		input: kind === "image" ? ["text", "image"] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
	});
}

function createRegistry(models: Model<Api>[], credentials: Record<string, string | undefined> = {}): ModelRegistry {
	const authStorage = createInMemoryAuthStorage();
	for (const model of models) {
		const credential = credentials[model.provider];
		if (credential !== undefined) authStorage.keys.setRuntime(model.provider, credential);
		else if (!(model.provider in credentials)) authStorage.keys.setRuntime(model.provider, `key-${model.provider}`);
	}
	const registry = new ModelRegistry(authStorage);
	registry.getAvailable = (kind = "chat") =>
		kind === "all" ? [...models] : models.filter(model => modelKind(model) === kind);
	registry.getAll = () => [...models];
	registry.find = (provider, modelId) => models.find(model => model.provider === provider && model.id === modelId);
	return registry;
}

interface ContextOptions {
	models: Model<Api>[];
	settings?: Settings;
	fetch: FetchImpl;
	activeModel?: Model<Api>;
	credentials?: Record<string, string | undefined>;
}

function createContext(options: ContextOptions): CustomToolContext {
	return {
		fetch: options.fetch,
		sessionManager: SessionManager.inMemory("/tmp"),
		modelRegistry: createRegistry(options.models, options.credentials),
		model: options.activeModel,
		settings: options.settings ?? Settings.isolated(),
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
	};
}

function imageResponse(mediaType = "image/png"): Response {
	return new Response(JSON.stringify({ data: [{ b64_json: PNG_DATA, media_type: mediaType }] }), {
		status: 200,
		headers: { "content-type": "application/json" },
	});
}

function hostedResponse(): Response {
	return new Response(
		JSON.stringify({
			output: [
				{
					type: "image_generation_call",
					result: WEBP_DATA,
					revised_prompt: "catalog-hosted prompt",
					status: "completed",
				},
			],
		}),
		{ status: 200, headers: { "content-type": "application/json" } },
	);
}

async function generate(ctx: CustomToolContext, params: Partial<ImageGenParams> = {}) {
	const result = await imageGenTool.execute("image-gen", { subject: "a lighthouse", ...params }, undefined, ctx);
	generatedImagePaths.push(...(result.details?.imagePaths ?? []));
	return result;
}

function imageRole(primary: Model<Api>, fallback?: Model<Api>): Settings {
	return Settings.isolated({
		modelRoles: { image: `${primary.provider}/${primary.id}` },
		...(fallback ? { "retry.fallbackChains": { image: [`${fallback.provider}/${fallback.id}`] } } : {}),
	});
}

function imageClient(
	opts: Omit<ContextOptions, "fetch">,
	respond: (index: number) => Response = () => imageResponse(),
) {
	const requests: { url: string; body: Record<string, unknown>; headers: Headers }[] = [];
	const ctx = createContext({
		...opts,
		fetch: async (input, init) => {
			requests.push({
				url: String(input),
				body: JSON.parse(String(init?.body)),
				headers: new Headers(init?.headers),
			});
			return respond(requests.length - 1);
		},
	});
	return { ctx, requests, run: (params?: Partial<ImageGenParams>) => generate(ctx, params) };
}

const first = catalogModel("deepinfra", "first-image", "openai-images");
const second = catalogModel("openrouter", "second-image", "openrouter-images");
const xai = catalogModel("xai", "grok-imagine-image", "openai-images");
const active = catalogModel("xai", "grok-4.5", "openai-responses", "chat");
const xaiGenerate = "https://xai.example/v1/images/generations";
const codexImage = catalogModel("openai-codex", "gpt-image-2", "openai-codex-responses");
const codexCarrier = catalogModel("openai-codex", "gpt-5.5", "openai-codex-responses", "chat");
const completed = (output: object[]) => ({ type: "response.completed", response: { output } });
const imageItem = (result: string) => ({ type: "image_generation_call", result });
function codexResponse(...events: object[]) {
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}
function codexClient(respond: () => Response) {
	return imageClient({ models: [codexImage, codexCarrier], settings: imageRole(codexImage) }, respond);
}

const input = [{ data: PNG_DATA, mime_type: "image/png" }];

describe("imageGenTool catalog routing", () => {
	afterEach(() => vi.restoreAllMocks());

	it("offline skips a foreign image backend and uses a same-provider fallback", async () => {
		const settings = Settings.isolated({
			"models.offline": true,
			modelRoles: { image: "deepinfra/first-image" },
			"retry.fallbackChains": { image: ["xai/grok-imagine-image"] },
		});
		const { run, requests } = imageClient({ models: [first, xai, active], settings, activeModel: active });
		expect((await run()).details?.provider).toBe("xai");
		expect(requests.map(req => req.url)).toEqual([xaiGenerate]);
	});

	it("uses an explicit model override ahead of the configured role", async () => {
		const { run, requests } = imageClient({ models: [first, second], settings: imageRole(first, second) });
		expect((await run({ model: "openrouter/second-image" })).details?.model).toBe("second-image");
		expect(requests.map(req => req.url)).toEqual(["https://openrouter.example/v1/images"]);
	});

	it("reaches Stencil's image model by default, after any other image provider", async () => {
		// Cloud runs no hosted image tool, so a Stencil GPT session must not carry the request itself.
		const session = catalogModel("stencil", "openai/gpt-6.3-astra", "openai-responses", "chat");
		const stencil = [
			session,
			catalogModel("stencil", "xai/grok-imagine-image", "openai-images"),
			catalogModel("stencil", "xai/grok-imagine-image-2.0", "openai-images"),
		];
		const alone = imageClient({ models: stencil, activeModel: session });
		expect((await alone.run()).details).toMatchObject({ provider: "stencil", model: "xai/grok-imagine-image-2.0" });
		expect(alone.requests.map(req => req.url)).toEqual(["https://stencil.example/v1/images/generations"]);

		const flux = catalogModel("deepinfra", "black-forest-labs/FLUX-2-pro", "openai-images");
		const both = imageClient({ models: [...stencil, flux], activeModel: session });
		expect((await both.run()).details?.provider).toBe("deepinfra");
	});

	it("tries the session model's image swap before the default chain", async () => {
		const openai = catalogModel("openai", "gpt-image-2", "openai-responses");
		const { run, requests } = imageClient({ models: [openai, xai, active], activeModel: active });
		expect((await run()).details?.provider).toBe("xai");
		expect(requests.map(req => req.url)).toEqual([xaiGenerate]);
	});

	it.each([
		[first, { deepinfra: undefined }],
		[catalogModel("custom", "unsupported-image", "openai-completions"), {}],
	] as const)("skips unusable $0.id and continues the chain", async (primary, credentials) => {
		const { run, requests } = imageClient({
			models: [primary, second],
			settings: imageRole(primary, second),
			credentials,
		});
		expect((await run()).details?.model).toBe("second-image");
		expect(requests.map(req => req.url)).toEqual(["https://openrouter.example/v1/images"]);
	});

	it("advances after provider HTTP failures and aggregates an exhausted chain", async () => {
		const opts = { models: [first, second], settings: imageRole(first, second) };
		const succeeded = imageClient(opts, index =>
			index === 0 ? new Response("first failed", { status: 503 }) : imageResponse(),
		);
		expect((await succeeded.run()).details?.model).toBe("second-image");

		const gatewayPage = `<!DOCTYPE html><body>${"<p>Bad gateway</p>\n".repeat(500)}</body>`;
		const failed = imageClient(opts, index =>
			index === 0
				? Response.json({ error: { message: "Duplicate parameter: 'image'." } }, { status: 400 })
				: new Response(gatewayPage, { status: 502 }),
		);
		const error = await failed.run().catch((cause: unknown) => cause);
		if (!(error instanceof AggregateError)) throw new Error("Expected an exhausted image chain");
		expect(error.errors).toHaveLength(2);
		expect(error.message).toContain("deepinfra/first-image image request failed (400): Duplicate parameter: 'image'");
		expect(error.message).toContain("openrouter/second-image image request failed (502)");
		expect(error.message).not.toContain("\n");
		expect(error.message.length).toBeLessThan(gatewayPage.length / 4);
	});

	it("propagates transport I/O failures without trying the next model", async () => {
		const { run, requests } = imageClient({ models: [first, second], settings: imageRole(first, second) }, () => {
			throw new TypeError("socket closed");
		});
		await expect(run()).rejects.toThrow("socket closed");
		expect(requests).toHaveLength(1);
	});

	it("falls back from missing OpenAI edits to generations, forwarding the selected model and references", async () => {
		const { run, requests } = imageClient({ models: [first], settings: imageRole(first) }, index =>
			index === 0 ? new Response("missing edits", { status: 404 }) : imageResponse(),
		);
		await run({ input });
		expect(requests.map(req => req.url)).toEqual([
			"https://deepinfra.example/v1/images/edits",
			"https://deepinfra.example/v1/images/generations",
		]);
		const [edit, fallback] = requests.map(req => req.body);
		expect(edit).toMatchObject({
			model: "first-image",
			images: [{ image_url: `data:image/png;base64,${PNG_DATA}` }],
		});
		expect(edit).not.toHaveProperty("input_references");
		expect(fallback).toEqual(edit);
	});

	it("uses OpenRouter native images with edit references and response media types", async () => {
		const { run, requests } = imageClient({ models: [second], settings: imageRole(second) }, () =>
			imageResponse("image/webp"),
		);
		const result = await run({ input, aspect_ratio: "16:9" });
		expect(requests[0]?.body).toMatchObject({
			model: "second-image",
			n: 1,
			aspect_ratio: "16:9",
			input_references: [{ type: "image_url", image_url: { url: `data:image/png;base64,${PNG_DATA}` } }],
		});
		expect(result.content).toEqual([
			expect.objectContaining({ type: "text" }),
			{ type: "image", data: PNG_DATA, mimeType: "image/webp" },
		]);
		expect(result.details?.imagePaths).toHaveLength(1);
	});

	it("uses the selected Gemini catalog id and base URL", async () => {
		const model = catalogModel("google", "gemini-selected-image", "google-generative-ai");
		const { run, requests } = imageClient({ models: [model], settings: imageRole(model) }, () =>
			Response.json({
				candidates: [{ content: { parts: [{ inlineData: { data: PNG_DATA, mimeType: "image/png" } }] } }],
			}),
		);
		expect((await run()).details?.model).toBe("gemini-selected-image");
		expect(requests[0]?.url).toBe("https://google.example/v1/models/gemini-selected-image:generateContent");
	});

	it("routes OpenAI hosted images through the active same-provider carrier", async () => {
		const image = catalogModel("openai", "gpt-image-selected", "openai-responses");
		const carrier = catalogModel("openai", "gpt-5.5", "openai-responses", "chat");
		const { run, requests } = imageClient(
			{ models: [image, carrier], activeModel: carrier, settings: imageRole(image) },
			hostedResponse,
		);
		expect((await run()).details?.model).toBe("gpt-image-selected");
		expect(requests[0]?.body).toMatchObject({
			model: "gpt-5.5",
			tools: [{ type: "image_generation", model: "gpt-image-selected" }],
		});
	});

	it.each(["my-proxy", "litellm"])(
		"lets %s generate via a hosted session model without its swap target",
		async provider => {
			const model = catalogModel(provider, "gpt-5.6-sol", "openai-responses", "chat");
			const { ctx, run, requests } = imageClient({ models: [model], activeModel: model }, hostedResponse);
			expect((await run()).details?.imageCount).toBe(1);
			expect(requests[0]?.body).toMatchObject({ model: "gpt-5.6-sol", tools: [{ type: "image_generation" }] });
			expect((requests[0]?.body.tools as object[] | undefined)?.[0]).not.toHaveProperty("model");
			if (provider === "litellm")
				expect(requests[0]?.headers.get("x-litellm-session-id")).toBe(ctx.sessionManager.getSessionId());
		},
	);

	it("uses a Codex carrier without sending an image tool model, and reports the backend configuration", async () => {
		const { run, requests } = codexClient(() =>
			codexResponse(
				{ type: "response.output_item.done", item: { ...imageItem(WEBP_DATA), size: "1774x887", quality: "low" } },
				{
					type: "response.completed",
					response: {
						output: [],
						tools: [{ type: "image_generation", model: "gpt-image-2-codex", size: "auto", quality: "auto" }],
					},
				},
			),
		);
		const result = await run({ aspect_ratio: "16:9" });
		expect(requests[0]?.body).toMatchObject({ model: "gpt-5.5", tools: [{ type: "image_generation" }] });
		expect((requests[0]?.body.tools as object[] | undefined)?.[0]).not.toHaveProperty("model");
		expect(result.details?.model).toBe("gpt-image-2-codex");
		expect(result.content[1]).toMatchObject({ type: "image", data: WEBP_DATA });
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toContain("Model: gpt-image-2-codex (catalog entry openai-codex/gpt-image-2)");
		expect(text).toContain("(1774x887, quality low)");
	});

	it("cuts out through Codex: the file stays transparent, the model sees it on gray", async () => {
		// Left half solid red, right half see-through with leftover green behind it.
		const pixels = new Uint8Array(4 * 2 * 4);
		for (let i = 0; i < pixels.length; i += 4) pixels.set((i / 4) % 4 < 2 ? [255, 0, 0, 255] : [0, 255, 0, 0], i);
		const cutout = encodeRawPng(pixels, 4, 2, 4).toBase64();
		const { run, requests } = codexClient(() =>
			codexResponse(completed([{ ...imageItem(cutout), size: "4x2", quality: "medium" }])),
		);
		const result = await run({ background: "transparent", quality: "high", image_size: "1536x1024" });
		expect(requests[0]?.body).toMatchObject({ tools: [{ background: "transparent", quality: "high" }] });
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		// What was rendered, not what was asked for.
		expect(text).toContain("(1536x1024, quality medium, transparent background)");

		const middleRow = async (bytes: Uint8Array) => {
			const image = await readRgba(new Bun.Image(bytes));
			const row = image!.pixels.subarray(512 * 1536 * 4, 513 * 1536 * 4);
			return (x: number) => Array.from(row.subarray(x * 4, x * 4 + 4));
		};
		const saved = await middleRow(fs.readFileSync(result.details!.imagePaths[0]!));
		expect(saved(100).slice(0, 3)).toEqual([255, 0, 0]);
		expect(saved(100)[3]).toBeGreaterThan(240);
		expect(saved(1400)[3]).toBeLessThan(16);
		// Resizing must not pull the hidden green into the visible edge.
		const edge = Array.from({ length: 1536 }, (_, x) => saved(x)).filter(pixel => pixel[3]! > 16);
		expect(Math.max(...edge.map(pixel => pixel[1]!))).toBeLessThan(16);

		const preview = result.content[1];
		if (preview?.type !== "image") throw new Error("Expected an image");
		const [r, g, b, a] = (await middleRow(Buffer.from(preview.data, "base64")))(1400);
		expect(a).toBe(255);
		// The gray it is composited on, not the leftover green.
		for (const channel of [r, g, b]) expect(Math.abs(channel! - 0xc0)).toBeLessThan(8);
	});

	it("says so when a requested cutout comes back opaque, whatever the provider reports", async () => {
		const opaque = encodeRawPng(new Uint8Array(4 * 2 * 4).fill(255), 4, 2, 4).toBase64();
		const { run } = codexClient(() =>
			codexResponse(completed([{ ...imageItem(opaque), background: "transparent" }])),
		);
		const result = await run({ background: "transparent" });
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toContain("The cutout failed");
		expect(text).not.toContain("transparent background");
		expect(result.content[1]).toEqual({ type: "image", data: opaque, mimeType: "image/png" });
	});

	it("skips image models that would silently return an opaque picture", async () => {
		const { run, requests } = imageClient(
			{ models: [first, codexImage, codexCarrier], settings: imageRole(first, codexImage) },
			() => codexResponse(completed([imageItem(WEBP_DATA)])),
		);
		expect((await run({ background: "transparent" })).details?.provider).toBe("openai-codex");
		expect(requests).toHaveLength(1);

		const onlyOpaque = imageClient({ models: [first], settings: imageRole(first) });
		await expect(onlyOpaque.run({ background: "transparent" })).rejects.toThrow(
			/deepinfra\/first-image \(no transparent background\)/,
		);
		expect(onlyOpaque.requests).toEqual([]);
		expect((await onlyOpaque.run({ background: "opaque" })).details?.provider).toBe("deepinfra");
	});

	it("fails when Codex returns no image", async () => {
		await expect(codexClient(() => codexResponse(completed([]))).run()).rejects.toThrow(/returned no image/);
	});

	it.each([
		[{ aspect_ratio: "3:2" }, "landscape image, 3:2 aspect ratio", "1536x1024"],
		[{ image_size: "1024x1536" }, "portrait image, 1024x1536 pixels", "1024x1536"],
	] as const)("sends the Codex size in the prompt and tool: %j", async (param, description, size) => {
		const { run, requests } = codexClient(() => codexResponse(completed([imageItem(REAL_PNG_DATA)])));
		const result = await run({ subject: "apple", ...param });
		expect(requests[0]?.body).toMatchObject({
			input: [{ content: [{ text: `apple.\n\nOutput format: ${description}.` }] }],
			tools: [{ size }],
		});
		if (!("image_size" in param)) return;
		const image = result.content[1];
		if (image?.type !== "image") throw new Error("Expected an image");
		const dimensions = { width: 1024, height: 1536 };
		expect(await new Bun.Image(Buffer.from(image.data, "base64")).metadata()).toMatchObject(dimensions);
		expect(await new Bun.Image(fs.readFileSync(result.details!.imagePaths[0]!)).metadata()).toMatchObject(dimensions);
	});

	it.skipIf(process.platform === "win32")(
		"rejects a FIFO image input before reading or contacting the provider",
		async () => {
			// Real kernel FIFO I/O cannot be driven by fake timers; the race proves the async read rejects boundedly.
			const tempDir = TempDir.createSync("omp-image-special-file-");
			const fifo = path.join(tempDir.path(), "input.png");
			try {
				expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
				let fetchCalls = 0;
				const model = catalogModel("deepinfra", "test-image", "openai-images");
				const ctx = createContext({
					models: [model],
					settings: Settings.isolated(),
					fetch: async () => {
						fetchCalls++;
						return imageResponse();
					},
				});
				const loading = imageGenTool
					.execute(
						"special-image",
						{ subject: "edit", model: "deepinfra/test-image", input: [{ path: fifo }] },
						undefined,
						ctx,
					)
					.then(
						() => undefined,
						error => error,
					);
				const outcome = await Promise.race([loading, Bun.sleep(1_500).then(() => "HUNG" as const)]);
				if (outcome === "HUNG") {
					try {
						fs.closeSync(fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
					} catch (error) {
						if (!hasFsCode(error, "ENXIO")) throw error;
					}
					await loading;
				}
				expect(outcome).toBeInstanceOf(Error);
				expect(outcome).toHaveProperty(
					"message",
					`Cannot load '${fifo}': it is a FIFO, not a regular file or directory.`,
				);
				expect(fetchCalls).toBe(0);
			} finally {
				tempDir.removeSync();
			}
		},
		10_000,
	);
});
