import type {
	Api,
	AssistantMessage,
	AudioContent,
	ImageContent,
	Model,
	VideoDataContent,
	VideoReferenceContent,
} from "@oh-my-pi/pi-ai";
import {
	honorsVideoClipOffsets,
	NON_AUDIO_PLACEHOLDER,
	NON_VIDEO_PLACEHOLDER,
	sendsAudioInputOnWire,
	sendsVideoInputOnWire,
} from "@oh-my-pi/pi-ai/providers/vision-guard";
import { modelSupportsVideoRead } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { renderDemotedThinking } from "@oh-my-pi/pi-ai/dialect/demotion";
import { ollamaChatDropsOwnThinking } from "@oh-my-pi/pi-ai/providers/ollama";
import {
	completionsDropsOwnThinking,
	getReasoningOpaqueReplay,
	isLiteLLMThinkingSignature,
} from "@oh-my-pi/pi-ai/providers/openai-completions";
import {
	getNativeResponsesHistoryItems,
	getReplayableNativeResponsesHistoryItems,
	replaysNativeResponsesTurn,
} from "@oh-my-pi/pi-ai/providers/openai-shared";
import {
	dropsForeignReasoningPayload,
	isSameModelTurn,
	shouldDropTruncatedThinkingOnlyAssistant,
} from "@oh-my-pi/pi-ai/providers/transform-messages";
import { parseReasoningDetailsSignature, replaysSignedReasoningText } from "@oh-my-pi/pi-ai/utils/reasoning-source";
import { resolveMediaTokenization, type MediaTokenization } from "@oh-my-pi/pi-catalog/compat/media-tokenization";
import { resolveThinkingReplayTokens, type ThinkingReplayTokens } from "@oh-my-pi/pi-catalog/compat/thinking-replay";
import type { ModelTokenizer } from "@oh-my-pi/pi-catalog/types";
import * as natives from "@oh-my-pi/pi-natives";
import { isRecord, materializeString, stringifyJson } from "@oh-my-pi/pi-utils";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { isEstimateCacheable, messageEstimateVersion } from "./compaction/message-cache";
import { base64ImageSize, estimateImageTokens, type ImageDetail, type ImageSize } from "./image-tokens";
import { isExcludedFromContext } from "./message-context";
import type { AgentMessage } from "./types";

const testEnv = Bun.env.NODE_ENV === "test";

const NATIVE_ENCODING: Record<ModelTokenizer, natives.Encoding> = {
	"claude-v3": natives.Encoding.ClaudeV3,
	"claude-v47": natives.Encoding.ClaudeV47,
	"claude-v5": natives.Encoding.ClaudeV5,
	"claude-v5-sonnet": natives.Encoding.ClaudeV5Sonnet,
	qwen3: natives.Encoding.Qwen3,
	"deepseek-v3": natives.Encoding.DeepSeekV3,
	"kimi-k2": natives.Encoding.KimiK2,
	glm5: natives.Encoding.Glm5,
	qwen2: natives.Encoding.Qwen2,
	minimax: natives.Encoding.MiniMax,
	llama4: natives.Encoding.Llama4,
	gemma3: natives.Encoding.Gemma3,
	gemma4: natives.Encoding.Gemma4,
	gemini4: natives.Encoding.Gemini4,
	cl100k: natives.Encoding.Cl100kBase,
	o200k: natives.Encoding.O200kBase,
};

/** Maps the catalog-resolved tokenizer family to its native implementation. */
export function tokenizerEncodingForModel(model: Pick<Model, "tokenizer"> | null | undefined): natives.Encoding | null {
	return model?.tokenizer ? NATIVE_ENCODING[model.tokenizer] : null;
}

type TokenizerModel = Pick<Model, "tokenizer"> &
	snapcompact.ShapeTarget & {
		compat?: Model["compat"];
		compatConfig?: Model["compatConfig"];
		thinking?: Model["thinking"];
		reasoning?: boolean;
		requestModelId?: string;
		input?: Model["input"];
		transport?: Model["transport"];
	};

/** The api/provider/model a {@link Tokenizer} counts for. */
interface ModelIdentity {
	api: Api;
	provider: string;
	id: string;
}

function modelIdentity(model: TokenizerModel | null | undefined): ModelIdentity | undefined {
	if (!model?.api || !model.provider || !model.id) return undefined;
	return { api: model.api, provider: model.provider, id: model.id };
}

/**
 * Whether the reader's resolved compat strips native `type: "reasoning"` items
 * from replayed Responses history (`Model.compat.filterReasoningHistory`, a
 * resolved boolean the request builders read too).
 */
function filtersReasoningHistory(model: TokenizerModel | null | undefined): boolean {
	const compat = model?.compat;
	return compat !== undefined && "filterReasoningHistory" in compat && compat.filterReasoningHistory === true;
}

/** Which of a filtered reader's turns its encoder rebuilds thinking items for; `null` for none. */
type RebuiltThinkingTurns = "all-turns" | "tool-calls";

/**
 * Whether the reader's Responses encoder rebuilds a filtered turn's own thinking
 * into a synthetic reasoning item. `filterReasoningHistory` drops the native
 * item, but the `requiresReasoningContent*` safety net puts the turn's thinking
 * text back on the wire as the rebuilt item's `reasoning_text` — unless the
 * target rejects synthetic items (`allowsSyntheticReasoningContentForToolCalls`),
 * in which case reconstruction is off and the text is dropped with the item.
 * Mirrors `buildParams`' `canReconstructReasoningReplay` and
 * `convertResponsesAssistantMessage`' `carriedReasoningTexts`.
 */
function rebuiltThinkingTurns(model: TokenizerModel | null | undefined): RebuiltThinkingTurns | null {
	const compat = model?.compat;
	// `buildParams` gates both reconstructions on a requested reasoning effort,
	// which a per-message count cannot see; a model that cannot reason never
	// reconstructs, and one that can counts the text it may send.
	if (model?.reasoning !== true || compat === undefined) return null;
	if (
		filtersReasoningHistory(model) &&
		(!("allowsSyntheticReasoningContentForToolCalls" in compat) ||
			compat.allowsSyntheticReasoningContentForToolCalls !== true)
	) {
		return null;
	}
	if (
		"requiresReasoningContentForAllAssistantTurns" in compat &&
		compat.requiresReasoningContentForAllAssistantTurns === true
	) {
		return "all-turns";
	}
	if ("requiresReasoningContentForToolCalls" in compat && compat.requiresReasoningContentForToolCalls === true) {
		return "tool-calls";
	}
	return null;
}

/** The model an assistant turn's native reasoning (signed thinking, Responses history) is replayed to. */
function reasoningReplayReader(model: TokenizerModel | null | undefined): ModelIdentity | undefined {
	// Filtering targets strip native reasoning items before the request is encoded.
	return filtersReasoningHistory(model) ? undefined : modelIdentity(model);
}

/** Unknown request effort reserves summary tokens if either compat view can replay them. */
function opaqueReplayPolicy(model: TokenizerModel | null | undefined): "none" | "optional" | "always" {
	const compat = (model?.compat ?? model?.compatConfig) as
		| { reasoningOpaqueReplay?: boolean; whenThinking?: { reasoningOpaqueReplay?: boolean } }
		| undefined;
	if (!compat) return "none";
	const thinking = model?.reasoning ? compat.whenThinking : undefined;
	const replayBase = compat.reasoningOpaqueReplay === true;
	const replayThinking = thinking !== undefined && (thinking.reasoningOpaqueReplay ?? replayBase);
	if (!replayBase && !replayThinking) return "none";
	return replayBase && (thinking === undefined || replayThinking) ? "always" : "optional";
}

/** Only these blocks can change price when the compaction floor excludes encrypted reasoning. */
function reasoningPayload(message: AgentMessage): "none" | "encrypted" | "opaque" {
	if (message.role !== "assistant") return "none";
	let encrypted = false;
	for (const block of message.content) {
		if (block.type === "thinking" && block.thinkingSignature) {
			if (block.thinkingSignature.includes("reasoningOpaque")) return "opaque";
			encrypted = true;
		} else if (block.type === "redactedThinking" || block.type === "anthropicServerTool") {
			encrypted = true;
		}
	}
	return encrypted ? "encrypted" : "none";
}

/** Identity of the reader whose replayed reasoning a {@link Tokenizer} counts; equal keys count it alike. */
export function reasoningReplayKey(model: TokenizerModel | null | undefined): string {
	const reader = reasoningReplayReader(model);
	return reader ? `${reader.api}\0${reader.provider}\0${reader.id}` : "";
}

/** Request state a {@link Tokenizer} counts for, beyond its model. */
export interface TokenizerOptions {
	/**
	 * Whether the request replays native Responses history (pi-ai's
	 * `openAIResponsesReplaysNativeHistory`). A cold session rebuilds a turn
	 * holding encrypted reasoning from its text and tool calls, without the
	 * reasoning or its signature. Default: true.
	 */
	nativeHistoryReplay?: boolean;
}

/**
 * Every mode counts with the native tokenizer: the catalog-resolved family
 * when known, o200k_base otherwise. They differ only in the fallback when the
 * loaded addon does not recognize that encoding: `strict` and `upperbound`
 * the raw byte length (never undercounts), `approximate` a bytes/4 guess.
 * Argon's native counter is an estimate, so `upperbound` uses bytes there too.
 * Tests (`NODE_ENV=test`) skip the native count outside `strict` and use that
 * fallback.
 */
export type TokenCountMode = "strict" | "approximate" | "upperbound";

const countedForms = new WeakMap<AgentMessage, AgentMessage>();

/**
 * Count `message` as `form` from now on, wherever it is counted: requests carry it in that form because of a message
 * beside it, which a count of one message cannot see (a pasted video is stored as its contact sheet).
 */
export function countMessageAs(message: AgentMessage, form: AgentMessage): void {
	countedForms.set(message, form);
}

/** Options for {@link Tokenizer.countMessage} / {@link Tokenizer.countMessages}. */
export interface MessageCountOptions {
	/**
	 * Drop opaque provider reasoning payloads (`thinkingSignature`,
	 * `redactedThinking`, native server-tool blocks) from the estimate. Those
	 * are billed by the provider on replay, so the default counts them (a reader
	 * billing replayed thinking at `output` size: the reasoning, at its turn's
	 * output size) — but their *local* byte size can diverge wildly from what
	 * the provider charges, so the compaction floor (which only needs the
	 * reliably-countable, on-wire-compressible content) excludes them to avoid
	 * false triggers on thinking-heavy turns.
	 * Native Responses reasoning that actually replays is not an opaque byte
	 * guess: it is charged at the turn's provider-reported reasoning tokens in
	 * both arms.
	 */
	excludeEncryptedReasoning?: boolean;
}

function byteEstimate(text: string): number {
	return (Buffer.byteLength(text, "utf-8") + 3) >> 2;
}

function byteLength(text: string): number {
	return Buffer.byteLength(text, "utf-8");
}

function sumFragments(text: string | string[], perFragment: (t: string) => number): number {
	return Array.isArray(text) ? text.reduce((sum, t) => sum + perFragment(t), 0) : perFragment(text);
}

const UNKNOWN_REFERENCE_MEDIA_DURATION_SEC = 60;

/** Whether `value`, a field of an app role read as data, is an image block a request can carry. */
function isImageBlock(value: unknown): value is ImageContent {
	return isRecord(value) && value.type === "image" && typeof value.data === "string";
}

function isAudioContentBlock(value: unknown): value is AudioContent {
	return (
		isRecord(value) && value.type === "audio" && typeof value.data === "string" && typeof value.mimeType === "string"
	);
}

function isVideoContentBlock(value: unknown): value is VideoDataContent {
	return (
		isRecord(value) &&
		value.type === "video_data" &&
		typeof value.data === "string" &&
		typeof value.mimeType === "string"
	);
}
function isVideoReferenceBlock(value: unknown): value is VideoReferenceContent {
	return isRecord(value) && value.type === "video" && typeof value.sourcePath === "string";
}

function estimateVideoReferenceTokens(block: VideoReferenceContent, rates: MediaTokenization): number {
	const probedDuration =
		typeof block.metadata?.durationSeconds === "number" &&
		Number.isFinite(block.metadata.durationSeconds) &&
		block.metadata.durationSeconds > 0
			? block.metadata.durationSeconds
			: UNKNOWN_REFERENCE_MEDIA_DURATION_SEC;
	const perSec = rates.videoTokensPerSec + (block.metadata?.hasAudio === false ? 0 : rates.audioTokensPerSec);
	return Math.ceil(probedDuration * perSec);
}

function modelHonorsVideoClipOffsets(model: TokenizerModel | null | undefined): boolean {
	return honorsVideoClipOffsets(model?.api);
}

function mediaBlockDurationSec(block: AudioContent | VideoDataContent, honorsClipOffsets: boolean): number {
	const probedDuration =
		typeof block.durationSeconds === "number" && Number.isFinite(block.durationSeconds) && block.durationSeconds > 0
			? block.durationSeconds
			: undefined;
	if (
		honorsClipOffsets &&
		block.type === "video_data" &&
		(block.startOffsetSec !== undefined || block.endOffsetSec !== undefined)
	) {
		const start =
			block.startOffsetSec !== undefined && Number.isFinite(block.startOffsetSec) && block.startOffsetSec >= 0
				? block.startOffsetSec
				: 0;
		const rawEnd =
			block.endOffsetSec !== undefined && Number.isFinite(block.endOffsetSec) && block.endOffsetSec > 0
				? block.endOffsetSec
				: probedDuration;
		if (rawEnd !== undefined) {
			const effectiveEnd = probedDuration !== undefined ? Math.min(rawEnd, probedDuration) : rawEnd;
			if (effectiveEnd > start) return effectiveEnd - start;
		}
	}
	if (probedDuration !== undefined) return probedDuration;
	if (block.data && !block.data.startsWith("blob:")) {
		const bytes = Math.floor((block.data.length * 3) / 4);
		if (bytes > 0) {
			return block.type === "audio" ? Math.max(1, bytes / 16_000) : Math.max(1, bytes / 100_000);
		}
	}
	const hasReference =
		Boolean(block.providerFile?.uri || block.providerFile?.id) ||
		(Boolean(block.url) && (!block.data.startsWith("blob:") || block.type === "video_data"));
	if (hasReference) return UNKNOWN_REFERENCE_MEDIA_DURATION_SEC;
	return 0;
}

function estimateMediaBlockTokens(
	block: AudioContent | VideoDataContent,
	rates: MediaTokenization,
	honorsClipOffsets: boolean,
): number {
	const durationSec = mediaBlockDurationSec(block, honorsClipOffsets);
	if (durationSec <= 0) return 0;
	if (block.type === "audio") {
		return Math.ceil(durationSec * rates.audioTokensPerSec);
	}
	const perSec = rates.videoTokensPerSec + (block.hasAudio === false ? 0 : rates.audioTokensPerSec);
	return Math.ceil(durationSec * perSec);
}
function mediaTokenizationKeyForModel(model: TokenizerModel | null | undefined): string {
	const rates = resolveMediaTokenization(model ?? {});
	return `${rates.audioTokensPerSec}:${rates.videoTokensPerSec}`;
}

function modelCountsAudioOnWire(model: TokenizerModel | null | undefined): boolean {
	if (!model?.api || !model.input?.includes("audio")) return false;
	return sendsAudioInputOnWire(model as Model);
}

function modelCountsVideoOnWire(model: TokenizerModel | null | undefined): boolean {
	if (!model?.api || !model.input?.includes("video")) return false;
	return sendsVideoInputOnWire(model as Model);
}

interface NativeTokenCount {
	tokens: number;
	exact: boolean;
}

// Keep repeated system prompts and tool output separate: growing streamed
// text must not evict the reusable short fragments.
interface NativeCounts {
	short?: LRUCache<string, number>;
	long?: LRUCache<string, number>;
}

function countNativeFragment(
	text: string,
	encoding: natives.Encoding | null | undefined,
	counts: NativeCounts,
): number {
	if (text.length > 128 * 1024) return natives.countTokens(text, encoding);
	const tier = text.length > 16 * 1024 ? "long" : "short";
	const cache = (counts[tier] ??= new LRUCache<string, number>({
		max: 256,
		maxSize: 512 * 1024,
		sizeCalculation: (_tokens, key) => key.length * 2 + 64,
	}));
	const cached = cache.get(text);
	if (cached !== undefined) return cached;
	const tokens = natives.countTokens(text, encoding);
	// Detach sliced strings so a small key cannot retain a much larger source.
	cache.set(materializeString(text), tokens);
	return tokens;
}

/** Whether `error` is the loaded addon rejecting an `Encoding` it predates. */
function isUnknownEncodingError(error: unknown): boolean {
	return (
		error instanceof Error &&
		(error.message.includes("does not match any variant of enum") || error.message.includes("unknown enum variant"))
	);
}

/**
 * The native message counter for `options`; an addon that predates
 * `options.encoding` estimates from byte length instead, as
 * {@link countTokensNat} falls back.
 */
function createMessageCounter(options: natives.MessageCounterOptions): natives.MessageCounter {
	try {
		return new natives.MessageCounter(options);
	} catch (error) {
		if (!isUnknownEncodingError(error)) throw error;
		return new natives.MessageCounter({ ...options, encoding: undefined, estimate: true });
	}
}

/**
 * The options of a {@link Tokenizer}'s message counter. Its hooks read only
 * `frameBilling` and `model`, never the Tokenizer: the counter holds each hook
 * as a GC root for as long as it lives, so a hook that reached the Tokenizer
 * would keep the Tokenizer, and the counter with it, alive for the rest of the
 * process.
 */
function messageCounterOptions(
	encoding: natives.Encoding | null,
	frameBilling: snapcompact.FrameBilling,
	model: ModelIdentity | undefined,
): natives.MessageCounterOptions {
	return {
		encoding: encoding ?? undefined,
		estimate: testEnv,
		// {@link Tokenizer.imageTokens} for an image block a request carries.
		image: image =>
			isImageBlock(image) ? estimateImageTokens(base64ImageSize(image.data), image.detail, frameBilling.rule) : 0,
		// One snapcompact frame at the model's price for its pixel size; unreadable frames cost the ceiling.
		frame: data => {
			const size = base64ImageSize(data);
			return size ? snapcompact.frameTokens(frameBilling, size) : snapcompact.FRAME_TOKEN_ESTIMATE;
		},
		// The visible text a demoted thinking block is sent as; empty thinking is dropped.
		demote: thinking => (model && thinking.trim() ? renderDemotedThinking(model.id, thinking) : undefined),
		keepsThinking: signature => isLiteLLMThinkingSignature(signature) || replaysSignedReasoningText(signature),
		json: value => stringifyJson(value) ?? "null",
	};
}

function countTokensNat(
	text: string | string[],
	encoding: natives.Encoding | null | undefined,
	mode: TokenCountMode,
	counts: NativeCounts,
): NativeTokenCount {
	try {
		let tokens: number;
		if (typeof text === "string") {
			tokens = countNativeFragment(text, encoding, counts);
		} else if (text.length > 0 && text.length < 16) {
			// The native API sums independent fragments, not their concatenation.
			// Keep its parallel batch path for arrays of 16 or more fragments.
			tokens = 0;
			for (const fragment of text) tokens += countNativeFragment(fragment, encoding, counts);
		} else {
			tokens = natives.countTokens(text, encoding);
		}
		return { tokens, exact: encoding !== natives.Encoding.Gemini4 };
	} catch (error) {
		if (!isUnknownEncodingError(error)) throw error;
		const tokens = sumFragments(text, mode === "approximate" ? byteEstimate : byteLength);
		return { tokens, exact: false };
	}
}

/** Verdict from {@link Tokenizer.checkTokenBudget}. */
export interface TokenBudgetCheck {
	/** Whether the text fits the budget. */
	fits: boolean;
	/**
	 * Token count behind the verdict: the exact native count when `exact` is
	 * set, otherwise the conservative byte upper bound.
	 */
	tokens: number;
	/** Whether `tokens` came from the exact native tokenizer. */
	exact: boolean;
}

/**
 * Memoized estimates for one message under this tokenizer's encoding, split by
 * the {@link MessageCountOptions.excludeEncryptedReasoning} option so the two
 * variants never collide. `version` snapshots {@link messageEstimateVersion} at
 * write time; an owner mutation (prune/shake/strip-images) bumps the version,
 * which invalidates the entry in every live Tokenizer at once.
 */
interface MessageEstimate {
	version: number;
	default?: number;
	floored?: number;
}

/**
 * Model-aware local token counter. Immutable: the catalog-resolved encoding
 * is fixed at construction, so a cached count can never straddle two
 * encodings. An `Agent` owns one for its active model (swapping the instance
 * when the model's encoding, image or thinking-replay pricing, replay
 * identity or native-history replay state changes); one-shot flows construct
 * their own for the model that will be billed. Gemini 4 Argon uses a
 * calibrated text estimate; models without a counter use o200k_base.
 */
export class Tokenizer {
	readonly #encoding: natives.Encoding | null;
	readonly #frameBilling: snapcompact.FrameBilling;
	readonly frameBillingKey: string;
	readonly #mediaTokenization: MediaTokenization;
	readonly #mediaTokenizationKey: string;
	readonly #countsAudio: boolean;
	readonly #countsVideo: boolean;
	readonly #supportsVideoRead: boolean;
	readonly #reasoningReader: ModelIdentity | undefined;
	/** The counted model's identity, set even when filtering leaves no reasoning reader. */
	readonly #model: ModelIdentity | undefined;
	/** Whether the reader strips native reasoning items out of its Responses requests. */
	readonly #filtersReasoningHistory: boolean;
	readonly #honorsVideoClipOffsets: boolean;
	/** Which turns the reader's encoder rebuilds a stripped reasoning item for, carrying the thinking text. */
	readonly #rebuiltThinkingTurns: RebuiltThinkingTurns | null;
	readonly #dropsOllamaThinking: boolean;
	readonly #dropsCompletionsThinking: boolean;
	readonly #opaqueReplayPolicy: "none" | "optional" | "always";
	/** Claude's own API and prefix-bound hosts keep another model's signature from their deployment. */
	readonly #readsDeploymentSignatures: boolean;
	readonly reasoningReplayKey: string;
	/** How the reader bills replayed signed thinking (catalog `thinking-replay-tokens`). */
	readonly thinkingReplayTokens: ThinkingReplayTokens;
	/** Whether the counted request replays native Responses history; see {@link TokenizerOptions}. */
	readonly nativeHistoryReplay: boolean;

	/**
	 * Prices one message off its JS object; the walk, the string reads and
	 * tool-argument JSON are native, the replay policy is {@link #replayPlan}.
	 * Counts like {@link countTokens} in `approximate` mode.
	 */
	readonly #counter: natives.MessageCounter;

	/** Native results only; byte fallbacks remain mode-dependent and uncached. */
	readonly #nativeCounts: NativeCounts = {};

	/**
	 * Per-message estimate memo. Keyed by message identity, deliberately not a
	 * symbol-tagged property: callers spread messages to derive throwaway
	 * variants for counting (`estimateBranchSummaryTokens` does
	 * `countMessage({ ...message, content: truncated })`), and a property-borne
	 * cache would ride along the spread. Identity keying gives clones a fresh
	 * count.
	 */
	#estimates = new WeakMap<AgentMessage, MessageEstimate>();

	/**
	 * Counts what `streamSimple` sends `model`. Its catalog compat decides
	 * whether Responses reasoning history is filtered: `streamOpenAIResponses`'
	 * per-request `filterReasoningHistory` override is a debugging hook
	 * `streamSimple` never forwards, so a caller using it passes `model` with
	 * that compat set.
	 */
	constructor(model?: TokenizerModel | null, options?: TokenizerOptions) {
		this.#encoding = tokenizerEncodingForModel(model);
		this.#frameBilling = snapcompact.frameBilling(model ?? undefined);
		this.frameBillingKey = snapcompact.frameBillingKey(this.#frameBilling);
		this.#mediaTokenization = resolveMediaTokenization(model ?? {});
		this.#mediaTokenizationKey = mediaTokenizationKeyForModel(model);
		this.#countsAudio = modelCountsAudioOnWire(model);
		this.#countsVideo = modelCountsVideoOnWire(model);
		this.#supportsVideoRead = Boolean(model && modelSupportsVideoRead(model as Model));
		this.#honorsVideoClipOffsets = modelHonorsVideoClipOffsets(model);
		this.#reasoningReader = reasoningReplayReader(model);
		this.#model = modelIdentity(model);
		this.#filtersReasoningHistory = filtersReasoningHistory(model);
		this.#rebuiltThinkingTurns = rebuiltThinkingTurns(model);
		this.#dropsOllamaThinking = ollamaChatDropsOwnThinking(model);
		this.#dropsCompletionsThinking = completionsDropsOwnThinking(model);
		this.#opaqueReplayPolicy = opaqueReplayPolicy(model);
		const compat = model?.compat;
		this.#readsDeploymentSignatures =
			model?.api === "anthropic-messages" &&
			((compat !== undefined && "officialEndpoint" in compat && compat.officialEndpoint) ||
				model.thinking?.prefixBinding === true);
		this.reasoningReplayKey = reasoningReplayKey(model);
		this.thinkingReplayTokens = resolveThinkingReplayTokens(model ?? {});
		this.nativeHistoryReplay = options?.nativeHistoryReplay ?? true;
		this.#counter = createMessageCounter(messageCounterOptions(this.#encoding, this.#frameBilling, this.#model));
	}

	get encoding(): natives.Encoding | null {
		return this.#encoding;
	}

	countTokens(text: string | string[], mode: TokenCountMode = "approximate"): number {
		if (mode === "upperbound" && this.#encoding === natives.Encoding.Gemini4) return sumFragments(text, byteLength);
		if (testEnv && mode !== "strict") return sumFragments(text, mode === "upperbound" ? byteLength : byteEstimate);
		return countTokensNat(text, this.#encoding, mode, this.#nativeCounts).tokens;
	}

	/**
	 * Cheap-first budget probe — the way to ask "does this fit in `budget`
	 * tokens?" without tokenizing the world.
	 *
	 * Byte length is a hard upper bound on token count (every token consumes at
	 * least one input byte), so text whose raw bytes already fit the budget
	 * cannot possibly exceed it — that verdict is returned without tokenizing at
	 * all. Only text that busts the bound is ambiguous, and only that case pays
	 * for the exact count. Since the bound overshoots ~4x on ordinary prose, the
	 * common "comfortably under budget" answer is free.
	 */
	checkTokenBudget(text: string | string[], budget: number): TokenBudgetCheck {
		const bound = sumFragments(text, byteLength);
		// A reconstructed Gemini 4 count can inform context estimates but cannot prove a hard budget fits.
		if (bound <= budget || this.#encoding === natives.Encoding.Gemini4) {
			return { fits: bound <= budget, tokens: bound, exact: false };
		}
		const result = countTokensNat(text, this.#encoding, "strict", this.#nativeCounts);
		return { fits: result.tokens <= budget, tokens: result.tokens, exact: result.exact };
	}

	/**
	 * Token estimate for one message under this tokenizer's encoding.
	 *
	 * Settled historical messages are counted once and reused until an owner
	 * (prune/shake/strip-images) calls `invalidateMessageCache`; streaming
	 * assistants bypass the memo entirely (see the message-cache settle-gate
	 * invariant). Image blocks charge {@link imageTokens}, the same estimate
	 * the native remote-compaction probe applies.
	 */
	countMessage(stored: AgentMessage, options?: MessageCountOptions): number {
		const message = countedForms.get(stored) ?? stored;
		const floored = options?.excludeEncryptedReasoning === true;
		if (!isEstimateCacheable(message)) return this.#measureMessage(message, floored, false);
		const version = messageEstimateVersion(message);
		let entry = this.#estimates.get(message);
		if (entry === undefined || entry.version !== version) {
			entry = { version };
			this.#estimates.set(message, entry);
		}
		const cached = floored ? entry.floored : entry.default;
		if (cached !== undefined) return cached;
		// Eviction counts the transcript at full price, then compaction walks it
		// again at the floor. Share one measurement wherever those prices agree.
		const payload = reasoningPayload(message);
		const result = this.#measureMessage(message, floored, false, payload);
		if (floored || payload === "none") entry.floored = result;
		if (!floored || payload === "none") entry.default = result;
		return result;
	}

	/**
	 * {@link countMessage} for the transcript's latest surviving assistant turn
	 * (`isSurvivingAssistant`), which an Anthropic Messages replay keeps
	 * byte-for-byte (`transformMessages`): a turn whose tool calls ended without
	 * a tool-use stop keeps its signatures then, so its reasoning is charged. A
	 * count of one message cannot see its position; a caller walking back from
	 * the end of the transcript counts that turn here. Not memoized: it differs
	 * from {@link countMessage} only for that one turn.
	 */
	countLatestTurn(message: AgentMessage, options?: MessageCountOptions): number {
		return this.#measureMessage(message, options?.excludeEncryptedReasoning === true, true);
	}

	/** Sum of {@link countMessage} over `messages`. */
	countMessages(messages: readonly AgentMessage[], options?: MessageCountOptions): number {
		let total = 0;
		for (const message of messages) total += this.countMessage(message, options);
		return total;
	}

	/**
	 * Input tokens for one image (not a snapcompact frame) under the reader's
	 * catalog image rule, or the generic estimate when it has none.
	 */
	imageTokens(size: ImageSize | null | undefined, detail?: ImageDetail): number {
		return estimateImageTokens(size, detail, this.#frameBilling.rule);
	}

	/**
	 * Whether `message`'s signed reasoning reaches this reader natively: from
	 * the same model, host and wire, or from another Claude model on the same
	 * Anthropic deployment, which keeps the signature (`transformMessages`).
	 * Claude bills that reasoning when the reader can read it and drops the
	 * block otherwise, so such a turn counts high rather than low.
	 */
	#replaysReasoningNatively(message: AssistantMessage): boolean {
		const reader = this.#reasoningReader;
		return (
			reader !== undefined &&
			message.api === reader.api &&
			message.provider === reader.provider &&
			(message.model === reader.id || this.#readsDeploymentSignatures)
		);
	}

	/**
	 * Whether `message`'s opaque reasoning payload (thinking signatures, redacted
	 * thinking) may reach this reader: everything except what `transformMessages`
	 * certainly strips from another model's turn. Without a replay reader (no
	 * model, or a `filterReasoningHistory` target) every payload is charged,
	 * which overcounts a filtering reader's foreign turns.
	 */
	#receivesReasoningPayload(message: AssistantMessage): boolean {
		const reader = this.#reasoningReader;
		if (reader === undefined) return true;
		return !dropsForeignReasoningPayload(message, reader);
	}

	/**
	 * The replayed native Responses reasoning {@link countMessage} charges
	 * across `messages`: the part of a count that changes with the reading
	 * model. A replay whose backend reported no reasoning tokens counts at the
	 * signature price `countMessage` gives it.
	 */
	replayedReasoningTokens(messages: readonly AgentMessage[]): number {
		let total = 0;
		for (const message of messages) {
			if (message.role !== "assistant") continue;
			const replayed = this.#replayedReasoningTokens(message);
			total +=
				replayed === null
					? this.countMessage(message) - this.countMessage(message, { excludeEncryptedReasoning: true })
					: (replayed ?? 0);
		}
		return total;
	}

	#measureMessage(
		message: AgentMessage,
		excludeEncryptedReasoning: boolean,
		latestTurn: boolean,
		payload = reasoningPayload(message),
	): number {
		if (message.role === "toolResult" && message.collapsedAt !== undefined) return 0;
		// A row kept out of context (a `!!` run, an excluded custom message) is in no
		// request, so it costs nothing however large it is; the native counter's own
		// execution guard covers `!!`/`$$` only.
		if (isExcludedFromContext(message)) return 0;
		if (message.role !== "assistant") return this.#counter.count(message) + this.#mediaBlockTokens(message);
		const replayed = this.#replayedReasoningTokens(message);
		const plan = this.#replayPlan(message, excludeEncryptedReasoning, latestTurn, replayed);
		// Unreported reasoning prices its signature; clear thinking text so the summary is not counted twice.
		const target =
			replayed === null &&
			plan.signatures &&
			message.content.some(block => block.type === "thinking" && block.thinking)
				? {
						...message,
						content: message.content.map(block =>
							block.type === "thinking" && block.thinking ? { ...block, thinking: "" } : block,
						),
					}
				: message;
		if (payload !== "opaque") return this.#counter.count(target, plan);
		return this.#countAssistantWithOpaqueReplay(target, plan, excludeEncryptedReasoning, latestTurn);
	}

	#videoFallbackTokens(preview: ImageContent | undefined): number {
		if (preview) return this.imageTokens(base64ImageSize(preview.data), preview.detail);
		return this.countTokens(NON_VIDEO_PLACEHOLDER);
	}

	#priceMediaBlock(block: unknown): number {
		if (isAudioContentBlock(block)) {
			return this.#countsAudio
				? estimateMediaBlockTokens(block, this.#mediaTokenization, this.#honorsVideoClipOffsets)
				: this.countTokens(NON_AUDIO_PLACEHOLDER);
		}
		if (isVideoContentBlock(block)) {
			return this.#countsVideo
				? estimateMediaBlockTokens(block, this.#mediaTokenization, this.#honorsVideoClipOffsets)
				: this.#videoFallbackTokens(block.preview);
		}
		if (isVideoReferenceBlock(block)) {
			if (this.#supportsVideoRead) return 0;
			if (this.#countsVideo) return estimateVideoReferenceTokens(block, this.#mediaTokenization);
			return this.#videoFallbackTokens(block.preview);
		}
		return 0;
	}

	#mediaBlockTokens(message: AgentMessage): number {
		let total = 0;
		if ("content" in message && Array.isArray(message.content)) {
			for (const block of message.content) {
				total += this.#priceMediaBlock(block);
			}
		}
		const record: unknown = message;
		if (isRecord(record) && record.role === "fileMention" && Array.isArray(record.files)) {
			for (const file of record.files) {
				if (!isRecord(file)) continue;
				if ("audio" in file) total += this.#priceMediaBlock(file.audio);
				if ("video" in file && isVideoReferenceBlock(file.video)) {
					const imageDeduction = isImageBlock(file.image)
						? this.imageTokens(base64ImageSize(file.image.data), file.image.detail)
						: 0;
					if (this.#supportsVideoRead) {
						total -= imageDeduction;
					} else if (this.#countsVideo) {
						total += estimateVideoReferenceTokens(file.video, this.#mediaTokenization) - imageDeduction;
					} else if (imageDeduction === 0) {
						total += this.#videoFallbackTokens(file.video.preview);
					}
				}
			}
		}
		return total;
	}

	/** Count the replayed summary once and strip opaque bytes before handing the turn to MessageCounter. */
	#countAssistantWithOpaqueReplay(
		message: AssistantMessage,
		plan: natives.ReplayPlan,
		excludeEncryptedReasoning: boolean,
		latestTurn: boolean,
	): number {
		const invalidStop = message.stopReason === "aborted" || message.stopReason === "error";
		const keepsLatestSignatures = latestTurn && message.api === "anthropic-messages";
		const abandonedToolUse =
			!keepsLatestSignatures &&
			!invalidStop &&
			message.stopReason !== "toolUse" &&
			message.content.some(block => block.type === "toolCall");
		const replaysOpaque =
			(this.#opaqueReplayPolicy === "always" ||
				(!excludeEncryptedReasoning && this.#opaqueReplayPolicy === "optional")) &&
			!abandonedToolUse &&
			!shouldDropTruncatedThinkingOnlyAssistant(message);
		const opaqueReplay = replaysOpaque ? getReasoningOpaqueReplay(message, this.#reasoningReader, true) : undefined;
		const extraTokens = opaqueReplay?.text ? this.countTokens(opaqueReplay.text) : 0;
		const adjustedContent: AssistantMessage["content"] = [];
		for (const block of message.content) {
			if (block.type !== "thinking") {
				adjustedContent.push(block);
				continue;
			}
			const opaqueSignature = parseReasoningDetailsSignature(block.thinkingSignature);
			if (
				opaqueReplay !== undefined &&
				(block.thinkingSignature === "reasoning_text" || opaqueSignature?.field === "reasoning_text")
			) {
				if (opaqueSignature?.reasoningDetails) {
					adjustedContent.push({
						...block,
						thinking: "",
						thinkingSignature: JSON.stringify({
							reasoningDetails: opaqueSignature.reasoningDetails,
							...(opaqueSignature.field ? { field: opaqueSignature.field } : {}),
						}),
					});
				}
				continue;
			}
			if (opaqueSignature?.reasoningOpaque !== undefined) {
				const { reasoningDetails, field } = opaqueSignature;
				const thinkingSignature = reasoningDetails
					? JSON.stringify({ reasoningDetails, ...(field ? { field } : {}) })
					: undefined;
				adjustedContent.push({ ...block, thinkingSignature });
				continue;
			}
			adjustedContent.push(block);
		}
		const adjusted: AssistantMessage = { ...message, content: adjustedContent };
		return extraTokens + this.#counter.count(adjusted, plan);
	}

	/**
	 * How `message` reaches this reader under pi-ai's replay rules, for the
	 * native count to apply block by block.
	 */
	#replayPlan(
		message: AssistantMessage,
		excludeEncryptedReasoning: boolean,
		latestTurn: boolean,
		replayed: number | null | undefined,
	): natives.ReplayPlan {
		// Replayed native Responses reasoning is billed as input at the turn's
		// reported reasoning tokens, not at its ~3x larger ciphertext size, so it
		// is a token price and counts in both arms. Its thinking signature never
		// reaches the wire then (the payload items replay instead); a turn whose
		// backend reported no reasoning tokens keeps the signature as its price.
		const replaysPayload = typeof replayed === "number";
		const signaturesPriced = this.thinkingReplayTokens === "signature";
		// Providers charge for the opaque payload that rides alongside the
		// thinking text (OpenAI Responses encrypted reasoning items, Gemini
		// thought signatures, redacted thinking) wherever it survives replay;
		// `transformMessages` strips another model's on most wires. A reader
		// billing at `output` size (Claude) charges the reasoning, floored
		// below, not these bytes. The compaction floor excludes the payload, and
		// native server-tool blocks with it: their local byte size diverges
		// from provider billing.
		const chargesPayload = !excludeEncryptedReasoning && signaturesPriced && this.#receivesReasoningPayload(message);
		const signatures = chargesPayload && !replaysPayload;
		const nativeResponsesThinking =
			replayed === undefined || signatures
				? undefined
				: replayed === 0 && this.#rebuildsColdNativeResponsesThinking(message)
					? natives.ThinkingReplay.Text
					: natives.ThinkingReplay.Dropped;
		return {
			thinking: this.#thinkingReplay(message, nativeResponsesThinking),
			signatures,
			redacted: chargesPayload,
			serverTools: !excludeEncryptedReasoning,
			reasoningTokens: replaysPayload ? replayed : 0,
			// The visible text undercounts a native replay: the provider rebuilds
			// the full reasoning from its signature, billed at the turn's output
			// size less the visible text shake has since elided from it. The
			// floor keeps the visible count.
			outputFloor:
				!excludeEncryptedReasoning && !signaturesPriced && this.#replaysReasoningNatively(message)
					? message.usage.output - (message.elidedOutputTokens ?? 0)
					: undefined,
			// On the Anthropic Messages API the latest assistant turn keeps an
			// abandoned turn's signatures byte-for-byte (Bedrock's Converse replay
			// strips them too); a per-message count cannot see position, so it
			// follows the rule for older turns unless the caller says it is the
			// latest (`countLatestTurn`).
			keepsAbandonedSignatures: latestTurn && message.api === "anthropic-messages",
		};
	}

	/** What this reader receives of `message`'s thinking blocks. */
	#thinkingReplay(
		message: AssistantMessage,
		nativeResponsesThinking?: natives.ThinkingReplay,
	): natives.ThinkingReplay {
		const model = this.#model;
		if (this.#filtersReasoningHistory && model !== undefined) {
			if (!isSameModelTurn(message, model)) return natives.ThinkingReplay.Demoted;
			return this.#rebuildsThinking(message) ? natives.ThinkingReplay.Text : natives.ThinkingReplay.Dropped;
		}
		if (nativeResponsesThinking !== undefined) return nativeResponsesThinking;
		const reader = this.#reasoningReader;
		if (reader?.api === "ollama-chat") {
			// `transformMessages` drops another model's empty thinking and demotes
			// the rest to visible text; only the reader's own thinking stays native.
			if (!isSameModelTurn(message, reader)) return natives.ThinkingReplay.Demoted;
			if (this.#dropsOllamaThinking) return natives.ThinkingReplay.Dropped;
		}
		// Chat-completions drops its own thinking unless LiteLLM replays it in
		// `thinking_blocks` or signed `reasoning_details` text replays with it.
		if (this.#dropsCompletionsThinking && reader !== undefined && isSameModelTurn(message, reader)) {
			return natives.ThinkingReplay.SignatureGated;
		}
		return natives.ThinkingReplay.Native;
	}

	#rebuildsThinking(message: AssistantMessage): boolean {
		const turns = this.#rebuiltThinkingTurns;
		const content = message.content;
		return (
			turns !== null &&
			message.stopReason !== "error" &&
			(turns === "all-turns" || content.some(block => block.type === "toolCall")) &&
			content.some(block => block.type === "text" || block.type === "toolCall")
		);
	}

	#rebuildsColdNativeResponsesThinking(message: AssistantMessage): boolean {
		if (this.nativeHistoryReplay || !this.#rebuildsThinking(message)) return false;
		const replay = getReplayableNativeResponsesHistoryItems(message, this.#reasoningReader);
		return replay !== undefined && !replaysNativeResponsesTurn(replay, false);
	}

	/**
	 * Input tokens this reader bills for replaying `message`'s native Responses
	 * reasoning; `undefined` when the reader re-encodes the turn from its
	 * blocks instead, `null` when it replays but the backend reported no
	 * reasoning tokens to price it by. The payload goes back on the wire only
	 * to the api, model and provider that produced it (`convertMessages` in
	 * pi-ai's Responses providers), and then only what survives replay: a
	 * truncated thinking-only turn is dropped, a hidden-empty or reasoning-only
	 * payload sanitizes to nothing, and a cold session rebuilds the turn without
	 * its reasoning, so those send no reasoning and no signature (0).
	 */
	#replayedReasoningTokens(message: AssistantMessage): number | null | undefined {
		// A payload this reader does not own is not native history at all: the turn
		// is rebuilt from its blocks, and its signatures are priced below.
		if (!getNativeResponsesHistoryItems(message, this.#reasoningReader)) return undefined;
		// The request decides whether the payload goes on the wire; `/shake` reads
		// that same decision, so a kept turn and a billed turn always agree.
		const replay = getReplayableNativeResponsesHistoryItems(message, this.#reasoningReader);
		if (!replay || !replaysNativeResponsesTurn(replay, this.nativeHistoryReplay)) return 0;
		// Then the amount: nothing reasoning-shaped survives to price, or the turn is
		// dropped whole as truncated thinking, so it sends no reasoning and no
		// signature either. An answer-only payload replays with neither.
		if (!replay.some(item => item.type === "reasoning") || shouldDropTruncatedThinkingOnlyAssistant(message)) {
			return 0;
		}
		return message.usage?.reasoningTokens ?? null;
	}

	/** Whether a Tokenizer built for `model` with `options` would count every message as this one does. */
	countsAlike(model: TokenizerModel | null | undefined, options?: TokenizerOptions): boolean {
		return (
			tokenizerEncodingForModel(model) === this.#encoding &&
			snapcompact.frameBillingKey(snapcompact.frameBilling(model ?? undefined)) === this.frameBillingKey &&
			mediaTokenizationKeyForModel(model) === this.#mediaTokenizationKey &&
			modelCountsAudioOnWire(model) === this.#countsAudio &&
			modelCountsVideoOnWire(model) === this.#countsVideo &&
			Boolean(model && modelSupportsVideoRead(model as Model)) === this.#supportsVideoRead &&
			modelHonorsVideoClipOffsets(model) === this.#honorsVideoClipOffsets &&
			reasoningReplayKey(model) === this.reasoningReplayKey &&
			filtersReasoningHistory(model) === this.#filtersReasoningHistory &&
			rebuiltThinkingTurns(model) === this.#rebuiltThinkingTurns &&
			resolveThinkingReplayTokens(model ?? {}) === this.thinkingReplayTokens &&
			ollamaChatDropsOwnThinking(model) === this.#dropsOllamaThinking &&
			completionsDropsOwnThinking(model) === this.#dropsCompletionsThinking &&
			opaqueReplayPolicy(model) === this.#opaqueReplayPolicy &&
			(options?.nativeHistoryReplay ?? true) === this.nativeHistoryReplay
		);
	}
}
