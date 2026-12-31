import { type Api, IMAGE_GENERATION_APIS, type ImageGenerationApi, type Model } from "@oh-my-pi/pi-catalog/types";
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

/**
 * Whether the model's transport passes a requested background on. The others have no such option and would
 * return an opaque image without an error.
 */
export function canRequestImageBackground(model: Model<Api>): boolean {
	if (getProviderHooks(model.provider)?.generateImage) return false;
	return (
		model.api === "openai-responses" ||
		model.api === "openai-codex-responses" ||
		(model.api === "openai-images" && model.identity?.family === "gpt-image")
	);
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
	if (hooks?.generateImage) return hooks.generateImage(model, request, options);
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
