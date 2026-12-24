import type {
	Context,
	DeveloperMessage,
	ImageContent,
	Message,
	Model,
	ProviderPayload,
	TextContent,
	ToolResultMessage,
	ToolResultProviderMetadata,
	UserContentBlock,
	UserMessage,
} from "@oh-my-pi/pi-ai";
import { reachesBudgetedHost } from "@oh-my-pi/pi-ai";
import { formatProviderImageOmission, PROVIDER_IMAGE_OMISSION_TEXT } from "@oh-my-pi/pi-ai/images/shared";
import { decodeDataUri } from "@oh-my-pi/pi-ai/providers/openai-data-uri";
import { sendsAudioInputOnWire, sendsVideoInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { resolveInlineImageByteBudget, resolveRequestBodyByteLimit } from "@oh-my-pi/pi-catalog/compat/request-size";
import { isRecord } from "@oh-my-pi/pi-utils";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { isUnresolvedBlobRef } from "@oh-my-pi/pi-ai/utils/blob-ref";
import { capFrameDataBytes, frameDataBytesBudget, providerImageBudget } from "@oh-my-pi/snapcompact";
import { supportsRemoteImageUrls } from "../blob-broker/context-images";
import { declaredTools } from "../utils/tool-declarations";
import { imageDecodeFailureReason } from "../utils/image-input";
import { inlineMediaBudgetForModel, omittedInlineMedia } from "../utils/video";

const IMAGE_OMISSION: TextContent = {
	type: "text",
	text: PROVIDER_IMAGE_OMISSION_TEXT,
};

/** Says `count` images were dropped from a message that keeps other content. */
function omittedImages(count: number): TextContent {
	return { type: "text", text: formatProviderImageOmission(count) };
}

/**
 * Body bytes added after the clamp sees the context: injected reminders, the provider's own system prompt, and
 * request fields (model, limits, thinking, stream). Reserved before protecting images against a body limit.
 */
const REQUEST_ENVELOPE_BYTES = 64_000;

/**
 * Images the clamp below is actually able to remove, and therefore the only
 * ones worth charging against the provider budget.
 *
 * Assistant turns are excluded on purpose. An assistant `ImageContent` is a
 * model OUTPUT (the Responses image-generation tool appends one per
 * `image_generation_call`), and no serializer sends it back as an input image:
 * `convertResponsesAssistantMessage` skips every block that is not text,
 * thinking, or a tool call, and the Anthropic replay branch has no `image`
 * arm at all. So an assistant image never occupies an input-image slot, and
 * counting it inflates the drop budget until the clamp starts evicting user
 * and tool-result images the provider was perfectly happy to accept.
 *
 * A computer result on a route that sends its metadata screenshot counts as
 * that one image, whatever its content holds ({@link sentScreenshotBytes}).
 */
function countImages(context: Context, metadataWire: boolean): number {
	let count = 0;
	for (const message of context.messages) {
		if (message.role === "assistant") continue;
		if (sentScreenshotBytes(message, metadataWire) !== undefined) {
			count++;
			continue;
		}
		if (!Array.isArray(message.content)) continue;
		for (const part of message.content) {
			if (part.type === "image") count++;
		}
	}
	return count;
}

function inlineImageBytes(image: ImageContent, model: Model): number {
	// Match the reference/inline decision shared with the outbound image guard.
	if (!sendsInlineImageBytes(image, model)) return 0;
	return image.data.length; // Base64 is ASCII, so character count equals JSON byte count.
}

/**
 * Whether `model`'s request sends a computer result's `providerMetadata.screenshot` in place of its content image.
 * The Responses wire does (`appendResponsesToolResultMessages`: a `computer_call_output`, or an assistant note quoting
 * it on a model without native computer use), except Codex without native computer use, which unrolls the result to its
 * content. Every other wire sends only the content.
 */
function sendsComputerScreenshotMetadata(model: Model): boolean {
	switch (model.api) {
		case "openai-responses":
		case "azure-openai-responses":
			return true;
		case "openai-codex-responses":
			return model.supportsComputerUse === true;
		default:
			return false;
	}
}

/**
 * Inline bytes of a computer result's `providerMetadata.screenshot` on a route that sends it in place of the result's
 * content ({@link sendsComputerScreenshotMetadata}), or `undefined` where the route sends the content. On such a route
 * the result's content images never travel, and a `file_id` screenshot costs nothing.
 */
function sentScreenshotBytes(message: Message, metadataWire: boolean): number | undefined {
	if (!metadataWire || message.role !== "toolResult" || message.providerMetadata?.type !== "computer")
		return undefined;
	const imageUrl = message.providerMetadata.screenshot.image_url;
	return imageUrl?.slice(0, 5).toLowerCase() === "data:" ? imageUrl.length : 0;
}

/** Inline image bytes a user, developer or tool-result message puts on the wire. */
function sentImageBytes(message: Message, model: Model, metadataWire: boolean): number {
	const screenshot = sentScreenshotBytes(message, metadataWire);
	if (screenshot !== undefined) return screenshot;
	if (!Array.isArray(message.content)) return 0;
	let bytes = 0;
	for (const part of message.content) {
		if (part.type === "image") bytes += inlineImageBytes(part, model);
	}
	return bytes;
}

/**
 * Images the provider-image clamps evicted for one model, valid while that model's provider prefix stays warm.
 *
 * A stateless clamp recomputes its drops per request, so a request with fewer images (a pruned result, a removed
 * attachment) brings an evicted image back and rewrites the cached prefix from there. Passing {@link for}'s set to
 * {@link clampProviderContextImages} and {@link clampProviderContextImageBytes} keeps every evicted image evicted until
 * the epoch moves (compaction, a forced head event, another sanctioned prefix rewrite). Memory is per model: epochs
 * are, and a switch back to a still-warm model must resend what its cache holds.
 */
export class ImageEvictionMemory {
	readonly #scopes = new Map<string, { epoch: number; evicted: Set<string> }>();

	/**
	 * The evicted image keys of `model` for `epoch`, to pass to both clamps of one request. A moved epoch forgets the
	 * previous evictions; the clamps prune keys whose message left the context.
	 */
	for(model: Pick<Model, "provider" | "id">, epoch: number): Set<string> {
		const id = `${model.provider}/${model.id}`;
		const scope = this.#scopes.get(id);
		if (scope?.epoch === epoch) return scope.evicted;
		const evicted = new Set<string>();
		this.#scopes.set(id, { epoch, evicted });
		return evicted;
	}
}

/** Where an image's eviction key starts: the message's stable identity across requests. */
function evictionMessageKey(message: Message): string | undefined {
	switch (message.role) {
		case "toolResult":
			return `toolResult:${message.toolCallId}`;
		case "user":
		case "developer":
			return `${message.role}:${message.timestamp}`;
		default:
			return undefined;
	}
}

/** An image block's memoized content digest: converted history keeps its blocks across requests. */
const kImageDigest = Symbol("providerImageBudget.imageDigest");

interface DigestedImage extends ImageContent {
	[kImageDigest]?: { data: string; url: string | undefined; digest: string };
}

/** Digest of an image's bytes (a URL-only block's URL), memoized on the block. */
function imageDigest(part: DigestedImage): string {
	const memo = part[kImageDigest];
	if (memo && memo.data === part.data && memo.url === part.url) return memo.digest;
	const digest = Bun.hash(part.data.length > 0 ? part.data : (part.url ?? "")).toString(36);
	// Non-enumerable: copies, comparisons and serializers never see the memo.
	Object.defineProperty(part, kImageDigest, {
		value: { data: part.data, url: part.url, digest },
		writable: true,
		configurable: true,
	});
	return digest;
}

/** The message key a keyed clamp files a message's images under, or `undefined` for an unkeyed clamp. */
function imageScope(message: Message, state: ImageBudgetState): string | undefined {
	return state.evicted ? evictionMessageKey(message) : undefined;
}

/**
 * An image's eviction key: `<message key>#<content digest>`. Content, not block position: the transforms between the
 * count and byte clamps (resize, unreadable drops, URL decoration) rebuild messages and move blocks, and a re-encoded
 * image is a different image to the byte clamp.
 */
function contentImageKey(scope: string, part: ImageContent): string {
	return `${scope}#${imageDigest(part)}`;
}

/** A computer result whose route sends its metadata screenshot is one image. */
function screenshotImageKey(scope: string): string {
	return `${scope}#screenshot`;
}

/**
 * Forgets keys whose message left `context`, then drops the images `evicted` still holds, with the usual omission
 * notes. Pruning goes by message, not block: a later clamp of the same request no longer sees the images an earlier one
 * dropped.
 */
function dropEvictedImages(context: Context, model: Model, metadataWire: boolean, evicted: Set<string>): Context {
	if (evicted.size === 0) return context;
	const present = new Set<string>();
	let anyEvicted = false;
	for (const message of context.messages) {
		const key = evictionMessageKey(message);
		if (key === undefined) continue;
		present.add(key);
		if (anyEvicted) continue;
		if (sentScreenshotBytes(message, metadataWire) !== undefined) {
			anyEvicted = evicted.has(screenshotImageKey(key));
		} else if (Array.isArray(message.content)) {
			anyEvicted = message.content.some(part => part.type === "image" && evicted.has(contentImageKey(key, part)));
		}
	}
	for (const key of evicted) {
		if (!present.has(key.slice(0, key.lastIndexOf("#")))) evicted.delete(key);
	}
	if (!anyEvicted) return context;
	return clampImages(context, {
		remainingDrops: 0,
		inlineBytes: 0,
		byteBudget: Number.POSITIVE_INFINITY,
		model,
		metadataWire,
		evicted,
	});
}

interface ImageBudgetState {
	remainingDrops: number;
	inlineBytes: number;
	byteBudget: number;
	model: Model;
	/** {@link sendsComputerScreenshotMetadata} for `model`. */
	metadataWire: boolean;
	/** Messages whose images the byte clamp must not evict. */
	kept?: ReadonlySet<Message>;
	/** Where set, accrues the text bytes evicted computer screenshots send instead ({@link clampToolResultMessage}). */
	fallbackTextBytes?: number;
	/** Image keys always dropped; every image this clamp drops joins them ({@link ImageEvictionMemory}). */
	evicted?: Set<string>;
}

function needsImageDrop(state: ImageBudgetState): boolean {
	return state.remainingDrops > 0 || state.inlineBytes > state.byteBudget;
}

/** Whether a message may need rewriting: new drops are due, or remembered evictions may apply to it. */
function mayClamp(state: ImageBudgetState): boolean {
	return needsImageDrop(state) || (state.evicted !== undefined && state.evicted.size > 0);
}

function clampContent(
	content: readonly UserContentBlock[],
	state: ImageBudgetState,
	scope: string | undefined,
): UserContentBlock[] | undefined {
	let clamped: UserContentBlock[] | undefined;
	let dropped = 0;
	for (let index = 0; index < content.length; index++) {
		const part = content[index];
		if (part.type === "image") {
			const key = scope === undefined ? undefined : contentImageKey(scope, part);
			if (key !== undefined && state.evicted?.has(key)) {
				clamped ??= content.slice(0, index);
				dropped++;
				continue;
			}
			if (needsImageDrop(state)) {
				const bytes = state.byteBudget === Number.POSITIVE_INFINITY ? 0 : inlineImageBytes(part, state.model);
				if (state.remainingDrops > 0 || (state.inlineBytes > state.byteBudget && bytes > 0)) {
					clamped ??= content.slice(0, index);
					if (state.remainingDrops > 0) state.remainingDrops--;
					state.inlineBytes -= bytes;
					dropped++;
					if (key !== undefined) state.evicted?.add(key);
					continue;
				}
			}
		}
		clamped?.push(part);
	}
	if (!clamped) return undefined;
	// An image-only message would otherwise go out empty; converters skip
	// zero-block messages, silently losing the turn (e.g. an oversized pasted image).
	if (clamped.length === 0) return [IMAGE_OMISSION];
	// Kept text must not read as the whole result: say images were there.
	clamped.push(omittedImages(dropped));
	return clamped;
}

function clampUserMessage(message: UserMessage, state: ImageBudgetState): UserMessage {
	if (!Array.isArray(message.content) || !mayClamp(state)) return message;
	const content = clampContent(message.content, state, imageScope(message, state));
	return content ? { ...message, content, providerPayload: undefined } : message;
}

function clampDeveloperMessage(message: DeveloperMessage, state: ImageBudgetState): DeveloperMessage {
	if (!Array.isArray(message.content) || !mayClamp(state)) return message;
	const content = clampContent(message.content, state, imageScope(message, state));
	return content ? { ...message, content, providerPayload: undefined } : message;
}

/**
 * Most characters of an evicted computer result's text a metadata-screenshot route sends: without its screenshot the
 * Responses wire folds the result into a note truncated to this length (`appendResponsesToolResultMessages`,
 * `repairOrphanResponsesToolOutputs` in openai-shared.ts).
 */
const COMPUTER_FALLBACK_TEXT_CHARS = 16_000;

/**
 * Where the route sends a computer result's metadata screenshot, the result is that one image, never its content:
 * evicting it drops the metadata (and the unsent content images), and the result goes out as its remaining text led by
 * the omission note, as for an unreadable screenshot in {@link dropUnreadableContextImages}; the bytes of that newly
 * sent text accrue to `state.fallbackTextBytes`. Elsewhere the content is what is sent and clamped, and the unsent
 * metadata stays.
 */
function clampToolResultMessage(message: ToolResultMessage, state: ImageBudgetState): ToolResultMessage {
	if (!mayClamp(state)) return message;
	const scope = imageScope(message, state);
	const screenshot = sentScreenshotBytes(message, state.metadataWire);
	if (screenshot === undefined) {
		const content = clampContent(message.content, state, scope);
		return content ? { ...message, content } : message;
	}
	const key = scope === undefined ? undefined : screenshotImageKey(scope);
	if (key === undefined || !state.evicted?.has(key)) {
		const bytes = state.byteBudget === Number.POSITIVE_INFINITY ? 0 : screenshot;
		if (state.remainingDrops <= 0 && !(state.inlineBytes > state.byteBudget && bytes > 0)) return message;
		if (state.remainingDrops > 0) state.remainingDrops--;
		state.inlineBytes -= bytes;
		if (key !== undefined) state.evicted?.add(key);
	}
	const text = message.content.filter(part => part.type === "text");
	// The note leads: the route sends this text truncated from the end.
	const content = text.length > 0 ? [omittedImages(1), ...text] : [IMAGE_OMISSION];
	if (state.fallbackTextBytes !== undefined) {
		const sent = content
			.map(part => part.text)
			.join("\n")
			.slice(0, COMPUTER_FALLBACK_TEXT_CHARS);
		// The note's prefix, call id and truncation marker.
		state.fallbackTextBytes += Buffer.byteLength(JSON.stringify(sent)) + 256;
	}
	return { ...message, content, providerMetadata: undefined };
}

function clampImages(context: Context, state: ImageBudgetState): Context {
	const messages = context.messages.map(message => {
		if (state.kept?.has(message)) return message;
		switch (message.role) {
			case "user":
				return clampUserMessage(message, state);
			case "developer":
				return clampDeveloperMessage(message, state);
			case "toolResult":
				return clampToolResultMessage(message, state);
			case "assistant":
				return message;
		}
		return message;
	});
	return { ...context, messages };
}

/** Default {@link steppedExcess} step: a quarter of the budget (`images.evictionStep`). */
export const DEFAULT_EVICTION_STEP_PERCENT = 25;

/**
 * How much to evict for an `excess` over `budget`: rounded up to steps of `stepPercent` of the
 * budget. The clamps drop the oldest images, so while new images add less than a step the same
 * prefix stays dropped and every request extends the previous one; the sent prefix moves once per
 * step instead of once per image. `0` evicts exactly the excess.
 */
export function steppedExcess(excess: number, budget: number, stepPercent = DEFAULT_EVICTION_STEP_PERCENT): number {
	const step = Math.max(1, Math.floor((budget * Math.max(0, stepPercent)) / 100));
	return Math.ceil(excess / step) * step;
}

/**
 * Drops oldest transient image blocks so outgoing vision requests fit the active provider's image cap,
 * evicting in {@link steppedExcess} steps.
 *
 * {@link countImages} counts exactly the roles {@link clampImages} can drop, so the
 * budget is always fully spendable and the clamp never evicts an input image
 * on behalf of a model output.
 *
 * With `evicted` ({@link ImageEvictionMemory.for}), images it holds are always dropped, the steps are counted over the
 * rest, and every newly dropped image joins it: fewer images never bring an evicted one back.
 */
export function clampProviderContextImages(
	context: Context,
	model: Model,
	evictionStepPercent = DEFAULT_EVICTION_STEP_PERCENT,
	evicted?: Set<string>,
): Context {
	if (!model.input.includes("image")) return context;
	const metadataWire = sendsComputerScreenshotMetadata(model);
	const base = evicted ? dropEvictedImages(context, model, metadataWire, evicted) : context;
	const totalImages = countImages(base, metadataWire);
	const budget = providerImageBudget(model);
	if (totalImages <= budget) return base;
	const remainingDrops = Math.min(totalImages, steppedExcess(totalImages - budget, budget, evictionStepPercent));
	return clampImages(base, {
		remainingDrops,
		inlineBytes: 0,
		byteBudget: Number.POSITIVE_INFINITY,
		model,
		metadataWire,
		evicted,
	});
}

/**
 * Messages whose inline images a host with a `request-body-byte-limit` keeps past the byte budget: the newest user
 * message (summary archives excluded) and the newest tool result carrying inline image bytes, newest first, each only
 * while the kept images still fit `imageRoom`, the limit less the request's other serialized bytes. The clamp evicts
 * everything else oldest-first, as on other hosts.
 */
function newestImageMessages(
	context: Context,
	model: Model,
	metadataWire: boolean,
	imageRoom: number | undefined,
): Set<Message> {
	const kept = new Set<Message>();
	if (imageRoom === undefined || imageRoom <= 0) return kept;
	let user: Message | undefined;
	let toolResult: Message | undefined;
	let bytes = 0;
	for (let index = context.messages.length - 1; index >= 0 && !(user && toolResult); index--) {
		const message = context.messages[index];
		if (!Array.isArray(message.content)) continue;
		const isUser = !user && message.role === "user" && message.historyRewriteAt === undefined;
		if (!isUser && (toolResult || message.role !== "toolResult")) continue;
		const messageBytes = sentImageBytes(message, model, metadataWire);
		if (isUser) user = message;
		else if (messageBytes > 0) toolResult = message;
		else continue;
		if (messageBytes === 0 || bytes + messageBytes > imageRoom) continue;
		bytes += messageBytes;
		kept.add(message);
	}
	return kept;
}

/**
 * `content` as measured for the request bytes around its images: each image's base64 emptied and, where
 * `stringArguments` (the Responses and Chat Completions wires), each tool call's arguments as the JSON string that
 * wire sends, whose quotes and backslashes the body escapes again. The Anthropic and Gemini wires send an object.
 */
function measuredContent(
	content: ReadonlyArray<{ type: string; data?: string; arguments?: unknown }>,
	stringArguments: boolean,
): ReadonlyArray<{ type: string; data?: string; arguments?: unknown }> {
	if (!content.some(part => part.type === "image" || (stringArguments && part.type === "toolCall"))) return content;
	return content.map(part => {
		if (part.type === "image") return { ...part, data: "" };
		if (stringArguments && part.type === "toolCall" && "arguments" in part)
			return { ...part, arguments: JSON.stringify(part.arguments) };
		return part;
	});
}

/**
 * UTF-8 bytes `context` puts in the request body around its inline images. Text, tools and the system prompt ride in
 * the same body as the images; they are measured with every image's base64 emptied, so the cost follows the text
 * rather than the images. Never sent: tool-result `details` (UI-only), another provider's native payload (assistant
 * turns, compaction summaries), an assistant's Responses or Cursor history from another model, which those wires
 * replay only on the model that produced it, and inactive tool definitions anywhere but the Anthropic wire, the only
 * one that re-declares them. A same-model Responses turn goes out as its native content or as its rebuilt content,
 * never both: the larger is charged. A computer result carries its screenshot twice and sends one copy
 * (sentScreenshotBytes); where that is the metadata copy, none of its content is sent.
 */
function otherRequestBytes(context: Context, model: Model, metadataWire: boolean): number {
	const stringArguments =
		model.api === "openai-responses" ||
		model.api === "azure-openai-responses" ||
		model.api === "openai-codex-responses" ||
		model.api === "openai-completions";
	const messages = context.messages.map(message => {
		if (message.role === "toolResult") {
			const metadata = message.providerMetadata;
			if (metadata?.type !== "computer" || sentScreenshotBytes(message, metadataWire) === undefined) {
				return {
					...message,
					content: measuredContent(message.content, stringArguments),
					details: undefined,
					providerMetadata: undefined,
				};
			}
			const screenshot =
				metadata.screenshot.image_url === undefined
					? metadata.screenshot
					: { ...metadata.screenshot, image_url: "" };
			return { ...message, details: undefined, content: [], providerMetadata: { ...metadata, screenshot } };
		}
		const content = Array.isArray(message.content)
			? measuredContent(message.content, stringArguments)
			: message.content;
		const payload = message.providerPayload;
		if (!payload) return { ...message, content };
		const owner =
			message.role === "assistant" ? message.provider : "provider" in payload ? payload.provider : undefined;
		if (owner !== undefined && owner !== model.provider) return { ...message, content, providerPayload: undefined };
		if (message.role !== "assistant") return { ...message, content };
		if (payload.type !== "openaiResponsesHistory" && payload.type !== "cursorHistory") return { ...message, content };
		if (message.api !== model.api || message.model !== model.id) {
			return { ...message, content, providerPayload: undefined };
		}
		if (payload.type === "cursorHistory") return { ...message, content };
		return Buffer.byteLength(JSON.stringify(payload)) > Buffer.byteLength(JSON.stringify(content))
			? { ...message, content: [] }
			: { ...message, content, providerPayload: undefined };
	});
	return Buffer.byteLength(
		JSON.stringify({
			...context,
			messages,
			tools: declaredTools(context.tools),
			inactiveTools: model.api === "anthropic-messages" ? declaredTools(context.inactiveTools) : undefined,
		}),
	);
}

/**
 * Drops oldest inline image blocks so their base64 fits the deployment's request-body budget: its inline-image byte
 * budget and, where the host sets a `request-body-byte-limit`, what the request's other bytes leave of that limit.
 * Runs after URL/provider-file decoration: blocks the provider receives as references carry no inline bytes.
 *
 * With `evicted` ({@link ImageEvictionMemory.for}), images it holds are always dropped, even from the newest messages
 * a body limit protects; the budget is spent on the rest, and every newly dropped image joins it.
 */
export function clampProviderContextImageBytes(
	context: Context,
	model: Model,
	evictionStepPercent = DEFAULT_EVICTION_STEP_PERCENT,
	evicted?: Set<string>,
): Context {
	if (!model.input.includes("image")) return context;
	const budgetedHost = reachesBudgetedHost(model);
	const byteBudget = resolveInlineImageByteBudget(model, budgetedHost);
	if (byteBudget === undefined) return context;
	const metadataWire = sendsComputerScreenshotMetadata(model);
	const base = evicted ? dropEvictedImages(context, model, metadataWire, evicted) : context;
	let inlineBytes = 0;
	// Assistant images are model outputs no serializer replays (see countImages): never charged.
	for (const message of base.messages) {
		if (message.role !== "assistant") inlineBytes += sentImageBytes(message, model, metadataWire);
	}
	if (inlineBytes === 0) return base;
	const bodyLimit = resolveRequestBodyByteLimit(model, budgetedHost);
	if (bodyLimit === undefined) {
		if (inlineBytes <= byteBudget) return base;
		const target = Math.max(
			0,
			inlineBytes - steppedExcess(inlineBytes - byteBudget, byteBudget, evictionStepPercent),
		);
		return clampImages(base, { remainingDrops: 0, inlineBytes, byteBudget: target, model, metadataWire, evicted });
	}
	// Only what the other bytes leave of the body limit may hold images, whatever the image budget allows.
	let imageRoom = bodyLimit - REQUEST_ENVELOPE_BYTES - otherRequestBytes(base, model, metadataWire);
	let clamped = base;
	for (;;) {
		const budget = Math.min(byteBudget, imageRoom);
		if (inlineBytes <= budget) return clamped;
		const kept = newestImageMessages(clamped, model, metadataWire, imageRoom);
		const state: ImageBudgetState = {
			remainingDrops: 0,
			inlineBytes,
			byteBudget: Math.max(0, inlineBytes - steppedExcess(inlineBytes - budget, budget, evictionStepPercent)),
			model,
			metadataWire,
			kept,
			fallbackTextBytes: 0,
			evicted,
		};
		clamped = clampImages(clamped, state);
		// Text that evicted computer screenshots send instead shrinks the room: evict again while it crowds the rest.
		if (!state.fallbackTextBytes) return clamped;
		imageRoom -= state.fallbackTextBytes;
		inlineBytes = state.inlineBytes;
	}
}

/**
 * How many of the oldest clips to drop so the rest fit `budget`, as `sizes` lists them oldest first. Drops in
 * {@link steppedExcess} steps, so the cached prefix moves once per step instead of once per clip, but never a clip
 * larger than a step, nor the newest one, only to round up.
 */
export function oldestMediaToDrop(
	sizes: readonly number[],
	budget: number,
	evictionStepPercent = DEFAULT_EVICTION_STEP_PERCENT,
): number {
	let kept = sizes.reduce((sum, size) => sum + size, 0);
	if (kept <= budget) return 0;
	const target = kept - steppedExcess(kept - budget, budget, evictionStepPercent);
	const step = steppedExcess(1, budget, evictionStepPercent);
	let drops = 0;
	while (drops < sizes.length) {
		if (kept <= budget && (kept <= target || sizes[drops]! > step || drops === sizes.length - 1)) break;
		kept -= sizes[drops]!;
		drops++;
	}
	return drops;
}

/** Base64 bytes `block` sends inline: audio/video_data the wire carries, not already a URL or provider-file reference. */
function inlineMediaBytes(block: UserContentBlock, sendsAudio: boolean, sendsVideo: boolean): number {
	if (block.type !== "audio" && block.type !== "video_data") return 0;
	if (!(block.type === "audio" ? sendsAudio : sendsVideo)) return 0;
	if (block.providerFile || block.url || isUnresolvedBlobRef(block.data)) return 0;
	return block.data.length;
}

/**
 * Drops the oldest inline audio and video blocks until the request's inline audio/video base64 fits `model`'s request
 * budget, in {@link steppedExcess} steps and keeping the newest; each dropped block becomes a note saying how to resend it. Runs after URL and
 * provider-file decoration: blocks the provider receives as references carry no inline bytes.
 */
export function clampProviderContextMediaBytes(
	context: Context,
	model: Model,
	evictionStepPercent = DEFAULT_EVICTION_STEP_PERCENT,
): Context {
	const sendsAudio = sendsAudioInputOnWire(model);
	const sendsVideo = sendsVideoInputOnWire(model);
	if (!sendsAudio && !sendsVideo) return context;
	const budget = inlineMediaBudgetForModel(model).perRequestChars;
	const sizes: number[] = [];
	for (const message of context.messages) {
		if (message.role === "assistant" || !Array.isArray(message.content)) continue;
		for (const block of message.content) {
			const bytes = inlineMediaBytes(block, sendsAudio, sendsVideo);
			if (bytes > 0) sizes.push(bytes);
		}
	}
	let drops = oldestMediaToDrop(sizes, budget, evictionStepPercent);
	if (drops === 0) return context;
	const messages = context.messages.map(message => {
		if (drops === 0 || message.role === "assistant" || !Array.isArray(message.content)) return message;
		let content: UserContentBlock[] | undefined;
		for (let index = 0; index < message.content.length; index++) {
			const block = message.content[index];
			const bytes = drops > 0 ? inlineMediaBytes(block, sendsAudio, sendsVideo) : 0;
			if (bytes > 0 && (block.type === "audio" || block.type === "video_data")) {
				content ??= message.content.slice(0, index);
				content.push(omittedInlineMedia(block.type === "audio" ? "audio" : "video"));
				drops--;
			} else {
				content?.push(block);
			}
		}
		if (!content) return message;
		return message.role === "toolResult"
			? { ...message, content }
			: { ...message, content, providerPayload: undefined };
	});
	return { ...context, messages };
}

/**
 * Caps snapcompact archive frames at `model`'s frame payload budget.
 *
 * The archive is sized when the agent context is built, for the model active then. A later switch to a host with a
 * smaller budget (`/model`, cycling, retry and role fallbacks, prewalk hand-offs, context promotion, an advisor on
 * another host) would otherwise resend the larger archive, and hosts without an inline byte budget have no other clamp.
 * Archive frames are the images of summary (rewritten-history) user messages.
 */
export function capArchiveFrameBytes(context: Context, model: Model): Context {
	const budget = frameDataBytesBudget(model);
	let messages: Message[] | undefined;
	for (let index = 0; index < context.messages.length; index++) {
		const message = context.messages[index];
		if (message.role !== "user" || message.historyRewriteAt === undefined || !Array.isArray(message.content)) {
			continue;
		}
		const content = capFrameDataBytes(message.content, budget);
		if (content === message.content) continue;
		messages ??= context.messages.slice();
		messages[index] = { ...message, content };
	}
	return messages ? { ...context, messages } : context;
}

/**
 * Decode verdicts keyed by payload hash: the same historical images ride along
 * on every turn of a session, and decoding all of them per request would be a
 * real cost. `null` means the image decodes.
 */
const IMAGE_DECODE_CACHE_MAX_ENTRIES = 512;
const imageDecodeFailures = new LRUCache<string, string | null>({ max: IMAGE_DECODE_CACHE_MAX_ENTRIES });

async function unreadableImageReason(image: ImageContent): Promise<string | null> {
	// Fast-path unresolved blob references before the cache-key hash: decoding
	// their text payload is meaningless, and the reason must say what the block
	// actually is.
	if (isUnresolvedBlobRef(image.data)) return "unresolved blob reference";
	const key = `${image.mimeType}:${image.data.length}:${String(Bun.hash(image.data))}`;
	const cached = imageDecodeFailures.get(key);
	if (cached !== undefined) return cached;
	const reason = await imageDecodeFailureReason(image);
	imageDecodeFailures.set(key, reason);
	return reason;
}

/**
 * True when this block's inline `data` is what actually travels on the wire.
 *
 * An `ImageContent` may legitimately carry EMPTY `data` beside an external
 * reference, and it is the reference — never those bytes — that the provider
 * receives. Provider-file references displace inline bytes only on an API that
 * understands that provider's reference shape; another API falls back to data.
 * Two producers make the empty reference-backed shape:
 *   - `openai-responses-server.ts` `functionOutputContent()` represents a
 *     native `input_image` URL / file id as `{ data: "", url }` or
 *     `{ data: "", providerFile }`;
 *   - `blob-broker/service.ts` `frameSink` publishes lazy snapcompact frames as
 *     `{ data: "", url }` whose PNG renders only when a provider fetches it —
 *     and `SnapcompactInlineTransformer` runs BEFORE this guard in `sdk.ts`, so
 *     those placeholders are already reference-shaped when we see them.
 * `openai-shared.ts` `convertResponsesInputImage()` prefers `providerFile`, then
 * `url`, and only falls back to `data:<mime>;base64,<data>`. Decoding a
 * reference-backed block would therefore destroy a perfectly good image over
 * bytes the provider is never sent.
 */
function sendsInlineImageBytes(image: ImageContent, model: Model): boolean {
	const reference = image.providerFile;
	if (reference) {
		switch (reference.provider) {
			case "openai":
				if (
					reference.id &&
					(model.api === "openai-responses" ||
						model.api === "openai-codex-responses" ||
						model.api === "azure-openai-responses")
				) {
					return false;
				}
				break;
			case "anthropic":
				if (reference.id && model.api === "anthropic-messages") return false;
				break;
			case "google":
				if (reference.uri && (model.api === "google-generative-ai" || model.api === "google-vertex")) {
					return false;
				}
				break;
		}
	}
	if (image.url && supportsRemoteImageUrls(model)) return false;
	return true;
}

/**
 * Inline image bytes carried by a native `image_url`, or `undefined` when there
 * is nothing local to decode. An `https:` URL or a `file_id` is a reference the
 * provider resolves itself — the same rule as {@link sendsInlineImageBytes}.
 */
function inlineImageFromDataUri(imageUrl: unknown): ImageContent | undefined {
	if (typeof imageUrl !== "string") return undefined;
	try {
		const decoded = decodeDataUri(imageUrl);
		return decoded ? { type: "image", data: decoded.data, mimeType: decoded.mimeType } : undefined;
	} catch {
		// A malformed percent escape is itself unreadable inline data. Return an
		// empty probe so the caller degrades it instead of wedging on URI decoding.
		return imageUrl.slice(0, 5).toLowerCase() === "data:"
			? { type: "image", data: "", mimeType: "application/octet-stream" }
			: undefined;
	}
}

/** `undefined` when every image decodes, so callers can keep the original array. */
async function replaceUnreadableContent(
	content: readonly UserContentBlock[],
	model: Model,
): Promise<UserContentBlock[] | undefined> {
	let replaced: UserContentBlock[] | undefined;
	for (let index = 0; index < content.length; index++) {
		const part = content[index];
		if (part.type !== "image" || !sendsInlineImageBytes(part, model)) continue;
		const reason = await unreadableImageReason(part);
		if (reason === null) continue;
		replaced ??= [...content];
		replaced[index] = {
			type: "text",
			text: `[image omitted: undecodable ${part.mimeType ?? "image"} data (${reason})]`,
		};
	}
	return replaced;
}

/**
 * `undefined` when the native part needs no rewrite. A replayed `input_image`
 * degrades to the `input_text` part the Responses input schema accepts in the
 * same position, so the surrounding item keeps its shape, its ids, and its
 * ordering.
 */
async function replaceUnreadableNativePart(part: unknown): Promise<Record<string, unknown> | undefined> {
	if (!isRecord(part) || part.type !== "input_image") return undefined;
	// `resolveImageDataUrl` leaves a bare `blob:sha256:` ref when the blob is
	// missing. `inlineImageFromDataUri` only decodes `data:` URLs, so that
	// replayed `image_url` would otherwise go to the provider unchanged.
	if (typeof part.image_url === "string" && isUnresolvedBlobRef(part.image_url)) {
		return { type: "input_text", text: `[image omitted: undecodable image data (unresolved blob reference)]` };
	}
	const image = inlineImageFromDataUri(part.image_url);
	if (!image) return undefined;
	const reason = await unreadableImageReason(image);
	if (reason === null) return undefined;
	return { type: "input_text", text: `[image omitted: undecodable ${image.mimeType} data (${reason})]` };
}

/** `undefined` when the item needs no rewrite. */
async function replaceUnreadableNativeItem(
	item: Record<string, unknown>,
): Promise<Record<string, unknown> | undefined> {
	const rewrittenItem = await replaceUnreadableNativePart(item);
	if (rewrittenItem) return rewrittenItem;
	if (!Array.isArray(item.content)) return undefined;

	let content: unknown[] | undefined;
	for (let index = 0; index < item.content.length; index++) {
		const rewritten = await replaceUnreadableNativePart(item.content[index]);
		if (!rewritten) continue;
		content ??= [...item.content];
		content[index] = rewritten;
	}
	return content ? { ...item, content } : undefined;
}

/**
 * `undefined` when no replayed item carries an undecodable image.
 *
 * A corrupt image can bypass the generic `content` view entirely:
 * `openai-responses-server.ts` `inputContentParts()` retains only text for the
 * generic view and keeps the raw native item on `providerPayload`, which
 * `openai-shared.ts` `convertConversationMessages()` then replays verbatim in
 * place of that content. So the payload has to be walked in its own right.
 *
 * Rewriting the offending part in place — rather than dropping the payload — is
 * what keeps this safe: payload items also carry `compaction` /
 * `compaction_summary` markers and native call ids that the generic content does
 * NOT reproduce, so clearing the payload would trade one broken request for
 * silent history loss. A valid image is never touched: every level returns
 * `undefined` when nothing changed, so the original objects survive by identity.
 */
async function replaceUnreadableNativePayload(
	payload: ProviderPayload | undefined,
): Promise<ProviderPayload | undefined> {
	if (payload?.type !== "openaiResponsesHistory" || !Array.isArray(payload.items)) return undefined;
	let items: Array<Record<string, unknown>> | undefined;
	for (let index = 0; index < payload.items.length; index++) {
		const rewritten = await replaceUnreadableNativeItem(payload.items[index]!);
		if (!rewritten) continue;
		items ??= [...payload.items];
		items[index] = rewritten;
	}
	return items ? { ...payload, items } : undefined;
}

/**
 * Why a computer screenshot cannot be decoded, or `null` when there is nothing
 * wrong (or nothing inline to check).
 *
 * `openai-shared.ts` `appendResponsesToolResultMessages()` replays
 * `providerMetadata.screenshot` verbatim into `computer_call_output.output`,
 * which accepts only a `computer_screenshot` ref — there is no text part to
 * degrade it to in place, so the caller clears the metadata instead.
 */
async function unreadableComputerScreenshotReason(
	metadata: ToolResultProviderMetadata | undefined,
): Promise<string | null> {
	if (metadata?.type !== "computer") return null;
	if (typeof metadata.screenshot.image_url === "string" && isUnresolvedBlobRef(metadata.screenshot.image_url)) {
		return "unresolved blob reference";
	}
	const image = inlineImageFromDataUri(metadata.screenshot.image_url);
	return image ? await unreadableImageReason(image) : null;
}

/** `undefined` when the message needs no rewrite. */
async function dropUnreadableFromMessage(message: Message, model: Model): Promise<Message | undefined> {
	switch (message.role) {
		case "user":
		case "developer": {
			// Both views matter, and they can disagree: a native input image is
			// stripped out of generic content and survives only on the payload.
			const content = Array.isArray(message.content)
				? await replaceUnreadableContent(message.content, model)
				: undefined;
			const providerPayload = await replaceUnreadableNativePayload(message.providerPayload);
			if (!content && !providerPayload) return undefined;
			return { ...message, ...(content ? { content } : {}), ...(providerPayload ? { providerPayload } : {}) };
		}
		case "toolResult": {
			const content = await replaceUnreadableContent(message.content, model);
			const screenshotReason = await unreadableComputerScreenshotReason(message.providerMetadata);
			if (!content && screenshotReason === null) return undefined;
			// Dropping the computer metadata is safe here specifically because the
			// provider layer then takes its `computerCallIds` fallback and emits an
			// assistant note built from this result's generic `content`, so the model
			// still learns the call ran and what it reported — the screenshot bytes
			// were the only thing lost, and they were unreadable anyway.
			return {
				...message,
				...(content ? { content } : {}),
				...(screenshotReason === null ? {} : { providerMetadata: undefined }),
			};
		}
		case "assistant":
			// Assistant payloads replay model OUTPUT items (reasoning, tool calls,
			// output text); input images never live there.
			return undefined;
	}
}

/**
 * Last line of defence before the wire: an undecodable image makes the provider
 * reject the entire request rather than the offending block, so one bad payload
 * anywhere in history leaves the session permanently unable to send. Degrades
 * those blocks to text and leaves everything else — including the `context`
 * object itself — untouched.
 *
 * Covers all three places outbound image bytes can hide: generic `content`, the
 * native `providerPayload` items that get replayed in place of that content, and
 * a computer result's `providerMetadata.screenshot`. Only bytes that actually
 * travel are checked — see {@link sendsInlineImageBytes}.
 */
export async function dropUnreadableContextImages(context: Context, model: Model): Promise<Context> {
	let messages: Message[] | undefined;
	for (let index = 0; index < context.messages.length; index++) {
		const rewritten = await dropUnreadableFromMessage(context.messages[index], model);
		if (!rewritten) continue;
		messages ??= [...context.messages];
		messages[index] = rewritten;
	}
	return messages ? { ...context, messages } : context;
}
