import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { getAnthropicCompactionPayload, invalidateMessageCache } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, ImageContent, Model, TextContent } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { isInvalidThinkingSignatureError } from "@oh-my-pi/pi-ai/providers/anthropic";
import {
	isEmptyErrorTurn,
	PLAN_MODE_CONTEXT_MESSAGE_TYPE,
	PREWALK_PLAN_MESSAGE_TYPE,
	VIBE_MODE_CONTEXT_MESSAGE_TYPE,
} from "./messages";
import { sendsComputerScreenshotMetadata } from "./provider-image-budget";
import { getOpenAiRemoteCompactionPayload, getReadableCompactionEntry, type TranscriptEntry } from "./session-context";
import type { SessionEntry } from "./session-entries";

const IMAGE_NOUN = String.raw`(?:image(?:s|_url|_data)?|input_image)`;
const IMAGE_MIME_RE = /\bimage\/[a-z0-9.+-]+\b/i;
const IMAGE_REJECTION_WORD = String.raw`(?:invalid|malformed|corrupt(?:ed)?|unsupported|unrecognized|unknown|unexpected|rejected|disabled|not\s+supported|not\s+enabled|only\s+supported|does\s+not\s+support|doesn't\s+support)`;
const IMAGE_SIZE_OR_COUNT_WORD = String.raw`(?:exceed(?:s|ed|ing)?|too\s+(?:large|big|small|many)|max(?:imum)?|limit|dimensions?|pixels?|base64)`;
const VISION_CAPABILITY_TOKEN = String.raw`(?<![A-Za-z0-9._/-])\b(?:vision|multimodal|multi-modal)\b(?![-_/A-Za-z0-9])`;

const IMAGE_REJECTION_PATTERNS = [
	new RegExp(String.raw`\b${IMAGE_REJECTION_WORD}\b[^\n]{0,100}\b${IMAGE_NOUN}\b`, "i"),
	new RegExp(String.raw`\b${IMAGE_NOUN}\b[^\n]{0,100}\b${IMAGE_REJECTION_WORD}\b`, "i"),
	new RegExp(
		String.raw`\b(?:could\s+not|couldn't|cannot|can't|unable\s+to|failed\s+to)\b[^\n]{0,80}\b${IMAGE_NOUN}\b`,
		"i",
	),
	new RegExp(
		String.raw`\b${IMAGE_NOUN}\b[^\n]{0,60}\b(?:could\s+not|couldn't|cannot|can't|unable\s+to|failed\s+to)\s+(?:be\s+)?(?:processed|decoded|read|loaded|fetched|parsed)\b`,
		"i",
	),
	new RegExp(
		String.raw`\b(?:processing|decoding|reading|loading|fetching|parsing)\s+(?:error|failed)\b[^\n]{0,60}\b${IMAGE_NOUN}\b`,
		"i",
	),
	new RegExp(
		String.raw`\b${IMAGE_NOUN}\b[^\n]{0,60}\b(?:processing|decoding|reading|loading|fetching|parsing)\s+(?:error|failed)\b`,
		"i",
	),
	new RegExp(String.raw`\b${IMAGE_NOUN}\b[^\n]{0,100}\b${IMAGE_SIZE_OR_COUNT_WORD}\b`, "i"),
	new RegExp(String.raw`\b${IMAGE_SIZE_OR_COUNT_WORD}\b[^\n]{0,60}\b${IMAGE_NOUN}\b`, "i"),
	new RegExp(
		String.raw`\b(?:too\s+many|more\s+than\s+\d+|at\s+most\s+\d+|up\s+to\s+\d+|max(?:imum)?(?:\s+number)?\s+of|limit\s+of\s+\d+)\s+${IMAGE_NOUN}\b`,
		"i",
	),
	new RegExp(
		String.raw`\b(?:number|count)\s+of\s+${IMAGE_NOUN}\b[^\n]{0,60}\b(?:exceed(?:s|ed|ing)?|max(?:imum)?|limit|too\s+many)\b`,
		"i",
	),
	new RegExp(String.raw`\b${IMAGE_NOUN}\s+count\b[^\n]{0,60}\b(?:exceed(?:s|ed|ing)?|max(?:imum)?|limit)\b`, "i"),
	new RegExp(String.raw`\bonly\s+\d+\s+${IMAGE_NOUN}\b[^\n]{0,40}\b(?:allowed|permitted|supported)\b`, "i"),
	new RegExp(
		String.raw`\b(?:unsupported|invalid|unknown|unrecognized|not\s+supported)\b[^\n]{0,60}\bimage\s+(?:format|type|media[_-]?type|mime(?:[ _-]?type)?)\b`,
		"i",
	),
	new RegExp(String.raw`\bimage\/[a-z0-9.+-]+\b[^\n]{0,60}\b${IMAGE_REJECTION_WORD}\b`, "i"),
	new RegExp(String.raw`\b${IMAGE_REJECTION_WORD}\b[^\n]{0,60}\bimage\/[a-z0-9.+-]+\b`, "i"),
	new RegExp(String.raw`\bimage\s+input\s+error\b`, "i"),
] as const;
const VISION_REJECTION_PATTERNS = [
	new RegExp(String.raw`\b(?:does\s+not|doesn't|do\s+not|don't)\s+support\s+${VISION_CAPABILITY_TOKEN}`, "i"),
	new RegExp(
		String.raw`${VISION_CAPABILITY_TOKEN}\s+(?:(?:input(?:s)?|content|requests?|capabilit(?:y|ies)|support)\s+)?(?:(?:is|are)\s+)?(?:not\s+(?:supported|enabled)|unsupported|disabled)\b`,
		"i",
	),
	new RegExp(
		String.raw`\b(?:unsupported|invalid|rejected|disabled)\s+${VISION_CAPABILITY_TOKEN}\s+(?:input(?:s)?|content|requests?)\b`,
		"i",
	),
	new RegExp(String.raw`${VISION_CAPABILITY_TOKEN}\s+input\s+error\b`, "i"),
] as const;
const MEDIA_TYPE_REJECTION_RE =
	/\b(?:unsupported|invalid|unknown|unrecognized|not\s+supported)\b[^\n]{0,60}\b(?:media[_-]?type|mime(?:[ _-]?type)?)\b|\b(?:media[_-]?type|mime(?:[ _-]?type)?)\b[^\n]{0,60}\b(?:unsupported|invalid|unknown|unrecognized|not\s+supported)\b/i;
const NON_IMAGE_MEDIA_TYPE_RE =
	/\b(?:media[_-]?type|mime(?:[ _-]?type)?)\s*(?:is\s+|[:=]\s*)?['"`]?(?:application|audio|video|text|font|multipart)\/[a-z0-9.+-]+\b/i;
const MODEL_SELECTOR_ERROR_RE =
	/\b(?:invalid|unknown|unrecognized|unsupported|missing)\s+model(?:\s+(?:id|name))?\b|(?<!\b(?:for|on|by|with|in|of|to)\s+)\bmodel\s+(?!(?:is|are|was|were|be|been|being|does|doesn't|do|don't|did|didn't|can|cannot|can't|could|couldn't|has|have|had|will|won't|would|should|may|might|must|not|for|to|with|on|in|at|by|of|that|which|this|the|a|an)\b)['"`]?[A-Za-z0-9._:/-]+['"`]?\s+(?:is\s+)?(?:not\s+(?:found|available|supported|enabled|allowed)|does\s+not\s+exist|doesn't\s+exist|unavailable|unsupported|invalid|unknown|deprecated|retired)\b|\bmodel\b[^\n]{0,80}\b(?:not\s+found|does\s+not\s+exist|doesn't\s+exist|is\s+not\s+available|unavailable|deprecated|retired)\b|\bmodel_not_found\b/i;
const MODEL_NAMED_VISION_RE = /\bmodel\s+['"`]?(?:vision|multimodal|multi-modal)\b/i;
const TOOL_SCHEMA_RE = /\b(?:tools?|functions?|input_schema|json[ _-]?schema|structured[ _-]?outputs?|strict)\b/i;
const PROVIDER_IMAGE_CONTENT_PATH_RE =
	/\b(?:messages|input)(?:\.\d+|\[\d+\])\.content(?:\.\d+|\[\d+\])?\.(?:image|image_url|input_image)\b/i;
const PROVIDER_TEXT_CONTENT_PATH_RE = /\b(?:messages|input)(?:\.\d+|\[\d+\])\.content(?:\.\d+|\[\d+\])?\.text\b/i;
const AUTH_OR_RATE_LIMIT_RE =
	/\b(?:unauthorized|unauthenticated|forbidden|authentication(?:[ _-]?error)?|authorization(?:[ _-]?error)?|invalid[ _-]?api[ _-]?key|permission[ _-]?denied|access[ _-]?denied|rate[ _-]?limit|too[ _-]?many[ _-]?requests|usage[ _-]?limit|resource[ _-]?exhausted|quota|overloaded)\b/i;
const SERVER_ERROR_RE =
	/\b(?:internal[ _-]?server[ _-]?error|bad[ _-]?gateway|service[ _-]?unavailable|gateway[ _-]?timeout)\b/i;
const TOKEN_CONTEXT_OVERFLOW_RE =
	/(?:context[ _-]?(?:length|window)|maximum context|prompt is too long|too many tokens|token[ _-]?limit|tokens?[^\n]{0,40}(?:exceed|maximum|limit)|(?:exceed|maximum|limit)[^\n]{0,40}tokens?)/i;
const THINKING_VALIDATION_RE =
	/(?:thinking|redacted_thinking|signature)[^\n]{0,100}(?:invalid|required|missing|unsupported|not supported|not permitted|must|should|expected|cannot|modified|unrecognized|unexpected|unknown|extra|disallowed)|(?:invalid|required|missing|unsupported|not supported|not permitted|must|should|expected|cannot|modified|unrecognized|unexpected|unknown|extra|disallowed)[^\n]{0,100}(?:thinking|redacted_thinking|signature)/i;
const EFFORT_VALIDATION_RE =
	/\b(?:reasoning[ _.]?effort|reasoning value|effort)\b[^\n]{0,80}\b(?:invalid|unsupported|not supported|not permitted|must be|expected|unknown|unexpected|unrecognized|allowed)\b|\b(?:invalid|unsupported|not supported|not permitted|must be|expected|unknown|unexpected|unrecognized|allowed)\b[^\n]{0,80}\b(?:reasoning[ _.]?effort|reasoning value|effort)\b/i;
const REASONING_VALIDATION_RE =
	/\breasoning\b[^\n]{0,60}\b(?:invalid|unsupported|not supported|required|must|expected|unrecognized|unknown)\b|\b(?:invalid|unsupported|not supported|required|must|expected|unrecognized|unknown)\b[^\n]{0,60}\breasoning\b/i;
const STATUS_TEXT_PATTERNS = [
	/^\s*(?:HTTP(?:\/\d(?:\.\d)?)?\s+)?([1-5]\d{2})\b/i,
	/\b(?:http(?:\/\d(?:\.\d)?)?|status(?:[ _]code)?|error(?:\s+code)?|code|returned|responded with|failed with)\s*[:#]?\s*([1-5]\d{2})\b/i,
] as const;

/** Non-obvious status extraction for the request-rejection classifier. */
function readProviderStatus(message: AssistantMessage): number | undefined {
	if (typeof message.errorStatus === "number" && message.errorStatus >= 100 && message.errorStatus <= 599) {
		return message.errorStatus;
	}
	if (message.errorId !== undefined && message.errorId >= 100 && message.errorId <= 599) {
		return message.errorId;
	}
	const text = message.errorMessage;
	if (!text) return undefined;
	for (const pattern of STATUS_TEXT_PATTERNS) {
		const match = pattern.exec(text);
		if (match) return Number.parseInt(match[1], 10);
	}
	return AIError.status({ message: text });
}

function isEffortOrThinkingSignatureRejection(message: AssistantMessage, text: string): boolean {
	if (AIError.isSignedContentRejection(message.api, message)) return true;
	if (isInvalidThinkingSignatureError(text)) return true;
	return THINKING_VALIDATION_RE.test(text) || EFFORT_VALIDATION_RE.test(text) || REASONING_VALIDATION_RE.test(text);
}
/** True when error text carries concrete evidence that an image input was rejected. */
function hasRejectedImageEvidence(text: string): boolean {
	const hasImagePath = PROVIDER_IMAGE_CONTENT_PATH_RE.test(text);
	if (MODEL_SELECTOR_ERROR_RE.test(text) && !hasImagePath) return false;
	if (NON_IMAGE_MEDIA_TYPE_RE.test(text) && !hasImagePath) return false;
	if (hasImagePath) return true;
	if (IMAGE_REJECTION_PATTERNS.some(pattern => pattern.test(text))) return true;
	if (MEDIA_TYPE_REJECTION_RE.test(text) && IMAGE_MIME_RE.test(text)) return true;
	return !MODEL_NAMED_VISION_RE.test(text) && VISION_REJECTION_PATTERNS.some(pattern => pattern.test(text));
}

/**
 * Provider rejected an image/vision input with a 400/422-style bad request.
 *
 * This deliberately requires image-specific evidence and rejects the other
 * request-validation families that also use 400 (reasoning/effort, tool
 * schemas, model selectors, non-image MIME types, context overflow).
 * Transport statuses never qualify.
 */
export function isRejectedImageProviderError(message: AssistantMessage): boolean {
	if (message.stopReason !== "error") return false;
	const text = message.errorMessage ?? message.errorClassificationMessage;
	if (!text) return false;

	const status = readProviderStatus(message);
	if (status !== undefined && status !== 400 && status !== 422) return false;
	if (AIError.is(message.errorId, AIError.Flag.AuthFailed) || AIError.is(message.errorId, AIError.Flag.UsageLimit)) {
		return false;
	}
	if (AUTH_OR_RATE_LIMIT_RE.test(text) || SERVER_ERROR_RE.test(text)) return false;
	if (TOKEN_CONTEXT_OVERFLOW_RE.test(text)) return false;
	if (isEffortOrThinkingSignatureRejection(message, text)) return false;

	if (!hasRejectedImageEvidence(text)) return false;
	// "image exceeds the limit of 8000 pixels" also trips the generic
	// context-overflow text classifier. The image evidence is the stronger
	// signal; only explicit token/context evidence vetoes it above.
	if (PROVIDER_TEXT_CONTENT_PATH_RE.test(text) && !PROVIDER_IMAGE_CONTENT_PATH_RE.test(text)) return false;
	if (TOOL_SCHEMA_RE.test(text) && !PROVIDER_IMAGE_CONTENT_PATH_RE.test(text)) return false;
	return true;
}

/** True when a non-assistant message the provider receives still carries an image. */
export function hasActiveContextImages(messages: readonly AgentMessage[]): boolean {
	for (const message of messages) {
		if ("excludeFromContext" in message && message.excludeFromContext === true) continue;
		switch (message.role) {
			case "assistant":
				continue;
			case "bashExecution":
				if (message.images?.length) return true;
				continue;
			case "fileMention":
				if (message.files.some(file => file.image !== undefined)) return true;
				continue;
		}
		if (!("content" in message)) continue;
		if (!Array.isArray(message.content)) continue;
		if (
			message.content.some(
				block => typeof block === "object" && block !== null && "type" in block && block.type === "image",
			)
		) {
			return true;
		}
	}
	return false;
}

/** Text block that takes a stripped image's place, so the turn keeps its shape. */
export const STRIPPED_IMAGE_PLACEHOLDER = "[pruned: image removed]";

export interface StripActiveContextImagesOptions {
	/**
	 * Token estimate for the message an entry sends. Called on each edited entry
	 * right before and right after its edit, so callers can account freed tokens.
	 */
	measure?: (entry: TranscriptEntry) => number;
}

export interface StripActiveContextImagesResult {
	/** Image blocks replaced or dropped. */
	removed: number;
	/** Tokens freed per edited branch index; empty without {@link StripActiveContextImagesOptions.measure}. */
	tokensFreedByIndex: Map<number, number>;
}

/**
 * First branch index `buildSessionContext` sends to `model`: after the newest
 * `/clear` boundary when it follows the newest compaction `model` can read,
 * else that compaction's retained tail (or the entries after it). Everything
 * earlier is reset or summarized and never reaches the provider.
 */
function activeContextStart(entries: readonly SessionEntry[], model: Model | undefined): number {
	const resetIndex = entries.findLastIndex(entry => entry.type === "reset_boundary");
	const compaction = getReadableCompactionEntry(entries, model);
	const compactionIndex = compaction ? entries.lastIndexOf(compaction) : -1;
	if (!compaction || resetIndex > compactionIndex) return resetIndex + 1;
	const firstKeptIndex = entries.findIndex(
		(entry, index) => index < compactionIndex && entry.id === compaction.firstKeptEntryId,
	);
	const snapshotIndex = compaction.providerReplayThroughEntryId
		? entries.findIndex(entry => entry.id === compaction.providerReplayThroughEntryId)
		: -1;
	const replaced = getOpenAiRemoteCompactionPayload(compaction)?.items !== undefined;
	const anthropicPayload = getAnthropicCompactionPayload(compaction.preserveData);
	const retainedStart =
		!replaced && firstKeptIndex >= 0
			? firstKeptIndex
			: (replaced || (anthropicPayload && compaction.firstKeptEntryId === "")) &&
				  snapshotIndex >= 0 &&
				  snapshotIndex < compactionIndex
				? snapshotIndex + 1
				: compactionIndex;
	return retainedStart < compactionIndex ? retainedStart : compactionIndex + 1;
}

/** Whether `entry` reaches the provider as part of the model context. */
function isSentEntry(entry: SessionEntry): entry is TranscriptEntry {
	if (entry.type === "custom_message") {
		return (
			entry.excludeFromContext !== true &&
			entry.customType !== PREWALK_PLAN_MESSAGE_TYPE &&
			entry.customType !== VIBE_MODE_CONTEXT_MESSAGE_TYPE &&
			entry.customType !== PLAN_MODE_CONTEXT_MESSAGE_TYPE
		);
	}
	if (entry.type !== "message") return false;
	const message = entry.message;
	if ("excludeFromContext" in message && message.excludeFromContext === true) return false;
	return message.role !== "assistant" || (!message.retryRecovery && !isEmptyErrorTurn(message));
}

/** Count the image blocks of `content`, replacing them with the placeholder when `apply` is set. */
function stripContentImages(content: (TextContent | ImageContent)[], apply: boolean): number {
	let count = 0;
	for (let index = 0; index < content.length; index++) {
		if (content[index]!.type !== "image") continue;
		if (apply) content[index] = { type: "text", text: STRIPPED_IMAGE_PLACEHOLDER };
		count++;
	}
	return count;
}

/**
 * Count the images `entry` sends, stripping them in place when `apply` is set.
 * Native Responses `computer` results send `providerMetadata.screenshot`
 * instead of their content images, and `computer_call_output` requires that
 * screenshot, so they stay untouched on those wires rather than turning into
 * a fabricated tool failure.
 */
function stripEntryImages(entry: TranscriptEntry, metadataWire: boolean, apply: boolean): number {
	if (entry.type === "custom_message") {
		return typeof entry.content === "string" ? 0 : stripContentImages(entry.content, apply);
	}
	const message = entry.message;
	switch (message.role) {
		case "user":
		case "developer":
		case "custom":
		case "hookMessage":
			return typeof message.content === "string" ? 0 : stripContentImages(message.content, apply);
		case "toolResult":
			if (metadataWire && message.providerMetadata?.type === "computer") return 0;
			return stripContentImages(message.content, apply);
		case "bashExecution": {
			const count = message.images?.length ?? 0;
			if (apply && count > 0) message.images = undefined;
			return count;
		}
		case "fileMention": {
			let count = 0;
			for (const file of message.files) {
				if (!file.image) continue;
				if (apply) {
					file.image = undefined;
					file.content ||= STRIPPED_IMAGE_PLACEHOLDER;
				}
				count++;
			}
			return count;
		}
		default:
			return 0;
	}
}

/** Whether `entry` is a sent assistant turn whose signed or redacted thinking binds to the history before it. */
function hasSignedThinking(entry: SessionEntry): boolean {
	if (!isSentEntry(entry) || entry.type !== "message" || entry.message.role !== "assistant") return false;
	return entry.message.content.some(
		block =>
			block.type === "redactedThinking" || (block.type === "thinking" && block.thinkingSignature !== undefined),
	);
}

/**
 * Replace every image the active context sends to `model` with
 * {@link STRIPPED_IMAGE_PLACEHOLDER}, in place. The window matches
 * `buildSessionContext`: history before the newest reset or readable
 * compaction keeps its images.
 *
 * Signed thinking after an edit is bound to the pre-edit bytes. When a sent
 * assistant turn carries it, the nearest `user` message before that turn gets
 * `historyRewriteAt`, so prefix-bound providers drop the stale signatures
 * instead of rejecting them; persisted assistant turns stay untouched.
 *
 * Callers persist the edit (`rewriteEntries`) and rebuild the live history.
 */
export function stripActiveContextImagesInEntries(
	entries: readonly SessionEntry[],
	model: Model | undefined,
	options: StripActiveContextImagesOptions = {},
): StripActiveContextImagesResult {
	const { measure } = options;
	const start = activeContextStart(entries, model);
	const metadataWire = model === undefined || sendsComputerScreenshotMetadata(model);
	const tokensFreedByIndex = new Map<number, number>();
	let removed = 0;
	let firstEditedIndex = -1;
	for (let index = start; index < entries.length; index++) {
		const entry = entries[index]!;
		if (!isSentEntry(entry) || stripEntryImages(entry, metadataWire, false) === 0) continue;
		const before = measure?.(entry);
		removed += stripEntryImages(entry, metadataWire, true);
		// Message entries keep their identity across rebuilds; custom entries are re-materialized.
		if (entry.type === "message") invalidateMessageCache(entry.message);
		if (measure && before !== undefined) tokensFreedByIndex.set(index, Math.max(0, before - measure(entry)));
		if (firstEditedIndex < 0) firstEditedIndex = index;
	}
	if (removed === 0) return { removed, tokensFreedByIndex };

	let firstSignedIndex = -1;
	let latestSignedAt = 0;
	for (let index = firstEditedIndex + 1; index < entries.length; index++) {
		const entry = entries[index]!;
		if (entry.type !== "message" || entry.message.role !== "assistant" || !hasSignedThinking(entry)) continue;
		if (firstSignedIndex < 0) firstSignedIndex = index;
		latestSignedAt = Math.max(latestSignedAt, entry.message.timestamp);
	}
	if (firstSignedIndex < 0) return { removed, tokensFreedByIndex };
	for (let index = firstSignedIndex - 1; index >= start; index--) {
		const entry = entries[index]!;
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const rewriteAt = Math.max(Date.now(), latestSignedAt);
		entry.message.historyRewriteAt = Math.max(entry.message.historyRewriteAt ?? rewriteAt, rewriteAt);
		invalidateMessageCache(entry.message);
		break;
	}
	return { removed, tokensFreedByIndex };
}
