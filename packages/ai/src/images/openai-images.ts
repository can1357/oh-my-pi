import type { Model } from "@oh-my-pi/pi-catalog/types";
import { STENCIL_PROVIDER } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import * as AIError from "../error";
import { resolveXaiBaseUrl } from "../providers/xai-base-url";
import {
	decodeImageResponse,
	imageBaseUrl,
	postJson,
	postMultipart,
	resolveOpenAIImageSize,
	toDataUrl,
	validateImageInput,
} from "./shared";
import type { ImageGenerationOptions, ImageGenerationRequest, ImageGenerationResult } from "./types";

export const XAI_MAX_EDIT_IMAGES = 3;
export const STENCIL_MAX_EDIT_IMAGES = 5;

/** Id prefix of the models Stencil Cloud runs on fal. */
const STENCIL_FAL_PREFIX = "fal/";

/** Aspect ratios of the non-square sizes; a square reply would be stretched to them. */
const SIZE_ASPECT_RATIOS: Record<string, string> = { "1536x1024": "3:2", "1024x1536": "2:3" };

export function resolveXAIResolution(imageSize?: string): "1k" | "2k" {
	return !imageSize || imageSize === "1024x1024" ? "1k" : "2k";
}

export async function generateOpenAIImage(
	model: Model,
	request: ImageGenerationRequest,
	options: ImageGenerationOptions,
): Promise<ImageGenerationResult> {
	const fetchImpl = options.fetch ?? fetch;
	const size = resolveOpenAIImageSize(request.aspectRatio, request.imageSize);
	const count = request.count ?? 1;
	const wireModelId = model.requestModelId ?? model.id;
	// Hand-built image models (SDK callers, tests) may skip `buildModel` and carry no identity.
	const isGptImage = model.identity?.family === "gpt-image";
	const isXAI = model.provider === "xai" || model.provider === "xai-oauth";
	const isStencil = model.provider === STENCIL_PROVIDER;
	// Provider-specific body params (e.g. `watermark: false` for SenseNova) ride the
	// same `compat.extraBody` knob chat transports honor.
	// Hand-built models may carry no resolved compat.
	const extraBody = (model as Model<"openai-images">).compat?.extraBody;
	const sizeAspectRatio = isStencil && request.imageSize ? SIZE_ASPECT_RATIOS[request.imageSize] : undefined;
	const renderOptions: Record<string, string> = {};
	if (isGptImage && request.background) renderOptions.background = request.background;
	if (isGptImage && request.quality) renderOptions.quality = request.quality;
	const generationBody: Record<string, unknown> = {
		...(isStencil && model.id.startsWith(STENCIL_FAL_PREFIX)
			? {
					// Each fal model has its own controls, and Cloud refuses one the model lacks: send only the caller's.
					model: wireModelId,
					prompt: request.prompt,
					n: count,
					response_format: "b64_json",
					...(request.aspectRatio !== undefined && { aspect_ratio: request.aspectRatio }),
					...(request.imageSize !== undefined && { size: request.imageSize }),
				}
			: isXAI || isStencil
				? {
						model: wireModelId,
						prompt: request.prompt,
						aspect_ratio: request.aspectRatio ?? sizeAspectRatio ?? "1:1",
						resolution: resolveXAIResolution(request.imageSize),
						n: count,
						...(isGptImage ? {} : { response_format: "b64_json" }),
					}
				: {
						model: wireModelId,
						prompt: request.prompt,
						n: count,
						...(isGptImage ? {} : { response_format: "b64_json" }),
						...(size ? { size } : {}),
					}),
		...renderOptions,
		...extraBody,
	};
	const inputImages = request.inputImages ?? [];
	const maxEditImages = isXAI ? XAI_MAX_EDIT_IMAGES : isStencil ? STENCIL_MAX_EDIT_IMAGES : Infinity;
	if (inputImages.length > maxEditImages) {
		throw new AIError.ValidationError(
			`${model.provider} image edits accept up to ${maxEditImages} reference images; got ${inputImages.length}`,
		);
	}
	const baseUrl = imageBaseUrl(model);
	// xAI resolves the endpoint per bearer: XAI_BASE_URL never receives an xai-oauth OAuth access token.
	const endpoint = (path: string) =>
		isXAI
			? (bearer: string) => `${resolveXaiBaseUrl(model.provider, baseUrl, bearer) ?? baseUrl}${path}`
			: `${baseUrl}${path}`;
	let response: unknown;
	if (inputImages.length === 0) {
		response = await postJson({
			model,
			url: endpoint("/images/generations"),
			body: generationBody,
			apiKey: options.apiKey,
			fetch: fetchImpl,
			signal: options.signal,
			sessionId: options.sessionId,
		});
	} else {
		// Data URLs copy every multi-MB reference, so only the JSON routes build
		// them; OpenAI's multipart edit sends raw bytes and needs them only for
		// the 404 fallback.
		const buildEditBody = (): Record<string, unknown> => {
			if (!isXAI) {
				return { ...generationBody, images: inputImages.map(image => ({ image_url: toDataUrl(image) })) };
			}
			const references = inputImages.map(image => ({ type: "image_url", url: toDataUrl(image) }));
			return references.length === 1
				? { ...generationBody, image: references[0] }
				: { ...generationBody, images: references };
		};
		let editBody: Record<string, unknown> | undefined;
		try {
			if (model.provider === "openai") {
				const form = new FormData();
				form.set("model", wireModelId);
				form.set("prompt", request.prompt);
				form.set("n", String(count));
				if (!isGptImage) form.set("response_format", "b64_json");
				if (size) form.set("size", size);
				for (const [key, value] of Object.entries(renderOptions)) form.set(key, value);
				// Multipart carries scalars only; nested values stay on the JSON routes.
				for (const [key, value] of Object.entries(extraBody ?? {})) {
					if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
						form.set(key, String(value));
					}
				}
				// 重复的标量 `image` 字段会被判为 `duplicate_parameter`；多图须使用官方 SDK
				// 同款的 `image[]` 数组语法。单图保留标量字段，兼容只接受 `image` 的端点。
				const imageField = inputImages.length === 1 ? "image" : "image[]";
				for (const image of inputImages) {
					validateImageInput(image);
					form.append(
						imageField,
						new File([Buffer.from(image.data, "base64")], "image", { type: image.mimeType }),
					);
				}
				response = await postMultipart({
					model,
					url: endpoint("/images/edits"),
					body: form,
					apiKey: options.apiKey,
					fetch: fetchImpl,
					signal: options.signal,
				});
			} else {
				editBody = buildEditBody();
				response = await postJson({
					model,
					url: endpoint("/images/edits"),
					body: editBody,
					apiKey: options.apiKey,
					fetch: fetchImpl,
					signal: options.signal,
					sessionId: options.sessionId,
				});
			}
		} catch (error) {
			if (!(error instanceof AIError.ProviderHttpError) || error.status !== 404) throw error;
			response = await postJson({
				model,
				url: endpoint("/images/generations"),
				body: editBody ?? buildEditBody(),
				apiKey: options.apiKey,
				fetch: fetchImpl,
				signal: options.signal,
				sessionId: options.sessionId,
			});
		}
	}
	return decodeImageResponse(response, fetchImpl, options.signal);
}
