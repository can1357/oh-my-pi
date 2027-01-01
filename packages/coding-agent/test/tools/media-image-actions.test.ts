import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type Api, type FetchImpl, type Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { MediaContext } from "@oh-my-pi/pi-coding-agent/tools/media-context";
import { mediaAvailability } from "@oh-my-pi/pi-coding-agent/tools/media/availability";
import type { MediaJobsDefinition } from "@oh-my-pi/pi-coding-agent/tools/media/extension-definition";
import { type MediaImageAction, runMediaImageAction } from "@oh-my-pi/pi-coding-agent/tools/media/image";
import type {
	MediaActionDetails,
	MediaActionOutcome,
	MediaAvailability,
} from "@oh-my-pi/pi-coding-agent/tools/media/types";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const PNG_BYTES = encodeRawPng(new Uint8Array(4 * 4 * 3).fill(96), 4, 4, 3);
const PNG_BASE64 = PNG_BYTES.toBase64();
const SVG_BYTES = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>');
const URL_IMAGE = "https://example.test/input.png";
const MASK_URL = "https://example.test/mask.png";

const HOSTED_ONLY: MediaAvailability = {
	image: undefined,
	speechTts: [],
	speechStt: [],
	openrouterVideo: false,
	kinds: ["image"],
};
const ROLE_ONLY: MediaAvailability = {
	image: "default",
	speechTts: [],
	speechStt: [],
	openrouterVideo: false,
	kinds: [],
};
const ROLE_EXPLICIT: MediaAvailability = {
	image: "explicit",
	speechTts: [],
	speechStt: [],
	openrouterVideo: false,
	kinds: [],
};
const BOTH: MediaAvailability = {
	image: "default",
	speechTts: [],
	speechStt: [],
	openrouterVideo: false,
	kinds: ["image"],
};
const NONE: MediaAvailability = {
	image: undefined,
	speechTts: [],
	speechStt: [],
	openrouterVideo: false,
	kinds: [],
};

const STR = { type: "string" };
const STR_NULL = { anyOf: [{ type: "string" }, { type: "null" }] };
const BOOL = { type: "boolean" };
const INT = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ type: "integer", ...extra });
const NUM = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ type: "number", ...extra });
const INT_NULL = { anyOf: [{ type: "integer" }, { type: "null" }] };
const STR_ARRAY = { type: "array", items: { type: "string" } };

const IMAGE_SIZE_ENUM = ["square_hd", "square", "portrait_4_3", "portrait_16_9", "landscape_4_3", "landscape_16_9"];
const IMAGE_SIZE = {
	anyOf: [
		{
			type: "object",
			properties: {
				width: { type: "integer", default: 512, minimum: 64, maximum: 4096 },
				height: { type: "integer", default: 512, minimum: 64, maximum: 4096 },
			},
		},
		{ type: "string", enum: IMAGE_SIZE_ENUM },
	],
};

function obj(required: string[], properties: Record<string, unknown>): Record<string, unknown> {
	return { type: "object", required, properties };
}

interface HostedRequest {
	method: string;
	path: string;
	body?: Record<string, unknown>;
}

let dir: TempDir;
let server: Bun.Server<undefined>;
let origin: string;
let savedOrigin: string | undefined;
let seen: HostedRequest[];
let schemaMap: Map<string, Record<string, unknown>>;
let outputSpecs: Array<{ contentType?: string; field?: string }>;
let uploads: number;

beforeEach(() => {
	dir = TempDir.createSync("@omp-media-image-actions-");
	seen = [];
	schemaMap = new Map();
	outputSpecs = [{ contentType: "image/png" }];
	uploads = 0;
	savedOrigin = Bun.env.STENCIL_CLOUD_URL;
	server = Bun.serve({
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			const route = `${request.method} ${url.pathname}`;
			let body: Record<string, unknown> | undefined;
			if (request.method === "POST") {
				const text = await request.text();
				body = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
			}
			seen.push({ method: request.method, path: url.pathname, ...(body !== undefined && { body }) });
			if (url.pathname.startsWith("/v1/media/models/")) {
				const id = decodeURIComponent(url.pathname.slice("/v1/media/models/".length));
				const schema = schemaMap.get(id);
				if (!schema) {
					return Response.json({ error: { type: "model_not_found", message: `no model ${id}` } }, { status: 404 });
				}
				return Response.json({
					id,
					name: id,
					kind: "image",
					category: "text-to-image",
					description: "",
					input_schema: schema,
				});
			}
			if (route === "POST /v1/media/uploads") {
				const index = uploads++;
				return Response.json({
					upload_url: `${origin}/upload/${index}`,
					headers: {},
					url: `https://cdn.example/uploaded-${index}.png`,
				});
			}
			if (request.method === "PUT" && url.pathname.startsWith("/upload/")) {
				return new Response(null, { status: 200 });
			}
			if (route === "POST /v1/media/jobs") {
				const model = String(body?.model ?? "");
				const outputs = outputSpecs.map((spec, index) => {
					const svg = spec.contentType === "image/svg+xml";
					return {
						url: `${origin}/files/out-${index}${svg ? ".svg" : ".png"}`,
						content_type: spec.contentType ?? "image/png",
						file_name: `out-${index}${svg ? ".svg" : ".png"}`,
						field: spec.field ?? `images[${index}]`,
					};
				});
				return Response.json({ id: "job_1", model, status: "succeeded", outputs });
			}
			if (url.pathname.startsWith("/files/")) {
				const svg = url.pathname.endsWith(".svg");
				return new Response(svg ? SVG_BYTES : PNG_BYTES, {
					headers: { "content-type": svg ? "image/svg+xml" : "image/png" },
				});
			}
			return new Response("not found", { status: 404 });
		},
	});
	origin = `http://127.0.0.1:${server.port}`;
	Bun.env.STENCIL_CLOUD_URL = origin;
});

afterEach(async () => {
	if (savedOrigin === undefined) delete Bun.env.STENCIL_CLOUD_URL;
	else Bun.env.STENCIL_CLOUD_URL = savedOrigin;
	await server.stop(true);
	dir.removeSync();
});

function useSchema(id: string, schema: Record<string, unknown>): void {
	schemaMap.set(id, schema);
}

async function hostedContext(): Promise<MediaContext> {
	const auth = createInMemoryAuthStorage();
	await auth.credentials.set("stencil", [{ type: "api_key", key: "sk-omp-test" }]);
	return {
		sessionManager: SessionManager.inMemory(dir.path()),
		modelRegistry: new ModelRegistry(auth),
		model: undefined,
		settings: Settings.isolated(),
	};
}

async function runImage(
	action: MediaImageAction,
	params: Record<string, unknown>,
	available: MediaAvailability = HOSTED_ONLY,
	ctx?: MediaContext,
): Promise<MediaActionOutcome & { details: MediaActionDetails }> {
	const context = ctx ?? (await hostedContext());
	const outcome = await runMediaImageAction(action, params, available, "call_1", context, undefined);
	if (!outcome.details) throw new Error("media.image outcome carried no details");
	return outcome as MediaActionOutcome & { details: MediaActionDetails };
}

function submitted(): { model: string; input: Record<string, unknown> } | undefined {
	const job = seen.find(request => request.method === "POST" && request.path === "/v1/media/jobs");
	if (!job?.body) return undefined;
	return { model: String(job.body.model), input: job.body.input as Record<string, unknown> };
}

function fetchedModels(): string[] {
	return seen
		.filter(request => request.path.startsWith("/v1/media/models/"))
		.map(request => decodeURIComponent(request.path.slice("/v1/media/models/".length)));
}

function adjustmentsOf(result: MediaActionOutcome): string[] {
	return result.details?.adjustments ?? [];
}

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

function roleContext(settings: Settings, models: Model<Api>[], fetchImpl: FetchImpl): MediaContext {
	const auth = createInMemoryAuthStorage();
	for (const model of models) auth.keys.setRuntime(model.provider, `key-${model.provider}`);
	const registry = new ModelRegistry(auth);
	registry.getAvailable = (kind = "chat") =>
		kind === "all" ? [...models] : models.filter(model => modelKind(model) === kind);
	registry.getAll = () => [...models];
	registry.find = (provider, modelId) => models.find(model => model.provider === provider && model.id === modelId);
	return {
		fetch: fetchImpl,
		sessionManager: SessionManager.inMemory(dir.path()),
		modelRegistry: registry,
		model: undefined,
		settings,
	};
}

function imageRole(provider: string, id: string): Settings {
	return Settings.isolated({ modelRoles: { image: `${provider}/${id}` } });
}

describe("media.image routing and availability", () => {
	it("uses a hosted default when the catalog has models but no default role", async () => {
		useSchema("fal/flux-2-pro", obj(["prompt"], { prompt: STR }));
		await runImage("gen", { prompt: "a fox" }, { ...HOSTED_ONLY, image: "explicit" });
		expect(submitted()?.model).toBe("fal/flux-2-pro");
	});

	it("gates specialized actions on hosted image availability", async () => {
		await expect(runImage("removeBg", { image: URL_IMAGE }, ROLE_ONLY)).rejects.toThrow(
			/hosted image models|Stencil Cloud/,
		);
		await expect(runImage("upscale", { image: URL_IMAGE }, NONE)).rejects.toThrow(
			/hosted image models|Stencil Cloud/,
		);
		expect(seen).toHaveLength(0);
	});

	it("requires an explicit model when no default role exists", async () => {
		await expect(runImage("gen", { prompt: "a fox" }, ROLE_EXPLICIT)).rejects.toThrow(/pass `model`/);
		await expect(runImage("gen", { prompt: "a fox" }, NONE)).rejects.toThrow(/No image model can run/);
	});

	it("rejects explicit hosted models without a Stencil login", async () => {
		await expect(runImage("gen", { prompt: "a fox", model: "stencil/fal/flux-2-pro" }, ROLE_ONLY)).rejects.toThrow(
			/hosted Stencil Cloud/,
		);
	});

	it("falls back to curated fal defaults when only hosted image models exist", async () => {
		useSchema(
			"fal/flux-2-pro",
			obj(["prompt"], {
				prompt: STR,
				aspect_ratio: { enum: ["1:1", "16:9", "9:16"], type: "string" },
				resolution: { enum: ["1K", "2K", "4K"], type: "string" },
				output_format: { enum: ["jpeg", "png"], type: "string" },
				seed: INT_NULL,
				guidance_scale: NUM({ minimum: 1, maximum: 20 }),
			}),
		);
		const out = path.join(dir.path(), "hero.png");
		const result = await runImage("gen", {
			prompt: "a red teapot",
			aspectRatio: "16x9",
			resolution: "1440p",
			seed: "42",
			guidanceScale: "7.5",
			outputPath: out,
		});
		expect(fetchedModels()).toEqual(["fal/flux-2-pro"]);
		const job = submitted()!;
		expect(job.model).toBe("fal/flux-2-pro");
		expect(job.input).toMatchObject({
			prompt: "a red teapot",
			aspect_ratio: "16:9",
			resolution: "2K",
			output_format: "png",
			seed: 42,
			guidance_scale: 7.5,
		});
		expect(adjustmentsOf(result)).toEqual(
			expect.arrayContaining([
				expect.stringContaining('aspectRatio: normalized "16x9" -> "16:9"'),
				expect.stringContaining('resolution: normalized "1440p" -> "2K"'),
			]),
		);
		expect(result.details.model).toBe("fal/flux-2-pro");
		expect(result.details.provider).toBe("fal");
		expect(result.details.jobId).toBe("job_1");
		expect(result.details.files).toHaveLength(1);
		expect(result.details.files[0]).toMatchObject({
			path: out,
			contentType: "image/png",
			width: 4,
			height: 4,
		});
		expect(await Bun.file(out).exists()).toBe(true);
		expect(result.content.filter(item => item.type === "image")).toHaveLength(1);
	});

	it("respects an explicit model selector and hosted fal prefix", async () => {
		useSchema("fal/flux-2-pro", obj(["prompt"], { prompt: STR }));
		const result = await runImage("gen", { prompt: "a fox", model: "stencil/fal/flux-2-pro" }, BOTH);
		expect(submitted()?.model).toBe("fal/flux-2-pro");
		expect(result.details.model).toBe("fal/flux-2-pro");
	});
});

describe("media.image schema edge cases", () => {
	it("routes required-first image slots for ideogram models", async () => {
		useSchema(
			"fal/ideogram/character",
			obj(["prompt", "reference_image_urls"], {
				prompt: STR,
				reference_image_urls: STR_ARRAY,
				image_urls: STR_ARRAY,
				negative_prompt: STR_NULL,
				image_size: IMAGE_SIZE,
				num_images: INT({ minimum: 1, maximum: 8, default: 1 }),
			}),
		);
		await runImage("edit", {
			model: "fal/ideogram/character",
			images: [URL_IMAGE, "https://example.test/second.png"],
			prompt: "anime knight",
		});
		expect(submitted()?.input).toMatchObject({
			prompt: "anime knight",
			reference_image_urls: [URL_IMAGE, "https://example.test/second.png"],
		});
		expect(submitted()?.input).not.toHaveProperty("image_urls");
	});

	it("puts the first image in image_url and extras or references into image_urls on ideogram/v3/remix", async () => {
		useSchema(
			"fal/ideogram/v3/remix",
			obj(["prompt", "image_url"], {
				prompt: STR,
				image_url: STR,
				image_urls: STR_ARRAY,
				strength: NUM({ minimum: 0.01, maximum: 1, default: 0.8 }),
				image_size: IMAGE_SIZE,
			}),
		);
		const second = "https://example.test/second.png";
		await runImage("edit", {
			model: "fal/ideogram/v3/remix",
			images: [URL_IMAGE, second],
			prompt: "watercolor",
		});
		expect(submitted()?.input).toMatchObject({
			image_url: URL_IMAGE,
			image_urls: [second],
			prompt: "watercolor",
		});
	});

	it("reuses the primary image when a required reference slot is missing", async () => {
		useSchema(
			"fal/ideogram/character/remix",
			obj(["prompt", "image_url", "reference_image_urls"], {
				prompt: STR,
				image_url: STR,
				reference_image_urls: STR_ARRAY,
				image_urls: STR_ARRAY,
				image_size: IMAGE_SIZE,
			}),
		);
		const result = await runImage("edit", {
			model: "fal/ideogram/character/remix",
			images: [URL_IMAGE],
			prompt: "profile",
		});
		expect(submitted()?.input).toMatchObject({
			image_url: URL_IMAGE,
			reference_image_urls: [URL_IMAGE],
			prompt: "profile",
		});
		expect(adjustmentsOf(result)).toEqual(
			expect.arrayContaining([expect.stringContaining("reference_image_urls: reused primary image")]),
		);
	});

	it("wraps aspect_ratio objects for image-apps-v2 promptless edits", async () => {
		useSchema(
			"fal/image-apps-v2/headshot-photo",
			obj(["image_url"], {
				image_url: STR,
				aspect_ratio: {
					type: "object",
					properties: {
						ratio: { type: "string", enum: ["1:1", "16:9", "9:16", "4:3", "3:4"], default: "1:1" },
					},
				},
				background_style: STR,
			}),
		);
		const result = await runImage("edit", {
			images: [URL_IMAGE],
			model: "fal/image-apps-v2/headshot-photo",
			aspectRatio: "4:3",
			outputPath: path.join(dir.path(), "headshot.png"),
		});
		expect(submitted()?.input).toEqual({
			image_url: URL_IMAGE,
			aspect_ratio: { ratio: "4:3" },
		});
		expect(result.details.files[0]?.path).toBe(path.join(dir.path(), "headshot.png"));
	});

	it("maps aspectRatio onto resolution_mode for flux-kontext", async () => {
		useSchema(
			"fal/flux-kontext/dev",
			obj(["prompt", "image_url"], {
				prompt: STR,
				image_url: STR,
				resolution_mode: {
					enum: [
						"auto",
						"match_input",
						"1:1",
						"16:9",
						"21:9",
						"3:2",
						"2:3",
						"4:5",
						"5:4",
						"3:4",
						"4:3",
						"9:16",
						"9:21",
					],
					type: "string",
				},
				guidance_scale: NUM({ minimum: 1, maximum: 20, default: 2.5 }),
				num_inference_steps: INT({ minimum: 10, maximum: 50, default: 28 }),
				seed: INT_NULL,
			}),
		);
		const result = await runImage("edit", {
			model: "fal/flux-kontext/dev",
			images: [URL_IMAGE],
			prompt: "make it blue",
			aspectRatio: "16x9",
			steps: 5,
		});
		expect(submitted()?.input).toMatchObject({
			resolution_mode: "16:9",
			num_inference_steps: 10,
			prompt: "make it blue",
		});
		expect(
			adjustmentsOf(result).some(note => /aspectRatio|resolution_mode|num_inference_steps|steps/i.test(note)),
		).toBe(true);
	});

	it("binds mask_image_url for z-image inpaint and infers output_format from outputPath", async () => {
		useSchema(
			"fal/z-image/turbo/inpaint",
			obj(["prompt", "image_url", "mask_image_url"], {
				prompt: STR,
				image_url: STR,
				mask_image_url: STR,
				strength: NUM({ default: 1 }),
				image_size: { anyOf: [{ type: "string", enum: ["auto", "square_hd"] }] },
				output_format: { type: "string", enum: ["jpeg", "png", "webp"] },
				num_images: INT({ minimum: 1, maximum: 4, default: 1 }),
			}),
		);
		useSchema("fal/z-image/turbo/inpaint/lora", obj(["prompt", "image_url", "mask_image_url"], { prompt: STR }));
		outputSpecs = [{ contentType: "image/webp", field: "image" }];
		await runImage("inpaint", {
			image: URL_IMAGE,
			mask: MASK_URL,
			prompt: "replace sky",
			model: "fal/z-image/turbo/inpaint",
			outputPath: path.join(dir.path(), "sky.webp"),
		});
		expect(submitted()?.input).toMatchObject({
			prompt: "replace sky",
			image_url: URL_IMAGE,
			mask_image_url: MASK_URL,
			output_format: "webp",
		});
	});

	it("binds mask_url and reuses the primary image for ideogram/character/edit references", async () => {
		useSchema(
			"fal/ideogram/character/edit",
			obj(["prompt", "image_url", "mask_url", "reference_image_urls"], {
				prompt: STR,
				image_url: STR,
				mask_url: STR,
				reference_image_urls: STR_ARRAY,
				image_urls: STR_ARRAY,
				image_size: IMAGE_SIZE,
			}),
		);
		const result = await runImage("inpaint", {
			image: URL_IMAGE,
			mask: MASK_URL,
			prompt: "change hair color",
			model: "fal/ideogram/character/edit",
		});
		expect(submitted()?.input).toMatchObject({
			image_url: URL_IMAGE,
			mask_url: MASK_URL,
			reference_image_urls: [URL_IMAGE],
			prompt: "change hair color",
		});
		expect(adjustmentsOf(result)).toEqual(
			expect.arrayContaining([expect.stringContaining("reference_image_urls: reused primary image")]),
		);
	});

	it("routes edit with mask to inpaint by default", async () => {
		useSchema(
			"fal/flux-pro/v1/fill",
			obj(["prompt", "image_url", "mask_url"], {
				prompt: STR,
				image_url: STR,
				mask_url: STR,
				num_images: INT({ minimum: 1, maximum: 4, default: 1 }),
				output_format: { type: "string", enum: ["jpeg", "png"] },
				seed: INT_NULL,
			}),
		);
		const result = await runImage("edit", {
			images: [URL_IMAGE],
			prompt: "fill with grass",
			mask: MASK_URL,
			outputPath: path.join(dir.path(), "filled.png"),
		});
		expect(submitted()?.model).toBe("fal/flux-pro/v1/fill");
		expect(submitted()?.input).toMatchObject({
			prompt: "fill with grass",
			image_url: URL_IMAGE,
			mask_url: MASK_URL,
			output_format: "png",
		});
		expect(adjustmentsOf(result)).toContain("routed edit with mask -> inpaint");
		expect(adjustmentsOf(result).some(note => /ignored (images|mask)/.test(note))).toBe(false);
	});

	it("maps jpg and jpeg transparently across seedvr upscalers and infers upscale defaults", async () => {
		const seedvrProps = {
			image_url: STR,
			upscale_factor: NUM({ minimum: 1, maximum: 10, default: 2 }),
			target_resolution: { type: "string", enum: ["720p", "1080p", "1440p", "2160p"] },
			upscale_mode: { type: "string", enum: ["target", "factor"] },
			output_format: { type: "string", enum: ["png", "jpg", "webp"] },
			noise_scale: NUM({ minimum: 0, maximum: 1, default: 0.1 }),
		};
		useSchema("fal/seedvr/upscale/image", obj(["image_url"], seedvrProps));
		useSchema(
			"fal/seedvr/upscale/image/seamless",
			obj(["image_url"], {
				...seedvrProps,
				output_format: { type: "string", enum: ["png", "jpeg", "webp"] },
			}),
		);
		await runImage("upscale", { image: URL_IMAGE, scale: "4x", outputFormat: "jpeg" });
		expect(submitted()?.model).toBe("fal/seedvr/upscale/image");
		expect(submitted()?.input).toMatchObject({
			upscale_factor: 4,
			upscale_mode: "factor",
			output_format: "jpg",
		});

		seen.length = 0;
		const seamless = await runImage("upscale", {
			image: URL_IMAGE,
			seamless: true,
			targetResolution: "4K",
			outputFormat: "jpg",
		});
		expect(submitted()?.model).toBe("fal/seedvr/upscale/image/seamless");
		expect(submitted()?.input).toMatchObject({
			target_resolution: "2160p",
			upscale_mode: "target",
			output_format: "jpeg",
		});
		expect(adjustmentsOf(seamless)).toEqual(
			expect.arrayContaining([expect.stringContaining('targetResolution: normalized "4K" -> "2160p"')]),
		);
	});

	it("selects curated upscale defaults by mode and maps resemblance and face", async () => {
		useSchema("fal/recraft/upscale/crisp", obj(["image_url"], { image_url: STR, sync_mode: BOOL }));
		useSchema("fal/recraft/upscale/creative", obj(["image_url"], { image_url: STR, sync_mode: BOOL }));
		useSchema(
			"fal/clarity-upscaler",
			obj(["image_url"], {
				image_url: STR,
				prompt: STR,
				creativity: NUM({ minimum: 0, maximum: 1 }),
				upscale_factor: NUM({ minimum: 1, maximum: 4 }),
				negative_prompt: STR,
			}),
		);
		useSchema(
			"fal/ideogram/upscale",
			obj(["image_url"], {
				image_url: STR,
				detail: INT({ minimum: 1, maximum: 100 }),
				resemblance: INT({ minimum: 1, maximum: 100 }),
				prompt: STR_NULL,
			}),
		);
		useSchema(
			"fal/esrgan",
			obj(["image_url"], {
				image_url: STR,
				face: BOOL,
				scale: NUM({ minimum: 1, maximum: 8 }),
				output_format: { type: "string", enum: ["png", "jpeg"] },
			}),
		);

		await runImage("upscale", { image: URL_IMAGE });
		expect(submitted()?.model).toBe("fal/recraft/upscale/crisp");

		seen.length = 0;
		await runImage("upscale", { image: URL_IMAGE, mode: "creative" });
		expect(submitted()?.model).toBe("fal/recraft/upscale/creative");

		seen.length = 0;
		await runImage("upscale", {
			image: URL_IMAGE,
			mode: "creative",
			prompt: "sharp",
			creativity: 0.8,
		});
		expect(submitted()?.model).toBe("fal/clarity-upscaler");
		expect(submitted()?.input).toMatchObject({ prompt: "sharp", creativity: 0.8 });

		seen.length = 0;
		const ideogram = await runImage("upscale", {
			image: URL_IMAGE,
			model: "fal/ideogram/upscale",
			resemblance: 0.6,
			detail: 500,
		});
		expect(submitted()?.input).toMatchObject({ resemblance: 60, detail: 100 });
		expect(adjustmentsOf(ideogram)).toEqual(
			expect.arrayContaining([expect.stringContaining("resemblance: scaled 0.6 -> 60")]),
		);

		seen.length = 0;
		await runImage("upscale", { image: URL_IMAGE, model: "fal/esrgan", face: true, scale: 4 });
		expect(submitted()?.input).toMatchObject({ face: true, scale: 4 });
	});

	it("guards Bria text-to-image num_images defaults to 1", async () => {
		const schema = obj(["prompt"], {
			prompt: STR,
			num_images: INT({ minimum: 1, maximum: 4, default: 4 }),
			output_format: { type: "string", enum: ["jpeg", "png"] },
		});
		useSchema("fal/bria/text-to-image/base", schema);
		const result = await runImage("gen", { prompt: "a fox", model: "fal/bria/text-to-image/base" });
		expect(submitted()?.input.num_images).toBe(1);
		expect(adjustmentsOf(result)).toContain("num_images: defaulted to 1 (model default is 4)");

		seen.length = 0;
		await runImage("gen", { prompt: "a fox", model: "fal/bria/text-to-image/base", count: 2 });
		expect(submitted()?.input.num_images).toBe(2);
	});

	it("binds removeBg fields and dispatches birefnet for mask or foreground options", async () => {
		useSchema(
			"fal/bria/background/remove",
			obj(["image_url"], { image_url: STR, prompt: STR_NULL, sync_mode: BOOL }),
		);
		useSchema(
			"fal/birefnet/v2",
			obj(["image_url"], {
				image_url: STR,
				output_mask: BOOL,
				refine_foreground: BOOL,
				output_format: { type: "string", enum: ["webp", "png", "gif"] },
				operating_resolution: { type: "string", enum: ["1024x1024", "2048x2048", "2304x2304"] },
			}),
		);
		useSchema("fal/imageutils/rembg", obj(["image_url"], { image_url: STR, crop_to_bbox: BOOL }));

		await runImage("removeBg", { image: URL_IMAGE });
		expect(submitted()?.model).toBe("fal/bria/background/remove");
		expect(submitted()?.input.image_url).toBe(URL_IMAGE);

		seen.length = 0;
		const masked = await runImage("removeBg", {
			image: URL_IMAGE,
			outputMask: "true",
			refineForeground: false,
			outputFormat: ".GIF",
		});
		expect(submitted()?.model).toBe("fal/birefnet/v2");
		expect(submitted()?.input).toMatchObject({
			output_mask: true,
			refine_foreground: false,
			output_format: "gif",
		});
		expect(adjustmentsOf(masked)).toEqual(
			expect.arrayContaining([expect.stringContaining('outputFormat: normalized ".GIF"')]),
		);

		seen.length = 0;
		await runImage("removeBg", { image: URL_IMAGE, model: "fal/imageutils/rembg", cropToBbox: true });
		expect(submitted()?.input).toMatchObject({ image_url: URL_IMAGE, crop_to_bbox: true });
	});

	it("dispatches erase defaults by mask, prompt, or boxes and heals bounds", async () => {
		useSchema(
			"fal/object-removal",
			obj(["image_url", "prompt"], {
				image_url: STR,
				prompt: STR,
				mask_expansion: INT({ minimum: 0, maximum: 50, default: 15 }),
				model: { type: "string", enum: ["low_quality", "high_quality"] },
			}),
		);
		useSchema(
			"fal/object-removal/bbox",
			obj(["image_url"], {
				image_url: STR,
				box_prompts: {
					type: "array",
					items: {
						type: "object",
						properties: {
							x_min: NUM({ minimum: 0, maximum: 1 }),
							y_min: NUM({ minimum: 0, maximum: 1 }),
							x_max: NUM({ minimum: 0, maximum: 1 }),
							y_max: NUM({ minimum: 0, maximum: 1 }),
						},
					},
				},
				mask_expansion: INT({ minimum: 0, maximum: 50, default: 15 }),
			}),
		);
		useSchema(
			"fal/bria/eraser",
			obj(["image_url", "mask_url"], {
				image_url: STR,
				mask_url: STR,
				preserve_alpha: BOOL,
				mask_type: { type: "string", enum: ["manual", "automatic"] },
			}),
		);
		useSchema(
			"fal/flux-pro/v1/erase",
			obj(["image_url", "mask_url"], {
				image_url: STR,
				mask_url: STR,
				dilate_pixels: INT({ minimum: 0, maximum: 100, default: 10 }),
				output_format: { type: "string", enum: ["jpeg", "png"] },
			}),
		);
		useSchema(
			"fal/image-apps-v2/object-removal",
			obj(["image_url", "object_to_remove"], {
				image_url: STR,
				object_to_remove: STR,
				aspect_ratio: {
					type: "object",
					properties: { ratio: { type: "string", enum: ["1:1", "16:9", "9:16", "4:3", "3:4"] } },
				},
			}),
		);
		useSchema(
			"fal/qwen-image-edit-2509-lora-gallery/remove-element",
			obj(["image_urls"], {
				image_urls: STR_ARRAY,
				prompt: STR,
				num_images: INT({ minimum: 1, maximum: 4, default: 1 }),
				output_format: { type: "string", enum: ["jpeg", "png", "webp"] },
			}),
		);

		const erased = await runImage("erase", { image: URL_IMAGE, prompt: "parked cars", maskExpansion: 99 });
		expect(submitted()?.model).toBe("fal/object-removal");
		expect(submitted()?.input).toMatchObject({ image_url: URL_IMAGE, prompt: "parked cars", mask_expansion: 50 });
		expect(adjustmentsOf(erased).length).toBeGreaterThan(0);

		seen.length = 0;
		await runImage("erase", {
			image: URL_IMAGE,
			boxes: [{ x_min: 0, y_min: 0, x_max: 1, y_max: 1 }],
		});
		expect(submitted()?.model).toBe("fal/object-removal/bbox");
		expect(submitted()?.input.box_prompts).toEqual([{ x_min: 0, y_min: 0, x_max: 1, y_max: 1 }]);

		seen.length = 0;
		await runImage("erase", { image: URL_IMAGE, mask: MASK_URL, preserveAlpha: true });
		expect(submitted()?.model).toBe("fal/bria/eraser");
		expect(submitted()?.input).toMatchObject({ mask_url: MASK_URL, preserve_alpha: true });

		seen.length = 0;
		await runImage("erase", { image: URL_IMAGE, mask: MASK_URL, maskExpansion: 20 });
		expect(submitted()?.model).toBe("fal/flux-pro/v1/erase");
		expect(submitted()?.input).toMatchObject({ mask_url: MASK_URL, dilate_pixels: 20 });

		seen.length = 0;
		await runImage("erase", {
			image: URL_IMAGE,
			prompt: "watermark",
			model: "fal/image-apps-v2/object-removal",
			aspectRatio: "16:9",
		});
		expect(submitted()?.input).toMatchObject({
			object_to_remove: "watermark",
			aspect_ratio: { ratio: "16:9" },
		});

		seen.length = 0;
		await runImage("erase", {
			image: URL_IMAGE,
			prompt: "logo",
			model: "fal/qwen-image-edit-2509-lora-gallery/remove-element",
		});
		expect(submitted()?.input).toMatchObject({ image_urls: [URL_IMAGE], prompt: "logo" });

		seen.length = 0;
		useSchema(
			"fal/image-editing/text-removal",
			obj(["image_url"], {
				image_url: STR,
				output_format: { type: "string", enum: ["jpeg", "png"] },
			}),
		);
		const textRemoval = await runImage("erase", {
			image: URL_IMAGE,
			prompt: "watermark",
			model: "fal/image-editing/text-removal",
			outputFormat: "png",
		});
		expect(submitted()?.input).toMatchObject({ image_url: URL_IMAGE, output_format: "png" });
		expect(adjustmentsOf(textRemoval)).toEqual(expect.arrayContaining([expect.stringContaining("ignored prompt")]));
	});

	it("converts outpaint geometry using local image dimensions", async () => {
		const sourcePath = path.join(dir.path(), "source.png");
		await fs.writeFile(sourcePath, encodeRawPng(new Uint8Array(100 * 100 * 3), 100, 100, 3));

		useSchema(
			"fal/flux-2-pro/outpaint",
			obj(["image_url"], {
				image_url: STR,
				expand_top: INT({ minimum: 0, maximum: 2048, default: 0 }),
				expand_right: INT({ minimum: 0, maximum: 2048, default: 0 }),
				expand_bottom: INT({ minimum: 0, maximum: 2048, default: 0 }),
				expand_left: INT({ minimum: 0, maximum: 2048, default: 0 }),
				mode: { type: "string", enum: ["high", "fast"] },
				output_format: { type: "string", enum: ["jpeg", "png"] },
			}),
		);
		useSchema(
			"fal/bria/expand",
			obj(["image_url", "canvas_size"], {
				image_url: STR,
				canvas_size: { type: "array", items: { type: "integer" } },
				aspect_ratio: {
					anyOf: [
						{
							enum: ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9"],
							type: "string",
						},
						{ type: "null" },
					],
				},
				original_image_size: { anyOf: [{ type: "array", items: { type: "integer" } }, { type: "null" }] },
				original_image_location: { anyOf: [{ type: "array", items: { type: "integer" } }, { type: "null" }] },
				prompt: STR,
			}),
		);
		useSchema(
			"fal/ideogram/v3/reframe",
			obj(["image_url", "image_size"], {
				image_url: STR,
				image_size: IMAGE_SIZE,
				num_images: INT({ minimum: 1, maximum: 8, default: 1 }),
			}),
		);
		useSchema(
			"fal/image-apps-v2/outpaint",
			obj(["image_url"], {
				image_url: STR,
				expand_top: INT({ minimum: 0, maximum: 700, default: 0 }),
				expand_right: INT({ minimum: 0, maximum: 700, default: 0 }),
				expand_bottom: INT({ minimum: 0, maximum: 700, default: 0 }),
				expand_left: INT({ minimum: 0, maximum: 700, default: 0 }),
				zoom_out_percentage: NUM({ minimum: 0, maximum: 90, default: 20 }),
				prompt: STR,
			}),
		);
		useSchema(
			"fal/smart-resize",
			obj(["image_url", "target_sizes"], {
				image_url: STR,
				target_sizes: STR_ARRAY,
				resolution: { type: "string", enum: ["1K", "2K", "4K"], default: "1K" },
				output_format: { type: "string", enum: ["jpeg", "png", "webp"] },
			}),
		);

		seen.length = 0;
		await runImage("outpaint", {
			image: sourcePath,
			expand: { top: 10, left: 20, right: 30, bottom: 40 },
		});
		expect(submitted()?.model).toBe("fal/flux-2-pro/outpaint");
		expect(submitted()?.input).toMatchObject({
			expand_top: 10,
			expand_left: 20,
			expand_right: 30,
			expand_bottom: 40,
		});

		seen.length = 0;
		const flux = await runImage("outpaint", {
			image: sourcePath,
			aspectRatio: "16:9",
			model: "fal/flux-2-pro/outpaint",
		});
		expect(submitted()?.model).toBe("fal/flux-2-pro/outpaint");
		expect(submitted()?.input).toMatchObject({
			expand_left: 39,
			expand_right: 39,
			expand_top: 0,
			expand_bottom: 0,
		});
		expect(String(submitted()?.input.image_url)).toContain("cdn.example");
		expect(flux.details.model).toBe("fal/flux-2-pro/outpaint");
		expect((flux.details.adjustments ?? []).some(note => /ignored (images|expand)/.test(note))).toBe(false);

		seen.length = 0;
		await runImage("outpaint", {
			image: sourcePath,
			model: "fal/bria/expand",
			expand: { top: 10, left: 20, right: 30, bottom: 40 },
		});
		expect(submitted()?.input).toMatchObject({
			canvas_size: [150, 150],
			original_image_size: [100, 100],
			original_image_location: [20, 10],
		});

		seen.length = 0;
		await runImage("outpaint", { image: URL_IMAGE, aspectRatio: "16:9" });
		expect(submitted()?.model).toBe("fal/ideogram/v3/reframe");
		expect(submitted()?.input.image_size).toBe("landscape_16_9");

		seen.length = 0;
		await runImage("outpaint", { image: URL_IMAGE, zoomOut: 25 });
		expect(submitted()?.model).toBe("fal/image-apps-v2/outpaint");
		expect(submitted()?.input.zoom_out_percentage).toBe(25);

		seen.length = 0;
		await runImage("outpaint", { image: URL_IMAGE, model: "fal/smart-resize", size: "1920x1080" });
		expect(submitted()?.input.target_sizes).toEqual(["1920x1080"]);

		seen.length = 0;
		await runImage("outpaint", { image: sourcePath, aspectRatio: "16:9", prompt: "extend the sunset" });
		expect(submitted()?.model).toBe("fal/bria/expand");
		expect(submitted()?.input).toMatchObject({
			canvas_size: [178, 100],
			original_image_size: [100, 100],
			original_image_location: [39, 0],
			aspect_ratio: "16:9",
			prompt: "extend the sunset",
		});

		useSchema(
			"fal/image-editing/reframe",
			obj(["image_url"], {
				image_url: STR,
				aspect_ratio: { type: "string", enum: ["21:9", "16:9", "4:3", "3:2", "1:1", "2:3", "3:4", "9:16", "9:21"] },
				output_format: { type: "string", enum: ["jpeg", "png"] },
			}),
		);
		seen.length = 0;
		await runImage("outpaint", {
			image: URL_IMAGE,
			model: "fal/image-editing/reframe",
			aspectRatio: "16x9",
		});
		expect(submitted()?.input.aspect_ratio).toBe("16:9");
	});

	it("heals steps snapping, drops unsupported output formats, and maps size formats", async () => {
		useSchema(
			"fal/fast-sdxl",
			obj(["prompt"], {
				prompt: STR,
				num_inference_steps: { type: "integer", enum: [1, 2, 4, 8], default: 4 },
				negative_prompt: STR_NULL,
				output_format: { type: "string", enum: ["png", "jpeg"] },
				image_size: IMAGE_SIZE,
			}),
		);
		const result = await runImage("gen", {
			model: "fal/fast-sdxl",
			prompt: "cat",
			steps: "28",
			outputFormat: "webp",
			negativePrompt: "blurry",
			size: "1536x1024",
		});
		const input = submitted()?.input;
		expect(input).toMatchObject({
			prompt: "cat",
			num_inference_steps: 8,
			negative_prompt: "blurry",
			image_size: { width: 1536, height: 1024 },
		});
		expect(input).not.toHaveProperty("output_format");
		expect(adjustmentsOf(result).some(note => /outputFormat: dropped webp.*png, jpeg/.test(note))).toBe(true);
		expect(adjustmentsOf(result).some(note => /8/.test(note))).toBe(true);

		seen.length = 0;
		await runImage("gen", { model: "fal/fast-sdxl", prompt: "cat", aspectRatio: "16:9" });
		expect(submitted()?.input.image_size).toBe("landscape_16_9");

		seen.length = 0;
		await runImage("gen", { model: "fal/fast-sdxl", prompt: "cat", aspectRatio: "21:9", resolution: "2K" });
		expect(submitted()?.input.image_size).toEqual({ width: 3136, height: 1344 });
	});

	it("snaps size to aspect_ratio + resolution on dual-field models", async () => {
		useSchema(
			"fal/gemini-3-pro-image-preview",
			obj(["prompt"], {
				prompt: STR,
				aspect_ratio: { anyOf: [{ enum: ["auto", "16:9", "1:1", "4:3", "3:4", "9:16"], type: "string" }] },
				resolution: { type: "string", enum: ["1K", "2K", "4K"] },
			}),
		);
		const result = await runImage("gen", {
			model: "fal/gemini-3-pro-image-preview",
			prompt: "cat",
			size: "1536x1024",
		});
		expect(submitted()?.input).toMatchObject({ aspect_ratio: "4:3", resolution: "1K" });
		expect(adjustmentsOf(result).some(note => /snapped 1536x1024 -> 4:3/.test(note))).toBe(true);
	});

	it("saves repeated outputPath files beside the first and into output directories", async () => {
		useSchema(
			"fal/flux-2-pro",
			obj(["prompt"], {
				prompt: STR,
				output_format: { type: "string", enum: ["jpeg", "png"] },
			}),
		);
		outputSpecs = [{ contentType: "image/png" }, { contentType: "image/png" }];
		const target = path.join(dir.path(), "pair.png");
		const result = await runImage("gen", { prompt: "pair", outputPath: target });
		expect(result.details.files.map(file => path.basename(file.path))).toEqual(["pair.png", "pair-2.png"]);
		expect(await Bun.file(target).exists()).toBe(true);
		expect(await Bun.file(path.join(dir.path(), "pair-2.png")).exists()).toBe(true);

		const outDir = `${path.join(dir.path(), "out")}/`;
		const directoryResult = await runImage("gen", { prompt: "pair", outputPath: outDir });
		expect(directoryResult.details.files).toHaveLength(2);
		for (const file of directoryResult.details.files) {
			expect(path.dirname(file.path)).toBe(path.join(dir.path(), "out"));
			expect(await Bun.file(file.path).exists()).toBe(true);
		}
	});

	it("drops invalid optional knobs with adjustments instead of failing", async () => {
		useSchema(
			"fal/flux-2-pro",
			obj(["prompt"], {
				prompt: STR,
				seed: INT_NULL,
			}),
		);
		const result = await runImage("gen", {
			prompt: "cat",
			negativePrompt: "blurry",
			strength: 0.5,
			guidanceScale: 7,
			unknownOption: true,
		});
		expect(submitted()?.input).toEqual({ prompt: "cat" });
		const notes = adjustmentsOf(result);
		expect(notes.some(note => note.includes("negativePrompt"))).toBe(true);
		expect(notes.some(note => note.includes("strength"))).toBe(true);
		expect(notes.some(note => note.includes("guidanceScale"))).toBe(true);
		expect(notes.some(note => note.includes("unknownOption"))).toBe(true);
	});

	it("accepts flat canonical parameters and snake_case aliases", async () => {
		useSchema(
			"fal/flux-2-pro",
			obj(["prompt"], {
				prompt: STR,
				aspect_ratio: { type: "string", enum: ["1:1", "16:9", "9:16"] },
			}),
		);
		await runImage("gen", {
			prompt: "a fox",
			aspect_ratio: "16x9",
			output_path: path.join(dir.path(), "fox.png"),
		});
		expect(submitted()?.input).toMatchObject({ prompt: "a fox", aspect_ratio: "16:9" });
		expect(await Bun.file(path.join(dir.path(), "fox.png")).exists()).toBe(true);

		seen.length = 0;
		useSchema(
			"fal/birefnet/v2",
			obj(["image_url"], {
				image_url: STR,
				output_mask: BOOL,
				refine_foreground: BOOL,
			}),
		);
		await runImage("removeBg", {
			image: URL_IMAGE,
			model: "fal/birefnet/v2",
			output_mask: "true",
			refine_foreground: "false",
		});
		expect(submitted()?.input).toMatchObject({ output_mask: true, refine_foreground: false });
	});

	it("vectorizes to SVG and skips inline image attachment for SVG files", async () => {
		useSchema("fal/recraft/vectorize", obj(["image_url"], { image_url: STR, enable_safety_checker: BOOL }));
		useSchema(
			"fal/image2svg",
			obj(["image_url"], {
				image_url: STR,
				mode: { type: "string", enum: ["spline", "polygon"] },
				path_precision: INT({ minimum: 1, maximum: 10, default: 3 }),
			}),
		);
		outputSpecs = [{ contentType: "image/svg+xml", field: "image" }];
		const target = path.join(dir.path(), "logo.svg");
		const result = await runImage("vectorize", { image: URL_IMAGE, outputPath: target });
		expect(submitted()?.model).toBe("fal/recraft/vectorize");
		expect(submitted()?.input.image_url).toBe(URL_IMAGE);
		expect(result.details.files).toHaveLength(1);
		expect(result.details.files[0]).toMatchObject({ path: target, contentType: "image/svg+xml" });
		expect(result.details.files[0]?.width).toBeUndefined();
		expect(result.details.files[0]?.height).toBeUndefined();
		expect(result.content.filter(item => item.type === "image")).toHaveLength(0);

		seen.length = 0;
		await runImage("vectorize", {
			image: URL_IMAGE,
			model: "fal/image2svg",
			extra: { path_precision: "7" },
		});
		expect(submitted()?.input).toMatchObject({ image_url: URL_IMAGE, path_precision: 7 });
	});

	it("refuses custom-weight inpaint models without their required extra fields", async () => {
		useSchema(
			"fal/lora/inpaint",
			obj(["model_name", "prompt"], {
				model_name: STR,
				prompt: STR,
				image_url: STR_NULL,
				mask_url: STR_NULL,
				num_images: INT({ minimum: 1, maximum: 8, default: 1 }),
				output_format: { type: "string", enum: ["jpeg", "png"] },
			}),
		);
		await expect(
			runImage("inpaint", { image: URL_IMAGE, mask: MASK_URL, prompt: "fill", model: "fal/lora/inpaint" }),
		).rejects.toThrow(/extra\.model_name/);
		expect(seen.filter(request => request.path === "/v1/media/jobs")).toHaveLength(0);

		await runImage("inpaint", {
			image: URL_IMAGE,
			mask: MASK_URL,
			prompt: "fill",
			model: "fal/lora/inpaint",
			extra: { model_name: "base-v1" },
		});
		expect(submitted()?.input).toMatchObject({
			model_name: "base-v1",
			image_url: URL_IMAGE,
			mask_url: MASK_URL,
			prompt: "fill",
		});

		seen.length = 0;
		useSchema(
			"fal/flux-pro/v1/fill-finetuned",
			obj(["prompt", "image_url", "mask_url", "finetune_id", "finetune_strength"], {
				prompt: STR,
				image_url: STR,
				mask_url: STR,
				finetune_id: STR,
				finetune_strength: NUM({ minimum: 0, maximum: 2 }),
			}),
		);
		await expect(
			runImage("inpaint", {
				image: URL_IMAGE,
				mask: MASK_URL,
				prompt: "fill",
				model: "fal/flux-pro/v1/fill-finetuned",
			}),
		).rejects.toThrow(/finetune_id.*finetune_strength/);
		seen.length = 0;
		await runImage("inpaint", {
			image: URL_IMAGE,
			mask: MASK_URL,
			prompt: "fill",
			model: "fal/flux-pro/v1/fill-finetuned",
			extra: { finetune_id: "ft-1", finetune_strength: "1.5" },
		});
		expect(submitted()?.input).toMatchObject({ finetune_id: "ft-1", finetune_strength: 1.5 });
	});

	it("fails clearly on missing core inputs and incapable explicit models", async () => {
		await expect(runImage("gen", {})).rejects.toThrow(/requires a non-empty prompt/);
		await expect(runImage("edit", { prompt: "x" })).rejects.toThrow(/requires an input image/);
		await expect(runImage("inpaint", { image: URL_IMAGE, prompt: "x" })).rejects.toThrow(/requires a mask image/);
		await expect(runImage("erase", { image: URL_IMAGE })).rejects.toThrow(/mask, prompt, or boxes/);
		await expect(runImage("outpaint", { image: URL_IMAGE })).rejects.toThrow(/requires expand/);
		await expect(runImage("removeBg", { image: URL_IMAGE, model: "openrouter/image-model" })).rejects.toThrow(
			/requires a hosted fal model/,
		);

		useSchema("fal/flux-2-pro", obj(["prompt"], { prompt: STR }));
		await expect(runImage("removeBg", { image: URL_IMAGE, model: "fal/flux-2-pro" })).rejects.toThrow(
			/cannot run removeBg: its schema has no image input field/,
		);

		useSchema("fal/flux-2-pro/edit", obj(["prompt", "image_urls"], { prompt: STR, image_urls: STR_ARRAY }));
		await expect(
			runImage("inpaint", {
				image: URL_IMAGE,
				mask: MASK_URL,
				prompt: "fill",
				model: "fal/flux-2-pro/edit",
			}),
		).rejects.toThrow(/cannot run inpaint: its schema has no mask field/);
		await expect(
			runImage("edit", {
				images: [URL_IMAGE],
				prompt: "fill",
				mask: MASK_URL,
				model: "fal/flux-2-pro/edit",
			}),
		).rejects.toThrow(/no mask field/);
	});
});

describe("media.image extension providers", () => {
	const EXTENSION_ONLY: MediaAvailability = { ...NONE, extensionJobs: ["image"] };
	const STILL_SCHEMA = obj([], { prompt: STR, image_url: STR });
	let jobs: Array<{ model: string; input: Record<string, unknown> }>;

	beforeEach(() => {
		jobs = [];
	});

	/** A session with a Stencil login and the extension provider `acme`, whose jobs finish at once. */
	async function extensionContext(settings: Settings, apiKey: string | undefined = "sk-acme"): Promise<MediaContext> {
		const ctx = await hostedContext();
		const mediaJobs: MediaJobsDefinition = {
			models: [{ id: "still", name: "Still", kind: "image", inputSchema: STILL_SCHEMA }],
			submit: async ({ model, input }) => {
				jobs.push({ model, input });
				return {
					id: "7",
					model,
					status: "succeeded",
					outputs: [{ data: PNG_BYTES, contentType: "image/png", field: "images[0]" }],
				};
			},
			get: async () => {
				throw new Error("the job had already finished");
			},
		};
		ctx.modelRegistry.registerProvider("acme", { ...(apiKey && { apiKey }), mediaJobs });
		return { ...ctx, settings };
	}

	const outputPath = () => path.join(dir.path(), "still.png");

	it("generates and edits with the role's model without a Stencil login", async () => {
		const ctx = await extensionContext(imageRole("acme", "still"));
		const result = await runImage("gen", { prompt: "a fox", outputPath: outputPath() }, EXTENSION_ONLY, ctx);
		expect(result.details).toMatchObject({ provider: "acme", model: "acme/still", jobId: "acme/7" });
		expect(result.details.files[0]).toMatchObject({ path: outputPath(), width: 4, height: 4 });
		await runImage(
			"edit",
			{ images: [URL_IMAGE], prompt: "make it blue", outputPath: outputPath() },
			EXTENSION_ONLY,
			ctx,
		);
		expect(jobs).toEqual([
			{ model: "still", input: { prompt: "a fox" } },
			{ model: "still", input: { prompt: "make it blue", image_url: URL_IMAGE } },
		]);
		expect(seen).toHaveLength(0);
	});

	it("moves from failing catalog models to the entry the role lists next", async () => {
		const models = ["first", "second"].map(name => catalogModel(name, "picture", "openai-images"));
		const requests: string[] = [];
		const { modelRegistry } = await extensionContext(Settings.isolated());
		const ctx = roleContext(
			Settings.isolated({
				modelRoles: { image: "first/picture" },
				"retry.fallbackChains": { image: ["second/picture", "acme/still"] },
			}),
			models,
			async input => {
				requests.push(new URL(String(input)).hostname);
				return new Response("overloaded", { status: 503 });
			},
		);
		ctx.modelRegistry.registerProvider("acme", {
			apiKey: "sk-acme",
			mediaJobs: modelRegistry.getProviderMediaJobs("acme"),
		});
		const available: MediaAvailability = { ...ROLE_ONLY, extensionJobs: ["image"] };
		const result = await runImage("gen", { prompt: "a fox", outputPath: outputPath() }, available, ctx);
		expect(result.details.model).toBe("acme/still");
		expect([...new Set(requests)]).toEqual(["first.example", "second.example"]);
		expect(jobs).toHaveLength(1);
	});

	it("uses a job model in the image chain while both image roles are unset", async () => {
		const ctx = await extensionContext(Settings.isolated({ "retry.fallbackChains": { image: ["acme/still"] } }));
		const available: MediaAvailability = { ...HOSTED_ONLY, extensionJobs: ["image"] };
		const gen = await runImage("gen", { prompt: "a fox", outputPath: outputPath() }, available, ctx);
		const edit = await runImage(
			"edit",
			{ images: [URL_IMAGE], prompt: "make it blue", outputPath: outputPath() },
			available,
			ctx,
		);
		expect([gen.details.model, edit.details.model]).toEqual(["acme/still", "acme/still"]);
		expect(jobs).toHaveLength(2);
		expect(seen).toHaveLength(0);
	});

	it("lets an explicit model win over the role in both directions", async () => {
		useSchema("fal/flux-2-pro", obj(["prompt"], { prompt: STR }));
		const params = { prompt: "a fox", outputPath: outputPath() };
		const extensionRole = await extensionContext(imageRole("acme", "still"));
		await runImage("gen", { ...params, model: "fal/flux-2-pro" }, HOSTED_ONLY, extensionRole);
		expect(submitted()?.model).toBe("fal/flux-2-pro");
		expect(jobs).toHaveLength(0);

		seen = [];
		const hostedRole = await extensionContext(imageRole("stencil", "fal/flux-2-pro"));
		await runImage("gen", { ...params, model: "acme/still" }, HOSTED_ONLY, hostedRole);
		expect(jobs).toHaveLength(1);
		expect(seen).toHaveLength(0);
	});

	it("keeps the role away from masked edits and other actions, which take an explicit extension model", async () => {
		useSchema(
			"fal/flux-pro/v1/fill",
			obj(["prompt", "image_url", "mask_url"], { prompt: STR, image_url: STR, mask_url: STR }),
		);
		const ctx = await extensionContext(
			Settings.isolated({ modelRoles: { image: "acme/still", imageEdit: "acme/still" } }),
		);
		await runImage(
			"edit",
			{ images: [URL_IMAGE], mask: MASK_URL, prompt: "grass", outputPath: outputPath() },
			HOSTED_ONLY,
			ctx,
		);
		expect(submitted()?.model).toBe("fal/flux-pro/v1/fill");
		expect(jobs).toHaveLength(0);

		const removeBg = { image: URL_IMAGE, outputPath: outputPath() };
		await expect(runImage("removeBg", removeBg, EXTENSION_ONLY, ctx)).rejects.toThrow(/Stencil Cloud/);
		await runImage("removeBg", { ...removeBg, model: "acme/still" }, EXTENSION_ONLY, ctx);
		expect(jobs.map(job => job.input.image_url)).toEqual([URL_IMAGE]);
	});

	it("edits with the first entry of the imageEdit role that can run, never with the image role", async () => {
		useSchema("fal/flux-2-pro", obj(["prompt"], { prompt: STR }));
		const settings = Settings.isolated({
			modelRoles: { image: "stencil/fal/flux-2-pro", imageEdit: "acme/missing" },
			"retry.fallbackChains": { imageEdit: ["acme/still"] },
		});
		const edit = { images: [URL_IMAGE], prompt: "make it blue", outputPath: outputPath() };
		await runImage("edit", edit, HOSTED_ONLY, await extensionContext(settings));
		expect(jobs).toHaveLength(1);
		expect(seen).toHaveLength(0);

		await expect(runImage("edit", edit, HOSTED_ONLY, await extensionContext(settings, ""))).rejects.toThrow(/acme/);
		expect(jobs).toHaveLength(1);
		expect(seen).toHaveLength(0);

		await runImage(
			"gen",
			{ prompt: "a fox", outputPath: outputPath() },
			HOSTED_ONLY,
			await extensionContext(settings),
		);
		expect(jobs).toHaveLength(1);
		expect(submitted()?.model).toBe("fal/flux-2-pro");
	});

	it("does not use a hosted default when the extension model of the role cannot run", async () => {
		const noKey = await extensionContext(imageRole("acme", "still"), "");
		await expect(runImage("gen", { prompt: "a fox" }, HOSTED_ONLY, noKey)).rejects.toThrow(/acme has no credential/);
		expect(jobs).toHaveLength(0);
		expect(seen).toHaveLength(0);
	});

	it.each([
		["openai", "gpt-image-2"],
		["stencil", "retired-image"],
	])(
		"uses the hosted default when the role names only the catalog model %s/%s, which cannot run",
		async (provider, id) => {
			useSchema("fal/flux-2-pro", obj(["prompt"], { prompt: STR }));
			const settings = Settings.isolated({
				modelRoles: { image: `${provider}/${id}` },
				"retry.fallbackChains": { image: [] },
			});
			const ctx = { ...(await hostedContext()), settings };
			await runImage("gen", { prompt: "a fox", outputPath: outputPath() }, HOSTED_ONLY, ctx);
			expect(submitted()?.model).toBe("fal/flux-2-pro");
		},
	);
});

describe("media.image role-based providers", () => {
	function imageJsonResponse(count = 1): Response {
		return new Response(
			JSON.stringify({
				data: Array.from({ length: count }, () => ({ b64_json: PNG_BASE64, media_type: "image/png" })),
			}),
			{ status: 200, headers: { "content-type": "application/json" } },
		);
	}

	it("saves role-based gen output to outputPath and reports resampling", async () => {
		const model = catalogModel("deepinfra", "first-image", "openai-images");
		const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
		const fetchImpl: FetchImpl = async (input, init) => {
			requests.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
			return imageJsonResponse();
		};
		const ctx = roleContext(imageRole("deepinfra", "first-image"), [model], fetchImpl);
		const out = path.join(dir.path(), "role.png");
		const result = await runImage(
			"gen",
			{
				prompt: "a lighthouse",
				aspectRatio: "3:2",
				size: "8x4",
				negativePrompt: "blurry",
				seed: 5,
				outputPath: out,
			},
			ROLE_ONLY,
			ctx,
		);
		expect(requests).toHaveLength(1);
		expect(requests[0]?.url).toBe("https://deepinfra.example/v1/images/generations");
		expect(requests[0]?.body).toMatchObject({ size: "8x4", n: 1, prompt: "a lighthouse." });
		expect(result.details.files[0]).toMatchObject({
			path: out,
			contentType: "image/png",
			width: 8,
			height: 4,
		});
		expect(await Bun.file(out).exists()).toBe(true);
		expect(result.details.provider).toBe("deepinfra");
		expect(result.details.model).toBe("first-image");
		const notes = adjustmentsOf(result);
		expect(notes.some(note => /size: resampled 4x4 -> 8x4/.test(note))).toBe(true);
		expect(notes.some(note => note.includes("negativePrompt"))).toBe(true);
		expect(notes.some(note => note.includes("seed"))).toBe(true);
	});

	it("transcodes role-based output to the outputPath extension", async () => {
		const model = catalogModel("deepinfra", "first-image", "openai-images");
		const fetchImpl: FetchImpl = async () => imageJsonResponse();
		const ctx = roleContext(imageRole("deepinfra", "first-image"), [model], fetchImpl);
		const out = path.join(dir.path(), "hero.webp");
		const result = await runImage("gen", { prompt: "a firefly", outputPath: out }, ROLE_ONLY, ctx);
		expect(result.details.files[0]?.path).toBe(out);
		expect(result.details.files[0]?.contentType).toBe("image/webp");
		expect(await Bun.file(out).exists()).toBe(true);
		const metadata = await new Bun.Image(await Bun.file(out).bytes()).metadata();
		expect(metadata).toMatchObject({ width: 4, height: 4 });
	});

	it("fetches https image inputs for role-based edits", async () => {
		const model = catalogModel("deepinfra", "first-image", "openai-images");
		const urls: string[] = [];
		const fetchImpl: FetchImpl = async (input, init) => {
			const url = String(input);
			urls.push(url);
			if (url === "https://example.test/photo.png") {
				return new Response(PNG_BYTES, { headers: { "content-type": "image/png" } });
			}
			void init;
			return imageJsonResponse();
		};
		const ctx = roleContext(imageRole("deepinfra", "first-image"), [model], fetchImpl);
		const out = path.join(dir.path(), "url-edit.png");
		const result = await runImage(
			"edit",
			{
				images: "https://example.test/photo.png",
				prompt: "make it blue",
				model: "deepinfra/first-image",
				outputPath: out,
			},
			BOTH,
			ctx,
		);
		expect(urls[0]).toBe("https://example.test/photo.png");
		expect(urls[1]).toContain("https://deepinfra.example/v1/images/edits");
		expect(await Bun.file(out).exists()).toBe(true);
		expect(result.details.files).toHaveLength(1);
	});

	it("numbers multiple role-based outputs in an outputPath directory", async () => {
		const model = catalogModel("deepinfra", "first-image", "openai-images");
		const fetchImpl: FetchImpl = async () => imageJsonResponse(2);
		const ctx = roleContext(imageRole("deepinfra", "first-image"), [model], fetchImpl);
		const outDir = `${path.join(dir.path(), "frames")}/`;
		const result = await runImage("gen", { prompt: "two frames", count: 2, outputPath: outDir }, ROLE_ONLY, ctx);
		expect(result.details.files).toHaveLength(2);
		for (const file of result.details.files) {
			expect(path.dirname(file.path)).toBe(path.join(dir.path(), "frames"));
			expect(await Bun.file(file.path).exists()).toBe(true);
		}
	});

	describe("with an imageEdit role", () => {
		const models = [
			catalogModel("maker", "picture", "openai-images"),
			catalogModel("editor", "retouch", "openai-images"),
			catalogModel("talker", "talk", "ollama-chat", "chat"),
		];
		const EDIT = { images: `data:image/png;base64,${PNG_BASE64}`, prompt: "make it blue" };

		/** Runs each action with `modelRoles`; the hosts that got a request, and the guide of the session. */
		async function hosts(
			modelRoles: Record<string, string>,
			runs: Array<["gen" | "edit", string?]>,
			fallbackChains: Record<string, string[]> = {},
		) {
			const requested: string[] = [];
			const settings = Settings.isolated({ modelRoles, "retry.fallbackChains": fallbackChains });
			const ctx = roleContext(settings, models, async input => {
				requested.push(new URL(String(input)).hostname);
				return imageJsonResponse();
			});
			const available = mediaAvailability(ctx.settings!, ctx.modelRegistry, undefined, []);
			for (const [action, model] of runs) {
				const outputPath = path.join(dir.path(), "out.png");
				const params = action === "gen" ? { prompt: "a fox" } : EDIT;
				await runImage(action, { ...params, model, outputPath }, available, ctx);
			}
			return { requested, available, ctx };
		}

		it("edits with imageEdit and generates with image", async () => {
			const roles = { image: "maker/picture", imageEdit: "editor/retouch" };
			const { requested } = await hosts(roles, [["gen"], ["edit"], ["edit", "maker/picture"]]);
			expect(requested).toEqual(["maker.example", "editor.example", "maker.example"]);
		});

		it.each<{ imageEdit?: string; default?: string; chain?: string[] }>([
			{},
			{ imageEdit: "talker/talk" },
			{ imageEdit: "talker/talk", chain: ["editor/retouch"] },
			{ imageEdit: "@task" },
			{ imageEdit: "@vision", default: "talker/talk" },
			{ imageEdit: "@smol:high" },
		])("edits with image when imageEdit is %p", async ({ chain, ...extra }) => {
			const roles = { image: "maker/picture", ...extra };
			const { requested } = await hosts(roles, [["gen"], ["edit"]], chain && { imageEdit: chain });
			expect(requested).toEqual(["maker.example", "maker.example"]);
		});

		it("needs a model only for gen when just imageEdit is set", async () => {
			const { requested, available, ctx } = await hosts({ imageEdit: "editor/retouch" }, [["edit"]]);
			expect(requested).toEqual(["editor.example"]);
			await expect(runImage("gen", { prompt: "a fox" }, available, ctx)).rejects.toThrow(/pass `model`/);
		});
	});

	it("requires a prompt on role-based edits", async () => {
		const model = catalogModel("deepinfra", "first-image", "openai-images");
		const ctx = roleContext(imageRole("deepinfra", "first-image"), [model], async () => imageJsonResponse());
		await expect(
			runImage("edit", { images: URL_IMAGE, model: "deepinfra/first-image" }, ROLE_ONLY, ctx),
		).rejects.toThrow(/requires a prompt/);
	});
});
