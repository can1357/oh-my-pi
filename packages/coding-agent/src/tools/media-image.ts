/** The image side of media generation: which image models can serve a request, and running it through them. */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	canRequestImageBackground,
	type FetchImpl,
	type GeneratedImage,
	generateImage,
	type ImageBackground,
	type ImageContent,
	type ImageGenerationRequest,
	type ImageGenerationResult,
	type ImageQuality,
	isImageGenerationApi,
	type Model,
} from "@oh-my-pi/pi-ai";
import { MediaJobUnsettledError, ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import { getEffectiveTokenCost } from "@oh-my-pi/pi-catalog/models";
import { isEnoent, logger, parseImageMetadata, ptree, truncate, untilAborted } from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../config/auxiliary-model-policy";
import { type RoleChainCandidate, resolveModelRoleValue, resolveRoleChain } from "../config/model-resolver";
import { roleCandidatePool } from "../config/model-roles";
import { isAuthenticated, type ModelRegistry } from "../config/model-registry";
import { settings, type Settings } from "../config/settings";
import type { MediaContext } from "./media-context";
import { journalCompletion } from "../session/model-usage-journal";
import { resolveConfiguredModelTarget } from "../session/role-models";
import { flattenTranslucentPng, resizeTranslucentPng } from "../utils/image-resize";
import { mediaDestination } from "./media-files";
import { withJobFollowUp } from "./media-job";
import { type MediaAvailability, normalizeHostedModelId } from "./media/types";
import { resolveReadPath, specialFileKind } from "./path-utils";
import { ToolError } from "./tool-errors";

const IMAGE_TIMEOUT = 3 * 60 * 1000;
const MAX_IMAGE_SIZE = 35 * 1024 * 1024;
/** 单条失败原因的字符上限：网关 HTML 错误页等原始响应体不应整段进入模型与 TUI。 */
const MAX_FAILURE_REASON_CHARS = 300;

/** Aspect ratios an image request accepts. */
export const IMAGE_ASPECT_RATIOS = ["1:1", "3:4", "4:3", "9:16", "16:9", "3:2", "2:3"] as const;
/** Output sizes an image request accepts. */
export const IMAGE_SIZES = ["1024x1024", "1536x1024", "1024x1536"] as const;

/** One reference image: a local file, a URL, or base64 data with its type. */
export interface ImageInput {
	path?: string;
	url?: string;
	data?: string;
	mime_type?: string;
}

/** An image request as the model writes it. */
export interface ImageParams {
	subject: string;
	action?: string;
	scene?: string;
	composition?: string;
	lighting?: string;
	style?: string;
	text?: string;
	changes?: string[];
	aspect_ratio?: string;
	image_size?: string;
	background?: ImageBackground;
	quality?: ImageQuality;
	images?: ImageInput[];
	model?: string;
	output_path?: string;
	count?: number;
	output_format?: string;
	call_id?: string;
	/** Whether hosted image actions such as `removeBg` can run too, so an error may point to them. */
	hosted_image?: boolean;
}

/** What an image request made. */
export interface ImageDetails {
	provider: string;
	model: string;
	imageCount: number;
	imagePaths: string[];
	responseText?: string;
	usage?: ImageGenerationResult["usage"];
	adjustments?: string[];
}

/** An image request's tool content and structured details. */
export interface ImageOutcome {
	content: (ImageContent | { type: "text"; text: string })[];
	details: ImageDetails;
}

/** Assemble the final prompt text from a structured image request. */
export function assemblePrompt(params: ImageParams): string {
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

async function fetchImageFromUrl(
	imageUrl: string,
	fetchImpl: FetchImpl,
	signal: AbortSignal | undefined,
): Promise<{ data: string; mimeType: string }> {
	const response = await fetchImpl(imageUrl, { signal });
	if (!response.ok) throw new Error(`Could not fetch image ${imageUrl}: HTTP ${response.status}`);
	const declared = Number(response.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > MAX_IMAGE_SIZE) throw new Error(`Image URL too large: ${imageUrl}`);
	const buffer = Buffer.from(await response.arrayBuffer());
	if (buffer.length > MAX_IMAGE_SIZE) throw new Error(`Image URL too large: ${imageUrl}`);
	const mimeType = parseImageMetadata(buffer)?.mimeType;
	if (!mimeType) throw new Error(`Unsupported image type: ${imageUrl}`);
	return { data: buffer.toBase64(), mimeType };
}

async function resolveInputImage(
	input: ImageInput,
	cwd: string,
	fetchImpl: FetchImpl,
	signal: AbortSignal | undefined,
): Promise<{ data: string; mimeType: string }> {
	const remote = input.url ?? (input.path && /^https?:\/\//i.test(input.path) ? input.path : undefined);
	if (remote) return fetchImageFromUrl(remote, fetchImpl, signal);
	if (input.path) return loadImageFromPath(input.path, cwd);
	if (!input.data) throw new Error("images entries must include either path or data.");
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
 * Whether an image request can be served now, from the candidates one would try: `image` is `default` when a
 * request without a `model` finds one, `explicit` when only naming a model does, `undefined` when none is
 * usable. `imageBackground` is whether one of them can return a transparent background.
 */
export function imageAvailability(
	settingsInstance: Settings,
	registry: ModelRegistry,
	sessionModel: Model | undefined,
): Pick<MediaAvailability, "image" | "imageBackground"> {
	const offline = cfgOffline.get(settingsInstance);
	const usable = (model: Model): boolean => {
		if (offline && model.provider !== sessionModel?.provider) return false;
		if (!registry.hasConfiguredAuth(model)) return false;
		if (!isImageGenerationApi(model.api)) return false;
		if (model.api !== "openai-responses" && model.api !== "openai-codex-responses") return true;
		return model.hostedImage !== undefined || resolveHostedImageCarrier(registry, model, sessionModel) !== undefined;
	};
	const pool = roleCandidatePool("image", settingsInstance, registry);
	const defaults = defaultImageCandidates(resolveRoleChain("image", settingsInstance, pool), sessionModel, pool);
	const transparent = (model: Model): boolean => canRequestImageBackground(model) && usable(model);
	return {
		image: defaults.some(usable) ? "default" : pool.some(usable) ? "explicit" : undefined,
		// Naming a `fal/` model runs the hosted job instead, which takes no `background`.
		imageBackground:
			defaults.some(transparent) ||
			pool.some(
				model => !normalizeHostedModelId(`${model.provider}/${model.id}`).startsWith("fal/") && transparent(model),
			),
	};
}

/**
 * `image` at the requested `WIDTHxHEIGHT`: providers treat the size as a hint (gpt-image returns its native
 * sizes), so a different one is resampled to what was asked for.
 */
async function atRequestedSize(
	image: GeneratedImage,
	requested: string | undefined,
): Promise<{ image: GeneratedImage; resampled?: string }> {
	if (!requested) return { image };
	const [width, height] = requested.split("x").map(Number) as [number, number];
	if (!Number.isFinite(width) || !Number.isFinite(height)) return { image };
	const bytes = Buffer.from(image.data, "base64");
	const actual = await new Bun.Image(bytes).metadata();
	if (actual.width === width && actual.height === height) return { image: { ...image, size: requested } };
	let encoded = await resizeTranslucentPng(bytes, width, height);
	const jpeg = !encoded && image.mimeType === "image/jpeg";
	if (!encoded) {
		const resized = new Bun.Image(bytes).resize(width, height);
		encoded = await (jpeg ? resized.jpeg({ quality: 92 }) : resized.png()).bytes();
	}
	return {
		image: {
			...image,
			data: Buffer.from(encoded).toBase64(),
			mimeType: jpeg ? "image/jpeg" : "image/png",
			size: requested,
		},
		resampled: `${actual.width}x${actual.height} -> ${requested}`,
	};
}

const MIME_EXTENSIONS: Record<string, string> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/webp": ".webp",
	"image/gif": ".gif",
};
const FORMAT_MIME_TYPES: Record<string, string> = {
	png: "image/png",
	jpeg: "image/jpeg",
	webp: "image/webp",
};

type RasterFormat = "png" | "jpeg" | "webp";

function normalizeImageFormat(value: string | undefined): RasterFormat | undefined {
	if (!value) return undefined;
	const cleaned = value
		.trim()
		.toLowerCase()
		.replace(/^image\//, "")
		.replace(/^\./, "");
	if (cleaned === "jpg" || cleaned === "jpeg") return "jpeg";
	if (cleaned === "png" || cleaned === "webp") return cleaned;
	return undefined;
}

function outputPathFormat(outputPath: string | undefined): RasterFormat | undefined {
	if (!outputPath || /[\\/]$/.test(outputPath)) return undefined;
	const name = outputPath.split(/[\\/]/).pop() ?? "";
	const extension = name.match(/\.([a-z0-9]+)$/i)?.[1];
	return normalizeImageFormat(extension);
}

async function encodeGeneratedImage(image: GeneratedImage, format: RasterFormat): Promise<GeneratedImage> {
	const target = FORMAT_MIME_TYPES[format]!;
	if (image.mimeType === target) return image;
	const decoder = new Bun.Image(Buffer.from(image.data, "base64"));
	const encoded =
		format === "jpeg"
			? await decoder.jpeg({ quality: 92 }).bytes()
			: format === "webp"
				? await decoder.webp({ quality: 92 }).bytes()
				: await decoder.png().bytes();
	return { ...image, data: Buffer.from(encoded).toBase64(), mimeType: target };
}

async function buildToolResult(
	model: Model,
	generated: ImageGenerationResult,
	params: ImageParams,
	cwd: string,
	format: RasterFormat | undefined,
	adjustments: string[],
): Promise<ImageOutcome> {
	// Hosted backends may run a different model than the selected catalog entry; report what actually ran.
	const ranModel = generated.model ?? model.id;
	if (generated.images.length === 0) {
		throw new ToolError(
			`${model.provider}/${ranModel} returned no image.${generated.text ? `\n\n${generated.text}` : ""}`,
		);
	}
	const sizedImages = await Promise.all(generated.images.map(image => atRequestedSize(image, params.image_size)));
	for (const { resampled } of sizedImages) {
		if (resampled) adjustments.push(`size: resampled ${resampled}`);
	}
	const result = {
		...generated,
		images: await Promise.all(
			sizedImages.map(async ({ image }) => (format ? encodeGeneratedImage(image, format) : image)),
		),
	};
	// Decided from the final pixels: a provider may label an opaque picture transparent. Models ignore alpha and
	// would judge the color hidden behind a cutout, so they see it on gray; the saved file keeps its transparency.
	const previews =
		params.background && params.background !== "opaque"
			? await Promise.all(
					result.images.map(({ data }) =>
						flattenTranslucentPng(Buffer.from(data, "base64")).catch(() => "unreadable" as const),
					),
				)
			: [];
	const cutoutFailed =
		params.background === "transparent" && previews.some(preview => !preview || preview === "unreadable");
	// A failed cutout is paid for, so it is kept, but never where the caller wants a transparent file.
	const destination = await mediaDestination(
		cutoutFailed ? undefined : params.output_path,
		cwd,
		params.call_id ?? "image",
	);
	const imagePaths: string[] = [];
	for (const [index, image] of result.images.entries()) {
		const file = await destination("image", index, MIME_EXTENSIONS[image.mimeType] ?? ".png");
		await fs.mkdir(path.dirname(file), { recursive: true });
		await Bun.write(file, Buffer.from(image.data, "base64"));
		imagePaths.push(file);
	}
	if (cutoutFailed) {
		const listed = (label: string, matches: (preview: (typeof previews)[number]) => boolean): string => {
			const files = imagePaths.filter((_path, index) => matches(previews[index]));
			return files.length > 0 ? `\n${label}: ${files.join(", ")}` : "";
		};
		throw new ToolError(
			`The cutout failed: not every picture from ${model.provider}/${ranModel} is a usable cutout. All are paid for and saved.` +
				listed("Transparent, ready to use", preview => preview instanceof Uint8Array) +
				listed("No transparency", preview => preview === undefined) +
				listed("Not checked, could not be decoded", preview => preview === "unreadable"),
		);
	}
	const modelLine =
		ranModel === model.id ? `Model: ${ranModel}` : `Model: ${ranModel} (catalog entry ${model.provider}/${model.id})`;
	const lines = [`Provider: ${model.provider}`, modelLine, `Generated ${imagePaths.length} image(s):`];
	for (const [index, imagePath] of imagePaths.entries()) {
		const { size, quality } = result.images[index] ?? {};
		const meta = [size, quality && `quality ${quality}`].filter(Boolean).join(", ");
		lines.push(meta ? `  ${imagePath} (${meta})` : `  ${imagePath}`);
	}
	if (previews.some(preview => preview instanceof Uint8Array)) {
		lines.push("Transparent areas are shown on gray here; the saved file is transparent.");
	}
	if (result.text) lines.push("", result.text.trim());
	const images = result.images.map(({ data, mimeType }, index): ImageContent => {
		const preview = previews[index];
		return preview instanceof Uint8Array
			? { type: "image", data: preview.toBase64(), mimeType: "image/png" }
			: { type: "image", data, mimeType };
	});
	return {
		content: [{ type: "text", text: lines.join("\n") }, ...images],
		details: {
			provider: model.provider,
			model: ranModel,
			imageCount: result.images.length,
			imagePaths,
			responseText: result.text,
			usage: result.usage,
			...(adjustments.length > 0 && { adjustments }),
		},
	};
}

/** `model` with headers resolved through the registry at request time. */
function withRegistryHeaders(model: Model, registry: ModelRegistry): Model {
	return { ...model, resolveHeaders: (signal?: AbortSignal) => registry.resolveModelHeaders(model, signal) };
}

/** Generate or edit an image with the named model, or the first of the default candidates that delivers. */
export function generateImageMedia(
	params: ImageParams,
	ctx: MediaContext,
	signal: AbortSignal | undefined,
): Promise<ImageOutcome> {
	return untilAborted(signal, async () => {
		const format = normalizeImageFormat(params.output_format) ?? outputPathFormat(params.output_path);
		if (params.background === "transparent" && format === "jpeg") {
			throw new ToolError("JPEG cannot store a transparent background. Use PNG or WebP instead.");
		}
		const sessionId = ctx.sessionManager.getSessionId();
		const requestSignal = ptree.combineSignals(signal, IMAGE_TIMEOUT);
		const effectiveSettings = ctx.settings ?? settings;
		const registry = ctx.modelRegistry;
		const pool = roleCandidatePool("image", effectiveSettings, registry);
		let candidates: Model[];
		if (params.model) {
			const selected = resolveModelRoleValue(params.model, pool, { settings: effectiveSettings }).model;
			if (!selected) throw new Error(`Image model selector did not match an available image model: ${params.model}`);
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
			// The same OpenAI transports accept both background and quality.
			const supportsRenderOptions = canRequestImageBackground(model);
			if (params.background === "transparent" && !supportsRenderOptions) {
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
				for (const input of params.images ?? []) {
					inputImages.push(
						await resolveInputImage(input, ctx.sessionManager.getCwd(), ctx.fetch ?? fetch, requestSignal),
					);
				}
			}
			const request: ImageGenerationRequest = {
				prompt: assemblePrompt(params),
				inputImages,
				aspectRatio: params.aspect_ratio,
				imageSize: params.image_size,
				count: params.count ?? 1,
			};
			const adjustments: string[] = [];
			if (supportsRenderOptions) {
				request.background = params.background;
				request.quality = params.quality;
			} else {
				if (params.background) adjustments.push(`ignored background: not supported by ${label}`);
				if (params.quality) adjustments.push(`ignored quality: not supported by ${label}`);
			}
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
				return buildToolResult(model, result, params, ctx.sessionManager.getCwd(), format, adjustments);
			} catch (error) {
				// An unsettled job is billed: another candidate would pay for the image twice.
				if (error instanceof MediaJobUnsettledError) throw withJobFollowUp(error);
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
		const hint =
			params.background === "transparent" && params.hosted_image && !candidates.some(canRequestImageBackground)
				? " To cut out an existing picture, use `media.image.removeBg`."
				: "";
		throw new AggregateError(
			failures,
			`Image generation exhausted the resolved image chain${attempted ? `: ${attempted}` : ""}.${failed}${suffix}${hint}`,
		);
	});
}
