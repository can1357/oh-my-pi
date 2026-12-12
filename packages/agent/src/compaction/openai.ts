/**
 * Remote compaction utilities.
 *
 * Provider-side conversation summarization endpoints. Three flavors:
 *
 * - **OpenAI remote compaction V2** (Responses streaming): appends a
 *   `compaction_trigger` input item to the normal stream and stores the returned
 *   `compaction` item with retained real user messages in `preserveData`.
 * - **OpenAI remote compaction V1** (`/responses/compact`): preserves encrypted
 *   reasoning across compactions by submitting the full responses-API native
 *   history and storing the returned `compaction` / `compaction_summary`
 *   item in `preserveData` so future turns can replay the encrypted state.
 * - **Generic remote compaction**: a thin POST helper for self-hosted
 *   summarization endpoints that accept `{ systemPrompt, prompt }` and reply
 *   with `{ summary, shortSummary? }`.
 */

import { attach, create, Flag, ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import { isUnresolvedBlobRef, UNRESOLVED_BLOB_IMAGE_PLACEHOLDER } from "@oh-my-pi/pi-ai/utils/blob-ref";
import { getCodexAttestationHeader } from "@oh-my-pi/pi-ai/providers/openai-codex-attestation";
import { createOpenAICodexCompactionRequestContext } from "@oh-my-pi/pi-ai/providers/openai-codex-compaction";
import {
	applyCodexResponsesLiteShape,
	moveCodexInstructionsToInput,
	withCodexRoutingFieldsFirst,
} from "@oh-my-pi/pi-ai/providers/openai-codex/request-transformer";
import {
	applyInferenceHeaders,
	applySessionHeader,
	resolveOpenCodeGoCacheAffinity,
} from "@oh-my-pi/pi-ai/providers/inference-headers";
import type { ResponseInputContent } from "@oh-my-pi/pi-ai/providers/openai-responses-wire";
import {
	convertResponsesInputAudio,
	convertResponsesInputVideo,
	convertResponsesInputVideoReference,
	encodeResponsesToolResultOutput,
	getOpenAIPromptCacheKey,
	hoistInterleavedResponsesToolBatchMessages,
	isOpenAIAudioFormatAllowed,
	modelSupportsVideoRead,
	parseAzureDeploymentNameMap,
	parseTextSignature,
} from "@oh-my-pi/pi-ai/providers/openai-shared";
import { transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import {
	NON_AUDIO_PLACEHOLDER,
	NON_VIDEO_PLACEHOLDER,
	sendsAudioInputOnWire,
	sendsVideoInputOnWire,
} from "@oh-my-pi/pi-ai/providers/vision-guard";
import type {
	AssistantMessage,
	CodexCompactionContext,
	FetchImpl,
	Message,
	Model,
	ProviderSessionState,
	SimpleStreamOptions,
} from "@oh-my-pi/pi-ai/types";
import {
	dropMalformedOpenAIResponsesToolCalls,
	getOpenAIResponsesHistoryItems,
	getOpenAIResponsesHistoryPayload,
	normalizeResponsesToolCallId,
	stripOpenAIResponsesInternalMetadataForReplay,
	stripOpenAIResponsesOutputOnlyStatusesForReplay,
	truncateResponseItemId,
} from "@oh-my-pi/pi-ai/utils";
import { captureOpenAIHttpError } from "@oh-my-pi/pi-ai/utils/openai-http";
import { withResolvedHeaders } from "@oh-my-pi/pi-ai/utils/model-headers";
import { isBedrockOpenAIUrl } from "@oh-my-pi/pi-catalog/hosts";
import {
	applyCodexResidencyHeader,
	CODEX_BASE_URL,
	codexRoutingHint,
	getCodexAccountId,
	OPENAI_HEADER_VALUES,
	OPENAI_HEADERS,
} from "@oh-my-pi/pi-catalog/wire/codex";
import { $env, isRecord, logger, prompt, ptree, stringifyJson, structuredCloneJSON } from "@oh-my-pi/pi-utils";
import { dataUrlImageSize } from "../image-tokens";
import { Tokenizer } from "../tokenizer";
import { appendAzureApiVersion, resolveAzureOpenAiBaseUrl } from "./azure-openai-endpoint";
import { prepareBedrockCompactionRequest } from "./bedrock";
import {
	compactionUsesResponsesLite,
	isOpenAiRemoteCompactionApi,
	parseResponsesCompactionUsage,
	type ResponsesCompactionUsage,
	remoteCompactionPolicyModel,
} from "./compaction-v2-streaming";
import contextWindowTruncatedOutputPrompt from "./prompts/context-window-truncated-output.md" with { type: "text" };

export * from "./compaction-v2-streaming";

// ============================================================================
// Public types
// ============================================================================

export const OPENAI_REMOTE_COMPACTION_PRESERVE_KEY = "openaiRemoteCompaction";

/**
 * Hard ceiling on remote compaction HTTP requests (5 minutes). Unlike every
 * provider stream (guarded by first-event/idle watchdogs in pi-ai), these are
 * raw fetches awaiting one non-streamed JSON body — a connection silently
 * dropped by a middlebox would otherwise hang the whole compaction pipeline
 * forever (frozen "Auto context-full maintenance…" spinner, manual /compact
 * queueing behind it). On timeout the caller falls back to local summarization.
 */
export const REMOTE_COMPACTION_TIMEOUT_MS = 300_000;

export const CONTEXT_WINDOW_TRUNCATED_OUTPUT_MESSAGE = prompt.render(contextWindowTruncatedOutputPrompt);

const REMOTE_COMPACTION_REQUEST_OVERHEAD_TOKENS = 256;
/**
 * Per-`input_image` record estimates, tagged with the pricing tokenizer's
 * billing key; trim re-probes share untouched items by reference.
 */
const remoteImageTokenCache = new WeakMap<Record<string, unknown>, { billingKey: string; tokens: number }>();
const TOOL_RESULT_IMAGE_ATTACHMENT_TEXT = "Attached image(s) from tool result:";

/**
 * A request as the model reads it: every string value decoded (no quoting or
 * escapes), with keys and scalar values kept as one framing fragment.
 */
interface RemoteEstimateParts {
	fragments: string[];
	framing: string[];
	imageTokens: number;
}

function collectRemoteCompactionEstimate(value: unknown, tokenizer: Tokenizer, parts: RemoteEstimateParts): void {
	if (typeof value === "string") {
		if (value) parts.fragments.push(value);
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) collectRemoteCompactionEstimate(item, tokenizer, parts);
		return;
	}
	if (value === null || typeof value !== "object") {
		if (value !== undefined) parts.framing.push(String(value));
		return;
	}

	const record = value as Record<string, unknown>;
	if (record.type === "input_image") {
		let cached = remoteImageTokenCache.get(record);
		if (cached?.billingKey !== tokenizer.frameBillingKey) {
			const detail = record.detail;
			cached = {
				billingKey: tokenizer.frameBillingKey,
				tokens: tokenizer.imageTokens(
					typeof record.image_url === "string" ? dataUrlImageSize(record.image_url) : null,
					detail === "low" || detail === "high" || detail === "original" || detail === "auto" ? detail : undefined,
				),
			};
			remoteImageTokenCache.set(record, cached);
		}
		parts.imageTokens += cached.tokens;
		return;
	}
	for (const key in record) {
		const item = record[key];
		// Opaque encrypted reasoning/compaction state: its local base64 size far
		// exceeds what the provider bills, so it stays out of the fit estimate
		// (same policy as `MessageCountOptions.excludeEncryptedReasoning`).
		if (item === undefined || (key === "encrypted_content" && typeof item === "string")) continue;
		parts.framing.push(key);
		collectRemoteCompactionEstimate(item, tokenizer, parts);
	}
}

/**
 * Text fragments and image tokens for `value`. Strings count decoded: JSON
 * escaping inflates quote-, backslash- and newline-dense text (code,
 * disassembly) well past what the model reads.
 */
function remoteCompactionEstimateParts(
	value: unknown,
	tokenizer: Tokenizer,
): { fragments: string[]; imageTokens: number } {
	const parts: RemoteEstimateParts = { fragments: [], framing: [], imageTokens: 0 };
	collectRemoteCompactionEstimate(value, tokenizer, parts);
	if (parts.framing.length > 0) parts.fragments.push(parts.framing.join(" "));
	return { fragments: parts.fragments, imageTokens: parts.imageTokens };
}

/**
 * Tokens of stored Responses replacement history. Retained `input_image` parts
 * count at their image estimate, not their base64 size. Opaque encrypted state
 * stays excluded, matching ordinary message estimates and remote fit checks.
 */
export function countResponsesHistoryTokens(items: unknown[], tokenizer: Tokenizer): number {
	const { fragments, imageTokens } = remoteCompactionEstimateParts(items, tokenizer);
	return (fragments.length === 0 ? 0 : tokenizer.countTokens(fragments)) + imageTokens;
}

export interface TrimRemoteCompactionInputResult<T = Record<string, unknown>> {
	input: T[];
	rewrittenOutputs: number;
	estimatedTokensBefore: number;
	estimatedTokensAfter: number;
	/**
	 * Whether `input` may be sent; false means it must not be. True when the
	 * full estimate fits, or when only the image estimate pushes it over (image
	 * pricing is a guess; the provider's own accounting decides).
	 */
	fits: boolean;
}

/** Verdict for one remote-compaction request measured against the model window. */
interface RemoteCompactionBudgetProbe {
	/** Estimated request tokens; the text part is exact when the cheap bound busted. */
	tokens: number;
	/** Whether the request fits the window. Always true when no window is known. */
	fits: boolean;
	/** Whether the request minus its image estimate fits the window. */
	textFits: boolean;
}

/**
 * Cheap-first sizing of a remote-compaction request. Images (priced from their
 * dimensions) and the request frame come off the budget rather than through
 * the tokenizer; opaque `encrypted_content` payloads are excluded. The decoded
 * request text is then probed with {@link Tokenizer.checkTokenBudget}, which
 * only pays for an exact count when the byte bound cannot already prove the
 * request fits.
 */
function probeRemoteCompactionInputBudget(
	input: unknown[],
	tokenizer: Tokenizer,
	instructions: string | undefined,
	tools: unknown[] | undefined,
	contextWindow: number | null | undefined,
): RemoteCompactionBudgetProbe {
	const { fragments, imageTokens } = remoteCompactionEstimateParts(
		{ instructions, input, ...(tools ? { tools } : {}) },
		tokenizer,
	);
	const flatTokens = imageTokens + REMOTE_COMPACTION_REQUEST_OVERHEAD_TOKENS;
	if (!contextWindow || contextWindow <= 0) {
		return { tokens: tokenizer.countTokens(fragments, "upperbound") + flatTokens, fits: true, textFits: true };
	}
	const budget = tokenizer.checkTokenBudget(fragments, Math.max(0, contextWindow - flatTokens));
	return {
		tokens: budget.tokens + flatTokens,
		fits: budget.fits,
		// A failed check carries the exact text count (or its byte upper bound).
		textFits: budget.fits || budget.tokens + REMOTE_COMPACTION_REQUEST_OVERHEAD_TOKENS <= contextWindow,
	};
}

function rewriteToolOutputForContextWindow(item: Record<string, unknown>): Record<string, unknown> | undefined {
	if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
		return { ...item, output: CONTEXT_WINDOW_TRUNCATED_OUTPUT_MESSAGE };
	}
	if (item.type === "tool_search_output") {
		return { ...item, tools: [] };
	}
	return undefined;
}

function isToolResultImageAttachment(item: Record<string, unknown>): boolean {
	if (item.type !== "message" || item.role !== "user" || !Array.isArray(item.content)) return false;

	let hasLabel = false;
	let hasImage = false;
	for (const block of item.content) {
		if (!isRecord(block)) continue;
		if (block.type === "input_text" && block.text === TOOL_RESULT_IMAGE_ATTACHMENT_TEXT) hasLabel = true;
		if (block.type === "input_image") hasImage = true;
	}
	return hasLabel && hasImage;
}

/** Options for {@link trimRemoteCompactionInputToContextWindow}. */
export interface TrimRemoteCompactionOptions {
	/**
	 * Whether oversized trailing tool outputs may be rewritten (default true).
	 * False when a caller can compact a shorter prefix instead, so a kept tool
	 * result replays intact rather than being replaced.
	 */
	rewriteOutputs?: boolean;
}

/**
 * Preserve the full native transcript unless trailing tool outputs alone push a
 * remote compaction request beyond the model window. Replacing only those
 * outputs keeps call/result pairing and all earlier assistant/reasoning history,
 * matching Codex's recovery path for oversized tool turns. A request whose text
 * fits but whose image estimate does not is still sendable: refusing it on an
 * image guess would skip native compaction the provider would have accepted.
 */
export function trimRemoteCompactionInputToContextWindow<T>(
	input: T[],
	tokenizer: Tokenizer,
	contextWindow: number | null | undefined,
	instructions: string | undefined,
	tools?: unknown[],
	options?: TrimRemoteCompactionOptions,
): TrimRemoteCompactionInputResult<T | Record<string, unknown>> {
	const before = probeRemoteCompactionInputBudget(input, tokenizer, instructions, tools, contextWindow);
	if (before.fits || options?.rewriteOutputs === false) {
		return {
			input,
			rewrittenOutputs: 0,
			estimatedTokensBefore: before.tokens,
			estimatedTokensAfter: before.tokens,
			fits: before.fits || before.textFits,
		};
	}

	let rewrittenInput: Array<T | Record<string, unknown>> | undefined;
	let after = before;
	let rewrittenOutputs = 0;
	for (let index = input.length - 1; index >= 0 && !after.fits; index--) {
		const item = input[index];
		if (!isRecord(item)) break;
		if (isToolResultImageAttachment(item)) continue;
		const rewritten = rewriteToolOutputForContextWindow(item);
		if (!rewritten) break;
		rewrittenInput ??= input.slice();
		rewrittenInput[index] = rewritten;
		rewrittenOutputs++;
		after = probeRemoteCompactionInputBudget(rewrittenInput, tokenizer, instructions, tools, contextWindow);
	}

	// Rewrites that reach a full fit are kept. When they cannot, and the text
	// already fit, the overflow is image-only: rewriting cannot shrink the image
	// estimate, so send the untouched input rather than discard tool output.
	if (rewrittenInput && (after.fits || (!before.textFits && after.textFits))) {
		return {
			input: rewrittenInput,
			rewrittenOutputs,
			estimatedTokensBefore: before.tokens,
			estimatedTokensAfter: after.tokens,
			fits: true,
		};
	}

	return {
		input,
		rewrittenOutputs: 0,
		estimatedTokensBefore: before.tokens,
		estimatedTokensAfter: before.tokens,
		fits: before.textFits,
	};
}

/**
 * Refuse a native compaction request whose prepared input cannot fit the model
 * window, before any network I/O. Re-expanded history behind an unreadable
 * native boundary can exceed the window even when live context does not.
 *
 * @throws Error flagged `ContextOverflow` when `trimmed.fits` is false, so
 *   compaction callers skip retries and advance to the next method.
 */
export function assertRemoteCompactionInputFits(trimmed: TrimRemoteCompactionInputResult<unknown>, model: Model): void {
	if (trimmed.fits) return;
	throw attach(
		new Error(
			`Remote compaction input exceeds the context window of ${model.provider}/${model.id}: ` +
				`estimated ${trimmed.estimatedTokensAfter} tokens > ${model.contextWindow}`,
		),
		create(Flag.ContextOverflow),
	);
}

export type OpenAiRemoteCompactionItem = {
	type: "compaction" | "compaction_summary";
	encrypted_content?: string;
	summary?: string;
};

export interface OpenAiRemoteCompactionPreserveData {
	provider?: string;
	replacementHistory: Array<Record<string, unknown>>;
	compactionItem: OpenAiRemoteCompactionItem;
}

export interface OpenAiRemoteCompactionRequest {
	model: string;
	input: Array<Record<string, unknown>>;
	instructions: string;
	/**
	 * Responses body cache identity. Mirrors the V2 body: the explicit
	 * prompt-cache key when supplied (normalized to the 64-char wire limit),
	 * else the session-derived cache id — retention-gated through
	 * `getOpenAIPromptCacheKey`; absent when it resolves to nothing.
	 */
	prompt_cache_key?: string;
	reasoning?: {
		context?: string;
		[key: string]: unknown;
	};
	include?: string[];
}

/** A `/responses/compact` result: the history to preserve, plus the usage the body reported. */
export interface OpenAiRemoteCompactionResponse extends OpenAiRemoteCompactionPreserveData {
	usage?: ResponsesCompactionUsage;
}

export interface RemoteCompactionRequest {
	systemPrompt: string;
	prompt: string;
	maxTokens?: number;
}

export interface RemoteCompactionResponse {
	summary: string;
	shortSummary?: string;
}

// ============================================================================
// OpenAI provider gating + endpoint resolution
// ============================================================================

export function shouldUseOpenAiRemoteCompaction(model: Model): boolean {
	if (model.remoteCompaction?.enabled === false) return false;
	const compactionApi = model.remoteCompaction?.api ?? model.api;
	// ChatGPT's Codex backend exposes V2 compaction on /codex/responses, but
	// does not expose the OpenAI V1 /responses/compact endpoint. Only use the
	// V1 path for Codex when an explicit compatible endpoint was configured.
	if (model.provider === "openai-codex") {
		return (model.remoteCompaction?.endpoint?.trim().length ?? 0) > 0;
	}
	if (model.provider === "openai") return true;
	// Amazon Bedrock's OpenAI routes serve `/responses/compact` without an opt-in.
	if (compactionApi === "openai-responses" && isBedrockOpenAIUrl(model.baseUrl)) return true;
	if (model.remoteCompaction?.enabled !== true) return false;
	return isOpenAiRemoteCompactionApi(compactionApi);
}

function resolveOpenAiCompactEndpoint(model: Model): string {
	const configuredEndpoint = model.remoteCompaction?.endpoint;
	const compactionApi = model.remoteCompaction?.api ?? model.api;
	if (compactionApi === "azure-openai-responses") {
		return resolveAzureOpenAiCompactEndpoint(model, configuredEndpoint);
	}
	if (configuredEndpoint && configuredEndpoint.length > 0) return configuredEndpoint;
	if (model.provider === "openai-codex" || compactionApi === "openai-codex-responses") {
		return resolveOpenAiCodexCompactEndpoint(model.baseUrl);
	}

	const defaultBase = "https://api.openai.com/v1";
	const rawBase = model.baseUrl && model.baseUrl.length > 0 ? model.baseUrl : defaultBase;
	const normalizedBase = rawBase.endsWith("/") ? rawBase.slice(0, -1) : rawBase;
	if (normalizedBase.endsWith("/v1")) return `${normalizedBase}/responses/compact`;
	return `${normalizedBase}/v1/responses/compact`;
}

function resolveAzureOpenAiCompactEndpoint(model: Model, configuredEndpoint: string | undefined): string {
	const endpoint =
		configuredEndpoint && configuredEndpoint.length > 0
			? configuredEndpoint
			: `${resolveAzureOpenAiBaseUrl(model)}/responses/compact`;
	return appendAzureApiVersion(endpoint);
}

function resolveOpenAiCompactModel(model: Model): string {
	const requestModel = model.remoteCompaction?.model ?? model.requestModelId ?? model.id;
	const compactionApi = model.remoteCompaction?.api ?? model.api;
	if (compactionApi !== "azure-openai-responses") return requestModel;
	const mappedDeployment = parseAzureDeploymentNameMap($env.AZURE_OPENAI_DEPLOYMENT_NAME_MAP).get(requestModel);
	return mappedDeployment ?? requestModel;
}

function resolveOpenAiCodexCompactEndpoint(baseUrl: string | undefined): string {
	const rawBase = baseUrl && baseUrl.length > 0 ? baseUrl : CODEX_BASE_URL;
	const normalizedBase = rawBase.endsWith("/") ? rawBase.slice(0, -1) : rawBase;
	if (/\/codex(?:\/v\d+)?$/.test(normalizedBase)) return `${normalizedBase}/responses/compact`;
	return `${normalizedBase}/codex/responses/compact`;
}

function normalizeOpenAiCompactionToolCallId(id: string): string {
	const normalized = normalizeResponsesToolCallId(id);
	return `${normalized.callId}|${normalized.itemId ?? normalized.callId}`;
}

// ============================================================================
// Preserve-data helpers
// ============================================================================

export function getPreservedOpenAiRemoteCompactionData(
	preserveData: Record<string, unknown> | undefined,
): OpenAiRemoteCompactionPreserveData | undefined {
	const candidate = preserveData?.[OPENAI_REMOTE_COMPACTION_PRESERVE_KEY];
	if (!candidate || typeof candidate !== "object") return undefined;
	const maybeData = candidate as { provider?: unknown; replacementHistory?: unknown; compactionItem?: unknown };
	if (!Array.isArray(maybeData.replacementHistory)) return undefined;
	const maybeItem = maybeData.compactionItem;
	if (!maybeItem || typeof maybeItem !== "object") return undefined;
	const compactionItem = maybeItem as { type?: unknown; encrypted_content?: unknown; summary?: unknown };
	const isClassicCompaction =
		compactionItem.type === "compaction" && typeof compactionItem.encrypted_content === "string";
	const isSummaryCompaction = compactionItem.type === "compaction_summary";
	if (!isClassicCompaction && !isSummaryCompaction) {
		return undefined;
	}
	return {
		provider: typeof maybeData.provider === "string" ? maybeData.provider : undefined,
		replacementHistory: maybeData.replacementHistory as Array<Record<string, unknown>>,
		compactionItem: compactionItem as unknown as OpenAiRemoteCompactionItem,
	};
}

export function withOpenAiRemoteCompactionPreserveData(
	preserveData: Record<string, unknown> | undefined,
	remoteCompaction: OpenAiRemoteCompactionPreserveData | undefined,
): Record<string, unknown> | undefined {
	if (remoteCompaction) {
		return {
			...preserveData,
			[OPENAI_REMOTE_COMPACTION_PRESERVE_KEY]: remoteCompaction,
		};
	}

	if (!preserveData || !(OPENAI_REMOTE_COMPACTION_PRESERVE_KEY in preserveData)) {
		return preserveData;
	}

	const { [OPENAI_REMOTE_COMPACTION_PRESERVE_KEY]: _removed, ...rest } = preserveData;
	return Object.keys(rest).length > 0 ? rest : undefined;
}

// ============================================================================
// Input/output filtering for OpenAI compact endpoint
// ============================================================================

function shouldKeepOpenAiCompactOutputItem(item: Record<string, unknown>): boolean {
	if (item.type === "compaction" || item.type === "compaction_summary") return true;
	if (item.type !== "message") return false;
	return item.role === "assistant" || item.role === "user";
}

// Register every tool-call id in `items` (and the subset using the custom-tool
// wire shape) into the running sets. The history builder maintains both sets
// incrementally as native history is appended, so this only scans the
// newly-added items (or, after a full-snapshot replace, the fresh input) rather
// than re-scanning the whole growing history per message — the latter was
// O(N²) and blocked the event loop for seconds while compacting large codex
// contexts (frozen spinner until the next forced render).
function addOpenAiCallIds(
	items: Array<Record<string, unknown>>,
	knownCallIds: Set<string>,
	customCallIds: Set<string>,
	computerCallIds: Set<string>,
	videoMetadataCallIds?: Set<string>,
	videoReadCallIds?: Set<string>,
): void {
	for (const item of items) {
		if (typeof item.call_id !== "string") continue;
		if (item.type === "function_call") {
			knownCallIds.add(item.call_id);
		} else if (item.type === "custom_tool_call") {
			knownCallIds.add(item.call_id);
			customCallIds.add(item.call_id);
		} else if (item.type === "computer_call") {
			knownCallIds.add(item.call_id);
			computerCallIds.add(item.call_id);
		} else if (item.type === "video_metadata_call") {
			knownCallIds.add(item.call_id);
			videoMetadataCallIds?.add(item.call_id);
		} else if (item.type === "video_read_call") {
			knownCallIds.add(item.call_id);
			videoReadCallIds?.add(item.call_id);
		}
	}
}

function computerHistoryNote(item: Record<string, unknown>): Record<string, unknown> {
	const serialized = stringifyJson(item) ?? "";
	return {
		type: "message",
		id: `msg_${Bun.hash(`computer-history:${serialized}`).toString(36)}`,
		role: "assistant",
		content: [
			{
				type: "output_text",
				text: `[Previous computer history unavailable to this model]: ${serialized}`,
				annotations: [],
			},
		],
		status: "completed",
	};
}

function degradeUnresolvedBlobImagePart(part: Record<string, unknown>): Record<string, unknown> | undefined {
	if (part.type !== "input_image") return undefined;
	if (typeof part.image_url === "string" && isUnresolvedBlobRef(part.image_url)) {
		return { type: "input_text", text: UNRESOLVED_BLOB_IMAGE_PLACEHOLDER };
	}
	return undefined;
}

function degradeUnresolvedBlobHistoryItem(item: Record<string, unknown>): Record<string, unknown> | undefined {
	const asPart = degradeUnresolvedBlobImagePart(item);
	if (asPart) return asPart;
	if (!Array.isArray(item.content)) return undefined;
	let content: unknown[] | undefined;
	for (let i = 0; i < item.content.length; i++) {
		const part = item.content[i];
		if (!part || typeof part !== "object") continue;
		const rewritten = degradeUnresolvedBlobImagePart(part as Record<string, unknown>);
		if (!rewritten) continue;
		content ??= [...item.content];
		content[i] = rewritten;
	}
	return content ? { ...item, content } : undefined;
}

/** Rewrite bare `blob:sha256:` `image_url`s in replayed native history so they never reach the provider. */
export function degradeUnresolvedBlobHistoryItems(
	items: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
	let copied: Array<Record<string, unknown>> | undefined;
	for (let i = 0; i < items.length; i++) {
		const rewritten = degradeUnresolvedBlobHistoryItem(items[i]!);
		if (!rewritten) continue;
		copied ??= [...items];
		copied[i] = rewritten;
	}
	return copied ?? items;
}

function videoHistoryNote(item: Record<string, unknown>): Record<string, unknown> {
	const type = typeof item.type === "string" ? item.type : "video_read";
	const callId = typeof item.call_id === "string" ? item.call_id : "unknown";
	const text = `[Previous ${type} unavailable to this model; call_id=${callId}]`;
	return {
		type: "message",
		id: `msg_${Bun.hash(`video-history:${type}:${callId}`).toString(36)}`,
		role: "assistant",
		content: [{ type: "output_text", text, annotations: [] }],
		status: "completed",
	};
}

function adaptComputerHistoryForCompaction(
	items: Array<Record<string, unknown>>,
	supportsComputerUse: boolean,
	supportsVideoRead = false,
): Array<Record<string, unknown>> {
	if (supportsComputerUse && supportsVideoRead) return items;
	return items.map(item => {
		if (!supportsComputerUse && (item.type === "computer_call" || item.type === "computer_call_output")) {
			return computerHistoryNote(item);
		}
		if (
			!supportsVideoRead &&
			(item.type === "video_metadata_call" ||
				item.type === "video_read_call" ||
				item.type === "video_metadata_call_output" ||
				item.type === "video_read_call_output")
		) {
			return videoHistoryNote(item);
		}
		return item;
	});
}

function computerFailureNote(call: Record<string, unknown>, output: string): Record<string, unknown> {
	const serialized = stringifyJson(call) ?? "";
	return {
		type: "message",
		id: `msg_${Bun.hash(`computer-failure:${serialized}:${output}`).toString(36)}`,
		role: "assistant",
		content: [
			{
				type: "output_text",
				text: `[Computer call failed before a screenshot was recorded]: ${serialized}${output ? `\n${output}` : ""}`,
				annotations: [],
			},
		],
		status: "completed",
	};
}

// ============================================================================
// Native history construction (responses-API shape)
// ============================================================================

/**
 * Build the OpenAI Responses-API native history array from LLM messages.
 *
 * Caller is responsible for converting any custom message types to
 * `Message[]` first (e.g. via the agent's `convertToLlm`); this function
 * operates purely on the LLM-domain shape.
 *
 * @param messages - LLM messages to encode.
 * @param model - Target model (used for provider gating + tool-call id rules).
 * @param previousReplacementHistory - History from a prior compaction whose
 *   encrypted reasoning we want to preserve.
 */
export function buildOpenAiNativeHistory(
	messages: Message[],
	model: Model,
	previousReplacementHistory?: Array<Record<string, unknown>>,
	supportsImageDetailOriginal = false,
): Array<Record<string, unknown>> {
	const supportsAudio = sendsAudioInputOnWire(model);
	const supportsVideo = sendsVideoInputOnWire(model);
	const supportsVideoRead = modelSupportsVideoRead(model);
	const audioInputFormat =
		model.compat !== undefined && "openaiAudioInputFormat" in model.compat
			? model.compat.openaiAudioInputFormat
			: undefined;
	const allowedAudioFormats =
		model.compat !== undefined && "openaiAudioFormats" in model.compat ? model.compat.openaiAudioFormats : undefined;
	const input: Array<Record<string, unknown>> = previousReplacementHistory
		? adaptComputerHistoryForCompaction(
				[...degradeUnresolvedBlobHistoryItems(previousReplacementHistory)],
				model.supportsComputerUse === true,
				supportsVideoRead,
			)
		: [];
	const transformedMessages = transformMessages(messages, model, id => normalizeOpenAiCompactionToolCallId(id));

	let msgIndex = 0;
	const knownCallIds = new Set<string>();
	const customCallIds = new Set<string>();
	const computerCallIds = new Set<string>();
	const videoMetadataCallIds = new Set<string>();
	const videoReadCallIds = new Set<string>();
	const demotedComputerCallIds = new Set<string>();
	addOpenAiCallIds(input, knownCallIds, customCallIds, computerCallIds, videoMetadataCallIds, videoReadCallIds);
	const pendingToolResultMedia: ResponseInputContent[] = [];
	const flushPendingToolResultMedia = (): void => {
		if (pendingToolResultMedia.length === 0) return;
		input.push({
			type: "message",
			role: "user",
			content: pendingToolResultMedia.splice(0) as unknown as Array<Record<string, unknown>>,
		});
	};
	for (const message of transformedMessages) {
		if (message.role !== "toolResult") flushPendingToolResultMedia();
		if (message.role === "user" || message.role === "developer") {
			const providerPayload = (message as { providerPayload?: AssistantMessage["providerPayload"] }).providerPayload;
			const rawHistoryItems = getOpenAIResponsesHistoryItems(providerPayload, model.provider);
			if (rawHistoryItems) {
				if (model.supportsComputerUse !== true) {
					for (const item of rawHistoryItems) {
						if (item.type === "computer_call" && typeof item.call_id === "string") {
							demotedComputerCallIds.add(item.call_id);
						}
					}
				}
				const historyItems = adaptComputerHistoryForCompaction(
					degradeUnresolvedBlobHistoryItems(dropMalformedOpenAIResponsesToolCalls(rawHistoryItems)),
					model.supportsComputerUse === true,
					supportsVideoRead,
				);
				input.push(...historyItems);
				addOpenAiCallIds(
					historyItems,
					knownCallIds,
					customCallIds,
					computerCallIds,
					videoMetadataCallIds,
					videoReadCallIds,
				);
				msgIndex++;
				continue;
			}

			const contentBlocks: Array<Record<string, unknown>> = [];
			if (typeof message.content === "string") {
				if (message.content.trim().length > 0) {
					contentBlocks.push({ type: "input_text", text: message.content.toWellFormed() });
				}
			} else {
				for (const block of message.content) {
					if (block.type === "text") {
						if (!block.text || block.text.trim().length === 0) continue;
						contentBlocks.push({ type: "input_text", text: block.text.toWellFormed() });
						continue;
					}
					if (block.type === "image") {
						// Unresolved `blob:sha256:` refs must not become poisoned data
						// URLs (HTTP 400 on every later turn); degrade to a placeholder.
						if (isUnresolvedBlobRef(block.data) && !block.url) {
							contentBlocks.push({
								type: "input_text",
								text: UNRESOLVED_BLOB_IMAGE_PLACEHOLDER,
							});
							continue;
						}
						contentBlocks.push({
							type: "input_image",
							detail: "auto",
							image_url: block.url ?? `data:${block.mimeType};base64,${block.data}`,
						});
						continue;
					}
					if (block.type === "audio") {
						if (supportsAudio && isOpenAIAudioFormatAllowed(allowedAudioFormats, block.mimeType)) {
							contentBlocks.push(
								convertResponsesInputAudio(block, audioInputFormat) as unknown as Record<string, unknown>,
							);
						} else {
							contentBlocks.push({ type: "input_text", text: NON_AUDIO_PLACEHOLDER });
						}
						continue;
					}
					if (block.type === "video_data") {
						if (supportsVideo) {
							contentBlocks.push(convertResponsesInputVideo(block) as unknown as Record<string, unknown>);
						} else if (block.preview && !isUnresolvedBlobRef(block.preview.data)) {
							contentBlocks.push({
								type: "input_image",
								detail: "auto",
								image_url: block.preview.url ?? `data:${block.preview.mimeType};base64,${block.preview.data}`,
							});
						} else {
							contentBlocks.push({ type: "input_text", text: NON_VIDEO_PLACEHOLDER });
						}
						continue;
					}
					if (block.type === "video") {
						if (supportsVideoRead) {
							contentBlocks.push(
								convertResponsesInputVideoReference(block) as unknown as Record<string, unknown>,
							);
						} else if (block.preview && !isUnresolvedBlobRef(block.preview.data)) {
							contentBlocks.push({
								type: "input_image",
								detail: "auto",
								image_url: block.preview.url ?? `data:${block.preview.mimeType};base64,${block.preview.data}`,
							});
						} else {
							contentBlocks.push({ type: "input_text", text: NON_VIDEO_PLACEHOLDER });
						}
						continue;
					}
				}
			}
			if (contentBlocks.length > 0) {
				input.push({ type: "message", role: message.role, content: contentBlocks });
			}
			msgIndex++;
			continue;
		}

		if (message.role === "assistant") {
			const assistant = message as AssistantMessage;
			const providerPayload = getOpenAIResponsesHistoryPayload(
				assistant.providerPayload,
				model.provider,
				assistant.provider,
			);
			if (providerPayload) {
				if (!providerPayload.dt) demotedComputerCallIds.clear();
				if (model.supportsComputerUse !== true) {
					for (const item of providerPayload.items) {
						if (item.type === "computer_call" && typeof item.call_id === "string") {
							demotedComputerCallIds.add(item.call_id);
						}
					}
				}
				const historyItems = adaptComputerHistoryForCompaction(
					degradeUnresolvedBlobHistoryItems(dropMalformedOpenAIResponsesToolCalls(providerPayload.items)),
					model.supportsComputerUse === true,
					supportsVideoRead,
				);
				if (providerPayload.dt) {
					input.push(...historyItems);
					addOpenAiCallIds(
						historyItems,
						knownCallIds,
						customCallIds,
						computerCallIds,
						videoMetadataCallIds,
						videoReadCallIds,
					);
				} else {
					input.splice(0, input.length, ...historyItems);
					knownCallIds.clear();
					customCallIds.clear();
					computerCallIds.clear();
					videoMetadataCallIds.clear();
					videoReadCallIds.clear();
					addOpenAiCallIds(
						input,
						knownCallIds,
						customCallIds,
						computerCallIds,
						videoMetadataCallIds,
						videoReadCallIds,
					);
				}
				msgIndex++;
				continue;
			}
			const isDifferentModel =
				assistant.model !== model.id && assistant.provider === model.provider && assistant.api === model.api;

			for (const block of assistant.content) {
				if (block.type === "thinking" && assistant.stopReason !== "error" && block.thinkingSignature) {
					try {
						const reasoningItem = JSON.parse(block.thinkingSignature) as Record<string, unknown>;
						if (reasoningItem && typeof reasoningItem === "object" && reasoningItem.type === "reasoning") {
							input.push(reasoningItem);
						}
					} catch {
						logger.warn("Failed to parse assistant reasoning for remote compaction", {
							model: assistant.model,
							provider: assistant.provider,
						});
					}
					continue;
				}

				if (block.type === "text") {
					if (!block.text || block.text.trim().length === 0) continue;
					const parsedSignature = parseTextSignature(block.textSignature);
					let msgId = parsedSignature?.id;
					if (!msgId) {
						msgId = `msg_${msgIndex}`;
					} else {
						msgId = truncateResponseItemId(msgId, "msg");
					}
					input.push({
						type: "message",
						role: "assistant",
						content: [{ type: "output_text", text: block.text.toWellFormed(), annotations: [] }],
						status: "completed",
						id: msgId,
						phase: parsedSignature?.phase,
					});
					continue;
				}

				if (block.type === "toolCall") {
					const normalized = normalizeResponsesToolCallId(block.id, block.customWireName ? "ctc" : "fc");
					if (block.providerMetadata?.type === "computer") {
						const computerCall = {
							type: "computer_call",
							id: block.providerMetadata.providerItemId,
							call_id: normalized.callId,
							actions: structuredCloneJSON(block.providerMetadata.actions),
							pending_safety_checks: structuredCloneJSON(block.providerMetadata.pendingSafetyChecks),
							status: "completed",
						};
						if (model.supportsComputerUse !== true) {
							input.push(computerHistoryNote(computerCall));
							demotedComputerCallIds.add(normalized.callId);
							continue;
						}
						knownCallIds.add(normalized.callId);
						computerCallIds.add(normalized.callId);
						input.push(computerCall);
						continue;
					}
					if (block.providerMetadata?.type === "video_metadata") {
						const callItem: Record<string, unknown> = {
							type: "video_metadata_call",
							id: block.providerMetadata.providerItemId,
							call_id: normalized.callId,
							execution: block.providerMetadata.execution,
							...(block.providerMetadata.videoId !== undefined
								? { video_id: block.providerMetadata.videoId }
								: {}),
							...(block.providerMetadata.fileId !== undefined ? { file_id: block.providerMetadata.fileId } : {}),
						};
						if (!supportsVideoRead) {
							input.push(videoHistoryNote(callItem));
							continue;
						}
						knownCallIds.add(normalized.callId);
						videoMetadataCallIds.add(normalized.callId);
						input.push(callItem);
						continue;
					}
					if (block.providerMetadata?.type === "video_read") {
						const callItem: Record<string, unknown> = {
							type: "video_read_call",
							id: block.providerMetadata.providerItemId,
							call_id: normalized.callId,
							execution: block.providerMetadata.execution,
							status: "completed",
							...(block.providerMetadata.videoId !== undefined
								? { video_id: block.providerMetadata.videoId }
								: {}),
							...(block.providerMetadata.fileId !== undefined ? { file_id: block.providerMetadata.fileId } : {}),
							start_seconds: block.providerMetadata.startSeconds,
							end_seconds: block.providerMetadata.endSeconds,
							modalities: [...block.providerMetadata.modalities],
							...(block.providerMetadata.frames !== undefined
								? { frames: structuredCloneJSON(block.providerMetadata.frames) }
								: {}),
							...(block.providerMetadata.compression !== undefined
								? { compression: block.providerMetadata.compression }
								: {}),
						};
						if (!supportsVideoRead) {
							input.push(videoHistoryNote(callItem));
							continue;
						}
						knownCallIds.add(normalized.callId);
						videoReadCallIds.add(normalized.callId);
						input.push(callItem);
						continue;
					}
					let itemId: string | undefined = normalized.itemId;
					if (
						isDifferentModel &&
						(itemId?.startsWith("fc_") || itemId?.startsWith("fcr_") || itemId?.startsWith("ctc_"))
					) {
						itemId = undefined;
					}
					knownCallIds.add(normalized.callId);
					if (block.customWireName) {
						const rawInput = typeof block.arguments?.input === "string" ? block.arguments.input : "";
						customCallIds.add(normalized.callId);
						input.push({
							type: "custom_tool_call",
							id: itemId,
							call_id: normalized.callId,
							name: block.customWireName,
							input: rawInput,
						});
						continue;
					}
					input.push({
						type: "function_call",
						id: itemId,
						call_id: normalized.callId,
						name: block.name,
						arguments: stringifyJson(block.arguments) ?? "null",
					});
				}
			}

			msgIndex++;
			continue;
		}

		if (message.role === "toolResult") {
			const normalized = normalizeResponsesToolCallId(message.toolCallId);
			const { output, outputText } = encodeResponsesToolResultOutput(
				message,
				model,
				supportsImageDetailOriginal,
				pendingToolResultMedia,
			);
			if (demotedComputerCallIds.has(normalized.callId)) {
				const resultItem =
					message.providerMetadata?.type === "computer"
						? {
								type: "computer_call_output",
								call_id: normalized.callId,
								output: structuredCloneJSON(message.providerMetadata.screenshot),
								acknowledged_safety_checks: structuredCloneJSON(
									message.providerMetadata.acknowledgedSafetyChecks,
								),
							}
						: { type: "computer_call_output", call_id: normalized.callId, error: outputText };
				input.push(computerHistoryNote(resultItem));
				demotedComputerCallIds.delete(normalized.callId);
				msgIndex++;
				continue;
			}
			if (!knownCallIds.has(normalized.callId)) {
				msgIndex++;
				continue;
			}
			if (videoMetadataCallIds.has(normalized.callId)) {
				input.push({
					type: "video_metadata_call_output",
					execution:
						message.providerMetadata?.type === "video_metadata" ? message.providerMetadata.execution : "client",
					call_id: normalized.callId,
					output:
						message.providerMetadata?.type === "video_metadata"
							? structuredCloneJSON(message.providerMetadata.output)
							: outputText || "Video metadata unavailable.",
				});
				msgIndex++;
				continue;
			}
			if (videoReadCallIds.has(normalized.callId)) {
				input.push({
					type: "video_read_call_output",
					execution:
						message.providerMetadata?.type === "video_read" ? message.providerMetadata.execution : "client",
					call_id: normalized.callId,
					status: "completed",
					output:
						message.providerMetadata?.type === "video_read"
							? structuredCloneJSON(message.providerMetadata.output)
							: outputText || "Video read unavailable.",
				});
				msgIndex++;
				continue;
			}
			if (computerCallIds.has(normalized.callId)) {
				if (message.providerMetadata?.type === "computer") {
					input.push({
						type: "computer_call_output",
						call_id: normalized.callId,
						output: structuredCloneJSON(message.providerMetadata.screenshot),
						acknowledged_safety_checks: structuredCloneJSON(message.providerMetadata.acknowledgedSafetyChecks),
					});
					msgIndex++;
					continue;
				}

				const callIndex = input.findLastIndex(
					item => item.type === "computer_call" && item.call_id === normalized.callId,
				);
				if (callIndex >= 0) {
					const [call] = input.splice(callIndex, 1);
					if (call) input.splice(callIndex, 0, computerFailureNote(call, outputText));
				}
				knownCallIds.delete(normalized.callId);
				computerCallIds.delete(normalized.callId);
				msgIndex++;
				continue;
			}

			input.push({
				type: customCallIds.has(normalized.callId) ? "custom_tool_call_output" : "function_call_output",
				call_id: normalized.callId,
				output,
			});
		}

		msgIndex++;
	}
	flushPendingToolResultMedia();
	for (let index = 0; index < input.length; index++) {
		input[index] = stripOpenAIResponsesInternalMetadataForReplay(input[index]!);
	}
	return stripOpenAIResponsesOutputOnlyStatusesForReplay(hoistInterleavedResponsesToolBatchMessages(input));
}

// ============================================================================
// Endpoint requests
// ============================================================================
export async function requestOpenAiRemoteCompaction(
	model: Model,
	apiKey: string,
	compactInput: Array<Record<string, unknown>>,
	instructions: string,
	signal?: AbortSignal,
	opts?: {
		fetch?: FetchImpl;
		timeoutMs?: number;
		sessionId?: string;
		/**
		 * Explicit prompt-cache identity. Feeds the Go family affinity header
		 * (`x-opencode-session`) and the Responses body `prompt_cache_key`
		 * under the same KDL gate as the V2 request; an absent/empty key keeps
		 * the child conversation id.
		 */
		promptCacheKey?: string;
		providerSessionState?: Map<string, ProviderSessionState>;
		codexCompaction?: CodexCompactionContext;
		/** Forwarded to {@link trimRemoteCompactionInputToContextWindow}. */
		rewriteOutputs?: boolean;
	},
): Promise<OpenAiRemoteCompactionResponse> {
	model = await withResolvedHeaders(model, signal);
	let fetchImpl: FetchImpl = opts?.fetch ?? fetch;
	if (isBedrockOpenAIUrl(model.baseUrl)) {
		({ model, apiKey, fetch: fetchImpl } = await prepareBedrockCompactionRequest(model, apiKey, opts?.fetch, signal));
	}
	const endpoint = resolveOpenAiCompactEndpoint(model);
	const requestModel = resolveOpenAiCompactModel(model);
	const trimmed = trimRemoteCompactionInputToContextWindow(
		compactInput,
		new Tokenizer(model),
		model.contextWindow,
		instructions,
		undefined,
		{ rewriteOutputs: opts?.rewriteOutputs },
	);
	if (trimmed.rewrittenOutputs > 0) {
		logger.info("Rewrote trailing tool outputs before OpenAI remote compaction", {
			model: model.id,
			provider: model.provider,
			rewrittenOutputs: trimmed.rewrittenOutputs,
			estimatedTokensBefore: trimmed.estimatedTokensBefore,
			estimatedTokensAfter: trimmed.estimatedTokensAfter,
			contextWindow: model.contextWindow,
		});
	}
	assertRemoteCompactionInputFits(trimmed, model);
	// Same cache identity as the V2 request: the resolved id prefers the
	// explicit prompt-cache key and falls back to the session id, all
	// retention-gated by getOpenAIPromptCacheKey (PI_CACHE_RETENTION=none
	// resolves to nothing here, which then also drops the affinity below).
	const cacheOptions = { sessionId: opts?.sessionId, promptCacheKey: opts?.promptCacheKey };
	const promptCacheSessionId = getOpenAIPromptCacheKey(cacheOptions);
	const request: OpenAiRemoteCompactionRequest = {
		model: requestModel,
		// Preserve the native transcript. Only oversized trailing tool outputs are
		// rewritten above, reducing the request without losing assistant turns,
		// reasoning, or call/result pairing.
		input: trimmed.input,
		instructions,
		...(promptCacheSessionId ? { prompt_cache_key: promptCacheSessionId } : {}),
	};
	const isAzureOpenAiResponses = (model.remoteCompaction?.api ?? model.api) === "azure-openai-responses";
	const isCodexResponses =
		model.provider === "openai-codex" || (model.remoteCompaction?.api ?? model.api) === "openai-codex-responses";
	const headers: Record<string, string> = isAzureOpenAiResponses
		? {
				"content-type": "application/json",
				"api-key": apiKey,
				...model.headers,
			}
		: {
				"content-type": "application/json",
				Authorization: `Bearer ${apiKey}`,
				...model.headers,
			};
	// Same gate as the V2 request, against the request this compaction actually
	// sends. Azure keeps its plain header shape (V2 skips the cascade there too).
	// Only an EXPLICIT prompt-cache key feeds the affinity; the sessionId-derived
	// cache id never does. `promptCacheSessionId` is already retention-gated.
	if (!isAzureOpenAiResponses) {
		applyInferenceHeaders(headers, {
			provider: model.provider,
			providerType: model.providerType,
			protocol: "openai",
			sessionId: opts?.sessionId,
			compat: model.compat,
			cacheAffinity: resolveOpenCodeGoCacheAffinity(
				remoteCompactionPolicyModel(model),
				opts?.promptCacheKey ? promptCacheSessionId : undefined,
			),
		});
	}
	applySessionHeader(headers, model.compat, opts?.sessionId);

	// Codex endpoints require additional auth headers
	if (isCodexResponses) {
		// Keep transport loading on the actual Codex request path, not compaction policy inspection.
		const { createOpenAICodexCompatibilityMetadata } =
			await import("@oh-my-pi/pi-ai/providers/openai-codex-responses");
		const accountId = getCodexAccountId(apiKey);
		if (accountId) {
			headers[OPENAI_HEADERS.ACCOUNT_ID] = accountId;
		}
		applyCodexResidencyHeader(headers, apiKey);
		const attestation = await getCodexAttestationHeader(accountId);
		if (attestation) {
			headers[OPENAI_HEADERS.ATTESTATION] = attestation;
		}
		headers[OPENAI_HEADERS.ORIGINATOR] = OPENAI_HEADER_VALUES.ORIGINATOR_CODEX;
		// This compaction request sends no `service_tier`, so the hint is model-only.
		headers[OPENAI_HEADERS.ROUTING_HINT] = codexRoutingHint(request.model, undefined);
		Object.assign(
			headers,
			createOpenAICodexCompatibilityMetadata({
				sessionId: opts?.sessionId,
				providerSessionState: opts?.providerSessionState,
				requestKind: "compaction",
				compaction: createOpenAICodexCompactionRequestContext({
					context: opts?.codexCompaction,
					implementation: "responses_compact",
				}),
				includeInstallationHeader: true,
			}).headers,
		);
		// codex-rs routes `/responses/compact` through `build_responses_request`:
		// instructions always ride as a leading input item, and a Responses Lite
		// session additionally takes the Lite rewrite and marker header.
		moveCodexInstructionsToInput(request);
		if (compactionUsesResponsesLite(model)) {
			applyCodexResponsesLiteShape(request);
			headers[OPENAI_HEADERS.RESPONSES_LITE] = "true";
			request.reasoning = {
				...request.reasoning,
				context: "all_turns",
			};
			request.include = Array.from(new Set([...(request.include ?? []), "reasoning.encrypted_content"]));
		}
	}

	const response = await fetchImpl(endpoint, {
		method: "POST",
		headers,
		body: stringifyJson(isCodexResponses ? withCodexRoutingFieldsFirst(request) : request),
		signal: ptree.combineSignals(signal, opts?.timeoutMs ?? REMOTE_COMPACTION_TIMEOUT_MS),
	});

	if (!response.ok) {
		const cause = await captureOpenAIHttpError(response);
		logger.warn("OpenAI remote compaction failed", {
			endpoint,
			status: response.status,
			statusText: response.statusText,
			errorText: cause.captured.bodyText ?? "",
		});
		throw new ProviderHttpError(
			`Remote compaction failed (${response.status} ${response.statusText})`,
			response.status,
			{
				headers: response.headers,
				cause,
			},
		);
	}

	const data = (await response.json()) as { output?: unknown[]; usage?: unknown } | undefined;
	const rawOutput = data?.output ?? [];
	const replacementHistory = rawOutput.filter(
		(item): item is Record<string, unknown> =>
			!!item && typeof item === "object" && shouldKeepOpenAiCompactOutputItem(item as Record<string, unknown>),
	);
	const compactionItem = replacementHistory.findLast((item): item is OpenAiRemoteCompactionItem => {
		if (item.type === "compaction" && typeof item.encrypted_content === "string") return true;
		if (item.type === "compaction_summary") return true;
		return false;
	});
	if (!compactionItem) {
		const outputTypes = rawOutput.map(item =>
			typeof item === "object" && item !== null ? (item as Record<string, unknown>).type : typeof item,
		);
		logger.warn("Remote compaction response missing compaction item", {
			endpoint,
			model: model.id,
			provider: model.provider,
			rawOutputLength: rawOutput.length,
			outputTypes,
			replacementHistoryLength: replacementHistory.length,
		});
		throw new Error("Remote compaction response missing compaction item");
	}
	const usage = parseResponsesCompactionUsage(data?.usage);
	return { provider: model.provider, replacementHistory, compactionItem, ...(usage ? { usage } : {}) };
}

/**
 * Generic remote-compaction POST. Two wire shapes are auto-selected by
 * endpoint suffix so a single `compaction.remoteEndpoint` setting can point at
 * either a purpose-built omp summarizer (`{systemPrompt, prompt}` → `{summary}`)
 * or any OpenAI-compatible chat-completions server (`/chat/completions`,
 * `/v1/chat/completions`, …) as reported for llama.cpp / vLLM / etc. in
 * issue #4630: without this, the omp payload was rejected with
 * HTTP 400 `"'messages' is required"`, compaction silently fell back to
 * local summarization, and context grew unbounded.
 *
 * On chat-completions endpoints the model's request headers are resolved for
 * each call, its wire id is sent (llama.cpp requires it), and `opts.apiKey` is
 * forwarded as `Authorization: Bearer`. Custom summarizers receive no model
 * credentials. `opts.onPayload` can inspect or replace either request body.
 * Callers wrap this in `withAuth` so 401s force-refresh through the standard
 * credential rotation policy.
 */
export async function requestRemoteCompaction(
	endpoint: string,
	request: RemoteCompactionRequest,
	signal?: AbortSignal,
	opts?: {
		fetch?: FetchImpl;
		timeoutMs?: number;
		model?: Model;
		apiKey?: string;
		onPayload?: SimpleStreamOptions["onPayload"];
	},
): Promise<RemoteCompactionResponse> {
	let endpointPath = endpoint;
	try {
		endpointPath = new URL(endpoint).pathname;
	} catch {
		// Keep the raw endpoint for relative/custom fetch implementations.
	}
	const isChatCompletions = /\/chat\/completions\/?$/.test(endpointPath);
	const headers = new Headers({ "content-type": "application/json" });
	if (isChatCompletions) {
		if (opts?.apiKey) headers.set("Authorization", `Bearer ${opts.apiKey}`);
		const model = opts?.model;
		const configuredHeaders = model ? (await withResolvedHeaders(model, signal)).headers : undefined;
		// `set` replaces case-insensitively, so a configured `authorization` overrides the default bearer.
		if (configuredHeaders) {
			for (const name in configuredHeaders) headers.set(name, configuredHeaders[name]!);
		}
	}

	let body: unknown = isChatCompletions
		? {
				model: opts?.model ? resolveOpenAiCompactModel(opts.model) : undefined,
				messages: [
					{ role: "system", content: request.systemPrompt },
					{ role: "user", content: request.prompt },
				],
				stream: false,
				max_tokens: request.maxTokens,
			}
		: { systemPrompt: request.systemPrompt, prompt: request.prompt, maxTokens: request.maxTokens };
	const replacement = await opts?.onPayload?.(body, opts.model, signal);
	if (replacement !== undefined) body = replacement;

	const response = await (opts?.fetch ?? fetch)(endpoint, {
		method: "POST",
		headers,
		body: stringifyJson(body),
		signal: ptree.combineSignals(signal, opts?.timeoutMs ?? REMOTE_COMPACTION_TIMEOUT_MS),
	});

	if (!response.ok) {
		const errorText = await response.text().catch(() => "");
		logger.warn("Remote compaction failed", {
			endpoint,
			status: response.status,
			statusText: response.statusText,
			errorText,
		});
		throw new ProviderHttpError(
			`Remote compaction failed (${response.status} ${response.statusText})`,
			response.status,
			{
				headers: response.headers,
			},
		);
	}

	if (isChatCompletions) {
		type ChatCompletionsResponse = {
			choices?: Array<{
				message?: {
					content?: string | Array<{ type?: string; text?: string }> | null;
				};
			}>;
		};
		const data = (await response.json()) as ChatCompletionsResponse | undefined;
		const choice = data?.choices?.[0]?.message?.content;
		let summary: string | undefined;
		if (typeof choice === "string") {
			summary = choice;
		} else if (Array.isArray(choice)) {
			summary = choice
				.filter((part): part is { type?: string; text: string } => typeof part?.text === "string")
				.map(part => part.text)
				.join("");
		}
		if (typeof summary !== "string" || summary.length === 0) {
			throw new Error("Remote compaction response missing choices[0].message.content");
		}
		return { summary };
	}

	const data = (await response.json()) as RemoteCompactionResponse | undefined;
	if (!data || typeof data.summary !== "string") {
		throw new Error("Remote compaction response missing summary");
	}

	return data;
}
