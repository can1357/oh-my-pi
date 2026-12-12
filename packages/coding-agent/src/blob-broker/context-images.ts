/**
 * Pure context walkers for URL-mirrored images: decide which models may
 * receive image URLs, attach broker URLs to outgoing image blocks, and strip
 * them again when a provider rejects the request.
 *
 * All functions are structural and allocation-shy: untouched messages and
 * content arrays keep their identity so provider-side caches keyed on block
 * identity (e.g. Anthropic's resize memo) stay warm.
 */

import type { Context, ImageContent, MediaContent, Message, Model, UserContentBlock } from "@oh-my-pi/pi-ai";
import { isUnresolvedBlobRef } from "@oh-my-pi/pi-ai/utils/blob-ref";
import { rejectsRemoteImageUrls } from "@oh-my-pi/pi-catalog/compat/remote-image-urls";

/** Responses/Chat APIs whose `image_url` accepts arbitrary https URLs. */
const URL_CAPABLE_OPENAI_APIS: Record<string, true> = {
	"openai-responses": true,
	"openai-codex-responses": true,
	"azure-openai-responses": true,
	"openai-completions": true,
	openrouter: true,
};

/**
 * Whether this model's provider fetches https image URLs server-side.
 *
 * Gated by API shape plus provider where the API is shared with backends that
 * cannot fetch (Bedrock never reaches out; the public generativelanguage API
 * restricts `fileUri` to Files API uploads). A wrong positive costs one failed
 * request — the stream fallback retries inline and quarantines the provider.
 */
export function supportsRemoteImageUrls(model: Model): boolean {
	if (!model.input.includes("image")) return false;
	// Hosts that 400 on remote URLs and want inline data URLs (KDL `remote-image-urls #false`),
	// e.g. Moonshot/Kimi, whose catalog api would otherwise pass the shape check below.
	if (rejectsRemoteImageUrls(model)) return false;
	if (URL_CAPABLE_OPENAI_APIS[model.api]) return true;
	if (model.api === "anthropic-messages") return model.provider === "anthropic";
	// Vertex documents public https URLs for Gemini fileData.
	return model.api === "google-vertex";
}

type ImageBearingMessage = Extract<Message, { role: "user" | "developer" | "toolResult" }>;

function isImageBearing(message: Message): message is ImageBearingMessage {
	return message.role === "user" || message.role === "developer" || message.role === "toolResult";
}

/** Maps every image block of the image-bearing messages, keeping untouched messages and arrays by identity. */
export function mapContextImages(context: Context, mapBlock: (block: ImageContent) => ImageContent): Context {
	return mapContextMedia(context, block => (block.type === "image" ? mapBlock(block) : block));
}

/** Maps every image, audio, and inline video block, keeping untouched messages and arrays by identity. */
export function mapContextMedia(context: Context, mapBlock: (block: MediaContent) => UserContentBlock): Context {
	let messagesChanged = false;
	const messages = context.messages.map(message => {
		if (!isImageBearing(message) || !Array.isArray(message.content)) return message;
		let contentChanged = false;
		const content = message.content.map((block): UserContentBlock => {
			if (block.type !== "image" && block.type !== "audio" && block.type !== "video_data") return block;
			const next = mapBlock(block);
			if (next !== block) contentChanged = true;
			return next;
		});
		if (!contentChanged) return message;
		messagesChanged = true;
		return { ...message, content } as Message;
	});
	return messagesChanged ? { ...context, messages } : context;
}

/**
 * Attach a broker URL to every image block lacking one. `urlFor` resolves a
 * block (by identity) to its stable URL, or `undefined` to leave it inline.
 */
export function decorateContextImages(context: Context, urlFor: (block: ImageContent) => string | undefined): Context {
	return mapContextMedia(context, block => {
		if (block.type !== "image" || block.url || block.providerFile) return block;
		const url = urlFor(block);
		return url ? { ...block, url } : block;
	});
}

/** Attach provider-native file references without disturbing independent URL mirrors. */
export function decorateContextProviderFiles(
	context: Context,
	referenceFor: (block: MediaContent) => MediaContent["providerFile"] | undefined,
): Context {
	return mapContextMedia(context, block => {
		if (block.url) return block;
		const providerFile = referenceFor(block);
		if (!providerFile || providerFile === block.providerFile) return block;
		return { ...block, providerFile };
	});
}

/** True when any user/developer/toolResult message carries an image block. */
export function contextHasImages(context: Context): boolean {
	return someContextMedia(context, block => block.type === "image");
}

/**
 * Strip `providerFile` references from media blocks that still hold their bytes, without touching URL mirrors,
 * restoring inline bytes when falling back from rejected provider files without URL backends.
 */
export function inlineProviderFileBlocks(context: Context): Context {
	return mapContextMedia(context, block => {
		if (!block.providerFile || !block.data || isUnresolvedBlobRef(block.data)) return block;
		const { providerFile: _providerFile, ...rest } = block;
		return rest;
	});
}

/**
 * Rewrite a decorated context back to pure inline base64 for a provider
 * retry: URLs on images are dropped, and URL-only placeholder blocks (lazy
 * frames with empty `data`) are filled through `resolveData`. External `url`
 * properties on audio/video blocks without `providerFile` stay untouched.
 * A placeholder whose bytes cannot be produced becomes a text note rather than
 * an empty image the provider would reject.
 */
export async function inlineContextImages(
	context: Context,
	resolveData: (block: MediaContent) => Promise<string | null>,
): Promise<Context> {
	let messagesChanged = false;
	const messages = await Promise.all(
		context.messages.map(async message => {
			if (!isImageBearing(message) || !Array.isArray(message.content)) return message;
			let contentChanged = false;
			const content = await Promise.all(
				message.content.map(async (block): Promise<UserContentBlock> => {
					if (block.type === "text" || block.type === "video") return block;
					if (block.type !== "image" && !block.providerFile) return block;
					if (block.type === "image" && !block.url && !block.providerFile) return block;
					contentChanged = true;
					if (block.type !== "image") {
						const { providerFile: _providerFile, ...rest } = block;
						return rest;
					}
					const { url: _url, providerFile: _providerFile, ...rest } = block;
					if (rest.data.length > 0) return rest;
					const data = await resolveData(block);
					if (data) return { ...rest, data };
					return { type: "text", text: "[image unavailable: render source expired]" };
				}),
			);
			if (!contentChanged) return message;
			messagesChanged = true;
			return { ...message, content } as Message;
		}),
	);
	return messagesChanged ? { ...context, messages } : context;
}

/** True when any outgoing media block carries a provider-native reference. */
export function contextHasProviderFiles(context: Context): boolean {
	return someContextMedia(context, block => block.providerFile !== undefined);
}

/** True when any outgoing image block carries a URL mirror. */
export function contextHasImageUrls(context: Context): boolean {
	return someContextMedia(context, block => block.type === "image" && block.url !== undefined);
}

/** True when an image/audio/video_data block of any user/developer/toolResult message satisfies `matches`. */
function someContextMedia(context: Context, matches: (block: MediaContent) => boolean): boolean {
	return context.messages.some(
		message =>
			isImageBearing(message) &&
			Array.isArray(message.content) &&
			message.content.some(
				block =>
					(block.type === "image" || block.type === "audio" || block.type === "video_data") && matches(block),
			),
	);
}
