import { resolveModelPolicy, resolveOpenAISamplingParameters } from "@oh-my-pi/pi-catalog/compat/resolve";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { isKimiCodeEndpoint } from "@oh-my-pi/pi-catalog/compat/kimi-code";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveWireModelId } from "@oh-my-pi/pi-catalog/model-thinking";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import type { ResolvedOpenAICompat } from "@oh-my-pi/pi-catalog/types";
import { clinePassClientHeaders } from "@oh-my-pi/pi-catalog/wire/cline-pass";
import { $env, isRecord, logger, parseStreamingJson, parseStreamingJsonThrottled } from "@oh-my-pi/pi-utils";
import { isUnresolvedBlobRef, UNRESOLVED_BLOB_IMAGE_PLACEHOLDER } from "../utils/blob-ref";
import { renderDemotedThinking } from "../dialect/demotion";
import * as AIError from "../error";
import { parseToolCallArguments } from "../utils/tool-call-arguments";
import {
	isEncryptedReasoningTrace,
	isEncryptedReasoningTracePrefix,
	isReasoningField,
	isReasoningSourceSignature,
	MISTRAL_CONTENT_PARTS_SIGNATURE,
	parseReasoningDetailsSignature,
	type ReasoningDetailsSignature,
	type ReasoningField,
	reasoningDetailsWithoutThinkingText,
	signatureReasoningField,
} from "../utils/reasoning-source";
import { StreamingReasoning } from "../utils/streaming-reasoning";
import { getKimiCommonHeaders } from "../registry/oauth/kimi";
import { getEnvApiKey } from "../env-api-key";
import type {
	AssistantMessage,
	AudioContent,
	Context,
	Message,
	MessageAttribution,
	Model,
	ProviderSessionState,
	ServiceTier,
	StopReason,
	StreamFunction,
	StreamOptions,
	TextContent,
	ThinkingContent,
	Tool,
	ToolCall,
	ToolChoice,
	ToolResultMessage,
} from "../types";
import {
	normalizeSystemPrompts,
	normalizeToolCallId,
	resolveCacheAffinitySessionId,
	resolveCacheRetention,
} from "../utils";
import { createAbortSourceTracker } from "../utils/abort";
import {
	clearStreamingPartialJson,
	isDemotedThinking,
	kStreamingLastParseLen,
	type StreamingPartialJsonCarrier,
	setStreamingPartialJson,
} from "../utils/block-symbols";
import {
	hasVisibleAssistantContent,
	transportExhaustedMessages,
	withReplaySafeStreamRetry,
} from "../utils/empty-completion-retry";
import { AssistantMessageEventStream } from "../utils/event-stream";
import type { RawHttpRequestDump } from "../utils/http-inspector";
import {
	getOpenAIStreamFirstEventTimeoutMs,
	getOpenAIStreamIdleTimeoutMs,
	iterateWithIdleTimeout,
	iterateWithTerminalGrace,
} from "../utils/idle-iterator";
import { OpenAIHttpError, postOpenAIStream } from "../utils/openai-http";
import { notifyProviderResponse } from "../utils/provider-response";
import { wrapFetchForRequestCompression } from "../utils/request-compression";
import {
	adaptSchemaForStrict,
	findStrictToolSchemaViolation,
	flattenExclusiveRequiredRootUnion,
	NO_STRICT,
	normalizeSchemaForGoogle,
	normalizeSchemaForMoonshot,
	sanitizeSchemaForGrammar,
	toolWireSchema,
} from "../utils/schema";
import {
	type HealedToolCall,
	StreamMarkupHealing,
	type StreamMarkupHealingEvent,
} from "../utils/stream-markup-healing";
import { isForcedToolChoice, mapToOpenAICompletionsToolChoice } from "../utils/tool-choice";
import { reportProviderLatch } from "../utils/provider-latch";
import { notifyProviderRetry } from "../utils/retry-wait";
import type {
	ChatCompletionAssistantMessageParam,
	ChatCompletionChunk,
	ChatCompletionContentPart,
	ChatCompletionContentPartImage,
	ChatCompletionContentPartInputAudio,
	ChatCompletionContentPartText,
	ChatCompletionMessageFunctionToolCall,
	ChatCompletionMessageParam,
	ChatCompletionMistralThinkingPart,
	ChatCompletionTool,
	ChatCompletionToolMessageParam,
} from "./openai-chat-wire";
import {
	applyOpenAIReasoningEffortFallback,
	clearOpenAIReasoningEffortFallbackState,
	createOpenAIReasoningEffortFallbackKey,
	createOpenAIReasoningEffortFallbackState,
	getOpenAIReasoningEffortFallback,
	isTemplateKwargReasoningEffortRenderFailure,
	type OpenAIReasoningEffortFallback,
	type OpenAIReasoningEffortFallbackState,
	rememberOpenAIReasoningEffortFallback,
	resolveOpenAIReasoningEffortFallback,
} from "./openai-reasoning-fallback";
import { servedModelFromOpenRouterReasoning } from "./anthropic-signature";
import { resolveCopilotRequestIdentity, wrapFetchForCopilotFallback } from "./github-copilot-headers";
import { applyCopilotUsageFrame, markMissingCopilotUsageFrame } from "./github-copilot-billing";
import { getNativeFinishReasonError } from "./native-finish-reason";
import { recordStencilServedTier, stripStencilBodySpeed } from "./stencil-speed";
import {
	applyChatCompletionsReasoningParams,
	applyChatCompletionsToolStream,
	applyOpenAIExtraBody,
	applyOpenAIGatewayRouting,
	applyOpenAIServiceTier,
	applyProviderReportedCost,
	applyReportedUsageCost,
	applyWireModelIdTransform,
	calculateOpenAIUsageAccounting,
	clearOpenAIStrictToolsState,
	createOpenAIStrictToolsState,
	disableStrictToolsForScope,
	getOpenAIPromptCacheKey,
	getOpenAIStrictToolsScope,
	isCompiledGrammarTooLargeStrictError,
	isStrictToolsDisabledForScope,
	markOpenAIPromptCacheBoundaries,
	type OpenAICompatPolicy,
	type OpenAICompletionsParams,
	type OpenAIPromptCacheBoundary,
	type OpenAIPromptCacheOptions,
	type OpenAIRequestSetup,
	type OpenAIStrictToolsState,
	parseAzureDeploymentNameMap,
	readOpenRouterRawMetadata,
	resolveOpenAICompatPolicy,
	resolveOpenAICompletionsOutputClamp,
	resolveOpenAIOutputTokenParam,
	resolveOpenAIRequestSetup,
	shouldDropAutoToolChoiceForReasoning,
	shouldRetryWithoutStrictTools,
	withOpenAIPromptCacheBreakpoint,
	openAIRawSseObserver,
	withStainlessTimeout,
	wrapToolResultAsJson,
} from "./openai-shared";
import {
	collectDeclaredToolNames,
	completionsSendsOwnThinking,
	isSameModelTurn,
	toolReasoningPlaceholder,
	transformMessages,
} from "./transform-messages";
import {
	isOpenAICompletionsVisionSupported,
	joinTextWithImagePlaceholder,
	flattenFallbackMediaBlocks,
	NON_AUDIO_PLACEHOLDER,
	NON_VISION_IMAGE_PLACEHOLDER,
} from "./vision-guard";
import { applyFinalizeResult, createInitialAssistantMessage, failStream, finishStream } from "./assistant-stream";

export { applyOpenRouterRoutingVariant } from "./openai-shared";

const OPENAI_TOOL_CALL_ID_MAX_LENGTH = 40;

type OpenAICompletionsReasoningField = NonNullable<ResolvedOpenAICompat["reasoningContentField"]>;

type ProviderAttributedChatCompletionChunk = ChatCompletionChunk & {
	provider?: unknown;
};

type OpenAICompletionsChoiceUsage = ChatCompletionChunk.Choice & {
	usage?: unknown;
};

type OpenAICompletionsRepetitionChoice = ChatCompletionChunk.Choice & {
	stop_reason?: unknown;
};

type OpenAICompletionsNativeFinishChoice = ChatCompletionChunk.Choice & {
	native_finish_reason?: unknown;
};

type OpenAICompletionsDeltaWithReasoningDetails = ChatCompletionChunk.Choice["delta"] & {
	reasoning_details?: unknown;
};

type GeminiMessageThoughtSignatureField = "thinking_signature" | "thought_signature" | "reasoning_signature";

type GeminiMessageThoughtSignature = {
	field: GeminiMessageThoughtSignatureField;
	signature: string;
};

type GeminiThoughtSignatureNamespace = "google" | "vertex";

type GeminiThoughtSignatureExtraContent = Partial<
	Record<GeminiThoughtSignatureNamespace, { thought_signature: string }>
>;

type OpenAICompletionsFunctionToolCall = Omit<ChatCompletionMessageFunctionToolCall, "function"> & {
	function: ChatCompletionMessageFunctionToolCall["function"] & { thought_signature?: string };
	extra_content?: GeminiThoughtSignatureExtraContent;
};

const GEMINI_THOUGHT_SIGNATURE_NAMESPACES: readonly GeminiThoughtSignatureNamespace[] = ["google", "vertex"];

const GEMINI_MESSAGE_THOUGHT_SIGNATURE_FIELDS: readonly GeminiMessageThoughtSignatureField[] = [
	"thinking_signature",
	"thought_signature",
	"reasoning_signature",
];

function getGeminiThoughtSignatureExtraContent(value: unknown): GeminiThoughtSignatureExtraContent | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	for (const namespace of GEMINI_THOUGHT_SIGNATURE_NAMESPACES) {
		const providerContent = Reflect.get(value, namespace);
		if (typeof providerContent !== "object" || providerContent === null) continue;
		const thoughtSignature = Reflect.get(providerContent, "thought_signature");
		if (typeof thoughtSignature !== "string" || thoughtSignature.length === 0) continue;
		return namespace === "google"
			? { google: { thought_signature: thoughtSignature } }
			: { vertex: { thought_signature: thoughtSignature } };
	}
	return undefined;
}

// When strict OpenAI compliance is off, Portkey sends the per-call Gemini signature
// on the `function` object of the tool call instead of in `extra_content`.
function getGeminiFunctionThoughtSignature(toolCall: unknown): string | undefined {
	if (typeof toolCall !== "object" || toolCall === null) return undefined;
	const toolCallFunction = Reflect.get(toolCall, "function");
	if (typeof toolCallFunction !== "object" || toolCallFunction === null) return undefined;
	const thoughtSignature = Reflect.get(toolCallFunction, "thought_signature");
	return typeof thoughtSignature === "string" && thoughtSignature.length > 0 ? thoughtSignature : undefined;
}

function getGeminiMessageThoughtSignature(value: unknown): GeminiMessageThoughtSignature | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	for (const field of GEMINI_MESSAGE_THOUGHT_SIGNATURE_FIELDS) {
		const signature = Reflect.get(value, field);
		if (typeof signature === "string" && signature.length > 0) return { field, signature };
	}
	return undefined;
}

function parseStoredThoughtSignature(thoughtSignature: string | undefined): unknown {
	if (!thoughtSignature) return undefined;
	try {
		return JSON.parse(thoughtSignature);
	} catch {
		return undefined;
	}
}

// `reasoning_details` entries arrive in two shapes on chat completions:
// - OpenRouter (https://openrouter.ai/docs/guides/best-practices/reasoning-tokens):
//   `reasoning.text` {text, signature?}, `reasoning.encrypted` {data},
//   `reasoning.summary` {summary}, alongside a plain `reasoning` string.
// - Bifrost (Gemini): `reasoning.text` {text} with no `reasoning` string, and
//   `reasoning.encrypted` carrying the blob in `signature` instead of `data`.
// Entries are kept as received (streamed fragments of one entry concatenated,
// as OpenRouter documents) and replayed verbatim, whatever field names they use.
type ReasoningDetail = Record<string, unknown>;

// The streamed field that carries each entry type's text fragments.
const REASONING_DETAIL_FRAGMENT_FIELDS: Readonly<Record<string, string>> = {
	"reasoning.text": "text",
	"reasoning.summary": "summary",
};

function accumulateReasoningDetail(details: ReasoningDetail[], detail: ReasoningDetail): void {
	const fragmentField = typeof detail.type === "string" ? REASONING_DETAIL_FRAGMENT_FIELDS[detail.type] : undefined;
	const last = details.at(-1);
	if (
		!fragmentField ||
		!last ||
		last.type !== detail.type ||
		last.index !== detail.index ||
		(detail.id != null && last.id != null && detail.id !== last.id)
	) {
		details.push({ ...detail });
		return;
	}
	for (const [key, value] of Object.entries(detail)) {
		if (key === fragmentField && typeof value === "string") {
			last[key] = (typeof last[key] === "string" ? last[key] : "") + value;
		} else if (value != null || !(key in last)) {
			last[key] = value;
		}
	}
}

// A single tool-call turn on an OpenAI-compatible Gemini wire can carry
// independent signatures: a per-call one (`extra_content.google|vertex` or an
// encrypted `reasoning_details` entry), a `function.thought_signature` on the
// call, and a message-level signature (`thinking_signature`, `thought_signature`,
// or `reasoning_signature`).
// All are stashed together on the originating tool call's `thoughtSignature`
// so persistence and replay preserve each field.
// `perCall` holds the raw extra_content object or reasoning detail; `function`
// holds the `function.thought_signature` string; `message` holds the
// message-level signature in its wire shape.
type StoredGeminiSignature = {
	perCall?: unknown;
	function?: string;
	message?: Partial<Record<GeminiMessageThoughtSignatureField, string>>;
};

// Reads the stored envelope, also accepting the legacy raw shapes emitted before
// the envelope existed (a bare extra_content object, reasoning detail, or
// message-level signature) so persisted history keeps replaying.
function normalizeStoredGeminiSignature(value: unknown): StoredGeminiSignature | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const perCall = Reflect.get(value, "perCall");
	const functionSignature = Reflect.get(value, "function");
	const envelopeFunction =
		typeof functionSignature === "string" && functionSignature.length > 0 ? functionSignature : undefined;
	const envelopeMessage = getGeminiMessageThoughtSignature(Reflect.get(value, "message"));
	if (perCall !== undefined || envelopeFunction || envelopeMessage) {
		const normalized: StoredGeminiSignature = {};
		if (perCall !== undefined) normalized.perCall = perCall;
		if (envelopeFunction) normalized.function = envelopeFunction;
		if (envelopeMessage) normalized.message = { [envelopeMessage.field]: envelopeMessage.signature };
		return normalized;
	}
	const legacyMessage = getGeminiMessageThoughtSignature(value);
	if (legacyMessage) return { message: { [legacyMessage.field]: legacyMessage.signature } };
	return { perCall: value };
}

// Merges a new per-call, function, or message-level signature into whatever is
// already stored, so a later signature of one kind never clobbers an earlier one
// of another kind.
function mergeStoredGeminiSignature(existing: string | undefined, update: StoredGeminiSignature): string {
	const merged = normalizeStoredGeminiSignature(parseStoredThoughtSignature(existing)) ?? {};
	if (update.perCall !== undefined) merged.perCall = update.perCall;
	if (update.function) merged.function = update.function;
	if (update.message) merged.message = update.message;
	return JSON.stringify(merged);
}

/**
 * The stored signature envelope for a client-replayed tool call's `extra_content` (`google` or `vertex`) and
 * `function.thought_signature`, as this provider writes it.
 */
export function storeGeminiToolCallSignature(toolCall: unknown): string | undefined {
	const extraContent =
		typeof toolCall === "object" && toolCall !== null ? Reflect.get(toolCall, "extra_content") : undefined;
	const perCall = getGeminiThoughtSignatureExtraContent(extraContent);
	const functionSignature = getGeminiFunctionThoughtSignature(toolCall);
	if (!perCall && !functionSignature) return undefined;
	const stored: StoredGeminiSignature = {};
	if (perCall) stored.perCall = perCall;
	if (functionSignature) stored.function = functionSignature;
	return JSON.stringify(stored);
}

/** A tool call's `thoughtSignature` without the encrypted `reasoning_details` entry this provider may store on it. */
export function dropToolCallReasoningDetail(thoughtSignature: string | undefined): string | undefined {
	const stored = normalizeStoredGeminiSignature(parseStoredThoughtSignature(thoughtSignature));
	const perCall = stored?.perCall;
	if (!isRecord(perCall) || perCall.type !== "reasoning.encrypted") return thoughtSignature;
	if (!stored?.function && !stored?.message) return undefined;
	const kept: StoredGeminiSignature = {};
	if (stored.function) kept.function = stored.function;
	if (stored.message) kept.message = stored.message;
	return JSON.stringify(kept);
}

/**
 * The `extra_content` that replays a tool call's Gemini signature on an OpenAI-compatible wire: read from the
 * envelope this provider stores, or wrapped from the raw signature a native Gemini transport recorded.
 */
export function geminiToolCallExtraContent(
	thoughtSignature: string | undefined,
): GeminiThoughtSignatureExtraContent | undefined {
	if (!thoughtSignature) return undefined;
	const stored = parseStoredThoughtSignature(thoughtSignature);
	if (stored === undefined) return { google: { thought_signature: thoughtSignature } };
	return getGeminiThoughtSignatureExtraContent(normalizeStoredGeminiSignature(stored)?.perCall);
}

/** The `function.thought_signature` that replays a tool call's Gemini signature, read from the stored envelope. */
export function geminiToolCallFunctionSignature(thoughtSignature: string | undefined): string | undefined {
	return normalizeStoredGeminiSignature(parseStoredThoughtSignature(thoughtSignature))?.function;
}

/** The raw Gemini signature behind a tool call's `thoughtSignature`, as native Gemini parts carry it. */
export function rawGeminiToolCallSignature(thoughtSignature: string | undefined): string | undefined {
	const extraContent = geminiToolCallExtraContent(thoughtSignature);
	return (
		extraContent?.google?.thought_signature ??
		extraContent?.vertex?.thought_signature ??
		geminiToolCallFunctionSignature(thoughtSignature)
	);
}

/**
 * LiteLLM's wire shape for Anthropic thinking: streamed as
 * `delta.thinking_blocks` (mirrored under
 * `delta.provider_specific_fields.thinking_blocks`) and required back verbatim,
 * in order, on the assistant turn that carries `tool_calls` — otherwise the
 * upstream rejects the turn or LiteLLM silently drops its thinking.
 * https://docs.litellm.ai/docs/reasoning_content#tool-calling-with-thinking
 */
type LiteLLMThinkingBlock =
	| { type: "thinking"; thinking: string; signature: string }
	| { type: "redacted_thinking"; data: string };

function getLiteLLMThinkingBlocksDelta(delta: object): unknown[] | undefined {
	const direct = Reflect.get(delta, "thinking_blocks");
	if (Array.isArray(direct) && direct.length > 0) return direct;
	const providerFields = Reflect.get(delta, "provider_specific_fields");
	if (typeof providerFields !== "object" || providerFields === null) return undefined;
	const mirrored = Reflect.get(providerFields, "thinking_blocks");
	return Array.isArray(mirrored) && mirrored.length > 0 ? mirrored : undefined;
}

/**
 * Whether a thinking block's signature is a raw LiteLLM (Anthropic) one, not a
 * reasoning field name, the Mistral content-parts marker, or a
 * chat-completions reasoning replay envelope.
 */
export function isLiteLLMThinkingSignature(signature: string | undefined): signature is string {
	return !!signature && !isReasoningSourceSignature(signature) && !parseReasoningDetailsSignature(signature);
}

/**
 * Rebuilds LiteLLM `thinking_blocks` from a stored assistant turn. Thinking
 * blocks parsed from `thinking_blocks` keep the raw Anthropic signature as
 * `thinkingSignature`; blocks parsed from `reasoning_content`-style fields
 * carry the field name instead and are skipped. `transformMessages` strips
 * signatures and redacted blocks on cross-model replays, so only the issuing
 * model ever receives them back.
 */
function encodeLiteLLMThinkingBlocks(
	content: AssistantMessage["content"],
	skipEncryptedTraces: boolean,
): LiteLLMThinkingBlock[] {
	const blocks: LiteLLMThinkingBlock[] = [];
	for (const block of content) {
		if (block.type === "thinking") {
			const signature = block.thinkingSignature;
			if (!isLiteLLMThinkingSignature(signature)) continue;
			blocks.push({ type: "thinking", thinking: block.thinking, signature });
		} else if (block.type === "redactedThinking" && !(skipEncryptedTraces && isEncryptedReasoningTrace(block.data))) {
			blocks.push({ type: "redacted_thinking", data: block.data });
		}
	}
	return blocks;
}

type OpenAICompletionsAssistantMessageParam = ChatCompletionAssistantMessageParam &
	Partial<Record<OpenAICompletionsReasoningField | GeminiMessageThoughtSignatureField, string>> & {
		reasoning_details?: unknown[];
		reasoning_opaque?: string;
		thinking_blocks?: LiteLLMThinkingBlock[];
	};

type OpenAICompletionsToolMessageParam = ChatCompletionToolMessageParam & {
	name?: string;
};

type OpenAICompletionsUsageLike = {
	cost?: unknown;
	completion_tokens?: unknown;
	prompt_tokens?: unknown;
	cached_tokens?: unknown;
	prompt_cache_hit_tokens?: unknown;
	prompt_cache_miss_tokens?: unknown;
	prompt_tokens_details?: unknown;
	completion_tokens_details?: unknown;
	// Vertex/Gemini reports cache hits here (camelCase) when fronted by an
	// OpenAI-compatible gateway; the OpenAI-shaped cached fields stay absent.
	cachedContentTokenCount?: unknown;
};

type OpenAICompletionsPromptTokenDetails = {
	cached_tokens?: unknown;
	cache_write_tokens?: unknown;
};

type OpenAICompletionsCompletionTokenDetails = {
	reasoning_tokens?: unknown;
};

function firstPositiveNumber(...values: unknown[]): number {
	for (const value of values) {
		if (typeof value === "number" && value > 0) return value;
	}
	return 0;
}

function hasPositiveCacheReadTokenField(rawUsage: object): boolean {
	const usageLike = rawUsage as OpenAICompletionsUsageLike;
	if (typeof usageLike.cached_tokens === "number" && usageLike.cached_tokens > 0) return true;
	if (typeof usageLike.prompt_cache_hit_tokens === "number" && usageLike.prompt_cache_hit_tokens > 0) return true;
	if (typeof usageLike.cachedContentTokenCount === "number" && usageLike.cachedContentTokenCount > 0) return true;

	const rawPromptTokenDetails = usageLike.prompt_tokens_details;
	if (typeof rawPromptTokenDetails !== "object" || rawPromptTokenDetails === null) return false;

	const promptTokenDetails = rawPromptTokenDetails as OpenAICompletionsPromptTokenDetails;
	return typeof promptTokenDetails.cached_tokens === "number" && promptTokenDetails.cached_tokens > 0;
}

/**
 * Normalize tool call ID for Mistral.
 * Mistral requires tool IDs to be exactly 9 alphanumeric characters (a-z, A-Z, 0-9).
 */
function normalizeMistralToolId(id: string, isMistral: boolean): string {
	if (!isMistral) return id;
	// Remove non-alphanumeric characters
	let normalized = id.replace(/[^a-zA-Z0-9]/g, "");
	// Mistral requires exactly 9 characters
	if (normalized.length < 9) {
		// Pad with deterministic characters based on original ID to ensure matching
		const padding = "ABCDEFGHI";
		normalized = normalized + padding.slice(0, 9 - normalized.length);
	} else if (normalized.length > 9) {
		normalized = normalized.slice(0, 9);
	}
	return normalized;
}
// Direct DeepSeek model ids on NanoGPT are routed via the default tools-capable
// path. We deliberately do NOT append `:tools` here: with `:tools`, NanoGPT
// performs server-side tool-call parsing on the upstream DeepSeek stream and
// 502s with `code: "malformed_tool_call"` on more complex tool schemas (issue
// #1488). The default route forwards `delta.content` (including DSML
// envelope leaks) which `StreamMarkupHealing` heals into a structured call
// client-side.
function resolveOpenAICompletionsRoutingEffort(
	model: Model<"openai-completions">,
	effort: Effort | undefined,
): Effort | undefined {
	if (!effort) return undefined;
	if (model.thinking?.efforts.includes(effort)) return effort;
	const compatMappedEffort = model.compat.reasoningEffortMap?.[effort] as Effort | undefined;
	if (compatMappedEffort && model.thinking?.efforts.includes(compatMappedEffort)) return compatMappedEffort;
	const thinkingMappedEffort = model.thinking?.effortMap?.[effort] as Effort | undefined;
	if (thinkingMappedEffort && model.thinking?.efforts.includes(thinkingMappedEffort)) return thinkingMappedEffort;
	return effort;
}

function resolveOpenAICompletionsModelId(
	model: Model<"openai-completions">,
	options: OpenAICompletionsOptions | undefined,
): string {
	// Effort-tier variants route per request effort (off → bare id, efforts →
	// the thinking backing id); catalog variants (Copilot long-context `-1m`
	// entries) pin via `requestModelId`; everything else serializes `model.id`.
	const requestedEffort =
		options?.reasoning && !options.disableReasoning && model.reasoning ? (options.reasoning as Effort) : undefined;
	const effort = resolveOpenAICompletionsRoutingEffort(model, requestedEffort);
	const wireId = resolveWireModelId(model, effort);
	return applyWireModelIdTransform(wireId, model.compat.wireModelIdMode, options?.openrouterVariant);
}

/**
 * Normalize OpenAI-compatible streaming `delta.content` into plain text.
 * Most providers stream `delta.content` as a string, but some (notably Mistral
 * Medium 3.5 / `mistral-medium-2604`) return an array of typed content parts
 * — e.g. `[{ type: "text", text: "Hello" }]`. Without normalization those
 * parts get string-coerced via `text += array`, producing the literal
 * `[object Object]` sequences observed in issue #911.
 *
 * Returns the joined text. Non-text parts and unknown shapes are skipped so
 * we never emit JS object sigils as visible output.
 */
function normalizeStreamingContentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		let out = "";
		for (const part of content) {
			if (typeof part === "string") {
				out += part;
			} else if (part && typeof part === "object") {
				const obj = part as { type?: unknown; text?: unknown };
				if ((obj.type === undefined || obj.type === "text") && typeof obj.text === "string") {
					out += obj.text;
				}
			}
		}
		return out;
	}
	if (content && typeof content === "object") {
		const obj = content as { type?: unknown; text?: unknown };
		if ((obj.type === undefined || obj.type === "text") && typeof obj.text === "string") {
			return obj.text;
		}
	}
	return "";
}

function serializeToolArguments(value: unknown): string {
	if (value && typeof value === "object" && !Array.isArray(value)) {
		try {
			return JSON.stringify(value);
		} catch {
			return "{}";
		}
	}

	if (typeof value === "string") {
		const trimmed = value.trim();
		if (trimmed.length === 0) return "{}";
		try {
			const parsed = JSON.parse(trimmed);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return JSON.stringify(parsed);
			}
		} catch {}
		return "{}";
	}

	return "{}";
}

function cloneStreamingArgumentValue(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(cloneStreamingArgumentValue);
	}
	if (value !== null && typeof value === "object" && !Array.isArray(value)) {
		return mergeStreamingArgumentObjects(undefined, value as Record<string, unknown>);
	}
	return value;
}

function streamingArgumentValuesEqual(left: unknown, right: unknown): boolean {
	if (left === right) return true;
	if (Array.isArray(left) && Array.isArray(right)) {
		if (left.length !== right.length) return false;
		for (let i = 0; i < left.length; i++) {
			if (!streamingArgumentValuesEqual(left[i], right[i])) return false;
		}
		return true;
	}
	if (
		left !== null &&
		typeof left === "object" &&
		!Array.isArray(left) &&
		right !== null &&
		typeof right === "object" &&
		!Array.isArray(right)
	) {
		const leftObject = left as Record<string, unknown>;
		const rightObject = right as Record<string, unknown>;
		let leftKeys = 0;
		for (const key in leftObject) {
			if (!Object.hasOwn(leftObject, key) || key === "__proto__" || key === "constructor" || key === "prototype")
				continue;
			leftKeys++;
			if (!Object.hasOwn(rightObject, key) || !streamingArgumentValuesEqual(leftObject[key], rightObject[key])) {
				return false;
			}
		}
		let rightKeys = 0;
		for (const key in rightObject) {
			if (!Object.hasOwn(rightObject, key) || key === "__proto__" || key === "constructor" || key === "prototype")
				continue;
			rightKeys++;
		}
		return leftKeys === rightKeys;
	}
	return false;
}

function streamingArgumentArrayStartsWith(value: unknown[], prefix: unknown[]): boolean {
	if (prefix.length > value.length) return false;
	for (let i = 0; i < prefix.length; i++) {
		if (!streamingArgumentValuesEqual(value[i], prefix[i])) return false;
	}
	return true;
}

function mergeStreamingArgumentArrays(prev: unknown[], fragment: unknown[]): unknown[] {
	if (streamingArgumentArrayStartsWith(fragment, prev)) {
		return fragment.map(cloneStreamingArgumentValue);
	}
	if (streamingArgumentArrayStartsWith(prev, fragment)) {
		return prev.map(cloneStreamingArgumentValue);
	}
	const merged = prev.map(cloneStreamingArgumentValue);
	for (const value of fragment) {
		merged.push(cloneStreamingArgumentValue(value));
	}
	return merged;
}

function mergeStreamingArgumentValues(prev: unknown, fragment: unknown): unknown {
	if (typeof prev === "string" && typeof fragment === "string") {
		return fragment.startsWith(prev) ? fragment : prev + fragment;
	}
	if (Array.isArray(prev) && Array.isArray(fragment)) {
		return mergeStreamingArgumentArrays(prev, fragment);
	}
	if (
		prev !== null &&
		typeof prev === "object" &&
		!Array.isArray(prev) &&
		fragment !== null &&
		typeof fragment === "object" &&
		!Array.isArray(fragment)
	) {
		return mergeStreamingArgumentObjects(prev as Record<string, unknown>, fragment as Record<string, unknown>);
	}
	return cloneStreamingArgumentValue(fragment);
}

function mergeStreamingArgumentObjects(
	prev: Record<string, unknown> | undefined,
	fragment: Record<string, unknown>,
): Record<string, unknown> {
	const merged: Record<string, unknown> = {};
	if (prev) {
		for (const key in prev) {
			if (!Object.hasOwn(prev, key) || key === "__proto__" || key === "constructor" || key === "prototype") continue;
			merged[key] = cloneStreamingArgumentValue(prev[key]);
		}
	}
	for (const key in fragment) {
		if (!Object.hasOwn(fragment, key) || key === "__proto__" || key === "constructor" || key === "prototype")
			continue;
		merged[key] = Object.hasOwn(merged, key)
			? mergeStreamingArgumentValues(merged[key], fragment[key])
			: cloneStreamingArgumentValue(fragment[key]);
	}
	return merged;
}

/**
 * Check if conversation messages contain tool calls or tool results.
 * This is needed because Anthropic (via proxy) requires the tools param
 * to be present when messages include tool_calls or tool role messages.
 */
function hasToolHistory(messages: Message[]): boolean {
	for (const msg of messages) {
		if (msg.role === "toolResult") {
			return true;
		}
		if (msg.role === "assistant") {
			if (msg.content.some(block => block.type === "toolCall")) {
				return true;
			}
		}
	}
	return false;
}
/**
 * Identify "real progress" stream chunks vs. keepalives, role-only preambles,
 * and empty `{choices:[]}` no-ops emitted by some OpenAI-compatible endpoints.
 * Without this filter, every keepalive resets `iterateWithIdleTimeout`'s
 * deadline, so a provider that streams nothing but pings keeps the watchdog
 * asleep indefinitely — observed against z.ai/GLM via OpenRouter where a
 * subagent stalled for hours with no error surfaced.
 *
 * A chunk counts as progress when it carries terminal usage, a finish reason,
 * or a model-produced delta (content / tool calls / reasoning / refusal).
 * Role-only `delta: { role: "assistant" }` preambles do NOT count; we want the
 * (longer) first-event timeout to keep governing until real output appears.
 */
export function isOpenAICompletionsProgressChunk(chunk: unknown): boolean {
	if (!chunk || typeof chunk !== "object") return false;
	const record = chunk as {
		usage?: unknown;
		choices?: ReadonlyArray<{
			finish_reason?: unknown;
			usage?: unknown;
			delta?: {
				content?: unknown;
				tool_calls?: unknown;
				reasoning?: unknown;
				reasoning_content?: unknown;
				reasoning_text?: unknown;
				reasoning_opaque?: unknown;
				reasoning_details?: unknown;
				refusal?: unknown;
			};
		}>;
	};
	if (record.usage) return true;
	const choice = Array.isArray(record.choices) ? record.choices[0] : undefined;
	if (!choice) return false;
	if (choice.finish_reason) return true;
	if (choice.usage) return true;
	const delta = choice.delta;
	if (!delta) return false;
	const content = delta.content;
	if (typeof content === "string" ? content.length > 0 : Array.isArray(content) && content.length > 0) return true;
	if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) return true;
	if (typeof delta.reasoning === "string" && delta.reasoning.length > 0) return true;
	if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) return true;
	if (typeof delta.reasoning_text === "string" && delta.reasoning_text.length > 0) return true;
	if (typeof delta.reasoning_opaque === "string" && delta.reasoning_opaque.length > 0) return true;
	if (Array.isArray(delta.reasoning_details) && delta.reasoning_details.length > 0) return true;
	if (typeof delta.refusal === "string" && delta.refusal.length > 0) return true;
	return false;
}

export interface OpenAICompletionsOptions extends StreamOptions {
	toolChoice?: ToolChoice;
	reasoning?: `${Effort}`;
	/** Force-disable reasoning where supported, or request the lowest effort on generic effort endpoints. */
	disableReasoning?: boolean;
	serviceTier?: ServiceTier;
	/** @internal True when maxTokens came from the caller, not the model default. */
	maxTokensExplicit?: boolean;
	/**
	 * Routing-variant suffix appended to OpenRouter model IDs when none is
	 * already present (`anthropic/claude-haiku-latest` → `…:nitro`). Common
	 * values: `"nitro"`, `"floor"`, `"online"`, `"exacto"`. Ignored when the
	 * resolved `model.id` already contains a colon-suffix after the last
	 * provider segment (explicit `:nitro` in the selector or a catalog entry
	 * with the variant baked in).
	 */
	openrouterVariant?: string;
	/** Prompt-cache policy. Explicit caching is opt-in. */
	promptCache?: OpenAIPromptCacheOptions;
	/**
	 * Send no `X-Stainless-Timeout` for the first-event budget. For adapter
	 * wrappers whose native client strips the SDK telemetry headers.
	 */
	omitStainlessTimeoutHeader?: boolean;
}

type AppliedToolStrictMode = "mixed" | "all_strict" | "none";
type ToolStrictModeOverride = Exclude<ResolvedOpenAICompat["toolStrictMode"], "mixed"> | undefined;

type BuiltOpenAICompletionTools = {
	tools: ChatCompletionTool[];
	toolStrictMode: AppliedToolStrictMode;
	/** True when at least one wire tool was sent with `strict: true`. */
	strictToolsApplied: boolean;
};

const OPENAI_COMPLETIONS_PROVIDER_SESSION_STATE_PREFIX = "openai-completions:";

type OpenAICompletionsProviderSessionState = ProviderSessionState &
	OpenAIStrictToolsState &
	OpenAIReasoningEffortFallbackState;

function createOpenAICompletionsProviderSessionState(): OpenAICompletionsProviderSessionState {
	const strictToolsState = createOpenAIStrictToolsState();
	const reasoningEffortFallbackState = createOpenAIReasoningEffortFallbackState();
	const state: OpenAICompletionsProviderSessionState = {
		...strictToolsState,
		...reasoningEffortFallbackState,
		close: () => {
			clearOpenAIStrictToolsState(state);
			clearOpenAIReasoningEffortFallbackState(state);
		},
	};
	return state;
}

function getOpenAICompletionsProviderSessionState(
	model: Model<"openai-completions">,
	baseUrl: string | undefined,
	providerSessionState: Map<string, ProviderSessionState> | undefined,
): OpenAICompletionsProviderSessionState | undefined {
	if (!providerSessionState) return undefined;
	const key = `${OPENAI_COMPLETIONS_PROVIDER_SESSION_STATE_PREFIX}${model.provider}:${baseUrl ?? ""}:${model.id}`;
	const existing = providerSessionState.get(key) as OpenAICompletionsProviderSessionState | undefined;
	if (existing) return existing;
	const created = createOpenAICompletionsProviderSessionState();
	providerSessionState.set(key, created);
	return created;
}

// DeepSeek models leak chat-template special tokens (e.g. `<｜tool_calls_begin｜>`,
// `<｜DSML｜tool_calls｜>`) into visible `content` deltas when hosted behind providers
// (such as NVIDIA NIM) that don't strip them server-side. The structured `tool_calls`
// payload is still emitted correctly — we only need to filter the leaked markers from
// user-visible text. Tokens use either fullwidth pipes (｜, U+FF5C) or ASCII pipes.
// Body is restricted to identifier-like chars (with the DeepSeek tokenizer's `▁`),
// capped at a sane length to avoid swallowing legitimate angle-bracket text.
const DEEPSEEK_SPECIAL_TOKEN_REGEX = /<(?:｜|\|)[A-Za-z0-9_.｜|▁]{1,64}(?:｜|\|)>/g;
const DEEPSEEK_SPECIAL_TOKEN_AT_START_REGEX = /^\s*<(?:｜|\|)[A-Za-z0-9_.｜|▁]{1,64}(?:｜|\|)>/;
const DEEPSEEK_SPECIAL_TOKEN_AT_END_REGEX = /<(?:｜|\|)[A-Za-z0-9_.｜|▁]{1,64}(?:｜|\|)>\s*$/;
const DEEPSEEK_OPEN_DELIMS = ["<｜", "<|"] as const;

function stripDeepseekSpecialTokens(text: string): string {
	const stripped = text.replace(DEEPSEEK_SPECIAL_TOKEN_REGEX, "");
	if (stripped === text) return text;

	let normalized = stripped;
	if (DEEPSEEK_SPECIAL_TOKEN_AT_START_REGEX.test(text)) normalized = normalized.replace(/^\s+/u, "");
	if (DEEPSEEK_SPECIAL_TOKEN_AT_END_REGEX.test(text)) normalized = normalized.replace(/\s+$/u, "");
	return normalized;
}

// Outbound counterpart: the DeepSeek encoder parses `<｜…｜>` in message text as special
// tokens, and V4.1's rejects its image placeholder outright, so a tool result quoting the
// chat template fails every later request. A zero-width space breaks each token without
// changing the visible text. Covers the fullwidth-pipe `<｜…｜>` tokens and the bare
// `｜DSML｜` tool-call token; ASCII spellings (`<|EOT|>`, `<think>`) are common in ordinary
// text and stay untouched.
const DEEPSEEK_RESERVED_TOKEN_START_REGEX = /<(?=｜[A-Za-z0-9_.｜▁]{1,64}｜>)/g;
const DEEPSEEK_DSML_TOKEN = "｜DSML｜";
const DEEPSEEK_DSML_TOKEN_NEUTRALIZED = "｜\u200bDSML｜";
// Reasoning can replay under the configured field or a signature-derived one.
const DEEPSEEK_REASONING_FIELDS: readonly OpenAICompletionsReasoningField[] = [
	"reasoning_content",
	"reasoning",
	"reasoning_text",
];

function neutralizeDeepseekSpecialTokens(text: string): string {
	if (!text.includes("｜")) return text;
	return text
		.replace(DEEPSEEK_RESERVED_TOKEN_START_REGEX, "<\u200b")
		.replaceAll(DEEPSEEK_DSML_TOKEN, DEEPSEEK_DSML_TOKEN_NEUTRALIZED);
}

/** Neutralize DeepSeek special tokens in every text field of the wire messages, in place. */
function neutralizeDeepseekSpecialTokensInParams(params: ChatCompletionMessageParam[]): void {
	for (const param of params) {
		if (typeof param.content === "string") {
			param.content = neutralizeDeepseekSpecialTokens(param.content);
		} else if (Array.isArray(param.content)) {
			for (const part of param.content) {
				if (part.type === "text") {
					part.text = neutralizeDeepseekSpecialTokens(part.text);
				} else if (part.type === "thinking") {
					for (const inner of part.thinking) inner.text = neutralizeDeepseekSpecialTokens(inner.text);
				}
			}
		}
		if (param.role !== "assistant") continue;
		const assistant: OpenAICompletionsAssistantMessageParam = param;
		for (const field of DEEPSEEK_REASONING_FIELDS) {
			const reasoning = assistant[field];
			if (reasoning !== undefined) assistant[field] = neutralizeDeepseekSpecialTokens(reasoning);
		}
		for (const toolCall of assistant.tool_calls ?? []) {
			if (toolCall.type === "function") {
				toolCall.function.arguments = neutralizeDeepseekSpecialTokens(toolCall.function.arguments);
			}
		}
	}
}

// Find a trailing partial `<｜...` (or `<|...`) that has not yet been closed by a
// matching `｜>`/`|>`, so it can be held back until the next chunk arrives. A solo
// trailing `<` is also held in case it is the start of a new token.
function getTrailingPartialDeepseekToken(text: string): string {
	let bestIdx = -1;
	for (const delim of DEEPSEEK_OPEN_DELIMS) {
		const idx = text.lastIndexOf(delim);
		if (idx > bestIdx) bestIdx = idx;
	}
	if (bestIdx === -1) {
		return text.endsWith("<") ? "<" : "";
	}
	const tail = text.slice(bestIdx);
	if (tail.includes("｜>") || tail.includes("|>")) return "";
	// Cap the held-back length so a stray `<｜` in normal prose can't grow unboundedly.
	if (tail.length > 256) return "";
	return tail;
}
const OPENAI_COMPLETIONS_FIRST_EVENT_TIMEOUT_MESSAGE =
	"OpenAI completions stream timed out while waiting for the first event";
// How long to keep draining the stream after a `finish_reason` chunk arrived.
// Compliant hosts follow it (almost) immediately with an optional usage-only
// chunk and the `[DONE]` sentinel, so the window only ever elapses on hosts
// that hold the connection open after the response logically completed —
// without it the turn parks on `iterator.next()` until the idle watchdog
// converts the already-successful response into a timeout error.
const OPENAI_COMPLETIONS_POST_FINISH_GRACE_MS = 2_500;

const OPENAI_COMPLETIONS_ERROR_STATUS_BY_TYPE: Readonly<Record<string, number>> = {
	SERVICE_UNAVAILABLE: 503,
	TOO_MANY_REQUESTS: 429,
	REQUEST_TIMEOUT: 408,
};

function parseOpenAICompletionsErrorStatus(value: unknown): number | undefined {
	const status =
		typeof value === "number"
			? value
			: typeof value === "string" && /^\d{3}$/.test(value.trim())
				? Number(value)
				: undefined;
	return status !== undefined && Number.isInteger(status) && status >= 400 && status <= 599 ? status : undefined;
}

function createOpenAICompletionsStreamError(chunk: unknown, provider: string): Error | undefined {
	if (!chunk || typeof chunk !== "object") return undefined;
	const error = Reflect.get(chunk, "error");
	const flatMessage = Reflect.get(chunk, "message");
	const structuredError = error !== null && typeof error === "object";
	if (!structuredError && typeof error !== "string" && typeof flatMessage !== "string") return undefined;

	const parsed = AIError.OpenAIHttpError.parseEnvelope(chunk, undefined);
	const detail = parsed.detail ?? "Provider returned an in-band OpenAI completions stream error";
	if (!structuredError) {
		return new AIError.ProviderResponseError(detail, { provider, kind: "runtime" });
	}

	const typeValue = Reflect.get(error, "type");
	const codeValue = Reflect.get(error, "code");
	const type = typeof typeValue === "string" ? typeValue.trim() : undefined;
	const status =
		parseOpenAICompletionsErrorStatus(codeValue) ??
		(type ? OPENAI_COMPLETIONS_ERROR_STATUS_BY_TYPE[type.toUpperCase()] : undefined);
	if (status === undefined) {
		return new AIError.ProviderResponseError(detail, { provider, kind: "runtime" });
	}
	return new AIError.ProviderHttpError(`${status} ${detail}`, status, { code: parsed.code });
}

const streamOpenAICompletionsOnce = (
	model: Model<"openai-completions">,
	context: Context,
	options?: OpenAICompletionsOptions,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();

	(async () => {
		const startTime = performance.now();
		let firstTokenTime: number | undefined;

		const output: AssistantMessage = createInitialAssistantMessage(model.api, model.provider, model.id);
		let rawRequestDump: RawHttpRequestDump | undefined;
		const abortTracker = createAbortSourceTracker(options?.signal);
		const firstEventTimeoutAbortError = new AIError.StreamTimeoutError(
			OPENAI_COMPLETIONS_FIRST_EVENT_TIMEOUT_MESSAGE,
		);
		const { requestAbortController, requestSignal } = abortTracker;
		const onSseEvent = options?.onSseEvent;
		// Track the OpenAI `[DONE]` sentinel independently of `onSseEvent`: it is
		// the streaming protocol's terminal signal, so a stream that ends with it
		// completed by server agreement even when no `finish_reason` chunk arrived.
		// It arrives through `onDoneSentinel`, so the diagnostic observer below
		// stays unset (and raw wire-line capture off) when nobody listens.
		let sawDoneSentinel = false;
		const rawSseObserver = openAIRawSseObserver(onSseEvent, model);
		// Assigned once the block helpers exist (they are scoped to the `try`);
		// the catch handler uses it to close open blocks before emitting the
		// terminal error so both exit paths obey the same block lifecycle.
		let finishOpenBlocksOnError: () => void = () => {};

		try {
			const policy = resolveOpenAICompatForRequest(model, options, Boolean(context.tools?.length));
			const apiKey = options?.apiKey || getEnvApiKey(model.provider) || "";
			const idleTimeoutFallbackMs = model.compat.streamIdleTimeoutMs;
			const idleTimeoutMs = options?.streamIdleTimeoutMs ?? getOpenAIStreamIdleTimeoutMs(idleTimeoutFallbackMs);
			const firstEventTimeoutMs =
				options?.streamFirstEventTimeoutMs ??
				getOpenAIStreamFirstEventTimeoutMs(idleTimeoutMs, model.compat.streamFirstEventTimeoutMs);
			const requestTimeoutMs =
				firstEventTimeoutMs !== undefined && firstEventTimeoutMs > 0 ? firstEventTimeoutMs : undefined;
			const promptCacheSessionId = getOpenAIPromptCacheKey(options);
			const {
				copilotPremiumRequests,
				baseUrl,
				headers,
				query,
				requestHeaders,
				copilotCacheKey,
				copilotCacheSnapshot,
			} = createRequestSetup(
				model,
				context,
				apiKey,
				options?.headers,
				options?.initiatorOverride,
				promptCacheSessionId,
				options?.sessionId,
				// The family affinity key rides only an explicit prompt-cache
				// identity; the sessionId-derived cache-id fallback never does.
				options?.promptCacheKey ? promptCacheSessionId : undefined,
				resolveCacheAffinitySessionId(options),
				options?.serviceTier,
			);
			const premiumRequestsTotal = copilotPremiumRequests;
			let appliedStrictTools = false;
			const requestReasoningEffortFallbacks = new Map<string, OpenAIReasoningEffortFallback>();
			const attemptedReasoningEffortFallbacks = new Set<string>();
			let activeReasoningEffortFallbackKey: string | undefined;
			let activeRequestParams: OpenAICompletionsParams | undefined;
			let reasoningOpaqueReplay = false;
			let encryptedReasoningTrace = false;
			const providerSessionState = getOpenAICompletionsProviderSessionState(
				model,
				baseUrl,
				options?.providerSessionState,
			);
			const strictToolsScope = getOpenAIStrictToolsScope(model, baseUrl);
			let disableStrictTools = isStrictToolsDisabledForScope(providerSessionState, strictToolsScope);
			const trimmedBaseUrl = baseUrl.replace(/\/+$/, "");
			const completionsUrl = query
				? `${trimmedBaseUrl}/chat/completions?${new URLSearchParams(query)}`
				: `${trimmedBaseUrl}/chat/completions`;
			const createCompletionsStream = async (toolStrictModeOverride?: ToolStrictModeOverride) => {
				const effectiveToolStrictModeOverride = disableStrictTools ? "none" : toolStrictModeOverride;
				const builtParams = buildParams(model, context, options, effectiveToolStrictModeOverride);
				appliedStrictTools = builtParams.strictToolsApplied;
				reasoningOpaqueReplay = builtParams.reasoningOpaqueReplay;
				encryptedReasoningTrace = builtParams.encryptedReasoningTrace;
				let params = builtParams.params;
				// Tool-triggered suppression is a hard wire constraint; cached
				// enabled-effort negotiation must not overwrite its `none`.
				const reasoningEffortFallbackKey = builtParams.reasoningEffortFallbackAllowed
					? createOpenAIReasoningEffortFallbackKey("chat-completions", trimmedBaseUrl, params.model)
					: undefined;
				const requestReasoningEffortFallback =
					reasoningEffortFallbackKey === undefined
						? undefined
						: requestReasoningEffortFallbacks.has(reasoningEffortFallbackKey)
							? requestReasoningEffortFallbacks.get(reasoningEffortFallbackKey)
							: getOpenAIReasoningEffortFallback(providerSessionState, reasoningEffortFallbackKey);
				if (requestReasoningEffortFallback !== undefined) {
					applyOpenAIReasoningEffortFallback(params, requestReasoningEffortFallback);
				}
				activeReasoningEffortFallbackKey = reasoningEffortFallbackKey;
				const replacedParams = await options?.onPayload?.(params, model);
				if (replacedParams !== undefined) params = replacedParams as typeof params;
				if (model.provider === "stencil") stripStencilBodySpeed(params);
				activeRequestParams = params;
				rawRequestDump = {
					provider: model.provider,
					api: output.api,
					model: model.id,
					method: "POST",
					url: completionsUrl,
					headers: requestHeaders,
					body: params,
				};
				let requestTimeout: NodeJS.Timeout | undefined;
				if (requestTimeoutMs !== undefined) {
					requestTimeout = setTimeout(
						() => abortTracker.abortLocally(firstEventTimeoutAbortError),
						requestTimeoutMs,
					);
				}
				try {
					const headersWithTimeout = withStainlessTimeout(
						headers,
						options?.omitStainlessTimeoutHeader ? undefined : requestTimeoutMs,
					);
					const { events, response, requestId } = await postOpenAIStream<ChatCompletionChunk>({
						url: completionsUrl,
						headers: headersWithTimeout,
						body: params,
						signal: requestSignal,
						maxAttempts: options?.maxHttpAttempts,
						onRetry: retry => notifyProviderRetry(options, model, retry),
						fetch: wrapFetchForCopilotFallback(
							wrapFetchForRequestCompression(options?.fetch ?? fetch, model),
							model.provider === "github-copilot",
							resolveCopilotRequestIdentity(options?.headers),
							copilotCacheKey,
							copilotCacheSnapshot,
						),
						// Transient 408/429/5xx get Retry-After-aware transport retries.
						// The first-event watchdog above aborts `requestSignal`, which
						// bounds every attempt and backoff sleep — retries cannot
						// extend the deadline.
						// The kwargs-effort template render crash is deterministic: surface
						// it at once so the strip-kwarg fallback re-encodes the request.
						shouldRetryResponse: (response, bodyText) =>
							!isTemplateKwargReasoningEffortRenderFailure(params, response.status, bodyText),
						onSseEvent: rawSseObserver,
						onDoneSentinel: () => {
							sawDoneSentinel = true;
						},
					});
					responseHeaders = response.headers;
					// Disarm the first-event watchdog as soon as headers arrive — a slow
					// onResponse callback must not abort an already-connected stream.
					clearTimeout(requestTimeout);
					await notifyProviderResponse(options, response, model, requestId);
					return events;
				} finally {
					// Headers arrived (or the request failed); from here the
					// first-event deadline is enforced by `iterateWithIdleTimeout`.
					clearTimeout(requestTimeout);
				}
			};
			// droid CLI parity: cache-read details can arrive on the
			// `fireworks-cached-prompt-tokens` response header when the SSE body
			// omits `cached_tokens`; captured here for the usage parser.
			let responseHeaders: Headers | undefined;
			let openaiStream: AsyncIterable<ChatCompletionChunk>;
			try {
				openaiStream = await createCompletionsStream();
			} catch (error) {
				const capturedErrorResponse = error instanceof OpenAIHttpError ? error.captured : undefined;
				// A caller disable with a retained effort preference is still an
				// explicit disable: without this, a fieldless rejection of the
				// resulting `none` resolves to a delete-effort retry that gets
				// cached and strips later enabled turns.
				const isExplicitDisable = options?.disableReasoning === true;
				const reasoningEffortFallback =
					activeReasoningEffortFallbackKey && activeRequestParams && !requestSignal.aborted
						? resolveOpenAIReasoningEffortFallback(error, capturedErrorResponse, activeRequestParams, {
								explicitDisable: isExplicitDisable,
							})
						: undefined;
				if (reasoningEffortFallback !== undefined && activeReasoningEffortFallbackKey) {
					const retryMarker = `${activeReasoningEffortFallbackKey}:${String(reasoningEffortFallback)}`;
					if (attemptedReasoningEffortFallbacks.has(retryMarker)) throw error;
					attemptedReasoningEffortFallbacks.add(retryMarker);
					requestReasoningEffortFallbacks.set(activeReasoningEffortFallbackKey, reasoningEffortFallback);
					openaiStream = await createCompletionsStream();
					// Explicit-disable fallbacks stay per-request so a reasoning-off
					// side request cannot downgrade later normal turns sharing
					// the session state.
					if (!isExplicitDisable) {
						rememberOpenAIReasoningEffortFallback(
							providerSessionState,
							activeReasoningEffortFallbackKey,
							reasoningEffortFallback,
						);
					}
				} else if (
					model.compat.retryWithoutStrictOnGrammarError &&
					!disableStrictTools &&
					isCompiledGrammarTooLargeStrictError(error, capturedErrorResponse)
				) {
					if (disableStrictToolsForScope(providerSessionState, strictToolsScope)) {
						reportProviderLatch(options, model, "strict-tools");
					}
					disableStrictTools = true;
					openaiStream = await createCompletionsStream("none");
				} else {
					if (
						!shouldRetryWithoutStrictTools(error, capturedErrorResponse, {
							model,
							strictToolsApplied: appliedStrictTools,
							tools: context.tools,
						})
					) {
						throw error;
					}
					// Remember the rejection for the rest of the session so every
					// subsequent request doesn't pay a strict-400 + retry round-trip.
					if (disableStrictToolsForScope(providerSessionState, strictToolsScope)) {
						reportProviderLatch(options, model, "strict-tools");
					}
					disableStrictTools = true;
					openaiStream = await createCompletionsStream("none");
				}
			}
			if (premiumRequestsTotal !== undefined) {
				output.usage.premiumRequests = premiumRequestsTotal;
			}
			stream.push({ type: "start", partial: output });

			// Some OpenAI-compatible DeepSeek hosts (including NVIDIA NIM and DeepSeek's
			// native API) leak chat-template tool-call markers in `delta.content` even
			// though tool calls are also surfaced structurally. Strip the leaked markers
			// so users don't see raw `<｜...｜>` tokens.
			const stripDeepseekChatTemplateTokens = policy.stream.stripSpecialTokens === "deepseek";
			type ToolCallStreamBlock = ToolCall &
				StreamingPartialJsonCarrier & {
					partialArgs?: string | Record<string, unknown>;
					streamIndex?: number;
					[kStreamingLastParseLen]?: number;
				};
			type OpenAIStreamBlock = TextContent | ThinkingContent | ToolCallStreamBlock;
			const pendingToolCallBlocks: ToolCallStreamBlock[] = [];
			const toolCallBlockByIndex = new Map<number, ToolCallStreamBlock>();
			// Blocks born from an unkeyed multi-entry `tool_calls` array (no `id`,
			// no `index`), tracked by array offset so continuation chunks that omit
			// the entry name still route back to the sibling created earlier
			// instead of collapsing onto `currentBlock`.
			const unkeyedBatchBlocks: (ToolCallStreamBlock | undefined)[] = [];
			const clearUnkeyedBatchSlot = (block: ToolCallStreamBlock): void => {
				for (let index = 0; index < unkeyedBatchBlocks.length; index++) {
					if (unkeyedBatchBlocks[index] === block) unkeyedBatchBlocks[index] = undefined;
				}
			};
			let currentBlock: OpenAIStreamBlock | undefined;
			let messageThoughtSignature: GeminiMessageThoughtSignature | undefined;
			let reasoningOpaque: string | undefined;
			// Content blocks are append-only for the lifetime of the stream, so each
			// block's index is stable once pushed. Map block → index to keep the
			// per-delta contentIndex lookup O(1): a linear `indexOf` per delta turns a
			// long turn (many blocks × many deltas) quadratic, as openai-shared's
			// Responses decoder documents (issue #10605).
			const contentIndexByBlock = new Map<OpenAIStreamBlock, number>();
			const pushContentBlock = (block: OpenAIStreamBlock): void => {
				contentIndexByBlock.set(block, output.content.length);
				output.content.push(block);
			};
			const blockIndex = (block: OpenAIStreamBlock | undefined): number => {
				if (!block) return Math.max(0, output.content.length - 1);
				return contentIndexByBlock.get(block) ?? output.content.indexOf(block);
			};
			const finishToolCallBlock = (block: ToolCallStreamBlock): void => {
				if (block.partialArgs === undefined) return;
				const contentIndex = blockIndex(block);
				if (contentIndex < 0) return;
				// Object-shaped `partialArgs` came from MiniMax-compatible hosts that stream
				// `function.arguments` as an object. The per-chunk handler holds them with an
				// empty wire delta (see the object branch below) because emitting each chunk's
				// `JSON.stringify(rawArgs)` would feed concat-based downstream consumers
				// (proxy.ts, openai-chat-server, openai-responses-server, anthropic-messages-server)
				// an invalid concatenation like `{"input":"a"}{"input":"b"}`. Flush the final
				// merged object as one concat-safe delta now so those consumers reconstruct the
				// args correctly before observing `toolcall_end`.
				if (typeof block.partialArgs === "object" && !Array.isArray(block.partialArgs)) {
					const fullJson = JSON.stringify(block.partialArgs);
					if (fullJson.length > 0 && fullJson !== "{}") {
						stream.push({ type: "toolcall_delta", contentIndex, delta: fullJson, partial: output });
					}
				}
				block.arguments =
					typeof block.partialArgs === "string" ? parseToolCallArguments(block.partialArgs) : block.partialArgs;
				delete block.partialArgs;
				clearStreamingPartialJson(block);
				if (block.streamIndex !== undefined) {
					if (toolCallBlockByIndex.get(block.streamIndex) === block) {
						toolCallBlockByIndex.delete(block.streamIndex);
					}
					delete block.streamIndex;
				}
				const pendingIndex = pendingToolCallBlocks.indexOf(block);
				if (pendingIndex >= 0) pendingToolCallBlocks.splice(pendingIndex, 1);
				clearUnkeyedBatchSlot(block);
				stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: output });
			};
			const finishPendingToolCallBlocks = (): void => {
				for (const block of Array.from(pendingToolCallBlocks)) {
					finishToolCallBlock(block);
				}
			};
			const finishCurrentBlock = (block: OpenAIStreamBlock | undefined): void => {
				if (!block) return;
				const contentIndex = blockIndex(block);
				if (contentIndex < 0) return;
				if (block.type === "text") {
					stream.push({ type: "text_end", contentIndex, content: block.text, partial: output });
					return;
				}
				if (block.type === "thinking") {
					stream.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: output });
					return;
				}
				finishToolCallBlock(block);
			};
			finishOpenBlocksOnError = () => {
				flushHeldEncryptedReasoning();
				if (currentBlock?.type !== "toolCall") finishCurrentBlock(currentBlock);
				finishPendingToolCallBlocks();
			};
			const appendText = (text: string): void => {
				if (currentBlock?.type !== "text") {
					// Leave toolCall blocks pending across text transitions: chunks after
					// the first typically carry only `index`, so a finished (de-registered)
					// call would be reborn as a nameless phantom block when its arguments
					// resume. The stream-end sweep finalizes pending calls.
					if (currentBlock?.type !== "toolCall") finishCurrentBlock(currentBlock);
					currentBlock = { type: "text", text: "" };
					pushContentBlock(currentBlock);
					stream.push({ type: "text_start", contentIndex: blockIndex(currentBlock), partial: output });
				}
				currentBlock.text += text;
				stream.push({
					type: "text_delta",
					contentIndex: blockIndex(currentBlock),
					delta: text,
					partial: output,
				});
			};
			const openThinkingBlock = (signature?: string): ThinkingContent => {
				// Same as appendText: leave toolCall blocks pending so index-only
				// continuation deltas can still find them.
				if (currentBlock?.type !== "toolCall") finishCurrentBlock(currentBlock);
				// The wire marks no summaries here; `portable-reasoning` vouches per
				// family that this text is the full trace.
				const block: ThinkingContent = {
					type: "thinking",
					thinking: "",
					thinkingSignature: signature,
					summary: false,
				};
				currentBlock = block;
				pushContentBlock(block);
				stream.push({ type: "thinking_start", contentIndex: blockIndex(block), partial: output });
				return block;
			};
			const thinkingStream = new StreamingReasoning((thinking, previous, source) => {
				if (!firstTokenTime) firstTokenTime = performance.now();
				const signature = source === "inline" || source === "details" ? undefined : source;
				const block = previous && previous === currentBlock ? previous : openThinkingBlock(signature);
				block.thinking += thinking;
				stream.push({ type: "thinking_delta", contentIndex: blockIndex(block), delta: thinking, partial: output });
				return block;
			});
			// LiteLLM `thinking_blocks` entries each carry a text fragment, a
			// signature fragment, or a whole redacted block. A signature seals its
			// block, so text arriving after one opens the next block; signature
			// fragments concatenate like Anthropic `signature_delta`. The raw
			// signature lands in `thinkingSignature` for `encodeLiteLLMThinkingBlocks`.
			let liteLLMThinkingBlock: ThinkingContent | undefined;
			const appendLiteLLMThinkingBlock = (entry: unknown): void => {
				if (typeof entry !== "object" || entry === null) return;
				const type = Reflect.get(entry, "type");
				if (type === "redacted_thinking") {
					const data = Reflect.get(entry, "data");
					if (typeof data !== "string" || data.length === 0) return;
					flushHeldEncryptedReasoning();
					if (currentBlock?.type !== "toolCall") finishCurrentBlock(currentBlock);
					currentBlock = undefined;
					liteLLMThinkingBlock = undefined;
					output.content.push({ type: "redactedThinking", data });
					return;
				}
				if (type !== "thinking") return;
				const rawThinking = Reflect.get(entry, "thinking");
				const rawSignature = Reflect.get(entry, "signature");
				const thinking = typeof rawThinking === "string" ? rawThinking : "";
				const signature = typeof rawSignature === "string" ? rawSignature : "";
				if (!thinking && !signature) return;
				flushHeldEncryptedReasoning();
				if (!firstTokenTime) firstTokenTime = performance.now();
				let block = currentBlock === liteLLMThinkingBlock ? liteLLMThinkingBlock : undefined;
				if (!block || (thinking && block.thinkingSignature)) {
					block = openThinkingBlock();
					liteLLMThinkingBlock = block;
				}
				if (thinking) {
					block.thinking += thinking;
					stream.push({
						type: "thinking_delta",
						contentIndex: blockIndex(block),
						delta: thinking,
						partial: output,
					});
				}
				if (signature) block.thinkingSignature = (block.thinkingSignature ?? "") + signature;
				thinkingStream.observeSigned(block);
			};

			const appendTextDelta = (text: string): void => {
				if (!text) return;
				// Before the boundary: a hold that was not a trace replays into the
				// reconciler state its pushes were absorbed under.
				flushHeldEncryptedReasoning();
				thinkingStream.boundary(text);
				if (!firstTokenTime) firstTokenTime = performance.now();
				appendText(text);
			};
			// Tracks the last full cumulative reasoning snapshot per signature (the
			// reasoning field name) so dedup survives block transitions. Required
			// for MiniMax-M3: once `</think>` and visible text arrive, currentBlock
			// flips to "text", but later chunks keep carrying the same cumulative
			// `reasoning_content` snapshot. Without an external tracker the guard
			// below misses and the snapshot gets re-emitted as a fresh thinking
			// block after the answer has started.
			const lastCumulativeReasoning: Partial<Record<ReasoningField, string>> = {};
			const reasoningFields: readonly ReasoningField[] = reasoningOpaqueReplay
				? ["reasoning_text", "reasoning_content", "reasoning"]
				: ["reasoning_content", "reasoning", "reasoning_text"];
			// Encrypted reasoning traces (`rt1...`) arrive in the plain reasoning
			// fields but are opaque ciphertext, not thinking text. Hold deltas
			// while they can still be a trace so no fragment renders; a held
			// trace becomes a `redactedThinking` block (the encoder replays its
			// data). Anything else was a false start: every push the hold absorbed
			// replays verbatim, so the thinking stream is exactly what it would
			// have been without the hold. Callers pass the already-deduped delta
			// for cumulative-snapshot hosts, so snapshots feed the hold once.
			let heldEncryptedReasoning: string | undefined;
			// Producer field: the field the held text actually arrived on (the
			// last field to append new text). It owns mirror reconciliation —
			// deltas on any other field are checked against mirror offsets.
			// Replay field: preferred `sourceField` for the sealed trace,
			// adopted when the configured field mirrors the hold. Adoption must
			// never mutate the producer field, or later mirror fragments on
			// the adopted field skip reconciliation and append again.
			let heldEncryptedReasoningProducerField: ReasoningField | undefined;
			let heldEncryptedReasoningReplayField: ReasoningField | undefined;
			// Cross-frame mirror offsets into the held buffer, per field: a
			// mirrored copy arriving in later frames (same or differently
			// chunked) is already-covered held text, not a continuation.
			const heldMirrorOffsets: Partial<Record<ReasoningField, number>> = {};
			// The raw `(field, delta)` pushes the hold absorbed, mirrors included.
			let heldPushes: Array<readonly [ReasoningField, string]> = [];
			// Hold-shape state, tracked incrementally instead of re-testing the whole
			// buffer per fragment: concatenation builds a rope, and any regex on it
			// flattens the entire held text, which makes a long trace quadratic.
			// `heldHeaderLength` is the `rt1.<digits>.` header's length once it is
			// complete. `heldPadRemaining` is how many `=` the padding still takes
			// once it has started: base64 pads to a multiple of 4, so padding after
			// 2 mod 4 characters owes `==`, and a delta can end between the two. At
			// 0 the trace is closed and anything after it is not ciphertext.
			let heldHeaderLength = 0;
			let heldPadRemaining: number | undefined;
			const traceHeader = /^rt1\.\d+\./;
			const nonBase64Char = /[^A-Za-z0-9+/]/;
			const clearHeldEncryptedReasoning = (): void => {
				heldEncryptedReasoning = undefined;
				heldEncryptedReasoningProducerField = undefined;
				heldEncryptedReasoningReplayField = undefined;
				heldPushes = [];
				heldHeaderLength = 0;
				heldPadRemaining = undefined;
				for (const key of Object.keys(heldMirrorOffsets)) delete heldMirrorOffsets[key as ReasoningField];
			};
			const flushHeldEncryptedReasoning = (): void => {
				const held = heldEncryptedReasoning;
				const producerField = heldEncryptedReasoningProducerField;
				if (held === undefined || producerField === undefined) return;
				const pushes = heldPushes;
				const sourceField = heldEncryptedReasoningReplayField ?? producerField;
				clearHeldEncryptedReasoning();
				if (!isEncryptedReasoningTrace(held)) {
					for (const [field, delta] of pushes) thinkingStream.push(field, delta);
					return;
				}
				thinkingStream.boundary();
				if (currentBlock?.type !== "toolCall") finishCurrentBlock(currentBlock);
				currentBlock = undefined;
				output.content.push({ type: "redactedThinking", data: held, sourceField });
			};
			// The part of `delta` that is new to the hold. A field other than the
			// producer may only repeat held text it has already supplied, or catch up
			// and extend it.
			const newHeldText = (held: string, field: ReasoningField, delta: string): string => {
				if (field === heldEncryptedReasoningProducerField) return delta;
				const offset = heldMirrorOffsets[field] ?? 0;
				// Fully mirrored text (including a repeat snapshot once the
				// offset reaches the held length) carries nothing new; when
				// the mirror field is the configured reasoning field, adopt
				// it as the replay field so replay binds there. The producer
				// field stays put: later fragments on the mirror field must
				// keep reconciling against their offset.
				if (held.startsWith(delta, offset) || (offset === held.length && delta === held)) {
					heldMirrorOffsets[field] = Math.max(offset, Math.min(held.length, offset + delta.length));
					if (field === model.compat.reasoningContentField) heldEncryptedReasoningReplayField = field;
					return "";
				}
				// What remains is new text from a field that takes over as
				// producer. The old producer has consumed exactly the held
				// text, so record that: its next fragment must still dedupe
				// against the text it already supplied, not against offset 0.
				if (heldEncryptedReasoningProducerField !== undefined)
					heldMirrorOffsets[heldEncryptedReasoningProducerField] = held.length;
				const remaining = held.slice(offset);
				// Mirror catch-up extending past the held text: only the suffix beyond it is new.
				return remaining.length > 0 && delta.startsWith(remaining) ? delta.slice(remaining.length) : delta;
			};
			// Length of the longest prefix of `text` that continues the trace body:
			// base64 characters, then exactly the `=` padding their count implies
			// (`==` after 2 mod 4 characters, `=` after 3 mod 4, none otherwise).
			// Once that padding is complete the trace is closed, even if more
			// base64 characters follow. Base64 characters right after an unpadded
			// trace cannot be told from more ciphertext, so they are absorbed.
			const takeTraceBody = (text: string, bodyLength: number): number => {
				let characters = 0;
				let owed = heldPadRemaining ?? 0;
				if (heldPadRemaining === undefined) {
					const stop = text.search(nonBase64Char);
					characters = stop < 0 ? text.length : stop;
					const remainder = (bodyLength + characters) % 4;
					owed = remainder === 2 ? 2 : remainder === 3 ? 1 : 0;
				}
				let padding = 0;
				while (padding < owed && text.startsWith("=", characters + padding)) padding++;
				if (padding > 0) heldPadRemaining = owed - padding;
				return characters + padding;
			};
			// Absorb the longest prefix of `add` that keeps the held text a trace, or
			// the start of one. Returns its length; 0 leaves the hold untouched.
			const extendHeldTrace = (field: ReasoningField, add: string): number => {
				const held = heldEncryptedReasoning ?? "";
				let next: string;
				let taken: number;
				if (heldHeaderLength === 0) {
					// Header phase: `held` is at most a short `rt1.<digits>` prefix.
					next = held + add;
					const header = traceHeader.exec(next)?.[0];
					if (header === undefined) {
						if (!isEncryptedReasoningTracePrefix(next)) return 0;
						taken = add.length;
					} else {
						heldHeaderLength = header.length;
						const bodyStart = header.length - held.length;
						taken = bodyStart + takeTraceBody(add.slice(bodyStart), 0);
						next = next.slice(0, held.length + taken);
					}
				} else {
					taken = takeTraceBody(add, held.length - heldHeaderLength);
					if (taken === 0) return 0;
					next = held + add.slice(0, taken);
				}
				if (!firstTokenTime) firstTokenTime = performance.now();
				heldEncryptedReasoning = next;
				heldEncryptedReasoningProducerField = field;
				return taken;
			};
			const pushReasoningField = (field: ReasoningField, delta: string): void => {
				if (!encryptedReasoningTrace) {
					thinkingStream.push(field, delta);
					return;
				}
				let add = delta;
				if (heldEncryptedReasoning !== undefined) {
					heldPushes.push([field, delta]);
					add = newHeldText(heldEncryptedReasoning, field, delta);
				}
				// A delta can run past the trace (its padding, then prose; or a second
				// trace): seal the trace and treat the rest as a fresh delta.
				while (add) {
					const holding = heldEncryptedReasoning !== undefined;
					const taken = extendHeldTrace(field, add);
					const held = heldEncryptedReasoning;
					if (held === undefined) {
						thinkingStream.push(field, add);
						return;
					}
					if (!holding) heldPushes.push([field, add]);
					if (taken === add.length) return;
					const sealed = isEncryptedReasoningTrace(held);
					// A complete trace seals; anything else was a false start, and the
					// flush replays every held push, this delta included.
					flushHeldEncryptedReasoning();
					if (!sealed) return;
					add = add.slice(taken);
				}
			};

			let deepseekStripBuffer = "";
			const flushDeepseekStripBuffer = (final: boolean): void => {
				if (deepseekStripBuffer.length === 0) return;
				let flushable: string;
				if (final) {
					flushable = deepseekStripBuffer;
					deepseekStripBuffer = "";
				} else {
					const trailing = getTrailingPartialDeepseekToken(deepseekStripBuffer);
					flushable = deepseekStripBuffer.slice(0, deepseekStripBuffer.length - trailing.length);
					deepseekStripBuffer = trailing;
				}
				const stripped = stripDeepseekSpecialTokens(flushable);
				if (stripped && (stripped === flushable || stripped.trim().length > 0)) appendTextDelta(stripped);
			};
			const appendProcessedText = (processedText: string): void => {
				if (processedText.length === 0) return;
				if (stripDeepseekChatTemplateTokens) {
					deepseekStripBuffer += processedText;
					flushDeepseekStripBuffer(false);
				} else {
					appendTextDelta(processedText);
				}
			};
			const streamMarkupHealingPattern = policy.stream.markupHealingPattern;
			const streamMarkupHealing = streamMarkupHealingPattern
				? new StreamMarkupHealing({ pattern: streamMarkupHealingPattern, tools: context.tools })
				: undefined;
			const explicitReasoningDeltasMayBeCumulative = policy.stream.reasoningDeltasMayBeCumulative;
			// Retain the field marker even when `reasoning.text` supplied the readable block first.
			let mirroredReasoningField: ReasoningField | undefined;
			const receivedReasoningDetails: ReasoningDetail[] = [];
			let healedToolCallEmitted = false;
			const emitHealedToolCall = (call: HealedToolCall): void => {
				flushHeldEncryptedReasoning();
				thinkingStream.boundary();
				finishCurrentBlock(currentBlock);
				const block: ToolCall & { partialArgs: string } = {
					type: "toolCall",
					id: call.id,
					name: call.name,
					arguments: {},
					partialArgs: call.arguments,
				};
				block.arguments = parseStreamingJson(call.arguments);
				currentBlock = block;
				pushContentBlock(block);
				stream.push({ type: "toolcall_start", contentIndex: blockIndex(block), partial: output });
				stream.push({
					type: "toolcall_delta",
					contentIndex: blockIndex(block),
					delta: call.arguments,
					partial: output,
				});
				finishCurrentBlock(block);
				currentBlock = undefined;
				healedToolCallEmitted = true;
			};
			const emitHealingEvent = (event: StreamMarkupHealingEvent): void => {
				if (event.type === "text") {
					appendProcessedText(event.text);
				} else if (event.type === "thinking") {
					flushHeldEncryptedReasoning();
					thinkingStream.push("inline", event.thinking);
				} else if (event.type === "thinkingEnd") {
					thinkingStream.endInline();
				} else {
					emitHealedToolCall(event.call);
				}
			};
			const flushHealedToolCalls = (): void => {
				if (!streamMarkupHealing) return;
				const calls = streamMarkupHealing.drainCompleted();
				for (const call of calls) emitHealedToolCall(call);
			};

			// Terminal-chunk bookkeeping for the post-finish grace window below.
			// `streamFinishedAt` flips when a chunk carries `finish_reason`;
			// `sawUsagePayload` flips when a usage payload was parsed. Some
			// OpenAI-compatible servers send basic usage with `finish_reason` and
			// cache-read details in a trailing usage-only chunk, so only the
			// no-choice terminal path may break while those details are pending.
			let streamFinishedAt: number | undefined;
			let sawUsagePayload = false;
			let awaitTrailingUsageDetails = false;
			/** Server-declared repetition stop; classified after the finalization sweep. */
			let repetitionStop: string | undefined;
			let nativeFinishError: string | undefined;
			const reportsCopilotAiu = resolveCatalogPolicy(model).reportsAiu === true;
			let sawFinishReason = false;
			/** Copilot billing frame read so far: a later usage payload replaces `output.usage`, so it is re-attached. */
			let copilotAiu: AssistantMessage["usage"]["aiu"];
			// Only a reply that finished successfully is complete without its frame. After a failed finish
			// nothing is swallowed: a late error chunk still carries its status to the retry logic.
			const awaitingCopilotUsage = () =>
				reportsCopilotAiu &&
				sawFinishReason &&
				!copilotAiu &&
				output.stopReason !== "error" &&
				output.stopReason !== "aborted";
			const applyUsagePayload = (rawUsage: object): void => {
				output.usage = parseChunkUsage(
					rawUsage,
					model,
					output.usage.premiumRequests ?? premiumRequestsTotal,
					output.timestamp,
					parseFireworksCachedPromptTokens(responseHeaders),
				);
				if (copilotAiu) output.usage.aiu = copilotAiu;
				sawUsagePayload = true;
				awaitTrailingUsageDetails = !hasPositiveCacheReadTokenField(rawUsage);
			};
			// Copilot reports the per-request AI-credit charge as a top-level `copilot_usage` field of the
			// chunk that finishes the response (or of the trailing usage-only chunk). Gemini repeats an
			// all-zero placeholder on every earlier chunk, so the frame is only read once the reply is
			// complete: taken earlier, a reply cut off mid-stream would record zero credits instead of an
			// unknown charge. The field is Copilot-specific, so a finish-chunk frame is recorded on any
			// row whose host sends one; `reports-aiu` only decides whether a finished reply without one
			// counts as unknown spend and waits for a trailing usage-only chunk. Unmarked rows add no
			// billing wait, but still read a trailing frame if the existing token-usage drain reaches it.
			const applyCopilotUsage = (source: unknown): void => {
				applyCopilotUsageFrame(output.usage, source);
				copilotAiu = output.usage.aiu ?? copilotAiu;
			};
			const timedOpenaiStream = iterateWithIdleTimeout(openaiStream, {
				idleTimeoutMs,
				firstItemTimeoutMs: firstEventTimeoutMs,
				firstItemErrorMessage: OPENAI_COMPLETIONS_FIRST_EVENT_TIMEOUT_MESSAGE,
				errorMessage: "OpenAI completions stream stalled while waiting for the next event",
				onIdle: () => requestAbortController.abort(),
				onFirstItemTimeout: () => abortTracker.abortLocally(firstEventTimeoutAbortError),
				abortSignal: options?.signal,
				isProgressItem: isOpenAICompletionsProgressChunk,
			});
			const terminalAwareStream = iterateWithTerminalGrace(timedOpenaiStream, {
				finishedAtMs: () => streamFinishedAt,
				graceMs: OPENAI_COMPLETIONS_POST_FINISH_GRACE_MS,
				// The inner idle-timeout generator is parked mid-`next()` when the
				// grace window closes, so abort the transport to settle that read
				// and release the socket immediately (a queued `.return()` alone
				// would wait on the never-arriving next chunk).
				onGraceEnd: () => requestAbortController.abort(),
				awaitDrainOnReturn: options?.waitForTerminalDrain,
			});
			// A read failure while only the billing frame is outstanding (response body reset, a
			// stalled read) ends the wait instead of failing a reply that is already complete; the
			// reply is then reported as unknown spend, exactly as when the frame never arrives. This is
			// the rejected-`next()` twin of the late error chunk below. Before a finish, after a failed
			// finish, and for a caller cancellation the failure is rethrown.
			const billingWaitAwareStream = {
				async next() {
					try {
						return await terminalAwareStream.next();
					} catch (error) {
						if (!awaitingCopilotUsage() || abortTracker.getLocalAbortReason() || abortTracker.wasCallerAbort()) {
							throw error;
						}
						return { done: true as const, value: undefined };
					}
				},
				return: (value?: undefined) => terminalAwareStream.return(value),
				[Symbol.asyncIterator]() {
					return this;
				},
			};
			for await (const chunk of billingWaitAwareStream) {
				if (!chunk || typeof chunk !== "object") continue;
				// Rate-limit/overload bodies sent inside an HTTP 200 stream (Azure,
				// LiteLLM-style aggregators, some gates) arrive as an `error` member or
				// a bare `{ code, status }` chunk. This probe runs first: the legacy
				// stream-error guard below turns *any* object `error` member into a
				// statusless `ProviderResponseError`, so if it went first no throttle
				// envelope would ever reach the in-band classifier.
				//
				// Invariants (body-error.ts): the status is read only from error
				// `status`/`code` fields and restricted to 429/5xx — never derived from
				// prose, so a body mentioning 401/403 stays out of the auth lane — and a
				// synthesized message is never opaque, so an unreadable body cannot burn
				// a credential. Envelopes that are not a recognised throttle return
				// `undefined` and keep their pre-existing handling.
				const inBand = AIError.createInBandProviderError(chunk);
				const streamError = inBand ?? createOpenAICompletionsStreamError(chunk, model.provider);
				// A reply that already finished and is only waiting for its billing frame is
				// complete: a late error chunk ends that wait instead of failing the turn (the
				// reply is then reported as unknown spend). An error before the finish, or after a
				// failed one, still throws.
				if (streamError) {
					if (awaitingCopilotUsage()) break;
					throw streamError;
				}

				// OpenAI documents ChatCompletionChunk.id as the unique chat completion identifier,
				// and each chunk in a streamed completion carries the same id.
				output.responseId ||= chunk.id;

				// Aggregators (OpenRouter, Vercel AI Gateway, …) report the upstream
				// provider that actually served the request via a top-level `provider`
				// field present on every chunk. Capture the first non-empty value so
				// callers can attribute routing without re-parsing the raw stream.
				if (!output.upstreamProvider) {
					const upstreamProvider = (chunk as ProviderAttributedChatCompletionChunk).provider;
					output.upstreamProvider =
						typeof upstreamProvider === "string" && upstreamProvider.length > 0 ? upstreamProvider : undefined;
				}

				if (chunk.usage) {
					applyUsagePayload(chunk.usage);
				}
				if (model.provider === "stencil" && chunk.service_tier != null) {
					output.serviceTier =
						recordStencilServedTier(model, output.usage, chunk.service_tier) ?? output.serviceTier;
				}

				const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
				if (!choice) {
					// Trailing usage-only chunk (`stream_options.include_usage`) after
					// `finish_reason`: the response is complete — stop pulling instead
					// of waiting for `[DONE]`/close from hosts that never send either.
					// `iterateWithTerminalGrace` drains the tail in the background so
					// compliant hosts still get to relay `[DONE]` before the socket closes.
					// The usage payload is already applied above. Only an explicit finish
					// makes a no-choice chunk eligible for Copilot billing.
					// A frame is never expected after the trailing usage chunk: that chunk closes the stream.
					if (sawFinishReason) applyCopilotUsage(chunk);
					if (streamFinishedAt !== undefined && sawUsagePayload && (chunk.usage || !awaitingCopilotUsage())) break;
					continue;
				}

				if (!chunk.usage) {
					const choiceUsage = (choice as OpenAICompletionsChoiceUsage).usage;
					if (typeof choiceUsage === "object" && choiceUsage !== null) {
						applyUsagePayload(choiceUsage);
					}
				}

				if (choice.finish_reason) {
					sawFinishReason = true;
					applyCopilotUsage(chunk);
				}
				// A server-declared repetition stop completes the response, so it takes
				// the same terminal bookkeeping a `finish_reason` chunk would. The
				// classification itself is deferred to just before the error checks
				// below: `output.content` is not final until the block sweep has run.
				// Latched: a trailing frame without the signal must not clear the one
				// an earlier chunk carried.
				repetitionStop ??= detectRepetitionStop(choice);
				if (repetitionStop) streamFinishedAt ??= Date.now();

				// Gateways may normalize an upstream failure to stop/tool_calls. Latch
				// the explicit native failure so trailing finishes cannot revive it.
				nativeFinishError ??= getNativeFinishReasonError(
					(choice as OpenAICompletionsNativeFinishChoice).native_finish_reason,
				);
				if (nativeFinishError) {
					output.stopReason = "error";
					output.errorMessage = nativeFinishError;
					streamFinishedAt ??= Date.now();
				} else if (choice.finish_reason) {
					const finishReasonResult = mapStopReason(choice.finish_reason);
					output.stopReason = finishReasonResult.stopReason;
					if (finishReasonResult.errorMessage) {
						output.errorMessage = finishReasonResult.errorMessage;
					}
					streamFinishedAt ??= Date.now();
				}

				if (choice.delta) {
					const deltaRecord = choice.delta as Record<string, unknown>;
					if (reasoningOpaqueReplay) {
						const opaque = deltaRecord.reasoning_opaque;
						// Interleaved reasoning can send a new state at each tool call, with
						// or without its text. Empty values never clear the latest state.
						if (typeof opaque === "string" && opaque.length > 0) reasoningOpaque = opaque;
					}
					const rawReasoningDetails = (choice.delta as OpenAICompletionsDeltaWithReasoningDetails)
						.reasoning_details;
					const reasoningDetails = Array.isArray(rawReasoningDetails)
						? rawReasoningDetails.filter(
								(detail): detail is ReasoningDetail => typeof detail === "object" && detail !== null,
							)
						: [];
					let reasoningDetailsText = "";
					for (const detail of reasoningDetails) {
						if (detail.type === "reasoning.text" && typeof detail.text === "string") {
							reasoningDetailsText += detail.text;
						}
					}

					// LiteLLM mirrors Anthropic thinking into both `reasoning_content`
					// and `thinking_blocks`; only the latter carries the signature, so
					// it wins and the text alias is skipped to avoid duplication.
					const liteLLMThinkingBlocks = getLiteLLMThinkingBlocksDelta(choice.delta);
					// Mistral's native reasoning is embedded in content parts.
					// When a chunk also carries a top-level reasoning alias, prefer
					// the typed parts to avoid replaying the same thinking twice.
					const mistralContent: unknown = model.compat.mistralReasoningContentParts
						? choice.delta.content
						: undefined;
					const mistralParts = Array.isArray(mistralContent)
						? (mistralContent as Array<{ type?: unknown; text?: unknown; thinking?: unknown } | null>)
						: undefined;
					const hasTypedThinking = mistralParts?.some(
						part =>
							part?.type === "thinking" &&
							Array.isArray(part.thinking) &&
							part.thinking.some(
								inner => inner?.type === "text" && typeof inner.text === "string" && inner.text.length > 0,
							),
					);
					if (liteLLMThinkingBlocks) {
						for (const entry of liteLLMThinkingBlocks) appendLiteLLMThinkingBlock(entry);
					} else if (!hasTypedThinking) {
						// Mirrored second fields in the same chunk route through
						// `pushReasoningField`, whose mirror reconciliation drops
						// already-held text and passes genuinely new text through.
						for (const field of reasoningFields) {
							const raw = deltaRecord[field];
							if (typeof raw !== "string" || !raw) continue;
							let delta = raw;
							if (explicitReasoningDeltasMayBeCumulative) {
								const prior = lastCumulativeReasoning[field];
								if (prior && raw.startsWith(prior)) delta = raw.slice(prior.length);
								lastCumulativeReasoning[field] = raw;
							}
							if (!delta) continue;
							mirroredReasoningField ??= field;
							if (delta === reasoningDetailsText) {
								if (thinkingStream.source === "details") continue;
								reasoningDetailsText = "";
							}
							pushReasoningField(field, delta);
						}
						if (reasoningDetailsText) {
							flushHeldEncryptedReasoning();
							thinkingStream.push("details", reasoningDetailsText);
						}
					}
					if (mistralParts) {
						for (const part of mistralParts) {
							if (part?.type === "thinking" && Array.isArray(part.thinking)) {
								for (const inner of part.thinking as Array<{ type?: unknown; text?: unknown } | null>) {
									if (inner?.type === "text" && typeof inner.text === "string" && inner.text.length > 0) {
										flushHeldEncryptedReasoning();
										thinkingStream.push(MISTRAL_CONTENT_PARTS_SIGNATURE, inner.text);
									}
								}
							} else if (part?.type === "text" && typeof part.text === "string") {
								if (streamMarkupHealing) {
									const hasStructuredToolCalls =
										Array.isArray(choice.delta.tool_calls) && choice.delta.tool_calls.length > 0;
									const events = hasStructuredToolCalls
										? streamMarkupHealing.feedEventsWithoutCalls(part.text)
										: streamMarkupHealing.feedEvents(part.text);
									for (const event of events) emitHealingEvent(event);
								} else {
									appendProcessedText(part.text);
								}
							}
						}
					}

					const normalizedDeltaText = mistralParts ? "" : normalizeStreamingContentText(choice.delta.content);
					if (normalizedDeltaText.length > 0) {
						if (!firstTokenTime) firstTokenTime = performance.now();
						const hasStructuredToolCalls =
							Array.isArray(choice.delta.tool_calls) && choice.delta.tool_calls.length > 0;

						if (streamMarkupHealing) {
							const healingEvents = hasStructuredToolCalls
								? streamMarkupHealing.feedEventsWithoutCalls(normalizedDeltaText)
								: streamMarkupHealing.feedEvents(normalizedDeltaText);
							for (const event of healingEvents) {
								emitHealingEvent(event);
							}
						} else {
							appendProcessedText(normalizedDeltaText);
						}
					}

					if (choice?.delta?.tool_calls && choice.delta.tool_calls.length > 0) {
						flushHeldEncryptedReasoning();
						thinkingStream.boundary();
						const toolCalls = choice.delta.tool_calls;
						// Pure tool-call responses never emit a text/thinking delta, so
						// without this stamp TTFT stays undefined for every turn that
						// begins with a structured call (measured: all toolUse-stop
						// rows on OpenAI-compatible gateways) and the usage row's
						// TTFT/tok/s figures silently degrade.
						if (!firstTokenTime) firstTokenTime = performance.now();
						for (let toolCallOffset = 0; toolCallOffset < toolCalls.length; toolCallOffset++) {
							const toolCall = toolCalls[toolCallOffset]!;
							const streamIndex = typeof toolCall.index === "number" ? toolCall.index : undefined;
							const incomingName = toolCall.function?.name || "";
							// Multi-entry `tool_calls` arrays without `id`/`index` — either the
							// opening chunk that carries per-entry names, or a continuation whose
							// entries are argument-only. Either way, route by array offset so
							// sibling calls stay isolated.
							const unkeyedBatchedArrayEntry = toolCalls.length > 1 && streamIndex === undefined && !toolCall.id;
							// A known id always wins: interleaved continuations resume their own call.
							// Otherwise reuse the block at this `index` unless the entry opens a new call —
							// a different id *and* a `function.name`. Some gateways (Gemini) stream every
							// parallel call at `index: 0` with distinct ids; others mint a fresh id per
							// argument fragment of one call, but only the opening fragment carries a name.
							let block = toolCall.id
								? pendingToolCallBlocks.find(candidate => candidate.id === toolCall.id)
								: undefined;
							const indexedBlock = streamIndex !== undefined ? toolCallBlockByIndex.get(streamIndex) : undefined;
							if (!block && indexedBlock && (!toolCall.id || !indexedBlock.id || !incomingName)) {
								block = indexedBlock;
							}
							if (!block && unkeyedBatchedArrayEntry) {
								const offsetBlock = unkeyedBatchBlocks[toolCallOffset];
								if (offsetBlock && offsetBlock.partialArgs !== undefined) block = offsetBlock;
							}
							if (
								!block &&
								!unkeyedBatchedArrayEntry &&
								currentBlock?.type === "toolCall" &&
								(!toolCall.id || currentBlock.id === toolCall.id)
							) {
								block = currentBlock;
							}

							if (!block) {
								if (currentBlock?.type !== "toolCall") finishCurrentBlock(currentBlock);
								block = {
									type: "toolCall",
									id: toolCall.id || "",
									name: incomingName,
									arguments: {},
									partialArgs: "",
									streamIndex,
								};
								if (streamIndex !== undefined) toolCallBlockByIndex.set(streamIndex, block);
								pendingToolCallBlocks.push(block);
								currentBlock = block;
								pushContentBlock(block);
								stream.push({
									type: "toolcall_start",
									contentIndex: blockIndex(block),
									partial: output,
								});
								if (unkeyedBatchedArrayEntry) unkeyedBatchBlocks[toolCallOffset] = block;
							} else {
								// Resuming a pending call after interleaved text/thinking:
								// close the text/thinking block we drifted into.
								if (currentBlock !== block && currentBlock && currentBlock.type !== "toolCall") {
									finishCurrentBlock(currentBlock);
								}
								currentBlock = block;
								// Rebind the index so id-less continuations follow the call that last spoke on it.
								if (streamIndex !== undefined && toolCallBlockByIndex.get(streamIndex) !== block) {
									block.streamIndex = streamIndex;
									toolCallBlockByIndex.set(streamIndex, block);
								}
							}

							if (toolCall.id) block.id = toolCall.id;
							if (incomingName) block.name = incomingName;
							const extraContent = getGeminiThoughtSignatureExtraContent(Reflect.get(toolCall, "extra_content"));
							if (extraContent) {
								block.thoughtSignature = mergeStoredGeminiSignature(block.thoughtSignature, {
									perCall: extraContent,
								});
							}
							const functionSignature = getGeminiFunctionThoughtSignature(toolCall);
							if (functionSignature) {
								block.thoughtSignature = mergeStoredGeminiSignature(block.thoughtSignature, {
									function: functionSignature,
								});
							}
							let delta = "";
							// The OpenAI SDK types `function.arguments` as a JSON string, but MiniMax-compatible
							// hosts stream a fully-formed object instead. Model both shapes so the branches below
							// narrow honestly rather than widening through `unknown`.
							const rawArgs = toolCall.function?.arguments as string | Record<string, unknown> | undefined;
							if (typeof rawArgs === "string") {
								if (rawArgs.length > 0) {
									delta = rawArgs;
									const prev = typeof block.partialArgs === "string" ? block.partialArgs : "";
									block.partialArgs = prev + rawArgs;
									setStreamingPartialJson(block, block.partialArgs);
									const throttled = parseStreamingJsonThrottled(
										block.partialArgs,
										block[kStreamingLastParseLen] ?? 0,
									);
									if (throttled) {
										block.arguments = throttled.value;
										block[kStreamingLastParseLen] = throttled.parsedLen;
									}
								}
							} else if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
								// MiniMax-compatible hosts stream `function.arguments` as an object instead of the
								// OpenAI JSON-string contract. Most chunks carry the complete object in one delta,
								// but cannot rely on that: replacing per-chunk drops earlier keys (and earlier
								// string content for the same key) when the host fragments the args across deltas.
								// Deep-merge into the accumulated object. Strings and arrays detect
								// cumulative-vs-delta semantics by prefix, nested objects merge by key, and
								// prototype-polluting keys are ignored before storing or comparing values.
								//
								// `delta` stays empty here: emitting `JSON.stringify(rawArgs)` per chunk feeds
								// downstream concat-based accumulators (proxy.ts, openai-chat-server,
								// openai-responses-server, anthropic-messages-server) an invalid sequence like
								// `{"input":"a"}{"input":"b"}`. The merged object is flushed as a single
								// concat-safe delta in `finishToolCallBlock` before `toolcall_end` instead.
								const prev =
									block.partialArgs !== null &&
									typeof block.partialArgs === "object" &&
									!Array.isArray(block.partialArgs)
										? (block.partialArgs as Record<string, unknown>)
										: undefined;
								const merged = mergeStreamingArgumentObjects(prev, rawArgs);
								block.partialArgs = merged;
								block.arguments = merged;
							}
							stream.push({
								type: "toolcall_delta",
								contentIndex: blockIndex(block),
								delta,
								partial: output,
							});
						}
					}

					for (const detail of reasoningDetails) {
						if (!output.upstreamModel) output.upstreamModel = servedModelFromOpenRouterReasoning(detail);
						accumulateReasoningDetail(receivedReasoningDetails, detail);
						// An encrypted entry also stays on the tool call it names (blob in
						// OpenRouter's `data` or Bifrost's `signature`): a pass that rewrites the
						// turn's thinking or arguments drops the envelope, and an unchanged call
						// must keep its signature.
						if (detail.type !== "reasoning.encrypted" || !detail.id || !(detail.data ?? detail.signature)) {
							continue;
						}
						const matchingToolCall = output.content.find(
							(block): block is ToolCall => block.type === "toolCall" && block.id === detail.id,
						);
						if (matchingToolCall) {
							matchingToolCall.thoughtSignature = mergeStoredGeminiSignature(matchingToolCall.thoughtSignature, {
								perCall: detail,
							});
						}
					}

					const incomingMessageThoughtSignature = getGeminiMessageThoughtSignature(choice.delta);
					if (incomingMessageThoughtSignature) messageThoughtSignature = incomingMessageThoughtSignature;
					if (messageThoughtSignature) {
						for (const block of output.content) {
							if (block.type !== "toolCall") continue;
							block.thoughtSignature = mergeStoredGeminiSignature(block.thoughtSignature, {
								message: {
									[messageThoughtSignature.field]: messageThoughtSignature.signature,
								},
							});
							messageThoughtSignature = undefined;
							break;
						}
					}
				}

				// If usage arrived on the finish chunk without cache-read fields,
				// keep draining through the grace window for vLLM-style trailing
				// usage details instead of finalizing the incomplete accounting.
				// Keep the existing grace window open for a pending billing frame
				// even if token usage on the finish chunk is already complete.
				if (
					streamFinishedAt !== undefined &&
					sawUsagePayload &&
					!awaitTrailingUsageDetails &&
					!awaitingCopilotUsage()
				)
					break;
			}

			if (streamMarkupHealing) {
				for (const event of streamMarkupHealing.flushEvents()) {
					emitHealingEvent(event);
				}
				flushHealedToolCalls();
				if (healedToolCallEmitted && output.stopReason === "stop") {
					// Hosts that leak tool-call templates often still report
					// `finish_reason: stop` for the surrounding turn. Promote
					// only that natural-completion finish — leave `error`,
					// `length`, `aborted`, etc. untouched.
					output.stopReason = "toolUse";
				}
			}

			if (stripDeepseekChatTemplateTokens) {
				flushDeepseekStripBuffer(true);
			}

			// Detect premature stream closure before the normal block-finalization
			// sweep. Throwing after that sweep would make the error handler emit a
			// second text_end/thinking_end for the same partial block.
			//
			// Only a genuine truncation — transport EOF with neither a
			// `finish_reason` chunk nor the `[DONE]` sentinel — is incomplete. A
			// stream terminated by `[DONE]` completed by server agreement; some
			// OpenAI-compatible hosts omit or `null` the `finish_reason` and rely on
			// `[DONE]` alone, so finalize those as the default `stop`
			// (mapStopReason(null)) instead of surfacing a false incomplete-stream
			// error and retrying every turn.
			if (
				streamFinishedAt === undefined &&
				!sawDoneSentinel &&
				(output.content.length > 0 || heldEncryptedReasoning !== undefined)
			) {
				throw new AIError.ProviderResponseError(
					"OpenAI completions stream closed before a finish_reason was received",
					{ provider: model.provider, kind: "incomplete-stream" },
				);
			}

			// Store message-level reasoning replay data on the first thinking block
			// carrying only a source marker. Use an empty thinking block if needed,
			// but leave a turn with no other content eligible for empty-stop retry
			// and never persist turn-scoped opaque state from errored/aborted turns.
			const failedTurn =
				output.stopReason === "error" ||
				output.stopReason === "aborted" ||
				abortTracker.getLocalAbortReason() !== undefined ||
				abortTracker.wasCallerAbort();
			const persistReasoningOpaque = failedTurn ? undefined : reasoningOpaque;
			flushHeldEncryptedReasoning();
			if (receivedReasoningDetails.length > 0 || persistReasoningOpaque !== undefined) {
				// Bind replay state to the actual reasoning field, not an earlier
				// inline block that came through the markup healer.
				let holder: ThinkingContent | undefined;
				for (const block of output.content) {
					if (block.type !== "thinking") continue;
					if (isReasoningField(block.thinkingSignature)) {
						holder = block;
						break;
					}
					if (block.thinkingSignature === undefined) holder ??= block;
				}
				const stored: ReasoningDetailsSignature = { reasoningOpaque: persistReasoningOpaque };
				if (receivedReasoningDetails.length > 0) stored.reasoningDetails = receivedReasoningDetails;
				const holderField = holder?.thinkingSignature;
				const field = isReasoningField(holderField) ? holderField : mirroredReasoningField;
				if (field) stored.field = field;
				if (holder) holder.thinkingSignature = JSON.stringify(stored);
				else if (
					receivedReasoningDetails.length > 0 ? output.content.length > 0 : hasVisibleAssistantContent(output)
				) {
					openThinkingBlock(JSON.stringify(stored));
				}
			}

			if (currentBlock?.type === "toolCall") {
				finishPendingToolCallBlocks();
			} else {
				finishCurrentBlock(currentBlock);
				finishPendingToolCallBlocks();
			}

			// Some OpenAI-compatible hosts stream structured `tool_calls` but report
			// `finish_reason: "stop"` instead of `"tool_calls"`. In the OpenAI contract a
			// tool call always means "execute and continue", so promote that
			// natural-completion finish to `toolUse` whenever the turn produced tool-call
			// blocks — the agent loop gates execution on the stop reason. `error`,
			// `length`, and `aborted` are intentionally left untouched. (Anthropic's
			// distinct `end_turn`-with-tool-calls "abandon" semantics live in its own
			// provider and correctly keep `stop`.)
			if (output.stopReason === "stop" && output.content.some(b => b.type === "toolCall")) {
				output.stopReason = "toolUse";
			}

			if (
				policy.stream.emptyLengthFinishIsContextError &&
				output.stopReason === "length" &&
				!hasVisibleAssistantContent(output)
			) {
				output.stopReason = "error";
				output.errorMessage = EMPTY_OLLAMA_LENGTH_COMPLETION_MESSAGE;
			}
			const localAbortReason = abortTracker.getLocalAbortReason();
			if (localAbortReason) {
				throw localAbortReason;
			}
			if (abortTracker.wasCallerAbort()) {
				throw new AIError.AbortError();
			}

			if (output.stopReason === "aborted") {
				throw new AIError.AbortError();
			}

			// Checked before the generic `stopReason === "error"` throw so the flagged
			// error is the one that reaches `AIError.finalize` — that call rebuilds
			// `errorId` from the thrown error, so assigning the flag to `output` here
			// would be overwritten. The partial output is dropped rather than
			// committed or replayed into the retry; the guard's own loop error does
			// the same, because degenerate reasoning is replay garbage (#12525).
			if (repetitionStop) {
				output.content = [];
				clearHeldEncryptedReasoning();
				// The sweep above already closed every block. Clear the handle so the
				// catch's `finishOpenBlocksOnError` does not re-emit a `thinking_end`
				// against an index that no longer exists in the emptied content array.
				currentBlock = undefined;
				throw AIError.attach(
					new AIError.ProviderResponseError(`Provider reported a repetition stop: ${repetitionStop}`, {
						provider: model.provider,
						kind: "runtime",
					}),
					AIError.create(AIError.Flag.ThinkingLoop),
				);
			}
			if (output.stopReason === "error") {
				throw new AIError.ProviderResponseError(output.errorMessage || "Provider returned an error stop reason", {
					provider: model.provider,
					kind: "runtime",
				});
			}

			output.errorMessage = undefined;
			markMissingCopilotUsageFrame(model, output);
			finishStream(stream, output, output.stopReason, startTime, firstTokenTime);
		} catch (error) {
			// Close open blocks first so consumers tracking text_/thinking_/toolcall_
			// lifecycles never see orphaned starts on the error path. Best-effort: a
			// throw here must not prevent the terminal error event below.
			try {
				finishOpenBlocksOnError();
			} catch {}
			const capturedErrorResponse = error instanceof OpenAIHttpError ? error.captured : undefined;
			const result = await AIError.finalize(error, {
				api: model.api,
				provider: model.provider,
				abortTracker,
				rawRequestDump,
				capturedErrorResponse,
			});
			if (error instanceof OpenAIHttpError && AIError.isTransientStatus(result.status)) {
				transportExhaustedMessages.add(output);
			}
			// Some providers via OpenRouter include extra details here.
			const rawMetadata = readOpenRouterRawMetadata(capturedErrorResponse);
			const failure = rawMetadata ? { ...result, message: `${result.message}\n${rawMetadata}` } : result;
			// Applied first so the billing-frame bookkeeping sees the final finish state; `failStream`
			// re-applies the same values.
			applyFinalizeResult(output, failure);
			markMissingCopilotUsageFrame(model, output);
			failStream(stream, output, failure, startTime, firstTokenTime);
		}
	})();

	return stream;
};

/**
 * Custom APIs deliberately have no catalog compat type. Once an extension
 * explicitly delegates to this streamer, resolve the OpenAI wire policy on a
 * request-local clone while preserving the custom API id on the original model.
 */
function resolveOpenAICompletionsCompat(model: Model<"openai-completions">): Model<"openai-completions"> {
	if (model.compat !== undefined) return model;
	const compat = resolveModelPolicy({
		...model,
		api: "openai-completions",
		compat: model.compatConfig,
	}).compat;
	return { ...model, compat };
}

/**
 * Retries benign empty completions and transient provider failures only before
 * assistant output commits the attempt.
 */
export const streamOpenAICompletions: StreamFunction<"openai-completions"> = (model, context, options) => {
	const resolvedModel = resolveOpenAICompletionsCompat(model);
	return withReplaySafeStreamRetry(resolvedModel, context, options, streamOpenAICompletionsOnce, {
		retryEmptyCompletion: true,
		retryProviderErrors: options?.maxHttpAttempts === undefined,
		maxProviderErrorRetries: 1,
	});
};

function createRequestSetup(
	model: Model<"openai-completions">,
	context: Context,
	apiKey?: string,
	extraHeaders?: Record<string, string>,
	initiatorOverride?: MessageAttribution,
	promptCacheSessionId?: string,
	sessionId?: string,
	promptCacheAffinityKey?: string,
	affinitySessionId?: string,
	serviceTier?: ServiceTier,
): OpenAIRequestSetup & { baseUrl: string } {
	const apiVersion = $env.AZURE_OPENAI_API_VERSION || "2024-10-21";
	const deploymentName = parseAzureDeploymentNameMap($env.AZURE_OPENAI_DEPLOYMENT_NAME_MAP).get(model.id) ?? model.id;
	const setup = resolveOpenAIRequestSetup(model, {
		apiKey,
		serviceTier,
		extraHeaders,
		initiatorOverride,
		promptCacheSessionId,
		sessionId,
		promptCacheAffinityKey,
		affinitySessionId,
		messages: context.messages,
		defaultBaseUrl: "https://api.openai.com/v1",
		// Provider auth/header overlay: Kimi Code managed endpoints (`kimi-code-endpoint`
		// axis) require shared client attribution headers prepended before caller
		// headers. Kept here (not in the shared helper) because it is
		// provider-specific request setup.
		// ClinePass sends the mirrored Cline CLI identity; documented in wire/cline-pass.ts.
		prependHeaders: isKimiCodeEndpoint(model)
			? getKimiCommonHeaders
			: model.provider === "cline-pass"
				? () => clinePassClientHeaders(promptCacheSessionId)
				: undefined,
		alibabaCodingPlanAuth: true,
		azureChatCompletions: { apiVersion, deploymentName },
	});
	if (!setup.baseUrl) {
		throw new AIError.ConfigurationError("OpenAI request setup did not resolve a base URL");
	}
	return setup as OpenAIRequestSetup & { baseUrl: string };
}

function resolveOpenAICompatForRequest(
	model: Model<"openai-completions">,
	options: OpenAICompletionsOptions | undefined,
	hasTools: boolean,
): OpenAICompatPolicy {
	return resolveOpenAICompatPolicy(model, {
		endpoint: "chat-completions",
		reasoning: options?.reasoning,
		disableReasoning: options?.disableReasoning,
		toolChoice: mapToOpenAICompletionsToolChoice(options?.toolChoice),
		hasTools,
	});
}

function dropOpenRouterKimiForcedToolReasoning(
	params: OpenAICompletionsParams,
	_model: Model<"openai-completions">,
	policy: OpenAICompatPolicy,
): void {
	if (
		policy.reasoning.disableReason === "forced-tool-choice" &&
		policy.reasoning.disableMode === "openrouter-enabled-false" &&
		policy.compat.isOpenRouterHost
	) {
		delete params.reasoning;
	}
}

function hasActiveNativeKimiK3Reasoning(
	model: Model<"openai-completions">,
	options: OpenAICompletionsOptions | undefined,
): boolean {
	if (!model.compat.nativeKimiK3Reasoning || !model.reasoning) return false;
	return options?.reasoning !== undefined && !options.disableReasoning;
}

function isChatCompletionsPromptCacheableContentBlock(
	block: unknown,
): block is { type: "text" | "image_url" | "input_audio" | "file"; prompt_cache_breakpoint?: { mode: "explicit" } } {
	if (typeof block !== "object" || block === null || !("type" in block)) return false;
	return block.type === "text" || block.type === "image_url" || block.type === "input_audio" || block.type === "file";
}

function chatCompletionsPromptCacheBoundary(
	message: ChatCompletionMessageParam,
): OpenAIPromptCacheBoundary | undefined {
	if (message.role === "system" || message.role === "developer") return "instructions";
	if (message.role === "user") return "user";
	return message.role === "tool" ? "output" : undefined;
}

function markedChatCompletionsText(text: string): ChatCompletionContentPartText[] | undefined {
	return text ? [{ type: "text", text, prompt_cache_breakpoint: { mode: "explicit" } }] : undefined;
}

/** A copy of `message` with its last cacheable block marked; undefined when nothing in it can carry a breakpoint. */
function withChatCompletionsMessageBreakpoint(
	message: ChatCompletionMessageParam,
): ChatCompletionMessageParam | undefined {
	switch (message.role) {
		case "user": {
			const content =
				typeof message.content === "string"
					? markedChatCompletionsText(message.content)
					: withOpenAIPromptCacheBreakpoint(message.content, isChatCompletionsPromptCacheableContentBlock);
			return content && { ...message, content };
		}
		case "system":
		case "developer":
		case "tool": {
			const content =
				typeof message.content === "string"
					? markedChatCompletionsText(message.content)
					: withOpenAIPromptCacheBreakpoint(message.content, isChatCompletionsPromptCacheableContentBlock);
			return content && { ...message, content };
		}
		default:
			return undefined;
	}
}

function applyOpenAIChatCompletionsPromptCachePolicy(
	params: OpenAICompletionsParams,
	model: Model<"openai-completions">,
	options: OpenAICompletionsOptions | undefined,
): void {
	const promptCacheKey = getOpenAIPromptCacheKey(options);
	if (model.compat.supportsPromptCacheKey && promptCacheKey !== undefined) {
		params.prompt_cache_key = promptCacheKey;
	}

	const promptCache = options?.promptCache;
	if (!promptCache || resolveCacheRetention(options?.cacheRetention) === "none") return;
	if (!model.compat.supportsPromptCacheBreakpoints) {
		if (promptCache.mode === "explicit") {
			throw new AIError.ConfigurationError(
				`OpenAI explicit prompt caching is unsupported for ${model.provider}/${model.id}; enable compat.supportsPromptCacheBreakpoints only for a compatible endpoint.`,
			);
		}
		return;
	}

	if (promptCache.ttl === "12h") {
		throw new AIError.ConfigurationError(
			`OpenAI 12h prompt caching is only available on the Responses API; ${model.provider}/${model.id} uses Chat Completions.`,
		);
	}

	params.prompt_cache_key = promptCacheKey;
	params.prompt_cache_options = {
		mode: promptCache.mode,
		ttl: promptCache.ttl ?? model.compat.promptCacheBreakpointTtl,
	};
	if (promptCache.mode === "explicit" && promptCache.breakpoint !== "none")
		markOpenAIPromptCacheBoundaries(
			params.messages,
			chatCompletionsPromptCacheBoundary,
			withChatCompletionsMessageBreakpoint,
		);
}

function buildParams(
	model: Model<"openai-completions">,
	context: Context,
	options: OpenAICompletionsOptions | undefined,
	toolStrictModeOverride?: ToolStrictModeOverride,
): {
	params: OpenAICompletionsParams;
	toolStrictMode: AppliedToolStrictMode;
	strictToolsApplied: boolean;
	reasoningEffortFallbackAllowed: boolean;
	reasoningOpaqueReplay: boolean;
	encryptedReasoningTrace: boolean;
} {
	const initialPolicy = resolveOpenAICompatForRequest(model, options, Boolean(context.tools?.length));
	const initialCompat = initialPolicy.compat as ResolvedOpenAICompat;
	const cacheRetention = resolveCacheRetention(options?.cacheRetention);

	const requestModelId = resolveOpenAICompletionsModelId(model, options);
	const params: OpenAICompletionsParams = {
		model: requestModelId,
		messages: [],
		stream: true,
	};
	let toolStrictMode: AppliedToolStrictMode = "none";
	let strictToolsApplied = false;

	if (initialCompat.supportsUsageInStreaming !== false) {
		params.stream_options = { include_usage: true };
	}

	if (initialCompat.supportsStore) {
		params.store = false;
	}

	// OpenAI proprietary reasoning models (o-series, gpt-5+) reject explicit
	// sampling params with a 400 on every serving host (#5606).
	if (initialCompat.supportsSamplingParams) {
		if (options?.temperature !== undefined || options?.topP !== undefined || options?.topK !== undefined) {
			const allowed = resolveOpenAISamplingParameters(model, initialCompat.samplingParameters);
			if (options.temperature !== undefined && allowed.includes("temperature"))
				params.temperature = options.temperature;
			if (options.topP !== undefined && allowed.includes("top_p")) params.top_p = options.topP;
			if (options.topK !== undefined && allowed.includes("top_k")) params.top_k = options.topK;
		}
		if (options?.minP !== undefined) {
			params.min_p = options.minP;
		}
		if (initialCompat.supportsPenaltyAndStopParams) {
			if (options?.presencePenalty !== undefined) {
				params.presence_penalty = options.presencePenalty;
			}
			if (options?.repetitionPenalty !== undefined) {
				params.repetition_penalty = options.repetitionPenalty;
			}
			if (options?.frequencyPenalty !== undefined) {
				params.frequency_penalty = options.frequencyPenalty;
			}
		}
	}
	if (options?.stopSequences?.length && initialCompat.supportsPenaltyAndStopParams) {
		const seqs = options.stopSequences;
		params.stop = seqs.length === 1 ? seqs[0] : seqs.slice(0, 4);
	}
	applyOpenAIServiceTier(params, options?.serviceTier, model);

	if (context.tools?.length) {
		const builtTools = convertTools(context.tools, initialCompat, toolStrictModeOverride);
		params.tools = builtTools.tools;
		toolStrictMode = builtTools.toolStrictMode;
		strictToolsApplied = builtTools.strictToolsApplied;
	} else if (context.tools === undefined && hasToolHistory(context.messages)) {
		// Anthropic (via LiteLLM/proxy) requires the `tools` param when the conversation
		// contains tool_calls/tool_results, even when no tools are offered this turn.
		// Only inject the sentinel when the caller passed `context.tools = undefined`
		// (i.e. tools were not specified at all). An explicit `context.tools = []` means
		// the caller opted out of tools for this turn (as /btw and IRC background replies
		// do via AgentSession.runEphemeralTurn) — honour that intent and emit nothing,
		// so LiteLLM → Bedrock never sees an empty `toolConfig` block.
		params.tools = [];
	}

	if (options?.toolChoice && initialCompat.supportsToolChoice) {
		params.tool_choice = mapToOpenAICompletionsToolChoice(options.toolChoice);
	}
	const forcedToolName =
		typeof params.tool_choice === "object" && params.tool_choice !== null && "function" in params.tool_choice
			? params.tool_choice.function.name
			: undefined;
	if (
		typeof params.tool_choice === "object" &&
		params.tool_choice !== null &&
		!initialCompat.supportsNamedToolChoice
	) {
		// String-only hosts (llama.cpp, LM Studio) accept only none/auto/required,
		// so a named object degrades to "required". "required" alone lets the host
		// satisfy the hard choice with ANY advertised tool, defeating the named
		// force. When the forced tool is present, narrow the advertised tools to it
		// so "required" still enforces that specific call (mirrors the Ollama chat
		// transport's selectToolsForToolChoice). When it is absent, leave the full
		// list intact and let the absent-tool guard below drop the choice for an
		// unforced turn.
		if (
			forcedToolName !== undefined &&
			Array.isArray(params.tools) &&
			params.tools.some(tool => tool.type === "function" && tool.function.name === forcedToolName)
		) {
			params.tools = params.tools.filter(tool => tool.type === "function" && tool.function.name === forcedToolName);
		}
		params.tool_choice = "required";
	}
	if (
		forcedToolName !== undefined &&
		Array.isArray(params.tools) &&
		params.tools.some(tool => tool.type === "function" && tool.function.name === forcedToolName) &&
		hasActiveNativeKimiK3Reasoning(model, options)
	) {
		// Native K3 reasoning is incompatible with selecting a specific function.
		// Preserve the hard tool-use contract while letting K3 choose among tools.
		params.tool_choice = "required";
	}
	if (isForcedToolChoice(params.tool_choice) && !initialCompat.supportsForcedToolChoice) {
		// Some thinking-required OpenAI-compatible models reject forced
		// `tool_choice` while still accepting tools with the default auto
		// selector. Keep the tool available and let the model choose it.
		params.tool_choice = "auto";
	}

	if (
		(!Array.isArray(params.tools) || params.tools.length === 0) &&
		(params.tool_choice === "none" || isForcedToolChoice(params.tool_choice))
	) {
		// `tool_choice: "none"` with no tools to gate is redundant and also
		// trips LiteLLM → Bedrock: the proxy serializes the directive into a
		// `toolConfig` block, and Bedrock requires `toolConfig.tools` to be
		// non-empty whenever the conversation already holds `toolUse`/`toolResult`
		// content. Drop it whenever the resolved tools list is missing or empty.
		// Side-channel turns hit this: `/btw` and IRC background replies route
		// through `AgentSession.runEphemeralTurn`, which sets `context.tools = []`
		// and `toolChoice: "none"` (see packages/coding-agent/src/session/agent-session.ts).
		// The same empty-tools case applies after leftover-union quarantine: a
		// leftover `"required"` / named force would 400 just like the bad schema.
		delete params.tool_choice;
	}

	if (
		forcedToolName !== undefined &&
		(!Array.isArray(params.tools) ||
			!params.tools.some(tool => tool.type === "function" && tool.function.name === forcedToolName))
	) {
		// A forced named tool_choice is only valid when the same request offers
		// that function in `tools`. Active-tool filtering normally enforces this
		// before provider dispatch; this guard keeps raw provider callers from
		// emitting a self-inconsistent OpenAI-compatible payload.
		delete params.tool_choice;
	}

	if (shouldDropAutoToolChoiceForReasoning(model, initialCompat, params.tool_choice, options)) {
		delete params.tool_choice;
	}

	const finalPolicy = resolveOpenAICompatPolicy(model, {
		endpoint: "chat-completions",
		reasoning: options?.reasoning,
		disableReasoning: options?.disableReasoning,
		toolChoice: params.tool_choice,
		hasTools: Array.isArray(params.tools) && params.tools.length > 0,
	});
	const compat = finalPolicy.compat as ResolvedOpenAICompat;
	const emittedTools = Array.isArray(params.tools)
		? params.tools
				.filter((tool): tool is Extract<ChatCompletionTool, { type: "function" }> => tool.type === "function")
				.map(tool => tool.function)
		: [];
	const messages = convertMessages(model, context, compat, emittedTools);
	maybeAddAnthropicCacheControl(compat, messages);
	params.messages = messages;
	const outputToken = resolveOpenAIOutputTokenParam({
		field: compat.maxTokensField,
		maxTokens: options?.maxTokens,
		maxTokensExplicit: options?.maxTokensExplicit ?? options?.maxTokens !== undefined,
		modelMaxTokens: model.maxTokens,
		omitMaxOutputTokens: model.omitMaxOutputTokens ?? false,
		isOpenRouterHost: compat.isOpenRouterHost,
		alwaysSendMaxTokens: compat.alwaysSendMaxTokens,
		providerOutputClamp: resolveOpenAICompletionsOutputClamp(model, compat),
	});
	if (outputToken) {
		if (outputToken.field === "max_tokens") {
			params.max_tokens = outputToken.value;
		} else if (outputToken.field === "max_completion_tokens") {
			params.max_completion_tokens = outputToken.value;
		}
	}
	applyChatCompletionsToolStream(params, model, compat);

	applyChatCompletionsReasoningParams(params, model, compat, {
		...options,
		toolChoice: params.tool_choice,
		hasTools: Array.isArray(params.tools) && params.tools.length > 0,
	});
	dropOpenRouterKimiForcedToolReasoning(params, model, finalPolicy);

	applyOpenAIGatewayRouting(params, compat, cacheRetention !== "none");

	applyOpenAIExtraBody(params, compat.extraBody, {
		dropThinkingWhenReasoningEffort: compat.dropThinkingWhenReasoningEffort,
	});
	applyOpenAIChatCompletionsPromptCachePolicy(params, model, options);

	return {
		params,
		toolStrictMode,
		strictToolsApplied,
		reasoningEffortFallbackAllowed: finalPolicy.reasoning.disableReason !== "tools",
		reasoningOpaqueReplay: compat.reasoningOpaqueReplay,
		encryptedReasoningTrace: compat.encryptedReasoningTrace === true,
	};
}

/** droid CLI parity: the Factory completions route can report prompt-cache
 * hits via the `fireworks-cached-prompt-tokens` response header when the SSE
 * body omits `cached_tokens`. Returns a positive count or undefined. */
function parseFireworksCachedPromptTokens(headers: Headers | undefined): number | undefined {
	const raw = headers?.get("fireworks-cached-prompt-tokens");
	if (!raw) return undefined;
	const value = Number(raw);
	return Number.isFinite(value) && value > 0 ? value : undefined;
}

export function parseChunkUsage(
	rawUsage: object,
	model: Model<"openai-completions">,
	premiumRequests: number | undefined,
	timestamp?: number,
	cachedTokensHeader?: number,
): AssistantMessage["usage"] {
	const usageLike = rawUsage as OpenAICompletionsUsageLike;
	const rawPromptTokenDetails = usageLike.prompt_tokens_details;
	const promptTokenDetails =
		typeof rawPromptTokenDetails === "object" && rawPromptTokenDetails !== null
			? (rawPromptTokenDetails as OpenAICompletionsPromptTokenDetails)
			: undefined;
	const rawCompletionTokenDetails = usageLike.completion_tokens_details;
	const completionTokenDetails =
		typeof rawCompletionTokenDetails === "object" && rawCompletionTokenDetails !== null
			? (rawCompletionTokenDetails as OpenAICompletionsCompletionTokenDetails)
			: undefined;
	const completionTokens = usageLike.completion_tokens;
	const promptTokens = usageLike.prompt_tokens;
	const cachedTokens = usageLike.cached_tokens;
	const promptCacheHitTokens = usageLike.prompt_cache_hit_tokens;
	const promptCacheMissTokens = usageLike.prompt_cache_miss_tokens;
	const promptTokenCachedTokens = promptTokenDetails?.cached_tokens;
	const cachedContentTokenCount = usageLike.cachedContentTokenCount;
	const completionReasoningTokens = completionTokenDetails?.reasoning_tokens;
	const cacheWriteTokens = promptTokenDetails?.cache_write_tokens;
	const outputTokens = typeof completionTokens === "number" ? completionTokens : 0;
	// droid CLI parity: the Factory completions route can report prompt-cache
	// hits only through the `fireworks-cached-prompt-tokens` response header
	// when the body omits `cached_tokens` (the CLI's transport reads it as a
	// fallback for exactly that case). Body fields win when present.
	const bodyCachedTokens = firstPositiveNumber(
		cachedTokens,
		promptCacheHitTokens,
		promptTokenCachedTokens,
		cachedContentTokenCount,
	);
	const resolvedCachedTokens =
		bodyCachedTokens > 0 ||
		cachedTokens === 0 ||
		promptCacheHitTokens === 0 ||
		promptTokenCachedTokens === 0 ||
		cachedContentTokenCount === 0
			? bodyCachedTokens
			: typeof cachedTokensHeader === "number" && cachedTokensHeader > 0
				? cachedTokensHeader
				: 0;
	const accounting = calculateOpenAIUsageAccounting({
		promptTokens: typeof promptTokens === "number" ? promptTokens : 0,
		outputTokens,
		cachedTokens: resolvedCachedTokens,
		reasoningTokens: typeof completionReasoningTokens === "number" ? completionReasoningTokens : 0,
		cacheWriteOpenRouter: typeof cacheWriteTokens === "number" ? cacheWriteTokens : undefined,
		cacheWriteDeepSeek: typeof promptCacheMissTokens === "number" ? promptCacheMissTokens : undefined,
		hasDeepSeekCacheHitAndMiss: typeof promptCacheHitTokens === "number" && typeof promptCacheMissTokens === "number",
	});
	const usage: AssistantMessage["usage"] = {
		...accounting,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		...(premiumRequests !== undefined ? { premiumRequests } : {}),
	};
	calculateCost(model, usage, timestamp);
	if (resolveCatalogPolicy(model).reportsCompletionsCost === true) {
		applyReportedUsageCost(usage, usageLike.cost);
	} else {
		applyProviderReportedCost(model, usage, rawUsage);
	}
	return usage;
}

function maybeAddAnthropicCacheControl(compat: ResolvedOpenAICompat, messages: ChatCompletionMessageParam[]): void {
	if (compat.cacheControlFormat !== "anthropic") return;
	// Anthropic-style caching requires cache_control on a text part. Add a breakpoint
	// on the last message with text content so the cached prefix advances every
	// request. Tool results count: during a tool loop the request tail is
	// assistant(tool_calls) + tool, and anchoring on the turn's user message
	// would re-send every in-turn tool result uncached.
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role !== "user" && msg.role !== "assistant" && msg.role !== "developer" && msg.role !== "tool") continue;

		const content = msg.content;
		if (typeof content === "string") {
			if (content.trim().length === 0) continue;
			msg.content = [
				Object.assign({ type: "text" as const, text: content }, { cache_control: { type: "ephemeral" } }),
			];
			return;
		}

		if (!Array.isArray(content)) continue;

		// Find last non-empty text part and add cache_control. Empty assistant
		// content is valid for tool-call replay, but Anthropic/OpenRouter reject
		// empty text blocks once cache_control turns it into structured content.
		for (let j = content.length - 1; j >= 0; j--) {
			const part = content[j];
			if (part?.type === "text" && part.text.trim().length > 0) {
				Object.assign(part, { cache_control: { type: "ephemeral" } });
				return;
			}
		}
	}
}

/**
 * Whether every chat-completions request to `model` drops the thinking text of
 * its own prior turns: neither the base compat nor its `whenThinking` view
 * sends it. Blocks with a raw LiteLLM signature ({@link isLiteLLMThinkingSignature})
 * still replay in `thinking_blocks`.
 */
export function completionsDropsOwnThinking(
	model: { api?: string; reasoning?: boolean; compat?: Model["compat"] } | null | undefined,
): boolean {
	if (model?.api !== "openai-completions" || !model.compat) return false;
	const compat = model.compat as ResolvedOpenAICompat;
	// A row without a resolved replay flag can't tell; counting the thinking never undercounts.
	if (!("replayReasoningContent" in compat)) return false;
	return (
		!completionsSendsOwnThinking(model, compat) &&
		(compat.whenThinking === undefined || !completionsSendsOwnThinking(model, compat.whenThinking))
	);
}

/**
 * Replay the latest opaque state with the whole turn's summary, but only
 * to the exact model that issued it and never from errored/aborted turns.
 */
export function getReasoningOpaqueReplay(
	turn: AssistantMessage,
	model: Pick<Model, "api" | "provider" | "id"> | undefined,
	enabled: boolean,
): { opaque: string; text: string } | undefined {
	if (
		!enabled ||
		!model ||
		turn.stopReason === "error" ||
		turn.stopReason === "aborted" ||
		!isSameModelTurn(turn, model)
	) {
		return undefined;
	}
	let opaque: string | undefined;
	let text = "";
	for (const block of turn.content) {
		if (block.type !== "thinking") continue;
		const signature = block.thinkingSignature;
		const stored = parseReasoningDetailsSignature(signature);
		if (stored?.reasoningOpaque) opaque = stored.reasoningOpaque;
		if (signature === "reasoning_text" || stored?.field === "reasoning_text") text += block.thinking;
	}
	return opaque === undefined ? undefined : { opaque, text };
}

interface CompletionsToolCallIdCompat {
	requiresMistralToolIds?: boolean;
	usesOpenAIToolCallIdLimit?: boolean;
}

/** Normalize before dedup for foreign turns, or at encode time for the target's own turns. */
function normalizeCompletionsToolCallId(
	id: string,
	compat: CompletionsToolCallIdCompat | undefined,
	isSameModelSource: boolean,
): string {
	if (compat?.requiresMistralToolIds) return normalizeMistralToolId(id, true);
	// A pipe is a literal part of a same-model Chat Completions correlation ID.
	const pipe = isSameModelSource ? -1 : id.indexOf("|");
	if (pipe !== -1) return normalizeToolCallId(id.slice(0, pipe), OPENAI_TOOL_CALL_ID_MAX_LENGTH);
	return compat?.usesOpenAIToolCallIdLimit && id.length > OPENAI_TOOL_CALL_ID_MAX_LENGTH
		? id.slice(0, OPENAI_TOOL_CALL_ID_MAX_LENGTH)
		: id;
}

function convertCompletionsAudio(
	audio: AudioContent,
	supportsAudio: boolean,
): ChatCompletionContentPartInputAudio | ChatCompletionContentPartText {
	if (!supportsAudio) return { type: "text", text: NON_AUDIO_PLACEHOLDER };
	switch (audio.mimeType.toLowerCase()) {
		case "audio/wav":
		case "audio/x-wav":
		case "audio/wave":
			return { type: "input_audio", input_audio: { data: audio.data, format: "wav" } };
		case "audio/mpeg":
		case "audio/mp3":
			return { type: "input_audio", input_audio: { data: audio.data, format: "mp3" } };
		default:
			return { type: "text", text: "[audio omitted: Chat Completions requires WAV or MP3]" };
	}
}

export function convertMessages(
	model: Model<"openai-completions">,
	context: Context,
	compat: ResolvedOpenAICompat,
	declaredTools: readonly Pick<Tool, "name">[] | undefined = context.tools,
): ChatCompletionMessageParam[] {
	const params: ChatCompletionMessageParam[] = [];
	const reasoningPlaceholder = toolReasoningPlaceholder(compat);
	const supportsImages = isOpenAICompletionsVisionSupported(model);
	const supportsAudio = model.input.includes("audio");

	const maxNormalizedToolCallIdLength = compat.requiresMistralToolIds
		? 9
		: compat.usesOpenAIToolCallIdLimit
			? OPENAI_TOOL_CALL_ID_MAX_LENGTH
			: undefined;
	const duplicateToolCallIdSuffixPrefix = compat.requiresMistralToolIds ? "dup" : undefined;
	const declaredToolNames = collectDeclaredToolNames(declaredTools);
	const transformedMessages = transformMessages(
		context.messages,
		model,
		(id, _target, source) => normalizeCompletionsToolCallId(id, compat, isSameModelTurn(source, model)),
		{
			maxNormalizedToolCallIdLength,
			duplicateToolCallIdSuffixPrefix,
			targetCompat: compat,
			declaredToolNames,
		},
	);

	const remappedToolCallIds = new Map<string, string[]>();
	let generatedToolCallIdCounter = 0;

	const generateFallbackToolCallId = (seed: string): string => {
		generatedToolCallIdCounter += 1;
		const hash = Bun.hash(`${model.provider}:${model.id}:${seed}:${generatedToolCallIdCounter}`).toString(36);
		return `call_${hash}`;
	};

	const rememberToolCallId = (originalId: string, normalizedId: string): void => {
		const queue = remappedToolCallIds.get(originalId);
		if (queue) {
			queue.push(normalizedId);
			return;
		}
		remappedToolCallIds.set(originalId, [normalizedId]);
	};

	const consumeToolCallId = (originalId: string): string | null => {
		const queue = remappedToolCallIds.get(originalId);
		if (!queue || queue.length === 0) return null;
		const nextId = queue.shift() ?? null;
		if (queue.length === 0) remappedToolCallIds.delete(originalId);
		return nextId;
	};

	const ensureToolCallId = (rawId: string, seed: string, source?: AssistantMessage): string => {
		const normalized = normalizeCompletionsToolCallId(
			rawId,
			compat,
			source !== undefined && isSameModelTurn(source, model),
		);
		if (normalized.trim().length > 0) return normalized;
		return generateFallbackToolCallId(seed);
	};

	const systemPrompts = normalizeSystemPrompts(context.systemPrompt);
	if (systemPrompts.length > 0) {
		const useDeveloperRole = model.reasoning && compat.supportsDeveloperRole;
		const role = useDeveloperRole ? "developer" : "system";
		// Default to one block per ordered system prompt so the leading prefix
		// stays byte-identical between turns and the provider's KV cache can
		// reuse it. Hosts whose chat templates reject follow-up system messages
		// (Qwen via vLLM, MiniMax, Alibaba Dashscope, Qwen Portal, …) opt out
		// via `compat.supportsMultipleSystemMessages = false`; in that mode we
		// coalesce into a single message joined by `\n\n`.
		if (compat.supportsMultipleSystemMessages) {
			for (const systemPrompt of systemPrompts) {
				params.push({ role, content: systemPrompt });
			}
		} else {
			params.push({ role, content: systemPrompts.join("\n\n") });
		}
	}

	let lastRole: string | null = null;

	for (let i = 0; i < transformedMessages.length; i++) {
		const msg = transformedMessages[i];
		// Some providers (e.g. Mistral/Devstral) don't allow user messages directly after tool results
		// Insert a synthetic assistant message to bridge the gap
		if (
			compat.requiresAssistantAfterToolResult &&
			lastRole === "toolResult" &&
			(msg.role === "user" || msg.role === "developer")
		) {
			params.push({
				role: "assistant",
				content: "I have processed the tool results.",
			});
		}

		const devAsUser = !compat.supportsDeveloperRole;
		if (msg.role === "user" || msg.role === "developer") {
			const role = !devAsUser && msg.role === "developer" ? "developer" : "user";
			if (typeof msg.content === "string") {
				const text = msg.content.toWellFormed();
				if (text.trim().length === 0) continue;
				params.push({
					role: role,
					content: text,
				});
			} else {
				const content: ChatCompletionContentPart[] = [];
				let omittedImages = false;
				for (const item of flattenFallbackMediaBlocks(msg.content, true)) {
					if (item.type === "text") {
						const text = item.text.toWellFormed();
						if (text.trim().length === 0) continue;
						content.push({
							type: "text",
							text,
						} satisfies ChatCompletionContentPartText);
					} else if (item.type === "audio") {
						content.push(convertCompletionsAudio(item, supportsAudio));
					} else if (supportsImages) {
						if (isUnresolvedBlobRef(item.data) && !item.url) {
							content.push({ type: "text", text: UNRESOLVED_BLOB_IMAGE_PLACEHOLDER });
						} else {
							content.push({
								type: "image_url",
								image_url: {
									url: item.url ?? `data:${item.mimeType};base64,${item.data}`,
									// Chat Completions has no "original"; omit it (provider default).
									...(item.detail && item.detail !== "original" ? { detail: item.detail } : {}),
								},
							} satisfies ChatCompletionContentPartImage);
						}
					} else {
						omittedImages = true;
					}
				}
				if (omittedImages) {
					content.push({
						type: "text",
						text: NON_VISION_IMAGE_PLACEHOLDER,
					} satisfies ChatCompletionContentPartText);
				}
				if (content.length === 0) continue;
				params.push({
					role: "user",
					content,
				});
			}
		} else if (msg.role === "assistant") {
			const assistantMsg: OpenAICompletionsAssistantMessageParam = {
				role: "assistant",
				content: null,
			};

			const textBlocks = msg.content.filter(b => b.type === "text") as TextContent[];
			// Filter out empty text blocks to avoid API validation errors
			const nonEmptyTextBlocks = textBlocks.filter(b => b.text && b.text.trim().length > 0);
			if (nonEmptyTextBlocks.length > 0) {
				// Always send assistant content as a plain string. Some OpenAI-compatible
				// backends mirror array-of-text-block payloads back to the model literally,
				// causing recursive nested content in subsequent turns.
				// Join ordinary adjacent text blocks with no separator so bridge
				// stitching, imported transcripts, and streaming chunks keep their
				// original byte sequence. Demoted-thinking blocks (kDemotedThinking,
				// synthesized by transformMessages) are the one exception: bare
				// Anthropic-dialect reasoning would otherwise glue onto the first word
				// of the visible answer. Insert a paragraph break after them — only
				// when another block actually follows, so a trailing demoted block
				// never ships trailing whitespace.
				assistantMsg.content = nonEmptyTextBlocks
					.map((b, i) => {
						const text = b.text.toWellFormed();
						return isDemotedThinking(b) && i < nonEmptyTextBlocks.length - 1 ? `${text}\n` : text;
					})
					.join("");
			}

			// Handle thinking blocks
			const thinkingBlocks = msg.content.filter(b => b.type === "thinking") as ThinkingContent[];
			// Filter out empty thinking blocks to avoid API validation errors
			const nonEmptyThinkingBlocks = thinkingBlocks.filter(b => b.thinking && b.thinking.trim().length > 0);
			if (compat.mistralReasoningContentParts && nonEmptyThinkingBlocks.length > 0) {
				// Mistral Medium 3.5 reads thinking from ordered content parts,
				// not a top-level reasoning_content field. Preserve boundaries
				// across mixed thinking/text and tool-call assistant turns.
				const parts: Array<ChatCompletionContentPartText | ChatCompletionMistralThinkingPart> = [];
				for (const block of msg.content) {
					if (block.type === "thinking" && block.thinking.trim()) {
						parts.push({ type: "thinking", thinking: [{ type: "text", text: block.thinking.toWellFormed() }] });
					} else if (block.type === "text" && block.text.trim()) {
						parts.push({ type: "text", text: block.text.toWellFormed() });
					}
				}
				assistantMsg.content = parts;
			} else if (nonEmptyThinkingBlocks.length > 0) {
				if (compat.requiresThinkingAsText) {
					const thinkingText = nonEmptyThinkingBlocks
						.map(b => renderDemotedThinking(model.id, b.thinking))
						.join(" ");
					// `content` is a plain string at this point (set above) or null —
					// never an array. Prepend the demoted thinking to the string form.
					assistantMsg.content =
						typeof assistantMsg.content === "string" && assistantMsg.content.length > 0
							? `${thinkingText} ${assistantMsg.content}`
							: thinkingText;
				} else if (compat.requiresReasoningContentForToolCalls) {
					// Use the streamed signature when the backend accepts whichever
					// recognized field name was emitted (allowsSynthetic=true). Backends
					// like opencode-kimi-with-thinking and DeepSeek demand the exact
					// configured `reasoningContentField` instead, so honor that here
					// rather than echoing the upstream field name.
					const signatureField = signatureReasoningField(nonEmptyThinkingBlocks[0].thinkingSignature);
					const wireField =
						signatureField && !compat.allowsSyntheticReasoningContentForToolCalls
							? (compat.reasoningContentField ?? "reasoning_content")
							: signatureField;
					if (wireField) {
						assistantMsg[wireField] = nonEmptyThinkingBlocks.map(b => b.thinking).join("\n");
					}
				} else if (compat.thinkingFormat === "zai" && model.reasoning) {
					// Z.AI / Zhipu / Moonshot Kimi (native) / Xiaomi MiMo accept
					// `reasoning_content` as a continuation hint even when they don't
					// strictly require it. Surfacing the preserved thinking text here
					// keeps cross-API replays (Z.AI Anthropic → Z.AI OpenAI, etc.)
					// shipping reasoning as structured `reasoning_content` rather than
					// folded into conversation text (#3434). Signature is irrelevant on
					// this path: `transform-messages` strips the source wire-format
					// signature on cross-API replays before the block reaches us.
					const reasoningField = compat.reasoningContentField ?? "reasoning_content";
					assistantMsg[reasoningField] = nonEmptyThinkingBlocks.map(b => b.thinking).join("\n");
				} else if (compat.replayReasoningContent) {
					// Local llama.cpp-style servers (llama.cpp, LM Studio, vLLM, Ollama
					// in openai-completions mode, custom providers pointed at a
					// loopback baseUrl) re-tokenize the entire prompt every request.
					// Qwen3 / DeepSeek-R1 / GLM chat templates reconstruct the prior
					// assistant turn's `<think>` block from `reasoning_content`; if we
					// drop the field the template re-renders the assistant turn
					// without thinking content, the rendered tokens diverge from the
					// slot's existing KV cache, and llama.cpp falls back to full
					// prompt re-processing (#3528). Honor the streamed signature when
					// it identifies a recognized wire field so a model that emitted
					// `reasoning` (some llama.cpp builds) round-trips to the same
					// field; otherwise fall back to the configured
					// `reasoningContentField`. Gated by the new compat flag rather
					// than the existing `requires*` flags because local servers
					// accept but don't validate the field — they just need it to
					// preserve cache locality.
					const reasoningField: OpenAICompletionsReasoningField =
						signatureReasoningField(nonEmptyThinkingBlocks[0].thinkingSignature) ??
						compat.reasoningContentField ??
						"reasoning_content";
					assistantMsg[reasoningField] = nonEmptyThinkingBlocks.map(b => b.thinking).join("\n");
				}
			}

			if (compat.requiresReasoningContentForToolCalls) {
				const streamedReasoningField = signatureReasoningField(nonEmptyThinkingBlocks[0]?.thinkingSignature);
				const reasoningField =
					compat.allowsSyntheticReasoningContentForToolCalls && streamedReasoningField
						? streamedReasoningField
						: (compat.reasoningContentField ?? "reasoning_content");
				const reasoningContent = assistantMsg[reasoningField];
				if (!reasoningContent) {
					const reasoning = assistantMsg.reasoning;
					const reasoningText = assistantMsg.reasoning_text;
					if (reasoning && reasoningField !== "reasoning") {
						assistantMsg[reasoningField] = reasoning;
					} else if (reasoningText && reasoningField !== "reasoning_text") {
						assistantMsg[reasoningField] = reasoningText;
					} else if (nonEmptyThinkingBlocks.length > 0) {
						assistantMsg[reasoningField] = nonEmptyThinkingBlocks.map(b => b.thinking).join("\n");
					}
				}
			}

			const encryptedReasoningTracesEnabled = compat.encryptedReasoningTrace === true;
			const liteLLMThinkingBlocks = encodeLiteLLMThinkingBlocks(msg.content, encryptedReasoningTracesEnabled);
			if (liteLLMThinkingBlocks.length > 0) assistantMsg.thinking_blocks = liteLLMThinkingBlocks;
			// Replay encrypted traces on the configured reasoning field: the
			// endpoint decrypts them back into its prompt. They are stored as
			// redacted thinking, never as visible thinking text, and are
			// excluded from LiteLLM `thinking_blocks` above. Mixed-turn pin:
			// if plain thinking replay already filled the field, the trace is
			// dropped — one field cannot carry both, and appending ciphertext
			// to plain text (or vice versa) corrupts the plain replay.
			const encryptedReasoningTraces = msg.content.flatMap(block =>
				block.type === "redactedThinking" && isEncryptedReasoningTrace(block.data) ? [block.data] : [],
			);
			// No `!toolCallIdRewritten` gate (unlike `reasoningOpaqueReplay`
			// below): a trace is content the endpoint decrypts from the field
			// itself, not state bound to provider-issued tool-call IDs, and
			// cross-provider replays already strip redacted blocks upstream.
			if (encryptedReasoningTracesEnabled && encryptedReasoningTraces.length > 0) {
				// Bind replay to the field the trace arrived on when recorded;
				// the configured field is only the legacy fallback.
				const arrivalField = msg.content.find(
					(block): block is Extract<AssistantMessage["content"][number], { type: "redactedThinking" }> =>
						block.type === "redactedThinking" &&
						isEncryptedReasoningTrace(block.data) &&
						block.sourceField !== undefined &&
						isReasoningField(block.sourceField),
				)?.sourceField;
				const reasoningField = arrivalField ?? compat.reasoningContentField ?? "reasoning_content";
				// Drop the trace if plain replay landed on ANY reasoning field
				// (signature field may differ from the configured field).
				if (!assistantMsg.reasoning_content && !assistantMsg.reasoning && !assistantMsg.reasoning_text) {
					// First trace only: concatenated traces (`rt1…rt1…`) are not
					// decryptable as one payload.
					assistantMsg[reasoningField] = encryptedReasoningTraces[0];
				}
			}

			const toolCalls = msg.content.filter(b => b.type === "toolCall") as ToolCall[];
			// Replay reasoning_content on assistant turns for backends that validate
			// thinking-mode history. DeepSeek V4 requires reasoning_content on EVERY
			// assistant turn once a prior turn included it — not just tool-call turns.
			// The replay logic has three tiers:
			//   1. Recover from thinking blocks with valid signatures (covers same-model replay
			//      where nonEmptyThinkingBlocks may have filtered out empty-text blocks)
			//   2. For providers that require the field but returned no reasoning at all
			//      (e.g. proxy-stripped reasoning_content), emit an empty string
			//   3. For providers that accept synthetic placeholders (Kimi, OpenRouter), emit "."
			// DeepSeek-compatible reasoning models require reasoning_content on all
			// assistant turns. Providers that allow placeholders only need it on
			// tool-call turns.
			const needsReasoningOnAllTurns = compat.requiresReasoningContentForAllAssistantTurns;
			const needsReasoningField = needsReasoningOnAllTurns || toolCalls.length > 0;
			let hasReasoningField =
				assistantMsg.reasoning_content !== undefined ||
				assistantMsg.reasoning !== undefined ||
				assistantMsg.reasoning_text !== undefined;
			// Tier 1: Recover reasoning_content from ALL thinking blocks (including empty-text
			// ones) when the provider requires exact replay and rejects synthetic placeholders.
			// This covers the case where thinking blocks have valid signatures but were excluded
			// by the nonEmptyThinkingBlocks filter above, or where thinking text is empty but
			// the signature identifies the correct field name for replay.
			// Only recognized OpenAI-compat reasoning field names qualify — opaque signatures
			// from other providers (Anthropic encrypted, OpenAI Responses JSON, etc.) are not
			// valid property names for the wire message.
			if (
				needsReasoningField &&
				!hasReasoningField &&
				compat.requiresReasoningContentForToolCalls &&
				!compat.allowsSyntheticReasoningContentForToolCalls
			) {
				const allThinkingBlocks = msg.content.filter(b => b.type === "thinking") as ThinkingContent[];
				if (allThinkingBlocks.length > 0) {
					if (signatureReasoningField(allThinkingBlocks[0].thinkingSignature)) {
						const reasoningField = compat.reasoningContentField ?? "reasoning_content";
						assistantMsg[reasoningField] = allThinkingBlocks.map(b => b.thinking).join("\n");
						hasReasoningField = true;
					}
				}
			}
			// Tier 2: When the provider requires reasoning_content but there are genuinely no
			// thinking blocks at all (e.g. proxy stripped reasoning_content from the response),
			// emit the configured fallback (empty string by default — the most honest
			// representation of "no reasoning was captured"). Providers that validate
			// the exact value opt in via `syntheticReasoningContentFallback` (the droid
			// proxy's DeepSeek family requires a single space).
			if (
				needsReasoningField &&
				!hasReasoningField &&
				compat.requiresReasoningContentForToolCalls &&
				!compat.allowsSyntheticReasoningContentForToolCalls
			) {
				const reasoningField = compat.reasoningContentField ?? "reasoning_content";
				assistantMsg[reasoningField] = compat.syntheticReasoningContentFallback ?? "";
				hasReasoningField = true;
			}
			// Tier 3: For providers that accept synthetic placeholders (Kimi, OpenRouter).
			if (toolCalls.length > 0 && reasoningPlaceholder && !hasReasoningField) {
				const reasoningField = compat.reasoningContentField ?? "reasoning_content";
				assistantMsg[reasoningField] = reasoningPlaceholder;
				hasReasoningField = true;
			}
			let toolCallIdRewritten = false;
			if (toolCalls.length > 0) {
				assistantMsg.tool_calls = toolCalls.map((tc, toolCallIndex) => {
					const toolCallId = ensureToolCallId(tc.id, `${i}:${toolCallIndex}:${tc.name}`, msg);
					rememberToolCallId(tc.id, toolCallId);
					const replayedToolCall: OpenAICompletionsFunctionToolCall = {
						id: normalizeMistralToolId(toolCallId, compat.requiresMistralToolIds),
						type: "function",
						function: {
							name: tc.name,
							arguments: serializeToolArguments(tc.arguments),
						},
					};
					if (replayedToolCall.id !== tc.id) toolCallIdRewritten = true;
					const stored = normalizeStoredGeminiSignature(parseStoredThoughtSignature(tc.thoughtSignature));
					const extraContent = getGeminiThoughtSignatureExtraContent(stored?.perCall);
					if (extraContent) replayedToolCall.extra_content = extraContent;
					if (stored?.function) replayedToolCall.function.thought_signature = stored.function;
					return replayedToolCall;
				});
				for (const toolCall of toolCalls) {
					const stored = normalizeStoredGeminiSignature(parseStoredThoughtSignature(toolCall.thoughtSignature));
					const messageSignature = getGeminiMessageThoughtSignature(stored?.message);
					if (!messageSignature) continue;
					assistantMsg[messageSignature.field] = messageSignature.signature;
					break;
				}
			}
			// Replay `reasoning_details` exactly as received. Once the envelope is gone
			// (a pass rewrote the turn's thinking or arguments, or the turn predates
			// it), the encrypted entries kept on unchanged tool calls still replay.
			// A request that drops the model's own thinking also drops its unsigned text.
			const receivedReasoningDetails: Record<string, unknown>[] = [];
			// Opaque state belongs to the provider-issued call IDs, not their wire replacements.
			const opaqueReplay = getReasoningOpaqueReplay(
				msg,
				model,
				compat.reasoningOpaqueReplay && !toolCallIdRewritten,
			);
			for (const block of thinkingBlocks) {
				const stored = parseReasoningDetailsSignature(block.thinkingSignature);
				if (stored?.reasoningDetails) {
					for (const detail of stored.reasoningDetails) receivedReasoningDetails.push(detail);
				}
			}
			if (opaqueReplay) {
				assistantMsg.reasoning_opaque = opaqueReplay.opaque;
				if (opaqueReplay.text.length > 0) assistantMsg.reasoning_text = opaqueReplay.text;
				hasReasoningField = true;
			}
			const reasoningDetails =
				receivedReasoningDetails.length > 0
					? receivedReasoningDetails
					: toolCalls.flatMap(tc => {
							const stored = normalizeStoredGeminiSignature(parseStoredThoughtSignature(tc.thoughtSignature));
							const perCall = stored?.perCall;
							if (perCall === undefined || getGeminiThoughtSignatureExtraContent(perCall)) return [];
							return [perCall];
						});
			if (reasoningDetails.length > 0) {
				const replayed = completionsSendsOwnThinking(model, compat)
					? reasoningDetails
					: reasoningDetailsWithoutThinkingText(reasoningDetails);
				if (replayed.length > 0) assistantMsg.reasoning_details = replayed;
			}
			// Some OpenAI-compatible backends concatenate assistant content as a
			// string even for tool-call replay. OpenAI accepts an empty string here;
			// null trips strict/proxy implementations before the tool result is read.
			if (assistantMsg.content === null && (hasReasoningField || assistantMsg.tool_calls)) {
				assistantMsg.content = "";
			}
			// Skip assistant messages that have no content, no tool calls, and no reasoning payload.
			// Some OpenAI-compatible backends require replaying reasoning-only assistant turns
			// so follow-up requests preserve the provider-specific reasoning field name.
			const content = assistantMsg.content;
			const hasContent =
				content !== null &&
				content !== undefined &&
				(typeof content === "string" ? content.length > 0 : content.length > 0);
			if (!hasContent && assistantMsg.tool_calls && compat.requiresAssistantContentForToolCalls) {
				assistantMsg.content = ".";
			}
			if (!hasContent && !assistantMsg.tool_calls && !hasReasoningField) {
				continue;
			}
			params.push(assistantMsg);
		} else if (msg.role === "toolResult") {
			// Tool messages only carry text. Hoist media after the contiguous batch.
			const mediaBlocks: ChatCompletionContentPart[] = [];
			let hasAudioAttachments = false;
			let j = i;

			for (; j < transformedMessages.length && transformedMessages[j].role === "toolResult"; j++) {
				const toolMsg = transformedMessages[j] as ToolResultMessage;
				const textBlocks: string[] = [];
				let hasImages = false;
				for (const block of toolMsg.content) {
					if (block.type === "text") {
						textBlocks.push(block.text);
					} else if (block.type === "audio") {
						const part = convertCompletionsAudio(block, supportsAudio);
						if (part.type === "input_audio") {
							hasAudioAttachments = true;
							mediaBlocks.push(part);
							textBlocks.push("(audio attached in following user message)");
						} else {
							textBlocks.push(part.text);
						}
					} else if (block.type === "image") {
						hasImages = true;
						if (!supportsImages) continue;
						if (isUnresolvedBlobRef(block.data) && !block.url) {
							mediaBlocks.push({ type: "text", text: UNRESOLVED_BLOB_IMAGE_PLACEHOLDER });
						} else {
							mediaBlocks.push({
								type: "image_url",
								image_url: {
									url: block.url ?? `data:${block.mimeType};base64,${block.data}`,
								},
							});
						}
					}
				}
				const textResult = textBlocks.join("\n");
				const omittedImages = hasImages && !supportsImages;
				const hasText = textResult.length > 0;
				const remappedToolCallId = consumeToolCallId(toolMsg.toolCallId);
				const resolvedToolCallId =
					remappedToolCallId ?? ensureToolCallId(toolMsg.toolCallId, `${j}:${toolMsg.toolName ?? "tool"}`);
				const toolResultContent = omittedImages
					? joinTextWithImagePlaceholder(textResult, true)
					: hasText
						? textResult
						: hasImages
							? "(see attached image)"
							: "";
				const rawToolContent = toolResultContent.toWellFormed();
				const toolResultMsg: OpenAICompletionsToolMessageParam = {
					role: "tool",
					content: compat.wrapToolResultJson
						? wrapToolResultAsJson(rawToolContent, toolMsg.isError)
						: rawToolContent,
					tool_call_id: normalizeMistralToolId(resolvedToolCallId, compat.requiresMistralToolIds),
				};
				if (compat.requiresToolResultName && toolMsg.toolName) {
					toolResultMsg.name = toolMsg.toolName;
				}
				params.push(toolResultMsg);
			}

			i = j - 1;

			if (mediaBlocks.length > 0) {
				if (compat.requiresAssistantAfterToolResult) {
					params.push({
						role: "assistant",
						content: "I have processed the tool results.",
					});
				}

				params.push({
					role: "user",
					content: [
						{
							type: "text",
							text: hasAudioAttachments
								? "Attached media from tool result:"
								: "Attached image(s) from tool result:",
						},
						...mediaBlocks,
					],
				});
				lastRole = "user";
			} else {
				lastRole = "toolResult";
			}
			continue;
		}

		lastRole =
			msg.role === "developer"
				? model.reasoning && compat.supportsDeveloperRole
					? "developer"
					: "system"
				: msg.role;
	}

	if (compat.neutralizeDeepseekSpecialTokens) {
		neutralizeDeepseekSpecialTokensInParams(params);
	}

	return params;
}

/**
 * Rewrites tool parameters into the schema dialect `flavor` names; see
 * {@link ResolvedOpenAICompat.toolSchemaFlavor}. Called once per tool by
 * {@link convertTools} after strict adaptation.
 */
function applyToolSchemaFlavor(
	flavor: ResolvedOpenAICompat["toolSchemaFlavor"],
	parameters: Record<string, unknown>,
): Record<string, unknown> {
	switch (flavor) {
		// Moonshot/Kimi native hosts validate against the stricter MFJS subset
		// (const→enum, typed enums, no validators) and 400 otherwise.
		case "moonshot-mfjs": {
			const normalized = normalizeSchemaForMoonshot(parameters);
			return isRecord(normalized) ? normalized : parameters;
		}
		// Gemini behind an OpenAI-compatible host (GitHub Copilot) takes Google's
		// dialect: a JSON Schema `type` array 400s the whole request.
		case "google": {
			const normalized = normalizeSchemaForGoogle(parameters);
			return isRecord(normalized) ? normalized : parameters;
		}
		// Grammar-constrained local backends (llama.cpp, LM Studio, vLLM)
		// build a GBNF grammar from the schema and 400 with
		// `Unrecognized schema: true` on the bare boolean subschema
		// `toolWireSchema` emits for open fields (issue #5914).
		case "grammar":
			return sanitizeSchemaForGrammar(parameters);
		default:
			return parameters;
	}
}

function convertTools(
	tools: Tool[],
	compat: ResolvedOpenAICompat,
	toolStrictModeOverride?: ToolStrictModeOverride,
): BuiltOpenAICompletionTools {
	const rejectRootObjectUnion = compat.rejectRootObjectUnion;
	const adaptedTools = tools.map(tool => {
		const strict = !NO_STRICT && compat.supportsStrictMode !== false && tool.strict !== false;
		const baseParameters = rejectRootObjectUnion
			? flattenExclusiveRequiredRootUnion(toolWireSchema(tool))
			: toolWireSchema(tool);
		const adapted = adaptSchemaForStrict(baseParameters, strict);
		return {
			tool,
			baseParameters,
			parameters: adapted.schema,
			strict: adapted.strict,
		};
	});

	const requestedStrictMode = toolStrictModeOverride ?? compat.toolStrictMode;
	const toolStrictMode =
		requestedStrictMode === "none"
			? "none"
			: requestedStrictMode === "all_strict"
				? adaptedTools.every(tool => tool.strict)
					? "all_strict"
					: "none"
				: "mixed";

	const wireTools: ChatCompletionTool[] = [];
	let anyStrictEmitted = false;
	for (const { tool, baseParameters, parameters, strict } of adaptedTools) {
		const includeStrict = toolStrictMode === "all_strict" || (toolStrictMode === "mixed" && strict);
		// `strict: false` is semantically distinct from omitted `strict` on some
		// backends: with it absent, optional properties may be over-filled with
		// placeholder values (#4336). Preserve the author's explicit `false`,
		// but only in "mixed" mode against a provider that understands the
		// field — the `all_strict → none` collapse and `supportsStrictMode:
		// false` paths deliberately keep the wire flag uniformly absent.
		const includeExplicitFalse =
			!includeStrict && tool.strict === false && toolStrictMode === "mixed" && compat.supportsStrictMode !== false;
		const wireParameters = includeStrict ? parameters : baseParameters;
		const emittedParameters = applyToolSchemaFlavor(compat.toolSchemaFlavor, wireParameters);
		const violation = findStrictToolSchemaViolation(emittedParameters, "#", { rejectRootObjectUnion });
		if (violation) {
			logger.warn(
				`Tool "${tool.name}" omitted from the openai-completions request: its parameter schema is invalid for this provider at ${violation} (an enum/const value cannot match its declared type, or leftover xAI object-root union). Other tools are unaffected.`,
			);
			continue;
		}
		if (includeStrict) anyStrictEmitted = true;
		wireTools.push({
			type: "function",
			function: {
				name: tool.name,
				description: tool.description || "",
				parameters: emittedParameters,
				// Only include strict if provider supports it. Some reject unknown fields.
				...(includeStrict ? { strict: true } : includeExplicitFalse ? { strict: false } : {}),
			},
		});
	}

	return {
		tools: wireTools,
		toolStrictMode,
		strictToolsApplied: wireTools.length > 0 && anyStrictEmitted,
	};
}

const EMPTY_OLLAMA_LENGTH_COMPLETION_MESSAGE =
	"Model returned no content: prompt filled the context window; raise Ollama num_ctx or shorten the prompt.";

/**
 * Detect a server-declared repetition stop on a streamed choice.
 *
 * vLLM and other OpenAI-compatible servers report a generation that degenerated
 * into repetition as a terminal signal rather than a content pattern OMP can
 * see: `finish_reason: "repetition"`, and/or `stop_reason: "repetition_detected"`.
 * The `stop_reason` form arrives alongside an ordinary `finish_reason: "stop"`,
 * or with no `finish_reason` at all, so it has to be read independently of it —
 * otherwise the signal is either masked by the clean finish or never seen.
 *
 * Returns the raw values for the diagnostic message, or `undefined` when the
 * choice carries no repetition signal.
 */
function detectRepetitionStop(choice: ChatCompletionChunk.Choice): string | undefined {
	const finishReason: string | null | undefined = choice.finish_reason;
	const stopReason = (choice as OpenAICompletionsRepetitionChoice).stop_reason;
	const namesRepetition = (value: string): boolean => {
		const lower = value.toLowerCase();
		return lower === "repetition" || lower === "repetition_detected";
	};
	const flagged =
		(typeof finishReason === "string" && namesRepetition(finishReason)) ||
		(typeof stopReason === "string" && namesRepetition(stopReason));
	if (!flagged) return undefined;
	const parts: string[] = [];
	if (typeof finishReason === "string" && finishReason.length > 0) parts.push(`finish_reason=${finishReason}`);
	if (typeof stopReason === "string" && stopReason.length > 0) parts.push(`stop_reason=${stopReason}`);
	return parts.join(" ") || "repetition";
}

function mapStopReason(reason: ChatCompletionChunk.Choice["finish_reason"] | string): {
	stopReason: StopReason;
	errorMessage?: string;
} {
	if (reason === null) return { stopReason: "stop" };
	// Some OpenAI-compatible gateways fronting Google Gemini backends emit the
	// native uppercase finish reasons (`STOP`, `MAX_TOKENS`) instead of the
	// lowercase OpenAI contract values. Fold case so a clean completion isn't
	// misclassified as a provider error.
	const normalized = typeof reason === "string" ? reason.toLowerCase() : reason;
	switch (normalized) {
		case "stop":
		case "end":
			return { stopReason: "stop" };
		case "length":
		case "max_tokens":
		// Mistral: the model hit its context limit.
		case "model_length":
			return { stopReason: "length" };
		case "function_call":
		case "tool_calls":
			return { stopReason: "toolUse" };
		case "content_filter":
			return { stopReason: "error", errorMessage: "Provider finish_reason: content_filter" };
		case "network_error":
			return { stopReason: "error", errorMessage: "Provider finish_reason: network_error" };
		case "error":
			// Gateways (OpenRouter, Vercel AI Gateway, …) report upstream model
			// failures as a bare `finish_reason: "error"` with no detail. These are
			// almost always transient (e.g. Gemini MALFORMED_FUNCTION_CALL), so word
			// the message to match the session retry classifier's transient-transport
			// pattern (`provider.?returned.?error`) and get the turn auto-retried.
			return { stopReason: "error", errorMessage: "Provider returned error finish_reason" };
		case "insufficient_system_resource":
			// DeepSeek kills the generation mid-stream when its inference system runs
			// out of resources (docs: "the request is interrupted due to insufficient
			// resource of the inference system"). Server-side capacity failure — like
			// the bare `error` case, word the message to match the transient-transport
			// retry pattern so the turn is auto-retried instead of pinned as an error.
			return {
				stopReason: "error",
				errorMessage: "Provider returned error finish_reason: insufficient_system_resource",
			};
		case "unknown":
		case "other":
		case "unspecified":
		case "finish_reason_unspecified":
			// The provider ended the stream without saying why (a dropped
			// connection behind a gateway, a backend that lost the stop code).
			// Pinning it as a terminal error strands a turn that a resample
			// fixes. Word the message to match the transient-transport retry
			// pattern; the retry budget bounds the replay.
			return {
				stopReason: "error",
				errorMessage: `Provider returned error finish_reason: ${normalized}`,
			};
		default:
			return {
				stopReason: "error",
				errorMessage: `Provider finish_reason: ${reason}`,
			};
	}
}
