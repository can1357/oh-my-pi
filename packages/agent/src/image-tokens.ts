import type { ImageContent } from "@oh-my-pi/pi-ai";
import {
	type ImageSize,
	type ImageTokenization,
	imageTokens,
	resolveImageTokenization,
} from "@oh-my-pi/pi-catalog/compat/image-tokenization";
import { parseBase64ImageMetadata } from "@oh-my-pi/pi-utils";

/**
 * Dimension-based image token estimates shared by the local context counter
 * ({@link Tokenizer.countMessage}) and the native remote-compaction fit probe.
 * Both sides must price the same image the same way: when they disagreed
 * (1.2k flat locally vs a 12k flat worst case remotely) an image-heavy session
 * stayed under the local compaction trigger yet was refused as over-window by
 * the remote probe. Both price with the reading model's catalog image rule
 * ({@link Tokenizer.imageTokens}); a reader without one falls back to the
 * OpenAI Responses wire's rule (GPT-5.5's 32px patches, a per-detail pixel
 * limit and patch budget, x1.2 multiplier).
 */

/** OpenAI image `detail` values; `undefined` means the provider default (`auto`). */
export type ImageDetail = ImageContent["detail"];

export type { ImageSize };

let wireRule: ImageTokenization | undefined;

/** The OpenAI Responses wire's image rule, resolved from the catalog once. */
function openAiWireRule(): ImageTokenization {
	if (wireRule) return wireRule;
	const rule = resolveImageTokenization({ api: "openai-responses" });
	if (!rule) throw new Error("The catalog has no image-tokenization rule for the openai-responses wire");
	wireRule = rule;
	return rule;
}

/**
 * Estimated input tokens for one image under `rule`, the OpenAI Responses
 * wire's by default. Undecodable data, remote URLs, and provider file IDs
 * use the rule's estimate for unknown dimensions.
 */
export function estimateImageTokens(
	size: ImageSize | null | undefined,
	detail?: ImageDetail,
	rule: ImageTokenization = openAiWireRule(),
): number {
	return imageTokens(rule, size && size.width > 0 && size.height > 0 ? size : null, detail);
}

/** Pixel size read from the header of base64-encoded image data, or null. */
export function base64ImageSize(base64: string): ImageSize | null {
	if (base64.length === 0) return null;
	const metadata = parseBase64ImageMetadata(base64);
	if (!metadata?.width || !metadata.height) return null;
	return { width: metadata.width, height: metadata.height };
}

/** Pixel size of a `data:<mime>;base64,` URL, or null for any other URL. */
export function dataUrlImageSize(url: string): ImageSize | null {
	if (!url.startsWith("data:")) return null;
	const comma = url.indexOf(",");
	if (comma < 0 || !url.slice(0, comma).endsWith(";base64")) return null;
	return base64ImageSize(url.slice(comma + 1));
}
