import * as fs from "node:fs/promises";
import { type } from "@oh-my-pi/omptype";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import {
	type GeneratedImage,
	generateImage,
	type ImageContent,
	type ImageGenerationRequest,
	type ImageGenerationResult,
	canRequestImageBackground,
	isImageGenerationApi,
	type Model,
} from "@oh-my-pi/pi-ai";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import { ToolError } from "./tool-errors";
import { getEffectiveTokenCost } from "@oh-my-pi/pi-catalog/models";
import { isEnoent, logger, parseImageMetadata, prompt, ptree, truncate, untilAborted } from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../config/auxiliary-model-policy";
import { type RoleChainCandidate, resolveModelRoleValue, resolveRoleChain } from "../config/model-resolver";
import { roleCandidatePool } from "../config/model-roles";
import { isAuthenticated, type ModelRegistry } from "../config/model-registry";
import { settings } from "../config/settings";
import type { CustomTool } from "../extensibility/custom-tools/types";
import imageGenDescription from "../prompts/tools/image-gen.md" with { type: "text" };
import { journalCompletion } from "../session/model-usage-journal";
import { resolveConfiguredModelTarget } from "../session/role-models";
import { flattenTranslucentPng, resizeTranslucentPng } from "../utils/image-resize";
import { saveImagesToTemp } from "../utils/image-temp";
import { resolveReadPath, specialFileKind } from "./path-utils";

const IMAGE_TIMEOUT = 3 * 60 * 1000;
const MAX_IMAGE_SIZE = 35 * 1024 * 1024;
/** 单条失败原因的字符上限：网关 HTML 错误页等原始响应体不应整段进入模型与 TUI。 */
const MAX_FAILURE_REASON_CHARS = 300;

const aspectRatioSchema = type('"1:1" | "3:4" | "4:3" | "9:16" | "16:9" | "3:2" | "2:3"').describe("aspect ratio");
const imageSizeSchema = type('"1024x1024" | "1536x1024" | "1024x1536"').describe("image size");
const backgroundSchema = type('"auto" | "opaque" | "transparent"').describe("transparent makes a cutout");
const qualitySchema = type('"auto" | "low" | "medium" | "high"').describe("rendering quality");
const inputImageSchema = type({
	"path?": type("string").describe("input image path"),
	"data?": type("string").describe("base64 image data"),
	"mime_type?": type("string").describe("mime type"),
});

export const imageGenSchema = type({
	subject: type("string").describe("main subject"),
	"action?": type("string").describe("what subject is doing"),
	"scene?": type("string").describe("location or environment"),
	"composition?": type("string").describe("camera angle and framing"),
	"lighting?": type("string").describe("lighting setup"),
	"style?": type("string").describe("artistic style"),
	"text?": type("string").describe("text to render"),
	"changes?": type("string[]").describe("edits to make"),
	"aspect_ratio?": aspectRatioSchema,
	"image_size?": imageSizeSchema,
	"background?": backgroundSchema,
	"quality?": qualitySchema,
	"input?": inputImageSchema.array().describe("input images"),
	"model?": type("string").describe("image model selector for this request"),
});
export type ImageGenParams = typeof imageGenSchema.infer;

interface ImageGenToolDetails {
	provider: string;
	model: string;
	imageCount: number;
	imagePaths: string[];
	responseText?: string;
	usage?: ImageGenerationResult["usage"];
}

type ImageInput = NonNullable<ImageGenParams["input"]>[number];

function assemblePrompt(params: ImageGenParams): string {
	const subject = [params.subject];
	if (params.action) subject.push(params.action);
	if (params.scene) subject.push(params.scene);
	const parts = [subject.join(", ")];
	if (params.composition) parts.push(params.composition);
	if (params.lighting) parts.push(params.lighting);
	if (params.style) parts.push(params.style);
	let result = `${parts.map(part => part.replace(/[.!,;:]+$/, "")).join(". ")}.`;
	if (params.text) result += `\n\nText: ${params.text}`;
	if (params.changes?.length) result += `\n\nChanges:\n${params.changes.map(change => `- ${change}`).join("\n")}`;
	return result;
}

async function loadImageFromPath(imagePath: string, cwd: string): Promise<{ data: string; mimeType: string }> {
	const resolved = await resolveReadPath(imagePath, cwd);
	try {
		const stat = await fs.stat(resolved);
		const kind = specialFileKind(stat);
		if (kind) throw new Error(`Cannot load '${imagePath}': it is a ${kind}, not a regular file or directory.`);
		if (stat.size > MAX_IMAGE_SIZE) throw new Error(`Image file too large: ${imagePath}`);
		const buffer = await Bun.file(resolved).bytes();
		if (buffer.length > MAX_IMAGE_SIZE) throw new Error(`Image file too large: ${imagePath}`);
		const mimeType = parseImageMetadata(buffer)?.mimeType;
		if (!mimeType) throw new Error(`Unsupported image type: ${imagePath}`);
		return { data: buffer.toBase64(), mimeType };
	} catch (error) {
		if (isEnoent(error)) throw new Error(`Image file not found: ${imagePath}`);
		throw error;
	}
}

async function resolveInputImage(input: ImageInput, cwd: string): Promise<{ data: string; mimeType: string }> {
	if (input.path) return loadImageFromPath(input.path, cwd);
	if (!input.data) throw new Error("input entries must include either path or data.");
	const raw = input.data.trim();
	const dataUrl = raw.match(/^data:([^;]+);base64,(.+)$/);
	const data = dataUrl ? (dataUrl[2] ?? "") : raw;
	const mimeType = dataUrl?.[1] ?? input.mime_type;
	if (!mimeType) throw new Error("mime_type is required when providing raw base64 data.");
	if (!data) throw new Error("Image data is empty.");
	return { data, mimeType };
}

/**
 * Chat model that relays a hosted Responses image model's `image_generation`
 * call: the session model when it can carry the tool on the same provider,
 * otherwise the cheapest available carrier there.
 */
function resolveHostedImageCarrier(
	modelRegistry: ModelRegistry,
	selectedModel: Model,
	activeModel: Model | undefined,
): Model | undefined {
	if (activeModel?.provider === selectedModel.provider && activeModel.hostedImage) return activeModel;
	let carrier: Model | undefined;
	let carrierInput = Infinity;
	for (const model of modelRegistry.getAvailable()) {
		if (model.provider !== selectedModel.provider || !model.hostedImage) continue;
		const input = getEffectiveTokenCost(model.cost).input;
		if (!carrier || input < carrierInput) {
			carrier = model;
			carrierInput = input;
		}
	}
	return carrier;
}

/**
 * Default image candidates: explicit role entries first, then the session's
 * own provider (its `imageModel` swap, then the session model itself when it
 * carries the hosted image tool), then the remaining built-in chain.
 */
function defaultImageCandidates(chain: RoleChainCandidate[], sessionModel: Model | undefined, pool: Model[]): Model[] {
	const sessionCandidates = sessionModel
		? [
				resolveConfiguredModelTarget(sessionModel.imageModel, sessionModel, pool),
				sessionModel.hostedImage ? sessionModel : undefined,
			]
		: [];
	const ordered = [
		...chain.filter(candidate => candidate.explicit).map(candidate => candidate.model),
		...sessionCandidates,
		...chain.filter(candidate => !candidate.explicit).map(candidate => candidate.model),
	];
	const seen = new Set<string>();
	return ordered.filter((model): model is Model => {
		if (!model) return false;
		const key = `${model.provider}/${model.id}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

/**
 * `image` at the requested `WIDTHxHEIGHT`: providers treat the size as a hint (gpt-image returns its native
 * sizes), so a different one is resampled to what was asked for.
 */
async function atRequestedSize(image: GeneratedImage, requested: string | undefined): Promise<GeneratedImage> {
	if (!requested) return image;
	const [width, height] = requested.split("x").map(Number) as [number, number];
	const bytes = Buffer.from(image.data, "base64");
	const actual = await new Bun.Image(bytes).metadata();
	if (actual.width === width && actual.height === height) return { ...image, size: requested };
	const jpeg = image.mimeType === "image/jpeg";
	const resized = new Bun.Image(bytes).resize(width, height);
	const encoded =
		(await resizeTranslucentPng(bytes, width, height)) ??
		(await (jpeg ? resized.jpeg({ quality: 92 }) : resized.png()).bytes());
	return {
		...image,
		data: Buffer.from(encoded).toBase64(),
		mimeType: jpeg ? "image/jpeg" : "image/png",
		size: requested,
	};
}

/**
 * `image` on flat gray for the model and the transcript when some pixel is translucent, because models ignore
 * alpha and would judge the leftover color hidden behind the cutout. `undefined` when it is opaque or in a
 * format that does not decode here, such as SVG.
 */
async function cutoutPreview(image: GeneratedImage): Promise<ImageContent | undefined> {
	const flat = await flattenTranslucentPng(Buffer.from(image.data, "base64")).catch(() => undefined);
	return flat && { type: "image", data: flat.toBase64(), mimeType: "image/png" };
}

async function buildToolResult(
	model: Model,
	generated: ImageGenerationResult,
	params: ImageGenParams,
): Promise<AgentToolResult<ImageGenToolDetails, ImageGenParams>> {
	// Hosted backends may run a different model than the selected catalog entry; report what actually ran.
	const ranModel = generated.model ?? model.id;
	if (generated.images.length === 0) {
		throw new ToolError(
			`${model.provider}/${ranModel} returned no image.${generated.text ? `\n\n${generated.text}` : ""}`,
		);
	}
	const result = {
		...generated,
		images: await Promise.all(generated.images.map(i => atRequestedSize(i, params.image_size))),
	};
	const imagePaths = await saveImagesToTemp(result.images);
	const previews = await Promise.all(result.images.map(cutoutPreview));
	const modelLine =
		ranModel === model.id ? `Model: ${ranModel}` : `Model: ${ranModel} (catalog entry ${model.provider}/${model.id})`;
	const lines = [`Provider: ${model.provider}`, modelLine, `Generated ${imagePaths.length} image(s):`];
	for (const [index, imagePath] of imagePaths.entries()) {
		const { size, quality } = result.images[index] ?? {};
		const meta = [size, quality && `quality ${quality}`, previews[index] && "transparent background"]
			.filter(Boolean)
			.join(", ");
		lines.push(meta ? `  ${imagePath} (${meta})` : `  ${imagePath}`);
	}
	if (previews.some(Boolean)) {
		lines.push("Transparent areas are shown on gray here; the saved file is transparent.");
	}
	if (params.background === "transparent" && !previews.every(Boolean)) {
		lines.push("The cutout failed: the provider returned a picture without any transparency.");
	}
	if (result.text) lines.push("", result.text.trim());
	const images = result.images.map(
		({ data, mimeType }, index): ImageContent => previews[index] ?? { type: "image", data, mimeType },
	);
	return {
		content: [{ type: "text", text: lines.join("\n") }, ...images],
		details: {
			provider: model.provider,
			model: ranModel,
			imageCount: result.images.length,
			imagePaths,
			responseText: result.text,
			usage: result.usage,
		},
	};
}

/** `model` with headers resolved through the registry at request time. */
function withRegistryHeaders(model: Model, registry: ModelRegistry): Model {
	return { ...model, resolveHeaders: (signal?: AbortSignal) => registry.resolveModelHeaders(model, signal) };
}

export const imageGenTool: CustomTool<typeof imageGenSchema, ImageGenToolDetails> = {
	name: "generate_image",
	label: "GenerateImage",
	strict: false,
	approval: "write",
	description: prompt.render(imageGenDescription),
	parameters: imageGenSchema,
	async execute(_toolCallId, params, _onUpdate, ctx, signal) {
		return untilAborted(signal, async () => {
			const sessionId = ctx.sessionManager.getSessionId();
			const requestSignal = ptree.combineSignals(signal, IMAGE_TIMEOUT);
			const effectiveSettings = ctx.settings ?? settings;
			const registry = ctx.modelRegistry;
			const pool = roleCandidatePool("image", effectiveSettings, registry);
			let candidates: Model[];
			if (params.model) {
				const selected = resolveModelRoleValue(params.model, pool, { settings: effectiveSettings }).model;
				if (!selected)
					throw new Error(`Image model selector did not match an available image model: ${params.model}`);
				candidates = [selected];
			} else {
				candidates = defaultImageCandidates(resolveRoleChain("image", effectiveSettings, pool), ctx.model, pool);
			}

			const failures: ProviderHttpError[] = [];
			const skipped: string[] = [];
			const offline = cfgOffline.get(effectiveSettings);
			const activeProvider = ctx.model?.provider;
			const authenticated = async (model: Model) =>
				isAuthenticated(await registry.getApiKey(model, sessionId, { signal: requestSignal }));
			let inputImages: ImageGenerationRequest["inputImages"];
			for (const model of candidates) {
				const label = `${model.provider}/${model.id}`;
				if (offline && (!activeProvider || model.provider !== activeProvider)) {
					skipped.push(`${label} (offline provider restriction)`);
					continue;
				}
				if (!isImageGenerationApi(model.api)) {
					logger.warn("Skipping unsupported image model API", {
						provider: model.provider,
						model: model.id,
						api: model.api,
					});
					skipped.push(`${label} (unsupported ${model.api})`);
					continue;
				}
				if (params.background === "transparent" && !canRequestImageBackground(model)) {
					skipped.push(`${label} (no transparent background)`);
					continue;
				}
				if (!(await authenticated(model))) {
					skipped.push(`${label} (credentials unavailable)`);
					continue;
				}

				let carrier: Model | undefined;
				if (model.api === "openai-responses" || model.api === "openai-codex-responses") {
					carrier = model.hostedImage ? model : resolveHostedImageCarrier(registry, model, ctx.model);
					if (!carrier) {
						skipped.push(`${label} (hosted chat carrier unavailable)`);
						continue;
					}
					if (offline && carrier.provider !== activeProvider) {
						skipped.push(`${carrier.provider}/${carrier.id} (offline provider restriction)`);
						continue;
					}
					if (!(await authenticated(carrier))) {
						skipped.push(`${label} (carrier credentials unavailable)`);
						continue;
					}
				}

				if (!inputImages) {
					inputImages = [];
					for (const input of params.input ?? []) {
						inputImages.push(await resolveInputImage(input, ctx.sessionManager.getCwd()));
					}
				}
				const request: ImageGenerationRequest = {
					prompt: assemblePrompt(params),
					inputImages,
					aspectRatio: params.aspect_ratio,
					imageSize: params.image_size,
					background: params.background,
					quality: params.quality,
					count: 1,
				};
				// The tool result's `details.usage` is display-only: session totals never sum it, so the request is
				// journaled here. Usage only: the result already names the images. The context types its manager
				// read-only; the session manager behind it journals, a worker child's snapshot view is skipped.
				const journal = journalCompletion(ctx.sessionManager, {
					purpose: "image-gen",
					role: "image",
					usageOnly: true,
				});
				try {
					const started = performance.now();
					const result = await generateImage(withRegistryHeaders(model, registry), request, {
						apiKey: registry.resolver(carrier ?? model, sessionId),
						fetch: ctx.fetch ?? fetch,
						signal: requestSignal,
						carrier: carrier && withRegistryHeaders(carrier, registry),
						sessionId,
					});
					journal?.({
						role: "assistant",
						content: [],
						api: model.api,
						provider: model.provider,
						model: result.model ?? model.id,
						usage: result.usage,
						stopReason: "stop",
						timestamp: Date.now(),
						duration: Math.round(performance.now() - started),
					});
					return buildToolResult(model, result, params);
				} catch (error) {
					if (!(error instanceof ProviderHttpError) || requestSignal?.aborted) throw error;
					failures.push(error);
				}
			}

			const attempted = candidates.map(model => `${model.provider}/${model.id}`).join(", ");
			// 压平空白并截断每条 provider 错误；去掉句末句号，避免与统一补的标点叠成 `..`。
			const reasons = failures.map(error =>
				truncate(error.message.replace(/\s+/g, " ").trim(), MAX_FAILURE_REASON_CHARS).replace(/\.$/, ""),
			);
			const failed = failures.length > 0 ? ` Failures: ${reasons.join("; ")}.` : "";
			const suffix = skipped.length > 0 ? ` Skipped: ${skipped.join(", ")}.` : "";
			throw new AggregateError(
				failures,
				`Image generation exhausted the resolved image chain${attempted ? `: ${attempted}` : ""}.${failed}${suffix}`,
			);
		});
	},
};

export async function getImageGenTools(
	_modelRegistry?: ModelRegistry,
	_activeModel?: Model,
): Promise<Array<CustomTool<typeof imageGenSchema, ImageGenToolDetails>>> {
	return [imageGenTool];
}

export const getImageGenToolsWithRegistry: (
	modelRegistry: ModelRegistry,
	activeModel?: Model,
) => Promise<Array<CustomTool<typeof imageGenSchema, ImageGenToolDetails>>> = getImageGenTools;
