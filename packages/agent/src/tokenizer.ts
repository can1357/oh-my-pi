import type { Api, AssistantMessage, ImageContent, Model } from "@oh-my-pi/pi-ai";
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
import {
	base64Length,
	inlineMediaBudget,
	sendsAudioInputOnWire,
	sendsVideoInputOnWire,
} from "@oh-my-pi/pi-ai/providers/vision-guard";
import { parseReasoningDetailsSignature, replaysSignedReasoningText } from "@oh-my-pi/pi-ai/utils/reasoning-source";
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
		wireApi?: Model["wireApi"];
		input?: Model["input"];
	};

function sendsAudio(model: TokenizerModel | null | undefined): boolean {
	return Boolean(model?.input && sendsAudioInputOnWire(model as Model));
}

function videoBudget(model: TokenizerModel | null | undefined): number {
	return model?.input && sendsVideoInputOnWire(model as Model) ? inlineMediaBudget(model as Model) : 0;
}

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
 * `model` as the wire its requests take ({@link Model.wireApi}): the replay and billing policy a custom api that
 * sends a built-in wire follows. Its turns keep the model's own `api`, so identity checks use `model` itself.
 */
function wireModel(model: TokenizerModel | null | undefined): TokenizerModel | null | undefined {
	return model?.wireApi ? { ...model, api: model.wireApi } : model;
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

/** Whether `value`, a field of an app role read as data, is an image block a request can carry. */
function isImageBlock(value: unknown): value is ImageContent {
	return isRecord(value) && value.type === "image" && typeof value.data === "string";
}

/** What Gemini charges for a second of audio, and of video on top of its soundtrack. */
const AUDIO_TOKENS_PER_SECOND = 32;
const VIDEO_TOKENS_PER_SECOND = 263;
/** 128 kbps: prices a recording whose length nobody probed. */
const AUDIO_BYTES_PER_SECOND = 16_000;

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
	readonly #reasoningReader: ModelIdentity | undefined;
	/** The counted model's identity, set even when filtering leaves no reasoning reader. */
	readonly #model: ModelIdentity | undefined;
	readonly #sendsAudio: boolean;
	/** Most base64 characters of video the reader is sent in one request; 0 when it takes none. */
	readonly #videoBudget: number;
	/** Whether the reader strips native reasoning items out of its Responses requests. */
	readonly #filtersReasoningHistory: boolean;
	/** Which turns the reader's encoder rebuilds a stripped reasoning item for, carrying the thinking text. */
	readonly #rebuiltThinkingTurns: RebuiltThinkingTurns | null;
	readonly #dropsOllamaThinking: boolean;
	readonly #dropsCompletionsThinking: boolean;
	readonly #opaqueReplayPolicy: "none" | "optional" | "always";
	/** Claude's own API and prefix-bound hosts keep another model's signature from their deployment. */
	readonly #readsDeploymentSignatures: boolean;
	/** {@link Model.wireApi} of a custom api that sends a built-in wire; undefined otherwise. */
	readonly #wireApi: Api | undefined;
	/** {@link #reasoningReader} on the wire its requests take, for the wire's foreign-payload rule. */
	readonly #wireReader: ModelIdentity | undefined;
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
		// A custom api that sends a built-in wire follows that wire's policy; the
		// turns it records keep the model's own api, so identities stay on `model`.
		const wire = wireModel(model);
		this.#encoding = tokenizerEncodingForModel(model);
		this.#frameBilling = snapcompact.frameBilling(wire ?? undefined);
		this.frameBillingKey = snapcompact.frameBillingKey(this.#frameBilling);
		this.#reasoningReader = reasoningReplayReader(model);
		this.#model = modelIdentity(model);
		this.#wireApi = model?.wireApi;
		this.#wireReader =
			this.#reasoningReader && this.#wireApi
				? { ...this.#reasoningReader, api: this.#wireApi }
				: this.#reasoningReader;
		this.#sendsAudio = sendsAudio(model);
		this.#videoBudget = videoBudget(model);
		this.#filtersReasoningHistory = filtersReasoningHistory(model);
		this.#rebuiltThinkingTurns = rebuiltThinkingTurns(model);
		this.#dropsOllamaThinking = ollamaChatDropsOwnThinking(wire);
		this.#dropsCompletionsThinking = completionsDropsOwnThinking(wire);
		this.#opaqueReplayPolicy = opaqueReplayPolicy(model);
		const compat = model?.compat;
		this.#readsDeploymentSignatures =
			wire?.api === "anthropic-messages" &&
			((compat !== undefined && "officialEndpoint" in compat && compat.officialEndpoint) ||
				wire.thinking?.prefixBinding === true);
		this.reasoningReplayKey = reasoningReplayKey(model);
		this.thinkingReplayTokens = resolveThinkingReplayTokens(wire ?? {});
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
	countMessage(message: AgentMessage, options?: MessageCountOptions): number {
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
		const reader = this.#wireReader;
		if (reader === undefined) return true;
		// A turn recorded under the reader's own custom api went out on the reader's wire, and the wire's rule judges it.
		const api = this.#turnWire(message);
		const turn = api === message.api ? message : { provider: message.provider, model: message.model, api };
		return !dropsForeignReasoningPayload(turn, reader);
	}

	/** The api `message` was sent on: the reader's wire for a turn recorded under its own custom api. */
	#turnWire(message: AssistantMessage): Api {
		return this.#wireApi !== undefined && message.api === this.#model?.api ? this.#wireApi : message.api;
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

	/** Audio and video the reader is sent, priced by length; the native counter knows only text and images. */
	#clipTokens(message: AgentMessage): number {
		if (!(this.#sendsAudio || this.#videoBudget) || !("content" in message) || !Array.isArray(message.content))
			return 0;
		let tokens = 0;
		for (const block of message.content) {
			if (block.type === "audio" && this.#sendsAudio) {
				const seconds = block.durationSeconds ?? (block.data.length * 3) / 4 / AUDIO_BYTES_PER_SECOND;
				tokens += seconds * AUDIO_TOKENS_PER_SECOND;
			} else if (block.type === "video" && base64Length(block.metadata?.fileSize ?? 0) < this.#videoBudget) {
				tokens += (block.metadata?.durationSeconds ?? 0) * (VIDEO_TOKENS_PER_SECOND + AUDIO_TOKENS_PER_SECOND);
			}
		}
		return Math.ceil(tokens);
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
		if (message.role !== "assistant") return this.#counter.count(message) + this.#clipTokens(message);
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

	/** Count the replayed summary once and strip opaque bytes before handing the turn to MessageCounter. */
	#countAssistantWithOpaqueReplay(
		message: AssistantMessage,
		plan: natives.ReplayPlan,
		excludeEncryptedReasoning: boolean,
		latestTurn: boolean,
	): number {
		const invalidStop = message.stopReason === "aborted" || message.stopReason === "error";
		const keepsLatestSignatures = latestTurn && this.#turnWire(message) === "anthropic-messages";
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
			keepsAbandonedSignatures: latestTurn && this.#turnWire(message) === "anthropic-messages",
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
		if (reader !== undefined && this.#wireReader?.api === "ollama-chat") {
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
		const wire = wireModel(model);
		return (
			model?.wireApi === this.#wireApi &&
			tokenizerEncodingForModel(model) === this.#encoding &&
			sendsAudio(model) === this.#sendsAudio &&
			videoBudget(model) === this.#videoBudget &&
			snapcompact.frameBillingKey(snapcompact.frameBilling(wire ?? undefined)) === this.frameBillingKey &&
			reasoningReplayKey(model) === this.reasoningReplayKey &&
			filtersReasoningHistory(model) === this.#filtersReasoningHistory &&
			rebuiltThinkingTurns(model) === this.#rebuiltThinkingTurns &&
			resolveThinkingReplayTokens(wire ?? {}) === this.thinkingReplayTokens &&
			ollamaChatDropsOwnThinking(wire) === this.#dropsOllamaThinking &&
			completionsDropsOwnThinking(wire) === this.#dropsCompletionsThinking &&
			opaqueReplayPolicy(model) === this.#opaqueReplayPolicy &&
			(options?.nativeHistoryReplay ?? true) === this.nativeHistoryReplay
		);
	}
}
