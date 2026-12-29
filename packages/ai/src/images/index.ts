import { type Api, IMAGE_GENERATION_APIS, type ImageGenerationApi, type Model } from "@oh-my-pi/pi-catalog/types";
import { parseImageMetadata } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import { getProviderHooks } from "../provider-hooks";
import { assertProviderEnabled } from "../registry/oauth";
import { generateAntigravityCliImage } from "./antigravity-cli";
import { generateGoogleImage } from "./google-generative-ai";
import { generateOpenAIImage } from "./openai-images";
import { generateHostedImage } from "./openai-hosted";
import { generateOpenRouterImage } from "./openrouter-images";
import type { ImageGenerationOptions, ImageGenerationRequest, ImageGenerationResult } from "./types";

export * from "./antigravity-cli";
export * from "./google-generative-ai";
export * from "./openai-hosted";
export * from "./openai-images";
export * from "./openrouter-images";
export * from "./types";

export type { ImageGenerationApi } from "@oh-my-pi/pi-catalog/types";

/** Whether a catalog API generates images through one of the pi-ai image clients. */
export function isImageGenerationApi(api: Api): api is ImageGenerationApi {
	return (IMAGE_GENERATION_APIS as readonly Api[]).includes(api);
}

function imageMegapixels(image: { data: string; size?: string }): number | undefined {
	const size = /^(\d+)x(\d+)$/.exec(image.size ?? "");
	if (size) return (Number(size[1]) * Number(size[2])) / 1_000_000;
	const metadata = parseImageMetadata(Buffer.from(image.data.slice(0, 256 * 1024), "base64"));
	if (metadata?.width && metadata?.height) return (metadata.width * metadata.height) / 1_000_000;
	return undefined;
}

/** Generate (or edit, when `request.inputImages` is set) images through the provider's hook, else the transport selected by the model's `api`. */
export async function generateImage(
	model: Model<Api>,
	request: ImageGenerationRequest,
	options: ImageGenerationOptions,
): Promise<ImageGenerationResult> {
	// A provider turned off in its auth rules is never called, even with a key passed in directly.
	assertProviderEnabled(model.provider);
	const hooks = getProviderHooks(model.provider);
	const result = hooks?.generateImage
		? await hooks.generateImage(model, request, options)
		: await generateImageWithApi(model, request, options);
	// Providers that bill per image may omit a monetary cost; estimate it from the catalog charge.
	const imageCost = model.cost.image;
	if (imageCost && result.usage.costMissing) {
		const unit = imageCost.unit ?? "image";
		const outputUnits =
			unit === "request"
				? result.images.length > 0
					? 1
					: 0
				: result.images.reduce(
						(total, image) => total + (unit === "megapixel" ? (imageMegapixels(image) ?? 0) : 1),
						0,
					);
		const inputUnits =
			unit === "request"
				? request.inputImages?.length
					? 1
					: 0
				: (request.inputImages ?? []).reduce(
						(total, image) => total + (unit === "megapixel" ? (imageMegapixels(image) ?? 0) : 1),
						0,
					);
		const output = (imageCost.output ?? 0) * outputUnits;
		const input = (imageCost.input ?? 0) * inputUnits;
		if (output > 0 || input > 0) {
			result.usage.cost.input += input;
			result.usage.cost.output += output;
			result.usage.cost.total += input + output;
			delete result.usage.costMissing;
		}
	}
	return result;
}

async function generateImageWithApi(
	model: Model<Api>,
	request: ImageGenerationRequest,
	options: ImageGenerationOptions,
): Promise<ImageGenerationResult> {
	switch (model.api) {
		case "openai-images":
			return generateOpenAIImage(model, request, options);
		case "openrouter-images":
			return generateOpenRouterImage(model, request, options);
		case "google-generative-ai":
			return generateGoogleImage(model, request, options);
		case "openai-responses":
		case "openai-codex-responses":
			return generateHostedImage(model, request, options);
		case "antigravity-acp":
			return generateAntigravityCliImage(model, request, options);
		default:
			throw new AIError.ValidationError(`Image generation does not support model API ${model.api}`);
	}
}
