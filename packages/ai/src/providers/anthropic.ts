import {
	anthropicApiVersionAcceptsSamplingParams,
	isAnthropicSigningProxyUrl,
	isOfficialAnthropicApiUrl,
	resolveAnthropicApiVersion,
} from "@oh-my-pi/pi-catalog/compat/anthropic";
import { isKimiCodeEndpoint } from "@oh-my-pi/pi-catalog/compat/kimi-code";
import { hostMatchesUrl, isVertexRawPredictUrl, modelMatchesHost } from "@oh-my-pi/pi-catalog/hosts";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import {
	getSupportedStandardEfforts,
	mapEffortToAnthropicAdaptiveEffort,
	minimumSupportedEffort,
} from "@oh-my-pi/pi-catalog/model-thinking";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { calculateCost, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { isAnthropicOAuthToken } from "@oh-my-pi/pi-catalog/utils";
import { parseGitHubCopilotApiKey, resolveCopilotTokenBilling } from "@oh-my-pi/pi-catalog/wire/github-copilot";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import {
	$env,
	$flag,
	logger,
	parseJsonWithRepair,
	parseStreamingJsonThrottled,
	readSseEvents,
	type ServerSentEvent,
} from "@oh-my-pi/pi-utils";
import { NO_AUTH_SENTINEL } from "../auth-retry";
import { renderDemotedThinking } from "../dialect/demotion";
import * as AIError from "../error";
import { parseToolCallArguments } from "../utils/tool-call-arguments";
import { reportProviderLatch } from "../utils/provider-latch";
import { notifyProviderRetry, waitForRetry } from "../utils/retry-wait";
import { getEnvApiKey } from "../env-api-key";
import { OUTPUT_FALLBACK_BUFFER } from "../stream";
import { wrapFetchForRequestCompression } from "../utils/request-compression";
import { anthropicSendsFastMode } from "../types";
import type {
	AnthropicCompactionFiles,
	AnthropicCompactionPayload,
	AnthropicCompactionRequest,
	AnthropicFallbackContent,
	AnthropicFallbackCreditHandle,
	AnthropicMessagePayload,
	AnthropicOutputEffort,
	AnthropicRequestControls,
	AnthropicServerToolContent,
	AnthropicToolChange,
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	CacheRetention,
	Context,
	DeveloperMessage,
	FetchImpl,
	Message,
	Model,
	ProviderInputTransformation,
	ProviderPayload,
	ProviderSessionState,
	RawSseEvent,
	RedactedThinkingContent,
	RefusalTimeline,
	ServiceTier,
	SimpleStreamOptions,
	StopReason,
	StreamFunction,
	StreamOptions,
	TextContent,
	ThinkingContent,
	Tool,
	ToolCall,
	ToolResultMessage,
	Usage,
	UserContentBlock,
} from "../types";
import {
	getHeaderCaseInsensitive,
	isRecord,
	normalizeSystemPrompts,
	normalizeToolCallId,
	resolveCacheAffinitySessionId,
	resolveCacheRetention,
	systemPromptCacheAnchor,
} from "../utils";
import { createAbortSourceTracker } from "../utils/abort";
import {
	clearStreamingPartialJson,
	copyPerCallContextMessage,
	type ConversationalUserCarrier,
	isConversationalUser,
	isDemotedThinking,
	isPerCallContextMessage,
	isSyntheticUser,
	kConversationalUser,
	kStreamingBlockIndex,
	kStreamingLastParseLen,
	kStreamingPartialJson,
} from "../utils/block-symbols";
import { withReplaySafeStreamRetry } from "../utils/empty-completion-retry";
import { AssistantMessageEventStream } from "../utils/event-stream";
import {
	appendRawHttpRequestDumpForRefusal,
	finalizeErrorMessage,
	type RawHttpRequestDump,
} from "../utils/http-inspector";
import {
	getStreamFirstEventTimeoutMs,
	getStreamIdleTimeoutMs,
	iterateWithIdleTimeout,
	iterateWithTerminalGrace,
} from "../utils/idle-iterator";
import {
	ANTHROPIC_SLOW_USAGE_LIMIT,
	ANTHROPIC_USAGE_LIMIT_HEADER,
	parseAnthropicSlowModeHeaders,
} from "./anthropic-slow-mode";
import { notifyProviderResponse } from "../utils/provider-response";
import { getHeadersFromError, getRetryAfterMsFromHeaders } from "../utils/retry-after";
import { COMBINATOR_KEYS, NO_STRICT, toolWireSchema } from "../utils/schema";
import { spillToDescription } from "../utils/schema/spill";
import { createSdkStreamRequestOptions } from "../utils/sdk-stream-timeout";
import { notifyRawSseEvent } from "../utils/sse-debug";
import { sendsAnthropicToolChanges, toolRedefinition } from "../utils/tool-carry";
import { declaredToolDefinitions, planToolChanges, type ToolStep, type ToolTurn } from "../utils/tool-changes";
import { isForcedToolChoice } from "../utils/tool-choice";
import {
	AnthropicConnectionTimeoutError,
	type AnthropicFetchOptions,
	AnthropicMessagesClient,
	type AnthropicMessagesClientLike,
	calculateAnthropicRetryDelayMs,
} from "./anthropic-client";
import {
	type ToolInputSchema as AnthropicToolInputSchema,
	type Tool as AnthropicWireTool,
	type Usage as AnthropicWireUsage,
	COMPACTION_BETA,
	LEGACY_COMPACTION_BETA,
	type CompactionBlockParam,
	type CompactionEdit,
	type ContentBlockParam,
	type FallbackParam,
	isAnthropicServerToolHistoryBlock,
	type MessageCreateParams,
	type MessageCreateParamsStreaming,
	type MessageParam,
	type OutputConfig,
	parseAnthropicInputTransformations,
	type AnthropicStreamEvent,
	type RawMessagePingEvent,
	type RawMessageStreamEvent,
	THINKING_BINDING_CONTROLS_BETA,
	THINKING_DISPLAY_TITLES_BETA,
	THINKING_DISPLAY_UPDATES_BETA,
	type ThinkingDisplay,
	type TextBlockParam,
	type ThinkingConfigParam,
} from "./anthropic-wire";
import {
	claudeBillingHeaderPrefix,
	claudeCodeSystemInstruction,
	adoptRequiredClaudeCodeVersion,
	claudeToolPrefix,
	getClaudeCodeVersion,
} from "./claude-code-fingerprint";
import { applyCopilotUsageFrame, markMissingCopilotUsageFrame } from "./github-copilot-billing";
import {
	buildCopilotDynamicHeaders,
	getCachedCopilotIntegrationId,
	getCopilotIntegrationCacheKey,
	hasCopilotVisionInput,
	resolveCopilotRequestIdentity,
	wrapFetchForCopilotFallback,
} from "./github-copilot-headers";
import { prepareAnthropicImageContext } from "./anthropic-images";
import { isAnthropicNarrationSignature, servedModelFromAnthropicSignature } from "./anthropic-signature";
import { getOpenAIPromptCacheKey } from "./openai-shared";
import { applyInferenceHeaders } from "./inference-headers";
import { applyStencilSpeedHeader, recordStencilServedTier, stripStencilBodySpeed } from "./stencil-speed";
import {
	hasAnthropicMessageControls,
	isReplayTurnBoundary,
	redactSensitiveCredentials,
	transformMessages,
} from "./transform-messages";
import { flattenFallbackMediaBlocks, NON_VISION_IMAGE_PLACEHOLDER } from "./vision-guard";
import { applyFinalizeResult } from "./assistant-stream";
import {
	injectedClientBaseUrl,
	resolvesToOfficialAnthropicEndpoint,
	supportsAnthropicCompaction,
	supportsAnthropicCompactionOnClient,
} from "./anthropic-compaction";
import {
	applyClaudeToolPrefix,
	deriveClaudeDeviceId,
	extractClaudeMetadataSessionId,
	generateClaudeCloakingUserId,
	isClaudeCloakingUserId,
	readAnthropicMetadataAccountId,
	readAnthropicMetadataString,
	rebindAnthropicMetadataUserId,
	resolveAnthropicMetadataUserId,
	stripClaudeToolPrefix,
} from "./anthropic-identity";
import { fitBedrockAnthropicPayload } from "./bedrock-anthropic";
import { buildClaudeCodeTlsFetchOptions, resolveAnthropicBaseUrl } from "./anthropic-http-options";
import {
	buildBetaHeader,
	mergeAnthropicBetaHeader,
	midConversationSystemClearAtBeta,
	midConversationToolChangesBeta,
	midConversationOutputConfigBeta,
	contextManagementBeta,
	cacheDiagnosisBeta,
	structuredOutputsBeta,
	fallbackCreditBeta,
	promptCachingScopeBeta,
	extendedCacheTtlBeta,
	fineGrainedToolStreamingBeta,
	interleavedThinkingBeta,
	fastModeBeta,
	taskBudgetBeta,
	effortBeta,
	serverSideFallbackBeta,
	buildClaudeCodeBetas,
	buildAnthropicHeaders,
	resolveAnthropicCustomHeadersForBaseUrl,
	mergeHeaders,
	normalizeExtraBetas,
	messageThreadsBeta,
	advancedToolUseBeta,
	inlineToolsBeta,
	cacheTouchBetas,
	rejectedAnthropicBetas,
} from "./anthropic-headers";
import {
	CACHE_KEEPALIVE_HEADER,
	CACHE_TOUCH_PATH,
	armClaudeCacheKeepalive,
	isClaudeCacheKeepaliveAvailable,
	settleClaudeCacheKeepalive,
	stopClaudeCacheKeepalive,
} from "./anthropic-cache-keepalive";
import { AnthropicRefusalCapture } from "./anthropic-refusal-timeline";
import {
	type ClaudeCodeTurn,
	claudeCodeBillingFields,
	claudeCodeDiagnostics,
	resolveClaudeCodeTurn,
} from "./claude-code-turn";
import {
	type AnthropicThreadChains,
	AnthropicThreadTurn,
	anthropicThreadChain,
	wantsAnthropicThreads,
} from "./anthropic-threads";
import {
	ANTHROPIC_OPAQUE_CLIENT_ANCHOR_KEY,
	anthropicProviderSessionStateKey,
	clearAnthropicFastModeFallback,
	isAnthropicFastModeFallbackDisabled,
	normalizeAnthropicBaseUrl,
} from "./anthropic-state";

export {
	applyClaudeToolPrefix,
	clearAnthropicFastModeFallback,
	deriveClaudeDeviceId,
	generateClaudeCloakingUserId,
	isAnthropicFastModeFallbackDisabled,
	isClaudeCloakingUserId,
	normalizeAnthropicBaseUrl,
	resolveAnthropicMetadataUserId,
	stripClaudeToolPrefix,
};
export { resolvesToOfficialAnthropicEndpoint, supportsAnthropicCompaction, supportsAnthropicCompactionOnClient };

/** Redemption window of a refusal's `fallback_credit_token` (documented: five minutes from the refusal). */
const FALLBACK_CREDIT_TTL_MS = 5 * 60 * 1000;

/** Betas that govern breakpoint `ttl`/`scope`: a body without them advertises neither. */
const promptCacheBetas: ReadonlySet<string> = new Set([extendedCacheTtlBeta, promptCachingScopeBeta]);

/** Betas gating the pre-release fields the `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` kill switch removes. */
const killSwitchBetas: ReadonlySet<string> = new Set([
	THINKING_BINDING_CONTROLS_BETA,
	contextManagementBeta,
	COMPACTION_BETA,
	LEGACY_COMPACTION_BETA,
	structuredOutputsBeta,
	taskBudgetBeta,
	midConversationToolChangesBeta,
]);

const nativeSpeedBetas = new Set([fastModeBeta]);

/** Remove the `dropped` betas from every `anthropic-beta` entry (any casing); the input when unchanged. */
function stripHeaderBetas(headers: Record<string, string>, dropped: ReadonlySet<string>): Record<string, string> {
	let stripped: Record<string, string> | undefined;
	for (const key in headers) {
		if (key.toLowerCase() !== "anthropic-beta") continue;
		const betas = normalizeExtraBetas(headers[key]);
		const kept = betas.filter(beta => !dropped.has(beta));
		if (kept.length === betas.length) continue;
		stripped ??= { ...headers };
		if (kept.length === 0) delete stripped[key];
		else stripped[key] = kept.join(",");
	}
	return stripped ?? headers;
}

/** Whether a thinking config carries a defined `block_binding` (the binding-controls beta's field). */
function carriesThinkingBinding(thinking: MessageCreateParamsStreaming["thinking"] | undefined): boolean {
	return thinking !== undefined && "block_binding" in thinking && thinking.block_binding !== undefined;
}

/** Whether a request message defines a tool by value. */
function definesToolInline(message: MessageCreateParamsStreaming["messages"][number] | undefined): boolean {
	return (
		message?.role === "system" &&
		Array.isArray(message.content) &&
		message.content.some(block => block.type === "tool_addition" && block.tool.type === "tool_definition")
	);
}

/**
 * Whether a request needs the inline-tools beta: it defines a tool by value, or replays a compaction
 * block whose tool changes do.
 */
function carriesInlineTools(messages: MessageCreateParamsStreaming["messages"]): boolean {
	return messages.some(
		message =>
			definesToolInline(message) ||
			(Array.isArray(message.content) &&
				message.content.some(
					block =>
						block.type === "compaction" &&
						block.tool_changes?.some(({ tool }) => isRecord(tool) && tool.type === "tool_definition"),
				)),
	);
}

/**
 * Whether the endpoint refused a request over a tool it defines by value. Validators name the block
 * or its beta, or only the position of the message holding it (`messages.3.content.0`).
 */
function rejectsInlineTools(error: unknown, messages: MessageCreateParamsStreaming["messages"]): boolean {
	if (AIError.status(error) !== 400 || !messages.some(definesToolInline)) return false;
	const text = error instanceof Error ? error.message : String(error);
	if (/tool_definition|inline-tools|tool_name_conflict|available_tools_limit_exceeded/.test(text)) return true;
	return [...text.matchAll(/\bmessages\.(\d+)\b/g)].some(match => definesToolInline(messages[Number(match[1])]));
}

function resolveAnthropicControlBetas(model: Model<"anthropic-messages">): string[] {
	const betas: string[] = [];
	if (model.compat.supportsTurnScopedSystem) betas.push(midConversationSystemClearAtBeta);
	if (model.compat.supportsMidConversationToolChanges) betas.push(midConversationToolChangesBeta);
	if (model.compat.supportsPerMessageEffort) betas.push(midConversationOutputConfigBeta);
	return betas;
}

type AnthropicCacheControl = NonNullable<TextBlockParam["cache_control"]>;
type AnthropicImageMediaType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";
const ANTHROPIC_IMAGE_MEDIA_TYPES = new Set<string>(["image/jpeg", "image/png", "image/gif", "image/webp"]);

function normalizeAnthropicImageMediaType(mimeType: string): AnthropicImageMediaType | undefined {
	const normalized = mimeType.trim().toLowerCase();
	if (normalized === "image/jpg") return "image/jpeg";
	return ANTHROPIC_IMAGE_MEDIA_TYPES.has(normalized) ? (normalized as AnthropicImageMediaType) : undefined;
}

type AnthropicOutputConfig = NonNullable<MessageCreateParamsStreaming["output_config"]>;

const ANTHROPIC_STOP_SEQUENCES_MAX = 4;
let warnedStopSequencesTrim = false;

/** Endpoint behaviour learned at runtime for one (baseUrl, modelId); every flag is cleared on session close. */
const LEARNED_FLAGS = [
	"strictToolsDisabled",
	"fastModeDisabled",
	/** The endpoint rejected a replayed unsigned thinking block: demote unsigned thinking to text. */
	"replayUnsignedThinkingDisabled",
	/** Signatures were still rejected after unsigned demotion: drop replayed thinking entirely. */
	"thinkingReplayDisabled",
	/** The endpoint rejected `cache_control`: omit every breakpoint. */
	"cacheControlUnsupported",
	/** The endpoint refused only the breakpoint `ttl`/`scope` options: keep breakpoints without them. */
	"cacheControlOptionsUnsupported",
	/** The endpoint refused a tool defined by value: redeclare changed tools at the top level instead. */
	"inlineToolsUnsupported",
] as const;

type AnthropicProviderSessionState = ProviderSessionState & { [K in (typeof LEARNED_FLAGS)[number]]: boolean } & {
	/** Anchor re-arm generation this opaque-client state last observed (a mismatch is an unswept re-arm). */
	fastModeRearmGeneration: number;
	/** Thinking blocks stripped after a 400 rejected their replay. */
	prefixDroppedThinkingBlocks: Set<string>;
	/** Server-reported `prefix_binding_mismatch` drops already warned about. */
	reportedPrefixDroppedThinking: Set<string>;
	/** Account-scoped message-thread chains per routing session. */
	threads: AnthropicThreadChains;
	/** `anthropic-beta` values the endpoint refused for this credential: withheld from every request. */
	rejectedBetas: Set<string>;
	/** Routing session ID → request ID of the cache-keepalive sender armed through this state. */
	keepaliveSessions: Map<string, string>;
	/**
	 * Whether a request crossed the many-image threshold: the tighter cap then stays for the session so
	 * images already sent capped never grow back (the first re-encode is reported as the `image-cap` latch).
	 */
	manyImageCapEngaged: boolean;
};

function createAnthropicProviderSessionState(): AnthropicProviderSessionState {
	const state = {
		fastModeRearmGeneration: 0,
		prefixDroppedThinkingBlocks: new Set(),
		reportedPrefixDroppedThinking: new Set(),
		threads: new Map(),
		rejectedBetas: new Set(),
		keepaliveSessions: new Map(),
		manyImageCapEngaged: false,
		releaseSession: sessionId => {
			state.threads.delete(sessionId);
			state.keepaliveSessions.delete(sessionId);
			stopClaudeCacheKeepalive(sessionId);
		},
		close: () => {
			for (const flag of LEARNED_FLAGS) state[flag] = false;
			state.prefixDroppedThinkingBlocks.clear();
			state.reportedPrefixDroppedThinking.clear();
			state.threads.clear();
			state.rejectedBetas.clear();
			// Another state sharing the session ID may have armed a newer sender since: leave that one running.
			for (const [sessionId, requestId] of state.keepaliveSessions) stopClaudeCacheKeepalive(sessionId, requestId);
			state.keepaliveSessions.clear();
			state.manyImageCapEngaged = false;
		},
	} as AnthropicProviderSessionState;
	for (const flag of LEARNED_FLAGS) state[flag] = false;
	return state;
}

/** Per-client state maps for opaque injected clients, anchored in the caller's session. */
type AnthropicOpaqueClientAnchor = ProviderSessionState & {
	stores: WeakMap<AnthropicMessagesClientLike, Map<string, ProviderSessionState>>;
	/** Bumped once per fast-mode re-arm; monotone, never reset. */
	fastModeRearmGeneration: number;
};

function anthropicOpaqueClientAnchor(
	providerSessionState: Map<string, ProviderSessionState>,
): AnthropicOpaqueClientAnchor {
	const existing = providerSessionState.get(ANTHROPIC_OPAQUE_CLIENT_ANCHOR_KEY);
	if (
		existing !== undefined &&
		"stores" in existing &&
		existing.stores instanceof WeakMap &&
		"fastModeRearmGeneration" in existing &&
		typeof existing.fastModeRearmGeneration === "number"
	) {
		return existing as AnthropicOpaqueClientAnchor;
	}
	const freshAnchor: AnthropicOpaqueClientAnchor = {
		stores: new WeakMap(),
		fastModeRearmGeneration: 0,
		close: () => {
			freshAnchor.stores = new WeakMap();
		},
	};
	providerSessionState.set(ANTHROPIC_OPAQUE_CLIENT_ANCHOR_KEY, freshAnchor);
	return freshAnchor;
}

function getAnthropicProviderSessionState(
	providerSessionState: Map<string, ProviderSessionState> | undefined,
	client: AnthropicMessagesClientLike | undefined,
	baseUrl: string,
	modelId: string,
): AnthropicProviderSessionState | undefined {
	// No map: the caller opted out of session state; an injected client does not opt back in.
	if (!providerSessionState) return undefined;
	const clientBaseUrl = client !== undefined ? injectedClientBaseUrl(client) : undefined;
	let store = providerSessionState;
	let anchor: AnthropicOpaqueClientAnchor | undefined;
	if (client !== undefined && clientBaseUrl === undefined) {
		anchor = anthropicOpaqueClientAnchor(providerSessionState);
		store = anchor.stores.get(client) ?? new Map();
		anchor.stores.set(client, store);
	}
	const key = anthropicProviderSessionStateKey(clientBaseUrl ?? baseUrl, modelId);
	const existing = store.get(key) as AnthropicProviderSessionState | undefined;
	const state = existing ?? createAnthropicProviderSessionState();
	if (existing) {
		existing.prefixDroppedThinkingBlocks ??= new Set();
		existing.reportedPrefixDroppedThinking ??= new Set();
		existing.cacheControlUnsupported ??= false;
		existing.cacheControlOptionsUnsupported ??= false;
		existing.threads ??= new Map();
		existing.rejectedBetas ??= new Set();
		existing.keepaliveSessions ??= new Map();
		existing.manyImageCapEngaged ??= false;
	} else {
		store.set(key, state);
	}
	// An opaque client's state is resolved only here, so a fast-mode re-arm the
	// sweep cannot reach lands here: lower the sticky fallback and take the stamp.
	if (anchor !== undefined && state.fastModeRearmGeneration !== anchor.fastModeRearmGeneration) {
		state.fastModeRearmGeneration = anchor.fastModeRearmGeneration;
		state.fastModeDisabled = false;
	}
	return state;
}

function getCacheControl(
	model: Model<"anthropic-messages">,
	cacheRetention: CacheRetention | undefined,
	isOAuthToken = false,
): { retention: CacheRetention; cacheControl?: AnthropicCacheControl } {
	// API keys default to cheap 5m writes; OAuth (Claude Code seats) matches Claude
	// Code's 1h default where supported. An explicit retention always wins.
	const defaultRetention = isOAuthToken && model.compat.supportsLongCacheRetention ? "long" : "short";
	const retention = resolveCacheRetention(cacheRetention, defaultRetention);
	if (retention === "none") return { retention };
	const ttl = retention === "long" && model.compat.supportsLongCacheRetention ? "1h" : undefined;
	return { retention, cacheControl: { type: "ephemeral", ...(ttl && { ttl }) } };
}

// Claude Code mode: mimic the CLI's direct inference transport. Constants live
// in the leaf module so registry/usage consumers avoid an init cycle.
export * from "./claude-code-fingerprint";

function createClaudeBillingHeader(firstUserMessageText: string, turn: ClaudeCodeTurn | undefined): string {
	// Fingerprint: SHA256(salt + msg[4] + msg[7] + msg[20] + version)[:3], as CC's
	// computeFingerprint, seeded from the first conversational wire user turn.
	const k = [4, 7, 20].map(i => firstUserMessageText[i] ?? "0").join("");
	const version = getClaudeCodeVersion();
	const versionSuffix = Bun.SHA256.hash(`59cf53e54c78${k}${version}`, "hex").slice(0, 3);
	// The cch placeholder is replaced with the real attestation hash by wrapFetchForCch.
	const turnFields = turn ? claudeCodeBillingFields(turn) : "";
	return `${claudeBillingHeaderPrefix} cc_version=${version}.${versionSuffix}; cc_entrypoint=cli; ${CCH_PLACEHOLDER_STR};${turnFields}`;
}

// cch attestation: XXHash64(body_with_placeholder, seed) low-20-bits, 5 hex chars.
const CCH_SEED = 0x4d659218e32a3268n;
const CCH_PLACEHOLDER_STR = "cch=00000";
const cchEncoder = new TextEncoder();
const CCH_PLACEHOLDER = cchEncoder.encode(CCH_PLACEHOLDER_STR);
// Exact JSON prefix of the billing block at system[0]; user content (in `messages`, system[2]) cannot match.
const BILLING_SYSTEM_MARKER = cchEncoder.encode(`"system":[{"type":"text","text":"${claudeBillingHeaderPrefix}`);
const CCH_BILLING_SEARCH_WINDOW = 150;

function patchCch(body: Uint8Array): "patched" | "no-billing-header" | "unanchored" {
	// Buffer#indexOf is a native memmem: the marker sits near the end of the body
	// (benchmarked ~7.5x faster than a JS scan on a 1MB body).
	const view = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
	const markerIdx = view.indexOf(BILLING_SYSTEM_MARKER);
	if (markerIdx === -1) return "no-billing-header";
	const searchFrom = markerIdx + BILLING_SYSTEM_MARKER.length;
	const idx = view.indexOf(CCH_PLACEHOLDER, searchFrom);
	if (idx === -1 || idx - searchFrom > CCH_BILLING_SEARCH_WINDOW) return "unanchored";
	// Hash with the placeholder in place (matches CC's in-place behaviour).
	const cch = (Bun.hash.xxHash64(body, CCH_SEED) & 0xfffffn).toString(16).padStart(5, "0");
	for (let i = 0; i < 5; i++) body[idx + 4 + i] = cch.charCodeAt(i);
	return "patched";
}

/** Patches the Claude Code billing-header `cch` attestation into request bodies; others pass through. */
export function wrapFetchForCch(base: FetchImpl): FetchImpl {
	return (input, init) => {
		if (init?.body && typeof init.body === "string" && init.body.includes(CCH_PLACEHOLDER_STR)) {
			const encoded = cchEncoder.encode(init.body);
			// E.g. an `onPayload` hook reordered the first system block's keys: send
			// unattested (cch stays `00000`) but surface the fingerprint regression.
			if (patchCch(encoded) === "unanchored") {
				logger.warn("anthropic: cch billing placeholder present but not patched; sending unattested request");
			}
			return base(input, { ...init, body: encoded });
		}
		return base(input, init);
	};
}

const UMANS_WEBSEARCH_PROVIDER_HEADER = "X-Umans-Websearch-Provider";
const UMANS_WEBSEARCH_TOOL_NAME = "web_search";

function getUmansWebSearchHeader(
	model: Model<"anthropic-messages">,
	headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
	if (!modelMatchesHost(model, "umans")) return undefined;
	const explicit = getHeaderCaseInsensitive(headers, UMANS_WEBSEARCH_PROVIDER_HEADER);
	const provider = (explicit !== undefined ? explicit : $env.UMANS_WEBSEARCH_PROVIDER)?.trim().toLowerCase();
	return provider === "native" || provider === "exa" ? { [UMANS_WEBSEARCH_PROVIDER_HEADER]: provider } : undefined;
}

/**
 * Whether a request to `model` sends the tool `name` for the host to run itself, never dispatching the call to the
 * client: the same decision `encodeAnthropicToolName` makes on the wire.
 */
export function anthropicHostRunsTool(
	model: Model<"anthropic-messages">,
	name: string,
	headers?: Record<string, string>,
): boolean {
	const gatewayWebSearch = getUmansWebSearchHeader(model, mergeHeaders(model.headers, headers)) !== undefined;
	return shouldUseUmansGatewayWebSearch(name, gatewayWebSearch);
}

function shouldUseUmansGatewayWebSearch(name: string, enabled: boolean): boolean {
	return enabled && name.toLowerCase() === UMANS_WEBSEARCH_TOOL_NAME;
}

function encodeAnthropicToolName(
	name: string,
	isOAuthToken: boolean,
	escapeBuiltinToolNames: boolean,
	useUmansGatewayWebSearch = false,
): string {
	if (shouldUseUmansGatewayWebSearch(name, useUmansGatewayWebSearch)) return name;
	if (escapeBuiltinToolNames) return `${claudeToolPrefix}${name}`;
	return isOAuthToken ? applyClaudeToolPrefix(name) : name;
}

type AnthropicImageSource =
	| { type: "base64"; media_type: AnthropicImageMediaType; data: string }
	| { type: "url"; url: string }
	| { type: "file"; file_id: string };

type AnthropicTextOrImageBlock = { type: "text"; text: string } | { type: "image"; source: AnthropicImageSource };
type AnthropicToolResultContent = string | AnthropicTextOrImageBlock[];

/**
 * Convert content blocks to Anthropic API format. Unsendable inline media fails
 * the attaching turn (`rejectUnsupportedMedia`); older turns keep their stub.
 */
function convertContentBlocks(
	content: ReadonlyArray<UserContentBlock>,
	options: { supportsImages: boolean; rejectUnsupportedMedia?: boolean },
): AnthropicToolResultContent {
	const { supportsImages, rejectUnsupportedMedia = false } = options;
	const blocks: AnthropicTextOrImageBlock[] = [];
	let sawText = false;
	let sawImage = false;
	for (const block of flattenFallbackMediaBlocks(content)) {
		if (block.type === "text") {
			const text = block.text.toWellFormed();
			if (text.trim().length === 0) continue;
			sawText = true;
			blocks.push({ type: "text", text });
			continue;
		}
		if (!supportsImages) {
			blocks.push({ type: "text", text: NON_VISION_IMAGE_PLACEHOLDER });
			continue;
		}
		let source: AnthropicImageSource;
		if (block.providerFile?.provider === "anthropic" && block.providerFile.id) {
			source = { type: "file", file_id: block.providerFile.id };
		} else if (block.url) {
			source = { type: "url", url: block.url };
		} else {
			const mediaType = normalizeAnthropicImageMediaType(block.mimeType);
			if (!mediaType) {
				if (rejectUnsupportedMedia) {
					throw new AIError.ValidationError(
						`${block.mimeType} attachments are not supported here; send JPEG, PNG, GIF or WebP images instead`,
					);
				}
				blocks.push({ type: "text", text: `[unsupported image: ${block.mimeType}]` });
				continue;
			}
			source = { type: "base64", media_type: mediaType, data: block.data };
		}
		sawImage = true;
		blocks.push({ type: "image", source });
	}
	if (!supportsImages) {
		return blocks
			.map(block => (block.type === "text" ? block.text : ""))
			.join("\n")
			.toWellFormed();
	}
	if (sawImage && !sawText) blocks.unshift({ type: "text", text: "(see attached image)" });
	return blocks;
}

export type AnthropicEffort = AnthropicOutputEffort | "adaptive";
export interface AnthropicOptions extends StreamOptions {
	/** Enable extended thinking: adaptive where supported, budget-based (`thinkingBudgetTokens`) otherwise. */
	thinkingEnabled?: boolean;
	/** Token budget for extended thinking (older models only). */
	thinkingBudgetTokens?: number;
	/** Upstream wire model id override: `requestModelId ?? model.requestModelId ?? model.id`. */
	requestModelId?: string;
	/** Adaptive thinking effort, or `"adaptive"` for MiniMax's tag (no `output_config.effort`). */
	effort?: AnthropicEffort;
	/** Reasoning level fallback, converted to adaptive effort when `effort` is not given. */
	reasoning?: SimpleStreamOptions["reasoning"];
	/**
	 * How thinking content is returned where the transport supports a display option
	 * (default "summarized"). `"updates"` and `"titles"` fall back to `"summarized"`
	 * on models without them (`compat.supportsThinkingDisplayUpdates`,
	 * `compat.supportsThinkingDisplayTitles`).
	 */
	thinkingDisplay?: ThinkingDisplay;
	interleavedThinking?: boolean;
	toolChoice?: "auto" | "any" | "none" | { type: "tool"; name: string };
	betas?: string[] | string;
	/** `"priority"` sets `speed: "fast"` plus its beta (one-shot fallback if unsupported); other tiers are ignored. */
	serviceTier?: ServiceTier;
	/** Force OAuth bearer auth mode for proxy tokens that don't match Anthropic token prefixes. */
	isOAuth?: boolean;
	/** Pre-built, structurally compatible Messages client (e.g. `AnthropicVertex`); skips client construction. */
	client?: AnthropicMessagesClientLike;
	/** Opt-in server-side fallback chain: sent with its beta; enables served-model promotion and per-attempt pricing. */
	fallbacks?: FallbackParam[];
}

export type AnthropicClientOptionsArgs = {
	model: Model<"anthropic-messages">;
	apiKey: string;
	serviceTier?: ServiceTier;
	extraBetas?: string[];
	stream?: boolean;
	interleavedThinking?: boolean;
	headers?: Record<string, string>;
	dynamicHeaders?: Record<string, string>;
	isOAuth?: boolean;
	hasTools?: boolean;
	/** Whether a tool in ANTHROPIC_BUFFERED_INPUT_TOOLS is present; suppresses the request-wide fine-grained streaming beta. */
	hasBufferedInputTools?: boolean;
	thinkingEnabled?: boolean;
	thinkingDisplay?: ThinkingDisplay;
	disableStrictTools?: boolean;
	/** Withhold the prompt-cache betas: the body carries no breakpoint, or none with `ttl`/`scope`. */
	dropPromptCacheBetas?: boolean;
	/** A prompt-cache breakpoint carries `ttl: "1h"`. */
	extendedCacheTtl?: boolean;
	/** Claude Code request attribution for the OAuth profile's headers. */
	claudeCodeTurn?: ClaudeCodeTurn;
	/** Betas the endpoint refused (see {@link rejectedAnthropicBetas}): stripped from every `anthropic-beta` header. */
	rejectedBetas?: ReadonlySet<string>;
	/** The request advertises the cache-keepalive beta (OAuth profile). */
	cacheKeepalive?: boolean;
	fetch?: FetchImpl;
	maxRetryDelayMs?: number;
	sessionId?: string;
	/** Session routing headers carry (`resolveCacheAffinitySessionId`; see `applyInferenceHeaders`). */
	affinitySessionId?: string;
	/** Working-identity cache key for this credential+host; undefined off the Copilot path. */
	copilotCacheKey?: string;
	/** Cached value the headers were built from (`null`: cache empty); `undefined` rereads it at dispatch. */
	copilotCacheSnapshot?: string | null;
};

export type AnthropicClientOptionsResult = {
	isOAuthToken: boolean;
	apiKey: string | null;
	authToken?: string | null;
	baseURL?: string;
	maxRetries: number;
	maxRetryDelayMs?: number;
	defaultHeaders: Record<string, string>;
	fetch?: FetchImpl;
	fetchOptions?: AnthropicFetchOptions;
};

function resolveEagerToolInputStreamingSupport(
	model: Model<"anthropic-messages">,
	effectiveBaseUrl: string | undefined,
): boolean {
	if (!model.compat.supportsEagerToolInputStreaming) return false;
	if (isOfficialAnthropicApiUrl(effectiveBaseUrl)) return true;
	// Compat is never rebuilt for a baseUrl-only reroute, so it may be stale-true here.
	return !model.compat.officialEndpoint;
}

const ANTHROPIC_MESSAGE_EVENTS: ReadonlySet<string> = new Set([
	"message_start",
	"message_delta",
	"message_stop",
	"content_block_start",
	"content_block_delta",
	"content_block_stop",
]);

const ANTHROPIC_PING_EVENT: RawMessagePingEvent = { type: "ping" };

/** A content delta that carries no bytes: a stalled relay can repeat these forever, so they are not stream progress. */
function isEmptyContentDelta(event: AnthropicStreamEvent): boolean {
	if (event.type !== "content_block_delta") return false;
	const delta = event.delta;
	switch (delta.type) {
		case "text_delta":
			return delta.text === "";
		case "thinking_delta":
			return delta.thinking === "";
		case "input_json_delta":
			return delta.partial_json === "";
		default:
			return false;
	}
}

/** Betas gating the `thinking.display` values that need one. */
const THINKING_DISPLAY_BETAS: Partial<Record<ThinkingDisplay, string>> = {
	updates: THINKING_DISPLAY_UPDATES_BETA,
	titles: THINKING_DISPLAY_TITLES_BETA,
};

/** The beta a request's thinking display needs, if any. */
function thinkingDisplayBeta(thinking: MessageCreateParams["thinking"]): string | undefined {
	const display = thinking && "display" in thinking ? thinking.display : undefined;
	return display && THINKING_DISPLAY_BETAS[display];
}

/** HTTP status a streamed `error` frame of this type carries, as the HTTP refusal would. */
const ANTHROPIC_STREAM_ERROR_STATUS: Readonly<Record<string, number>> = {
	rate_limit_error: 429,
	overloaded_error: 529,
};

/**
 * Turn an in-stream `error` frame into a structured error. Inside an open
 * envelope (`midMessage`) a retryable non-429 error reads as an envelope truncation.
 */
function createAnthropicSseStreamError(data: string, midMessage: boolean): Error {
	let parsed: { error?: { type?: unknown; code?: unknown; message?: unknown } } | undefined;
	try {
		parsed = JSON.parse(data) as typeof parsed;
	} catch {
		// Not a JSON envelope; the raw payload is the diagnostic.
	}
	const errorType = typeof parsed?.error?.type === "string" ? parsed.error.type : undefined;
	const errorCode = typeof parsed?.error?.code === "string" ? parsed.error.code : undefined;
	const message = typeof parsed?.error?.message === "string" ? parsed.error.message : undefined;
	const text = message
		? errorType
			? `Anthropic stream error (${errorType}): ${message}`
			: `Anthropic stream error: ${message}`
		: data.trim()
			? data
			: "Anthropic stream error frame without a payload";
	const httpStatus =
		errorType !== undefined && Object.hasOwn(ANTHROPIC_STREAM_ERROR_STATUS, errorType)
			? ANTHROPIC_STREAM_ERROR_STATUS[errorType]
			: undefined;
	const rejection =
		httpStatus === undefined
			? new AIError.ProviderResponseError(text, { provider: "anthropic", kind: "output" })
			: new AIError.ProviderHttpError(text, httpStatus, { code: errorType });
	if (!midMessage || httpStatus === 429 || !AIError.isProviderRetryableError(rejection)) return rejection;
	const fields = [errorType ? `type=${errorType}` : undefined, errorCode ? `code=${errorCode}` : undefined]
		.filter(field => field !== undefined)
		.join(" ");
	return new AIError.AnthropicStreamEnvelopeError(
		`error frame received before message_stop${fields ? ` (${fields})` : ""}: ${message ?? data}`,
	);
}

/** Anthropic SSE events of a raw Response, pings kept for liveness; malformed envelopes are logged and skipped. */
async function* iterateAnthropicEvents(
	response: Response,
	requestId: string | null,
	signal?: AbortSignal,
	onSseEvent?: AnthropicOptions["onSseEvent"],
	capture?: AnthropicRefusalCapture,
): AsyncGenerator<AnthropicStreamEvent> {
	if (!response.body) {
		throw new AIError.AnthropicStreamEnvelopeError("Attempted to iterate over an Anthropic response with no body");
	}
	let sawMessageStart = false;
	let sawMessageEnd = false;
	// A `message_delta` with `stop_reason` already ends generation (some gateways
	// omit `message_stop`), so a later `error` frame is not a truncation.
	let sawTerminalDelta = false;
	const sseOptions =
		onSseEvent || capture
			? {
					captureRaw: !!onSseEvent,
					onComment: (comment: ServerSentEvent) => {
						capture?.receive("comment");
						notifyRawSseEvent(onSseEvent, comment, requestId);
					},
				}
			: undefined;
	for await (const sse of readSseEvents(response.body, signal, sseOptions)) {
		const row = capture?.receive(sse.event);
		notifyRawSseEvent(onSseEvent, sse, requestId);
		if (sse.event === "error") {
			throw createAnthropicSseStreamError(sse.data, sawMessageStart && !sawMessageEnd && !sawTerminalDelta);
		}
		if (sse.event === "ping") {
			yield ANTHROPIC_PING_EVENT;
			continue;
		}
		if (!ANTHROPIC_MESSAGE_EVENTS.has(sse.event ?? "")) continue;
		try {
			const event = JSON.parse(sse.data) as RawMessageStreamEvent;
			if (row) capture?.decoded(row, event);
			if (event.type !== sse.event) {
				reportAnthropicEnvelopeAnomaly(`event type ${event.type} does not match SSE event ${sse.event}`);
			}
			if (event.type === "message_start") sawMessageStart = true;
			else if (event.type === "message_stop") sawMessageEnd = true;
			else if (event.type === "message_delta" && event.delta?.stop_reason) sawTerminalDelta = true;
			yield event;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			reportAnthropicEnvelopeAnomaly(
				`could not parse SSE event ${sse.event}: ${message}; skipping frame; data=${sse.data}`,
			);
		}
	}
	if (sawMessageStart && !sawMessageEnd && !signal?.aborted) {
		reportAnthropicEnvelopeAnomaly("stream ended before message_stop");
	}
}

type AnthropicRawResponseRequest = { asResponse(): Promise<Response> };
type AnthropicWithResponseRequest<T> = {
	withResponse(): Promise<{ data: T; response: Response; request_id: string | null }>;
};

function hasAnthropicRawResponseRequest(request: unknown): request is AnthropicRawResponseRequest {
	return isRecord(request) && typeof request.asResponse === "function";
}

function hasAnthropicWithResponseRequest<T>(request: unknown): request is AnthropicWithResponseRequest<T> {
	return isRecord(request) && typeof request.withResponse === "function";
}

/** Response of a non-streaming Messages request: the decoded `Message` body and its HTTP envelope. */
async function getAnthropicMessageResponse(
	request: unknown,
): Promise<{ message: unknown; response: Response; requestId: string | null }> {
	if (hasAnthropicRawResponseRequest(request)) {
		const response = await request.asResponse();
		const message: unknown = await response.json();
		return { message, response, requestId: response.headers.get("request-id") };
	}
	if (hasAnthropicWithResponseRequest<unknown>(request)) {
		const { data, response, request_id } = await request.withResponse();
		return { message: data, response, requestId: request_id };
	}
	throw new AIError.AnthropicStreamEnvelopeError("Anthropic SDK request did not expose a response");
}

/** What in `params` the endpoint rejects on a `max_tokens: 0` pre-warm, if anything. */
function anthropicPrewarmRejection(params: MessageCreateParamsStreaming, viaTransport: boolean): string | undefined {
	if (viaTransport) return "a wrapping transport";
	if (params.thinking?.type === "enabled") return "budget thinking";
	const toolChoice = params.tool_choice?.type;
	if (toolChoice === "any" || toolChoice === "tool") return "a forced tool_choice";
	if ((params.output_config as AnthropicOutputConfig | undefined)?.format != null) return "structured output";
	return undefined;
}

/** Overwrite `usage`'s token counts from a wire usage snapshot (missing counts read as 0). */
function setAnthropicUsageCounts(usage: Usage, source: AnthropicWireUsage): void {
	usage.input = source.input_tokens || 0;
	usage.output = source.output_tokens || 0;
	usage.cacheRead = source.cache_read_input_tokens || 0;
	usage.cacheWrite = source.cache_creation_input_tokens || 0;
}

function sumUsageTokens(usage: Usage): void {
	usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

/** Anthropic's spend/processing `service_tier` is not its speed. Only usage.speed attests Fast. */
function recordAnthropicSpeed(output: AssistantMessage, model: Model<Api>, usage: AnthropicWireUsage): void {
	if (model.provider !== "stencil" || (usage.speed !== "fast" && usage.speed !== "standard")) return;
	output.serviceTier = recordStencilServedTier(model, output.usage, usage.speed === "fast" ? "priority" : "default");
}

/** Copy a pre-warm response's usage onto `output`; its (empty) content is not kept. */
function applyAnthropicPrewarmResponse(output: AssistantMessage, body: unknown, model: Model<Api>): void {
	if (!isRecord(body) || !isRecord(body.usage)) {
		throw new AIError.AnthropicStreamEnvelopeError("Anthropic pre-warm response carried no usage");
	}
	const usage = body.usage as AnthropicWireUsage;
	recordAnthropicSpeed(output, model, usage);
	applyAnthropicUsageExtras(output.usage, usage);
	setAnthropicUsageCounts(output.usage, usage);
	sumUsageTokens(output.usage);
	calculateCost(model, output.usage, output.timestamp);
	if (typeof body.id === "string") output.responseId = body.id;
}

type AnthropicStreamResponse = {
	events: AsyncIterable<AnthropicStreamEvent>;
	response: Response;
	requestId: string | null;
	capture?: AnthropicRefusalCapture;
};

async function getAnthropicStreamResponse(
	request: unknown,
	signal?: AbortSignal,
	onSseEvent?: AnthropicOptions["onSseEvent"],
	clientStart?: number,
	fetchStarts?: WeakMap<Response, number>,
): Promise<AnthropicStreamResponse> {
	if (hasAnthropicRawResponseRequest(request)) {
		const response = await request.asResponse();
		const requestId = response.headers.get("request-id") ?? response.headers.get("x-request-id");
		const capture =
			clientStart === undefined
				? undefined
				: new AnthropicRefusalCapture("sse", clientStart, fetchStarts?.get(response));
		return {
			events: iterateAnthropicEvents(response, requestId, signal, onSseEvent, capture),
			response,
			requestId,
			capture,
		};
	}
	if (hasAnthropicWithResponseRequest<AsyncIterable<AnthropicStreamEvent>>(request)) {
		const { data, response, request_id } = await request.withResponse();
		const requestId = response.headers.get("request-id") ?? request_id ?? response.headers.get("x-request-id");
		const capture =
			clientStart === undefined
				? undefined
				: new AnthropicRefusalCapture("sdk", clientStart, fetchStarts?.get(response));
		// Observe the decoded transport here, before resumption rewrites or drops protocol events.
		const events = onSseEvent || capture ? observeDecodedAnthropicEvents(data, requestId, onSseEvent, capture) : data;
		return { events, response, requestId, capture };
	}
	throw new AIError.AnthropicStreamEnvelopeError("Anthropic SDK request did not expose a stream response");
}

async function* observeDecodedAnthropicEvents(
	events: AsyncIterable<AnthropicStreamEvent>,
	requestId: string | null,
	observer?: (event: RawSseEvent) => void,
	capture?: AnthropicRefusalCapture,
): AsyncGenerator<AnthropicStreamEvent> {
	for await (const event of events) {
		const row = capture?.receive(event.type);
		if (row) capture?.decoded(row, event);
		if (observer) {
			const data = JSON.stringify(event);
			// Only the explicitly raw observer gets reconstructed lines; they are not literal wire bytes.
			notifyRawSseEvent(
				observer,
				{ event: event.type, data, raw: [`event: ${event.type}`, `data: ${data}`] },
				requestId,
			);
		}
		yield event;
	}
}

const PROVIDER_MAX_RETRIES = 10;

/** Idle-timeout multiple pings may extend the deadline without progress (#4900). */
const PING_PROGRESS_MAX_IDLE_MULTIPLIER = 3;

/**
 * How long empty thinking deltas alone keep a stream alive on a model that sends them as a
 * heartbeat (`compat.sendsThinkingHeartbeat`). Outlasts a full 128k-token block at 40 tokens/s,
 * so only a relay repeating stale frames reaches it.
 */
const THINKING_HEARTBEAT_MAX_MS = 60 * 60_000;

/** Body drain window after `message_stop`: cancelling earlier makes Bun close the socket instead of pooling it. */
const ANTHROPIC_POST_STOP_GRACE_MS = 2_500;

/** Log a malformed-stream-envelope anomaly; the caller skips the event (best-effort over failing). */
function reportAnthropicEnvelopeAnomaly(detail: string): void {
	logger.warn(`anthropic: ignoring malformed stream envelope: ${detail}`);
}

const THINKING_ENVELOPE_OPEN = "<thinking>";
const THINKING_ENVELOPE_CLOSE = "</thinking>";

function unwrapAnthropicThinkingEnvelope(text: string): string | undefined {
	let current = text.trim();
	let stripped = false;
	while (current.startsWith(THINKING_ENVELOPE_OPEN) && current.endsWith(THINKING_ENVELOPE_CLOSE)) {
		current = current.slice(THINKING_ENVELOPE_OPEN.length, current.length - THINKING_ENVELOPE_CLOSE.length).trim();
		stripped = true;
	}
	return stripped ? current : undefined;
}

/** Reasoning or a tool call streamed before the last `fallback` handoff (`boundary`): dropped from the turn. */
function isDeclinedBeforeFallback(
	block: AssistantMessage["content"][number],
	index: number,
	boundary: number,
): boolean {
	return (
		index < boundary && (block.type === "thinking" || block.type === "redactedThinking" || block.type === "toolCall")
	);
}

/** The refused response's content as the continuation prefix (no client tool calls, trailing text trimmed). */
function refusalContinuationPrefix(content: AssistantMessage["content"]): AssistantMessage["content"] {
	const prefix = structuredClone(content.filter(block => block.type !== "toolCall"));
	const last = prefix.at(-1);
	if (last?.type === "text") last.text = last.text.trimEnd();
	return prefix;
}

/** Wire form of {@link refusalContinuationPrefix}; blocks with no valid continuation shape are dropped. */
function formatEchoedRefusalContent(content: AssistantMessage["content"]): ContentBlockParam[] {
	const echoed: ContentBlockParam[] = [];
	for (const block of refusalContinuationPrefix(content)) {
		if (block.type === "text") echoed.push({ type: "text", text: block.text });
		else if (block.type === "thinking" && block.thinkingSignature) {
			echoed.push({ type: "thinking", thinking: block.thinking, signature: block.thinkingSignature });
		} else if (block.type === "redactedThinking") echoed.push({ type: "redacted_thinking", data: block.data });
		else if (block.type === "fallback") echoed.push({ type: "fallback", from: block.from, to: block.to });
		else if (block.type === "anthropicServerTool") echoed.push(block.block);
	}
	return echoed;
}

/** The refused request's frozen body retargeted at the fallback model with the credit token. */
function fallbackCreditRequestBody(
	redemption: AnthropicFallbackCreditHandle,
	targetModelId: string,
	continuation: ContentBlockParam[] | undefined,
): MessageCreateParamsStreaming {
	const body = structuredClone(redemption.params);
	body.model = targetModelId;
	body.fallback_credit_token = redemption.token;
	delete body.fallbacks;
	if (continuation && continuation.length > 0) {
		body.messages = [...body.messages, { role: "assistant", content: continuation }];
	}
	return body;
}

function createEmptyUsage(premiumRequests?: number): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		...(premiumRequests === undefined ? {} : { premiumRequests }),
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

export type AnthropicUsageLike = {
	cache_creation?: { ephemeral_5m_input_tokens?: number | null; ephemeral_1h_input_tokens?: number | null } | null;
	server_tool_use?: { web_search_requests?: number | null; web_fetch_requests?: number | null } | null;
	output_tokens_details?: { thinking_tokens?: number | null; reasoning_tokens?: number | null } | null;
};

/**
 * Capture Anthropic's cache-creation TTL breakdown, server-tool-use counters,
 * and compatible endpoints' output thinking-token details (e.g. MiniMax);
 * explicit zero-valued objects clear extras from earlier stream snapshots.
 */
export function applyAnthropicUsageExtras(usage: Usage, source: AnthropicUsageLike): void {
	const cacheCreation = source.cache_creation;
	if (cacheCreation != null) {
		const fiveMinute = cacheCreation.ephemeral_5m_input_tokens ?? 0;
		const oneHour = cacheCreation.ephemeral_1h_input_tokens ?? 0;
		if (fiveMinute > 0 || oneHour > 0) {
			usage.cttl = {
				...(fiveMinute > 0 ? { ephemeral5m: fiveMinute } : {}),
				...(oneHour > 0 ? { ephemeral1h: oneHour } : {}),
			};
		} else {
			delete usage.cttl;
		}
	}
	const serverToolUse = source.server_tool_use;
	if (serverToolUse != null) {
		const webSearch = serverToolUse.web_search_requests ?? 0;
		const webFetch = serverToolUse.web_fetch_requests ?? 0;
		if (webSearch > 0 || webFetch > 0) {
			usage.server = { ...(webSearch > 0 ? { webSearch } : {}), ...(webFetch > 0 ? { webFetch } : {}) };
		} else {
			delete usage.server;
		}
	}
	const outputDetails = source.output_tokens_details;
	if (outputDetails != null) {
		const thinkingTokens = outputDetails.thinking_tokens ?? outputDetails.reasoning_tokens;
		if (typeof thinkingTokens === "number" && Number.isFinite(thinkingTokens) && thinkingTokens >= 0) {
			usage.reasoningTokens = thinkingTokens;
		}
	}
}

function parseAnthropicFallbackWireBlock(value: unknown): AnthropicFallbackContent | undefined {
	if (!isRecord(value) || value.type !== "fallback") return undefined;
	const from = isRecord(value.from) && typeof value.from.model === "string" ? value.from.model : undefined;
	const to = isRecord(value.to) && typeof value.to.model === "string" ? value.to.model : undefined;
	if (!from?.trim() || !to?.trim()) return undefined;
	return { type: "fallback", from: { model: from }, to: { model: to } };
}

/** Which persisted compaction summaries a request replays as native blocks. */
interface AnthropicCompactionReplay {
	model: Model<"anthropic-messages">;
	/** Replay persisted legacy threshold blocks (encrypted content) too. */
	legacy: boolean;
}

/** Whether `payload` replays as a native `compaction` block (its own provider, signed or legacy-encrypted). */
function replaysAnthropicCompactionBlock(
	payload: ProviderPayload | undefined,
	replay: AnthropicCompactionReplay,
): payload is AnthropicCompactionPayload {
	return (
		payload?.type === "anthropicCompaction" &&
		payload.provider === replay.model.provider &&
		payload.content.length > 0 &&
		(payload.signature !== undefined || (replay.legacy && payload.encryptedContent !== undefined))
	);
}

/** The wire block for a replayed compaction payload, opaque state included. */
function compactionBlockParam(payload: AnthropicCompactionPayload): CompactionBlockParam {
	const { content, signature, encryptedContent, toolChanges } = payload;
	return {
		type: "compaction",
		content,
		...(signature !== undefined ? { signature } : {}),
		...(encryptedContent !== undefined ? { encrypted_content: encryptedContent } : {}),
		...(toolChanges !== undefined ? { tool_changes: toolChanges } : {}),
	};
}

/** Whether any message replays a native compaction block of the given format. */
function contextReplaysAnthropicCompaction(
	messages: readonly Message[],
	model: Model<"anthropic-messages">,
	format: "signed" | "legacy",
): boolean {
	return messages.some(message => {
		if (message.role !== "user" && message.role !== "developer" && message.role !== "assistant") return false;
		const payload = message.providerPayload;
		return (
			payload?.type === "anthropicCompaction" &&
			payload.provider === model.provider &&
			payload.content.length > 0 &&
			(format === "signed" ? payload.signature !== undefined : payload.encryptedContent !== undefined)
		);
	});
}

/** The persisted payload for a streamed `compaction` block; `tool_changes` stays verbatim (signed). */
function parseAnthropicCompactionBlock(value: unknown, provider: string): AnthropicCompactionPayload | undefined {
	if (!isRecord(value) || value.type !== "compaction" || typeof value.content !== "string" || !value.content) {
		return undefined;
	}
	const toolChanges = value.tool_changes;
	if (toolChanges !== undefined && (!Array.isArray(toolChanges) || !toolChanges.every(isRecord))) return undefined;
	const { content, signature, encrypted_content } = value;
	return {
		type: "anthropicCompaction",
		provider,
		content,
		...(typeof signature === "string" ? { signature } : {}),
		...(typeof encrypted_content === "string" && encrypted_content ? { encryptedContent: encrypted_content } : {}),
		...(toolChanges !== undefined ? { toolChanges } : {}),
	};
}

/** Persisted encrypted threshold blocks need this replay-only legacy edit (it cannot trigger a new compaction). */
function buildAnthropicCompactionReplayEdit(model: Model<"anthropic-messages">): CompactionEdit {
	return {
		type: "compact_20260112",
		trigger: { type: "input_tokens", value: Math.max(50_000, model.contextWindow ?? 0) },
	};
}

/** Legacy threshold block replay requires its original beta and replay edit. */
function carriesLegacyCompactionEdit(params: MessageCreateParams): boolean {
	return params.context_management?.edits.some(edit => edit.type === "compact_20260112") ?? false;
}

/** Signed replay blocks and on-demand requests require the current compaction beta. */
function carriesSignedCompaction(params: MessageCreateParams): boolean {
	return (
		params.compaction !== undefined ||
		params.messages.some(
			message =>
				Array.isArray(message.content) &&
				message.content.some(block => block.type === "compaction" && block.signature !== undefined),
		)
	);
}

/** On a compaction response, use the sum over every sampling iteration (the billing total) as token counts. */
function applyCompactionIterationUsage(usage: Usage, source: AnthropicWireUsage): boolean {
	const iterations = source.iterations;
	if (!iterations?.some(iteration => iteration?.type === "compaction")) return false;
	Object.assign(usage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	for (const iteration of iterations) {
		if (!iteration) continue;
		usage.input += iteration.input_tokens ?? 0;
		usage.output += iteration.output_tokens ?? 0;
		usage.cacheRead += iteration.cache_read_input_tokens ?? 0;
		usage.cacheWrite += iteration.cache_creation_input_tokens ?? 0;
	}
	return true;
}

/** The served-by-fallback model: the last `fallback_message` iteration (fallback cookbook §4). */
function fallbackServedModelFromUsage(source: AnthropicWireUsage): string | undefined {
	return (
		source.iterations?.findLast(iteration => iteration?.type === "fallback_message" && iteration.model?.trim())
			?.model ?? undefined
	);
}

/** The bundled catalog entry pricing an iteration's served model; `requestModel` otherwise. */
function resolveIterationModel(requestModel: Model<Api>, iterationModelId: string | null | undefined): Model<Api> {
	const id = iterationModelId?.trim();
	if (!id || id === requestModel.id) return requestModel;
	if (requestModel.provider === "anthropic" && requestModel.api === "anthropic-messages") {
		const bundled = getBundledModel("anthropic", id);
		if (bundled?.api === "anthropic-messages") return bundled;
	}
	return requestModel;
}

/**
 * Price a turn per sampling iteration (long-context tiers per iteration; fallback
 * cookbook §4 waivers and credits). Only `usage.cost` changes.
 */
function calculateIterationTurnCost(
	requestModel: Model<Api>,
	usage: Usage,
	source: AnthropicWireUsage,
	timestamp: number,
): boolean {
	const iterations = source.iterations ?? [];
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	const hasFallbackMessage = iterations.some(iter => iter.type === "fallback_message");
	let applied = false;
	for (const iteration of iterations) {
		const inputTokens = iteration.input_tokens ?? 0;
		const cacheReadTokens = iteration.cache_read_input_tokens ?? 0;
		const isFallback = iteration.type === "fallback_message";
		const iterationUsage = createEmptyUsage();
		iterationUsage.output = iteration.output_tokens ?? 0;
		iterationUsage.cacheWrite = iteration.cache_creation_input_tokens ?? 0;
		if (hasFallbackMessage && !isFallback && iterationUsage.output === 0 && iterationUsage.cacheWrite === 0) continue;
		iterationUsage.input = isFallback ? 0 : inputTokens;
		iterationUsage.cacheRead = isFallback ? cacheReadTokens + inputTokens : cacheReadTokens;
		sumUsageTokens(iterationUsage);
		calculateCost(resolveIterationModel(requestModel, iteration.model), iterationUsage, timestamp);
		for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) {
			cost[key] += iterationUsage.cost[key];
		}
		applied = true;
	}
	if (!applied) return false;
	usage.cost = cost;
	return true;
}

/** Bedrock-backed proxies' wording for a replayed unsigned thinking block. */
const MISSING_THINKING_SIGNATURE_PATTERN = /thinking\.signature\b[^"\n]{0,32}\brequired\b/i;

export function isInvalidThinkingSignatureError(message: string): boolean {
	if (AIError.COMPACTION_ERROR_PATTERN.test(message)) return false;
	return AIError.INVALID_THINKING_SIGNATURE_PATTERN.test(message) || MISSING_THINKING_SIGNATURE_PATTERN.test(message);
}

const INPUT_TRANSFORMATION_PATH_PATTERN = /^messages\.(\d+)\.content\.(\d+)$/;
const PREFIX_BINDING_ERROR_PATH_PATTERN = /messages\.(\d+)\.content\.(\d+)/;

function thinkingReplayKey(block: ContentBlockParam): string | undefined {
	if (block.type === "thinking") return block.signature ? `thinking:${block.signature}` : undefined;
	if (block.type === "redacted_thinking") return block.data ? `redacted:${block.data}` : undefined;
	return undefined;
}

/** Remember every thinking block from `messages.M.content.B` on, so later requests strip them. */
function rememberPrefixDroppedThinkingFrom(
	params: MessageCreateParamsStreaming,
	firstMessageIndex: number,
	firstBlockIndex: number,
	state: AnthropicProviderSessionState,
): void {
	for (let messageIndex = firstMessageIndex; messageIndex < params.messages.length; messageIndex++) {
		const content = params.messages[messageIndex]?.content;
		if (!Array.isArray(content)) continue;
		for (let b = messageIndex === firstMessageIndex ? firstBlockIndex : 0; b < content.length; b++) {
			const key = thinkingReplayKey(content[b]!);
			if (key) state.prefixDroppedThinkingBlocks.add(key);
		}
	}
}

/** Replay keys of the latest assistant turn's thinking: the last assistant run joined only by tool results. */
function latestAssistantTurnThinkingKeys(params: MessageCreateParamsStreaming): string[] {
	const keys: string[] = [];
	let index = params.messages.length - 1;
	while (index >= 0 && params.messages[index]!.role !== "assistant") index--;
	for (; index >= 0; index--) {
		const { role, content } = params.messages[index]!;
		if (role !== "assistant") {
			const toolResultsOnly =
				Array.isArray(content) && content.length > 0 && content.every(block => block.type === "tool_result");
			if (!toolResultsOnly) break;
			continue;
		}
		if (!Array.isArray(content)) continue;
		for (const block of content) {
			const key = thinkingReplayKey(block);
			if (key) keys.push(key);
		}
	}
	return keys;
}

/** Remember the thinking blocks from the path a prefix-binding 400 names (else the first) on. */
function rememberPrefixBindingFailure(
	params: MessageCreateParamsStreaming,
	message: string,
	state: AnthropicProviderSessionState | undefined,
): boolean {
	if (!state) return false;
	const match = PREFIX_BINDING_ERROR_PATH_PATTERN.exec(message);
	if (match) {
		rememberPrefixDroppedThinkingFrom(params, Number(match[1]), Number(match[2]), state);
		return true;
	}
	for (let messageIndex = 0; messageIndex < params.messages.length; messageIndex++) {
		const content = params.messages[messageIndex]?.content;
		if (!Array.isArray(content)) continue;
		const blockIndex = content.findIndex(block => thinkingReplayKey(block) !== undefined);
		if (blockIndex >= 0) {
			rememberPrefixDroppedThinkingFrom(params, messageIndex, blockIndex, state);
			return true;
		}
	}
	return false;
}

/** Identify a reported drop by the dropped block's replay key, falling back to its wire path. */
function reportedDropKey(params: MessageCreateParamsStreaming, path: string | undefined): string | undefined {
	if (path === undefined) return undefined;
	const match = INPUT_TRANSFORMATION_PATH_PATTERN.exec(path);
	if (match) {
		const content = params.messages[Number(match[1])]?.content;
		const block = Array.isArray(content) ? content[Number(match[2])] : undefined;
		const key = block ? thinkingReplayKey(block) : undefined;
		if (key) return key;
	}
	return `path:${path}`;
}

/** Warn once (count and first path) for thinking blocks the API dropped after a prefix change; paths at debug. */
export function logDroppedThinking(provider: string, model: string, paths: Array<string | undefined>): void {
	if (paths.length === 0) return;
	logger.warn(`${provider}: dropped thinking block after conversation prefix changed`, {
		model,
		count: paths.length,
		path: paths[0],
	});
	if (paths.length > 1) logger.debug(`${provider}: dropped thinking block paths`, { model, paths });
}

/** Record server-reported input rewrites; `drop_block` re-drops the same blocks each request, so only new ones warn. */
function applyReportedInputTransformations(
	output: AssistantMessage,
	value: unknown,
	seen: Set<string>,
	params: MessageCreateParamsStreaming,
	state: AnthropicProviderSessionState | undefined,
	replace = false,
): void {
	if (value === undefined || value === null) return;
	if (replace) {
		seen.clear();
		output.inputTransformations = [];
	}
	const fresh: ProviderInputTransformation[] = [];
	for (const transformation of parseAnthropicInputTransformations(value)) {
		const key = JSON.stringify(transformation);
		if (seen.has(key)) continue;
		seen.add(key);
		fresh.push(transformation);
	}
	if (fresh.length === 0) return;
	output.inputTransformations = [...(output.inputTransformations ?? []), ...fresh];
	const dropped: Array<string | undefined> = [];
	let repeated = 0;
	for (const transformation of fresh) {
		if (transformation.reason !== "prefix_binding_mismatch") continue;
		const dropKey = reportedDropKey(params, transformation.path);
		if (state && dropKey !== undefined) {
			if (state.reportedPrefixDroppedThinking.has(dropKey)) {
				repeated++;
				continue;
			}
			state.reportedPrefixDroppedThinking.add(dropKey);
		}
		dropped.push(transformation.path);
	}
	logDroppedThinking("anthropic", output.model, dropped);
	if (repeated > 0) {
		logger.debug("anthropic: API re-dropped previously reported thinking blocks", {
			model: output.model,
			count: repeated,
		});
	}
}

/** Prepend a remediation to a signature rejection from an unmarked custom signing proxy (#4297). */
export function maybeAddReplayUnsignedThinkingHint(model: Model<"anthropic-messages">, message: string): string {
	if (!isInvalidThinkingSignatureError(message) || AIError.isThinkingPrefixBindingError(message)) return message;
	if (model.compat.officialEndpoint) return message;
	if (model.compatConfig?.replayUnsignedThinking !== undefined) return message;
	const hint = `Provider "${model.provider}" looks like an Anthropic-compatible signing proxy: it rejected a replayed unsigned thinking block. Set \`compat.replayUnsignedThinking: false\` under \`providers.${model.provider}\` in your models.yml and retry. See https://github.com/can1357/oh-my-pi/issues/4297.`;
	return `${hint}\n\n${message}`;
}

/** A non-Anthropic transport owning the body and HTTP exchange; output keeps the source model's identity. */
type AnthropicStreamTransport = {
	sourceModel: Model<"bedrock-converse-stream">;
	/** Encode reasoning-off; `forceThinkingOffFields` supplies the source model's explicit disabled form. */
	forceThinkingOff: boolean;
	forceThinkingOffFields?: Record<string, unknown>;
	prefixMismatchBehavior?: "drop_block" | "error";
	prepareRequest: (
		params: MessageCreateParamsStreaming,
		betas: readonly string[],
	) => Promise<{ payload: unknown; rawRequestDump: RawHttpRequestDump }>;
	createClient: (getPayload: () => unknown) => AnthropicMessagesClientLike;
	prepareOptions: (options: AnthropicOptions) => AnthropicOptions;
};

type DisabledFeature = NonNullable<AssistantMessage["disabledFeatures"]>[number];
type OpenBlockKind =
	| "text"
	| "thinking"
	| "redactedThinking"
	| "fallback"
	| "anthropicServerTool"
	| "toolCall"
	| "compaction"
	| "ignored";

const streamAnthropicOnce = (
	model: Model<"anthropic-messages">,
	context: Context,
	options?: AnthropicOptions,
	transport?: AnthropicStreamTransport,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();

	(async () => {
		const startTime = performance.now();
		let firstTokenTime: number | undefined;

		const sourceModel = transport?.sourceModel ?? model;
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: sourceModel.api,
			provider: sourceModel.provider,
			model: sourceModel.id,
			usage: createEmptyUsage(),
			stopReason: "stop",
			timestamp: Date.now(),
		};
		let rawRequestDump: RawHttpRequestDump | undefined;
		let pendingRefusal: { error: AIError.ProviderResponseError; timeline: RefusalTimeline } | undefined;
		let transportPayload: unknown;
		let activeAbortTracker = createAbortSourceTracker(options?.signal);

		const onSseEvent = options?.onSseEvent;
		const rawSseObserver = onSseEvent ? (event: RawSseEvent) => onSseEvent(event, sourceModel) : undefined;
		// With server-side fallbacks, tool-call events wait for the turn end: a model that
		// declines later hands the turn over, and its calls must reach no one.
		type ToolCallEvent = Extract<
			AssistantMessageEvent,
			{ type: "toolcall_start" | "toolcall_delta" | "toolcall_end" }
		>;
		let holdToolCallEvents = false;
		const heldToolCallEvents: Array<{
			event: ToolCallEvent;
			block: AssistantMessage["content"][number] | undefined;
		}> = [];
		const pushToolCallEvent = (event: ToolCallEvent): void => {
			if (holdToolCallEvents) heldToolCallEvents.push({ event, block: output.content[event.contentIndex] });
			else stream.push(event);
		};
		// Release held events except the declining model's; return the content the turn keeps.
		const settleFallbackHandoff = (): AssistantMessage["content"] => {
			const boundary = output.content.findLastIndex(block => block.type === "fallback");
			for (const { event, block } of heldToolCallEvents) {
				if (!block || output.content[event.contentIndex] !== block) continue;
				if (isDeclinedBeforeFallback(block, event.contentIndex, boundary)) continue;
				stream.push(event);
			}
			heldToolCallEvents.length = 0;
			if (boundary <= 0) return output.content;
			return output.content.filter((block, index) => !isDeclinedBeforeFallback(block, index, boundary));
		};
		const withRetained = (retained: AssistantMessage["content"]): AssistantMessage =>
			retained === output.content ? output : { ...output, content: retained };

		try {
			// Inside the try so a copilot credential/header failure surfaces as an error event.
			if (transport) options = transport.prepareOptions(options ?? {});
			const apiKey = options?.apiKey ?? getEnvApiKey(model.provider) ?? "";
			const baseUrl = resolveAnthropicBaseUrl(model, apiKey) ?? "https://api.anthropic.com";
			const isCopilot = model.provider === "github-copilot";
			const copilotApiKey = isCopilot ? parseGitHubCopilotApiKey(apiKey) : undefined;
			const copilotCacheKey = isCopilot ? getCopilotIntegrationCacheKey(apiKey, baseUrl) : undefined;
			const copilotCached = isCopilot ? getCachedCopilotIntegrationId(copilotCacheKey) : undefined;
			const copilotDynamicHeaders = copilotApiKey
				? buildCopilotDynamicHeaders({
						messages: context.messages,
						hasImages: hasCopilotVisionInput(context.messages),
						premiumMultiplier: model.premiumMultiplier,
						headers: { ...model.headers, ...options?.headers },
						integrationId: resolveCopilotRequestIdentity(options?.headers),
						initiatorOverride: options?.initiatorOverride,
						enterpriseUrl: copilotApiKey.enterpriseUrl,
						cachedIntegrationId: copilotCached,
						tokenBasedBilling: resolveCopilotTokenBilling(copilotApiKey),
					})
				: undefined;
			if (copilotDynamicHeaders?.premiumRequests !== undefined) {
				output.usage.premiumRequests = copilotDynamicHeaders.premiumRequests;
			}
			const vertexRawPredict = isVertexRawPredictUrl(baseUrl);
			const supportsEagerToolInputStreaming = resolveEagerToolInputStreamingSupport(model, baseUrl);
			// A caller-owned client decides its endpoint itself; a transport exists only to compact.
			const compactionSupported =
				transport !== undefined ||
				(options?.client
					? supportsAnthropicCompactionOnClient(model, options.client)
					: supportsAnthropicCompaction(model, baseUrl));
			const providerSessionState = getAnthropicProviderSessionState(
				options?.providerSessionState,
				options?.client,
				baseUrl,
				model.id,
			);
			let disableStrictTools =
				(providerSessionState?.strictToolsDisabled ?? false) || (model.compat?.disableStrictTools ?? false);
			let disableInlineTools = providerSessionState?.inlineToolsUnsupported ?? false;
			let dropFastMode = providerSessionState?.fastModeDisabled ?? false;
			let forceDemoteUnsignedThinking = providerSessionState?.replayUnsignedThinkingDisabled ?? false;
			let droppedAllThinkingForSignature = providerSessionState?.thinkingReplayDisabled ?? false;
			// Seeded from the session so a `cache_control` rejection learned earlier
			// decides where this turn's ladder starts.
			let dropCacheControl = providerSessionState?.cacheControlUnsupported ?? false;
			let dropCacheControlOptions = providerSessionState?.cacheControlOptionsUnsupported ?? false;
			// The session latch is written only once a replay carried the turn, so a
			// misparsed 400 costs one retry, not a session without prompt caching.
			let cacheControlRejectionReplayed = false;
			let cacheControlOptionRejectionReplayed = false;
			let dropAllThinking = droppedAllThinkingForSignature;
			let prefixBindingRetryAttempted = false;
			let latestTurnThinkingRetryAttempted = false;
			// The wrapper already turned the gated compat off; this covers caller/frozen inputs.
			const killSwitchActive = experimentalBetasDisabled(model);
			const frozenRedemption =
				options?.fallbackCreditRedemption && Date.now() <= options.fallbackCreditRedemption.expiresAt
					? options.fallbackCreditRedemption
					: undefined;
			// A frozen body with a field the kill switch withholds forfeits its credit, unless
			// server tools ran (they would re-bill). `fallbacks` are dropped on redemption anyway.
			const frozenBody = frozenRedemption?.params;
			const forfeitFrozenForKillSwitch =
				killSwitchActive &&
				frozenBody !== undefined &&
				carriesKillSwitchField({ ...frozenBody, fallbacks: undefined });
			if (
				forfeitFrozenForKillSwitch &&
				frozenRedemption?.refusedContent?.some(block => block.type === "anthropicServerTool")
			) {
				throw new AIError.ConfigurationError(
					"CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS was set after a refused turn that ran server tools; its fallback credit cannot be redeemed without the experimental fields the switch withholds.",
				);
			}
			let controlRecords: AnthropicControlRecord[] | undefined;
			// Other models' reasoning the last build replayed as text, reported on a refusal.
			let demotedReasoningBlocks = 0;
			let prefixMismatchBehavior = transport
				? transport.prefixMismatchBehavior
				: model.thinking?.prefixBinding && model.compat.supportsThinkingBindingControls
					? (options?.anthropicPrefixMismatchBehavior ?? "drop_block")
					: undefined;
			// The binding-controls beta follows the finalized body per request, not the client.
			const controlBetas = resolveAnthropicControlBetas(model);
			const mergedCallerHeaders = mergeHeaders(model.headers, options?.headers);
			const umansGatewayWebSearchHeader = getUmansWebSearchHeader(model, mergedCallerHeaders);
			// An injected client's beta override seeds from the caller's header, minus abandoned/withheld betas.
			const callerBetaBaseHeaders = (): Record<string, string> => {
				const headers =
					dropCacheControl || dropCacheControlOptions
						? stripHeaderBetas(mergedCallerHeaders, promptCacheBetas)
						: mergedCallerHeaders;
				return killSwitchActive ? stripHeaderBetas(headers, killSwitchBetas) : headers;
			};
			// Keep fallback payloads aligned with the top-level effort gate.
			let fallbacks = options?.fallbacks;
			if (
				!model.compat.supportsOutputEffort &&
				fallbacks?.some(entry => entry.output_config?.effort !== undefined)
			) {
				fallbacks = fallbacks.map(entry => {
					const outputConfig = entry.output_config;
					if (outputConfig?.effort === undefined) return entry;
					return {
						...entry,
						output_config:
							outputConfig.task_budget === undefined ? undefined : { task_budget: outputConfig.task_budget },
					};
				});
			}
			const targetModelId = options?.requestModelId ?? model.requestModelId ?? model.id;

			// Identity/encoding negotiation can issue another physical fetch within one Messages call.
			// Key the clock by the returned Response, not by the most recent request on the client.
			const fetchStarts =
				options?.dumpRefusals && !options.client && !transport ? new WeakMap<Response, number>() : undefined;
			const fetchImpl: FetchImpl | undefined = fetchStarts
				? async (input, init) => {
						const start = performance.now();
						const response = await (options?.fetch ?? fetch)(input, init);
						fetchStarts.set(response, start);
						return response;
					}
				: options?.fetch;
			let clientArgs: AnthropicClientOptionsArgs | undefined;
			// The Claude Code version the current client sent, so a
			// `claude_code_version_too_old` rejection is judged against it.
			let sentClaudeCodeVersion = getClaudeCodeVersion();
			let requestExtraBetas: readonly string[] = [];
			let clientDefaultHeaders: Record<string, string> | undefined;
			// Claude Code attribution of this request; OAuth clients only.
			let claudeCodeTurn: ClaudeCodeTurn | undefined;
			// Betas the endpoint named as unexpected; the session keeps them withheld.
			const rejectedBetas = providerSessionState?.rejectedBetas ?? new Set<string>();
			// The request advertised the cache-keepalive beta.
			let cacheKeepalive = false;
			// A main OAuth turn that opted in: it arms keepalive when eligible and otherwise stops the session's sender.
			let keepaliveMainTurn = false;
			const stopKeepalive = (sessionId: string): void => {
				providerSessionState?.keepaliveSessions.delete(sessionId);
				stopClaudeCacheKeepalive(sessionId);
			};
			// Rebuilt when a retry changes the advertised beta set.
			const resolveClient = (): { client: AnthropicMessagesClientLike; isOAuthToken: boolean } => {
				if (options?.client && !transport) return { client: options.client, isOAuthToken: false };
				let extraBetas = normalizeExtraBetas(options?.betas);
				if (dropCacheControl || dropCacheControlOptions) {
					extraBetas = extraBetas.filter(beta => !promptCacheBetas.has(beta));
				}
				const add = (beta: string): void => {
					if (!extraBetas.includes(beta)) extraBetas.push(beta);
				};
				const isOAuth = options?.isOAuth ?? isAnthropicOAuthToken(apiKey);
				// A session that learned the endpoint rejects fast mode drops `speed` and its beta.
				if (anthropicSendsFastMode(model.provider, model.compat, options?.serviceTier) && !dropFastMode) {
					add(fastModeBeta);
				}
				if (options?.taskBudget) add(taskBudgetBeta);
				// Effort pins on thinking-off/forced-tool turns need the beta too (#6589); never on
				// Vertex rawPredict, whose betas live in the body (#5614).
				const sendsAdaptiveEffortPin =
					!transport?.forceThinkingOff &&
					isAdaptiveOnlyThinking(model) &&
					(options?.thinkingEnabled === false ||
						(model.compat.supportsForcedToolChoice && isForcedToolChoice(options?.toolChoice)));
				const emitsEffortBeta =
					model.reasoning &&
					model.compat.supportsOutputEffort &&
					((options?.thinkingEnabled && options.effort !== "adaptive") || sendsAdaptiveEffortPin);
				if (emitsEffortBeta) add(effortBeta);
				if (!vertexRawPredict) {
					for (const beta of controlBetas) {
						// Claude Code's OAuth profile names per-message effort `per-turn-control`.
						if (!isOAuth || beta !== midConversationOutputConfigBeta) add(beta);
					}
					// Legacy encrypted replay keeps its original beta.
					if (compactionSupported) {
						if (
							options?.anthropicCompaction !== undefined ||
							contextReplaysAnthropicCompaction(context.messages, model, "signed")
						) {
							add(COMPACTION_BETA);
						}
						if (
							options?.anthropicCompaction === undefined &&
							contextReplaysAnthropicCompaction(context.messages, model, "legacy")
						) {
							add(LEGACY_COMPACTION_BETA);
						}
					}
				}
				// A breakpoint `ttl: "1h"` rides with its beta (OAuth places it in Claude Code's
				// profile); no breakpoint `ttl`, no beta.
				const extendedCacheTtl =
					!dropCacheControl &&
					!dropCacheControlOptions &&
					!vertexRawPredict &&
					getCacheControl(model, options?.cacheRetention, isOAuth).cacheControl?.ttl === "1h";
				if (extendedCacheTtl && !isOAuth) add(extendedCacheTtlBeta);
				if (!isOAuth && isOfficialAnthropicApiUrl(baseUrl)) add(fallbackCreditBeta);
				// A forfeited frozen body is rebuilt fresh and keeps the betas computed above.
				if (options?.fallbackCreditRedemption && !forfeitFrozenForKillSwitch) {
					extraBetas = (options.fallbackCreditRedemption.betas ?? []).filter(
						b => !b.startsWith("server-side-fallback-"),
					);
					if (!extraBetas.some(beta => beta.startsWith("fallback-credit-"))) extraBetas.push(fallbackCreditBeta);
				}
				// Fallback entries' nested overrides need the same companion betas as the primary.
				if (fallbacks?.length) {
					add(serverSideFallbackBeta);
					for (const entry of fallbacks) {
						if (entry.speed === "fast") add(fastModeBeta);
						if (entry.output_config?.effort) add(effortBeta);
						if (entry.output_config?.task_budget) add(taskBudgetBeta);
					}
				}
				// Caller betas and a frozen redemption's beta list bypass compat.
				if (killSwitchActive) extraBetas = extraBetas.filter(beta => !killSwitchBetas.has(beta));

				requestExtraBetas = extraBetas;
				if (transport) return { client: transport.createClient(() => transportPayload), isOAuthToken: false };
				claudeCodeTurn = isOAuth
					? resolveClaudeCodeTurn(context.messages, {
							agentRequest: !!context.tools?.length || options?.thinkingEnabled === true,
							sessionId: options?.sessionId,
						})
					: undefined;
				// Claude Code keeps only subscriber 1-hour caches alive, per session.
				keepaliveMainTurn =
					options?.anthropicCacheKeepalive === true &&
					options.sessionId !== undefined &&
					claudeCodeTurn?.requestClass === "main" &&
					!options.prewarm;
				cacheKeepalive =
					keepaliveMainTurn &&
					extendedCacheTtl &&
					isOfficialAnthropicApiUrl(baseUrl) &&
					isClaudeCacheKeepaliveAvailable();
				clientArgs = {
					model,
					apiKey,
					serviceTier: options?.serviceTier,
					extraBetas,
					stream: true,
					interleavedThinking: options?.interleavedThinking ?? true,
					headers: options?.headers,
					dynamicHeaders: copilotDynamicHeaders?.headers,
					isOAuth: options?.isOAuth,
					hasTools: !!context.tools?.length,
					hasBufferedInputTools:
						context.tools?.some(tool => ANTHROPIC_BUFFERED_INPUT_TOOLS.has(tool.name)) ?? false,
					extendedCacheTtl,
					claudeCodeTurn,
					cacheKeepalive,
					thinkingEnabled: options?.thinkingEnabled,
					thinkingDisplay: options?.thinkingDisplay,
					fetch: fetchImpl,
					maxRetryDelayMs: options?.maxRetryDelayMs,
					copilotCacheKey,
					copilotCacheSnapshot: copilotCached ?? null,
					sessionId:
						options?.sessionId ??
						extractClaudeMetadataSessionId(options?.metadata?.user_id) ??
						options?.promptCacheKey,
					affinitySessionId: resolveCacheAffinitySessionId(options),
					disableStrictTools,
					dropPromptCacheBetas: dropCacheControl || dropCacheControlOptions,
					rejectedBetas,
				};
				sentClaudeCodeVersion = getClaudeCodeVersion();
				const created = createClient(model, clientArgs);
				clientDefaultHeaders = created.defaultHeaders;
				return created;
			};
			let { client, isOAuthToken } = resolveClient();
			// Message threads: own client and session only; per-call context messages forbid one.
			const threadSessionId = options?.sessionId;
			const threadTurn =
				!transport &&
				!options?.client &&
				providerSessionState &&
				threadSessionId &&
				!context.messages.some(message => isPerCallContextMessage(message)) &&
				wantsAnthropicThreads(model, options?.statefulResponses, baseUrl)
					? new AnthropicThreadTurn(anthropicThreadChain(providerSessionState.threads, threadSessionId), {
							resendSystemAndTools: isOAuthToken,
						})
					: undefined;
			let replayResponse: AnthropicResponseReplay | undefined;
			const wireRequestDump = (body: MessageCreateParamsStreaming): RawHttpRequestDump => ({
				provider: model.provider,
				api: output.api,
				model: model.id,
				method: "POST",
				url: `${baseUrl}/v1/messages${isOAuthToken ? "?beta=true" : ""}`,
				body,
			});
			const preparedImages = await prepareAnthropicImageContext(
				context,
				model,
				providerSessionState?.manyImageCapEngaged ?? false,
			);
			const preparedContext = preparedImages.context;
			// Once engaged the cap is sticky, so images change size at most once per session: a latch
			// only when that first engagement re-encoded images already sent at full size.
			if (providerSessionState && preparedImages.manyImageCap && !providerSessionState.manyImageCapEngaged) {
				providerSessionState.manyImageCapEngaged = true;
				if (preparedImages.tightCapResized) reportProviderLatch(options, model, "image-cap");
			}
			const prepareParams = async (): Promise<MessageCreateParamsStreaming> => {
				if (transport) rawRequestDump = undefined;
				const built = buildParams(model, preparedContext, isOAuthToken, options, {
					compactionSupported,
					forceThinkingOff: transport?.forceThinkingOff,
					disableStrictTools,
					disableInlineTools,
					useUmansGatewayWebSearch: umansGatewayWebSearchHeader !== undefined,
					forceDemoteUnsignedThinking,
					supportsEagerToolInputStreaming,
					prefixMismatchBehavior,
					dropAllThinking,
					dropCacheControl,
					dropCacheControlOptions,
					droppedThinkingBlocks: providerSessionState?.prefixDroppedThinkingBlocks,
					controlRecords: (controlRecords ??= collectAnthropicControlRecords(context.messages)),
					fallbacks,
					effectiveBaseUrl: baseUrl,
					claudeCodeTurn: isOAuthToken ? claudeCodeTurn : undefined,
				});
				let nextParams = built.params;
				const offFields = transport?.forceThinkingOffFields;
				if (offFields) {
					if (offFields.thinking !== undefined) {
						nextParams.thinking = offFields.thinking as MessageCreateParamsStreaming["thinking"];
					}
					const offOutputConfig = isRecord(offFields.output_config) ? offFields.output_config : undefined;
					if (offOutputConfig) {
						nextParams.output_config = {
							...nextParams.output_config,
							...offOutputConfig,
						} as MessageCreateParamsStreaming["output_config"];
					}
					const offBetas = Array.isArray(offFields.anthropic_beta)
						? offFields.anthropic_beta.filter((beta): beta is string => typeof beta === "string")
						: [];
					if (offOutputConfig?.effort !== undefined) offBetas.push(effortBeta);
					if (offBetas.length > 0) {
						nextParams.anthropic_beta = Array.from(new Set([...(nextParams.anthropic_beta ?? []), ...offBetas]));
					}
				}
				// The last build wins: a retry may rebuild with different controls.
				if (built.requestControls) output.requestControls = built.requestControls;
				else delete output.requestControls;
				replayResponse = built.replayResponse;
				// Counted by the encoder before `onPayload`: on the wire a demoted block is plain text.
				demotedReasoningBlocks = built.demotedReasoningBlocks;
				if (disableStrictTools) {
					for (const tool of nextParams.tools ?? []) delete tool.strict;
				}
				if (dropFastMode) delete nextParams.speed;
				// `diagnostics` rides with its beta.
				if (rejectedBetas.has(cacheDiagnosisBeta)) delete nextParams.diagnostics;
				// Pre-hook snapshot: the empty-request diagnosis names which side emptied the conversation.
				const encodedMessageCount = Array.isArray(nextParams.messages) ? nextParams.messages.length : 0;
				const replacementPayload = transport ? undefined : await options?.onPayload?.(nextParams, model);
				if (replacementPayload !== undefined) nextParams = replacementPayload as typeof nextParams;
				// After `onPayload`, so a hook cannot restore a field the switch withholds or Bedrock rejects.
				if (killSwitchActive) withholdKillSwitchFields(nextParams);
				if (nextParams.compaction) stripCompactionIncompatibleParams(nextParams);
				if (!transport && model.compat.bedrockMessagesApi) fitBedrockAnthropicPayload(nextParams);
				// Vertex rawPredict carries betas in the body: the binding token follows the
				// final params; a token the hook itself put there is left as it is.
				const bodyBetas = nextParams.anthropic_beta ?? [];
				const vertexBetaRoute =
					options?.client !== undefined
						? isVertexRawPredictUrl(injectedClientBaseUrl(options.client) ?? baseUrl)
						: vertexRawPredict;
				if (
					vertexBetaRoute &&
					nextParams.thinking &&
					carriesThinkingBinding(nextParams.thinking) &&
					!bodyBetas.includes(THINKING_BINDING_CONTROLS_BETA)
				) {
					nextParams.anthropic_beta = [...bodyBetas, THINKING_BINDING_CONTROLS_BETA];
				}
				nextParams = toWellFormedDeep(nextParams) as typeof nextParams;
				if (transport) {
					const preparedRequest = await transport.prepareRequest(nextParams, requestExtraBetas);
					transportPayload = preparedRequest.payload;
					rawRequestDump = preparedRequest.rawRequestDump;
				} else {
					rawRequestDump = wireRequestDump(nextParams);
				}
				// Judge the body that is actually sent (after the hook, or the transport's
				// shaping): Anthropic answers `messages: []` with a bare 400.
				const sentMessages = transport
					? (transportPayload as { messages?: unknown } | undefined)?.messages
					: nextParams.messages;
				if (!Array.isArray(sentMessages) || sentMessages.length === 0) {
					const detail =
						encodedMessageCount === 0
							? `Context had ${context.messages.length} input messages; none survived encoding.`
							: `Context had ${context.messages.length} input messages; encoding produced ${encodedMessageCount}, then the onPayload hook returned an empty list.`;
					throw new Error(
						`anthropic: refusing to send a request with no messages for model ${model.id} (provider ${model.provider}). ${detail}`,
					);
				}
				return nextParams;
			};
			let usingFallbackCredit = false;
			let fallbackCreditShape: "continuation" | "unchanged" | undefined;
			let fallbackCreditTransientRetries = 0;
			let params: MessageCreateParamsStreaming;
			// Recheck expiry: image preparation is async.
			if (frozenRedemption && !forfeitFrozenForKillSwitch && Date.now() <= frozenRedemption.expiresAt) {
				usingFallbackCredit = true;
				demotedReasoningBlocks = frozenRedemption.demotedReasoningBlocks ?? 0;
				const echoed =
					frozenRedemption.prefillClaim !== false && frozenRedemption.refusedContent
						? formatEchoedRefusalContent(frozenRedemption.refusedContent)
						: [];
				fallbackCreditShape = echoed.length > 0 ? "continuation" : "unchanged";
				params = fallbackCreditRequestBody(frozenRedemption, targetModelId, echoed);
				rawRequestDump = wireRequestDump(params);
			} else {
				params = await prepareParams();
			}
			const seenInputTransformations = new Set<string>();
			const idleTimeoutMs =
				options?.streamIdleTimeoutMs ??
				getStreamIdleTimeoutMs(
					transport?.sourceModel.compat.streamIdleTimeoutMs ?? model.compat.streamIdleTimeoutMs,
				);
			const firstEventTimeoutMs = options?.streamFirstEventTimeoutMs ?? getStreamFirstEventTimeoutMs(idleTimeoutMs);
			const requestTimeoutMs =
				firstEventTimeoutMs !== undefined && firstEventTimeoutMs > 0 ? firstEventTimeoutMs : undefined;

			// The parser honors `fallback` promotion and `usage.iterations` only when
			// this request opted into the server-side fallback chain.
			const serverSideFallback = !!fallbacks?.length;
			// A redemption sends its frozen body without `fallbacks`: no handoff until it is forfeited.
			holdToolCallEvents = serverSideFallback && !usingFallbackCredit;
			type Block = (
				| ThinkingContent
				| RedactedThinkingContent
				| TextContent
				| AnthropicFallbackContent
				| (AnthropicServerToolContent & { [kStreamingPartialJson]?: string })
				| (ToolCall & { [kStreamingPartialJson]: string; [kStreamingLastParseLen]?: number })
			) & { [kStreamingBlockIndex]: number };
			const blocks = output.content as Block[];
			const finalizeStreamBlock = (block: Block, contentIndex: number): void => {
				if (block.type === "text") {
					stream.push({ type: "text_end", contentIndex, content: block.text, partial: output });
				} else if (block.type === "thinking") {
					const unwrappedThinking = unwrapAnthropicThinkingEnvelope(block.thinking);
					if (unwrappedThinking !== undefined) {
						block.thinking = unwrappedThinking;
						block.thinkingSignature = undefined;
					} else if (block.thinkingSignature) {
						// The signature names the model that actually produced the block.
						output.upstreamModel ||= servedModelFromAnthropicSignature(block.thinkingSignature);
						if (!block.titles && isAnthropicNarrationSignature(block.thinkingSignature)) block.narration = true;
					}
					stream.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: output });
				} else if (block.type === "anthropicServerTool" && block.block.type === "server_tool_use") {
					const partialJson = block[kStreamingPartialJson];
					if (partialJson) {
						try {
							const input = parseJsonWithRepair(partialJson);
							if (isRecord(input)) block.block.input = input;
							else reportAnthropicEnvelopeAnomaly("server_tool_use input is not a JSON object");
						} catch (parseError) {
							reportAnthropicEnvelopeAnomaly(
								`server_tool_use ${block.block.id} input is not valid JSON: ${parseError instanceof Error ? parseError.message : String(parseError)}`,
							);
						}
					}
					clearStreamingPartialJson(block);
				} else if (block.type === "toolCall") {
					const finalJson =
						block[kStreamingPartialJson].length > 0
							? block[kStreamingPartialJson]
							: JSON.stringify(block.arguments ?? {});
					// Keep malformed calls non-fatal, but never execute their auto-closed previews.
					block.arguments = parseToolCallArguments(finalJson);
					if (isRecord(block.arguments) && "__parseError" in block.arguments) {
						reportAnthropicEnvelopeAnomaly(
							`tool_use ${block.id} arguments are not valid JSON: ${block.arguments.__parseError}`,
						);
					}
					clearStreamingPartialJson(block);
					pushToolCallEvent({ type: "toolcall_end", contentIndex, toolCall: block, partial: output });
				}
			};
			stream.push({ type: "start", partial: output });
			// Provider transport/rate-limit failures retry only before any content
			// starts; malformed envelopes only before replay-unsafe content is visible.
			const maxAttempts = options?.maxHttpAttempts ?? PROVIDER_MAX_RETRIES + 1;
			let providerRetryAttempt = 0;
			const firstEventTimeoutAbortError = new AIError.StreamTimeoutError(
				"Anthropic stream timed out while waiting for the first event",
			);
			const idleTimeoutAbortError = new AIError.StreamTimeoutError(
				"Anthropic stream stalled while waiting for the next event",
			);
			const resetStreamOutputState = (mode: "full" | "transient" | "keepTransformations" = "full"): void => {
				if (mode !== "transient") providerRetryAttempt = 0;
				output.content.length = 0;
				output.model = sourceModel.id;
				output.serviceTier = undefined;
				output.responseId = undefined;
				output.upstreamModel = undefined;
				output.errorMessage = undefined;
				output.stopDetails = undefined;
				pendingRefusal = undefined;
				if (mode === "full") output.inputTransformations = undefined;
				output.providerPayload = undefined;
				output.usage = createEmptyUsage(copilotDynamicHeaders?.premiumRequests);
				output.stopReason = "stop";
				firstTokenTime = undefined;
			};
			// A rebuilt body cannot carry the credit token; if server tools ran, surface the failure instead.
			const forfeitFallbackCredit = (streamFailure: unknown): void => {
				if (
					options?.fallbackCreditRedemption?.refusedContent?.some(block => block.type === "anthropicServerTool")
				) {
					logger.warn("anthropic: fallback credit cannot be forfeited after server tools ran; surfacing error", {
						model: model.id,
					});
					throw streamFailure;
				}
				usingFallbackCredit = false;
				fallbackCreditShape = undefined;
				holdToolCallEvents = serverSideFallback;
			};
			const rebuildParams = async (streamFailure: unknown): Promise<MessageCreateParamsStreaming> => {
				if (usingFallbackCredit) forfeitFallbackCredit(streamFailure);
				return prepareParams();
			};
			const applyWireUsage = (source: AnthropicWireUsage): void => {
				recordAnthropicSpeed(output, sourceModel, source);
				applyAnthropicUsageExtras(output.usage, source);
				const compacted = applyCompactionIterationUsage(output.usage, source);
				sumUsageTokens(output.usage);
				if (serverSideFallback) {
					const served = fallbackServedModelFromUsage(source);
					if (served) output.model = served;
				}
				if (
					!(serverSideFallback || compacted) ||
					!calculateIterationTurnCost(sourceModel, output.usage, source, output.timestamp)
				) {
					calculateCost(sourceModel, output.usage, output.timestamp);
				}
			};
			// Subscription slow mode (Claude Code `/low-priority`): first-party OAuth
			// requests only; capacity waits count against one per-request budget.
			const slowMode =
				options?.anthropicSlowMode !== undefined &&
				model.compat.firstPartyProvider &&
				isOAuthToken &&
				!options.client &&
				isOfficialAnthropicApiUrl(baseUrl)
					? options.anthropicSlowMode
					: undefined;
			// Slow-lane state is per Claude account: the stored credential, else a digest of the bearer.
			const slowLane =
				options?.credentialId !== undefined
					? `cred:${options.credentialId}`
					: `key:${Bun.hash(apiKey).toString(36)}`;
			let slowWaitSinceMs: number | undefined;
			let slowWaitAttempts = 0;
			let sentSlow = false;
			while (true) {
				activeAbortTracker = createAbortSourceTracker(options?.signal);
				const { requestSignal } = activeAbortTracker;
				// Injected clients bypass client-level betas: attach those the body's fields require.
				let injectedClientBetaHeaders: Record<string, string> | undefined;
				if (
					options?.client !== undefined &&
					!isVertexRawPredictUrl(injectedClientBaseUrl(options.client) ?? baseUrl)
				) {
					const betas = [...controlBetas];
					if ((params.output_config as AnthropicOutputConfig | undefined)?.effort !== undefined) {
						betas.push(effortBeta);
					}
					if (carriesThinkingBinding(params.thinking)) betas.push(THINKING_BINDING_CONTROLS_BETA);
					if (carriesInlineTools(params.messages)) betas.push(inlineToolsBeta);
					const displayBeta = thinkingDisplayBeta(params.thinking);
					if (displayBeta) betas.push(displayBeta);
					if (carriesSignedCompaction(params)) betas.push(COMPACTION_BETA);
					if (carriesLegacyCompactionEdit(params)) betas.push(LEGACY_COMPACTION_BETA);
					for (const beta of betas) {
						injectedClientBetaHeaders = mergeAnthropicBetaHeader(
							injectedClientBetaHeaders ?? callerBetaBaseHeaders(),
							beta,
						);
					}
				}
				sentSlow = slowMode?.isActive(slowLane) === true;
				let perRequestHeaders: Record<string, string> | undefined =
					umansGatewayWebSearchHeader || injectedClientBetaHeaders || options?.userProfileId || sentSlow
						? {
								...umansGatewayWebSearchHeader,
								...injectedClientBetaHeaders,
								...(options?.userProfileId ? { "anthropic-user-profile-id": options.userProfileId } : {}),
								...(sentSlow ? { [ANTHROPIC_USAGE_LIMIT_HEADER]: ANTHROPIC_SLOW_USAGE_LIMIT } : {}),
							}
						: undefined;
				// Claude Code mints a fresh `x-client-request-id` for every attempt.
				if (isOAuthToken && claudeCodeTurn) {
					perRequestHeaders = { ...perRequestHeaders, "x-client-request-id": crypto.randomUUID() };
				}
				// Union `beta` with the betas already chosen for this request.
				const withBeta = (beta: string): Record<string, string> => ({
					...perRequestHeaders,
					...mergeAnthropicBetaHeader(
						perRequestHeaders?.["anthropic-beta"] !== undefined
							? perRequestHeaders
							: (clientDefaultHeaders ?? {}),
						beta,
					),
				});
				if (usingFallbackCredit && options?.fallbackCreditRedemption?.betaHeader) {
					const rawBetas = options.fallbackCreditRedemption.betaHeader
						.split(",")
						.map(b => b.trim())
						.filter(
							b => b && !b.startsWith("server-side-fallback-") && (!killSwitchActive || !killSwitchBetas.has(b)),
						);
					if (!rawBetas.some(beta => beta.startsWith("fallback-credit-"))) rawBetas.push(fallbackCreditBeta);
					perRequestHeaders = { ...perRequestHeaders, "anthropic-beta": rawBetas.join(",") };
				}
				// Replayed definitions are part of the history, so a credit redemption carries them too.
				if (options?.client === undefined && carriesInlineTools(params.messages)) {
					perRequestHeaders = withBeta(inlineToolsBeta);
				}
				// Betas riding with finalized body fields (block_binding, clear_thinking #3288).
				if (!usingFallbackCredit && options?.client === undefined) {
					if (!vertexRawPredict && carriesThinkingBinding(params.thinking)) {
						perRequestHeaders = withBeta(THINKING_BINDING_CONTROLS_BETA);
					}
					const displayBeta = thinkingDisplayBeta(params.thinking);
					if (displayBeta) perRequestHeaders = withBeta(displayBeta);
					// Claude Code's fingerprint: deferred tools advertise tool search.
					if (isOAuthToken && params.tools?.some(tool => tool.defer_loading)) {
						perRequestHeaders = withBeta(advancedToolUseBeta);
					}
					if (
						!vertexRawPredict &&
						params.context_management?.edits.some(edit => edit.type === "clear_thinking_20251015")
					) {
						perRequestHeaders = withBeta(contextManagementBeta);
					}
				}
				if (model.provider === "stencil") {
					stripStencilBodySpeed(params);
					if (params.anthropic_beta?.includes(fastModeBeta)) {
						params.anthropic_beta = params.anthropic_beta.filter(beta => beta !== fastModeBeta);
					}
					// The fallback array can belong to the caller; another (direct Anthropic) turn may reuse it.
					if (params.fallbacks?.some(entry => "speed" in entry || "service_tier" in entry)) {
						params.fallbacks = params.fallbacks.map(entry => {
							if (!("speed" in entry || "service_tier" in entry)) return entry;
							const clean = { ...entry };
							stripStencilBodySpeed(clean);
							return clean;
						});
					}
					if (perRequestHeaders) perRequestHeaders = stripHeaderBetas(perRequestHeaders, nativeSpeedBetas);
					if (options?.client) applyStencilSpeedHeader((perRequestHeaders ??= {}), model, options.serviceTier);
				}
				const sentBetaHeader =
					getHeaderCaseInsensitive(perRequestHeaders ?? {}, "anthropic-beta") ??
					getHeaderCaseInsensitive(clientDefaultHeaders ?? {}, "anthropic-beta") ??
					requestExtraBetas.join(",");
				// `params` stays the full body every retry rung and the refusal credit
				// read; only the wire sees the thread shape, with its beta.
				const threadRequest = threadTurn?.plan(params, sentBetaHeader);
				const wireParams = threadRequest?.body ?? params;
				if (threadTurn && rawRequestDump) rawRequestDump.body = wireParams;
				let requestHeaders = threadRequest ? withBeta(messageThreadsBeta) : perRequestHeaders;
				// Per-request betas follow body fields; a refused one stays withheld regardless.
				if (requestHeaders) requestHeaders = stripHeaderBetas(requestHeaders, rejectedBetas);
				const requestOptions = {
					...createSdkStreamRequestOptions(requestSignal, requestTimeoutMs),
					// The provider loop owns retries.
					maxRetries: 0,
					...(requestHeaders ? { headers: requestHeaders } : {}),
				};
				const createMessage = (body: MessageCreateParams): unknown =>
					isOAuthToken && client.beta
						? client.beta.messages.create(body, requestOptions)
						: client.messages.create(body, requestOptions);
				if (
					!cacheKeepalive &&
					options?.sessionId &&
					(options.anthropicCacheKeepalive === false || keepaliveMainTurn)
				) {
					stopKeepalive(options.sessionId);
				}
				if (options?.prewarm) {
					// The real request's body under the same client and headers, so it lands
					// on the same cache key; only the output cap and streaming flag differ.
					const refusal = anthropicPrewarmRejection(wireParams, transport !== undefined);
					if (refusal) {
						throw new AIError.ConfigurationError(
							`Anthropic prompt-cache pre-warm (max_tokens: 0) cannot be sent with ${refusal}`,
						);
					}
					const prewarmBody = { ...wireParams, max_tokens: 0, stream: false };
					if (rawRequestDump) rawRequestDump.body = prewarmBody;
					const prewarmed = await getAnthropicMessageResponse(createMessage(prewarmBody));
					await notifyProviderResponse(options, prewarmed.response, sourceModel, prewarmed.requestId);
					applyAnthropicPrewarmResponse(output, prewarmed.message, sourceModel);
					// Zero output tokens always stop at the cap.
					output.stopReason = "length";
					break;
				}
				const sendStream = (body: MessageCreateParams): Promise<AnthropicStreamResponse> => {
					const clientStart = options?.dumpRefusals ? performance.now() : undefined;
					return getAnthropicStreamResponse(
						createMessage(body),
						requestSignal,
						rawSseObserver,
						clientStart,
						fetchStarts,
					);
				};
				let capture: AnthropicRefusalCapture | undefined;
				let streamedReplayUnsafeContent = false;
				// Settled however the attempt ends, so an errored or aborted stream cannot keep its record open.
				let armedKeepalive: { sessionId: string; requestId: string } | undefined;

				try {
					let requestTimeout: NodeJS.Timeout | undefined;
					if (requestTimeoutMs !== undefined) {
						requestTimeout = setTimeout(
							() => activeAbortTracker.abortLocally(firstEventTimeoutAbortError),
							requestTimeoutMs,
						);
					}
					let streamResponse: AnthropicStreamResponse;
					// Cleared per attempt: one that throws before its response must not keep the last id.
					output.requestId = undefined;
					try {
						streamResponse = await sendStream({ ...wireParams, stream: true });
					} catch (error) {
						if (error instanceof AnthropicConnectionTimeoutError && !activeAbortTracker.wasCallerAbort()) {
							throw firstEventTimeoutAbortError;
						}
						throw error;
					} finally {
						clearTimeout(requestTimeout);
					}
					const { response, requestId } = streamResponse;
					capture = streamResponse.capture;
					// A live keepalive record replaces the session's last; any other answer ends it.
					if (cacheKeepalive && options?.sessionId) {
						const keepaliveSession = options.sessionId;
						if (
							requestId &&
							client instanceof AnthropicMessagesClient &&
							response.headers.get(CACHE_KEEPALIVE_HEADER) === "active"
						) {
							const touchClient = client;
							providerSessionState?.keepaliveSessions.set(keepaliveSession, requestId);
							armClaudeCacheKeepalive(keepaliveSession, requestId, signal =>
								touchClient.post(
									CACHE_TOUCH_PATH,
									{ request_id: requestId },
									{ headers: { "anthropic-beta": cacheTouchBetas }, signal, maxRetries: 0 },
								),
							);
							armedKeepalive = { sessionId: keepaliveSession, requestId };
						} else {
							stopKeepalive(keepaliveSession);
						}
					}
					output.requestId = requestId ?? undefined;
					await notifyProviderResponse(options, response, sourceModel, requestId);
					if (slowMode) {
						const slowSignal = parseAnthropicSlowModeHeaders(response.headers);
						if (slowSignal) slowMode.observe(slowSignal, slowLane);
					}
					let sawEvent = false;
					let sawMessageStart = false;
					let sawTerminalEnvelope = false;
					let sawMessageStop = false;
					let messageStopAtMs: number | undefined;
					// After a duplicate message_start splices a second envelope onto the
					// stream, closed indexes refuse to reopen so replayed content cannot duplicate.
					let sawSplicedEnvelope = false;
					const closedBlockIndexes = new Set<number>();
					const openBlocks = new Map<
						number,
						{
							contentIndex: number;
							/** True once a native signature_delta arrived; a block-start signature is only a fallback. */
							signatureDeltaStarted?: boolean;
							kind: OpenBlockKind;
						}
					>();
					const openBlock = (index: number, kind: OpenBlockKind, block?: Block): number => {
						if (block) output.content.push(block);
						if (block && kind !== "fallback") streamedReplayUnsafeContent = true;
						const contentIndex = block ? output.content.length - 1 : -1;
						openBlocks.set(index, { contentIndex, kind });
						return contentIndex;
					};
					// A compaction block is complete at content_block_start; held until the stop reason confirms it.
					let compactionPayload: AnthropicCompactionPayload | undefined;

					// Pings count as progress only after a real event and within a bounded window (#4900).
					let sawNonPingEvent = false;
					let lastNonPingProgressAtMs = 0;
					const pingProgressCapMs =
						idleTimeoutMs !== undefined && idleTimeoutMs > 0
							? idleTimeoutMs * PING_PROGRESS_MAX_IDLE_MULTIPLIER
							: undefined;
					const timedAnthropicStream = iterateWithIdleTimeout(streamResponse.events, {
						idleTimeoutMs,
						firstItemTimeoutMs: firstEventTimeoutMs,
						errorMessage: idleTimeoutAbortError.message,
						firstItemErrorMessage: firstEventTimeoutAbortError.message,
						onIdle: () => activeAbortTracker.abortLocally(idleTimeoutAbortError),
						onFirstItemTimeout: () => activeAbortTracker.abortLocally(firstEventTimeoutAbortError),
						abortSignal: options?.signal,
						isProgressItem: item => {
							const event = item as AnthropicStreamEvent;
							if (isEmptyContentDelta(event)) {
								// Models that withhold a summary until the reasoning ends prove life with these.
								return (
									model.compat.sendsThinkingHeartbeat &&
									event.type === "content_block_delta" &&
									event.delta.type === "thinking_delta" &&
									Date.now() - lastNonPingProgressAtMs < THINKING_HEARTBEAT_MAX_MS
								);
							}
							if (event.type === "ping") {
								if (!sawNonPingEvent) return false;
								if (pingProgressCapMs === undefined) return true;
								return Date.now() - lastNonPingProgressAtMs < pingProgressCapMs;
							}
							sawNonPingEvent = true;
							lastNonPingProgressAtMs = Date.now();
							return true;
						},
					});
					const drainRequestAbortController = activeAbortTracker.requestAbortController;
					const drainedAnthropicStream = iterateWithTerminalGrace(timedAnthropicStream, {
						finishedAtMs: () => messageStopAtMs,
						graceMs: ANTHROPIC_POST_STOP_GRACE_MS,
						// A bare abort sets no local reason, so the completed turn is not an error.
						onGraceEnd: () => drainRequestAbortController.abort(),
						awaitDrainOnReturn: options?.waitForTerminalDrain,
					});
					for await (const event of drainedAnthropicStream) {
						sawEvent = true;

						if (event.type === "message_start") {
							if (sawMessageStart) {
								// A transparent reconnect spliced a fresh envelope onto the stream:
								// keep the original message; replayed blocks are dropped below.
								reportAnthropicEnvelopeAnomaly("duplicate message_start event");
								sawSplicedEnvelope = true;
								continue;
							}
							sawMessageStart = true;
							const startMessage = event.message;
							if (startMessage?.id) output.responseId = startMessage.id;
							applyReportedInputTransformations(
								output,
								startMessage?.input_transformations,
								seenInputTransformations,
								params,
								providerSessionState,
							);
							if (startMessage?.usage) {
								setAnthropicUsageCounts(output.usage, startMessage.usage);
								applyWireUsage(startMessage.usage);
							} else {
								reportAnthropicEnvelopeAnomaly("message_start missing usage");
							}
							continue;
						}
						if (!sawMessageStart) {
							if (
								typeof event.type === "string" &&
								(event.type === "ping" || !ANTHROPIC_MESSAGE_EVENTS.has(event.type))
							) {
								continue;
							}
							throw new AIError.AnthropicStreamEnvelopeError(`received ${event.type} before message_start`);
						}
						if (event.type === "message_stop") {
							sawTerminalEnvelope = true;
							sawMessageStop = true;
							// Protocol complete even if the body stays open; the grace wrapper drains it.
							messageStopAtMs = Date.now();
							break;
						}
						if (!ANTHROPIC_MESSAGE_EVENTS.has(event.type)) continue;
						if (sawTerminalEnvelope) {
							// E.g. a spliced reconnect's second envelope must not overwrite the completed message.
							reportAnthropicEnvelopeAnomaly(`received ${event.type} after terminal stop signal`);
							continue;
						}

						if (event.type === "content_block_start") {
							if (openBlocks.has(event.index)) {
								reportAnthropicEnvelopeAnomaly(`duplicate content_block_start index ${event.index}`);
								continue;
							}
							if (sawSplicedEnvelope && closedBlockIndexes.has(event.index)) {
								reportAnthropicEnvelopeAnomaly(
									`replayed content_block_start index ${event.index} after duplicate message_start`,
								);
								openBlock(event.index, "ignored");
								continue;
							}
							const contentBlock = event.content_block;
							if (!contentBlock?.type) {
								reportAnthropicEnvelopeAnomaly("content_block_start missing content_block payload");
								continue;
							}
							if (!firstTokenTime) firstTokenTime = performance.now();
							const blockIndex = { [kStreamingBlockIndex]: event.index };
							if (contentBlock.type === "fallback") {
								// Persisted even without the opt-in (a gateway can opt in for the
								// client): replay needs it to tell the two models' reasoning apart.
								const fallback = parseAnthropicFallbackWireBlock(contentBlock);
								if (!fallback) {
									reportAnthropicEnvelopeAnomaly("fallback content_block missing model refs");
									openBlock(event.index, "ignored");
									continue;
								}
								openBlock(event.index, "fallback", { ...fallback, ...blockIndex });
								// Adopt the served id at once so pricing downstream sees it.
								if (serverSideFallback) output.model = fallback.to.model;
							} else if (contentBlock.type === "text") {
								const contentIndex = openBlock(event.index, "text", { type: "text", text: "", ...blockIndex });
								stream.push({ type: "text_start", contentIndex, partial: output });
							} else if (contentBlock.type === "thinking") {
								const thinking = contentBlock.thinking ?? "";
								const contentIndex = openBlock(event.index, "thinking", {
									type: "thinking",
									thinking,
									thinkingSignature: typeof contentBlock.signature === "string" ? contentBlock.signature : "",
									...(thinkingDisplayBeta(params.thinking) === THINKING_DISPLAY_TITLES_BETA
										? { titles: true }
										: {}),
									...blockIndex,
								});
								stream.push({ type: "thinking_start", contentIndex, partial: output });
								if (thinking)
									stream.push({ type: "thinking_delta", contentIndex, delta: thinking, partial: output });
							} else if (contentBlock.type === "redacted_thinking") {
								openBlock(event.index, "redactedThinking", {
									type: "redactedThinking",
									data: contentBlock.data,
									...blockIndex,
								});
							} else if (
								isAnthropicServerToolHistoryBlock(contentBlock) &&
								(umansGatewayWebSearchHeader === undefined ||
									(contentBlock.type === "server_tool_use"
										? contentBlock.name !== "web_search"
										: contentBlock.type !== "web_search_tool_result"))
							) {
								openBlock(event.index, "anthropicServerTool", {
									type: "anthropicServerTool",
									block: { ...contentBlock },
									[kStreamingPartialJson]: "",
									...blockIndex,
								});
							} else if (contentBlock.type === "tool_use") {
								const contentIndex = openBlock(event.index, "toolCall", {
									type: "toolCall",
									id: contentBlock.id,
									name:
										isOAuthToken || model.compat.escapeBuiltinToolNames
											? stripClaudeToolPrefix(contentBlock.name)
											: contentBlock.name,
									arguments: contentBlock.input ?? {},
									[kStreamingPartialJson]: "",
									...blockIndex,
								});
								pushToolCallEvent({ type: "toolcall_start", contentIndex, partial: output });
							} else if (contentBlock.type === "compaction") {
								compactionPayload = parseAnthropicCompactionBlock(contentBlock, sourceModel.provider);
								openBlock(event.index, "compaction");
							} else {
								openBlock(event.index, "ignored");
							}
						} else if (event.type === "content_block_delta") {
							const open = openBlocks.get(event.index);
							if (!open) {
								reportAnthropicEnvelopeAnomaly(
									`received content_block_delta for unopened index ${event.index}`,
								);
								continue;
							}
							if (open.kind === "ignored") continue;
							const delta = event.delta;
							if (!delta?.type) {
								reportAnthropicEnvelopeAnomaly("content_block_delta missing delta payload");
								continue;
							}
							const block = blocks[open.contentIndex];
							const contentIndex = open.contentIndex;
							if (delta.type === "text_delta") {
								if (block?.type !== "text") {
									reportAnthropicEnvelopeAnomaly(`received text_delta for ${open.kind} block`);
									continue;
								}
								streamedReplayUnsafeContent = true;
								block.text += delta.text;
								stream.push({ type: "text_delta", contentIndex, delta: delta.text, partial: output });
							} else if (delta.type === "thinking_delta") {
								if (block?.type !== "thinking") {
									reportAnthropicEnvelopeAnomaly(`received thinking_delta for ${open.kind} block`);
									continue;
								}
								streamedReplayUnsafeContent = true;
								block.thinking += delta.thinking;
								stream.push({ type: "thinking_delta", contentIndex, delta: delta.thinking, partial: output });
							} else if (delta.type === "input_json_delta") {
								if (block?.type === "anthropicServerTool" && block.block.type === "server_tool_use") {
									block[kStreamingPartialJson] = (block[kStreamingPartialJson] ?? "") + delta.partial_json;
									continue;
								}
								if (block?.type !== "toolCall") {
									reportAnthropicEnvelopeAnomaly(`received input_json_delta for ${open.kind} block`);
									continue;
								}
								streamedReplayUnsafeContent = true;
								block[kStreamingPartialJson] += delta.partial_json;
								const throttled = parseStreamingJsonThrottled(
									block[kStreamingPartialJson],
									block[kStreamingLastParseLen] ?? 0,
								);
								if (throttled) {
									block.arguments = throttled.value;
									block[kStreamingLastParseLen] = throttled.parsedLen;
								}
								pushToolCallEvent({
									type: "toolcall_delta",
									contentIndex,
									delta: delta.partial_json,
									partial: output,
								});
							} else if (delta.type === "signature_delta") {
								if (block?.type !== "thinking") {
									reportAnthropicEnvelopeAnomaly(`received signature_delta for ${open.kind} block`);
									continue;
								}
								streamedReplayUnsafeContent = true;
								// A block-start signature (some compatible endpoints) is a fallback
								// the first native delta replaces, not a prefix of it.
								block.thinkingSignature = open.signatureDeltaStarted
									? `${block.thinkingSignature ?? ""}${delta.signature}`
									: delta.signature;
								open.signatureDeltaStarted = true;
							}
						} else if (event.type === "content_block_stop") {
							const open = openBlocks.get(event.index);
							if (!open) {
								reportAnthropicEnvelopeAnomaly(`received content_block_stop for unopened index ${event.index}`);
								continue;
							}
							openBlocks.delete(event.index);
							if (open.kind === "ignored") continue;
							const block = blocks[open.contentIndex];
							if (open.kind !== "compaction" && (!block || block.type !== open.kind)) {
								reportAnthropicEnvelopeAnomaly(`content_block_stop kind mismatch for index ${event.index}`);
								continue;
							}
							closedBlockIndexes.add(event.index);
							if (block) finalizeStreamBlock(block, open.contentIndex);
						} else if (event.type === "message_delta") {
							// Copilot reports the per-request charge as a top-level `copilot_usage` field.
							if (resolveCatalogPolicy(model).reportsAiu === true) applyCopilotUsageFrame(output.usage, event);
							const delta = event.delta;
							applyReportedInputTransformations(
								output,
								event.input_transformations,
								seenInputTransformations,
								params,
								providerSessionState,
								true,
							);
							const rawStopReason = delta?.stop_reason;
							if (rawStopReason) {
								output.stopReason = mapStopReason(rawStopReason);
								sawTerminalEnvelope = true;
								// On-demand compaction ends with no ordinary assistant content.
								if (rawStopReason === "compaction") {
									output.stopDetails = { type: "compaction" };
									output.providerPayload = compactionPayload;
								}
							}
							if (output.stopReason === "error") {
								const stopDetails = delta?.stop_details;
								output.stopDetails = stopDetails ?? (rawStopReason ? { type: rawStopReason } : null);
								if (stopDetails?.type === "refusal") {
									const explanation = stopDetails.explanation?.trim();
									const label = stopDetails.category ? `Refusal (${stopDetails.category})` : "Refusal";
									output.errorMessage = explanation ? `${label}: ${explanation}` : label;
									// Refusal turns are never written to the session, so the frozen body stays in memory.
									if (stopDetails.fallback_credit_token) {
										output.fallbackCreditHandle = {
											token: stopDetails.fallback_credit_token,
											prefillClaim: stopDetails.fallback_has_prefill_claim,
											params: structuredClone(params),
											betas: Array.from(requestExtraBetas),
											betaHeader: sentBetaHeader,
											expiresAt: Date.now() + FALLBACK_CREDIT_TTL_MS,
											refusedContent: output.content ? structuredClone(output.content) : undefined,
											demotedReasoningBlocks,
										};
									}
									if (demotedReasoningBlocks > 0) output.demotedReasoningBlocks = demotedReasoningBlocks;
								}
								// An error-class stop without stop_details: surface the raw reason.
								output.errorMessage ||=
									rawStopReason === "refusal"
										? "Refusal (no details provided)"
										: rawStopReason === "sensitive"
											? "Content flagged by safety filters"
											: rawStopReason === "schema_enforcement_failed"
												? "The model's output did not match a strict tool schema (schema_enforcement_failed)"
												: `Anthropic stream ended with stop_reason: ${rawStopReason ?? "unknown"}`;
							}
							const deltaUsage = event.usage;
							if (deltaUsage) {
								if (deltaUsage.input_tokens != null) output.usage.input = deltaUsage.input_tokens;
								if (deltaUsage.output_tokens != null) output.usage.output = deltaUsage.output_tokens;
								if (deltaUsage.cache_read_input_tokens != null) {
									output.usage.cacheRead = deltaUsage.cache_read_input_tokens;
								}
								if (deltaUsage.cache_creation_input_tokens != null) {
									output.usage.cacheWrite = deltaUsage.cache_creation_input_tokens;
								}
								applyWireUsage(deltaUsage);
							}
						}
					}

					const localAbortError = activeAbortTracker.getLocalAbortReason();
					if (localAbortError) throw localAbortError;
					if (activeAbortTracker.wasCallerAbort()) throw new AIError.AbortError();
					if (!sawEvent || !sawMessageStart) {
						throw new AIError.AnthropicStreamEnvelopeError("stream ended before message_start");
					}
					// No stop_reason and no message_stop: the connection died; fail rather than a silent truncated stop.
					if (!sawTerminalEnvelope) {
						throw new AIError.AnthropicStreamEnvelopeError("stream ended before message_stop");
					}
					// A stop_reason arrived, only the trailing frame is missing: best-effort.
					if (!sawMessageStop) reportAnthropicEnvelopeAnomaly("stream ended before message_stop");
					for (const [openIndex, open] of openBlocks) {
						reportAnthropicEnvelopeAnomaly(
							`stream ended with an unterminated ${open.kind} block at index ${openIndex}`,
						);
						if (open.kind === "ignored" || open.contentIndex < 0) continue;
						const danglingBlock = blocks[open.contentIndex];
						if (danglingBlock) finalizeStreamBlock(danglingBlock, open.contentIndex);
					}
					openBlocks.clear();

					if (output.stopReason === "aborted" || output.stopReason === "error") {
						const error = new AIError.ProviderResponseError(output.errorMessage ?? "An unknown error occurred", {
							provider: model.provider,
							kind: output.stopDetails?.type === "schema_enforcement_failed" ? "schema-mismatch" : "output",
						});
						if (capture && output.stopDetails?.type === "refusal") {
							pendingRefusal = { error, timeline: capture.finish() };
							capture = undefined;
						}
						throw error;
					}
					capture?.discard();
					break;
				} catch (streamError) {
					capture?.discard();
					const localAbortReason = activeAbortTracker.getLocalAbortReason();
					if (transport) {
						throw AIError.status(streamError) !== undefined ? streamError : (localAbortReason ?? streamError);
					}
					const streamFailure = localAbortReason ?? streamError;
					const streamFailureMessage =
						streamFailure instanceof Error ? streamFailure.message : String(streamFailure);
					// Every rung below replays only a request that streamed no content yet
					// (replay-unsafe content implies a started block).
					const beforeContent = firstTokenTime === undefined;
					const modelError = { model: model.id, error: streamFailureMessage };
					const routeLog = { provider: model.provider, model: model.id, baseUrl };
					// Re-encode a changed body ("forfeit" also gives up a fallback credit), then reset for replay.
					const replay = async (
						rebuild: "forfeit" | "fresh",
						mode: "full" | "keepTransformations" = "full",
					): Promise<void> => {
						params = rebuild === "forfeit" ? await rebuildParams(streamFailure) : await prepareParams();
						resetStreamOutputState(mode);
					};
					const threadRecovery = beforeContent ? threadTurn?.recover(streamFailure) : undefined;
					if (threadRecovery) {
						logger.warn(
							threadRecovery === "replay"
								? "anthropic: thread continue refused, replaying the full conversation"
								: "anthropic: thread refused, resending without thread",
							modelError,
						);
						resetStreamOutputState();
						continue;
					}
					if (
						!disableStrictTools &&
						beforeContent &&
						params.tools?.some(tool => tool.strict === true) &&
						AIError.isGrammarError(streamFailure)
					) {
						// Log-only: a retried turn carrying an errorMessage would read as failed.
						logger.warn("anthropic: strict tools rejected, retrying without strict tools", {
							model: model.id,
							error: await finalizeErrorMessage(streamFailure, rawRequestDump),
						});
						if (providerSessionState && !providerSessionState.strictToolsDisabled) {
							providerSessionState.strictToolsDisabled = true;
							reportProviderLatch(options, model, "strict-tools");
						}
						disableStrictTools = true;
						await replay("forfeit");
						continue;
					}
					if (!disableInlineTools && beforeContent && rejectsInlineTools(streamFailure, params.messages)) {
						logger.warn("anthropic: inline tool definitions rejected, redeclaring tools", modelError);
						if (providerSessionState && !providerSessionState.inlineToolsUnsupported) {
							providerSessionState.inlineToolsUnsupported = true;
							reportProviderLatch(options, model, "inline-tools");
						}
						disableInlineTools = true;
						await replay("forfeit");
						continue;
					}
					if (usingFallbackCredit && frozenRedemption && beforeContent && AIError.status(streamFailure) === 400) {
						if (streamFailureMessage.includes("redemption temporarily unavailable")) {
							if (Date.now() >= frozenRedemption.expiresAt || fallbackCreditTransientRetries >= 2) {
								throw streamFailure;
							}
							fallbackCreditTransientRetries++;
							logger.warn("anthropic: fallback credit redemption temporarily unavailable, retrying same shape", {
								model: model.id,
								attempt: fallbackCreditTransientRetries,
							});
							notifyProviderRetry(options, model, {
								attempt: fallbackCreditTransientRetries,
								maxAttempts: 3,
								reason: "fallback credit redemption temporarily unavailable",
								delayMs: 500,
							});
							await waitForRetry(options?.providerRetryWait, 500, options?.signal);
							resetStreamOutputState();
							continue;
						}
						if (fallbackCreditShape === "continuation") {
							logger.warn(
								"anthropic: fallback credit continuation shape rejected, retrying with unchanged body",
								modelError,
							);
							fallbackCreditShape = "unchanged";
							params = fallbackCreditRequestBody(frozenRedemption, targetModelId, undefined);
							resetStreamOutputState();
							continue;
						}
						if (streamFailureMessage.includes("fallback_credit_token")) {
							forfeitFallbackCredit(streamFailure);
							logger.warn(
								"anthropic: fallback credit token rejected, falling back to standard request without token",
								modelError,
							);
							dropAllThinking = true;
							await replay("fresh");
							continue;
						}
					}
					if (
						isOAuthToken &&
						clientArgs &&
						beforeContent &&
						adoptRequiredClaudeCodeVersion(streamFailure, sentClaudeCodeVersion)
					) {
						sentClaudeCodeVersion = getClaudeCodeVersion();
						logger.warn("anthropic: Claude Code version rejected as too old, retrying with required version", {
							model: model.id,
							version: sentClaudeCodeVersion,
						});
						client = createClient(model, { ...clientArgs, disableStrictTools }).client;
						// The version only changes client headers; a redemption keeps its frozen body.
						if (!usingFallbackCredit) params = await prepareParams();
						resetStreamOutputState("keepTransformations");
						continue;
					}
					if (
						!prefixBindingRetryAttempted &&
						options?.anthropicPrefixMismatchBehavior !== "error" &&
						beforeContent &&
						AIError.isThinkingPrefixBindingError(streamFailureMessage)
					) {
						logger.warn("anthropic: thinking prefix changed, stripping bound thinking and retrying", routeLog);
						prefixBindingRetryAttempted = true;
						prefixMismatchBehavior = undefined;
						const droppedBefore = providerSessionState?.prefixDroppedThinkingBlocks.size ?? 0;
						dropAllThinking = !rememberPrefixBindingFailure(params, streamFailureMessage, providerSessionState);
						if ((providerSessionState?.prefixDroppedThinkingBlocks.size ?? 0) > droppedBefore) {
							reportProviderLatch(options, model, "thinking-prefix-drop");
						}
						await replay("forfeit");
						continue;
					}
					// The latest turn's reasoning was refused as modified: drop it on the wire and retry once.
					const latestTurnKeys =
						!latestTurnThinkingRetryAttempted &&
						beforeContent &&
						AIError.isImmutableLatestThinkingText(streamFailureMessage)
							? latestAssistantTurnThinkingKeys(params)
							: [];
					if (latestTurnKeys.length > 0) {
						logger.warn(
							"anthropic: latest assistant turn's thinking rejected as modified, dropping it and retrying",
							{ ...routeLog, blocks: latestTurnKeys.length },
						);
						latestTurnThinkingRetryAttempted = true;
						if (providerSessionState) {
							const droppedBefore = providerSessionState.prefixDroppedThinkingBlocks.size;
							for (const key of latestTurnKeys) providerSessionState.prefixDroppedThinkingBlocks.add(key);
							if (providerSessionState.prefixDroppedThinkingBlocks.size > droppedBefore) {
								reportProviderLatch(options, model, "thinking-prefix-drop");
							}
						} else {
							dropAllThinking = true;
						}
						await replay("forfeit");
						continue;
					}
					const signatureRejected =
						beforeContent &&
						!AIError.isThinkingPrefixBindingError(streamFailureMessage) &&
						isInvalidThinkingSignatureError(streamFailureMessage);
					if (signatureRejected && !forceDemoteUnsignedThinking) {
						if (providerSessionState && !providerSessionState.replayUnsignedThinkingDisabled) {
							providerSessionState.replayUnsignedThinkingDisabled = true;
							reportProviderLatch(options, model, "unsigned-thinking-replay");
						}
						forceDemoteUnsignedThinking = true;
						logger.warn(
							"anthropic: signing proxy detected (thinking signature rejected), demoting unsigned thinking and retrying",
							{ ...routeLog, error: streamFailureMessage },
						);
						await replay("forfeit", "keepTransformations");
						continue;
					}
					// Demotion only rewrites unsigned blocks: when every replayed signature is
					// foreign (a failover proxy swapped upstreams), drop all replayed thinking.
					if (signatureRejected && !dropAllThinking) {
						if (providerSessionState && !providerSessionState.thinkingReplayDisabled) {
							providerSessionState.thinkingReplayDisabled = true;
							reportProviderLatch(options, model, "thinking-replay");
						}
						droppedAllThinkingForSignature = true;
						dropAllThinking = true;
						logger.warn(
							"anthropic: thinking signatures still rejected after unsigned demotion, dropping replayed thinking and retrying",
							{ ...routeLog, error: streamFailureMessage },
						);
						await replay("forfeit");
						continue;
					}
					const refusedBetas = beforeContent
						? rejectedAnthropicBetas(streamFailure).filter(beta => !rejectedBetas.has(beta))
						: [];
					if (refusedBetas.length > 0) {
						logger.warn("anthropic: endpoint rejected anthropic-beta values, retrying without them", {
							...routeLog,
							betas: refusedBetas,
						});
						for (const beta of refusedBetas) rejectedBetas.add(beta);
						({ client, isOAuthToken } = resolveClient());
						await replay("fresh", "keepTransformations");
						continue;
					}
					if (
						!dropFastMode &&
						anthropicSendsFastMode(model.provider, model.compat, options?.serviceTier) &&
						beforeContent &&
						AIError.isFastModeUnsupported(streamFailure)
					) {
						logger.debug("anthropic: fast mode unsupported, retrying without speed", modelError);
						if (providerSessionState && !providerSessionState.fastModeDisabled) {
							providerSessionState.fastModeDisabled = true;
							reportProviderLatch(options, model, "fast-mode");
						}
						dropFastMode = true;
						await replay("forfeit", "keepTransformations");
						continue;
					}
					// A `cache_control` 400 may refuse the field or just `ttl`/`scope`: first drop the options,
					// then (below) every breakpoint. Both rebuild the client, which carries the cache beta.
					const cacheControlRefused = beforeContent && AIError.isCacheControlUnsupported(streamFailure);
					const sentCacheControl = getCacheControl(model, options?.cacheRetention, isOAuthToken).cacheControl;
					if (
						cacheControlRefused &&
						!dropCacheControl &&
						!dropCacheControlOptions &&
						(sentCacheControl?.ttl !== undefined || sentCacheControl?.scope !== undefined)
					) {
						cacheControlOptionRejectionReplayed = true;
						dropCacheControlOptions = true;
						({ client, isOAuthToken } = resolveClient());
						logger.warn(
							"anthropic: endpoint rejected cache_control, retrying with breakpoints but no ttl/scope",
							{
								...routeLog,
								error: streamFailureMessage,
							},
						);
						await replay("fresh", "keepTransformations");
						continue;
					}
					if (slowMode && beforeContent && !activeAbortTracker.wasCallerAbort()) {
						const failureStatus = (streamFailure as { status?: unknown } | null)?.status;
						const httpStatus = typeof failureStatus === "number" ? failureStatus : undefined;
						const slowRetry = await slowMode.onFailure({
							lane: slowLane,
							httpStatus,
							overloaded: httpStatus === 529 || streamFailureMessage.includes("overloaded_error"),
							signal: parseAnthropicSlowModeHeaders(getHeadersFromError(streamFailure)),
							sentSlow,
							waitedMs: slowWaitSinceMs === undefined ? 0 : Date.now() - slowWaitSinceMs,
							attempts: slowWaitAttempts,
						});
						if (slowRetry) {
							if (slowRetry.capacityWait) {
								slowWaitSinceMs ??= Date.now();
								slowWaitAttempts++;
							}
							logger.debug("anthropic: slow mode retry", {
								model: model.id,
								status: httpStatus,
								delayMs: slowRetry.delayMs,
								attempt: slowWaitAttempts,
							});
							if (slowRetry.delayMs > 0) {
								notifyProviderRetry(options, model, {
									attempt: Math.max(1, slowWaitAttempts),
									status: httpStatus,
									reason: `slow mode: ${streamFailureMessage}`,
									delayMs: slowRetry.delayMs,
								});
								await waitForRetry(options?.providerRetryWait, slowRetry.delayMs, options?.signal);
							}
							resetStreamOutputState();
							continue;
						}
					}
					if (cacheControlRefused && !dropCacheControl) {
						cacheControlRejectionReplayed = true;
						dropCacheControl = true;
						({ client, isOAuthToken } = resolveClient());
						logger.warn("anthropic: endpoint rejected cache_control, retrying without prompt-cache breakpoints", {
							...routeLog,
							error: streamFailureMessage,
						});
						await replay("fresh", "keepTransformations");
						continue;
					}
					// Undocumented thread rejections arrive as plain 400s; resend once without the thread.
					if (beforeContent && threadTurn?.dropAfterUnexplained400(streamFailure)) {
						logger.warn("anthropic: 400 on a thread request, resending without thread", modelError);
						resetStreamOutputState();
						continue;
					}
					const isTransientEnvelopeFailure =
						AIError.isTransientStreamParseError(streamFailure) || AIError.isStreamEnvelopeError(streamFailure);
					const isLocalIdleTimeout =
						streamFailure === idleTimeoutAbortError ||
						(streamFailure instanceof Error && streamFailure.message === idleTimeoutAbortError.message);
					// Every schema mismatch is a billed generation: the session's smaller retry cap owns those.
					const isSchemaMismatch =
						streamFailure instanceof AIError.ProviderResponseError && streamFailure.kind === "schema-mismatch";
					const canRetry =
						(isTransientEnvelopeFailure && !streamedReplayUnsafeContent) ||
						(!isLocalIdleTimeout &&
							!isSchemaMismatch &&
							beforeContent &&
							AIError.isProviderRetryableError(streamFailure));
					if (activeAbortTracker.wasCallerAbort() || providerRetryAttempt + 1 >= maxAttempts || !canRetry) {
						throw streamFailure;
					}
					providerRetryAttempt++;
					const backoffDelayMs = calculateAnthropicRetryDelayMs(providerRetryAttempt - 1);
					// Honor the server's retry hint, but bound it: an over-cap hint surfaces
					// the error at once (a non-positive cap disables the bound).
					const headerDelayMs = getRetryAfterMsFromHeaders(getHeadersFromError(streamFailure));
					const maxRetryDelayMs = options?.maxRetryDelayMs ?? 60_000;
					if (headerDelayMs !== undefined && maxRetryDelayMs > 0 && headerDelayMs > maxRetryDelayMs) {
						throw streamFailure;
					}
					const delayMs = headerDelayMs !== undefined ? Math.max(headerDelayMs, backoffDelayMs) : backoffDelayMs;
					notifyProviderRetry(options, model, {
						attempt: providerRetryAttempt,
						maxAttempts,
						status: AIError.status(streamFailure),
						reason: streamFailureMessage,
						delayMs,
					});
					await waitForRetry(options?.providerRetryWait, delayMs, options?.signal);
					resetStreamOutputState("transient");
				} finally {
					if (armedKeepalive) settleClaudeCacheKeepalive(armedKeepalive.sessionId, armedKeepalive.requestId);
				}
			}
			const retained = settleFallbackHandoff();
			if (usingFallbackCredit && fallbackCreditShape === "continuation" && frozenRedemption?.refusedContent) {
				// The response continues the echoed prefix; keep it, signatures included, in the stored turn.
				const prefix = refusalContinuationPrefix(frozenRedemption.refusedContent);
				output.content.unshift(...prefix);
				if (retained !== output.content) retained.unshift(...prefix);
			}
			if (threadTurn) {
				// The server keeps a finished turn from the requested model. A paused or
				// truncated turn, or one a fallback model wrote, starts a new thread next.
				const continuable =
					(output.stopReason === "stop" || output.stopReason === "toolUse") &&
					output.stopDetails?.type !== "pause_turn" &&
					output.model === sourceModel.id &&
					!retained.some(block => block.type === "fallback");
				const messageId = output.responseId;
				const message = continuable && messageId ? replayResponse?.(withRetained(retained)) : undefined;
				threadTurn.settle(messageId && message ? { messageId, message } : undefined);
			}
			output.duration = performance.now() - startTime;
			if (firstTokenTime) output.ttft = firstTokenTime - startTime;
			const disabled: DisabledFeature[] = [];
			if (
				dropFastMode &&
				model.provider !== "stencil" &&
				model.compat.firstPartyProvider &&
				options?.serviceTier === "priority"
			) {
				disabled.push("priority");
			}
			if (forceDemoteUnsignedThinking && model.compat.replayUnsignedThinking) {
				disabled.push("unsigned-thinking-replay");
			}
			if (droppedAllThinkingForSignature) disabled.push("thinking-replay");
			// Options-only: the breakpoints still went out and the 5m cache works.
			if (dropCacheControl) disabled.push("prompt-cache");
			else if (dropCacheControlOptions) disabled.push("prompt-cache-retention");
			if (disabled.length > 0) output.disabledFeatures = [...(output.disabledFeatures ?? []), ...disabled];
			// Latch a `cache_control` refusal only now that its replay carried a turn.
			// When both rungs ran, the field refusal is what the next turn starts from.
			if (providerSessionState) {
				if (cacheControlRejectionReplayed) {
					if (!providerSessionState.cacheControlUnsupported) {
						providerSessionState.cacheControlUnsupported = true;
						reportProviderLatch(options, model, "cache-control");
					}
				} else if (cacheControlOptionRejectionReplayed && !providerSessionState.cacheControlOptionsUnsupported) {
					providerSessionState.cacheControlOptionsUnsupported = true;
					reportProviderLatch(options, model, "cache-control-options");
				}
			}
			markMissingCopilotUsageFrame(model, output);
			stream.push({ type: "done", reason: output.stopReason, message: withRetained(retained) });
			stream.end();
		} catch (error) {
			for (const block of output.content) {
				if (block.type === "toolCall") clearStreamingPartialJson(block);
			}
			const retained = settleFallbackHandoff();
			const result = await AIError.finalize(error, {
				api: sourceModel.api,
				provider: sourceModel.provider,
				abortTracker: activeAbortTracker,
				rawRequestDump,
			});
			if (pendingRefusal && pendingRefusal.error === error && result.stopReason === "error") {
				output.refusalTimeline = pendingRefusal.timeline;
				result.message = await appendRawHttpRequestDumpForRefusal(result.message, rawRequestDump, output);
			}
			applyFinalizeResult(output, result);
			if (!transport) output.errorMessage = maybeAddReplayUnsignedThinkingHint(model, result.message);
			output.duration = performance.now() - startTime;
			if (firstTokenTime) output.ttft = firstTokenTime - startTime;
			markMissingCopilotUsageFrame(model, output);
			stream.push({ type: "error", reason: result.stopReason, error: withRetained(retained) });
			stream.end();
		}
	})();

	return stream;
};

/** Public entry: retries benign empty completions; the inner attempt owns provider-failure retries. */
export const streamAnthropic: StreamFunction<"anthropic-messages"> = (model, context, options) =>
	withReplaySafeStreamRetry(
		withoutUnverifiedToolChanges(withoutDisabledExperimentalBetas(model)),
		context,
		options,
		streamAnthropicOnce,
		{ retryEmptyCompletion: true },
	);

/** Withholds mid-conversation tool changes from an endpoint not known to take them ({@link sendsAnthropicToolChanges}). */
function withoutUnverifiedToolChanges(model: Model<"anthropic-messages">): Model<"anthropic-messages"> {
	if (!model.compat.supportsMidConversationToolChanges || sendsAnthropicToolChanges(model)) return model;
	return { ...model, compat: { ...model.compat, supportsMidConversationToolChanges: false } };
}

/** Whether Claude Code's `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` applies to this model's provider. */
function experimentalBetasDisabled(model: Model<"anthropic-messages">): boolean {
	return model.compat.honorsClaudeCodeBetaKillSwitch === true && $flag("CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS");
}

/** Whether a body carries a field the kill switch withholds (defined via the sanitizer, so they cannot drift). */
function carriesKillSwitchField(params: MessageCreateParamsStreaming): boolean {
	const sanitized = structuredClone(params);
	withholdKillSwitchFields(sanitized);
	return !Bun.deepEquals(sanitized, params);
}

/** Remove every field the kill switch withholds from a final body; compaction blocks become their summary text. */
function withholdKillSwitchFields(params: MessageCreateParamsStreaming): void {
	withholdKillSwitchControls(params);
	delete params.context_management;
	delete params.compaction;
	for (const entry of params.fallbacks ?? []) withholdKillSwitchControls(entry);
	for (const tool of params.tools ?? []) {
		if ("strict" in tool) delete tool.strict;
		if ("defer_loading" in tool) delete tool.defer_loading;
		if ("eager_input_streaming" in tool) delete tool.eager_input_streaming;
	}
	for (const message of params.messages) {
		if ("output_config" in message && message.output_config) withholdKillSwitchControls(message);
		if (!Array.isArray(message.content)) continue;
		for (let i = 0; i < message.content.length; i++) {
			const block = message.content[i];
			if (block.type === "compaction") message.content[i] = { type: "text", text: block.content };
		}
	}
	if (params.anthropic_beta) {
		params.anthropic_beta = params.anthropic_beta.filter(beta => !killSwitchBetas.has(beta));
	}
}

/** Withhold the kill switch's thinking/output controls on a body, fallback entry, or message. */
function withholdKillSwitchControls(holder: { thinking?: ThinkingConfigParam; output_config?: OutputConfig }): void {
	if (holder.thinking && "block_binding" in holder.thinking) delete holder.thinking.block_binding;
	if (!holder.output_config) return;
	delete holder.output_config.task_budget;
	delete holder.output_config.format;
	if (Object.keys(holder.output_config).length === 0) delete holder.output_config;
}

/** Honor `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` through compat, so every builder and rung agrees. */
function withoutDisabledExperimentalBetas(model: Model<"anthropic-messages">): Model<"anthropic-messages"> {
	if (!experimentalBetasDisabled(model)) return model;
	return {
		...model,
		compat: {
			...model.compat,
			supportsContextManagement: false,
			supportsThinkingBindingControls: false,
			supportsServerCompaction: false,
			supportsMessageThreads: false,
			disableStrictTools: true,
			supportsEagerToolInputStreaming: false,
			supportsMidConversationToolChanges: false,
			toolRedefinition: undefined,
		},
	};
}

export type AnthropicSystemBlock = {
	type: "text";
	text: string;
	cache_control?: AnthropicCacheControl;
};
type SystemBlockOptions = {
	includeClaudeCodeInstruction?: boolean;
	extraInstructions?: string[];
	/** Text of the first conversational wire user turn, used as the billing fingerprint seed. */
	firstUserMessageText?: string;
	/** Request attribution appended to the billing header. */
	claudeCodeTurn?: ClaudeCodeTurn;
	/** Breakpoint for the OAuth identity block; omitted → default `ephemeral`. */
	cacheControl?: AnthropicCacheControl;
	/** Emit no `cache_control` on any block: the endpoint rejected the field. */
	dropCacheControl?: boolean;
};

export function buildAnthropicSystemBlocks(
	systemPrompt: readonly string[] | undefined,
	options: SystemBlockOptions = {},
): AnthropicSystemBlock[] | undefined {
	const {
		includeClaudeCodeInstruction = false,
		extraInstructions = [],
		firstUserMessageText,
		claudeCodeTurn,
		cacheControl,
		dropCacheControl = false,
	} = options;
	const sanitizedPrompts = normalizeSystemPrompts(systemPrompt);
	const blocks: AnthropicSystemBlock[] = [];
	if (includeClaudeCodeInstruction && !sanitizedPrompts.some(prompt => prompt.startsWith(claudeBillingHeaderPrefix))) {
		const identityBlock: AnthropicSystemBlock = { type: "text", text: claudeCodeSystemInstruction };
		if (!dropCacheControl) identityBlock.cache_control = cacheControl ? { ...cacheControl } : { type: "ephemeral" };
		blocks.push(
			{ type: "text", text: createClaudeBillingHeader(firstUserMessageText ?? "", claudeCodeTurn) },
			identityBlock,
		);
	}
	for (const text of [
		...extraInstructions.map(instruction => instruction.trim()).filter(Boolean),
		...sanitizedPrompts,
	]) {
		blocks.push({ type: "text", text });
	}
	return blocks.length > 0 ? blocks : undefined;
}

/** Inputs for {@link buildGitHubCopilotAnthropicHeaders}. */
export interface GitHubCopilotAnthropicHeaderArgs {
	model: Pick<Model<Api>, "provider" | "providerType" | "headers" | "compat">;
	/** Copilot credential: a bare token or the OAuth login's JSON envelope. */
	apiKey: string;
	/** Effective endpoint (`resolveAnthropicBaseUrl`); selects the `anthropic-version`. */
	baseUrl: string | undefined;
	/** The only betas sent: Copilot's proxy rejects Anthropic's own beta set. */
	extraBetas?: readonly string[];
	stream: boolean;
	/** Caller headers; they override every built header. */
	headers?: Record<string, string>;
	/** Per-request Copilot headers (`buildCopilotDynamicHeaders`). */
	dynamicHeaders?: Record<string, string>;
	sessionId?: string;
	affinitySessionId?: string;
	dropPromptCacheBetas?: boolean;
}

/** Headers for a GitHub Copilot `/v1/messages` request (streaming and hosted web search). */
export function buildGitHubCopilotAnthropicHeaders(args: GitHubCopilotAnthropicHeaderArgs): Record<string, string> {
	const { model, extraBetas = [] } = args;
	const mergedHeaders = mergeHeaders(
		{
			Accept: args.stream ? "text/event-stream" : "application/json",
			"Content-Type": "application/json",
			"anthropic-version": resolveAnthropicApiVersion(args.baseUrl),
			"Anthropic-Dangerous-Direct-Browser-Access": "true",
			Authorization: `Bearer ${parseGitHubCopilotApiKey(args.apiKey).accessToken}`,
			...(extraBetas.length > 0 ? { "anthropic-beta": buildBetaHeader([], extraBetas) } : {}),
		},
		model.headers,
		args.dynamicHeaders,
		args.headers,
	);
	// A caller-supplied `anthropic-beta` lands verbatim, minus cache betas when dropped.
	const headers = args.dropPromptCacheBetas ? stripHeaderBetas(mergedHeaders, promptCacheBetas) : mergedHeaders;
	applyInferenceHeaders(headers, {
		provider: model.provider,
		providerType: model.providerType,
		protocol: "anthropic",
		sessionId: args.sessionId,
		affinitySessionId: args.affinitySessionId,
		compat: model.compat,
	});
	return headers;
}

export function buildAnthropicClientOptions(args: AnthropicClientOptionsArgs): AnthropicClientOptionsResult {
	const {
		model,
		apiKey,
		extraBetas = [],
		stream = true,
		interleavedThinking = true,
		headers,
		dynamicHeaders,
		hasTools = false,
		hasBufferedInputTools = false,
		extendedCacheTtl = false,
		claudeCodeTurn,
		cacheKeepalive = false,
		thinkingEnabled = false,
		isOAuth,
		maxRetryDelayMs,
		sessionId,
		affinitySessionId,
		dropPromptCacheBetas = false,
		rejectedBetas,
		copilotCacheKey,
		copilotCacheSnapshot,
	} = args;
	const compat = model.compat;
	const disableStrictTools = args.disableStrictTools ?? compat.disableStrictTools;
	const baseUrl = resolveAnthropicBaseUrl(model, apiKey);
	// Only non-official signing routes of adaptive models need the interleaved beta (#6717);
	// Vertex rawPredict (#5614) and Copilot cannot take it as a header.
	const needsInterleavedBeta =
		interleavedThinking &&
		(!model.thinking?.supportsDisplay ||
			(!isOfficialAnthropicApiUrl(baseUrl) &&
				(isAnthropicSigningProxyUrl(baseUrl) || (compat.signingEndpoint && !compat.officialEndpoint)) &&
				!isVertexRawPredictUrl(baseUrl ?? "") &&
				!hostMatchesUrl(baseUrl, "githubCopilot")));
	const oauthToken = isOAuth ?? isAnthropicOAuthToken(apiKey);
	// The beta streams every tool eagerly, so it is skipped when a tool needs buffered input.
	const needsFineGrainedToolStreamingBeta =
		hasTools &&
		!hasBufferedInputTools &&
		isOfficialAnthropicApiUrl(baseUrl) &&
		!resolveEagerToolInputStreamingSupport(model, baseUrl);
	// Disable Bun's native ~300s pre-response fetch timeout (#2422): the client arms its own.
	const fetchOptions: AnthropicFetchOptions = { ...buildClaudeCodeTlsFetchOptions(model, baseUrl), timeout: false };
	// Compression sits beneath the cch rewriter, which must hash the uncompressed body.
	const baseFetch = wrapFetchForRequestCompression(args.fetch ?? fetch, model);
	// Only OAuth requests carry the CC billing header.
	const cchFetch = oauthToken ? wrapFetchForCch(baseFetch) : baseFetch;
	const result = (
		auth: Pick<AnthropicClientOptionsResult, "isOAuthToken" | "apiKey" | "authToken">,
		defaultHeaders: Record<string, string>,
		resultFetch: FetchImpl = cchFetch,
	): AnthropicClientOptionsResult => ({
		...auth,
		baseURL: baseUrl,
		maxRetries: 5,
		maxRetryDelayMs,
		defaultHeaders: rejectedBetas ? stripHeaderBetas(defaultHeaders, rejectedBetas) : defaultHeaders,
		fetch: resultFetch,
		fetchOptions,
	});
	if (model.provider === "github-copilot") {
		const defaultHeaders = buildGitHubCopilotAnthropicHeaders({
			model,
			apiKey,
			baseUrl,
			extraBetas,
			stream,
			headers,
			dynamicHeaders,
			sessionId,
			affinitySessionId,
			dropPromptCacheBetas,
		});
		return result(
			{ isOAuthToken: false, apiKey: null, authToken: parseGitHubCopilotApiKey(apiKey).accessToken },
			defaultHeaders,
			wrapFetchForCopilotFallback(
				cchFetch,
				true,
				resolveCopilotRequestIdentity(headers),
				copilotCacheKey ?? getCopilotIntegrationCacheKey(apiKey, baseUrl),
				copilotCacheSnapshot,
			),
		);
	}

	const betaFeatures = [...extraBetas];
	if (needsFineGrainedToolStreamingBeta) betaFeatures.push(fineGrainedToolStreamingBeta);
	if (needsInterleavedBeta) betaFeatures.push(interleavedThinkingBeta);

	const mergedRequestHeaders = mergeHeaders(
		model.headers,
		compat.firstPartyProvider ? resolveAnthropicCustomHeadersForBaseUrl(baseUrl) : undefined,
		getUmansWebSearchHeader(model, mergeHeaders(model.headers, headers)),
		headers,
		dynamicHeaders,
	);
	// `allowAnthropicHeaderOverrides` lets a caller's `anthropic-beta` replace ours
	// wholesale, so the cache and kill-switch betas are stripped on that channel too.
	const cacheStrippedHeaders = dropPromptCacheBetas
		? stripHeaderBetas(mergedRequestHeaders, promptCacheBetas)
		: mergedRequestHeaders;
	let defaultHeaders = buildAnthropicHeaders({
		apiKey,
		baseUrl,
		isOAuth: oauthToken,
		extraBetas: betaFeatures,
		stream,
		modelHeaders: experimentalBetasDisabled(model)
			? stripHeaderBetas(cacheStrippedHeaders, killSwitchBetas)
			: cacheStrippedHeaders,
		isCloudflareAiGateway: model.provider === "cloudflare-ai-gateway",
		allowAnthropicHeaderOverrides: compat.allowAnthropicHeaderOverrides,
		claudeCodeSessionId: sessionId,
		claudeCodeBetas: oauthToken
			? buildClaudeCodeBetas({
					agentRequest: hasTools || thinkingEnabled,
					thinkingRequest: thinkingEnabled,
					disableStrictTools,
					supportsContextManagement: compat.supportsContextManagement,
					supportsPerMessageEffort: compat.supportsPerMessageEffort,
					supportsMidConversationToolChanges: compat.supportsMidConversationToolChanges,
					supportsTurnScopedSystem: compat.supportsTurnScopedSystem,
					supportsThinkingBindingControls: compat.supportsThinkingBindingControls,
					cacheKeepalive,
					extendedCacheTtl,
					dropPromptCacheBetas,
				})
			: [],
		claudeCodeTurn: oauthToken ? claudeCodeTurn : undefined,
	});
	applyInferenceHeaders(defaultHeaders, {
		provider: model.provider,
		providerType: model.providerType,
		protocol: "anthropic",
		sessionId,
		affinitySessionId,
		compat,
	});
	if (model.provider === "stencil") {
		defaultHeaders = stripHeaderBetas(defaultHeaders, nativeSpeedBetas);
		applyStencilSpeedHeader(defaultHeaders, model, args.serviceTier);
	}

	if (model.provider === "cloudflare-ai-gateway") {
		return result({ isOAuthToken: false, apiKey: null, authToken: null }, defaultHeaders);
	}
	// OpenCode Go/Zen and Umans authenticate API keys through `X-Api-Key` only (#6510).
	if (model.provider === "opencode-go" || model.provider === "opencode-zen" || model.provider === "umans") {
		delete defaultHeaders.Authorization;
		return result({ isOAuthToken: false, apiKey, authToken: null }, defaultHeaders);
	}
	// A non-official endpoint with an `Authorization` header (#3391) or keyless sentinel gets no `X-Api-Key`.
	const shouldSuppressClientApiKey =
		!oauthToken &&
		!compat.officialEndpoint &&
		(typeof getHeaderCaseInsensitive(defaultHeaders, "Authorization") === "string" || apiKey === NO_AUTH_SENTINEL);
	return result(
		{
			isOAuthToken: oauthToken,
			apiKey: oauthToken || shouldSuppressClientApiKey ? null : apiKey,
			authToken: oauthToken ? apiKey : undefined,
		},
		defaultHeaders,
	);
}

function createClient(
	model: Model<"anthropic-messages">,
	args: AnthropicClientOptionsArgs,
): { client: AnthropicMessagesClient; isOAuthToken: boolean; defaultHeaders?: Record<string, string> } {
	const { isOAuthToken: oauthToken, ...clientOptions } = buildAnthropicClientOptions({ ...args, model });
	const client = new AnthropicMessagesClient(clientOptions);
	return { client, isOAuthToken: oauthToken, defaultHeaders: clientOptions.defaultHeaders };
}

/** The compaction request is a standalone summary call, not a generation turn. */
function stripCompactionIncompatibleParams(params: MessageCreateParamsStreaming): void {
	delete params.context_management;
	delete params.stop_sequences;
	if (params.tool_choice?.type === "any" || params.tool_choice?.type === "tool") {
		params.tool_choice = { type: "auto" };
	}
	if (params.output_config) {
		delete params.output_config.format;
		if (params.output_config.task_budget?.remaining !== undefined) {
			params.output_config.task_budget = { ...params.output_config.task_budget };
			delete params.output_config.task_budget.remaining;
		}
		if (Object.keys(params.output_config).length === 0) delete params.output_config;
	}
}

function disableThinkingIfToolChoiceForced(
	params: MessageCreateParamsStreaming,
	model: Model<"anthropic-messages">,
): void {
	const toolChoice = params.tool_choice;
	if (toolChoice?.type !== "any" && toolChoice?.type !== "tool") return;
	delete params.thinking;
	// Keep the replay-only legacy edit; signed compaction blocks need no edit.
	const compactionEdits = params.context_management?.edits.filter(edit => edit.type === "compact_20260112") ?? [];
	if (compactionEdits.length > 0) params.context_management = { edits: compactionEdits };
	else delete params.context_management;
	const outputConfig = params.output_config as AnthropicOutputConfig | undefined;
	// Omitting `thinking` on an adaptive-only model leaves adaptive thinking ON,
	// so a forced-tool turn would still reason (#6589): pin the lowest effort.
	if (isAdaptiveOnlyThinking(model) && model.compat.supportsOutputEffort) {
		params.output_config = { ...outputConfig, effort: "low" };
		return;
	}
	if (!outputConfig) return;
	delete outputConfig.effort;
	if (Object.keys(outputConfig).length === 0) delete params.output_config;
}

function ensureMaxTokensForThinking(params: MessageCreateParamsStreaming, maxAllowedTokens: number): void {
	const thinking = params.thinking;
	if (thinking?.type !== "enabled") return;
	const budgetTokens = thinking.budget_tokens ?? 0;
	if (budgetTokens <= 0) return;
	const output = budgetThinkingOutput(params.max_tokens, budgetTokens, maxAllowedTokens);
	params.max_tokens = output.maxTokens;
	if (output.budgetTokens === budgetTokens) return;
	if (output.budgetTokens <= 0) {
		throw new AIError.ConfigurationError(
			`Anthropic thinking budget requires max_tokens greater than ${OUTPUT_FALLBACK_BUFFER}; got ${output.maxTokens}`,
		);
	}
	thinking.budget_tokens = output.budgetTokens;
}

/** Whether `block` accepts a breakpoint: not reasoning, fallback or tool controls. */
function isCacheableBlock(
	block: ContentBlockParam,
): block is Exclude<
	ContentBlockParam,
	{ type: "thinking" | "redacted_thinking" | "fallback" | "tool_addition" | "tool_removal" }
> {
	return (
		block.type !== "thinking" &&
		block.type !== "redacted_thinking" &&
		block.type !== "fallback" &&
		block.type !== "tool_addition" &&
		block.type !== "tool_removal"
	);
}

/** Put a breakpoint on `message`'s last cacheable block. */
function applyCacheControlToMessage(message: MessageParam, cacheControl: AnthropicCacheControl): boolean {
	if (typeof message.content === "string") {
		message.content = [{ type: "text", text: message.content, cache_control: { ...cacheControl } }];
		return true;
	}
	const blocks = message.content;
	for (let index = blocks.length - 1; index >= 0; index--) {
		const block = blocks[index];
		if (!isCacheableBlock(block)) continue;
		if ("cache_control" in block && block.cache_control != null) return false;
		blocks[index] = { ...block, cache_control: { ...cacheControl } };
		return true;
	}
	return false;
}

const ANTHROPIC_MAX_BREAKPOINTS = 4;
const ANTHROPIC_DECIMATION_INTERVAL = 15;

/**
 * Spend the breakpoints the head left on the message tail: newest message, every
 * 15th conversational turn, the newest before a per-call/turn-scoped mark, then the second-newest.
 */
function applyPromptCaching(params: MessageCreateParamsStreaming, cacheControl?: AnthropicCacheControl): void {
	if (!cacheControl) return;
	let headBreakpoints = 0;
	for (const block of Array.isArray(params.system) ? params.system : []) {
		if (typeof block !== "string" && block?.cache_control != null) headBreakpoints++;
	}
	for (const tool of Array.isArray(params.tools) ? params.tools : []) {
		if (tool?.cache_control != null) headBreakpoints++;
	}
	const messageBudget = Math.max(0, ANTHROPIC_MAX_BREAKPOINTS - headBreakpoints);
	if (messageBudget <= 0 || params.messages.length === 0) return;
	// The `Continue.` pad after a trailing assistant is absent from the next
	// turn, so the rolling window anchors on the real assistant before it.
	const trailingIndex = params.messages.length - 1;
	const trailingMessage = params.messages[trailingIndex];
	const hasTrailingAssistantPad =
		trailingMessage?.role === "user" &&
		trailingMessage.content === "Continue." &&
		!isConversationalUser(trailingMessage) &&
		params.messages[trailingIndex - 1]?.role === "assistant";
	const messageEnd = hasTrailingAssistantPad ? trailingIndex - 1 : trailingIndex;

	// One backward walk finds the first mark and counts conversational turns before it.
	let markIndex = -1;
	let stableUserTurns = 0;
	const trailingCandidates: number[] = [];
	for (let index = messageEnd; index >= 0; index--) {
		const message = params.messages[index];
		if (!message) continue;
		if (message.clear_at === "next_user_message" || isPerCallContextMessage(message)) {
			markIndex = index;
			stableUserTurns = 0;
			continue;
		}
		// Control messages and reasoning-only replies hold no breakpoint: neither may take a tail slot.
		if (
			trailingCandidates.length < 2 &&
			(typeof message.content === "string" || message.content.some(isCacheableBlock))
		) {
			trailingCandidates.push(index);
		}
		if (isConversationalUser(message)) stableUserTurns++;
	}
	const stableMessageEnd = markIndex === -1 ? messageEnd : markIndex - 1;

	let appliedCount = 0;
	const decorate = (index: number): void => {
		const message = params.messages[index];
		if (appliedCount < messageBudget && message && applyCacheControlToMessage(message, cacheControl)) {
			appliedCount++;
		}
	};
	if (trailingCandidates.length > 0) decorate(trailingCandidates[0]);
	// Checkpoints are generated newest-first on demand; re-decorating a message is a no-op.
	if (stableUserTurns >= ANTHROPIC_DECIMATION_INTERVAL) {
		let turnsSinceCheckpoint = stableUserTurns % ANTHROPIC_DECIMATION_INTERVAL;
		for (let index = stableMessageEnd; index >= 0 && appliedCount < messageBudget; index--) {
			const message = params.messages[index];
			if (!message || !isConversationalUser(message)) continue;
			if (turnsSinceCheckpoint > 0) {
				turnsSinceCheckpoint--;
				continue;
			}
			turnsSinceCheckpoint = ANTHROPIC_DECIMATION_INTERVAL - 1;
			decorate(index);
		}
	}
	if (stableMessageEnd < messageEnd && stableMessageEnd >= 0) decorate(stableMessageEnd);
	for (const index of trailingCandidates) decorate(index);
}

/** Anchor cache_control on the stable head (last non-deferred tool, last stable system block). */
function applyHeadCaching(
	systemBlocks: AnthropicSystemBlock[] | undefined,
	tools: AnthropicWireTool[] | undefined,
	cacheControl?: AnthropicCacheControl,
): void {
	if (!cacheControl) return;
	if (tools && !tools.some(tool => tool.cache_control != null)) {
		// Deferred tools are not part of the checked prefix until referenced.
		const anchorTool = tools.findLast(tool => tool && !tool.defer_loading);
		if (anchorTool) anchorTool.cache_control = { ...cacheControl };
	}
	if (systemBlocks && systemBlocks.length > 0) {
		const anchor = systemBlocks[systemPromptCacheAnchor(systemBlocks)];
		if (anchor && anchor.cache_control == null) {
			for (const block of systemBlocks) delete block.cache_control;
			anchor.cache_control = { ...cacheControl };
		}
	}
}

function usesAdaptiveThinkingTagOnly(model: Model<"anthropic-messages">): boolean {
	const thinking = model.thinking;
	if (thinking?.mode !== "anthropic-adaptive" || !thinking.effortMap) return false;
	const effortMap = thinking.effortMap;
	return thinking.efforts.length > 0 && thinking.efforts.every(effort => effortMap[effort] === "adaptive");
}

/** True when enabled thinking on `model` is budget thinking rather than adaptive. */
export function usesBudgetThinking(model: Model<"anthropic-messages">): boolean {
	return model.thinking?.mode !== "anthropic-adaptive" || model.compat.disableAdaptiveThinking === true;
}

/** The most output tokens a request to `model` may ask for (`max_tokens` ceiling). */
export function anthropicOutputLimit(model: Model<"anthropic-messages">): number {
	return model.maxTokens ?? UNKNOWN_MODEL_MAX_OUTPUT_TOKENS;
}

/** Budget thinking's `max_tokens` (budget + visible buffer, capped) and the budget that fits. */
export function budgetThinkingOutput(
	maxTokens: number | undefined,
	budgetTokens: number,
	maxAllowedTokens: number,
): { maxTokens: number; budgetTokens: number } {
	const currentMaxTokens = Math.min(maxTokens ?? maxAllowedTokens, maxAllowedTokens);
	const raisedMaxTokens = Math.min(
		Math.max(currentMaxTokens, budgetTokens + OUTPUT_FALLBACK_BUFFER),
		maxAllowedTokens,
	);
	return {
		maxTokens: raisedMaxTokens,
		budgetTokens: Math.min(budgetTokens, raisedMaxTokens - OUTPUT_FALLBACK_BUFFER),
	};
}

/** Adaptive-only Claude models rejecting `thinking.type: "disabled"` (not MiniMax's tag-driven adaptive). */
function isAdaptiveOnlyThinking(model: Model<"anthropic-messages">): boolean {
	return (
		model.thinking?.mode === "anthropic-adaptive" &&
		!model.compat.disableAdaptiveThinking &&
		!usesAdaptiveThinkingTagOnly(model)
	);
}

function extractClaudeCodeFirstWireUserMessageText(messages: readonly Message[]): string {
	for (const message of messages) {
		if ((message.role !== "user" && message.role !== "developer") || anthropicControlOf(message)) continue;
		const { content } = message;
		if (typeof content === "string") {
			if (content.trim()) return content;
			continue;
		}
		if (!Array.isArray(content)) continue;
		for (const block of content) {
			if (block.type === "text" && block.text.trim()) return block.text;
		}
		if (content.some(block => block.type === "image")) return "";
	}
	return "";
}

/** Marks a developer message synthesized from request-control records (survives object spread). */
const ANTHROPIC_CONTROL = Symbol("anthropicControl");

/** `max_tokens` requested when the catalog has no output ceiling for the model. */
const UNKNOWN_MODEL_MAX_OUTPUT_TOKENS = 64_000;

/** One control message: tool changes (removals first) and an optional per-message effort. */
type AnthropicControlSpec = { toolChanges: AnthropicToolChange[]; effort?: AnthropicOutputEffort };

type AnthropicControlCarrier = object & { [ANTHROPIC_CONTROL]?: AnthropicControlSpec };

/** An assistant message whose request declared controls; `live` while still at the index it was written at. */
type AnthropicControlRecord = { index: number; live: boolean; controls: AnthropicRequestControls };

/** A control to splice in before `context.messages[index]`. */
type AnthropicControlInsert = { index: number; spec: AnthropicControlSpec };

type AnthropicToolControls = NonNullable<AnthropicRequestControls["tools"]>;
type AnthropicEffortControls = NonNullable<AnthropicRequestControls["effort"]>;

function anthropicControlOf(message: Message): AnthropicControlSpec | undefined {
	const carrier: AnthropicControlCarrier = message;
	return message.role === "developer" ? carrier[ANTHROPIC_CONTROL] : undefined;
}

function collectAnthropicControlRecords(messages: readonly Message[]): AnthropicControlRecord[] {
	const records: AnthropicControlRecord[] = [];
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (message?.role === "assistant" && message.requestControls) {
			records.push({
				index,
				live: message.requestControls.messageIndex === index,
				controls: message.requestControls,
			});
		}
	}
	return records;
}

/**
 * Slot for an effort control of the request answered at `end`: before its user
 * message, or at `end` in a tool loop; never before a replayed compaction block.
 */
function anthropicEffortInsertIndex(
	messages: readonly Message[],
	end: number,
	compactionReplay: AnthropicCompactionReplay | undefined,
): number {
	for (let i = end - 1; i >= 0; i--) {
		const message = messages[i];
		if (message?.role === "assistant") return end;
		if (message?.role !== "user") continue;
		if (!compactionReplay || !replaysAnthropicCompactionBlock(message.providerPayload, compactionReplay)) return i;
		let next = end;
		if (messages[next]?.role === "assistant") next++;
		while (messages[next]?.role === "toolResult") next++;
		return next;
	}
	return end;
}

/** The control message for one planned step: `tool_removal`s, then `tool_addition`s. */
function anthropicToolStep({ index, removed, added }: ToolStep): AnthropicControlInsert {
	const toolChanges: AnthropicToolChange[] = [
		...removed.map(name => ({ type: "tool_removal" as const, name })),
		...added.map(tool => ({ type: "tool_addition" as const, ...tool })),
	];
	return { index, spec: { toolChanges } };
}

/** Records carrying the `key` control, in message order. */
function controlRecordsOf<K extends "tools" | "effort">(
	records: readonly AnthropicControlRecord[],
	key: K,
): { index: number; live: boolean; value: NonNullable<AnthropicRequestControls[K]> }[] {
	const result: { index: number; live: boolean; value: NonNullable<AnthropicRequestControls[K]> }[] = [];
	for (const record of records) {
		const value = record.controls[key];
		if (value) result.push({ index: record.index, live: record.live, value });
	}
	return result;
}

/** Wire names of the tools that replayed compaction blocks define by value. */
function compactedToolDefinitions(messages: readonly Message[], replay: AnthropicCompactionReplay): Set<string> {
	const names = new Set<string>();
	for (const message of messages) {
		if (message.role !== "user" && message.role !== "developer") continue;
		const payload = message.providerPayload;
		if (!replaysAnthropicCompactionBlock(payload, replay)) continue;
		for (const { tool } of payload.toolChanges ?? []) {
			if (!isRecord(tool) || !isRecord(tool.definition) || typeof tool.definition.name !== "string") continue;
			names.add(tool.definition.name);
		}
	}
	return names;
}

/** Wire names of the tools that replayed tool-search results in `messages` reference. */
function searchedToolNames(messages: readonly AnthropicMessageParam[]): Set<string> {
	const names = new Set<string>();
	for (const message of messages) {
		if (message.role !== "assistant" || typeof message.content === "string") continue;
		for (const block of message.content) {
			if (block.type !== "tool_search_tool_result") continue;
			// Replayed verbatim, so the content is whatever the caller sent: a result object or a bare list.
			const { content } = block;
			const references = isRecord(content) ? content.tool_references : content;
			if (!Array.isArray(references)) continue;
			for (const reference of references) {
				if (isRecord(reference) && typeof reference.tool_name === "string") names.add(reference.tool_name);
			}
		}
	}
	return names;
}

/**
 * `tools` with the definitions a caller's own tool changes carry, for a request that cannot send them by value:
 * the latest one replaces the declared tool of that name, and a tool only the changes define is added deferred,
 * since the change that adds it is what makes it active.
 */
function declareCallerDefinitions(tools: Tool[] | undefined, messages: readonly Message[]): Tool[] | undefined {
	let definitions: Map<string, Tool> | undefined;
	for (const message of messages) {
		if (message.role !== "developer" || message.providerPayload?.type !== "anthropicMessage") continue;
		for (const change of message.providerPayload.toolChanges ?? []) {
			if (change.type !== "tool_addition" || !change.definition) continue;
			definitions ??= new Map();
			definitions.set(change.name, change.definition);
		}
	}
	if (!definitions) return tools;
	const declared: Tool[] = [];
	for (const tool of tools ?? []) {
		const definition = definitions.get(tool.name);
		definitions.delete(tool.name);
		declared.push(definition ? { ...definition, deferLoading: tool.deferLoading } : tool);
	}
	// The API rejects a declaration whose tools are all deferred.
	const deferLoading = declared.some(tool => !tool.deferLoading) || undefined;
	for (const definition of definitions.values()) declared.push({ ...definition, deferLoading });
	return declared;
}

/**
 * The plain list for a request that sends no tool-change blocks. Without changes a caller wrote itself (an
 * Anthropic Messages client of the auth gateway) it is `tools` as declared, deferred ones included: a tool search
 * can still find those. With changes it is the tools they and the deferrals leave active, in declaration order.
 * An inactive tool that a tool-search result in `wireMessages` references stays as declared, even after a
 * removal: the API rejects a reference without a definition.
 * `ignoreDeferral` starts from every tool: the beta kill switch sends deferred tools as ordinary ones.
 */
function foldCallerToolChanges(
	tools: Tool[],
	messages: readonly Message[],
	ignoreDeferral: boolean,
	wireMessages: readonly AnthropicMessageParam[],
	wireName: (name: string) => string,
): Tool[] {
	let active: Set<string> | undefined;
	for (const message of messages) {
		if (message.role !== "developer" || message.providerPayload?.type !== "anthropicMessage") continue;
		const changes = message.providerPayload.toolChanges;
		if (!changes) continue;
		for (const change of changes) {
			active ??= new Set(tools.filter(tool => ignoreDeferral || !tool.deferLoading).map(tool => tool.name));
			if (change.type === "tool_addition") active.add(change.name);
			else active.delete(change.name);
		}
	}
	if (!active) return tools;
	const folded: Tool[] = [];
	let searched: Set<string> | undefined;
	for (const tool of tools) {
		const isActive = active.has(tool.name);
		if (!isActive) {
			searched ??= searchedToolNames(wireMessages);
			if (!searched.has(wireName(tool.name))) continue;
		}
		folded.push(tool.deferLoading && (isActive || ignoreDeferral) ? { ...tool, deferLoading: undefined } : tool);
	}
	// The API rejects a declaration whose tools are all deferred.
	return folded.every(tool => tool.deferLoading) ? folded.map(tool => ({ ...tool, deferLoading: undefined })) : folded;
}

/**
 * Keep top-level `tools` byte-stable: the latest declaration plus newly active
 * tools deferred; live records' active-set changes replay as controls. With
 * `redefines`, a tool whose definition moved keeps its declared one there
 * (`context.supersededTools`) and the new one follows by value; without it the
 * declaration itself carries the current definitions.
 */
function planAnthropicToolControls(
	context: Context,
	records: readonly AnthropicControlRecord[],
	enabled: boolean,
	redefines: boolean,
	ownChange: boolean,
	definedInBlock: (name: string) => boolean,
): { tools: Tool[] | undefined; inserts: AnthropicControlInsert[]; record: AnthropicToolControls | undefined } {
	if (!enabled || !context.tools) return { tools: context.tools, inserts: [], record: undefined };
	const toolRecords = controlRecordsOf(records, "tools");
	const latest = toolRecords.at(-1);
	const definitions = declaredToolDefinitions(context, () => redefines);
	const activeNames = context.tools.map(tool => tool.name);
	let inserts: AnthropicControlInsert[] = [];
	let declared = activeNames;
	let redefined: Tool[] | undefined;
	const deferred = new Set<string>();
	if (latest) {
		// A declared name without a definition cannot be re-sent: accepted cache miss (e.g. after a resume).
		declared = latest.value.declared.filter(name => definitions.has(name));
		const declaredSet = new Set(declared);
		for (const name of latest.value.deferred) {
			if (declaredSet.has(name)) deferred.add(name);
		}
		for (const name of activeNames) {
			if (declaredSet.has(name)) continue;
			declared.push(name);
			declaredSet.add(name);
			deferred.add(name);
		}
		// The API rejects a declaration whose tools are all deferred.
		if (declared.every(name => deferred.has(name))) deferred.clear();
	} else if (activeNames.length > 0) {
		const known = new Set(activeNames);
		for (const { name } of context.inactiveTools ?? []) {
			if (known.has(name)) continue;
			known.add(name);
			deferred.add(name);
		}
		declared = [...known];
	}
	if (declared.length > 0) {
		const plan = planToolChanges({
			definitions: new Map(declared.map(name => [name, definitions.get(name)!])),
			offered: declared.filter(name => !deferred.has(name)),
			turns: toolRecords.flatMap(({ index, live, value }): ToolTurn[] =>
				live ? [{ index, active: value.active, redefined: value.redefined }] : [],
			),
			redefines,
			// A replayed compaction block restores definitions sent before it, over the declaration.
			unknown: new Set(declared.filter(definedInBlock)),
			live: ownChange ? { index: context.messages.length, tools: context.tools, withdraws: true } : undefined,
		});
		inserts = plan.steps.map(anthropicToolStep);
		redefined = plan.redefined;
	}

	const tools: Tool[] = [];
	for (const name of declared) {
		const tool = definitions.get(name);
		if (tool) tools.push(deferred.has(name) ? { ...tool, deferLoading: true } : tool);
	}
	return {
		tools,
		inserts,
		record: {
			declared: tools.map(tool => tool.name),
			deferred: tools.filter(tool => tool.deferLoading === true).map(tool => tool.name),
			active: activeNames,
			...(redefined ? { redefined } : {}),
		},
	};
}

/**
 * Keep top-level `output_config.effort` byte-stable and replay recorded changes
 * as per-message controls; an omitted effort keeps the level in force.
 */
function planAnthropicEffortControls(
	current: AnthropicOutputEffort | undefined,
	messages: readonly Message[],
	records: readonly AnthropicControlRecord[],
	enabled: boolean,
	compactionReplay: AnthropicCompactionReplay | undefined,
	ownChange: boolean,
): {
	topLevel: AnthropicOutputEffort | undefined;
	inserts: AnthropicControlInsert[];
	record: AnthropicEffortControls | undefined;
} {
	if (!enabled) return { topLevel: current, inserts: [], record: undefined };
	const effortRecords = controlRecordsOf(records, "effort");
	const latest = effortRecords.at(-1);
	if (!latest) return { topLevel: current, inserts: [], record: { topLevel: current ?? null, tail: current ?? null } };
	const topLevel = latest.value.topLevel ?? undefined;
	const inserts: AnthropicControlInsert[] = [];
	let tail = topLevel;
	for (const record of effortRecords) {
		if (!record.live) continue;
		const recorded = record.value.tail;
		if (recorded !== null && recorded !== tail) {
			inserts.push({
				index: anthropicEffortInsertIndex(messages, record.index, compactionReplay),
				spec: { toolChanges: [], effort: recorded },
			});
		}
		tail = recorded ?? tail;
	}
	if (ownChange && current !== undefined && current !== tail) {
		inserts.push({
			index: anthropicEffortInsertIndex(messages, messages.length, compactionReplay),
			spec: { toolChanges: [], effort: current },
		});
		tail = current;
	}
	return { topLevel, inserts, record: { topLevel: topLevel ?? null, tail: tail ?? null } };
}

/** The effort an on-demand compaction request's thinking allowance follows. */
export function resolveAnthropicCompactionEffort(
	model: Model<"anthropic-messages">,
	messages: readonly Message[],
	requested: Effort | undefined,
): Effort | undefined {
	if (model.compat.supportsPerMessageEffort !== true) return requested;
	const records = collectAnthropicControlRecords(messages);
	if (!records.some(record => record.controls.effort)) return requested;
	const inForce = planAnthropicEffortControls(undefined, messages, records, true, undefined, false).record?.tail;
	if (!inForce) return requested && (getSupportedStandardEfforts(model).at(-1) ?? requested);
	if (requested && mapEffortToAnthropicAdaptiveEffort(model, requested) === inForce) return requested;
	return (
		getSupportedStandardEfforts(model).findLast(
			effort => mapEffortToAnthropicAdaptiveEffort(model, effort) === inForce,
		) ?? requested
	);
}

/** Splice control markers into `messages`; same-index inserts merge (tool changes, then effort). */
function insertAnthropicControlMarkers(messages: Message[], inserts: readonly AnthropicControlInsert[]): Message[] {
	if (inserts.length === 0) return messages;
	const merged = new Map<number, AnthropicControlSpec>();
	for (const { index, spec } of inserts) {
		const existing = merged.get(index);
		if (!existing) {
			merged.set(index, { ...spec, toolChanges: [...spec.toolChanges] });
			continue;
		}
		existing.toolChanges.push(...spec.toolChanges);
		if (spec.effort !== undefined) existing.effort = spec.effort;
	}
	const result = messages.slice();
	for (const [index, spec] of [...merged].sort((a, b) => b[0] - a[0])) {
		const marker: DeveloperMessage & AnthropicControlCarrier = {
			role: "developer",
			content: [],
			attribution: "agent",
			timestamp: messages[index - 1]?.timestamp ?? 0,
		};
		marker[ANTHROPIC_CONTROL] = spec;
		result.splice(index, 0, marker);
	}
	return result;
}

/** Wire `tool_addition`/`tool_removal` blocks for `changes`. */
function anthropicToolChangeBlocks(
	changes: readonly AnthropicToolChange[],
	isOAuthToken: boolean,
	model: Model<"anthropic-messages">,
): ContentBlockParam[] {
	return changes.map((change): ContentBlockParam => {
		if (change.type === "tool_addition" && change.definition && model.compat.toolRedefinition) {
			// Never strict: strict budgets span the request, so another tool's change could move sent bytes.
			const [definition] = convertTools(
				[change.definition],
				isOAuthToken,
				true,
				model.compat.supportsEagerToolInputStreaming === true,
				model.compat.escapeBuiltinToolNames,
				false,
				ANTHROPIC_STRICT_LIMITS,
			);
			if (definition) return { type: "tool_addition", tool: { type: "tool_definition", definition } };
		}
		return {
			type: change.type,
			tool: {
				type: "tool_reference",
				name: encodeAnthropicToolName(change.name, isOAuthToken, model.compat.escapeBuiltinToolNames),
			},
		};
	});
}

/** Serializes a response as the next request's history will, for message-thread continuation. */
type AnthropicResponseReplay = (message: AssistantMessage) => MessageParam | undefined;

/** A built request body plus what its turn needs after the response. */
type AnthropicBuiltParams = {
	params: MessageCreateParamsStreaming;
	requestControls: AnthropicRequestControls | undefined;
	/** Other models' reasoning blocks the history replays as text, reported on a refusal. */
	demotedReasoningBlocks: number;
	replayResponse: AnthropicResponseReplay;
};

type AnthropicParamBuildOptions = {
	disableStrictTools: boolean;
	disableInlineTools: boolean;
	useUmansGatewayWebSearch: boolean;
	forceDemoteUnsignedThinking: boolean;
	supportsEagerToolInputStreaming: boolean;
	prefixMismatchBehavior?: "drop_block" | "error";
	dropAllThinking: boolean;
	/** Drop every prompt-cache breakpoint: the endpoint rejected `cache_control`. */
	dropCacheControl?: boolean;
	/** Keep every breakpoint but emit no `ttl`/`scope`: the endpoint refused an option, not the field. */
	dropCacheControlOptions?: boolean;
	droppedThinkingBlocks?: ReadonlySet<string>;
	/** Control records of `context.messages`, when the caller already collected them. */
	controlRecords?: readonly AnthropicControlRecord[];
	/** Sanitized server-side fallback entries. */
	fallbacks?: AnthropicOptions["fallbacks"];
	/** Whether the reached endpoint accepts server-side compaction (see {@link supportsAnthropicCompaction}). */
	compactionSupported: boolean;
	/** Omit thinking/effort controls entirely (a transport's reasoning-off request). */
	forceThinkingOff?: boolean;
	/** Already-resolved effective endpoint (reroutes applied), for beta routing. */
	effectiveBaseUrl: string;
	/** Claude Code request attribution (OAuth profile): billing fields and `diagnostics`. */
	claudeCodeTurn?: ClaudeCodeTurn;
};

/** Whether a turn opens with reasoning (`fallback` is transparent); `undefined` for no or malformed lead. */
function isThinkingLed(content: readonly unknown[]): boolean | undefined {
	for (const block of content) {
		if (block == null || typeof block !== "object") return undefined;
		const type = (block as { type?: unknown }).type;
		if (type !== "fallback") return type === "thinking" || type === "redactedThinking";
	}
	return undefined;
}

/**
 * Whether the conversation has stopped being thinking-led (the rule
 * for `compat.stripThinkingHistory`): no assistant turn opens with reasoning, or
 * the turn after the last user message does not.
 */
function shouldStripThinkingHistory(messages: readonly Message[]): boolean {
	let hasAssistant = false;
	let anyThinkingLed = false;
	for (const message of messages) {
		if (message.role !== "assistant" || !Array.isArray(message.content) || message.content.length === 0) continue;
		hasAssistant = true;
		if (isThinkingLed(message.content)) anyThinkingLed = true;
	}
	if (hasAssistant && !anyThinkingLed) return true;
	const lastUser = messages.findLastIndex(message => message.role === "user");
	const next = lastUser === -1 ? undefined : messages[lastUser + 1];
	if (next?.role !== "assistant" || !Array.isArray(next.content) || next.content.length === 0) return false;
	return isThinkingLed(next.content) === false;
}

/** Whether earlier effort controls (any control, or above `high`) rule out `thinking: disabled`. */
function effortControlsBlockDisabledThinking(
	model: Model<"anthropic-messages">,
	messages: readonly Message[],
	records: readonly AnthropicControlRecord[],
): boolean {
	if (model.compat.supportsPerMessageEffort !== true) return false;
	const plan = planAnthropicEffortControls(undefined, messages, records, true, undefined, false);
	return plan.inserts.length > 0 || plan.topLevel === "xhigh" || plan.topLevel === "max";
}

/** Thinking config and `output_config.effort` for a request, before prefix binding and history rules. */
function planAnthropicThinking(
	model: Model<"anthropic-messages">,
	options: AnthropicOptions | undefined,
	messages: readonly Message[],
	records: readonly AnthropicControlRecord[],
): { thinking: MessageCreateParamsStreaming["thinking"] | undefined; effort: AnthropicOutputEffort | undefined } {
	const requestedDisplay = options?.thinkingDisplay ?? "summarized";
	const display =
		(requestedDisplay === "updates" && !model.compat.supportsThinkingDisplayUpdates) ||
		(requestedDisplay === "titles" && !model.compat.supportsThinkingDisplayTitles)
			? "summarized"
			: requestedDisplay;
	const disabledThinking = model.compat.disabledThinking;
	if (
		options?.thinkingEnabled === false &&
		disabledThinking !== undefined &&
		!(disabledThinking === "disabled" && effortControlsBlockDisabledThinking(model, messages, records))
	) {
		if (disabledThinking === "between-tools") {
			return { thinking: { type: "between_tools" }, effort: undefined };
		}
		if (disabledThinking === "omit") return { thinking: undefined, effort: undefined };
		if (disabledThinking === "low-effort") return { thinking: undefined, effort: "low" };
		if (disabledThinking === "adaptive") {
			return {
				thinking: { type: "adaptive", ...(model.thinking?.supportsDisplay ? { display } : {}) },
				effort: undefined,
			};
		}
		return { thinking: { type: "disabled" }, effort: undefined };
	}
	if (options?.thinkingEnabled || model.compat.requiresThinkingEnabled) {
		const requested = options?.effort
			? usesAdaptiveThinkingTagOnly(model)
				? "adaptive"
				: options.effort
			: options?.reasoning
				? mapEffortToAnthropicAdaptiveEffort(model, options.reasoning)
				: undefined;
		const effort = requested && requested !== "adaptive" ? requested : undefined;
		if (!usesBudgetThinking(model)) {
			// Opt into summarized reasoning only where the model accepts `display`.
			return {
				thinking: { type: "adaptive", ...(model.thinking?.supportsDisplay ? { display } : {}) },
				effort,
			};
		}
		return {
			thinking: {
				type: "enabled",
				budget_tokens: options?.thinkingBudgetTokens || 1024,
				// Budget thinking accepts `display` unless a host declares it unsupported.
				...(model.thinking?.supportsDisplay === false ? {} : { display }),
			},
			effort: model.thinking?.mode === "anthropic-budget-effort" ? effort : undefined,
		};
	}
	if (options?.thinkingEnabled === false) {
		// Sonnet 5.5 rejects `disabled`; `between_tools` is its lowest setting and
		// leaves effort alone.
		if (model.compat.supportsBetweenToolsThinking) return { thinking: { type: "between_tools" }, effort: undefined };
		// Adaptive-only models reject `disabled`: omit thinking and pin the lowest
		// effort, so "thinking off" stays cheap instead of failing with a 400.
		if (isAdaptiveOnlyThinking(model)) return { thinking: undefined, effort: "low" };
		return { thinking: { type: "disabled" }, effort: undefined };
	}
	return { thinking: undefined, effort: undefined };
}

/** Property names Claude accepts at the top level of `input_schema`; it does not check nested ones. */
const CLAUDE_PROPERTY_NAME = /^[a-zA-Z0-9_.-]{1,64}$/;

/** Verdicts by parameter schema, so each tool is checked, and its omission logged, once. */
const claudeServesParameters = new WeakMap<object, boolean>();

/** Whether Claude serves `tool`; one parameter name it refuses would fail the whole request. */
function claudeServesTool(tool: Tool): boolean {
	let served = claudeServesParameters.get(tool.parameters);
	if (served === undefined) {
		const { properties } = foldAnthropicRootCombinators(toolWireSchema(tool));
		const refused = Object.keys(properties ?? {}).find(name => !CLAUDE_PROPERTY_NAME.test(name));
		served = refused === undefined;
		claudeServesParameters.set(tool.parameters, served);
		if (!served) logger.warn("Tool left out: Claude refuses its parameter name", { tool: tool.name, refused });
	}
	return served;
}

/**
 * `context` without what Claude refuses ({@link claudeServesTool}). A refused definition in a caller's tool change
 * is ignored: the change refers to the tool as defined before, or goes too when nothing else defines it.
 * A refused superseded definition was never declared, so the live one is.
 */
function withoutRefusedTools(context: Context, model: Model<"anthropic-messages">): Context {
	const served = new Set<string>();
	const refused = new Set<string>();
	const serves = (tool: Tool): boolean => {
		const isServed = claudeServesTool(tool);
		(isServed ? served : refused).add(tool.name);
		return isServed;
	};
	let tools = context.tools?.filter(serves);
	const inactiveTools = context.inactiveTools?.filter(serves);
	// Not `serves`: only some requests declare a superseded definition, so a change cannot rely on it.
	const supersededTools = context.supersededTools?.filter(tool => {
		const isServed = claudeServesTool(tool);
		if (!isServed) refused.add(tool.name);
		return isServed;
	});
	const messages = context.messages.map(message => {
		if (message.role !== "developer" || message.providerPayload?.type !== "anthropicMessage") return message;
		const payload = message.providerPayload;
		if (!payload.toolChanges) return message;
		const toolChanges: AnthropicToolChange[] = [];
		for (const change of payload.toolChanges) {
			const { type, name } = change;
			const isRefused = type === "tool_addition" && change.definition !== undefined && !serves(change.definition);
			if (served.has(name) || !refused.has(name)) toolChanges.push(isRefused ? { type, name } : change);
		}
		return toolChanges.length > 0
			? { ...message, providerPayload: { ...payload, toolChanges } }
			: withoutCallerToolChanges([message], model)[0]!;
	});
	if (refused.size === 0) return context;
	// The API rejects a declaration whose tools are all deferred.
	if (tools?.every(tool => tool.deferLoading)) tools = tools.map(tool => ({ ...tool, deferLoading: undefined }));
	return { ...context, tools: tools ?? [], inactiveTools, supersededTools, messages };
}

function buildParams(
	model: Model<"anthropic-messages">,
	context: Context,
	isOAuthToken: boolean,
	options: AnthropicOptions | undefined,
	buildOptions: AnthropicParamBuildOptions,
): AnthropicBuiltParams {
	const {
		disableStrictTools,
		disableInlineTools,
		useUmansGatewayWebSearch,
		forceDemoteUnsignedThinking,
		supportsEagerToolInputStreaming,
		prefixMismatchBehavior,
		dropAllThinking,
		dropCacheControl = false,
		dropCacheControlOptions = false,
		droppedThinkingBlocks,
		controlRecords,
		fallbacks,
		compactionSupported,
		forceThinkingOff,
		effectiveBaseUrl,
		claudeCodeTurn,
	} = buildOptions;
	// Other hosts of this API set their own name rules, so only Claude models lose the tool.
	if (model.identity.class === "anthropic") context = withoutRefusedTools(context, model);
	const definesInline = toolRedefinition(model) === "any" && !disableInlineTools;
	// What this request may replay, without mutating the shared model: a session-learned unsigned-thinking
	// demotion, and tool definitions only where the endpoint takes them.
	const demotesUnsignedThinking = forceDemoteUnsignedThinking && model.compat.replayUnsignedThinking;
	const dropsDefinitions = !definesInline && model.compat.toolRedefinition !== undefined;
	const effectiveModel =
		demotesUnsignedThinking || dropsDefinitions
			? {
					...model,
					compat: {
						...model.compat,
						...(demotesUnsignedThinking && { replayUnsignedThinking: false }),
						...(dropsDefinitions && { toolRedefinition: undefined }),
					},
				}
			: model;
	const resolvedCacheControl = dropCacheControl
		? undefined
		: getCacheControl(model, options?.cacheRetention, isOAuthToken).cacheControl;
	const cacheControl =
		dropCacheControlOptions && resolvedCacheControl ? { type: resolvedCacheControl.type } : resolvedCacheControl;

	const shouldInjectClaudeCodeInstruction = isOAuthToken && model.compat.injectClaudeCodeInstruction !== false;
	const systemBlocks = buildAnthropicSystemBlocks(context.systemPrompt, {
		includeClaudeCodeInstruction: shouldInjectClaudeCodeInstruction,
		firstUserMessageText: shouldInjectClaudeCodeInstruction
			? extractClaudeCodeFirstWireUserMessageText(context.messages)
			: "",
		claudeCodeTurn,
		cacheControl,
		dropCacheControl,
	});

	// An on-demand compaction request ends inside the conversation: it makes no tool or effort change.
	const compactionRequest = compactionSupported ? options?.anthropicCompaction : undefined;
	const records = controlRecords ?? collectAnthropicControlRecords(context.messages);
	const signedReplay = compactionSupported && contextReplaysAnthropicCompaction(context.messages, model, "signed");
	const compactionReplay: AnthropicCompactionReplay | undefined = compactionSupported
		? { model: effectiveModel, legacy: !compactionRequest && !signedReplay }
		: undefined;
	const compactedDefinitions = compactionReplay
		? compactedToolDefinitions(context.messages, compactionReplay)
		: undefined;
	// Auto-only Anthropic endpoints (e.g. MiniMax) ignore `tool_choice: { type: "none" }`
	// and still invoke attached tools; opt out by omitting both `tools` and `tool_choice`.
	const suppressToolsForNone = options?.toolChoice === "none" && model.compat.supportsNoneToolChoice === false;
	const toolPlan = suppressToolsForNone
		? { tools: undefined, inserts: [], record: undefined }
		: planAnthropicToolControls(
				context,
				records,
				model.compat.supportsMidConversationToolChanges === true,
				definesInline,
				!compactionRequest,
				name =>
					compactedDefinitions?.has(
						encodeAnthropicToolName(name, isOAuthToken, model.compat.escapeBuiltinToolNames),
					) === true,
			);

	// On first-party OAuth the serving credential owns the device identity (rotation-safe).
	const servingAccountId = model.provider === "anthropic" ? options?.oauthIdentity?.accountId : undefined;
	const metadataUserId = resolveAnthropicMetadataUserId(
		rebindAnthropicMetadataUserId(
			readAnthropicMetadataString(options?.metadata, "user_id") ??
				// Kimi's two transports deliberately share the affinity identity.
				(isKimiCodeEndpoint(model) ? getOpenAIPromptCacheKey(options) : undefined),
			isOAuthToken ? servingAccountId : undefined,
		),
		isOAuthToken,
		options?.sessionId,
		readAnthropicMetadataAccountId(options?.metadata) ?? servingAccountId,
	);

	const thinkingPlan =
		!forceThinkingOff && model.reasoning
			? planAnthropicThinking(model, options, context.messages, records)
			: { thinking: undefined, effort: undefined };
	let thinking = thinkingPlan.thinking;
	const outputConfigEffort = thinkingPlan.effort;
	if (prefixMismatchBehavior) {
		if (
			!thinking &&
			model.thinking?.mode === "anthropic-adaptive" &&
			!(options?.thinkingEnabled === false && model.compat.disabledThinking === "omit")
		) {
			thinking = { type: "adaptive" };
		}
		if (thinking?.type === "adaptive" || thinking?.type === "enabled") {
			thinking.block_binding = { prefix_mismatch_behavior: prefixMismatchBehavior };
		}
	}

	// Thinking-history rule (see shouldStripThinkingHistory).
	const stripThinkingHistory =
		model.compat.stripThinkingHistory === true &&
		(thinking?.type === "disabled" || (thinking?.type === "enabled" && shouldStripThinkingHistory(context.messages)));
	if (stripThinkingHistory && thinking?.type === "enabled") thinking = undefined;

	// keep: "all" on every thinking request, or compatible backends strip replayed thinking (#3288).
	const shouldKeepThinkingContext =
		!options?.client &&
		model.compat.supportsContextManagement !== false &&
		!isVertexRawPredictUrl(effectiveBaseUrl) &&
		(thinking?.type === "adaptive" || thinking?.type === "enabled");
	// A new on-demand compaction request carries no context_management; persisted
	// encrypted threshold blocks alone need the legacy replay edit.
	const legacyReplay =
		compactionSupported && !signedReplay && contextReplaysAnthropicCompaction(context.messages, model, "legacy");
	const contextManagementEdits: NonNullable<MessageCreateParams["context_management"]>["edits"] = [];
	if (!compactionRequest && shouldKeepThinkingContext) {
		contextManagementEdits.push({ type: "clear_thinking_20251015", keep: "all" });
	}
	if (legacyReplay && !compactionRequest) contextManagementEdits.push(buildAnthropicCompactionReplayEdit(model));
	// `minimizeEffort` lowers only an effort a per-message control can carry.
	const lowestEffort = options?.minimizeEffort ? minimumSupportedEffort(model) : undefined;
	const minimizedEffort =
		outputConfigEffort !== undefined &&
		lowestEffort !== undefined &&
		model.compat.supportsPerMessageEffort === true &&
		records.some(record => record.controls.effort)
			? mapEffortToAnthropicAdaptiveEffort(model, lowestEffort)
			: undefined;
	const effortPlan = planAnthropicEffortControls(
		minimizedEffort && minimizedEffort !== "adaptive" ? minimizedEffort : outputConfigEffort,
		context.messages,
		records,
		model.compat.supportsPerMessageEffort === true,
		compactionReplay,
		!compactionRequest,
	);
	// `between_tools` is refused at `xhigh`/`max`, which may be in force from earlier turns.
	if (thinking?.type === "between_tools" && (effortPlan.topLevel === "xhigh" || effortPlan.topLevel === "max")) {
		thinking = undefined;
	}
	const conversion: AnthropicConversionOptions = {
		serverSideFallbackEnabled: !!fallbacks?.length,
		replayCompaction: compactionSupported,
		replayLegacyCompaction: compactionReplay?.legacy,
		dropAllThinking: dropAllThinking || stripThinkingHistory,
		thinkingEnabled: thinking?.type === "adaptive" || thinking?.type === "enabled",
		droppedThinkingBlocks,
		omitDemotedReasoning: options?.omitDemotedReasoning,
		credentialId: options?.credentialId,
		omitToolChanges: suppressToolsForNone,
		compactionRequest,
	};
	const { messages: wireMessages, demotedReasoningBlocks } = encodeAnthropicMessages(
		insertAnthropicControlMarkers(context.messages, [...toolPlan.inserts, ...effortPlan.inserts]),
		effectiveModel,
		isOAuthToken,
		conversion,
	);

	if (!suppressToolsForNone && !definesInline) {
		toolPlan.tools = declareCallerDefinitions(toolPlan.tools, context.messages);
	}
	if (toolPlan.tools?.length && !model.compat.supportsMidConversationToolChanges) {
		toolPlan.tools = foldCallerToolChanges(
			toolPlan.tools,
			context.messages,
			experimentalBetasDisabled(model),
			wireMessages,
			name =>
				encodeAnthropicToolName(name, isOAuthToken, model.compat.escapeBuiltinToolNames, useUmansGatewayWebSearch),
		);
	}
	const tools = suppressToolsForNone
		? undefined
		: toolPlan.tools
			? convertTools(
					toolPlan.tools,
					isOAuthToken,
					disableStrictTools,
					supportsEagerToolInputStreaming,
					model.compat.escapeBuiltinToolNames,
					useUmansGatewayWebSearch,
					model.compat.uncappedStrictSchemas ? ANTHROPIC_UNCAPPED_STRICT_LIMITS : ANTHROPIC_STRICT_LIMITS,
				)
			: isOAuthToken
				? []
				: undefined;
	applyHeadCaching(systemBlocks, tools, cacheControl);
	const requestControls: AnthropicRequestControls | undefined =
		toolPlan.record || effortPlan.record
			? {
					messageIndex: context.messages.length,
					...(toolPlan.record && { tools: toolPlan.record }),
					...(effortPlan.record && { effort: effortPlan.record }),
				}
			: undefined;

	const outputConfig: AnthropicOutputConfig = {};
	if (effortPlan.topLevel && model.compat.supportsOutputEffort) outputConfig.effort = effortPlan.topLevel;
	if (options?.taskBudget) {
		const { remaining: _remaining, ...withoutRemaining } = options.taskBudget;
		outputConfig.task_budget = compactionRequest || signedReplay ? withoutRemaining : options.taskBudget;
	}
	// OAuth and API-key requests alike get the full model ceiling.
	const maxOutputTokens = anthropicOutputLimit(model);

	// A caller-owned client's URL routes body betas; otherwise the effective URL.
	const requestUrl =
		(options?.client !== undefined ? injectedClientBaseUrl(options.client) : undefined) ?? effectiveBaseUrl;
	// Vertex rawPredict carries control, on-demand and legacy replay betas in the body.
	const bodyBetas: string[] = [];
	if (isVertexRawPredictUrl(requestUrl)) {
		bodyBetas.push(...resolveAnthropicControlBetas(model));
		if ((compactionRequest || signedReplay) && !bodyBetas.includes(COMPACTION_BETA)) bodyBetas.push(COMPACTION_BETA);
		if (legacyReplay && !compactionRequest && !bodyBetas.includes(LEGACY_COMPACTION_BETA)) {
			bodyBetas.push(LEGACY_COMPACTION_BETA);
		}
	}

	// Only the first-party API accepts `diagnostics`; strict gateways reject unknown body fields (#21756).
	const diagnostics = claudeCodeTurn && isOfficialAnthropicApiUrl(requestUrl) && claudeCodeDiagnostics(claudeCodeTurn);
	// Canonical field order: model → messages → system → tools → metadata → max_tokens →
	// thinking → context_management/compaction → output_config → diagnostics → stream.
	const params: MessageCreateParamsStreaming = {
		model: options?.requestModelId ?? model.requestModelId ?? model.id,
		messages: wireMessages,
		...(systemBlocks && { system: systemBlocks }),
		...(tools !== undefined && { tools }),
		...(metadataUserId && { metadata: { user_id: metadataUserId } }),
		max_tokens: Math.min(maxOutputTokens, options?.maxTokens ?? maxOutputTokens),
		...(thinking && { thinking }),
		...(contextManagementEdits.length > 0 && { context_management: { edits: contextManagementEdits } }),
		...(compactionRequest && {
			compaction: {
				type: "summarize",
				...(compactionRequest.instructions ? { instructions: compactionRequest.instructions } : {}),
			},
		}),
		...(Object.keys(outputConfig).length > 0 && { output_config: outputConfig }),
		...(fallbacks?.length ? { fallbacks } : {}),
		...(bodyBetas.length > 0 ? { anthropic_beta: bodyBetas } : {}),
		...(diagnostics && { diagnostics }),
		stream: true,
	};

	// Opus 4.7+ and Fable/Mythos 5 reject non-default sampling parameters, and API
	// version 2026-10-21 rejects them on every model.
	const thinkingType = params.thinking?.type;
	if (
		model.compat.supportsSamplingParams &&
		anthropicApiVersionAcceptsSamplingParams(resolveAnthropicApiVersion(requestUrl)) &&
		(thinkingType === undefined || thinkingType === "disabled")
	) {
		if (options?.temperature !== undefined) params.temperature = options.temperature;
		if (options?.topP !== undefined) params.top_p = options.topP;
		if (options?.topK !== undefined) params.top_k = options.topK;
	}
	const stopSequences = options?.stopSequences;
	if (!compactionRequest && stopSequences?.length) {
		if (stopSequences.length > ANTHROPIC_STOP_SEQUENCES_MAX && !warnedStopSequencesTrim) {
			warnedStopSequencesTrim = true;
			logger.warn("anthropic: stop_sequences exceeds 4; extra entries dropped", {
				received: stopSequences.length,
				kept: ANTHROPIC_STOP_SEQUENCES_MAX,
			});
		}
		params.stop_sequences =
			stopSequences.length > ANTHROPIC_STOP_SEQUENCES_MAX
				? stopSequences.slice(0, ANTHROPIC_STOP_SEQUENCES_MAX)
				: stopSequences;
	}
	if (anthropicSendsFastMode(model.provider, model.compat, options?.serviceTier)) params.speed = "fast";

	// `tool_choice` without tools is a 400: refused tools and the caller's removals can leave none.
	const leftWithoutTools = toolPlan.tools?.length === 0 && !wireMessages.some(definesToolInline);
	const toolChoice = suppressToolsForNone || leftWithoutTools ? undefined : options?.toolChoice;
	if (toolChoice) {
		if (typeof toolChoice === "string") {
			params.tool_choice = { type: toolChoice };
		} else if (toolChoice.name) {
			params.tool_choice = {
				...toolChoice,
				name: encodeAnthropicToolName(
					toolChoice.name,
					isOAuthToken,
					model.compat.escapeBuiltinToolNames,
					useUmansGatewayWebSearch,
				),
			};
		}
		// Models that reject forced tool use (Fable/Mythos 5), and compaction
		// requests, downgrade to auto; the tool stays available.
		const choiceType = params.tool_choice?.type;
		if (
			(choiceType === "any" || choiceType === "tool") &&
			(compactionRequest || !model.compat.supportsForcedToolChoice)
		) {
			params.tool_choice = { type: "auto" };
		}
	}

	disableThinkingIfToolChoiceForced(params, model);
	ensureMaxTokensForThinking(params, maxOutputTokens);
	applyPromptCaching(params, cacheControl);

	return {
		params,
		requestControls,
		demotedReasoningBlocks,
		replayResponse: message =>
			convertAnthropicMessages([message], effectiveModel, isOAuthToken, conversion).find(
				param => param.role === "assistant",
			),
	};
}

/** Route Bedrock's on-demand compaction through this stream consumer, keeping source identity and pricing. */
export function streamBedrockAnthropicCompaction(
	sourceModel: Model<"bedrock-converse-stream">,
	context: Context,
	options: AnthropicOptions,
	prepareRequest: (
		params: MessageCreateParamsStreaming,
		betas: readonly string[],
	) => Promise<{ payload: unknown; rawRequestDump: RawHttpRequestDump }>,
	createClient: (getPayload: () => unknown) => AnthropicMessagesClientLike,
	prepareOptions: (options: AnthropicOptions) => AnthropicOptions,
	forceThinkingOffFields?: Record<string, unknown>,
): AssistantMessageEventStream {
	// Project the Converse model onto Anthropic Messages so the shared encoder resolves canonical wire compat.
	const {
		compat: _bedrockCompat,
		compatConfig: _bedrockCompatConfig,
		identity: _bedrockIdentity,
		remoteCompaction: _bedrockRemoteCompaction,
		...sharedSpec
	} = sourceModel;
	const spec: ModelSpec<"anthropic-messages"> = { ...sharedSpec, api: "anthropic-messages" };
	const anthropicModel = withoutDisabledExperimentalBetas(buildModel(spec));
	const forceThinkingOff = options.reasoning === undefined;
	const prefixMismatchBehavior =
		!forceThinkingOff && anthropicModel.thinking?.prefixBinding && sourceModel.compat.supportsThinkingBindingControls
			? (options.anthropicPrefixMismatchBehavior ?? "drop_block")
			: undefined;
	const compactionOptions = { ...options };
	delete compactionOptions.toolChoice;
	delete compactionOptions.fallbacks;
	return streamAnthropicOnce(anthropicModel, context, compactionOptions, {
		sourceModel,
		forceThinkingOff,
		forceThinkingOffFields,
		prefixMismatchBehavior,
		prepareOptions,
		prepareRequest,
		createClient,
	});
}

const EMPTY_ERROR_TOOL_RESULT_TEXT = "Tool failed with no output.";

function buildToolResultBlock(
	model: Model<"anthropic-messages">,
	msg: ToolResultMessage,
	hoistedImages: ContentBlockParam[],
): ContentBlockParam {
	let content = convertContentBlocks(msg.content, { supportsImages: model.input.includes("image") });
	// Anthropic rejects images inside error tool results: keep the text and hoist
	// the images after the message's tool_result run.
	if (msg.isError && typeof content !== "string" && content.some(block => block.type === "image")) {
		for (const block of content) {
			if (block.type === "image") hoistedImages.push(block);
		}
		content = content.filter(block => block.type === "text");
	}
	// Strict compatible endpoints (Z.AI GLM: 400 code 1213) reject an empty array; "" works everywhere.
	if (Array.isArray(content) && content.length === 0) content = "";
	if (msg.isError && typeof content === "string" && content.trim().length === 0)
		content = EMPTY_ERROR_TOOL_RESULT_TEXT;
	const block: ContentBlockParam = {
		type: "tool_result",
		tool_use_id: msg.toolCallId,
		content,
		is_error: msg.isError,
	};
	// Z.AI workaround (issue #814): include `id` aliased to `tool_use_id`.
	if (model.compat.requiresToolResultId) (block as unknown as Record<string, unknown>).id = msg.toolCallId;
	return block;
}

/** A single Anthropic conversation turn, including the mid-conversation `system` role. */
export type AnthropicMessageParam = MessageParam;

/** Recursively replace lone surrogates in strings; returns the input when nothing changed. */
function toWellFormedDeep(value: unknown): unknown {
	if (typeof value === "string") return value.toWellFormed();
	if (Array.isArray(value)) {
		let next: unknown[] | undefined;
		for (let i = 0; i < value.length; i++) {
			const entry = value[i];
			const sanitized = toWellFormedDeep(entry);
			if (sanitized !== entry) (next ??= value.slice())[i] = sanitized;
		}
		return next ?? value;
	}
	if (isRecord(value)) {
		let next: Record<string, unknown> | undefined;
		for (const key in value) {
			if (!Object.hasOwn(value, key)) continue;
			// The compaction signature covers this opaque list; don't sanitize any nested values.
			if (key === "tool_changes" && value.type === "compaction") continue;
			const entry = value[key];
			const sanitized = toWellFormedDeep(entry);
			if (sanitized !== entry) (next ??= { ...value })[key] = sanitized;
		}
		return next ?? value;
	}
	return value;
}

/** Collapse a fallback turn without its marker: keep only the last reasoning segment. */
function collapseFallbackSegments(content: AssistantMessage["content"]): AssistantMessage["content"] {
	let segments = 0;
	let reasoningSegment = 0;
	for (const block of content) {
		if (block.type === "fallback") segments++;
		else if (block.type === "thinking" || block.type === "redactedThinking") reasoningSegment = segments;
	}
	if (segments === 0) return content;
	const collapsed: AssistantMessage["content"] = [];
	let segment = 0;
	for (const block of content) {
		if (block.type === "fallback") {
			segment++;
			continue;
		}
		if ((block.type === "thinking" || block.type === "redactedThinking") && segment !== reasoningSegment) continue;
		collapsed.push(block);
	}
	return collapsed;
}

/**
 * `messages` without the tool changes a caller wrote on them, for a request that sends none. A message left with
 * nothing to send loses its whole payload, so it is dropped like any other empty turn instead of going out as an
 * empty `system` one.
 */
function withoutCallerToolChanges(messages: Message[], model: Model<"anthropic-messages">): Message[] {
	let result: Message[] | undefined;
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i];
		if (message.role !== "developer" || message.providerPayload?.type !== "anthropicMessage") continue;
		const payload = message.providerPayload;
		if (!payload.toolChanges) continue;
		const bare = { ...message, providerPayload: undefined };
		const sendsEffort = payload.effort !== undefined && model.compat.supportsPerMessageEffort === true;
		result ??= messages.slice();
		result[i] =
			sendsEffort || isReplayTurnBoundary(bare)
				? { ...message, providerPayload: { ...payload, toolChanges: undefined } }
				: bare;
	}
	return result ?? messages;
}

/** History serialization choices {@link convertAnthropicMessages} applies to a request. */
export type AnthropicConversionOptions = {
	/** Drop foreign reasoning that would otherwise replay as text on an unclassified endpoint. */
	omitDemotedReasoning?: boolean;
	serverSideFallbackEnabled?: boolean;
	replayCompaction?: boolean;
	replayLegacyCompaction?: boolean;
	dropAllThinking?: boolean;
	thinkingEnabled?: boolean;
	droppedThinkingBlocks?: ReadonlySet<string>;
	/** Suppress mid-conversation tool-change blocks when `tools` are intentionally omitted (e.g. auto-only `toolChoice: "none"`). */
	omitToolChanges?: boolean;
	credentialId?: number;
	/** On-demand compaction request: it ends inside the conversation, so it gets nothing live requests lack there. */
	compactionRequest?: AnthropicCompactionRequest;
};

/** Serialize omp {@link Message}s to Anthropic wire messages. */
export function convertAnthropicMessages(
	messages: Message[],
	model: Model<"anthropic-messages">,
	isOAuthToken: boolean,
	opts?: AnthropicConversionOptions,
): AnthropicMessageParam[] {
	return encodeAnthropicMessages(messages, model, isOAuthToken, opts).messages;
}

/** {@link convertAnthropicMessages}, also counting the other models' reasoning blocks it replayed as text. */
function encodeAnthropicMessages(
	messages: Message[],
	model: Model<"anthropic-messages">,
	isOAuthToken: boolean,
	opts?: AnthropicConversionOptions,
): { messages: AnthropicMessageParam[]; demotedReasoningBlocks: number } {
	let demotedReasoningBlocks = 0;
	// Params emitted from agent-owned `developer` messages; those whose placement
	// satisfies Anthropic's rules are upgraded to `system` after the main pass.
	const developerParams: Array<{ index: number; payload?: AnthropicMessagePayload }> = [];
	const params: AnthropicMessageParam[] = [];
	// Controls rendered from request-control markers: the repairs below look through them.
	const controlParams = new Set<AnthropicMessageParam>();
	// Metadata queued behind a replayed compaction block waits for the first message after
	// its replay point, so the retained tail replays exactly as sent before.
	let pendingCompactionFiles: AnthropicCompactionFiles[] = [];
	const pushCompactionFiles = (filesText: string): void => {
		if (filesText.trim().length === 0) return;
		// The payload bypassed `transformMessages`, so it takes the same credential redaction here.
		params.push({ role: "user", content: redactSensitiveCredentials(filesText) });
	};
	const flushCompactionFiles = (before: number): void => {
		const due = pendingCompactionFiles.filter(files => files.after < before);
		pendingCompactionFiles = pendingCompactionFiles.filter(files => files.after >= before);
		for (const files of due) pushCompactionFiles(files.text);
	};
	// Summaries without `exactTail` replay their metadata after the first param
	// boundary past the block (clear of an open tool_use turn).
	let legacyCompactionFiles: string | undefined;
	const flushLegacyCompactionFiles = (): void => {
		if (legacyCompactionFiles === undefined) return;
		pushCompactionFiles(legacyCompactionFiles);
		legacyCompactionFiles = undefined;
	};
	const compactionReplay = opts?.replayCompaction
		? { model, legacy: opts.replayLegacyCompaction !== false }
		: undefined;

	const inputMessages =
		opts?.omitToolChanges || !model.compat.supportsMidConversationToolChanges
			? withoutCallerToolChanges(messages, model)
			: messages;
	const transformedMessages = transformMessages(inputMessages, model, id => normalizeToolCallId(id), {
		targetCredentialId: opts?.credentialId,
	});
	// Strict validators (DeepSeek) need thinking on every assistant turn after the last user text.
	// Every thinking-less turn is padded, not just that window: older turns accept the pad, and a
	// position-dependent pad would vanish from already-sent bytes once a new user prompt arrives.
	const padsThinkingPresence =
		opts?.thinkingEnabled === true && !opts.dropAllThinking && model.compat.requiresThinkingPresence === true;
	// The unanswered turn: only there does unsupported media fail the request.
	let unansweredUserIndex = -1;
	if (!opts?.compactionRequest) {
		for (let index = transformedMessages.length - 1; index >= 0; index--) {
			const message = transformedMessages[index];
			if (message.role === "assistant") break;
			if (
				message.role === "user" ||
				(message.role === "developer" && (message.synthetic === true || message.attribution === "user"))
			) {
				unansweredUserIndex = index;
				break;
			}
		}
	}

	for (let i = 0; i < transformedMessages.length; i++) {
		const msg = transformedMessages[i];

		const control = anthropicControlOf(msg);
		if (control) {
			const controlParam: AnthropicMessageParam = {
				role: "system",
				content: anthropicToolChangeBlocks(control.toolChanges, isOAuthToken, model),
				...(control.effort ? { output_config: { effort: control.effort } } : {}),
			};
			controlParams.add(controlParam);
			params.push(controlParam);
			continue;
		}
		if (
			compactionReplay &&
			(msg.role === "user" || msg.role === "developer") &&
			replaysAnthropicCompactionBlock(msg.providerPayload, compactionReplay)
		) {
			const compactionParam: AnthropicMessageParam = {
				role: "assistant",
				content: [compactionBlockParam(msg.providerPayload)],
			};
			copyPerCallContextMessage(compactionParam, msg);
			params.push(compactionParam);
			// The block carries the verbatim summary, so the message text holding the
			// harness file lists is dropped with it: queue the metadata instead.
			const { filesText, retainedFiles, exactTail } = msg.providerPayload;
			if (exactTail) {
				pendingCompactionFiles = [
					...(retainedFiles ?? []),
					...(filesText !== undefined ? [{ text: filesText, after: msg.timestamp }] : []),
				].sort((a, b) => a.after - b.after);
			} else {
				pendingCompactionFiles = [];
				legacyCompactionFiles = filesText;
			}
			continue;
		}
		if (msg.role !== "toolResult") flushCompactionFiles(msg.timestamp);
		if (msg.role === "user" || msg.role === "developer") {
			flushLegacyCompactionFiles();
			const payload =
				msg.role === "developer" && msg.providerPayload?.type === "anthropicMessage"
					? msg.providerPayload
					: undefined;
			const hasProviderControls = hasAnthropicMessageControls(msg);
			let content: string | ContentBlockParam[] =
				typeof msg.content === "string"
					? msg.content
					: convertContentBlocks(msg.content, {
							supportsImages: model.input.includes("image"),
							rejectUnsupportedMedia: i === unansweredUserIndex,
						});
			if (typeof content === "string" ? content.trim().length === 0 : content.length === 0) {
				if (!hasProviderControls) continue;
				content = [];
			} else if (typeof msg.content === "string") {
				content = msg.content.toWellFormed();
			}
			if (payload?.toolChanges) {
				content = [
					...(typeof content === "string" ? [{ type: "text" as const, text: content }] : content),
					...anthropicToolChangeBlocks(payload.toolChanges, isOAuthToken, model),
				];
			}
			// User-attributed developer turns only borrow the slot: their content is the
			// user's, so it stays `user`. Provider controls only exist on `system`.
			if (msg.role === "developer" && (msg.attribution !== "user" || hasProviderControls)) {
				developerParams.push({ index: params.length, payload });
			}
			const param: AnthropicMessageParam & ConversationalUserCarrier = { role: "user", content };
			// Mark wire `user`s from real conversational turns for prompt-cache
			// decimation (not developer messages, tool results, pads, or agent-authored turns).
			const agentAuthored = msg.synthetic === true || msg.attribution === "agent";
			if (msg.role === "user" && !agentAuthored && !isSyntheticUser(msg)) param[kConversationalUser] = true;
			copyPerCallContextMessage(param, msg);
			params.push(param);
		} else if (msg.role === "assistant") {
			const blocks: ContentBlockParam[] = [];
			// The fallback boundary replays only when the request opted in and targets
			// official Anthropic (the only endpoint that accepts the block).
			const content =
				opts?.serverSideFallbackEnabled && model.compat.officialEndpoint
					? msg.content
					: collapseFallbackSegments(msg.content);
			const hasSignedThinking = content.some(
				block =>
					block.type === "thinking" && !!block.thinkingSignature && block.thinkingSignature.trim().length > 0,
			);
			// A caller that appends the compacting response itself holds the block on
			// the assistant message; it opened that response, so it opens the turn.
			if (compactionReplay && replaysAnthropicCompactionBlock(msg.providerPayload, compactionReplay)) {
				blocks.push(compactionBlockParam(msg.providerPayload));
			}
			for (const block of content) {
				if (block.type === "text") {
					if (block.text.trim().length === 0) continue;
					if (isDemotedThinking(block)) {
						if (opts?.omitDemotedReasoning) continue;
						demotedReasoningBlocks++;
					}
					blocks.push({ type: "text", text: block.text.toWellFormed() });
				} else if (block.type === "thinking") {
					const rawSignature = block.thinkingSignature;
					if (
						opts?.dropAllThinking ||
						(rawSignature && opts?.droppedThinkingBlocks?.has(`thinking:${rawSignature}`))
					) {
						continue;
					}
					if (rawSignature?.trim()) {
						blocks.push({ type: "thinking", thinking: block.thinking, signature: rawSignature });
						continue;
					}
					if (block.thinking.trim().length === 0) continue;
					// Unsigned beside signed thinking is the turn's own reasoning: always text.
					if (!hasSignedThinking && model.compat.replayUnsignedThinking) {
						blocks.push({ type: "thinking", thinking: block.thinking.toWellFormed(), signature: "" });
					} else if (hasSignedThinking || !opts?.omitDemotedReasoning) {
						if (!hasSignedThinking) demotedReasoningBlocks++;
						blocks.push({ type: "text", text: renderDemotedThinking(model.id, block.thinking) });
					}
				} else if (block.type === "redactedThinking") {
					if (opts?.dropAllThinking || opts?.droppedThinkingBlocks?.has(`redacted:${block.data}`)) continue;
					if (block.data.trim().length === 0) continue;
					blocks.push({ type: "redacted_thinking", data: block.data });
				} else if (block.type === "anthropicServerTool") {
					blocks.push(block.block);
				} else if (block.type === "fallback") {
					blocks.push({ type: "fallback", from: block.from, to: block.to });
				} else if (block.type === "toolCall") {
					blocks.push({
						type: "tool_use",
						id: block.id,
						name: encodeAnthropicToolName(block.name, isOAuthToken, model.compat.escapeBuiltinToolNames),
						// The model can emit lone-surrogate escapes in arguments, rejected on
						// replay; identity-preserving, so well-formed input stays byte-identical.
						input: toWellFormedDeep(block.arguments ?? {}),
					});
				}
			}
			// Non-`tool_use` blocks after a `tool_use` are rejected (#544): stable-partition tool_use last.
			const firstToolUse = blocks.findIndex(block => block.type === "tool_use");
			const needsPartition =
				firstToolUse !== -1 &&
				blocks
					.slice(firstToolUse)
					.some(
						block => block.type !== "tool_use" && block.type !== "thinking" && block.type !== "redacted_thinking",
					);
			if (needsPartition) {
				const toolUse = blocks.filter(block => block.type === "tool_use");
				const nonToolUse = blocks.filter(block => block.type !== "tool_use");
				blocks.length = 0;
				blocks.push(...nonToolUse, ...toolUse);
			}
			if (blocks.length === 0) continue;
			// A turn without a `thinking` block (only that type counts) gets a
			// non-blank pad: litellm drops blank ones.
			if (padsThinkingPresence && !blocks.some(block => block.type === "thinking")) {
				blocks.unshift({ type: "thinking", thinking: "(no reasoning was returned for this turn)", signature: "" });
			}
			const assistantParam: AnthropicMessageParam = { role: "assistant", content: blocks };
			copyPerCallContextMessage(assistantParam, msg);
			params.push(assistantParam);
			if (!blocks.some(block => block.type === "tool_use")) flushLegacyCompactionFiles();
		} else if (msg.role === "toolResult") {
			// Consecutive tool results share one user message (needed by z.ai's endpoint).
			const toolResults: ContentBlockParam[] = [];
			// Images stripped out of error tool results, re-attached after the run.
			const hoistedImages: ContentBlockParam[] = [];
			const toolResultParam: AnthropicMessageParam = { role: "user", content: toolResults };
			for (; i < transformedMessages.length && transformedMessages[i].role === "toolResult"; i++) {
				const resultMsg = transformedMessages[i] as ToolResultMessage;
				toolResults.push(buildToolResultBlock(model, resultMsg, hoistedImages));
				copyPerCallContextMessage(toolResultParam, resultMsg);
			}
			i--;
			if (hoistedImages.length > 0) {
				toolResults.push(
					{ type: "text", text: "Attached image(s) from the tool result(s) above:" },
					...hoistedImages,
				);
			}
			params.push(toolResultParam);
			flushLegacyCompactionFiles();
		}
	}

	// Queued compaction metadata lands before the passes below, which place
	// `system` params by their neighbours.
	if (opts?.compactionRequest) {
		// Metadata due before `filesDueBefore` ends the summarized range; the rest
		// replays with the retained tail, outside this request.
		flushCompactionFiles(opts.compactionRequest.filesDueBefore ?? Number.POSITIVE_INFINITY);
	} else {
		flushCompactionFiles(Number.POSITIVE_INFINITY);
		flushLegacyCompactionFiles();
	}

	// Upgrade developer params to `system` where placement allows: after `user`, last or before `assistant`.
	const skipControls = (index: number, step: 1 | -1): number => {
		let next = index + step;
		while (next >= 0 && next < params.length && controlParams.has(params[next])) next += step;
		return next;
	};
	if (developerParams.length > 0) {
		for (const developer of developerParams.toReversed()) {
			// Tool-change blocks only exist on `system`: an endpoint that takes them takes that role too.
			const hasToolChanges = (developer.payload?.toolChanges?.length ?? 0) > 0;
			if (!hasToolChanges && !model.compat.supportsMidConversationSystem) continue;
			const idx = developer.index;
			const followsUser = params[skipControls(idx, -1)]?.role === "user";
			const nextIndex = skipControls(idx, 1);
			const lastOrBeforeAssistant = nextIndex >= params.length || params[nextIndex]?.role === "assistant";
			const content = params[idx].content;
			const systemCompatible =
				typeof content === "string" ||
				content.every(
					block => block.type === "text" || block.type === "tool_addition" || block.type === "tool_removal",
				);
			const effortOnly = developer.payload?.effort !== undefined && Array.isArray(content) && content.length === 0;
			if (!((followsUser && lastOrBeforeAssistant && systemCompatible) || effortOnly)) continue;

			const turnScoped = developer.payload?.clearAt === "next_user_message" && model.compat.supportsTurnScopedSystem;
			const hasEffort = developer.payload?.effort !== undefined && model.compat.supportsPerMessageEffort;
			const effortConfig = hasEffort ? { output_config: { effort: developer.payload?.effort } } : {};
			if (turnScoped && (hasEffort || hasToolChanges)) {
				const blocks =
					typeof content === "string"
						? content.trim().length > 0
							? [{ type: "text" as const, text: content }]
							: []
						: content;
				const scopedContent = blocks.filter(block => block.type === "text");
				if (scopedContent.length > 0) {
					params[idx] = { ...params[idx], role: "system", content: scopedContent, clear_at: "next_user_message" };
					const controlParam: AnthropicMessageParam = {
						role: "system",
						content: blocks.filter(block => block.type !== "text"),
						...effortConfig,
					};
					copyPerCallContextMessage(controlParam, params[idx]);
					params.splice(idx + 1, 0, controlParam);
					continue;
				}
			}
			params[idx] = {
				...params[idx],
				role: "system",
				content,
				...(turnScoped && !hasEffort && !hasToolChanges ? { clear_at: "next_user_message" } : {}),
				...effortConfig,
			};
		}
	}
	// A replayed compaction block opens the response it was produced in: when the
	// retained tail begins with an assistant turn, it belongs at that turn's head.
	for (let i = params.length - 2; i >= 0; i--) {
		const current = params[i];
		const next = params[i + 1];
		if (
			current.role !== "assistant" ||
			next?.role !== "assistant" ||
			typeof current.content === "string" ||
			current.content.length !== 1 ||
			current.content[0]?.type !== "compaction" ||
			typeof next.content === "string"
		) {
			continue;
		}
		params.splice(i, 2, { ...next, content: [current.content[0], ...next.content] });
	}
	// Dropped empty user/developer turns can leave two assistants adjacent, which
	// the API rejects: insert the neutral nudge right after the earlier one.
	for (let i = params.length - 1; i > 0; i--) {
		if (params[i].role !== "assistant") continue;
		const previous = skipControls(i, -1);
		if (params[previous]?.role !== "assistant") continue;
		params.splice(previous + 1, 0, { role: "user", content: "Continue." });
		i = previous + 1;
	}
	// A tool-change control must precede an `assistant` turn or end the request: move it to the next one.
	for (let i = 0; i < params.length; i++) {
		const control = params[i];
		if (!controlParams.has(control) || control.content.length === 0) continue;
		const next = skipControls(i, 1);
		if (params[next]?.role !== "user") continue;
		let slot = next;
		while (slot < params.length && params[slot].role !== "assistant") slot++;
		// Controls already waiting for that turn came from later requests.
		while (controlParams.has(params[slot - 1])) slot--;
		params.splice(slot, 0, control);
		params.splice(i, 1);
		i--;
	}
	if (opts?.compactionRequest) return { messages: params, demotedReasoningBlocks };
	const last = skipControls(params.length, -1);
	if (params[last]?.role === "assistant") params.splice(last + 1, 0, { role: "user", content: "Continue." });
	return { messages: params, demotedReasoningBlocks };
}

/** Keyword whitelist for tool `input_schema` nodes (the SDK's `transform_schema`); `Set` for arbitrary keys. */
const ANTHROPIC_TOOL_SCHEMA_UNIVERSAL_KEEP = new Set([
	"$ref",
	"$defs",
	"$schema",
	"definitions",
	"type",
	"anyOf",
	"allOf",
	"enum",
	"const",
	"description",
	"title",
	"default",
	"nullable",
]);
/** Extra keys kept per scalar type; `minItems` only when 0 or 1, `format` only when supported. */
const ANTHROPIC_TOOL_SCHEMA_TYPE_KEEP: Record<string, Set<string>> = {
	object: new Set(["properties", "required", "additionalProperties"]),
	array: new Set(["items", "prefixItems", "minItems"]),
	string: new Set(["format"]),
};
/** String `format` values Anthropic accepts (`SupportedStringFormats` in the SDK). */
const ANTHROPIC_TOOL_SCHEMA_STRING_FORMATS = new Set([
	"date-time",
	"time",
	"date",
	"duration",
	"email",
	"hostname",
	"uri",
	"ipv4",
	"ipv6",
	"uuid",
]);
// Not `bash`: strict decoding fixes property order, dropping optional keys declared earlier.
const ANTHROPIC_STRICT_TOOL_ALLOWLIST = new Set(["python", "edit", "find", "yield"]);
/** Per-request limits across all strict tool schemas. */
type AnthropicStrictLimits = { tools: number; optionalParameters: number; unionParameters: number };
/** Claude 5.5 and earlier. */
const ANTHROPIC_STRICT_LIMITS: AnthropicStrictLimits = { tools: 20, optionalParameters: 24, unionParameters: 16 };
/** Later models (`compat.uncappedStrictSchemas`) limit only the tool count. */
const ANTHROPIC_UNCAPPED_STRICT_LIMITS: AnthropicStrictLimits = {
	tools: 256,
	optionalParameters: Number.POSITIVE_INFINITY,
	unionParameters: Number.POSITIVE_INFINITY,
};
// Buffered input (`eager_input_streaming: false`): eager `yield` input arrived as invalid JSON.
const ANTHROPIC_BUFFERED_INPUT_TOOLS = new Set(["yield"]);
const SCHEMA_DEFS_KEYS = ["$defs", "definitions"] as const;

/** Whether a schema node is an object node (not an array; arrays reject object-only keys and vice versa). */
function isJsonSchemaObjectNode(schema: Record<string, unknown>): boolean {
	const t = schema.type;
	const isArray =
		t === "array" ||
		(Array.isArray(t) && t.includes("array") && !t.includes("object")) ||
		schema.items !== undefined ||
		Array.isArray(schema.prefixItems);
	if (isArray) return false;
	return t === "object" || (Array.isArray(t) && t.includes("object")) || isRecord(schema.properties);
}

/** The principal scalar type of a node: its `type` (first non-null), else inferred. */
function pickAnthropicEffectiveScalarType(schema: Record<string, unknown>): string | undefined {
	const type = schema.type;
	const explicit = typeof type === "string" ? type : stringEntries(type).find(entry => entry !== "null");
	if (explicit) return explicit;
	if (isRecord(schema.properties)) return "object";
	if (schema.items !== undefined || Array.isArray(schema.prefixItems)) return "array";
	return undefined;
}

/** A copy of `record` with `fn` applied to every own value. */
function mapSchemaRecord(record: Record<string, unknown>, fn: (value: unknown) => unknown): Record<string, unknown> {
	const result: Record<string, unknown> = {};
	for (const key in record) {
		if (Object.hasOwn(record, key)) result[key] = fn(record[key]);
	}
	return result;
}

/** Normalize a schema node with the whitelist; explicit open maps are kept (strict demotes them). */
function normalizeAnthropicToolSchemaNode(
	schema: unknown,
	cache: WeakMap<Record<string, unknown>, Record<string, unknown>>,
	isRoot = false,
): unknown {
	if (Array.isArray(schema)) return schema.map(entry => normalizeAnthropicToolSchemaNode(entry, cache));
	if (!isRecord(schema)) return schema;
	const existing = cache.get(schema);
	if (existing !== undefined) return existing;
	const result: Record<string, unknown> = {};
	cache.set(schema, result);

	const scalarType = pickAnthropicEffectiveScalarType(schema);
	const perTypeKeep =
		scalarType !== undefined && Object.hasOwn(ANTHROPIC_TOOL_SCHEMA_TYPE_KEEP, scalarType)
			? ANTHROPIC_TOOL_SCHEMA_TYPE_KEEP[scalarType]
			: undefined;
	const spill: Array<[string, unknown]> = [];
	for (const key in schema) {
		if (!Object.hasOwn(schema, key)) continue;
		const value = schema[key];
		const isRootCombinator = isRoot && COMBINATOR_KEYS.includes(key as (typeof COMBINATOR_KEYS)[number]);
		if (!isRootCombinator && (ANTHROPIC_TOOL_SCHEMA_UNIVERSAL_KEEP.has(key) || perTypeKeep?.has(key))) {
			result[key] = value;
		} else {
			spill.push([key, value]);
		}
	}
	if (scalarType === "string" && typeof result.format === "string") {
		if (!ANTHROPIC_TOOL_SCHEMA_STRING_FORMATS.has(result.format)) {
			spill.push(["format", result.format]);
			delete result.format;
		}
	}
	if (scalarType === "array" && result.minItems !== undefined && result.minItems !== 0 && result.minItems !== 1) {
		spill.push(["minItems", result.minItems]);
		delete result.minItems;
	}
	if (scalarType === "object" && result.additionalProperties === undefined) result.additionalProperties = false;

	const normalize = (value: unknown) => normalizeAnthropicToolSchemaNode(value, cache);
	if (isRecord(result.properties)) result.properties = mapSchemaRecord(result.properties, normalize);
	if (isRecord(result.additionalProperties)) {
		const normalized = normalize(result.additionalProperties);
		result.additionalProperties = isRecord(normalized) && Object.keys(normalized).length === 0 ? true : normalized;
	}
	if (Array.isArray(result.items) || isRecord(result.items)) result.items = normalize(result.items);
	if (Array.isArray(result.prefixItems)) result.prefixItems = normalize(result.prefixItems);
	for (const key of COMBINATOR_KEYS) {
		if (Array.isArray(result[key])) result[key] = normalize(result[key]);
	}
	for (const defsKey of SCHEMA_DEFS_KEYS) {
		const definitions = result[defsKey];
		if (isRecord(definitions)) result[defsKey] = mapSchemaRecord(definitions, normalize);
	}
	spillToDescription(result, spill);
	return result;
}

function stringEntries(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/** Whether a root combinator variant can merge into the root object (`allOf` branches may be open). */
function isFoldableAnthropicRootVariant(variant: unknown, conjunctive: boolean): variant is Record<string, unknown> {
	if (!isRecord(variant)) return false;
	const type = pickAnthropicEffectiveScalarType(variant);
	if (type !== undefined && type !== "object") return false;
	if (variant.$ref !== undefined || variant.not !== undefined || variant.if !== undefined) return false;
	if (COMBINATOR_KEYS.some(key => variant[key] !== undefined)) return false;
	return conjunctive || variant.additionalProperties === undefined || variant.additionalProperties === false;
}

/** Fold root combinator object variants into the root, so a root union does not become a closed `{}`. */
function foldAnthropicRootCombinators(schema: Record<string, unknown>): Record<string, unknown> {
	const rootType = pickAnthropicEffectiveScalarType(schema);
	if (rootType !== undefined && rootType !== "object") return schema;
	if (!COMBINATOR_KEYS.some(key => Array.isArray(schema[key]) && schema[key].length > 0)) return schema;

	const properties: Record<string, unknown> = isRecord(schema.properties) ? { ...schema.properties } : {};
	const required = new Set(stringEntries(schema.required));
	let open = false;
	for (const key of COMBINATOR_KEYS) {
		const variants = schema[key];
		if (!Array.isArray(variants) || variants.length === 0) continue;
		const conjunctive = key === "allOf";
		if (!variants.every(variant => isFoldableAnthropicRootVariant(variant, conjunctive))) {
			open = true;
			continue;
		}
		const declared = new Map<string, unknown[]>();
		let shared: Set<string> | undefined;
		for (const variant of variants) {
			if (isRecord(variant.properties)) {
				for (const name in variant.properties) {
					if (!Object.hasOwn(variant.properties, name)) continue;
					const propertySchema = variant.properties[name];
					const declarations = declared.get(name) ?? [];
					if (!declarations.some(entry => Bun.deepEquals(entry, propertySchema)))
						declarations.push(propertySchema);
					declared.set(name, declarations);
				}
			}
			const variantRequired = stringEntries(variant.required);
			if (conjunctive) {
				for (const name of variantRequired) required.add(name);
			} else {
				shared = new Set(shared ? variantRequired.filter(name => shared?.has(name)) : variantRequired);
			}
			if (variant.additionalProperties !== undefined && variant.additionalProperties !== false) open = true;
		}
		for (const name of shared ?? []) required.add(name);
		// A key the root (or an earlier combinator) already declares keeps that declaration.
		for (const [name, declarations] of declared) {
			if (Object.hasOwn(properties, name)) continue;
			properties[name] =
				declarations.length === 1 ? declarations[0] : { [conjunctive ? "allOf" : "anyOf"]: declarations };
		}
	}

	const folded: Record<string, unknown> = { ...schema };
	if (Object.keys(properties).length > 0 || isRecord(schema.properties)) folded.properties = properties;
	if (required.size > 0) folded.required = [...required];
	if (open && folded.additionalProperties === undefined && isRecord(folded.properties)) {
		folded.additionalProperties = true;
	}
	return folded;
}

/** Normalize a tool parameter schema into an Anthropic `input_schema`. */
export function normalizeAnthropicToolSchema(schema: unknown): unknown {
	const root = isRecord(schema) ? foldAnthropicRootCombinators(schema) : schema;
	return normalizeAnthropicToolSchemaNode(root, new WeakMap(), true);
}

type AnthropicStrictBudget = {
	optionalRemaining: number;
	unionRemaining: number;
	optionalCount: number;
	unionCount: number;
};

type AnthropicStrictSchemaResult = {
	schema: Record<string, unknown>;
	optionalCount: number;
	unionCount: number;
};

const ANTHROPIC_SCHEMA_DEFINING_KEYWORDS = [
	"type",
	"properties",
	"additionalProperties",
	"items",
	"prefixItems",
	"enum",
	"const",
	"$ref",
	...COMBINATOR_KEYS,
	...SCHEMA_DEFS_KEYS,
];

/** Spend one strict union slot; false when the budget is exhausted. */
function takeAnthropicStrictUnion(budget: AnthropicStrictBudget): boolean {
	if (budget.unionRemaining <= 0) return false;
	budget.unionRemaining--;
	budget.unionCount++;
	return true;
}

function makeAnthropicNullableSchema(schema: unknown, budget: AnthropicStrictBudget): unknown | undefined {
	if (isRecord(schema)) {
		const hasNull =
			(Array.isArray(schema.type) && schema.type.includes("null")) ||
			(Array.isArray(schema.anyOf) && schema.anyOf.some(variant => isRecord(variant) && variant.type === "null"));
		if (hasNull) return schema;
		if (Array.isArray(schema.anyOf)) return { ...schema, anyOf: [...schema.anyOf, { type: "null" }] };
		if (Array.isArray(schema.type)) return { ...schema, type: [...schema.type, "null"] };
	}
	return takeAnthropicStrictUnion(budget) ? { anyOf: [schema, { type: "null" }] } : undefined;
}

/** Normalize a node for strict tool use within budget; undefined when strict cannot express it. */
function normalizeAnthropicStrictSchemaNode(
	schema: unknown,
	budget: AnthropicStrictBudget,
	cache: WeakMap<Record<string, unknown>, AnthropicStrictSchemaResult | null>,
): unknown | undefined {
	if (Array.isArray(schema)) {
		const result: unknown[] = [];
		for (const entry of schema) {
			const normalized = normalizeAnthropicStrictSchemaNode(entry, budget, cache);
			if (normalized === undefined) return undefined;
			result.push(normalized);
		}
		return result;
	}
	if (!isRecord(schema)) return schema;

	const cached = cache.get(schema);
	if (cached === null) return undefined;
	if (
		cached !== undefined &&
		cached.optionalCount <= budget.optionalRemaining &&
		cached.unionCount <= budget.unionRemaining
	) {
		// JSON repeats shared nodes; Anthropic charges every serialized occurrence.
		budget.optionalRemaining -= cached.optionalCount;
		budget.optionalCount += cached.optionalCount;
		budget.unionRemaining -= cached.unionCount;
		budget.unionCount += cached.unionCount;
		return cached.schema;
	}
	// Re-normalize an overflowing occurrence so optionals can become nullable-required.
	if (!ANTHROPIC_SCHEMA_DEFINING_KEYWORDS.some(key => schema[key] !== undefined)) return undefined;
	// Strict tool use only supports closed objects; open maps stay on the non-strict plan.
	if (isJsonSchemaObjectNode(schema) && schema.additionalProperties !== false) return undefined;

	const result: Record<string, unknown> = { ...schema };
	const optionalCountBefore = budget.optionalCount;
	const unionCountBefore = budget.unionCount;
	// An unfinished entry denotes a cycle, not a reusable serialized subtree.
	cache.set(schema, null);
	if ((Array.isArray(result.type) || Array.isArray(result.anyOf)) && !takeAnthropicStrictUnion(budget)) {
		return undefined;
	}
	const normalize = (value: unknown) => normalizeAnthropicStrictSchemaNode(value, budget, cache);

	if (isRecord(result.properties)) {
		const originalRequired = new Set(stringEntries(result.required));
		const properties: Record<string, unknown> = {};
		const required: string[] = [];
		for (const propertyName in result.properties) {
			if (!Object.hasOwn(result.properties, propertyName)) continue;
			const normalizedProperty = normalize(result.properties[propertyName]);
			if (normalizedProperty === undefined) return undefined;
			if (originalRequired.has(propertyName)) {
				properties[propertyName] = normalizedProperty;
				required.push(propertyName);
				continue;
			}
			if (budget.optionalRemaining > 0) {
				budget.optionalRemaining--;
				budget.optionalCount++;
				properties[propertyName] = normalizedProperty;
				continue;
			}
			const nullableProperty = makeAnthropicNullableSchema(normalizedProperty, budget);
			if (nullableProperty === undefined) return undefined;
			properties[propertyName] = nullableProperty;
			required.push(propertyName);
		}
		result.properties = properties;
		result.required = required;
	}
	const nestedKeys = [
		...(Array.isArray(result.items) || isRecord(result.items) ? ["items"] : []),
		...(Array.isArray(result.prefixItems) ? ["prefixItems"] : []),
		...COMBINATOR_KEYS.filter(key => Array.isArray(result[key])),
	];
	for (const key of nestedKeys) {
		const normalized = normalize(result[key]);
		if (normalized === undefined) return undefined;
		result[key] = normalized;
	}
	for (const defsKey of SCHEMA_DEFS_KEYS) {
		const definitions = result[defsKey];
		if (!isRecord(definitions)) continue;
		const normalizedDefinitions: Record<string, unknown> = {};
		for (const name in definitions) {
			if (!Object.hasOwn(definitions, name)) continue;
			const normalized = normalize(definitions[name]);
			if (normalized === undefined) return undefined;
			normalizedDefinitions[name] = normalized;
		}
		result[defsKey] = normalizedDefinitions;
	}

	cache.set(schema, {
		schema: result,
		optionalCount: budget.optionalCount - optionalCountBefore,
		unionCount: budget.unionCount - unionCountBefore,
	});
	return result;
}

/** Keywords outside the strict grammar subset (checked on the raw schema: the normalizer spills them). */
const ANTHROPIC_STRICT_INCOMPATIBLE_KEYWORDS = ["oneOf", "allOf", "$ref", "patternProperties", "propertyNames"];

function hasAnthropicStrictIncompatibleKeyword(schema: unknown, seen = new Set<object>()): boolean {
	if (!Array.isArray(schema) && !isRecord(schema)) return false;
	if (seen.has(schema)) return false;
	seen.add(schema);
	if (Array.isArray(schema)) return schema.some(entry => hasAnthropicStrictIncompatibleKeyword(entry, seen));
	if (ANTHROPIC_STRICT_INCOMPATIBLE_KEYWORDS.some(keyword => schema[keyword] !== undefined)) return true;
	return Object.values(schema).some(entry => hasAnthropicStrictIncompatibleKeyword(entry, seen));
}

function convertTools(
	tools: Tool[],
	isOAuthToken: boolean,
	disableStrictTools: boolean,
	supportsEagerToolInputStreaming: boolean,
	escapeBuiltinToolNames: boolean,
	useUmansGatewayWebSearch: boolean,
	strictLimits: AnthropicStrictLimits,
): AnthropicWireTool[] {
	const plans = tools.map(tool => {
		const jsonSchema = toolWireSchema(tool);
		const inputSchema = normalizeAnthropicToolSchema({
			...jsonSchema,
			type: "object",
			properties: isRecord(jsonSchema.properties) ? jsonSchema.properties : {},
			required: stringEntries(jsonSchema.required),
		}) as Record<string, unknown>;
		return { inputSchema, strict: false };
	});
	// Strict mode for allowlisted tools, within Anthropic's per-request strict budgets.
	if (!NO_STRICT && !disableStrictTools) {
		let strictToolCount = 0;
		const budget = { optionalCount: 0, unionCount: 0 };
		for (let index = 0; index < tools.length && strictToolCount < strictLimits.tools; index++) {
			const tool = tools[index];
			if (
				!ANTHROPIC_STRICT_TOOL_ALLOWLIST.has(tool.name) ||
				tool.strict === false ||
				hasAnthropicStrictIncompatibleKeyword(toolWireSchema(tool))
			) {
				continue;
			}
			const toolBudget: AnthropicStrictBudget = {
				optionalRemaining: strictLimits.optionalParameters - budget.optionalCount,
				unionRemaining: strictLimits.unionParameters - budget.unionCount,
				optionalCount: 0,
				unionCount: 0,
			};
			const strictSchema = normalizeAnthropicStrictSchemaNode(plans[index].inputSchema, toolBudget, new WeakMap());
			if (!isRecord(strictSchema)) continue;
			plans[index] = { inputSchema: strictSchema, strict: true };
			strictToolCount++;
			budget.optionalCount += toolBudget.optionalCount;
			budget.unionCount += toolBudget.unionCount;
		}
	}
	return tools.map((tool, index) => ({
		name: encodeAnthropicToolName(tool.name, isOAuthToken, escapeBuiltinToolNames, useUmansGatewayWebSearch),
		description: tool.description || "",
		input_schema: plans[index].inputSchema as AnthropicToolInputSchema,
		...(supportsEagerToolInputStreaming
			? { eager_input_streaming: !ANTHROPIC_BUFFERED_INPUT_TOOLS.has(tool.name) }
			: {}),
		...(plans[index].strict ? { strict: true } : {}),
		...(tool.deferLoading ? { defer_loading: true } : {}),
	}));
}

const ANTHROPIC_STOP_REASONS: Record<string, StopReason> = {
	end_turn: "stop",
	max_tokens: "length",
	// Generation ran into the context window; the content is valid, just truncated.
	model_context_window_exceeded: "length",
	tool_use: "toolUse",
	refusal: "error",
	// The output never matched a strict schema: nothing in the response may run or be kept.
	schema_enforcement_failed: "error",
	// A pause ends the turn without discarding its partial reply.
	pause_turn: "stop",
	// The server's generation time limit cut the reply: valid content, truncated.
	server_timeout: "length",
	// pause_after_compaction: the summary block is the whole response.
	compaction: "stop",
	stop_sequence: "stop",
	// Content flagged by safety filters (not yet in SDK types).
	sensitive: "error",
};

function mapStopReason(reason: string): StopReason {
	if (Object.hasOwn(ANTHROPIC_STOP_REASONS, reason)) return ANTHROPIC_STOP_REASONS[reason];
	// New stop reasons ship server-side first and arrive after all content
	// streamed: degrade to a normal stop instead of failing the turn.
	reportAnthropicEnvelopeAnomaly(`unhandled stop reason: ${reason}`);
	return "stop";
}
