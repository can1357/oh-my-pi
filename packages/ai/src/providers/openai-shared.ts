import { toClinePassWireModelId } from "@oh-my-pi/pi-catalog/cline-pass-model-id";
import { providerEntry } from "@oh-my-pi/pi-catalog/compat/providers";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { toFirepassWireModelId, toFireworksWireModelId } from "@oh-my-pi/pi-catalog/fireworks-model-id";
import { minimumSupportedEffort } from "@oh-my-pi/pi-catalog/model-thinking";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import type {
	CatalogPolicyInputs,
	OpenAICompat,
	OpenAIReasoningDisableMode,
	OpenAIStreamMarkupHealingPattern,
	OpenRouterRouting,
	ResolvedOpenAICompat,
	ResolvedOpenAIResponsesCompat,
	ResolvedOpenAISharedCompat,
	VercelGatewayRouting,
} from "@oh-my-pi/pi-catalog/types";
import { parseAlibabaTokenPlanCredential } from "@oh-my-pi/pi-catalog/wire/alibaba-token-plan";
import { parseOtariCredential } from "@oh-my-pi/pi-catalog/wire/otari";
import { resolveXiaomiRequestBaseUrl } from "../registry/oauth/xiaomi";
import {
	COREWEAVE_PROJECT_HEADER,
	coreWeaveProjectHeaders,
	hasCoreWeaveProjectHeader,
	removeBlankCoreWeaveProjectHeaders,
} from "@oh-my-pi/pi-catalog/wire/coreweave";
import { parseGitHubCopilotApiKey, resolveCopilotTokenBilling } from "@oh-my-pi/pi-catalog/wire/github-copilot";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { resolveOpenAISamplingParameters } from "@oh-my-pi/pi-catalog/compat/resolve";
import {
	$env,
	classifyJsonPrefix,
	cloneJsonTree,
	extractHttpStatusFromError,
	isRecord,
	logger,
	parseImageMetadata,
	type ServerSentEvent,
	stringifyJson,
	USER_AGENT,
} from "@oh-my-pi/pi-utils";
import { NO_AUTH_SENTINEL } from "../auth-retry";
import * as AIError from "../error";
import { parseToolCallArguments, replayableToolCallArguments } from "../utils/tool-call-arguments";
import {
	type Api,
	type AssistantMessage,
	type AudioContent,
	type CacheRetention,
	type ComputerAction,
	type ComputerToolCallMetadata,
	type Context,
	type ImageContent,
	type Message,
	type MessageAttribution,
	type Model,
	type ProviderInputTransformation,
	type ReasoningSummary,
	OPENAI_MAX_OUTPUT_TOKENS,
	getPremiumServiceTierRequests,
	parseServiceTier,
	type ServiceTier,
	type StopReason,
	type StreamOptions,
	shouldSendServiceTier,
	type TextContent,
	type AssistantMessagePhase,
	type TextSignatureV1,
	type ThinkingContent,
	type Tool,
	type ToolCall,
	type ToolResultMessage,
	type Usage,
	type UserContentBlock,
	type VideoDataContent,
	type VideoReferenceContent,
	type VideoMetadataToolCallMetadata,
	type VideoReadFrameOptions,
	type VideoReadToolCallMetadata,
} from "../types";
import { mergeHeaders } from "./anthropic-headers";
import { resolveCopilotRequestIdentity } from "./github-copilot-headers";
import { applyCopilotUsageFrame } from "./github-copilot-billing";
import { resolveXaiBaseUrl } from "./xai-base-url";

export type { OpenAIPromptCacheOptions } from "../types";

import {
	getOpenAIResponsesHistoryItems,
	getOpenAIResponsesHistoryPayload,
	normalizeResponsesToolCallId,
	normalizeSystemPrompts,
	resolveCacheRetention,
	sanitizeOpenAIResponsesAssistantFallbackItemsForReplay,
	sanitizeOpenAIResponsesAssistantHistoryItemsForReplay,
	sanitizeOpenAIResponsesHistoryItemsForReplay,
	stripUnpairedOpenAIResponsesComputerReasoningIdsForReplay,
	truncateResponseItemId,
} from "../utils";
import {
	clearStreamingPartialJson,
	demotedThinkingSource,
	isCarriedReasoning,
	kStreamingArgumentsDone,
	kStreamingLastParseLen,
	kStreamingPartialJson,
	appendStreamingArguments,
} from "../utils/block-symbols";
import { hasVisibleAssistantContent } from "../utils/empty-completion-retry";
import { rawSseEvent } from "../utils/sse-debug";
import type { AssistantMessageEventStream } from "../utils/event-stream";
import {
	escapeHarmonyControlTokens,
	escapeHarmonyControlTokensInJson,
	isHarmonyDialectModel,
} from "../utils/harmony-leak";
import type { CapturedHttpErrorResponse } from "../utils/http-inspector";
import { getOpenRouterHeaders } from "../utils/openrouter-headers";
import { isReasoningPlaceholder, SYNTHETIC_REASONING_REPLAY_PLACEHOLDER } from "../utils/reasoning-source";
import { isForcedToolChoice } from "../utils/tool-choice";
import {
	buildCopilotDynamicHeaders,
	getCachedCopilotIntegrationId,
	getCopilotIntegrationCacheKey,
	hasCopilotVisionInput,
	resolveGitHubCopilotBaseUrl,
} from "./github-copilot-headers";
import { servedModelFromOpenRouterReasoning } from "./anthropic-signature";
import { getNativeFinishReasonError } from "./native-finish-reason";
import { customToolInput } from "./grammar";
import { isOpenAIRequestValidationError } from "./openai-request-error";
import type { ChatCompletionCreateParamsStreaming } from "./openai-chat-wire";
import { type InputItem, sanitizeCodexCallId } from "./openai-codex/request-transformer";
import type {
	Response as OpenAIResponse,
	ResponseClientVideoReference,
	ResponseComputerToolCall,
	ResponseContentPartAddedEvent,
	ResponseCreateParamsStreaming,
	ResponseCustomToolCall,
	ResponseFunctionToolCall,
	ResponseInput,
	ResponseInputAudio,
	ResponseInputAudioFile,
	ResponseInputAudioFormat,
	ResponseInputAudioURL,
	ResponseInputContent,
	ResponseInputVideo,
	ResponseInputImage,
	ResponseInputItem,
	ResponseInputText,
	ResponseOutputItem,
	ResponseOutputMessage,
	ResponseReasoningItem,
	ResponseStatus,
	ResponseStreamEvent,
	ResponseVideoMetadataCall,
	ResponseVideoReadCall,
} from "./openai-responses-wire";
import {
	applyInferenceHeaders,
	applySessionHeader,
	resolveOpenCodeGoCacheAffinity,
	setHeaderIfAbsent,
} from "./inference-headers";
import { applyStencilSpeedHeader, recordStencilServedTier } from "./stencil-speed";
import { isMalformedToolCallName, isValidToolCallId, transformMessages } from "./transform-messages";
import { isUnresolvedBlobRef, unresolvedBlobPlaceholder, UNRESOLVED_BLOB_IMAGE_PLACEHOLDER } from "../utils/blob-ref";
import {
	joinTextWithMediaPlaceholders,
	NON_AUDIO_PLACEHOLDER,
	NON_VIDEO_PLACEHOLDER,
	NON_VISION_IMAGE_PLACEHOLDER,
	sendsAudioInputOnWire,
	sendsVideoInputOnWire,
	UNSUPPORTED_AUDIO_FORMAT_PLACEHOLDER,
} from "./vision-guard";

export interface OpenAIModelIdentity {
	provider: string;
	id: string;
	identity?: Model["identity"];
	baseUrl?: string;
}

export interface OpenAIStrictToolsScope {
	provider: string;
	baseUrl: string | undefined;
	modelId: string;
}

export interface OpenAIStrictToolsState {
	strictTools: {
		disabledModelScopes: Set<string>;
	};
}

/**
 * The model a request setup may be built from: the transport facts it reads
 * plus every fact the catalog policy cascade reads ({@link CatalogPolicyInputs}).
 * `api` is required — the Go sibling cache-affinity rules are all `on-api`
 * scoped, so a reduced model that omits it used to typecheck and silently
 * leave the family header off. Callers handing a reduced model object must
 * pass the real policy inputs; there is no default, inference, or fallback.
 */
export interface OpenAIRequestSetupModel extends OpenAIModelIdentity, CatalogPolicyInputs {
	headers?: Record<string, string>;
	serviceTiers?: Model["serviceTiers"];
	premiumMultiplier?: number;
	compat?: Pick<ResolvedOpenAISharedCompat, "promptCacheSessionHeader" | "sessionHeader">;
}

/** Cache identity controls shared by OpenAI-family transports. */
export interface OpenAICacheOptions {
	cacheRetention?: CacheRetention;
	sessionId?: string;
	/** Conversation a side request branches from; routing follows it unless caching is off. */
	parentSessionId?: string;
	promptCacheKey?: string;
}

export interface OpenAIRequestSetupOptions {
	apiKey?: string;
	serviceTier?: ServiceTier;
	extraHeaders?: Record<string, string>;
	initiatorOverride?: MessageAttribution;
	messages: Message[];
	defaultBaseUrl?: string;
	prependHeaders?: () => Record<string, string>;
	alibabaCodingPlanAuth?: boolean;
	azureChatCompletions?: {
		apiVersion: string;
		deploymentName: string;
	};
	sessionId?: string;
	promptCacheSessionId?: string;
	/** Session routing headers carry (`resolveCacheAffinitySessionId`; see `applyInferenceHeaders`). */
	affinitySessionId?: string;
	/**
	 * Explicit prompt-cache identity only, never the sessionId fallback:
	 * callers set it from the already-resolved `promptCacheSessionId` when an
	 * explicit `promptCacheKey` was supplied, and leave it unset otherwise.
	 * Feeds the Go sibling cache-affinity header so an ordinary conversation
	 * id (especially one long enough to normalize to a `pc_` hash) can never
	 * flip `x-opencode-session` on opted-in lanes.
	 */
	promptCacheAffinityKey?: string;
}

export interface OpenAIRequestSetup {
	copilotPremiumRequests: number | undefined;
	baseUrl: string | undefined;
	headers: Record<string, string>;
	query: Record<string, string> | undefined;
	requestHeaders: Record<string, string>;
	/** Working-identity cache key for this credential+host; undefined off the Copilot path. */
	copilotCacheKey: string | undefined;
	/**
	 * Build-time cache provenance for the wrapper: the cached value the
	 * outgoing headers were built from, or `null` when the cache was empty at
	 * build. `undefined` off the Copilot path (wrapper rereads at dispatch).
	 */
	copilotCacheSnapshot: string | null | undefined;
}

function normalizeSakanaRequestBaseUrl(baseUrl: string | undefined): string | undefined {
	const value = baseUrl?.trim();
	if (!value) return undefined;
	const normalized = value.replace(/\/+$/, "");
	return normalized.endsWith("/v1") ? normalized : `${normalized}/v1`;
}

function resolveSakanaRequestBaseUrl(): string | undefined {
	return normalizeSakanaRequestBaseUrl($env.SAKANA_BASE_URL) ?? normalizeSakanaRequestBaseUrl($env.FUGU_BASE_URL);
}

function applyCoreWeaveProjectHeader(headers: Record<string, string>): void {
	removeBlankCoreWeaveProjectHeaders(headers);
	if (hasCoreWeaveProjectHeader(headers)) {
		return;
	}
	const projectHeaders = coreWeaveProjectHeaders($env);
	if (projectHeaders) {
		headers[COREWEAVE_PROJECT_HEADER] = projectHeaders[COREWEAVE_PROJECT_HEADER];
	}
}

export function resolveOpenAIRequestSetup(
	model: OpenAIRequestSetupModel,
	options: OpenAIRequestSetupOptions,
): OpenAIRequestSetup {
	let apiKey = options.apiKey;
	if (!apiKey) {
		if (!$env.OPENAI_API_KEY) {
			throw new AIError.MissingApiKeyError(
				undefined,
				"OpenAI API key is required. Set OPENAI_API_KEY environment variable or pass it as an argument.",
			);
		}
		apiKey = $env.OPENAI_API_KEY;
	}
	const rawApiKey = apiKey;
	let headers = mergeHeaders(
		model.headers,
		model.provider === "openrouter" ? getOpenRouterHeaders() : undefined,
		options.extraHeaders,
	);
	if (model.provider === "coreweave") {
		applyCoreWeaveProjectHeader(headers);
	}
	if (options.prependHeaders) {
		headers = { ...options.prependHeaders(), ...headers };
	}

	let copilotPremiumRequests: number | undefined;
	let copilotCacheKey: string | undefined;
	let copilotCacheSnapshot: string | null | undefined;
	let baseUrl = model.baseUrl;
	if (model.provider === "moonshot") {
		// Bundled `moonshot` catalog models hardcode the international endpoint
		// (`api.moonshot.ai`). MOONSHOT_BASE_URL lets users redirect the provider
		// at the China platform (`api.moonshot.cn`), which only accepts China keys
		// and rejects the international host. (#2883)
		const moonshotBaseUrl = $env.MOONSHOT_BASE_URL?.trim();
		if (moonshotBaseUrl) {
			baseUrl = moonshotBaseUrl;
		}
	}
	baseUrl = resolveXiaomiRequestBaseUrl({ provider: model.provider, baseUrl }, rawApiKey);
	if (model.provider === "sakana") {
		const sakanaBaseUrl = resolveSakanaRequestBaseUrl();
		if (sakanaBaseUrl) {
			baseUrl = sakanaBaseUrl;
		}
	}
	if (model.provider === "xai" || model.provider === "xai-oauth") {
		baseUrl = resolveXaiBaseUrl(model.provider, baseUrl, rawApiKey);
	}
	if (model.provider === "github-copilot") {
		const copilotApiKey = parseGitHubCopilotApiKey(rawApiKey);
		apiKey = copilotApiKey.accessToken;
		const copilotBaseUrl = resolveGitHubCopilotBaseUrl(model.baseUrl, rawApiKey) ?? model.baseUrl;
		copilotCacheKey = getCopilotIntegrationCacheKey(rawApiKey, copilotBaseUrl);
		const copilotCached = getCachedCopilotIntegrationId(copilotCacheKey);
		const copilot = buildCopilotDynamicHeaders({
			messages: options.messages,
			hasImages: hasCopilotVisionInput(options.messages),
			premiumMultiplier: model.premiumMultiplier,
			headers,
			initiatorOverride: options.initiatorOverride,
			enterpriseUrl: copilotApiKey.enterpriseUrl,
			integrationId: resolveCopilotRequestIdentity(options.extraHeaders),
			cachedIntegrationId: copilotCached,
			tokenBasedBilling: resolveCopilotTokenBilling(copilotApiKey),
		});
		Object.assign(headers, copilot.headers);
		copilotPremiumRequests = copilot.premiumRequests;
		baseUrl = copilotBaseUrl;
		copilotCacheSnapshot = copilotCached ?? null;
	}

	if (model.provider === "alibaba-token-plan") {
		// Require an explicitly resolved Token Plan credential. The generic
		// `$env.OPENAI_API_KEY` fallback above matches the broad `sk-*` token
		// grammar and would otherwise be sent to QwenCloud as bearer material.
		if (!options.apiKey) {
			throw new AIError.MissingApiKeyError("alibaba-token-plan");
		}
		const credential = parseAlibabaTokenPlanCredential(rawApiKey);
		if (!credential) throw new AIError.ConfigurationError("Invalid QwenCloud Token Plan credential");
		apiKey = credential.token;
		if (credential.baseUrl) baseUrl = credential.baseUrl;
	}

	if (model.provider === "otari" && options.apiKey) {
		const credential = parseOtariCredential(rawApiKey);
		if (!credential) throw new AIError.ConfigurationError("Invalid Otari credential");
		apiKey = credential.token;
		if (credential.baseUrl) baseUrl = credential.baseUrl;
	}

	if (options.alibabaCodingPlanAuth && model.provider === "alibaba-coding-plan") {
		try {
			const parsed = JSON.parse(rawApiKey);
			if (typeof parsed?.token === "string") {
				apiKey = parsed.token;
			}
			if (typeof parsed?.enterpriseUrl === "string") {
				baseUrl = parsed.enterpriseUrl;
			}
		} catch {
			// Not JSON — use raw apiKey and catalog baseUrl.
		}
	}

	let query: Record<string, string> | undefined;
	if (options.azureChatCompletions && baseUrl?.includes(".openai.azure.com")) {
		if (!baseUrl.includes("/deployments/")) {
			baseUrl = `${baseUrl}/deployments/${options.azureChatCompletions.deploymentName}`;
		}
		query = { "api-version": options.azureChatCompletions.apiVersion };
	}

	// The conversation id stays authoritative for identity headers; routing
	// headers carry the resolved affinity session (a side request's parent).
	// On Go lanes opted into KDL `shared-prompt-cache`, `x-opencode-session`
	// carries the explicit shared cache key instead (see
	// resolveOpenCodeGoCacheAffinity).
	const sessionId = options.sessionId ?? options.promptCacheSessionId;
	applyInferenceHeaders(headers, {
		provider: model.provider,
		providerType: model.providerType,
		protocol: "openai",
		sessionId,
		affinitySessionId: options.affinitySessionId,
		cacheAffinity: resolveOpenCodeGoCacheAffinity(model, options.promptCacheAffinityKey),
		compat: model.compat,
	});
	if (options.promptCacheSessionId && model.compat?.promptCacheSessionHeader) {
		setHeaderIfAbsent(headers, model.compat.promptCacheSessionHeader, options.promptCacheSessionId);
	}
	applySessionHeader(headers, model.compat, options.sessionId);
	if (model.provider === "stencil") applyStencilSpeedHeader(headers, model, options.serviceTier);

	if (options.defaultBaseUrl !== undefined) {
		baseUrl = baseUrl ?? ($env.OPENAI_BASE_URL?.trim() || options.defaultBaseUrl);
	}
	// Attribute xAI traffic as omp unless a User-Agent is already set.
	if (model.provider === "xai" || model.provider === "xai-oauth") {
		setHeaderIfAbsent(headers, "User-Agent", USER_AGENT);
	}
	const requestHeaders = { ...headers };
	// A keyless provider (`auth: none` in models.yml) resolves to the `N/A`
	// sentinel rather than a real key. Injecting `Authorization: Bearer N/A`
	// breaks custom endpoints that authenticate via their own headers (e.g.
	// `headers.x-api-key`) and reject the bogus bearer — mirror the sentinel
	// guards in google-vertex / amazon-bedrock and send no Authorization here
	// (#6188). A caller-supplied Authorization in `model.headers` still wins.
	if (apiKey !== NO_AUTH_SENTINEL) {
		headers.Authorization ??= `Bearer ${apiKey}`;
	}
	return { copilotPremiumRequests, baseUrl, headers, query, requestHeaders, copilotCacheKey, copilotCacheSnapshot };
}

export function applyOpenAIServiceTier(
	params: { service_tier?: ServiceTier | null | undefined },
	serviceTier: ServiceTier | null | undefined,
	model: Pick<Model, "provider" | "api" | "identity">,
): void {
	if (model.provider === "stencil" || !shouldSendServiceTier(serviceTier, model)) return;
	params.service_tier = serviceTier;
}

/**
 * Standard OpenAI Responses service-tier cost multipliers. The non-Codex
 * Responses path bills the tier it was served (or requested): Flex processing is
 * half price; Priority (Fast mode) is a 2x premium. Codex bills the same tiers
 * with its own table (Fast is 2.5x, or 2x on GPT-6.2) and applies that separately.
 * `ultrafast` has no API-generic default — only models with a published
 * ultrafast price carry a `serviceTierCost.ultrafast` entry (GPT-6 Astra and
 * GPT-6.1 Sol at 6x, GPT-6.2 at 3x) and everything else stays at 1x rather than
 * an invented multiplier.
 */
function getOpenAIResponsesServiceTierCostMultiplier(
	model: Pick<Model, "serviceTierCost">,
	tier: string | null | undefined,
): number {
	const resolvedMultiplier =
		tier === "flex" || tier === "priority" || tier === "ultrafast" ? model.serviceTierCost?.[tier] : undefined;
	if (resolvedMultiplier !== undefined) return resolvedMultiplier;
	switch (tier) {
		case "flex":
			return 0.5;
		case "priority":
			return 2;
		default:
			return 1;
	}
}

/** Multiplies every cost component by `multiplier` and re-totals them; shared by the Codex and standard service-tier pricing. */
export function scaleUsageCost(usage: Usage, multiplier: number): void {
	usage.cost.input *= multiplier;
	usage.cost.output *= multiplier;
	usage.cost.cacheRead *= multiplier;
	usage.cost.cacheWrite *= multiplier;
	usage.cost.total = usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite;
}

/**
 * Adjust resolved cost by the service tier OpenAI actually billed — parity with
 * Codex (`applyCodexServiceTierPricing`), but with the standard (non-Codex)
 * multipliers. The served tier comes from the response echo, falling back to the
 * resolved request tier. Scoped to `provider: "openai"` (the only standard
 * Responses biller) so an echoed `service_tier` from an Azure/OpenRouter/Copilot
 * proxy can never skew those costs. Stencil records the confirmed speed for
 * usage statistics but never applies OpenAI pricing or infers a missing echo.
 *
 * Returns the tier the turn ran on for the caller to record on the message, and
 * counts the premium request the tier bills.
 */
export function applyOpenAIResponsesServiceTierCost(
	model: Pick<Model, "provider" | "serviceTierCost" | "api" | "identity">,
	usage: AssistantMessage["usage"],
	responseServiceTier: unknown,
	requestServiceTier: ServiceTier | null | undefined,
	priorResponseServiceTier?: ServiceTier,
): ServiceTier | undefined {
	if (model.provider === "stencil") {
		return recordStencilServedTier(model, usage, responseServiceTier, priorResponseServiceTier);
	}
	if (model.provider !== "openai") return undefined;
	// The response echo is authoritative when present (OpenAI may downgrade a
	// requested priority/flex turn to default under load); only fall back to the
	// requested tier when the response omits the echo entirely.
	const served = parseServiceTier(responseServiceTier) ?? requestServiceTier ?? undefined;
	usage.premiumRequests ??= getPremiumServiceTierRequests(served, model);
	const multiplier = getOpenAIResponsesServiceTierCostMultiplier(model, served);
	if (multiplier === 1) return served;
	scaleUsageCost(usage, multiplier);
	return served;
}

/**
 * Reconcile token-price estimates with a gateway's authoritative account charge.
 * Only credit-based reports exclude the upstream spend on BYOK turns.
 */
export function applyProviderReportedCost(model: Pick<Model, "provider">, usage: Usage, rawUsage: unknown): void {
	const mode = providerEntry(model.provider)?.reportedCost;
	if (!mode || typeof rawUsage !== "object" || rawUsage === null) return;
	let reportedCost = Reflect.get(rawUsage, "cost");
	// BYOK turns run on the account's own provider key: `cost` carries only the
	// credits charge OpenRouter bills the turn (its BYOK fee, plan-dependent and
	// $0 inside the free allowance) while `cost_details.upstream_inference_cost`
	// carries the provider spend. Both are real charges, so add them (verified
	// live 2026-10-02: openrouter/openai/gpt-6.1-sol returned `cost: 0,
	// is_byok: true, cost_details.upstream_inference_cost: 6.6e-05`).
	if (mode === "credits" && Reflect.get(rawUsage, "is_byok") === true) {
		const details = Reflect.get(rawUsage, "cost_details");
		const upstreamCost =
			typeof details === "object" && details !== null ? Reflect.get(details, "upstream_inference_cost") : undefined;
		if (typeof upstreamCost === "number" && Number.isFinite(upstreamCost) && upstreamCost >= 0) {
			const creditsCharge =
				typeof reportedCost === "number" && Number.isFinite(reportedCost) && reportedCost >= 0 ? reportedCost : 0;
			reportedCost = creditsCharge + upstreamCost;
		}
	}
	applyReportedUsageCost(usage, reportedCost);
}

/** Replace an estimate with a valid total while keeping the cost components additive. */
export function applyReportedUsageCost(usage: Usage, reportedCost: unknown): void {
	if (typeof reportedCost !== "number" || !Number.isFinite(reportedCost) || reportedCost < 0) return;

	const estimatedCost = usage.cost.total;
	if (Number.isFinite(estimatedCost) && estimatedCost > 0) {
		usage.cost.input = (usage.cost.input / estimatedCost) * reportedCost;
		usage.cost.output = (usage.cost.output / estimatedCost) * reportedCost;
		usage.cost.cacheRead = (usage.cost.cacheRead / estimatedCost) * reportedCost;
		usage.cost.cacheWrite = (usage.cost.cacheWrite / estimatedCost) * reportedCost;
	} else {
		// Keep legacy component-only aggregators additive when catalog pricing is unavailable.
		usage.cost.input = reportedCost;
		usage.cost.output = 0;
		usage.cost.cacheRead = 0;
		usage.cost.cacheWrite = 0;
	}
	usage.cost.total = reportedCost;
}

/** Cache-write tokens by TTL bucket, as OpenAI Responses-family usage reports them. */
export interface ResponsesCacheWriteTtlDetails {
	ttl_30m_tokens?: number | null;
	ttl_12h_tokens?: number | null;
}

/**
 * Cache writes reported by OpenAI Responses-family usage: the scalar
 * `input_tokens_details.cache_write_tokens` wins; otherwise the TTL buckets sum.
 */
function responsesCacheWriteTokens(
	cacheWriteTokens: number | null | undefined,
	ttlDetails: ResponsesCacheWriteTtlDetails | null | undefined,
): number | undefined {
	if (typeof cacheWriteTokens === "number") return cacheWriteTokens;
	// The Responses payload is unvalidated JSON: a non-number bucket counts as absent.
	const ttl30m = ttlDetails?.ttl_30m_tokens;
	const ttl12h = ttlDetails?.ttl_12h_tokens;
	const total = (typeof ttl30m === "number" ? ttl30m : 0) + (typeof ttl12h === "number" ? ttl12h : 0);
	return total > 0 ? total : undefined;
}

export interface OpenAIUsageAccountingInput {
	promptTokens: number;
	outputTokens: number;
	cachedTokens: number;
	reasoningTokens: number;
	cacheWriteOpenRouter: number | undefined;
	cacheWriteDeepSeek: number | undefined;
	hasDeepSeekCacheHitAndMiss: boolean;
}

export interface OpenAIUsageAccounting {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	reasoningTokens?: number;
	orchestration?: Usage["orchestration"];
}

export function calculateOpenAIUsageAccounting(accounting: OpenAIUsageAccountingInput): OpenAIUsageAccounting {
	const cacheWriteTokens = accounting.cacheWriteOpenRouter ?? accounting.cacheWriteDeepSeek ?? 0;
	const isDeepSeekUsage =
		accounting.hasDeepSeekCacheHitAndMiss &&
		accounting.cacheWriteOpenRouter === undefined &&
		(accounting.cacheWriteDeepSeek ?? 0) > 0;
	const input = isDeepSeekUsage
		? Math.max(0, accounting.promptTokens - accounting.cachedTokens)
		: Math.max(0, accounting.promptTokens - accounting.cachedTokens - cacheWriteTokens);
	const cacheWrite = isDeepSeekUsage ? 0 : cacheWriteTokens;
	return {
		input,
		output: accounting.outputTokens,
		cacheRead: accounting.cachedTokens,
		cacheWrite,
		totalTokens: input + accounting.outputTokens + accounting.cachedTokens + cacheWrite,
		...(accounting.reasoningTokens > 0 ? { reasoningTokens: accounting.reasoningTokens } : {}),
	};
}

/** Normalize a cache identity to the wire limit accepted by OpenAI-family providers. */
export function normalizeOpenAIPromptCacheKey(sessionId: string | undefined): string | undefined {
	return normalizeOpenAIStableId(sessionId, 64, "pc_");
}

export function normalizeOpenRouterResponsesSessionId(sessionId: string | undefined): string | undefined {
	return normalizeOpenAIStableId(sessionId, 256, "session_");
}

/** Prompt items whose end can close an explicit prompt-cache boundary. */
export type OpenAIPromptCacheBoundary = "instructions" | "user" | "output";

/**
 * Mark explicit prompt-cache breakpoints. Explicit mode reads a cached prefix
 * only at a breakpoint the request itself carries, so every boundary a later
 * request repeats keeps one: the end of the leading instruction run, each user
 * message, and each run of tool outputs. Placement depends only on the items,
 * so replayed history carries identical markers (stateful appends stay
 * prefix-equal) and each request reads the prefix the previous one wrote.
 *
 * `classify` names an item's boundary kind (instructions count only in the
 * leading run); `mark` returns a marked copy, or undefined when the item cannot
 * carry a breakpoint, in which case an earlier item of the same run closes it.
 */
export function markOpenAIPromptCacheBoundaries<T>(
	items: T[],
	classify: (item: T) => OpenAIPromptCacheBoundary | undefined,
	mark: (item: T) => T | undefined,
): void {
	let leading = true;
	const boundaries = items.map(item => {
		const boundary = classify(item);
		if (boundary === "instructions") return leading ? boundary : undefined;
		leading = false;
		return boundary;
	});
	for (let end = 0; end < items.length; end++) {
		const boundary = boundaries[end];
		if (!boundary || (boundary !== "user" && boundaries[end + 1] === boundary)) continue;
		for (let i = end; i >= 0 && boundaries[i] === boundary; i--) {
			const marked = mark(items[i]!);
			if (marked) {
				items[i] = marked;
				break;
			}
			if (boundary === "user") break;
		}
	}
}

/** A copy of `blocks` whose last `cacheable` block carries an explicit breakpoint; undefined when none qualifies. */
export function withOpenAIPromptCacheBreakpoint<T extends object>(
	blocks: readonly T[],
	cacheable: (block: T) => boolean,
): T[] | undefined {
	for (let i = blocks.length - 1; i >= 0; i--) {
		const block = blocks[i]!;
		if (!cacheable(block)) continue;
		const marked = blocks.slice();
		marked[i] = { ...block, prompt_cache_breakpoint: { mode: "explicit" } };
		return marked;
	}
	return undefined;
}

/** Resolve a prompt-cache identity, falling back to the provider session unless caching is disabled. */
export function getOpenAIPromptCacheKey(options: OpenAICacheOptions | undefined): string | undefined {
	if (resolveCacheRetention(options?.cacheRetention) === "none") return undefined;
	return normalizeOpenAIPromptCacheKey(options?.promptCacheKey ?? options?.sessionId);
}

export function getOpenAIResponsesRoutingSessionId(
	options: Pick<OpenAICacheOptions, "cacheRetention" | "sessionId"> | undefined,
): string | undefined {
	if (resolveCacheRetention(options?.cacheRetention) === "none") return undefined;
	return normalizeOpenAIPromptCacheKey(options?.sessionId);
}

export function getOpenRouterResponsesSessionId(
	options: Pick<OpenAICacheOptions, "cacheRetention" | "sessionId" | "parentSessionId"> | undefined,
): string | undefined {
	if (resolveCacheRetention(options?.cacheRetention) === "none") return undefined;
	// Sticky-routing key: a side request rides its parent's route to read the parent's prompt cache.
	return normalizeOpenRouterResponsesSessionId(options?.parentSessionId ?? options?.sessionId);
}

export function parseAzureDeploymentNameMap(value: string | undefined): Map<string, string> {
	const map = new Map<string, string>();
	if (!value) return map;
	for (const entry of value.split(",")) {
		const trimmed = entry.trim();
		if (!trimmed) continue;
		const [modelId, deploymentName] = trimmed.split("=", 2);
		if (!modelId || !deploymentName) continue;
		map.set(modelId.trim(), deploymentName.trim());
	}
	return map;
}

export function createOpenAIStrictToolsState(): OpenAIStrictToolsState {
	return {
		strictTools: {
			disabledModelScopes: new Set<string>(),
		},
	};
}

export function clearOpenAIStrictToolsState(state: OpenAIStrictToolsState): void {
	state.strictTools.disabledModelScopes.clear();
}

export function getOpenAIStrictToolsScope(
	model: OpenAIModelIdentity,
	resolvedBaseUrl: string | undefined,
): OpenAIStrictToolsScope {
	return {
		provider: model.provider,
		baseUrl: resolvedBaseUrl ?? model.baseUrl,
		modelId: model.id,
	};
}

export function isStrictToolsDisabledForScope(
	state: OpenAIStrictToolsState | undefined,
	scope: OpenAIStrictToolsScope | undefined,
): boolean {
	if (!scope) return false;
	return (
		state?.strictTools.disabledModelScopes.has(`${scope.provider}:${scope.baseUrl ?? ""}:${scope.modelId}`) ?? false
	);
}

/** Latch strict tools off for `scope`; returns true when this call flipped the session latch. */
export function disableStrictToolsForScope(
	state: OpenAIStrictToolsState | undefined,
	scope: OpenAIStrictToolsScope | undefined,
): boolean {
	if (!scope || !state) return false;
	const scopes = state.strictTools.disabledModelScopes;
	const key = `${scope.provider}:${scope.baseUrl ?? ""}:${scope.modelId}`;
	if (scopes.has(key)) return false;
	scopes.add(key);
	return true;
}

/**
 * Append an OpenRouter routing-variant suffix (e.g. `:nitro`, `:floor`, `:online`, `:exacto`)
 * to a model id when no explicit variant is already present. A variant is considered
 * "already present" when `modelId` contains a colon after the last `/` separator —
 * which covers both user-typed selectors (`anthropic/claude-haiku:nitro`) and catalog
 * entries that bake the variant in (`deepseek/deepseek-v3.1-terminus:exacto`).
 */
export function applyOpenRouterRoutingVariant(modelId: string, variant: string | undefined): string {
	if (!variant) return modelId;
	const lastSlash = modelId.lastIndexOf("/");
	const lastColon = modelId.lastIndexOf(":");
	if (lastColon > lastSlash) return modelId;
	return `${modelId}:${variant}`;
}

export function applyWireModelIdTransform(
	baseId: string,
	mode: ResolvedOpenAISharedCompat["wireModelIdMode"],
	openrouterVariant?: string,
): string {
	switch (mode) {
		case "cline-pass":
			return toClinePassWireModelId(baseId);
		case "firepass":
			return toFirepassWireModelId(baseId);
		case "fireworks":
			return toFireworksWireModelId(baseId);
		case "openrouter":
			return applyOpenRouterRoutingVariant(baseId, openrouterVariant);
		default:
			return baseId;
	}
}

export interface OpenAIOutputTokenParam {
	field: "max_tokens" | "max_completion_tokens" | "max_output_tokens";
	value: number;
}

export interface ResolveOpenAIOutputTokenInput {
	/** Wire field the endpoint expects for the output cap. */
	field: OpenAIOutputTokenParam["field"];
	/** Caller-supplied output cap (model-defaulted by `stream.ts`, or null/undefined on direct provider calls). */
	maxTokens: number | null | undefined;
	/** Whether the caller explicitly set `maxTokens` (routing omission only applies when false). */
	maxTokensExplicit: boolean;
	/** Model output cap (`model.maxTokens`). */
	modelMaxTokens: number | null | undefined;
	/** Drop the field entirely — proxies with unknown upstream caps (Ollama via `model.omitMaxOutputTokens`). */
	omitMaxOutputTokens: boolean;
	/** The model sits behind OpenRouter (catalog default caps are omitted so each upstream self-caps). */
	isOpenRouterHost: boolean;
	/** Endpoint always needs a cap (Kimi-family TPM math); supplies the model default when the caller did not. */
	alwaysSendMaxTokens: boolean;
	/** Hard provider clamp; defaults to {@link OPENAI_MAX_OUTPUT_TOKENS}. */
	providerOutputClamp?: number;
}

/**
 * Resolve the single output-token wire parameter shared by Chat Completions
 * (`max_tokens`/`max_completion_tokens`) and the Responses family
 * (`max_output_tokens`). Centralizes the provider exceptions that previously
 * lived inline in both `buildParams`:
 *  - `alwaysSendMaxTokens`: Kimi-family endpoints derive TPM limits from the
 *    cap and require one on every call, so default from the model cap (or
 *    {@link OPENAI_MAX_OUTPUT_TOKENS}) when the caller omitted it.
 *  - OpenRouter routing omission: OpenRouter fans out to upstreams whose output
 *    caps differ from the catalog value, so a catalog default above the routed
 *    upstream's cap makes OpenRouter skip that upstream. Omit catalog defaults
 *    (explicit caller caps still win) so `provider.order`/`only` is honored.
 *  - model/provider clamp: never exceed `model.maxTokens` or the provider clamp
 *    (`OPENAI_MAX_OUTPUT_TOKENS`, raised for GLM-5.2 reasoning by the caller).
 *  - `omitMaxOutputTokens`: proxies (Ollama) with unknown upstream caps drop it.
 */
export function resolveOpenAIOutputTokenParam(
	input: ResolveOpenAIOutputTokenInput,
): OpenAIOutputTokenParam | undefined {
	if (input.omitMaxOutputTokens) return undefined;
	const requested =
		input.maxTokens ?? (input.alwaysSendMaxTokens ? (input.modelMaxTokens ?? OPENAI_MAX_OUTPUT_TOKENS) : undefined);
	if (requested === undefined) return undefined;
	if (input.isOpenRouterHost && !input.alwaysSendMaxTokens && !input.maxTokensExplicit) return undefined;
	const value = Math.min(
		requested,
		input.modelMaxTokens ?? Number.POSITIVE_INFINITY,
		input.providerOutputClamp ?? OPENAI_MAX_OUTPUT_TOKENS,
	);
	if (!(value > 0)) return undefined;
	return { field: input.field, value };
}

export interface OpenAIGatewayRoutingParams {
	provider?: OpenRouterRouting;
	providerOptions?: { gateway?: Pick<VercelGatewayRouting, "only" | "order" | "caching"> };
}

export interface OpenAIGatewayRoutingCompat {
	isOpenRouterHost: boolean;
	openRouterRouting?: OpenRouterRouting;
	isVercelGatewayHost?: boolean;
	vercelGatewayRouting?: VercelGatewayRouting;
}

/**
 * Apply gateway routing preferences to the request body. OpenRouter routes via
 * the top-level `provider` field; the Vercel AI Gateway routes Chat
 * Completions through `providerOptions.gateway`.
 */
export function applyOpenAIGatewayRouting(
	params: OpenAIGatewayRoutingParams,
	compat: OpenAIGatewayRoutingCompat,
	cacheEnabled = true,
): void {
	if (compat.isOpenRouterHost && compat.openRouterRouting) {
		params.provider = compat.openRouterRouting;
	}
	if (compat.isVercelGatewayHost && compat.vercelGatewayRouting) {
		const routing = compat.vercelGatewayRouting;
		if (routing.only || routing.order || (cacheEnabled && routing.caching)) {
			const gatewayOptions: Pick<VercelGatewayRouting, "only" | "order" | "caching"> = {};
			if (routing.only) gatewayOptions.only = routing.only;
			if (routing.order) gatewayOptions.order = routing.order;
			if (cacheEnabled && routing.caching) gatewayOptions.caching = routing.caching;
			params.providerOptions = { gateway: gatewayOptions };
		}
	}
}

export interface VercelResponsesCacheParams {
	caching?: "auto";
	cache_anchor_items?: number;
	cache_ttl?: "5m" | "1h";
	providerOptions?: { gateway?: Pick<VercelGatewayRouting, "only" | "order"> };
}

export interface VercelResponsesCacheCompat {
	isVercelGatewayHost: boolean;
	vercelGatewayRouting?: VercelGatewayRouting;
}

/**
 * Apply Vercel AI Gateway's Responses-only automatic cache controls and
 * provider routing. Cache settings are top-level Responses fields, while
 * `only` and `order` remain under `providerOptions.gateway`.
 */
export function applyVercelResponsesCacheControls(
	params: VercelResponsesCacheParams,
	compat: VercelResponsesCacheCompat,
	cacheRetention: CacheRetention = "short",
): void {
	const routing = compat.vercelGatewayRouting;
	if (!compat.isVercelGatewayHost) return;

	if (routing?.only || routing?.order) {
		const gateway: Pick<VercelGatewayRouting, "only" | "order"> = {};
		if (routing.only) gateway.only = routing.only;
		if (routing.order) gateway.order = routing.order;
		params.providerOptions = { gateway };
	}

	if (cacheRetention === "none" || routing?.caching !== "auto") return;

	params.caching = "auto";
	if (routing.cacheAnchorItems !== undefined) params.cache_anchor_items = routing.cacheAnchorItems;
	// A configured 1h TTL is capped by resolved retention; default and short intentionally omit it.
	if (routing.cacheTtl !== undefined && (routing.cacheTtl !== "1h" || cacheRetention === "long")) {
		params.cache_ttl = routing.cacheTtl;
	}
}

export interface OpenAIExtraBodyOptions {
	/**
	 * Fireworks rejects DeepSeek-style `thinking` toggles alongside OpenAI-style
	 * `reasoning_effort`; drop `thinking` when the effort field carries the level.
	 */
	dropThinkingWhenReasoningEffort?: boolean;
}

/**
 * Merge a compat/options `extraBody` blob into the request params. An encoded
 * Venice disable signal takes precedence over static `venice_parameters`, so
 * an explicit per-turn Thinking Off selection cannot be re-enabled by config.
 * When `dropThinkingWhenReasoningEffort` is set and `reasoning_effort` is
 * present, delete the conflicting `thinking` toggle (Fireworks rejects both).
 */
export function applyOpenAIExtraBody<P extends object>(
	params: P & { venice_parameters?: Record<string, unknown> },
	extraBody: Record<string, unknown> | undefined,
	options?: OpenAIExtraBodyOptions,
): void {
	if (!extraBody) return;
	const encodedVeniceParameters = params.venice_parameters;
	Object.assign(params, extraBody);
	if (encodedVeniceParameters?.disable_thinking === true) {
		const configuredVeniceParameters = extraBody.venice_parameters;
		params.venice_parameters = {
			...(isRecord(configuredVeniceParameters) ? configuredVeniceParameters : {}),
			...encodedVeniceParameters,
		};
	}
	if (options?.dropThinkingWhenReasoningEffort) {
		const shaped = params as { reasoning_effort?: unknown; thinking?: unknown };
		if (shaped.reasoning_effort !== undefined) {
			delete shaped.thinking;
		}
	}
}

/**
 * Normalize `content: null` to `[]` in place across a list of inbound wire
 * message items.
 *
 * Codex (and other OpenAI clients) emit `content: null` on empty message items
 * during multi-turn/tool turns; OpenAI tolerates it. Normalizing before the
 * auth-gateway's request schema validation lets the item take the same path as
 * an explicit empty content array — for both validation and any native
 * history-replay clone — instead of 400ing. Shared by the `/v1/responses`
 * (`input[]`) and `/v1/chat/completions` (`messages[]`) routes.
 *
 * `isEligible` lets a route skip items whose content is not array-typed, e.g.
 * the chat `function` role whose content is `string | null`. See issue #10956.
 */
export function coerceNullMessageContentInPlace(
	items: unknown,
	isEligible?: (item: Record<string, unknown>) => boolean,
): void {
	if (!Array.isArray(items)) return;
	for (const item of items) {
		if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
		const record = item as Record<string, unknown>;
		if (record.content === null && (isEligible?.(record) ?? true)) record.content = [];
	}
}

/**
 * Chat Completions streaming request body shaped by the OpenAI-family providers.
 * (binary `thinking`, Qwen `enable_thinking`/`chat_template_kwargs`, Venice
 * `venice_parameters`, nested `reasoning`, gateway `provider`/`providerOptions`,
 * sampling extras). Lives in the shared module beside the request-shaping
 * helpers that mutate it.
 */
export type OpenAICompletionsParams = Omit<ChatCompletionCreateParamsStreaming, "reasoning_effort" | "service_tier"> & {
	top_k?: number;
	min_p?: number;
	repetition_penalty?: number;
	thinking?: { type: "enabled" | "disabled"; effort?: string; keep?: "all"; clear_thinking?: false };
	enable_thinking?: boolean;
	preserve_thinking?: boolean;
	chat_template_kwargs?: {
		enable_thinking?: boolean;
		thinking?: boolean;
		preserve_thinking?: boolean;
		reasoning_effort?: string;
	};
	reasoning?: { effort?: string; enabled?: boolean; max_tokens?: number };
	venice_parameters?: { disable_thinking?: boolean; [key: string]: unknown };
	reasoning_effort?: string | null;
	service_tier?: ServiceTier;
	tool_stream?: boolean;
	provider?: OpenAICompat["openRouterRouting"];
	providerOptions?: { gateway?: { only?: string[]; order?: string[] } };
	mm_processor_kwargs?: Record<string, unknown>;
};

/** Reasoning-relevant slice of caller options the Chat Completions dialect dispatch reads. */
export interface ChatCompletionsReasoningOptions {
	reasoning?: `${Effort}`;
	disableReasoning?: boolean;
	thinkingBudgets?: Partial<Record<Effort, number>>;
}

export type OpenAICompatEndpoint = "chat-completions" | "responses";

export type OpenAIReasoningDisableReason = "caller" | "forced-tool-choice" | "tool-choice" | "tools" | "not-requested";

export type OpenAICompatPolicyCompat = ResolvedOpenAISharedCompat &
	Partial<ResolvedOpenAICompat> &
	Partial<ResolvedOpenAIResponsesCompat>;

export interface ResolveOpenAICompatPolicyOptions {
	endpoint: OpenAICompatEndpoint;
	compat?: OpenAICompatPolicyCompat;
	reasoning?: string;
	disableReasoning?: boolean;
	toolChoice?: unknown;
	hasTools?: boolean;
	strictResponsesPairing?: boolean;
	includeEncryptedReasoning?: boolean;
	filterReasoningHistory?: boolean;
	omitReasoningEffort?: boolean;
}

export interface OpenAICompatPolicy {
	endpoint: OpenAICompatEndpoint;
	compat: OpenAICompatPolicyCompat;
	reasoning: {
		modelSupported: boolean;
		supportsParams: boolean;
		requestedEffort?: string;
		wireEffort?: string;
		enabled: boolean;
		disabled: boolean;
		disableReason?: OpenAIReasoningDisableReason;
		dialect: ResolvedOpenAISharedCompat["thinkingFormat"];
		disableMode: OpenAIReasoningDisableMode;
		omitReasoningEffort: boolean;
		includeEncryptedReasoning: boolean;
		filterReasoningHistory: boolean;
		requiresReasoningContentForToolCalls: boolean;
		requiresReasoningContentForAllAssistantTurns: boolean;
		allowsSyntheticReasoningContentForToolCalls: boolean;
		reasoningContentField?: OpenAICompat["reasoningContentField"];
		requiresThinkingAsText: boolean;
	};
	tools: {
		strictResponsesPairing: boolean;
		toolCallIdKind: "default" | "openai-40" | "mistral-9-alnum";
	};
	messages: {
		systemRole: "system" | "developer";
		supportsDeveloperRole: boolean;
		supportsMultipleSystemMessages: boolean;
	};
	stream: {
		markupHealingPattern?: OpenAIStreamMarkupHealingPattern;
		reasoningDeltasMayBeCumulative: boolean;
		emptyLengthFinishIsContextError: boolean;
	};
}

/**
 * Map a user-facing effort to the provider wire value: explicit compat
 * override first, then the model's baked `thinking.effortMap`, else identity.
 * Shared by the chat-completions/Responses policy resolver and the Codex
 * request transformer.
 */
export function mapOpenAIReasoningEffort(
	model: Pick<Model, "thinking">,
	compat: { reasoningEffortMap?: Partial<Record<Effort, string>> } | undefined,
	effort: string,
): string {
	const level = effort as Effort;
	return compat?.reasoningEffortMap?.[level] ?? model.thinking?.effortMap?.[level] ?? effort;
}

function isImplicitDisableWhenNotRequested(disableMode: OpenAIReasoningDisableMode): boolean {
	return (
		disableMode === "zai-thinking-disabled" ||
		disableMode === "qwen-enable-thinking-false" ||
		disableMode === "qwen-template-false" ||
		disableMode === "chat-template-thinking-false"
	);
}

/**
 * Whether a redundant `tool_choice: "auto"` should be dropped to keep
 * reasoning alive. Hosts with `disableReasoningOnToolChoice` (DeepSeek family
 * on e.g. Fireworks) silently turn reasoning off whenever any `tool_choice`
 * is present. "auto" is already the provider default, so omitting it is
 * wire-neutral for tool selection; forced and "none" choices are semantic and
 * still win over reasoning (#1207).
 */
export function shouldDropAutoToolChoiceForReasoning(
	model: Pick<Model, "reasoning">,
	compat: { disableReasoningOnToolChoice: boolean },
	toolChoice: unknown,
	options: { reasoning?: string; disableReasoning?: boolean } | undefined,
): boolean {
	return (
		toolChoice === "auto" &&
		compat.disableReasoningOnToolChoice &&
		Boolean(model.reasoning) &&
		options?.reasoning !== undefined &&
		!options.disableReasoning
	);
}

export function resolveOpenAICompatPolicy<TApi extends Api>(
	model: Model<TApi>,
	options: ResolveOpenAICompatPolicyOptions,
): OpenAICompatPolicy {
	const baseCompat = (options.compat ?? model.compat) as OpenAICompatPolicyCompat;
	const requestedEffort = options.reasoning;
	if (requestedEffort === "persistent") {
		throw new Error(`Thinking effort persistent is not supported by ${model.provider}/${model.id}`);
	}
	const modelSupported = Boolean(model.reasoning);
	const forcedToolChoiceSuppressesReasoning =
		baseCompat.disableReasoningOnForcedToolChoice &&
		baseCompat.supportsForcedToolChoice &&
		isForcedToolChoice(options.toolChoice);
	const anyToolChoiceSuppressesReasoning =
		!forcedToolChoiceSuppressesReasoning &&
		baseCompat.disableReasoningOnToolChoice &&
		options.toolChoice !== undefined;
	const toolsSuppressReasoning =
		!forcedToolChoiceSuppressesReasoning &&
		!anyToolChoiceSuppressesReasoning &&
		baseCompat.disableReasoningWithTools &&
		options.hasTools === true;
	const requestedAndAllowed = requestedEffort !== undefined && !options.disableReasoning && modelSupported;
	const conflictDisableReason: OpenAIReasoningDisableReason | undefined = forcedToolChoiceSuppressesReasoning
		? "forced-tool-choice"
		: anyToolChoiceSuppressesReasoning
			? "tool-choice"
			: toolsSuppressReasoning
				? "tools"
				: undefined;
	const disableReason: OpenAIReasoningDisableReason | undefined = options.disableReasoning
		? "caller"
		: conflictDisableReason;
	const enabledBeforeThinkingVariant = requestedAndAllowed && disableReason === undefined;
	const baseWireEffort =
		enabledBeforeThinkingVariant && requestedEffort !== undefined
			? mapOpenAIReasoningEffort(model, baseCompat, requestedEffort)
			: undefined;
	const disabledByNoneEffort =
		enabledBeforeThinkingVariant &&
		baseCompat.reasoningDisableMode === "zai-thinking-disabled" &&
		baseWireEffort === "none";
	const enabled = enabledBeforeThinkingVariant && !disabledByNoneEffort;
	const compat =
		enabled && baseCompat.whenThinking ? (baseCompat.whenThinking as OpenAICompatPolicyCompat) : baseCompat;
	const omitReasoningEffort =
		options.omitReasoningEffort ?? (compat.omitReasoningEffort || !compat.supportsReasoningEffort);
	const disableMode = compat.reasoningDisableMode;
	let wireEffort =
		enabled && requestedEffort !== undefined ? mapOpenAIReasoningEffort(model, compat, requestedEffort) : undefined;
	const disabledWithoutRequest =
		modelSupported &&
		requestedEffort === undefined &&
		!options.disableReasoning &&
		isImplicitDisableWhenNotRequested(disableMode);
	const disabled =
		(modelSupported && disableReason === "caller") ||
		conflictDisableReason !== undefined ||
		(modelSupported && disabledWithoutRequest) ||
		disabledByNoneEffort;
	if (disabled && compat.supportsReasoningEffort && !omitReasoningEffort) {
		if (disableMode === "none-effort") {
			wireEffort = "none";
		} else if (
			modelSupported &&
			disableReason === "caller" &&
			requestedEffort === undefined &&
			disableMode === "lowest-effort"
		) {
			const minEffort = minimumSupportedEffort(model);
			if (minEffort === undefined) {
				throw new AIError.ConfigurationError(
					`Model ${model.provider}/${model.id} has no supported reasoning efforts`,
				);
			}
			wireEffort = mapOpenAIReasoningEffort(model, compat, minEffort);
		}
	}

	return {
		endpoint: options.endpoint,
		compat,
		reasoning: {
			modelSupported,
			supportsParams: compat.supportsReasoningParams,
			requestedEffort,
			wireEffort,
			enabled,
			disabled,
			disableReason: disableReason ?? (disabledWithoutRequest || disabledByNoneEffort ? "not-requested" : undefined),
			dialect: compat.thinkingFormat,
			requiresReasoningContentForToolCalls: compat.requiresReasoningContentForToolCalls,
			requiresReasoningContentForAllAssistantTurns: compat.requiresReasoningContentForAllAssistantTurns,
			allowsSyntheticReasoningContentForToolCalls: compat.allowsSyntheticReasoningContentForToolCalls,
			reasoningContentField: compat.reasoningContentField,
			requiresThinkingAsText: compat.requiresThinkingAsText,
			disableMode,
			omitReasoningEffort,
			includeEncryptedReasoning: options.includeEncryptedReasoning ?? compat.includeEncryptedReasoning,
			filterReasoningHistory: options.filterReasoningHistory ?? compat.filterReasoningHistory,
		},
		tools: {
			strictResponsesPairing: options.strictResponsesPairing ?? compat.strictResponsesPairing ?? false,
			toolCallIdKind: compat.requiresMistralToolIds
				? "mistral-9-alnum"
				: compat.usesOpenAIToolCallIdLimit
					? "openai-40"
					: "default",
		},
		messages: {
			systemRole: modelSupported && compat.supportsDeveloperRole ? "developer" : "system",
			supportsDeveloperRole: compat.supportsDeveloperRole,
			supportsMultipleSystemMessages: compat.supportsMultipleSystemMessages ?? true,
		},
		stream: {
			markupHealingPattern: compat.streamMarkupHealingPattern,
			reasoningDeltasMayBeCumulative: compat.reasoningDeltasMayBeCumulative,
			emptyLengthFinishIsContextError: compat.emptyLengthFinishIsContextError,
		},
	};
}

function encodeChatCompletionsDisabledReasoning(
	params: OpenAICompletionsParams,
	disableMode: OpenAIReasoningDisableMode,
): void {
	delete params.reasoning_effort;
	switch (disableMode) {
		case "none-effort":
			params.reasoning_effort = "none";
			break;
		case "zai-thinking-disabled":
			params.thinking = { type: "disabled" };
			break;
		case "qwen-enable-thinking-false":
			params.enable_thinking = false;
			break;
		case "qwen-template-false":
			params.chat_template_kwargs = { ...params.chat_template_kwargs, enable_thinking: false };
			break;
		case "chat-template-thinking-false":
			// Engine chat-template dialect (vLLM/SGLang): DeepSeek templates read
			// `thinking`, Qwen-style templates read `enable_thinking`; templates
			// ignore kwargs they do not declare, so both ride together.
			params.chat_template_kwargs = { ...params.chat_template_kwargs, thinking: false, enable_thinking: false };
			break;
		case "openrouter-enabled-false":
		case "cline-enabled-false":
			params.reasoning = { enabled: false };
			break;
		case "venice-disable-thinking":
			params.venice_parameters = { ...params.venice_parameters, disable_thinking: true };
			break;
		default:
			delete params.reasoning;
			break;
	}
}

export function applyChatCompletionsCompatPolicy(params: OpenAICompletionsParams, policy: OpenAICompatPolicy): void {
	// `preserve_thinking` is a chat-template HISTORY knob, not a per-turn
	// thinking switch — it controls whether OLDER assistant turns render
	// with `<think>...</think>` on Qwen3.6+. Emit it BEFORE the reasoning
	// state branches and EVERY early-return below, because the wire shape
	// must carry the kwarg in three cases the auto-detected
	// `qwenPreserveThinking` flag covers but `reasoning.enabled` does not:
	//
	// 1. Discovered local Qwen models. `discoverOpenAICompatibleModels`
	//    stamps `reasoning: false` on every spec built from a generic
	//    `/v1/models` endpoint (the upstream doesn't advertise the
	//    capability), so `model.reasoning === false` → `reasoning.enabled
	//    === false`, the body wouldn't otherwise see the kwarg, and the
	//    encoder's `replayReasoningContent` branch would keep shipping
	//    `reasoning_content` only for the template to strip `<think>` from
	//    older turns anyway. Exactly the #3528 / #3541 symptom on every
	//    discovered Qwen build.
	// 2. Caller-disabled reasoning. The slot's KV cache still holds prior
	//    `<think>...</think>` tokens from earlier thinking turns; the
	//    template must keep rendering them or cache invalidates at the
	//    first historic `<think>`.
	// 3. Forced-tool-choice / DeepSeek-style auto-disable. Same reasoning
	//    as (2) — historic thinking blocks have to survive history replay
	//    even when the current turn cannot think.
	//
	// Non-Qwen templates ignore the parameter (jinja `is defined` check
	// silently no-ops), so emitting it unconditionally for the Qwen-family
	// + local-cache compat flag is safe.
	if (policy.compat.qwenPreserveThinking) {
		// Mirror the dialect split that gates `enable_thinking`. The
		// `qwen` dialect rides the top-level field (the only place
		// llama.cpp's `--jinja` hook AND Alibaba Cloud Model Studio's
		// compatible-mode look) while the `qwen-chat-template` dialect
		// (NVIDIA NIM) and the vLLM/SGLang `chat-template` dialect MUST
		// ride only the kwargs copy — NIM's request schema is
		// `additionalProperties: false` and rejects every unknown
		// top-level field, the very reason `enable_thinking` is
		// route-split this way (#2299, see `catalog/src/compat/openai.ts`
		// thinkingFormat comment).
		if (policy.compat.thinkingFormat === "qwen") {
			params.preserve_thinking = true;
		}
		params.chat_template_kwargs = { ...params.chat_template_kwargs, preserve_thinking: true };
	}

	const reasoning = policy.reasoning;
	if ((!reasoning.modelSupported && !reasoning.disabled) || !reasoning.supportsParams) return;
	if (reasoning.enabled) {
		switch (reasoning.disableMode) {
			case "zai-thinking-disabled":
				if (reasoning.wireEffort === "none") {
					encodeChatCompletionsDisabledReasoning(params, reasoning.disableMode);
					return;
				}
				if (reasoning.dialect === "kimi" && reasoning.wireEffort !== undefined) {
					params.thinking = { type: "enabled", effort: reasoning.wireEffort };
					if (policy.compat.thinkingKeep) params.thinking.keep = policy.compat.thinkingKeep;
					break;
				}
				params.thinking = { type: "enabled" };
				if (policy.compat.thinkingKeep) params.thinking.keep = policy.compat.thinkingKeep;
				if (policy.compat.thinkingFormat === "zai" && policy.compat.zaiPreservedThinking) {
					params.thinking.clear_thinking = false;
				}
				if (policy.compat.supportsReasoningEffort && reasoning.wireEffort !== undefined) {
					params.reasoning_effort = reasoning.wireEffort as Effort;
				}
				break;
			case "qwen-enable-thinking-false":
				params.enable_thinking = true;
				// Qwen 3.8+ templates steer thinking depth via the
				// `reasoning_effort` kwarg (low/medium/xhigh with an xhigh default
				// on 3.8, low/high/xhigh on Qwen4) — without it every effort
				// selection lands on the template default.
				// Twin emission mirrors `preserve_thinking` above: newer
				// llama.cpp builds map the top-level OpenAI field into the
				// template, older builds and Alibaba-style local servers read
				// only the kwargs copy. The kwargs dialects (NIM `qwen-chat-template`,
				// vLLM/SGLang `chat-template`) ride kwargs alone — NIM's request schema
				// rejects unknown top-level fields (#2299).
				if (policy.compat.qwenTemplateReasoningEffort && reasoning.wireEffort !== undefined) {
					params.reasoning_effort = reasoning.wireEffort;
					params.chat_template_kwargs = {
						...params.chat_template_kwargs,
						reasoning_effort: reasoning.wireEffort,
					};
				}
				break;
			case "qwen-template-false":
				// Spread so the `preserve_thinking` kwarg hoisted above
				// survives the merge — a bare `{ enable_thinking: true }`
				// would clobber it.
				params.chat_template_kwargs = {
					...params.chat_template_kwargs,
					enable_thinking: true,
					...(policy.compat.qwenTemplateReasoningEffort && reasoning.wireEffort !== undefined
						? { reasoning_effort: reasoning.wireEffort }
						: {}),
				};
				break;
			case "chat-template-thinking-false":
				params.chat_template_kwargs = {
					...params.chat_template_kwargs,
					thinking: true,
					enable_thinking: true,
					...(!reasoning.omitReasoningEffort && reasoning.wireEffort !== undefined
						? { reasoning_effort: reasoning.wireEffort }
						: {}),
				};
				break;
			case "openrouter-enabled-false":
				if (reasoning.wireEffort !== undefined) {
					(params as typeof params & { reasoning?: { effort?: string } }).reasoning = {
						effort: reasoning.wireEffort,
					};
				}
				break;
			default:
				if (!reasoning.omitReasoningEffort && reasoning.wireEffort !== undefined) {
					params.reasoning_effort = reasoning.wireEffort as Effort;
				}
				break;
		}
		return;
	}
	if (!reasoning.disabled) return;
	if (
		reasoning.disableReason === "caller" &&
		reasoning.requestedEffort === undefined &&
		(reasoning.disableMode === "lowest-effort" || reasoning.disableMode === "none-effort") &&
		reasoning.wireEffort !== undefined
	) {
		params.reasoning_effort = reasoning.wireEffort as Effort;
		return;
	}
	encodeChatCompletionsDisabledReasoning(params, reasoning.disableMode);
}

export function applyChatCompletionsReasoningParams(
	params: OpenAICompletionsParams,
	model: Model<"openai-completions">,
	compat: ResolvedOpenAICompat,
	options: (ChatCompletionsReasoningOptions & { toolChoice?: unknown; hasTools?: boolean }) | undefined,
): void {
	const policy = resolveOpenAICompatPolicy(model, {
		endpoint: "chat-completions",
		compat,
		reasoning: options?.reasoning,
		disableReasoning: options?.disableReasoning,
		toolChoice: options?.toolChoice,
		hasTools: options?.hasTools,
	});
	applyChatCompletionsCompatPolicy(params, policy);
	if (
		model.provider !== "cline-pass" ||
		!policy.reasoning.enabled ||
		model.thinking?.mode !== "budget" ||
		options?.reasoning === undefined
	) {
		return;
	}
	const budget = options.thinkingBudgets?.[options.reasoning] ?? model.thinking.effortBudgets?.[options.reasoning];
	if (budget === undefined) return;
	delete params.reasoning_effort;
	params.reasoning = { ...params.reasoning, max_tokens: budget };
}

/**
 * Z.AI/GLM-5.2 reasoning-effort dialect predicate. GLM-5.2 models served on a
 * Z.AI-format host (thinkingFormat "zai") accept `reasoning_effort`, stream tool
 * calls via `tool_stream`, and clamp output to the model cap. Moonshot Kimi and
 * Xiaomi MiMo also resolve to thinkingFormat "zai" with supportsReasoningEffort
 * true but are NOT GLM-5.2, so the model-id check is load-bearing — never swap it
 * for `compat.supportsReasoningEffort`.
 */
function isZaiReasoningEffortDialect(_model: Model<"openai-completions">, compat: ResolvedOpenAICompat): boolean {
	return compat.thinkingFormat === "zai" && compat.zaiReasoningEffortDialect;
}

/**
 * Provider-specific Chat Completions output clamp.
 *
 * Most OpenAI-compatible endpoints retain the conservative 64k ceiling from
 * {@link resolveOpenAIOutputTokenParam}. ClinePass, Z.AI/GLM-5.2 reasoning,
 * and native Moonshot K3 explicitly accept their full advertised model caps,
 * so those routes clamp to `model.maxTokens` instead.
 */
export function resolveOpenAICompletionsOutputClamp(
	model: Model<"openai-completions">,
	compat: ResolvedOpenAICompat,
): number | undefined {
	if (model.provider === "cline-pass") {
		return model.maxTokens ?? OPENAI_MAX_OUTPUT_TOKENS;
	}
	if (isZaiReasoningEffortDialect(model, compat)) {
		return model.maxTokens ?? OPENAI_MAX_OUTPUT_TOKENS;
	}
	if (compat.clampOutputToModelMax) {
		return model.maxTokens ?? OPENAI_MAX_OUTPUT_TOKENS;
	}
	return undefined;
}

/**
 * Provider-specific Responses API output clamp.
 *
 * Models whose compiled provider policy opts in may use their full advertised
 * output cap instead of the conservative 64k OpenAI-compatible default.
 */
export function resolveOpenAIResponsesOutputClamp(
	model: Pick<Model, "maxTokens"> & { compat: Pick<ResolvedOpenAISharedCompat, "clampOutputToModelMax"> },
): number | undefined {
	if (model.compat.clampOutputToModelMax) {
		return model.maxTokens ?? OPENAI_MAX_OUTPUT_TOKENS;
	}
	return undefined;
}

/**
 * Enable `tool_stream` for Z.AI/GLM-5.2 reasoning models when tools are present
 * (GLM-5.2 streams tool-call arguments incrementally and needs the flag to do so).
 */
export function applyChatCompletionsToolStream(
	params: OpenAICompletionsParams,
	model: Model<"openai-completions">,
	compat: ResolvedOpenAICompat,
): void {
	if (
		isZaiReasoningEffortDialect(model, compat) &&
		compat.supportsReasoningEffort &&
		Array.isArray(params.tools) &&
		params.tools.length > 0
	) {
		params.tool_stream = true;
	}
}

export function isCompiledGrammarTooLargeStrictError(
	error: unknown,
	capturedErrorResponse: CapturedHttpErrorResponse | undefined,
): boolean {
	const status = extractHttpStatusFromError(error) ?? capturedErrorResponse?.status;
	if (status === 422 || !isOpenAIRequestValidationError(error, capturedErrorResponse)) return false;
	const messageParts = [error instanceof Error ? error.message : undefined, capturedErrorResponse?.bodyText]
		.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
		.join("\n");
	return (
		/invalid_request_error/i.test(messageParts) &&
		/compiled grammar/i.test(messageParts) &&
		/too large/i.test(messageParts)
	);
}

interface StrictToolsRetryContext {
	model: OpenAIModelIdentity;
	strictToolsApplied: boolean;
	tools: Tool[] | undefined;
}

/**
 * Read OpenRouter's `error.metadata.raw` from a captured non-2xx body.
 *
 * OpenRouter routes to a different upstream per request, so its top-level
 * `error.message` is a generic policy sentence ("Access denied by security
 * policy") and the only place the routed provider's own words appear is
 * `error.metadata.raw`. Providers that proxy through OpenRouter also hang the
 * upstream provider name there.
 *
 * The detail lives in the decoded body captured on the thrown
 * {@link AIError.OpenAIHttpError}, not on the error object itself: no error
 * class in this package carries an `error` property, so reading
 * `error.error.metadata.raw` unconditionally yielded `undefined` and the
 * upstream detail was dropped from every surfaced message.
 */
export function readOpenRouterRawMetadata(
	capturedErrorResponse: CapturedHttpErrorResponse | undefined,
): string | undefined {
	const body = capturedErrorResponse?.bodyJson;
	if (!body || typeof body !== "object" || !("error" in body)) return undefined;
	const errorBody = body.error;
	if (!errorBody || typeof errorBody !== "object" || !("metadata" in errorBody)) return undefined;
	const metadata = errorBody.metadata;
	if (!metadata || typeof metadata !== "object" || !("raw" in metadata)) return undefined;
	const raw = metadata.raw;
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/** Decide whether an OpenAI-family request should retry once with non-strict tools. */
export function shouldRetryWithoutStrictTools(
	error: unknown,
	capturedErrorResponse: CapturedHttpErrorResponse | undefined,
	context: StrictToolsRetryContext,
): boolean {
	const { model, strictToolsApplied, tools } = context;
	if (!tools || tools.length === 0 || !strictToolsApplied) return false;
	if (!isOpenAIRequestValidationError(error, capturedErrorResponse)) return false;
	const errorMessage = error instanceof Error ? error.message.trim() : "";
	const messageParts = [error instanceof Error ? error.message : undefined, capturedErrorResponse?.bodyText]
		.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
		.join("\n");
	if (
		/wrong_api_format|mixed values for 'strict'|tool[s]?\b.*strict|\bstrict\b.*tool|tool parameters? schema|invalid schema for function|structured[_ -]?outputs?\b[^\n]*(?:not (?:supported|available|enabled)|unsupported)|(?:not support|unsupported)[^\n]*structured[_ -]?outputs?\b/i.test(
			messageParts,
		)
	) {
		return true;
	}
	if (model.provider !== "openrouter" || !/^(?:400\s+)?Provider returned error$/i.test(errorMessage)) return false;
	const body = capturedErrorResponse?.bodyJson;
	if (body && typeof body === "object" && "error" in body) {
		const errorBody = body.error;
		if (errorBody && typeof errorBody === "object" && "metadata" in errorBody) {
			const metadata = errorBody.metadata;
			if (metadata && typeof metadata === "object" && "raw" in metadata) {
				const raw = metadata.raw;
				if (typeof raw === "string" ? raw.trim().length > 0 : raw != null) return false;
			}
		}
	}
	return true;
}

function normalizeOpenAIStableId(value: string | undefined, maxLength: number, hashPrefix: string): string | undefined {
	if (!value || value.length === 0) return undefined;
	const wellFormed = value.toWellFormed();
	if (wellFormed.length <= maxLength) return wellFormed;
	return `${hashPrefix}${Bun.hash(wellFormed).toString(36)}`;
}
export function encodeTextSignatureV1(id: string, phase?: TextSignatureV1["phase"]): string {
	const payload: TextSignatureV1 = { v: 1, id };
	if (phase) payload.phase = phase;
	return JSON.stringify(payload);
}

/** Narrows a wire `phase` value to a known {@link AssistantMessagePhase}; unknown values yield `undefined`. */
export function parseAssistantMessagePhase(value: unknown): AssistantMessagePhase | undefined {
	return value === "commentary" || value === "final_answer" || value === "partial_answer" ? value : undefined;
}

export function parseTextSignature(
	signature: string | undefined,
): { id: string; phase?: TextSignatureV1["phase"] } | undefined {
	if (!signature) return undefined;
	if (signature.startsWith("{")) {
		try {
			const parsed = JSON.parse(signature) as Partial<TextSignatureV1>;
			if (parsed.v === 1 && typeof parsed.id === "string") {
				const phase = parseAssistantMessagePhase(parsed.phase);
				if (phase) {
					return { id: parsed.id, phase };
				}
				return { id: parsed.id };
			}
		} catch {
			// Fall through to legacy plain-string handling.
		}
	}
	return { id: signature };
}

export function encodeResponsesToolCallId(callId: string, itemId: string | null | undefined): string {
	const stableItemId = itemId && itemId.length > 0 ? itemId : `fc_${Bun.hash(callId).toString(36)}`;
	return `${callId}|${stableItemId}`;
}

export function normalizeResponsesToolCallIdForTransform(
	id: string,
	model?: Model<Api>,
	source?: AssistantMessage,
): string {
	const sep = id.search(/[\n|]/);
	if (isValidToolCallId(id)) return id;
	const isForeignToolCall =
		source != null && model != null && (source.provider !== model.provider || source.api !== model.api);
	if (isForeignToolCall || sep >= 0 || id.length > 64) {
		const [callId, itemId] = sep > 0 ? [id.slice(0, sep), id.slice(sep + 1)] : [id, undefined];
		const normalizedCallId = sanitizeCodexCallId(callId);
		let normalizedItemId = itemId ? `fc_${Bun.hash(itemId).toString(36)}` : `fc_${Bun.hash(id).toString(36)}`;
		if (normalizedItemId.length > 64) normalizedItemId = normalizedItemId.slice(0, 64);
		return `${normalizedCallId}|${normalizedItemId}`;
	}
	const normalized = normalizeResponsesToolCallId(id);
	return `${normalized.callId}|${normalized.itemId}`;
}

/** Tool family of a Responses call/output item. */
export type ResponsesToolCallKind = "function" | "custom" | "computer" | "video_metadata" | "video_read";

/** Tracking sets for native Responses video tool calls within a single input build. */
export interface ResponsesVideoCallIds {
	readonly metadata: Set<string>;
	readonly read: Set<string>;
}

/** Whether `model` declares native Responses `video_read` tool support. */
export function modelSupportsVideoRead(model: Model<Api>): boolean {
	return model.compat !== undefined && "supportsVideoRead" in model.compat && model.compat.supportsVideoRead === true;
}

/** True when `input` carries any video reference or video-read call/output requiring the `video_read` tool. */
export function hasResponsesVideoItems(input: ResponseInput | undefined): boolean {
	if (!Array.isArray(input)) return false;
	for (const item of input) {
		if (!item || typeof item !== "object") continue;
		if (
			item.type === "video_metadata_call" ||
			item.type === "video_read_call" ||
			item.type === "video_metadata_call_output" ||
			item.type === "video_read_call_output"
		) {
			return true;
		}
		if ("content" in item && Array.isArray(item.content)) {
			for (const part of item.content) {
				if (part && typeof part === "object" && "type" in part && part.type === "input_video_reference") {
					return true;
				}
			}
		}
	}
	return false;
}

/** Tool family of a Responses call item type, or `undefined` for any other item. */
export function responsesToolCallKind(type: unknown): ResponsesToolCallKind | undefined {
	if (type === "function_call") return "function";
	if (type === "custom_tool_call") return "custom";
	if (type === "computer_call") return "computer";
	if (type === "video_metadata_call") return "video_metadata";
	if (type === "video_read_call") return "video_read";
	return undefined;
}

/** Tool family of a Responses call-output item type, or `undefined` for any other item. */
export function responsesToolOutputKind(type: unknown): ResponsesToolCallKind | undefined {
	if (type === "function_call_output") return "function";
	if (type === "custom_tool_call_output") return "custom";
	if (type === "computer_call_output") return "computer";
	if (type === "video_metadata_call_output") return "video_metadata";
	if (type === "video_read_call_output") return "video_read";
	return undefined;
}

function responseInputCallId(item: ResponseInput[number]): string | undefined {
	if (!("call_id" in item)) return undefined;
	return typeof item.call_id === "string" ? item.call_id : undefined;
}

/**
 * Recover executable tool-call blocks omitted from a turn's stored native Responses items.
 *
 * Only calls in the final pairing window count as recorded: `call_id` is not unique across a
 * `dt: false` snapshot, so an earlier round that reused the id must not hide this turn's cut call.
 */
export function pickUnrecordedResponsesToolCalls(
	assistantMsg: AssistantMessage,
	historyItems: readonly Record<string, unknown>[],
): ToolCall[] {
	let hasToolCalls = false;
	for (const block of assistantMsg.content) {
		if (block.type !== "toolCall") continue;
		hasToolCalls = true;
		break;
	}
	if (!hasToolCalls) return [];
	const recordedIds = new Set<string>();
	for (let index = historyItems.length - 1; index >= 0; index--) {
		const item = historyItems[index];
		if (responsesToolOutputKind(item.type) !== undefined) break;
		const role = item.role;
		if ((item.type === "message" || item.type === undefined) && typeof role === "string" && role !== "assistant") {
			break;
		}
		if (responsesToolCallKind(item.type) === undefined || typeof item.call_id !== "string") continue;
		recordedIds.add(sanitizeCodexCallId(item.call_id));
	}
	const missing: ToolCall[] = [];
	for (const block of assistantMsg.content) {
		if (block.type !== "toolCall") continue;
		if (recordedIds.has(sanitizeCodexCallId(block.id))) continue;
		if (
			block.providerMetadata?.type !== "computer" &&
			block.providerMetadata?.type !== "video_metadata" &&
			block.providerMetadata?.type !== "video_read" &&
			isMalformedToolCallName(block.customWireName ?? block.name)
		) {
			continue;
		}
		missing.push(block);
	}
	return missing;
}

/**
 * Convert orphan `function_call_output` / `custom_tool_call_output` items —
 * those whose `call_id` has no matching preceding `function_call` /
 * `custom_tool_call` in the same input — into assistant text notes.
 *
 * The Responses API rejects unpaired outputs with
 * `400 No tool call found for function call output with call_id …`. Orphans
 * sneak in through two paths today:
 *
 * - A previous turn's `providerPayload` snapshot replaces the input array via
 *   the `dt: false` splice (see {@link convertConversationMessages}), wiping
 *   the matching `function_call` while leaving the matching
 *   `function_call_output` queued in a later `toolResult`.
 * - A locally-rejected tool call (argument-validation failure, hook reject,
 *   aborted turn before the call streamed) produces a tool result without a
 *   `function_call` ever landing in any persisted provider payload.
 *
 * Dropping the result loses information the model needs to recover; sending
 * it as-is 400s the request. Folding it into an assistant `message` preserves
 * the payload (call_id + truncated output) while staying within the Responses
 * input grammar. Matches the behavior of {@link transformRequestBody} in the
 * codex provider — issue #1351 / regression of #472.
 */
export function repairOrphanResponsesToolOutputs(input: ResponseInput): ResponseInput {
	const precedingCalls = new Set<string>();
	let repaired: ResponseInput | undefined;
	for (let index = 0; index < input.length; index++) {
		const item = input[index];
		const callKind = responsesToolCallKind(item.type);
		const callId = responseInputCallId(item);
		if (callKind && callId) precedingCalls.add(`${callKind}\0${callId}`);

		const outputKind = responsesToolOutputKind(item.type);
		if (!outputKind || !callId || precedingCalls.has(`${outputKind}\0${callId}`)) {
			repaired?.push(item);
			continue;
		}

		if (!repaired) repaired = input.slice(0, index);
		const toolName =
			outputKind === "computer"
				? "computer"
				: outputKind === "video_metadata" || outputKind === "video_read"
					? "video_read"
					: "tool";
		const rawOutput = "output" in item ? item.output : undefined;
		let text: string;
		if (typeof rawOutput === "string") text = rawOutput;
		else if (rawOutput == null) text = "";
		else {
			try {
				text = JSON.stringify(rawOutput);
			} catch {
				text = String(rawOutput);
			}
		}
		const ORPHAN_OUTPUT_LIMIT = 16_000;
		if (text.length > ORPHAN_OUTPUT_LIMIT) text = `${text.slice(0, ORPHAN_OUTPUT_LIMIT)}\n...[truncated]`;
		repaired.push({
			type: "message",
			role: "assistant",
			content: `[Orphan ${toolName} result; call_id=${callId}]: ${text}`,
		} as ResponseInput[number]);
	}
	return repaired ?? input;
}

/** Placeholder output for a tool call whose result is absent from the input. */
const ORPHAN_TOOL_CALL_PLACEHOLDER =
	"[No tool output recorded: the tool call was interrupted before it produced a result.]";

/**
 * Synthesize a placeholder `function_call_output` / `custom_tool_call_output`
 * for every `function_call` / `custom_tool_call` whose `call_id` has no matching
 * output later in the same input. The Responses API rejects an unpaired call
 * with `400 No tool output found for function call …`.
 *
 * Orphan calls surface when the user branches/navigates the session tree to a
 * node that ends on a tool call (the tool-result child is excluded from the
 * reconstructed history) or when a turn is aborted/crashes after the call
 * streamed but before its result persisted. Dropping the call would erase the
 * assistant's action; a placeholder output keeps the call visible so the model
 * can recover (e.g. re-issue the call). Symmetric to
 * {@link repairOrphanResponsesToolOutputs}.
 */
export function repairOrphanResponsesToolCalls(input: ResponseInput, wrapToolResultJson = false): ResponseInput {
	const laterOutputs = new Set<string>();
	const orphanIndexes = new Set<number>();
	for (let index = input.length - 1; index >= 0; index--) {
		const item = input[index];
		const callId = responseInputCallId(item);
		const outputKind = responsesToolOutputKind(item.type);
		if (outputKind && callId) laterOutputs.add(`${outputKind}\0${callId}`);

		const callKind = responsesToolCallKind(item.type);
		if (callKind && callId && !laterOutputs.has(`${callKind}\0${callId}`)) orphanIndexes.add(index);
	}
	if (orphanIndexes.size === 0) return input;

	const repaired: ResponseInput = [];
	for (let index = 0; index < input.length; index++) {
		const item = input[index];
		if (!orphanIndexes.has(index)) {
			repaired.push(item);
			continue;
		}
		const kind = responsesToolCallKind(item.type);
		const callId = responseInputCallId(item);
		if (!kind || !callId) {
			repaired.push(item);
			continue;
		}
		if (kind === "computer") {
			repaired.push({
				type: "message",
				role: "assistant",
				content: `[Computer call interrupted before a screenshot was recorded; call_id=${callId}]`,
			} as ResponseInput[number]);
			continue;
		}
		if (kind === "video_metadata") {
			repaired.push(item);
			repaired.push({
				type: "video_metadata_call_output",
				execution: "client",
				call_id: callId,
				output: ORPHAN_TOOL_CALL_PLACEHOLDER,
			} as ResponseInput[number]);
			continue;
		}
		if (kind === "video_read") {
			repaired.push(item);
			repaired.push({
				type: "video_read_call_output",
				execution: "client",
				call_id: callId,
				status: "completed",
				output: ORPHAN_TOOL_CALL_PLACEHOLDER,
			} as ResponseInput[number]);
			continue;
		}
		repaired.push(item);
		repaired.push({
			type: kind === "custom" ? "custom_tool_call_output" : "function_call_output",
			call_id: callId,
			output: wrapToolResultJson
				? wrapToolResultAsJson(ORPHAN_TOOL_CALL_PLACEHOLDER, false)
				: ORPHAN_TOOL_CALL_PLACEHOLDER,
		} as ResponseInput[number]);
	}
	return repaired;
}

type ResponsesBatchItemKind = "call" | "output" | "assistant-message" | "other";

/** Classify a Responses input item for tool-call/output batch normalization. */
function classifyResponsesBatchItem(item: object): ResponsesBatchItemKind {
	const type = "type" in item ? item.type : undefined;
	if (responsesToolCallKind(type) !== undefined) return "call";
	if (responsesToolOutputKind(type) !== undefined) return "output";
	const role = "role" in item ? item.role : undefined;
	if (type === "message" && role === "assistant") return "assistant-message";
	return "other";
}

/**
 * Relocate assistant `message` items wedged inside a tool-call → tool-output
 * batch to before the batch, yielding canonical `message(s) → calls → outputs`
 * order. Idempotent; returns the same array reference when nothing moves.
 *
 * OpenAI's Responses API pairs tool outputs by `call_id` and tolerates any item
 * order, but stricter gateways (notably opencode-go's "Console Go") reject a
 * shape where an assistant message interrupts a `function_call` →
 * `function_call_output` run, 400ing with `No tool output found for tool call …`
 * (naming a random call of the batch on each retry). This arises whenever a
 * model streams a trailing text / demoted-thinking block *after* its tool calls:
 * the block-encode path preserves stream order, emitting the message between the
 * calls and the outputs appended afterward. Moving the already-model-owned
 * message ahead of its call batch keeps content identical while satisfying the
 * strict validator. See #8789.
 */
export function hoistInterleavedResponsesToolBatchMessages<T extends object>(items: readonly T[]): T[] {
	const callIdOf = (item: T): string | undefined =>
		"call_id" in item && typeof item.call_id === "string" ? item.call_id : undefined;
	// Does a call with `callId` precede `index` within the same contiguous batch body?
	const hasEarlierBatchCall = (index: number, callId: string): boolean => {
		for (let probe = index - 1; probe >= 0; probe--) {
			const kind = classifyResponsesBatchItem(items[probe]);
			if (kind === "other") return false;
			if (kind === "call" && callIdOf(items[probe]) === callId) return true;
		}
		return false;
	};
	const bucketOf = new Map<number, number>();
	const insertBefore = new Map<number, number[]>();
	for (let index = 0; index < items.length; index++) {
		if (classifyResponsesBatchItem(items[index]) !== "output") continue;
		// Only anchor on the first output of a run.
		if (index > 0 && classifyResponsesBatchItem(items[index - 1]) === "output") continue;
		// Calls the batch still owns further back: the anchor run's outputs, plus
		// any earlier output crossed on the way.
		const pending = new Set<string>();
		for (let probe = index; probe < items.length; probe++) {
			if (classifyResponsesBatchItem(items[probe]) !== "output") break;
			const callId = callIdOf(items[probe]);
			if (callId) pending.add(callId);
		}
		// Walk back over the batch body (calls interleaved with assistant messages).
		// An earlier output is crossed only when it and a call the batch still owns
		// both pair with calls further back — i.e. the output belongs to this same
		// interrupted batch (#13083). Otherwise it closes a completed prior round,
		// whose trailing messages stay put.
		let start = index;
		let sawCall = false;
		const messageIndexes: number[] = [];
		while (start > 0) {
			const item = items[start - 1];
			const kind = classifyResponsesBatchItem(item);
			if (kind === "call") {
				sawCall = true;
				const callId = callIdOf(item);
				if (callId) pending.delete(callId);
			} else if (kind === "output") {
				const callId = callIdOf(item);
				if (!callId || !hasEarlierBatchCall(start - 1, callId)) break;
				let ownsEarlierCall = false;
				for (const owned of pending) {
					if (hasEarlierBatchCall(start - 1, owned)) {
						ownsEarlierCall = true;
						break;
					}
				}
				if (!ownsEarlierCall) break;
				pending.add(callId);
			} else if (kind === "assistant-message") {
				messageIndexes.push(start - 1);
			} else {
				break;
			}
			start -= 1;
		}
		// Nothing to hoist unless a message actually sits among the calls.
		if (!sawCall || messageIndexes.length === 0) continue;
		messageIndexes.reverse();
		const target = insertBefore.get(start) ?? [];
		for (const messageIndex of messageIndexes) {
			// A wider batch can re-collect a message an earlier anchor already
			// scheduled; move it rather than emitting it twice.
			const previousStart = bucketOf.get(messageIndex);
			if (previousStart !== undefined) {
				const previous = insertBefore.get(previousStart);
				const slot = previous?.indexOf(messageIndex) ?? -1;
				if (previous && slot >= 0) previous.splice(slot, 1);
			}
			bucketOf.set(messageIndex, start);
			target.push(messageIndex);
		}
		insertBefore.set(start, target);
	}
	if (bucketOf.size === 0) return items.slice();
	const result: T[] = [];
	for (let index = 0; index < items.length; index++) {
		const pending = insertBefore.get(index);
		if (pending) for (const messageIndex of pending) result.push(items[messageIndex]);
		if (bucketOf.has(index)) continue;
		result.push(items[index]);
	}
	return result;
}

/**
 * Some Responses backends (notably GitHub Copilot) reject the OpenAI image
 * `detail: "original"` value with a 400. When the model does not advertise
 * support for it, degrade `"original"` to `"auto"` so the request still goes
 * through with the closest valid fidelity instead of failing outright. See #2822.
 */
function clampResponsesImageDetail(
	detail: ImageContent["detail"],
	supportsImageDetailOriginal: boolean,
): ResponseInputImage["detail"] {
	const resolved = detail ?? "auto";
	return resolved === "original" && !supportsImageDetailOriginal ? "auto" : resolved;
}

function convertResponsesInputImage(image: ImageContent, supportsImageDetailOriginal: boolean): ResponseInputContent {
	const detail = clampResponsesImageDetail(image.detail, supportsImageDetailOriginal);
	if (image.providerFile?.provider === "openai" && image.providerFile.id) {
		return { type: "input_image", detail, file_id: image.providerFile.id };
	}
	// A valid `url` wins, matching the other wire paths: stale blob `data`
	// must not displace an image the provider can fetch.
	if (image.url) {
		return { type: "input_image", detail, image_url: image.url };
	}
	// An unresolved `blob:sha256:` reference (bare or data-URL-wrapped) must
	// never become a data URL: providers reject it with HTTP 400 and the ref
	// persists in history, failing every later turn. Degrade to a placeholder.
	if (isUnresolvedBlobRef(image.data)) {
		return { type: "input_text", text: UNRESOLVED_BLOB_IMAGE_PLACEHOLDER };
	}
	return {
		type: "input_image",
		detail,
		image_url: `data:${image.mimeType};base64,${image.data}`,
	};
}

const AUDIO_FORMAT_BY_MIME: Record<string, string> = {
	"audio/mpeg": "mp3",
	"audio/mp3": "mp3",
	"audio/wav": "wav",
	"audio/x-wav": "wav",
	"audio/wave": "wav",
	"audio/ogg": "ogg",
	"audio/flac": "flac",
	"audio/x-flac": "flac",
	"audio/mp4": "m4a",
	"audio/x-m4a": "m4a",
	"audio/m4a": "m4a",
	"audio/aac": "aac",
	"audio/webm": "webm",
	"audio/opus": "opus",
	"audio/aiff": "aiff",
	"audio/x-aiff": "aiff",
};

/** Resolve short wire audio format (`wav`, `mp3`, `ogg`, ...) from an audio MIME type. */
export function audioFormatFromMime(mimeType: string): string {
	const lower = mimeType.toLowerCase().split(";")[0]?.trim() ?? "";
	const known = AUDIO_FORMAT_BY_MIME[lower];
	if (known) return known;
	if (lower.startsWith("audio/")) return lower.slice("audio/".length).replace(/^x-/, "");
	return lower || "wav";
}

/** Whether `mimeType`'s short wire format is allowed by an explicit `openaiAudioFormats` allowlist. */
export function isOpenAIAudioFormatAllowed(allowedFormats: readonly string[] | undefined, mimeType: string): boolean {
	if (!allowedFormats || allowedFormats.length === 0) return true;
	return allowedFormats.includes(audioFormatFromMime(mimeType));
}

/** The `input_audio.format` for `mimeType`; that wire part accepts only `wav` and `mp3`. */
export function inputAudioWireFormat(mimeType: string): "wav" | "mp3" | undefined {
	const format = audioFormatFromMime(mimeType);
	return format === "wav" || format === "mp3" ? format : undefined;
}

/** How an OpenAI-compatible wire carries audio, read from the model's compat. */
export interface OpenAIAudioWireOptions {
	audioInputFormat?: "input-audio" | "audio-url";
	allowedAudioFormats?: readonly string[];
}

export function openAIAudioWireOptions(model: Model<Api>): OpenAIAudioWireOptions {
	const compat = model.compat;
	if (compat === undefined) return {};
	return {
		audioInputFormat: "openaiAudioInputFormat" in compat ? compat.openaiAudioInputFormat : undefined,
		allowedAudioFormats: "openaiAudioFormats" in compat ? compat.openaiAudioFormats : undefined,
	};
}

/** The placeholder replacing an audio block the request cannot carry, or `undefined` when it can. */
export function openAIAudioOmission(
	supportsAudio: boolean,
	allowedFormats: readonly string[] | undefined,
	mimeType: string,
): string | undefined {
	if (!supportsAudio) return NON_AUDIO_PLACEHOLDER;
	return isOpenAIAudioFormatAllowed(allowedFormats, mimeType) ? undefined : UNSUPPORTED_AUDIO_FORMAT_PLACEHOLDER;
}

/** Encode an `AudioContent` block as an OpenAI Responses `input_audio` item (`audio_url` / `file_id`, or `input_audio` for OpenRouter). */
export function convertResponsesInputAudio(
	item: AudioContent,
	inputFormat: "input-audio" | "audio-url" = "audio-url",
): ResponseInputContent {
	if (inputFormat === "input-audio") {
		if (isUnresolvedBlobRef(item.data) || !item.data) {
			return { type: "input_text", text: unresolvedBlobPlaceholder("audio") };
		}
		const format = inputAudioWireFormat(item.mimeType);
		if (!format) return { type: "input_text", text: UNSUPPORTED_AUDIO_FORMAT_PLACEHOLDER };
		return { type: "input_audio", input_audio: { data: item.data, format } } satisfies ResponseInputAudio;
	}
	const format: ResponseInputAudioFormat | undefined = item.format
		? item.format.type === "audio/pcm"
			? { type: "audio/pcm", sample_rate: item.format.sampleRate ?? 16_000 }
			: { type: item.format.type as Exclude<ResponseInputAudioFormat, { type: "audio/pcm" }>["type"] }
		: undefined;
	if (item.providerFile?.provider === "openai" && item.providerFile.id) {
		return {
			type: "input_audio",
			file_id: item.providerFile.id,
			...(format ? { format } : {}),
		} satisfies ResponseInputAudioFile;
	}
	if (item.url) {
		return {
			type: "input_audio",
			audio_url: item.url,
			...(format ? { format } : {}),
		} satisfies ResponseInputAudioURL;
	}
	if (isUnresolvedBlobRef(item.data)) {
		return { type: "input_text", text: unresolvedBlobPlaceholder("audio") };
	}
	const audioUrl = `data:${item.mimeType};base64,${item.data}`;
	return { type: "input_audio", audio_url: audioUrl, ...(format ? { format } : {}) } satisfies ResponseInputAudioURL;
}

/** Encode a `VideoReferenceContent` block as an OpenAI Responses client-side `input_video_reference`. */
export function convertResponsesInputVideoReference(item: VideoReferenceContent): ResponseClientVideoReference {
	return {
		type: "input_video_reference",
		execution: "client",
		video_id: item.videoId,
	};
}

/** Encode an inline or URL `VideoDataContent` block as an OpenAI/OpenRouter Responses `input_video` item. */
export function convertResponsesInputVideo(item: VideoDataContent): ResponseInputContent {
	if (isUnresolvedBlobRef(item.data) && !item.url) {
		return { type: "input_text", text: unresolvedBlobPlaceholder("video_data") };
	}
	return {
		type: "input_video",
		video_url: item.url ?? `data:${item.mimeType};base64,${item.data}`,
	} satisfies ResponseInputVideo;
}

export function convertResponsesInputContent(
	content: string | ReadonlyArray<UserContentBlock>,
	supportsImages: boolean,
	supportsImageDetailOriginal: boolean,
	escapeControlTokens = false,
	supportsAudio = false,
	supportsVideoRead = false,
	mediaOptions?: OpenAIAudioWireOptions & { supportsVideo?: boolean },
): ResponseInputContent[] | undefined {
	if (typeof content === "string") {
		if (content.trim().length === 0) return undefined;
		const text = content.toWellFormed();
		return [
			{
				type: "input_text",
				text: escapeControlTokens ? escapeHarmonyControlTokens(text) : text,
			} satisfies ResponseInputText,
		];
	}

	const supportsVideo = mediaOptions?.supportsVideo === true;
	const audioInputFormat = mediaOptions?.audioInputFormat ?? "audio-url";
	const allowedAudioFormats = mediaOptions?.allowedAudioFormats;
	// Text and placeholders keep their order; images follow, then audio and video.
	const normalizedContent: ResponseInputContent[] = [];
	const imageBlocks: ImageContent[] = [];
	const mediaBlocks: ResponseInputContent[] = [];
	let omittedImages = false;
	for (const item of content) {
		if (item.type === "text") {
			const raw = item.text.toWellFormed();
			const text = escapeControlTokens ? escapeHarmonyControlTokens(raw) : raw;
			if (text.trim().length === 0) continue;
			normalizedContent.push({
				type: "input_text",
				text,
			} satisfies ResponseInputText);
		} else if (item.type === "image") {
			if (supportsImages) imageBlocks.push(item);
			else omittedImages = true;
		} else if (item.type === "audio") {
			const omission = openAIAudioOmission(supportsAudio, allowedAudioFormats, item.mimeType);
			if (omission === undefined) {
				mediaBlocks.push(convertResponsesInputAudio(item, audioInputFormat));
			} else {
				normalizedContent.push({
					type: "input_text",
					text: omission,
				} satisfies ResponseInputText);
			}
		} else if (item.type === "video_data" || item.type === "video") {
			const native =
				item.type === "video_data"
					? supportsVideo && convertResponsesInputVideo(item)
					: supportsVideoRead && convertResponsesInputVideoReference(item);
			if (native) {
				mediaBlocks.push(native);
			} else if (item.preview) {
				if (supportsImages) imageBlocks.push(item.preview);
				else omittedImages = true;
			} else {
				normalizedContent.push({
					type: "input_text",
					text: NON_VIDEO_PLACEHOLDER,
				} satisfies ResponseInputText);
			}
		}
	}
	for (const item of imageBlocks) {
		normalizedContent.push(convertResponsesInputImage(item, supportsImageDetailOriginal));
	}
	normalizedContent.push(...mediaBlocks);
	if (omittedImages) {
		normalizedContent.push({
			type: "input_text",
			text: NON_VISION_IMAGE_PLACEHOLDER,
		} satisfies ResponseInputText);
	}
	return normalizedContent.length > 0 ? normalizedContent : undefined;
}

/**
 * Map freeform custom-tool wire names back to the internal tool name for
 * providers that only accept function_call / function_call_output.
 * Built once per request; `apply_patch` → `edit` is the OMP default.
 */
function buildCustomToolWireNameMap(tools: readonly Tool[] | undefined): ReadonlyMap<string, string> | undefined {
	if (!tools?.length) return undefined;
	const map = new Map<string, string>();
	for (const tool of tools) {
		if (tool.customWireName) map.set(tool.customWireName, tool.name);
	}
	return map.size > 0 ? map : undefined;
}

function resolveReplayCustomToolName(wireName: string, wireNameMap: ReadonlyMap<string, string> | undefined): string {
	return wireNameMap?.get(wireName) ?? (wireName === "apply_patch" ? "edit" : wireName);
}

/**
 * Downgrade OpenAI-only custom tool items when the target model does not
 * advertise freeform custom tools (`applyPatchToolType === "freeform"`).
 * No-op (returns the same array reference) when freeform is supported.
 */
function summarizeVideoReplayItemForFallback(item: ResponseInput[number]): string {
	if (item.type === "video_metadata_call") {
		return `[Previous video_read metadata call; call_id=${item.call_id}; video_id=${item.video_id ?? item.file_id ?? "unknown"}]`;
	}
	if (item.type === "video_read_call") {
		const range =
			item.start_seconds !== undefined && item.end_seconds !== undefined
				? `${item.start_seconds}s-${item.end_seconds}s`
				: "segment";
		return `[Previous video_read call; call_id=${item.call_id}; video_id=${item.video_id ?? item.file_id ?? "unknown"}; ${range}]`;
	}
	if (item.type === "video_metadata_call_output") {
		const summary = typeof item.output === "string" ? item.output : (stringifyJson(item.output) ?? "");
		return `[Previous video_read metadata result; call_id=${item.call_id}]: ${summary}`;
	}
	if (item.type === "video_read_call_output") {
		if (typeof item.output === "string") {
			return `[Previous video_read result; call_id=${item.call_id}]: ${item.output}`;
		}
		const frames = item.output.frames?.length ?? 0;
		const audio = item.output.audio ? ", with audio" : "";
		return `[Previous video_read result; call_id=${item.call_id}]: ${frames} frame(s)${audio}`;
	}
	return "";
}

function adaptResponsesReplayItemsForModel(
	input: ResponseInput,
	supportsCustomToolCalls: boolean,
	wireNameMap: ReadonlyMap<string, string> | undefined,
	supportsComputerUse: boolean,
	supportsVideoRead = false,
): ResponseInput {
	if (supportsCustomToolCalls && supportsComputerUse && supportsVideoRead) return input;

	let changed = false;
	const adapted: ResponseInput = [];
	for (const item of input) {
		if (!supportsCustomToolCalls && item.type === "custom_tool_call") {
			changed = true;
			adapted.push({
				type: "function_call",
				...(item.id ? { id: item.id } : {}),
				call_id: item.call_id,
				name: resolveReplayCustomToolName(item.name, wireNameMap),
				arguments: JSON.stringify({ input: item.input }),
				...(item.namespace ? { namespace: item.namespace } : {}),
			});
			continue;
		}
		if (!supportsCustomToolCalls && item.type === "custom_tool_call_output") {
			changed = true;
			adapted.push({
				type: "function_call_output",
				call_id: item.call_id,
				output: item.output,
			});
			continue;
		}
		if (!supportsComputerUse && (item.type === "computer_call" || item.type === "computer_call_output")) {
			changed = true;
			const callId = responseInputCallId(item) ?? "unknown";
			adapted.push({
				type: "message",
				role: "assistant",
				content: `[Previous computer ${item.type === "computer_call" ? "call" : "result"}; call_id=${callId}]: ${stringifyJson(item) ?? ""}`,
			} as ResponseInput[number]);
			continue;
		}
		if (
			!supportsVideoRead &&
			(item.type === "video_metadata_call" ||
				item.type === "video_read_call" ||
				item.type === "video_metadata_call_output" ||
				item.type === "video_read_call_output")
		) {
			changed = true;
			adapted.push({
				type: "message",
				role: "assistant",
				content: summarizeVideoReplayItemForFallback(item),
			} as ResponseInput[number]);
			continue;
		}
		adapted.push(item);
	}
	return changed ? adapted : input;
}

/**
 * Tool-name rule for a host with a `toolNamePrefix` catalog axis: the prefix,
 * and the longest name the host accepts (`tool-call-name-max-length`).
 */
export interface ResponsesToolNaming {
	prefix: string;
	maxLength: number | undefined;
}

/**
 * Wire name of a function tool. It carries the prefix unless the prefixed name
 * would exceed the host's limit. Without a naming rule the name is unchanged.
 */
export function encodeResponsesToolName(name: string, naming: ResponsesToolNaming | undefined): string {
	if (!naming) return name;
	const wire = `${naming.prefix}${name}`;
	return naming.maxLength !== undefined && wire.length > naming.maxLength ? name : wire;
}

export interface BuildResponsesInputOptions<TApi extends Api> {
	model: Model<TApi>;
	context: Context;
	strictResponsesPairing: boolean;
	supportsImageDetailOriginal: boolean;
	systemRole?: "system" | "developer";
	nativeHistory?: {
		/**
		 * Replay same-provider native history. `false` marks a cold provider
		 * session (#489): native items are withheld except remote-compaction
		 * history and assistant turns that carry no server-issued state
		 * ({@link isColdReplayableResponsesTurn}); other turns are rebuilt from
		 * message content.
		 */
		replay: boolean;
		filterReasoning: boolean;
	};
	includeThinkingSignatures?: boolean;
	developerStringContent?: boolean;
	repairOrphanOutputs?: boolean;
	/** Preserve assistant message item IDs from text signatures during fallback replay. */
	preserveAssistantMessageIds?: boolean;
	/**
	 * Synthesize a reasoning item for every replayed assistant turn that carries
	 * content but no reasoning item. Set for DeepSeek-family Responses targets
	 * that reject a thinking-mode continuation lacking `reasoning_text`.
	 */
	requiresReasoningReplayForAllTurns?: boolean;
	/** As {@link requiresReasoningReplayForAllTurns}, but only for turns that contain a tool call. */
	requiresReasoningReplayForToolCalls?: boolean;
	/** Naming rule for rebuilt `function_call` names; see {@link ResponsesToolNaming}. */
	toolNaming?: ResponsesToolNaming;
	/**
	 * Replay no earlier turn's encrypted reasoning: the request retrying a
	 * refused replay ({@link isOpenAIResponsesRefusedEncryptedReasoningError}).
	 * Without it, only turns before the latest
	 * {@link OpenAIResponsesHistoryPayload.encryptedReasoningFloor} lose theirs.
	 */
	dropEncryptedReasoning?: boolean;
	/** Builds the `additional_tools` item a developer message carrying `additionalTools` stands for. */
	additionalToolsItem?: (tools: Tool[]) => ResponseInput[number];
}

/** A reasoning item carrying an opaque server-issued `encrypted_content` blob. */
function isEncryptedReasoningItem(item: object | undefined): boolean {
	return (
		item !== undefined &&
		"type" in item &&
		item.type === "reasoning" &&
		"encrypted_content" in item &&
		typeof item.encrypted_content === "string"
	);
}

/** Whether a built request replays any encrypted reasoning blob. */
export function replaysEncryptedReasoning(input: ResponseInput | string | undefined): boolean {
	return Array.isArray(input) && input.some(isEncryptedReasoningItem);
}

/**
 * Escape reserved Harmony control tokens in the free-text fields of replayed
 * Responses input items: user/developer/system text, tool-result output,
 * assistant message text, and tool-call payloads.
 *
 * Tool-call items are covered deliberately. The original #6913 fix skipped
 * model-owned items on the theory that they carry no client data — but a model
 * legitimately writing *about* Harmony samples `<|channel|>` etc. into its own
 * `function_call.arguments`, and a full-transcript replay (stale or blocked
 * previous_response_id, provider fallback) feeds those bytes back as input,
 * which gpt-5.x reject with invalid_prompt / "Request blocked", permanently
 * poisoning the session. `arguments` is a JSON document, so it uses
 * {@link escapeHarmonyControlTokensInJson} to stay parseable. Reasoning items
 * are left untouched: `encrypted_content` is opaque and plaintext summaries
 * are never rendered back into the prompt.
 *
 * Native history replay pushes stored `providerPayload` items straight onto the
 * wire, bypassing {@link convertResponsesInputContent}; without this a stored
 * `input_text` carrying `<|channel|>analysis` still reaches gpt-5.x raw (#6913).
 * Callers gate on {@link isHarmonyDialectModel}. Items are copied, not mutated.
 */
export function escapeReplayedControlTokens(items: ResponseInput): ResponseInput {
	return items.map(item => {
		if (item.type === "function_call_output") {
			return typeof item.output === "string"
				? { ...item, output: escapeHarmonyControlTokens(item.output) }
				: {
						...item,
						output: item.output.map(part =>
							part.type === "input_text" ? { ...part, text: escapeHarmonyControlTokens(part.text) } : part,
						),
					};
		}
		if (item.type === "custom_tool_call_output") {
			return typeof item.output === "string"
				? { ...item, output: escapeHarmonyControlTokens(item.output) }
				: {
						...item,
						output: item.output.map(part =>
							part.type === "input_text" ? { ...part, text: escapeHarmonyControlTokens(part.text) } : part,
						),
					};
		}
		if (item.type === "function_call") {
			return typeof item.arguments === "string"
				? { ...item, arguments: escapeHarmonyControlTokensInJson(item.arguments) }
				: item;
		}
		if (item.type === "custom_tool_call") {
			return typeof item.input === "string" ? { ...item, input: escapeHarmonyControlTokens(item.input) } : item;
		}
		// EasyInputMessage may omit `type` (`{ role, content }`); the responses
		// server persists it verbatim, so treat missing type as a message too.
		const isTypedMessage = item.type === "message" || item.type === undefined;
		if (!isTypedMessage || !("role" in item) || !("content" in item)) return item;
		if (item.role === "assistant") {
			// Assistant output text is model-owned but equally capable of carrying
			// control tokens as data. `status` discriminates ResponseOutputMessage.
			if ("status" in item && Array.isArray(item.content)) {
				return {
					...item,
					content: item.content.map(part =>
						part.type === "output_text"
							? { ...part, text: escapeHarmonyControlTokens(part.text) }
							: part.type === "refusal"
								? { ...part, refusal: escapeHarmonyControlTokens(part.refusal) }
								: part,
					),
				};
			}
			return item;
		}
		const content = item.content;
		if (typeof content === "string") {
			return { ...item, content: escapeHarmonyControlTokens(content) };
		}
		if (Array.isArray(content)) {
			return {
				...item,
				content: content.map(part =>
					part.type === "input_text" ? { ...part, text: escapeHarmonyControlTokens(part.text) } : part,
				),
			};
		}
		return item;
	});
}

/**
 * Whether a same-provider assistant turn may replay its native items while the
 * provider session is still cold (#489). A cold session rebuilds turns from
 * message content because some backends bind native items to one connection
 * (GitHub Copilot: `401 input item does not belong to this connection`, #488).
 * Binding needs server-issued state that survives replay sanitization: an
 * `encrypted_content` blob or an item id. A turn with neither, whose every
 * reasoning item carries plaintext `reasoning_text`, has nothing to bind and is
 * exactly what the server receives once the session warms; rebuilding it would
 * drop that reasoning and change the prompt prefix the server cached.
 * Summary-only reasoning keeps the rebuild: it is no evidence of a server that
 * returns plaintext reasoning.
 */
export function isColdReplayableResponsesTurn(items: ResponseInput): boolean {
	let hasReasoning = false;
	for (const item of items) {
		if ("id" in item && typeof item.id === "string") return false;
		if ("encrypted_content" in item && typeof item.encrypted_content === "string") return false;
		if (item.type !== "reasoning") continue;
		if (!item.content?.some(part => part.type === "reasoning_text")) return false;
		hasReasoning = true;
	}
	return hasReasoning;
}

/**
 * The native Responses history items a request for `model` would replay from
 * this assistant turn, or `undefined` when the turn was produced by another
 * api, model or provider and its payload cannot go back on the wire at all.
 */
export function getNativeResponsesHistoryItems(
	message: AssistantMessage,
	model: Pick<Model, "api" | "provider" | "id"> | null | undefined,
): Array<Record<string, unknown>> | undefined {
	if (!model || message.api !== model.api || message.model !== model.id) return undefined;
	return getOpenAIResponsesHistoryItems(message.providerPayload, model.provider, message.provider);
}

/**
 * The history items a request for `model` puts back on the wire for this turn,
 * after the payload sanitizer keeps the replayable output in them, or
 * `undefined` when the turn is rebuilt from `content` instead: another api,
 * model or provider, no payload at all, or a payload the sanitizer empties.
 *
 * This is the request builder's own input to the replay decision. It asks only
 * that replayable assistant output survives ({@link
 * sanitizeOpenAIResponsesAssistantHistoryItemsForReplay} returns `undefined`
 * for a hidden-empty turn), never for the reasoning the tokenizer prices: an
 * answer-only payload replays natively with no reasoning item in it.
 */
export function getReplayableNativeResponsesHistoryItems(
	message: AssistantMessage,
	model: Pick<Model, "api" | "provider" | "id"> | null | undefined,
): ResponseInput | undefined {
	const items = getNativeResponsesHistoryItems(message, model);
	if (!items) return undefined;
	return sanitizeOpenAIResponsesAssistantHistoryItemsForReplay(items);
}

/**
 * Whether a request puts those items on the wire: a warm provider session
 * always does, a cold one (`nativeHistoryReplay` false) only when nothing in
 * them is bound to one connection ({@link isColdReplayableResponsesTurn}).
 */
export function replaysNativeResponsesTurn(replay: ResponseInput, nativeHistoryReplay: boolean): boolean {
	return nativeHistoryReplay || isColdReplayableResponsesTurn(replay);
}

/**
 * Whether a request for `model` replays this assistant turn's native Responses
 * history, so the turn reaches the wire as `providerPayload` items and its
 * `content` blocks are not sent at all. The one replay decision shared by
 * request accounting (the tokenizer's local count) and context maintenance
 * (`/shake`), mirroring `buildResponsesInput`'s assistant branch.
 *
 * How many tokens that replay costs is a separate question the tokenizer
 * answers from the same items: a payload without a reasoning item replays
 * without any reasoning to price.
 *
 * `buildResponsesInput` decides this inline; it can adopt these helpers once
 * its extra concerns (rebuilding calls cut by the output limit, hidden-empty
 * suppression) move with them.
 */
export function replaysNativeResponsesHistory(
	message: AssistantMessage,
	model: Pick<Model, "api" | "provider" | "id"> | null | undefined,
	options: { nativeHistoryReplay?: boolean } = {},
): boolean {
	const replay = getReplayableNativeResponsesHistoryItems(message, model);
	return replay !== undefined && replaysNativeResponsesTurn(replay, options.nativeHistoryReplay ?? true);
}

export function buildResponsesInput<TApi extends Api>(options: BuildResponsesInputOptions<TApi>): ResponseInput {
	const messages: ResponseInput = [];
	const systemPrompts = options.systemRole ? normalizeSystemPrompts(options.context.systemPrompt) : [];
	for (const systemPrompt of systemPrompts) {
		messages.push({ role: options.systemRole as "system" | "developer", content: systemPrompt });
	}

	// Compat is resolved by the catalog (e.g. Copilot / xai-oauth reject
	// `detail: "original"`). Do not re-branch on provider id here.
	const supportsImageDetailOriginal = options.supportsImageDetailOriginal;
	// Freeform custom tools (`custom_tool_call`) only when the catalog says so;
	// same gate as tool conversion (`applyPatchToolType === "freeform"`).
	const supportsCustomToolCalls = options.model.applyPatchToolType === "freeform";
	const customToolWireNameMap = supportsCustomToolCalls
		? undefined
		: buildCustomToolWireNameMap(options.context.tools);
	const supportsAudio = sendsAudioInputOnWire(options.model);
	const supportsVideo = sendsVideoInputOnWire(options.model);
	const supportsVideoRead = modelSupportsVideoRead(options.model);
	const audioWire = openAIAudioWireOptions(options.model);
	const knownCallIds = new Set<string>();
	const customCallIds = new Set<string>();
	const computerCallIds = new Set<string>();
	const videoCallIds: ResponsesVideoCallIds = { metadata: new Set<string>(), read: new Set<string>() };
	const pendingToolResultMedia: ResponseInputContent[] = [];
	const flushPendingToolResultMedia = (): void => {
		if (pendingToolResultMedia.length === 0) return;
		messages.push({ role: "user", content: pendingToolResultMedia.splice(0) });
	};
	// A request-level `filterReasoningHistory` override removes the reasoning
	// slot that same-model reasoning from another host would be carried into;
	// the transform demotes it to text instead.
	const filteredCompat =
		options.nativeHistory?.filterReasoning && options.model.compat && "filterReasoningHistory" in options.model.compat
			? { ...options.model.compat, filterReasoningHistory: true }
			: options.model.compat;
	// Call-id bookkeeping is incremental; rescanning `messages` after every native
	// replay made request building O(turns × items). `messageCallIds` mirrors the
	// call ids present in `messages`. `unpushedCallIds` holds ids the assistant
	// converter registered in `knownCallIds` whose items were then dropped: a
	// native replay resets `knownCallIds` to exactly the ids in `messages`.
	const messageCallIds = new Set<string>();
	const unpushedCallIds = new Set<string>();
	const recordPushedCallIds = (items: ResponseInput): void => {
		for (const item of items) {
			const kind = responsesToolCallKind(item.type);
			if (kind === undefined) continue;
			const callId = responseInputCallId(item);
			if (!callId) continue;
			knownCallIds.add(callId);
			messageCallIds.add(callId);
			unpushedCallIds.delete(callId);
			if (kind === "custom") customCallIds.add(callId);
			else if (kind === "computer") computerCallIds.add(callId);
			else if (kind === "video_metadata") videoCallIds.metadata.add(callId);
			else if (kind === "video_read") videoCallIds.read.add(callId);
		}
	};
	const pushNativeReplayItems = (items: ResponseInput): void => {
		messages.push(...items);
		for (const id of unpushedCallIds) knownCallIds.delete(id);
		unpushedCallIds.clear();
		recordPushedCallIds(items);
	};
	const transformedMessages = transformMessages(
		options.context.messages,
		options.model,
		normalizeResponsesToolCallIdForTransform,
		{
			targetCompat: filteredCompat,
		},
	);
	const filterReasoning = <T extends { type?: string }>(items: T[], dropEncrypted: boolean): T[] =>
		options.nativeHistory?.filterReasoning
			? items.filter(item => item?.type !== "reasoning")
			: dropEncrypted
				? items.filter(item => !isEncryptedReasoningItem(item))
				: items;
	// Turns before this index replay no encrypted reasoning: the server refused
	// it once, and the turn that recovered (it carries the floor marker) was
	// requested without it. Later turns' blobs were issued after the refusal.
	let encryptedReasoningFloor = options.dropEncryptedReasoning ? transformedMessages.length : 0;
	for (let index = transformedMessages.length - 1; index > encryptedReasoningFloor; index--) {
		const candidate = transformedMessages[index];
		const payload = candidate.role === "assistant" ? candidate.providerPayload : undefined;
		if (payload?.type === "openaiResponsesHistory" && payload.encryptedReasoningFloor === true) {
			encryptedReasoningFloor = index;
			break;
		}
	}
	const includeThinkingSignatures = options.includeThinkingSignatures ?? options.nativeHistory?.replay ?? true;
	// Harmony-server models (gpt-5.x) reject requests whose input data reproduces
	// reserved control-token spellings; escape the transport copy of untrusted
	// user/tool text so ordinary docs, code, or grep results cannot poison the
	// session (#6913). The persisted transcript is never touched.
	const escapeControlTokens = isHarmonyDialectModel(options.model);

	let msgIndex = 0;
	for (let position = 0; position < transformedMessages.length; position++) {
		const msg = transformedMessages[position];
		if (msg.role !== "toolResult") flushPendingToolResultMedia();
		const dropEncryptedReasoning = position < encryptedReasoningFloor;
		if (msg.role === "developer" && msg.additionalTools) {
			if (options.additionalToolsItem) messages.push(options.additionalToolsItem(msg.additionalTools));
			continue;
		}
		if (msg.role === "user" || msg.role === "developer") {
			const providerPayload = (msg as { providerPayload?: AssistantMessage["providerPayload"] }).providerPayload;
			const historyItems = options.nativeHistory
				? getOpenAIResponsesHistoryItems(providerPayload, options.model.provider)
				: undefined;
			const shouldReplayPayloadItems =
				options.nativeHistory?.replay ||
				(historyItems?.some(item => {
					if (!item || typeof item !== "object") return false;
					const candidate = item as { type?: unknown };
					return candidate.type === "compaction" || candidate.type === "compaction_summary";
				}) ??
					false);
			if (historyItems && shouldReplayPayloadItems) {
				const sanitizedItems = sanitizeOpenAIResponsesHistoryItemsForReplay(
					filterReasoning(historyItems, dropEncryptedReasoning),
					{
						supportsImageDetailOriginal,
						supportsComputerUse: options.model.supportsComputerUse === true,
					},
				);
				const replayItems = adaptResponsesReplayItemsForModel(
					sanitizedItems,
					supportsCustomToolCalls,
					customToolWireNameMap,
					options.model.supportsComputerUse === true,
					supportsVideoRead,
				);
				pushNativeReplayItems(escapeControlTokens ? escapeReplayedControlTokens(replayItems) : replayItems);
				msgIndex++;
				continue;
			}
			const content = convertResponsesInputContent(
				msg.content,
				options.model.input.includes("image"),
				supportsImageDetailOriginal,
				escapeControlTokens,
				supportsAudio,
				supportsVideoRead,
				{ supportsVideo, ...audioWire },
			);
			if (!content) continue;
			const developerText =
				options.developerStringContent && msg.role === "developer" && typeof msg.content === "string"
					? msg.content.toWellFormed()
					: undefined;
			messages.push({
				role: "user",
				content:
					developerText !== undefined
						? escapeControlTokens
							? escapeHarmonyControlTokens(developerText)
							: developerText
						: content,
			});
		} else if (msg.role === "assistant") {
			const assistantMsg = msg as AssistantMessage;
			// Providers replay stale native items even when the current request has
			// disabled native replay (cold session state, filter policy). Consult
			// the payload sanitizer directly so hidden-empty turns are recognized
			// on both the warm and cold paths.
			const providerPayload =
				assistantMsg.api === options.model.api && assistantMsg.model === options.model.id
					? getOpenAIResponsesHistoryPayload(
							assistantMsg.providerPayload,
							options.model.provider,
							assistantMsg.provider,
						)
					: undefined;
			const nativeReplayEnabled = options.nativeHistory?.replay === true;
			const historyItems = providerPayload?.items;
			let suppressHiddenEmptyFallback = false;
			if (historyItems) {
				const rawSanitizedHistoryItems = sanitizeOpenAIResponsesAssistantHistoryItemsForReplay(
					filterReasoning(historyItems, dropEncryptedReasoning),
					{
						supportsImageDetailOriginal,
						supportsComputerUse: options.model.supportsComputerUse === true,
					},
				);
				const replayNativeItems =
					nativeReplayEnabled ||
					(options.nativeHistory !== undefined &&
						rawSanitizedHistoryItems !== undefined &&
						isColdReplayableResponsesTurn(rawSanitizedHistoryItems));
				if (replayNativeItems && rawSanitizedHistoryItems) {
					const nativeItems = adaptResponsesReplayItemsForModel(
						rawSanitizedHistoryItems,
						supportsCustomToolCalls,
						customToolWireNameMap,
						options.model.supportsComputerUse === true,
						supportsVideoRead,
					);
					// Calls cut by the output limit have no native item: rebuild them the way the cold path
					// encodes calls (wire tool names included), and before the required-reasoning repair, so a
					// turn whose only call was cut still counts as one that calls a tool.
					const missingCalls = pickUnrecordedResponsesToolCalls(assistantMsg, historyItems);
					const turnItems =
						missingCalls.length > 0
							? [
									...nativeItems,
									...convertResponsesAssistantMessage(
										{ ...assistantMsg, content: missingCalls },
										options.model,
										msgIndex,
										knownCallIds,
										false,
										customCallIds,
										false,
										supportsCustomToolCalls,
										customToolWireNameMap,
										computerCallIds,
										false,
										false,
										options.toolNaming,
										videoCallIds,
									),
								]
							: nativeItems;
					const sanitizedHistoryItems = ensureRequiredResponsesReasoningReplay(
						turnItems,
						assistantMsg.stopReason,
						options.requiresReasoningReplayForAllTurns ?? false,
						options.requiresReasoningReplayForToolCalls ?? false,
					);
					// Model-owned replay items can carry reserved control-token
					// spellings as data (the model writing *about* Harmony); escape the
					// transport copy just like client turns.
					const wireItems = escapeControlTokens
						? escapeReplayedControlTokens(sanitizedHistoryItems)
						: sanitizedHistoryItems;
					if (providerPayload?.dt) {
						pushNativeReplayItems(wireItems);
					} else {
						messages.splice(0, messages.length, ...wireItems);
						knownCallIds.clear();
						customCallIds.clear();
						computerCallIds.clear();
						videoCallIds.metadata.clear();
						videoCallIds.read.clear();
						messageCallIds.clear();
						unpushedCallIds.clear();
						recordPushedCallIds(wireItems);
					}
					msgIndex++;
					continue;
				}
				if (!rawSanitizedHistoryItems) suppressHiddenEmptyFallback = true;
			}

			const convertedOutputItems = convertResponsesAssistantMessage(
				assistantMsg,
				options.model,
				msgIndex,
				knownCallIds,
				// A thinking signature embeds the turn's reasoning item, blob included.
				suppressHiddenEmptyFallback || dropEncryptedReasoning ? false : includeThinkingSignatures,
				customCallIds,
				options.preserveAssistantMessageIds,
				supportsCustomToolCalls,
				customToolWireNameMap,
				computerCallIds,
				options.requiresReasoningReplayForAllTurns ?? false,
				options.requiresReasoningReplayForToolCalls ?? false,
				options.toolNaming,
				videoCallIds,
			);
			const outputItems = suppressHiddenEmptyFallback
				? sanitizeOpenAIResponsesAssistantFallbackItemsForReplay(convertedOutputItems)
				: convertedOutputItems;
			if (outputItems !== convertedOutputItems) {
				// The converter registered every call id it emitted; remember the ones
				// the fallback sanitizer may drop so a later native replay forgets them.
				for (const item of convertedOutputItems) {
					if (responsesToolCallKind(item.type) === undefined) continue;
					const callId = responseInputCallId(item);
					if (callId && !messageCallIds.has(callId)) unpushedCallIds.add(callId);
				}
			}
			if (outputItems.length === 0) continue;
			const pushedItems = escapeControlTokens ? escapeReplayedControlTokens(outputItems) : outputItems;
			messages.push(...pushedItems);
			recordPushedCallIds(pushedItems);
		} else if (msg.role === "toolResult") {
			appendResponsesToolResultMessages(
				messages,
				msg,
				options.model,
				options.strictResponsesPairing,
				supportsImageDetailOriginal,
				knownCallIds,
				customCallIds,
				supportsCustomToolCalls,
				computerCallIds,
				videoCallIds,
				pendingToolResultMedia,
			);
		}
		msgIndex++;
	}
	flushPendingToolResultMedia();

	// Repair orphan outputs/calls first: both can inject an assistant `message`
	// (an `[Orphan … result]` note, a `[Computer call interrupted …]` note) in
	// place of, or beside, a tool item — wedging it between another call's
	// `function_call` and `function_call_output`. Hoist runs last so it relocates
	// any wedged message — model-streamed or repair-injected — out of the batch,
	// preserving the Responses call→output pairing (#11473, extends #8789).
	const withRepairedOutputs = options.repairOrphanOutputs ? repairOrphanResponsesToolOutputs(messages) : messages;
	const wrapToolResultJson =
		options.model.compat !== undefined &&
		"wrapToolResultJson" in options.model.compat &&
		options.model.compat.wrapToolResultJson;
	const withRepairedCalls = repairOrphanResponsesToolCalls(withRepairedOutputs, wrapToolResultJson);
	const hoisted = hoistInterleavedResponsesToolBatchMessages(withRepairedCalls);
	return stripUnpairedOpenAIResponsesComputerReasoningIdsForReplay(hoisted);
}

type ResponsesReplayAssistantMessage = Omit<ResponseOutputMessage, "id"> & { id?: string };

function parseResponseReasoningReplayItem(signature: string | undefined): ResponseReasoningItem | undefined {
	if (!signature) return undefined;
	try {
		const parsed = JSON.parse(signature) as unknown;
		if (!parsed || typeof parsed !== "object") return undefined;
		if (!("type" in parsed) || parsed.type !== "reasoning") return undefined;
		if (!("id" in parsed) || typeof parsed.id !== "string") return undefined;
		return parsed as ResponseReasoningItem;
	} catch {
		return undefined;
	}
}

function createSyntheticResponsesReasoningItem(
	text = SYNTHETIC_REASONING_REPLAY_PLACEHOLDER,
	id?: string,
): ResponseReasoningItem {
	const item = {
		type: "reasoning",
		...(id ? { id } : {}),
		summary: [],
		content: [{ type: "reasoning_text", text }],
	} satisfies Omit<ResponseReasoningItem, "id"> & Partial<Pick<ResponseReasoningItem, "id">>;
	// The vendored SDK type marks `id` required; the wire accepts its absence.
	return item as ResponseReasoningItem;
}

/**
 * Fill a replayed reasoning item's missing `reasoning_text` for targets that
 * require it on every replayed turn (DeepSeek family, #10690). Servers that
 * stream reasoning as summary text return summary-only items; a warm session
 * replays them natively, so without this the wire carries no `reasoning_text`
 * while the cold rebuild of the same turn does (#14288). The summary is the
 * same text the cold path carries from the thinking block. Items carrying
 * `encrypted_content` are the server's opaque reasoning and replay untouched:
 * OpenRouter sets the tool-call requirement for every reasoning model, and its
 * OpenAI-family items must not gain a summary posing as raw reasoning text.
 */
function withRequiredReasoningText(item: ResponseReasoningItem): ResponseReasoningItem {
	if (typeof item.encrypted_content === "string") return item;
	if (item.content?.some(part => part.type === "reasoning_text" && part.text.trim().length > 0)) return item;
	const summaryText = (item.summary ?? [])
		.map(part => part.text)
		.filter(text => text.trim().length > 0)
		.join("\n\n");
	return {
		...item,
		content: [{ type: "reasoning_text", text: summaryText || SYNTHETIC_REASONING_REPLAY_PLACEHOLDER }],
	};
}

function isResponsesAssistantTurnBoundary(item: ResponseInput[number]): boolean {
	if (responsesToolOutputKind(item.type) !== undefined) return true;
	if (item.type === "compaction") return true;
	return "role" in item && item.role !== "assistant";
}

function ensureRequiredResponsesReasoningReplay(
	items: ResponseInput,
	stopReason: AssistantMessage["stopReason"],
	requiresAllTurns: boolean,
	requiresToolCalls: boolean,
): ResponseInput {
	if (stopReason === "error" || (!requiresAllTurns && !requiresToolCalls)) return items;

	const repaired: ResponseInput = [];
	let changed = false;
	let turnStart = 0;
	for (let index = 0; index <= items.length; index++) {
		if (index < items.length && !isResponsesAssistantTurnBoundary(items[index])) continue;

		let hasContent = false;
		let hasReasoning = false;
		let hasToolCall = false;
		for (let turnIndex = turnStart; turnIndex < index; turnIndex++) {
			const item = items[turnIndex];
			if (item.type === "reasoning") {
				hasReasoning = true;
				continue;
			}
			hasContent = true;
			if (classifyResponsesBatchItem(item) === "call") hasToolCall = true;
		}
		const required = hasContent && (requiresAllTurns || (requiresToolCalls && hasToolCall));
		if (required && !hasReasoning) {
			repaired.push(createSyntheticResponsesReasoningItem());
			changed = true;
		}
		for (let turnIndex = turnStart; turnIndex < index; turnIndex++) {
			const item = items[turnIndex];
			const replayed = required && item.type === "reasoning" ? withRequiredReasoningText(item) : item;
			if (replayed !== item) changed = true;
			repaired.push(replayed);
		}
		if (index < items.length) repaired.push(items[index]);
		turnStart = index + 1;
	}
	return changed ? repaired : items;
}

export function convertResponsesAssistantMessage<TApi extends Api>(
	assistantMsg: AssistantMessage,
	model: Model<TApi>,
	msgIndex: number,
	knownCallIds: Set<string>,
	includeThinkingSignatures = true,
	customCallIds?: Set<string>,
	preserveMessageIds = false,
	supportsCustomToolCalls = true,
	customToolWireNameMap?: ReadonlyMap<string, string>,
	computerCallIds?: Set<string>,
	requiresReasoningReplayForAllTurns = false,
	requiresReasoningReplayForToolCalls = false,
	toolNaming?: ResponsesToolNaming,
	videoCallIds?: ResponsesVideoCallIds,
): ResponseInput {
	const outputItems: ResponseInput = [];
	let unsignedTextBlocks = 0;
	const hasReplayableReasoningItem =
		includeThinkingSignatures &&
		assistantMsg.stopReason !== "error" &&
		assistantMsg.content.some(
			block => block.type === "thinking" && parseResponseReasoningReplayItem(block.thinkingSignature) !== undefined,
		);
	const isDifferentModel =
		assistantMsg.model !== model.id && assistantMsg.provider === model.provider && assistantMsg.api === model.api;
	// DeepSeek-family Responses targets (e.g. opencode-go) reject a thinking-mode
	// continuation whose replayed assistant turns carry no reasoning item: "The
	// reasoning_text in the thinking mode must be passed back to the API." After a
	// cross-model prewalk hand-off or a compaction that drops the native replay
	// payload, the block re-encode below demotes reasoning to text and emits no
	// reasoning item. Track reasoning emission so a placeholder can be synthesized,
	// mirroring the chat-completions `requiresReasoningContentForAllAssistantTurns`
	// empty-`reasoning_content` safety net.
	const requiresReasoningItem =
		assistantMsg.stopReason !== "error" &&
		(requiresReasoningReplayForAllTurns ||
			(requiresReasoningReplayForToolCalls && assistantMsg.content.some(block => block.type === "toolCall")));
	// A demoted block belongs in the required reasoning item OR in the visible
	// fallback, never both. Native and carried items take precedence.
	const synthesizeReasoning =
		requiresReasoningItem && !hasReplayableReasoningItem && !assistantMsg.content.some(isCarriedReasoning);
	const carriedReasoningTexts: string[] = [];
	let synthesizedReasoningItemId: string | undefined;

	for (const block of assistantMsg.content) {
		if (block.type === "thinking" && assistantMsg.stopReason !== "error") {
			if (synthesizeReasoning) {
				if (block.itemId) synthesizedReasoningItemId ??= block.itemId;
				if (!isReasoningPlaceholder(block.thinking)) carriedReasoningTexts.push(block.thinking);
			}
			// Reasoning carried from another host of the same model has no stored
			// item (its id belonged to that host). Its plaintext item references no
			// server state, so it replays on a cold session too.
			if (isCarriedReasoning(block)) {
				outputItems.push(createSyntheticResponsesReasoningItem(block.thinking));
				continue;
			}
			if (!includeThinkingSignatures) {
				continue;
			}
			const reasoningItem = parseResponseReasoningReplayItem(block.thinkingSignature);
			if (reasoningItem) {
				outputItems.push(requiresReasoningItem ? withRequiredReasoningText(reasoningItem) : reasoningItem);
			}
			continue;
		}

		if (block.type === "text") {
			const demotedThinking = synthesizeReasoning ? demotedThinkingSource(block) : undefined;
			if (demotedThinking !== undefined) {
				if (!isReasoningPlaceholder(demotedThinking)) carriedReasoningTexts.push(demotedThinking);
				continue;
			}
			const parsedSignature = parseTextSignature(block.textSignature);
			let msgId = parsedSignature?.id;
			if (!msgId) {
				if (hasReplayableReasoningItem) {
					// Distinct ids per unsigned block: several text blocks in one message
					// (cross-provider replay downgrades thinking → text) must not share an id.
					msgId = unsignedTextBlocks === 0 ? `msg_${msgIndex}` : `msg_${msgIndex}_${unsignedTextBlocks}`;
					unsignedTextBlocks += 1;
				}
			} else if (!preserveMessageIds && !hasReplayableReasoningItem) {
				// Without the matching reasoning item the server rejects replayed
				// item ids (#4173) — drop them regardless of shape, including
				// legacy plain-string signatures that would otherwise fall into
				// the >64-char hash branch and fabricate a bogus msg_ id.
				msgId = undefined;
			} else {
				msgId = truncateResponseItemId(msgId, "msg");
			}
			const messageItem: ResponsesReplayAssistantMessage = {
				type: "message",
				role: "assistant",
				content: [{ type: "output_text", text: block.text.toWellFormed(), annotations: [] }],
				status: "completed",
				...(msgId ? { id: msgId } : {}),
				...(parsedSignature?.phase ? { phase: parsedSignature.phase } : {}),
			};
			outputItems.push(messageItem as ResponseInput[number]);
			continue;
		}

		if (block.type !== "toolCall") {
			continue;
		}

		if (block.providerMetadata?.type === "computer") {
			if (model.supportsComputerUse !== true) {
				const callId = normalizeResponsesToolCallId(block.id, "ctc").callId;
				outputItems.push({
					type: "message",
					role: "assistant",
					content: `[Previous computer call; call_id=${callId}]: ${stringifyJson(block.providerMetadata.actions) ?? ""}`,
				} as ResponseInput[number]);
				continue;
			}
			const normalized = normalizeResponsesToolCallId(block.id, "ctc");
			knownCallIds.add(normalized.callId);
			computerCallIds?.add(normalized.callId);
			outputItems.push({
				type: "computer_call",
				id: block.providerMetadata.providerItemId,
				call_id: normalized.callId,
				actions: cloneJsonTree(block.providerMetadata.actions),
				pending_safety_checks: cloneJsonTree(block.providerMetadata.pendingSafetyChecks),
				status: "completed",
			} as ResponseInput[number]);
			continue;
		}
		if (block.providerMetadata?.type === "video_metadata") {
			const callId = normalizeResponsesToolCallId(block.id).callId;
			if (!modelSupportsVideoRead(model)) {
				outputItems.push({
					type: "message",
					role: "assistant",
					content: `[Previous video_read metadata call; call_id=${callId}; video_id=${block.providerMetadata.videoId ?? block.providerMetadata.fileId ?? "unknown"}]`,
				} as ResponseInput[number]);
				continue;
			}
			knownCallIds.add(callId);
			videoCallIds?.metadata.add(callId);
			outputItems.push({
				type: "video_metadata_call",
				id: block.providerMetadata.providerItemId,
				call_id: callId,
				execution: block.providerMetadata.execution,
				...(block.providerMetadata.videoId !== undefined ? { video_id: block.providerMetadata.videoId } : {}),
				...(block.providerMetadata.fileId !== undefined ? { file_id: block.providerMetadata.fileId } : {}),
			} as ResponseInput[number]);
			continue;
		}
		if (block.providerMetadata?.type === "video_read") {
			const callId = normalizeResponsesToolCallId(block.id).callId;
			if (!modelSupportsVideoRead(model)) {
				outputItems.push({
					type: "message",
					role: "assistant",
					content: `[Previous video_read call; call_id=${callId}; video_id=${block.providerMetadata.videoId ?? block.providerMetadata.fileId ?? "unknown"}; ${block.providerMetadata.startSeconds}s-${block.providerMetadata.endSeconds}s]`,
				} as ResponseInput[number]);
				continue;
			}
			knownCallIds.add(callId);
			videoCallIds?.read.add(callId);
			outputItems.push({
				type: "video_read_call",
				id: block.providerMetadata.providerItemId,
				call_id: callId,
				execution: block.providerMetadata.execution,
				status: "completed",
				...(block.providerMetadata.videoId !== undefined ? { video_id: block.providerMetadata.videoId } : {}),
				...(block.providerMetadata.fileId !== undefined ? { file_id: block.providerMetadata.fileId } : {}),
				start_seconds: block.providerMetadata.startSeconds,
				end_seconds: block.providerMetadata.endSeconds,
				modalities: [...block.providerMetadata.modalities],
				...(block.providerMetadata.frames !== undefined
					? { frames: cloneJsonTree(block.providerMetadata.frames) }
					: {}),
				...(block.providerMetadata.compression !== undefined
					? { compression: block.providerMetadata.compression }
					: {}),
			} as ResponseInput[number]);
			continue;
		}
		const normalized = normalizeResponsesToolCallId(block.id, block.customWireName ? "ctc" : "fc");
		let itemId: string | undefined = normalized.itemId;
		if (
			!hasReplayableReasoningItem &&
			(itemId?.startsWith("fc_") || itemId?.startsWith("fcr_") || itemId?.startsWith("ctc_"))
		) {
			itemId = undefined;
		} else if (
			isDifferentModel &&
			(itemId?.startsWith("fc_") || itemId?.startsWith("fcr_") || itemId?.startsWith("ctc_"))
		) {
			itemId = undefined;
		}
		knownCallIds.add(normalized.callId);
		if (block.customWireName && supportsCustomToolCalls) {
			const rawInput = typeof block.arguments?.input === "string" ? block.arguments.input : "";
			customCallIds?.add(normalized.callId);
			outputItems.push({
				type: "custom_tool_call",
				...(itemId ? { id: itemId } : {}),
				call_id: normalized.callId,
				name: block.customWireName,
				...(block.namespace ? { namespace: block.namespace } : {}),
				input: rawInput,
			} as ResponseInput[number]);
			continue;
		}
		const functionName =
			block.customWireName && !supportsCustomToolCalls
				? resolveReplayCustomToolName(block.customWireName, customToolWireNameMap)
				: block.name;
		outputItems.push({
			type: "function_call",
			...(itemId ? { id: itemId } : {}),
			call_id: normalized.callId,
			name: encodeResponsesToolName(functionName, toolNaming),
			...(block.namespace ? { namespace: block.namespace } : {}),
			arguments: stringifyJson(block.arguments) ?? "null",
		});
	}

	if (synthesizeReasoning && (outputItems.length > 0 || carriedReasoningTexts.length > 0)) {
		// When no reasoning survived reconstruction, use a non-empty filler:
		// DeepSeek rejects empty `reasoning_text` like a missing item (#10690). The
		// `id` is only set when an upstream item id survived:
		// providers that validate reasoning ids against their own store (Meta via
		// OpenRouter) reject a fabricated `rs_…` with "Referenced reasoning item
		// … was not found or has expired", and the targets that need the item
		// (DeepSeek, Kimi, Meta) all accept it without an id.
		const carriedReasoningText = carriedReasoningTexts.join("\n");
		const reasoningText =
			carriedReasoningText.length > 0 ? carriedReasoningText : SYNTHETIC_REASONING_REPLAY_PLACEHOLDER;
		outputItems.unshift(createSyntheticResponsesReasoningItem(reasoningText, synthesizedReasoningItemId));
	}

	return outputItems;
}

/**
 * Responses wire output for a tool result plus its text-only fallback.
 *
 * `output` preserves native image blocks for paired function/custom outputs.
 * `outputText` feeds orphan and unsupported-computer fallback messages, which
 * cannot carry the native output array.
 */
export interface ResponsesToolResultOutputEncoding {
	output: string | Array<ResponseInputText | ResponseInputImage>;
	outputText: string;
}

/**
 * Wrap tool result text as a JSON object string (`{"output":…}` / `{"error":…}`)
 * so gateways translating string tool outputs into Gemini's `functionResponse.response`
 * Struct parse it directly via `JSON.parse` instead of falling back to a lossy
 * brace/key-value scraper.
 */
export function wrapToolResultAsJson(text: string, isError: boolean): string {
	return JSON.stringify(isError ? { error: text } : { output: text });
}

/**
 * Encodes one canonical tool result for OpenAI Responses replay.
 *
 * Image-capable models receive an ordered native content array; text-only
 * models and callers without images receive the compatible string form.
 */
export function encodeResponsesToolResultOutput<TApi extends Api>(
	toolResult: ToolResultMessage,
	model: Model<TApi>,
	supportsImageDetailOriginal: boolean,
	hoistedUserMedia?: ResponseInputContent[],
): ResponsesToolResultOutputEncoding {
	const supportsImages = model.input.includes("image");
	const supportsAudio = sendsAudioInputOnWire(model);
	const supportsVideo = sendsVideoInputOnWire(model);
	const supportsVideoRead = modelSupportsVideoRead(model);
	const { audioInputFormat, allowedAudioFormats } = openAIAudioWireOptions(model);
	const escapeControlTokens = isHarmonyDialectModel(model);
	const wrapJson =
		model.compat !== undefined && "wrapToolResultJson" in model.compat && model.compat.wrapToolResultJson;

	// Function call outputs on the Responses API only accept text, image, and file parts;
	// audio, video_data, and video references must ride in a user message immediately after the tool batch.
	const effectiveBlocks: Array<TextContent | ImageContent> = [];
	for (const block of toolResult.content) {
		if (block.type === "text" || block.type === "image") {
			effectiveBlocks.push(block);
		} else if (block.type === "audio") {
			const omission = openAIAudioOmission(supportsAudio, allowedAudioFormats, block.mimeType);
			if (omission === undefined && hoistedUserMedia) {
				hoistedUserMedia.push(
					{
						type: "input_text",
						text: block.sourcePath
							? `Attached audio from ${toolResult.toolName || "tool"} (${block.sourcePath}):`
							: `Attached audio from ${toolResult.toolName || "tool"}:`,
					},
					convertResponsesInputAudio(block, audioInputFormat),
				);
				effectiveBlocks.push({ type: "text", text: "(audio attached in following user message)" });
			} else {
				effectiveBlocks.push({ type: "text", text: omission ?? NON_AUDIO_PLACEHOLDER });
			}
		} else if (block.type === "video_data") {
			if (supportsVideo && hoistedUserMedia) {
				hoistedUserMedia.push(
					{
						type: "input_text",
						text: block.sourcePath
							? `Attached video from ${toolResult.toolName || "tool"} (${block.sourcePath}):`
							: `Attached video from ${toolResult.toolName || "tool"}:`,
					},
					convertResponsesInputVideo(block),
				);
				effectiveBlocks.push({ type: "text", text: "(video attached in following user message)" });
			} else if (block.preview) {
				effectiveBlocks.push(block.preview);
			} else {
				effectiveBlocks.push({ type: "text", text: NON_VIDEO_PLACEHOLDER });
			}
		} else if (block.type === "video") {
			if (supportsVideoRead && hoistedUserMedia) {
				hoistedUserMedia.push(
					{
						type: "input_text",
						text: `Attached video from ${toolResult.toolName || "tool"} (video_id: ${block.videoId}):`,
					},
					convertResponsesInputVideoReference(block),
				);
				effectiveBlocks.push({
					type: "text",
					text: `(video attached in following user message; inspect via video_read with video_id="${block.videoId}")`,
				});
			} else if (block.preview) {
				effectiveBlocks.push(block.preview);
			} else {
				effectiveBlocks.push({ type: "text", text: NON_VIDEO_PLACEHOLDER });
			}
		}
	}

	const textResult = effectiveBlocks
		.filter((block): block is TextContent => block.type === "text")
		.map(block => block.text)
		.join("\n");
	const hasImages = effectiveBlocks.some((block): block is ImageContent => block.type === "image");
	const omittedImages = hasImages && !supportsImages;
	const rawOutput = (
		omittedImages
			? joinTextWithMediaPlaceholders(textResult, { omittedImages: true })
			: textResult.length > 0
				? textResult
				: hasImages
					? "(see attached image)"
					: ""
	).toWellFormed();
	// Harmony-server models reject reserved control-token spellings even as tool
	// data; escape the transport copy so a grep/read result cannot poison the
	// session (#6913). Covers every downstream branch that consumes `output`.
	const outputText = escapeControlTokens ? escapeHarmonyControlTokens(rawOutput) : rawOutput;
	const output: string | Array<ResponseInputText | ResponseInputImage> =
		hasImages && supportsImages
			? effectiveBlocks.map((block): ResponseInputText | ResponseInputImage => {
					if (block.type === "image") {
						return convertResponsesInputImage(block, supportsImageDetailOriginal) as
							| ResponseInputText
							| ResponseInputImage;
					}
					const rawText = block.text.toWellFormed();
					const text = escapeControlTokens ? escapeHarmonyControlTokens(rawText) : rawText;
					return {
						type: "input_text",
						text: wrapJson ? wrapToolResultAsJson(text, toolResult.isError) : text,
					};
				})
			: wrapJson
				? wrapToolResultAsJson(outputText, toolResult.isError)
				: outputText;
	return { output, outputText };
}

/** Appends one Responses tool result. */
export function appendResponsesToolResultMessages<TApi extends Api>(
	messages: ResponseInput,
	toolResult: ToolResultMessage,
	model: Model<TApi>,
	strictResponsesPairing: boolean,
	supportsImageDetailOriginal: boolean,
	knownCallIds: ReadonlySet<string>,
	customCallIds?: ReadonlySet<string>,
	supportsCustomToolCalls = true,
	computerCallIds?: ReadonlySet<string>,
	videoCallIds?: ResponsesVideoCallIds,
	hoistedUserMedia?: ResponseInputContent[],
): void {
	const supportsVideoRead = modelSupportsVideoRead(model);
	const normalized = normalizeResponsesToolCallId(toolResult.toolCallId);
	if (
		(toolResult.providerMetadata?.type === "video_metadata" || toolResult.providerMetadata?.type === "video_read") &&
		!supportsVideoRead
	) {
		const summary =
			typeof toolResult.providerMetadata.output === "string"
				? toolResult.providerMetadata.output
				: toolResult.providerMetadata.type === "video_metadata"
					? (stringifyJson(toolResult.providerMetadata.output) ?? "")
					: `${toolResult.providerMetadata.output.frames?.length ?? 0} frame(s)${toolResult.providerMetadata.output.audio ? ", with audio" : ""}`;
		messages.push({
			type: "message",
			role: "assistant",
			content: `[Previous video_read result; call_id=${normalized.callId}]: ${summary}`,
		} as ResponseInput[number]);
		return;
	}
	if (videoCallIds?.metadata.has(normalized.callId)) {
		if (strictResponsesPairing && !knownCallIds.has(normalized.callId)) {
			messages.push({
				type: "message",
				role: "assistant",
				content: `[Orphan video_read metadata result; call_id=${normalized.callId}]`,
			} as ResponseInput[number]);
			return;
		}
		const metaOutput =
			toolResult.providerMetadata?.type === "video_metadata"
				? cloneJsonTree(toolResult.providerMetadata.output)
				: encodeResponsesToolResultOutput(toolResult, model, supportsImageDetailOriginal).outputText ||
					"Video metadata unavailable.";
		messages.push({
			type: "video_metadata_call_output",
			execution:
				toolResult.providerMetadata?.type === "video_metadata" ? toolResult.providerMetadata.execution : "client",
			call_id: normalized.callId,
			output: metaOutput,
		} as ResponseInput[number]);
		return;
	}
	if (videoCallIds?.read.has(normalized.callId)) {
		if (strictResponsesPairing && !knownCallIds.has(normalized.callId)) {
			messages.push({
				type: "message",
				role: "assistant",
				content: `[Orphan video_read result; call_id=${normalized.callId}]`,
			} as ResponseInput[number]);
			return;
		}
		const readOutput =
			toolResult.providerMetadata?.type === "video_read"
				? cloneJsonTree(toolResult.providerMetadata.output)
				: encodeResponsesToolResultOutput(toolResult, model, supportsImageDetailOriginal).outputText ||
					"Video read unavailable.";
		messages.push({
			type: "video_read_call_output",
			execution:
				toolResult.providerMetadata?.type === "video_read" ? toolResult.providerMetadata.execution : "client",
			call_id: normalized.callId,
			status: "completed",
			output: readOutput,
		} as ResponseInput[number]);
		return;
	}
	const { output, outputText } = encodeResponsesToolResultOutput(
		toolResult,
		model,
		supportsImageDetailOriginal,
		hoistedUserMedia,
	);
	if (toolResult.providerMetadata?.type === "computer" && model.supportsComputerUse !== true) {
		messages.push({
			type: "message",
			role: "assistant",
			content: `[Previous computer result; call_id=${normalized.callId}]: ${stringifyJson(toolResult.providerMetadata.screenshot) ?? ""}`,
		} as ResponseInput[number]);
		return;
	}
	if (computerCallIds?.has(normalized.callId)) {
		if (toolResult.providerMetadata?.type !== "computer") {
			const limit = 16_000;
			const noteText = outputText.length > limit ? `${outputText.slice(0, limit)}\n...[truncated]` : outputText;
			messages.push({
				type: "message",
				role: "assistant",
				content: `[Computer tool failed before a screenshot was produced; call_id=${normalized.callId}]: ${noteText}`,
			} as ResponseInput[number]);
			return;
		}
		if (strictResponsesPairing && !knownCallIds.has(normalized.callId)) {
			messages.push({
				type: "message",
				role: "assistant",
				content: `[Orphan computer result; call_id=${normalized.callId}]`,
			} as ResponseInput[number]);
			return;
		}
		messages.push({
			type: "computer_call_output",
			call_id: normalized.callId,
			output: cloneJsonTree(toolResult.providerMetadata.screenshot),
			acknowledged_safety_checks: cloneJsonTree(toolResult.providerMetadata.acknowledgedSafetyChecks),
		} as ResponseInput[number]);
		return;
	}
	if (strictResponsesPairing && !knownCallIds.has(normalized.callId)) {
		// Strict backends (Azure, Copilot) reject unpaired outputs outright, but
		// silently dropping the result loses information the model needs. Fold it
		// into an assistant note instead (same shape as repairOrphanResponsesToolOutputs).
		const limit = 16_000;
		const noteText = outputText.length > limit ? `${outputText.slice(0, limit)}\n...[truncated]` : outputText;
		messages.push({
			type: "message",
			role: "assistant",
			content: `[Orphan ${toolResult.toolName || "tool"} result; call_id=${normalized.callId}]: ${noteText}`,
		} as ResponseInput[number]);
		return;
	}
	if (supportsCustomToolCalls && customCallIds?.has(normalized.callId)) {
		messages.push({
			type: "custom_tool_call_output",
			call_id: normalized.callId,
			output,
		} as ResponseInput[number]);
	} else {
		messages.push({
			type: "function_call_output",
			call_id: normalized.callId,
			output,
		});
	}
}

/**
 * Per-block accumulation helpers shared by the two Responses decode loops —
 * {@link processResponsesStream} (generic Responses) and the Codex stream
 * handler in `openai-codex-responses.ts`. Each endpoint keeps its own
 * item-routing, terminal handling, and transport bookkeeping; these own only
 * the leaf mutations on an already-resolved open block, so the
 * append/parse/finalize logic lives in exactly one place. The caller passes the
 * `contentIndex` its router resolved (generic uses `output.content.indexOf`;
 * Codex uses the open item's recorded index) so the emitted stream events match
 * each decoder's existing behavior byte-for-byte.
 */
/** A tool-call block still accumulating its streamed arguments in `partialJson`. */
export type ResponsesToolCallBlock = ToolCall & { [kStreamingPartialJson]: string; [kStreamingLastParseLen]?: number };

/** The streaming block a Responses `function_call` item opens, named `name` (its wire name unless remapped). */
export function functionCallStreamingBlock(item: ResponseFunctionToolCall, name: string): ResponsesToolCallBlock {
	return {
		type: "toolCall",
		id: encodeResponsesToolCallId(item.call_id, item.id),
		name,
		arguments: {},
		...(item.namespace ? { namespace: item.namespace } : {}),
		[kStreamingPartialJson]: item.arguments || "",
	};
}

/** The streaming block a Responses `computer_call` item opens. */
export function computerCallStreamingBlock(item: ResponseComputerToolCall): ResponsesToolCallBlock {
	return {
		type: "toolCall",
		id: encodeResponsesToolCallId(item.call_id, item.id),
		name: "computer",
		arguments: {},
		providerMetadata: computerCallMetadata(item),
		[kStreamingPartialJson]: "",
	};
}

/** Build the tool-call arguments exposed to `video_read` for a `video_metadata_call`. */
export function videoMetadataToolArgs(item: ResponseVideoMetadataCall): Record<string, unknown> {
	return {
		action: "metadata",
		...(item.video_id ? { video_id: item.video_id } : {}),
		...(item.file_id ? { file_id: item.file_id } : {}),
	};
}

/** Build the tool-call arguments exposed to `video_read` for a `video_read_call`. */
export function videoReadToolArgs(item: ResponseVideoReadCall): Record<string, unknown> {
	return {
		action: "read",
		...(item.video_id ? { video_id: item.video_id } : {}),
		...(item.file_id ? { file_id: item.file_id } : {}),
		...(item.start_seconds !== undefined ? { start_seconds: item.start_seconds } : {}),
		...(item.end_seconds !== undefined ? { end_seconds: item.end_seconds } : {}),
		...(item.modalities !== undefined ? { modalities: [...item.modalities] } : {}),
		...(item.frames !== undefined ? { frames: cloneJsonTree(item.frames) } : {}),
		...(item.compression !== undefined ? { compression: item.compression } : {}),
	};
}

/** Build replay metadata for a Responses `video_metadata_call` item. */
export function videoMetadataCallMetadata(item: ResponseVideoMetadataCall): VideoMetadataToolCallMetadata {
	return {
		type: "video_metadata",
		providerItemId: item.id,
		execution: item.execution ?? (item.file_id ? "server" : "client"),
		...(typeof item.video_id === "string" ? { videoId: item.video_id } : {}),
		...(typeof item.file_id === "string" ? { fileId: item.file_id } : {}),
	};
}

/** Build replay metadata for a Responses `video_read_call` item. */
export function videoReadCallMetadata(item: ResponseVideoReadCall): VideoReadToolCallMetadata {
	return {
		type: "video_read",
		providerItemId: item.id,
		execution: item.execution ?? (item.file_id ? "server" : "client"),
		...(typeof item.video_id === "string" ? { videoId: item.video_id } : {}),
		...(typeof item.file_id === "string" ? { fileId: item.file_id } : {}),
		startSeconds: item.start_seconds ?? 0,
		endSeconds: item.end_seconds ?? 0,
		modalities: item.modalities ? [...item.modalities] : [],
		...(item.frames !== undefined ? { frames: cloneJsonTree(item.frames) as VideoReadFrameOptions | null } : {}),
		...(item.compression !== undefined ? { compression: item.compression } : {}),
	};
}

/** The streaming block a Responses `video_metadata_call` item opens. */
export function videoMetadataCallStreamingBlock(item: ResponseVideoMetadataCall): ResponsesToolCallBlock {
	return {
		type: "toolCall",
		id: encodeResponsesToolCallId(item.call_id, item.id),
		name: "video_read",
		arguments: videoMetadataToolArgs(item),
		providerMetadata: videoMetadataCallMetadata(item),
		[kStreamingPartialJson]: "",
	};
}

/** The streaming block a Responses `video_read_call` item opens. */
export function videoReadCallStreamingBlock(item: ResponseVideoReadCall): ResponsesToolCallBlock {
	return {
		type: "toolCall",
		id: encodeResponsesToolCallId(item.call_id, item.id),
		name: "video_read",
		arguments: videoReadToolArgs(item),
		providerMetadata: videoReadCallMetadata(item),
		[kStreamingPartialJson]: "",
	};
}

/**
 * The streaming block a Responses `custom_tool_call` item opens. The raw wire
 * name (e.g. `apply_patch`) is kept: the agent-loop dispatcher matches it
 * against both `Tool.name` and `Tool.customWireName`, so it stays wire-accurate
 * through history replay. The raw input string accumulates in `partialJson`.
 */
export function customToolCallStreamingBlock(item: ResponseCustomToolCall): ResponsesToolCallBlock {
	return {
		type: "toolCall",
		id: encodeResponsesToolCallId(item.call_id, item.id),
		name: item.name,
		arguments: { input: item.input ?? "" },
		customWireName: item.name,
		...(item.namespace ? { namespace: item.namespace } : {}),
		[kStreamingPartialJson]: item.input ?? "",
	};
}

// Proxies sometimes send payloadless progress frames. They carry no text; a
// supplied non-string payload is malformed output, not an empty delta.
function optionalResponsesText(value: unknown, field: string): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw new TypeError(`Invalid Responses ${field}: expected a string`);
	return value;
}

// `summary_part.done` closes a section. A proxy that omits both
// `summary_part.added` and `summary_index` for the NEXT section must open a
// fresh part rather than appending to the one it just closed.
const closedSummaryParts = new WeakSet<ResponseReasoningItem["summary"][number]>();

function ensureReasoningSummaryPart(
	item: ResponseReasoningItem,
	summaryIndex: number | undefined,
): ResponseReasoningItem["summary"][number] {
	item.summary = item.summary || [];
	if (summaryIndex === undefined) {
		const last = item.summary[item.summary.length - 1];
		summaryIndex = last && !closedSummaryParts.has(last) ? item.summary.length - 1 : item.summary.length;
	}
	if (!Number.isSafeInteger(summaryIndex) || summaryIndex < 0) {
		throw new TypeError("Invalid Responses summary_index: expected a non-negative integer");
	}
	while (item.summary.length <= summaryIndex) {
		item.summary.push({ type: "summary_text", text: "" });
	}
	const part = item.summary[summaryIndex]!;
	part.text = optionalResponsesText(part.text, "summary text") ?? "";
	return part;
}

export function appendReasoningSummaryPart(
	item: ResponseReasoningItem,
	part: ResponseReasoningItem["summary"][number] | undefined,
): void {
	if (part === undefined) return;
	if (part?.type !== "summary_text") throw new TypeError("Invalid Responses reasoning summary part");
	part.text = optionalResponsesText(part.text, "summary text") ?? "";
	item.summary = item.summary || [];
	item.summary.push(part);
}

/**
 * Response-global accumulator for the sequential-cutoff summary contract.
 *
 * Summary indices are cumulative across ALL reasoning items in a response:
 * each new reasoning item replays the previous item's last completed section
 * (`.done` at index N-1) before streaming its own, and replay-only items may
 * add nothing new. Folding per item would re-emit every replayed section, so
 * the canonical summary and the emitted text span items and live here.
 */
export interface SequentialCutoffSummaryState {
	/** Latest full text per response-global summary index. */
	summary: ResponseReasoningItem["summary"];
	/** Canonical summary text already emitted as thinking deltas across all blocks. */
	emitted: string;
}

export function createSequentialCutoffSummaryState(): SequentialCutoffSummaryState {
	return { summary: [], emitted: "" };
}

// Sequential-cutoff streams may repeat the full canonical summary as later parts.
function foldReasoningSummary(parts: ResponseReasoningItem["summary"] | undefined): string {
	if (!parts) return "";
	let canonical = "";
	for (const part of parts) {
		const text = part.text;
		if (!text || text === canonical) continue;
		const extendsCanonical = text.startsWith(canonical) && text[canonical.length] === "\n";
		canonical = !canonical || extendsCanonical ? text : `${canonical}\n\n${text}`;
	}
	return canonical;
}

/** Chooses final reasoning text without making sequential-cutoff results disagree with emitted deltas. */
export function finalizeReasoningThinking(
	item: ResponseReasoningItem,
	streamedThinking: string,
	cutoff?: SequentialCutoffSummaryState,
): string {
	if (cutoff) return finalizeCutoffReasoningThinking(item, streamedThinking, cutoff);
	const summaryThinking = item.summary?.map(part => part.text).join("\n\n") ?? "";
	if (summaryThinking) return summaryThinking;
	const contentThinking = item.content?.[0]?.type === "reasoning_text" ? (item.content[0].text ?? "") : "";
	return contentThinking || streamedThinking || "";
}

/**
 * Records whether a finalized reasoning block holds a provider-written summary
 * or the model's own trace, following `finalizeReasoningThinking`'s choice of
 * text: the done item's summary wins, then its `reasoning_text` content, then
 * the streamed deltas, which the summary handlers mark on the block as they
 * append.
 */
export function settleReasoningSummary(item: ResponseReasoningItem, block: ThinkingContent): void {
	const hasSummary = item.summary?.some(part => part.text) ?? false;
	const hasTrace = item.content?.some(part => part.type === "reasoning_text" && part.text) ?? false;
	block.summary = hasSummary || (!hasTrace && block.summary === true);
}

function finalizeCutoffReasoningThinking(
	item: ResponseReasoningItem,
	streamedThinking: string,
	cutoff: SequentialCutoffSummaryState,
): string {
	// The block's streamed deltas are authoritative: final text must never
	// disagree with what delta consumers already rendered.
	if (streamedThinking) return streamedThinking;
	const summaryThinking = foldReasoningSummary(item.summary);
	if (summaryThinking) {
		// The done payload carries the response-cumulative summary. Emit only
		// what no earlier block already emitted; replay-only items finalize empty.
		if (cutoff.emitted.startsWith(summaryThinking)) return "";
		if (!cutoff.emitted || summaryThinking.startsWith(cutoff.emitted)) {
			const suffix = summaryThinking.slice(cutoff.emitted.length).replace(/^\n+/, "");
			// Adopt the payload as canonical so later items cannot replay this text.
			cutoff.summary = item.summary?.map(part => ({ ...part })) ?? [];
			cutoff.emitted = summaryThinking;
			return suffix;
		}
		// Diverged from streamed text — the deltas already shown win.
		return "";
	}
	return item.content?.[0]?.type === "reasoning_text" ? (item.content[0].text ?? "") : "";
}

export function appendReasoningSummaryTextDelta(
	item: ResponseReasoningItem,
	block: ThinkingContent,
	delta: string,
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	contentIndex: number,
	summaryIndex?: number,
): void {
	delta = optionalResponsesText(delta, "reasoning summary delta") ?? "";
	if (!delta) return;
	const part = ensureReasoningSummaryPart(item, summaryIndex);
	block.thinking += delta;
	block.summary = true;
	part.text += delta;
	stream.push({ type: "thinking_delta", contentIndex, delta, partial: output });
}

/**
 * Applies a completed reasoning-summary snapshot, including providers that omit
 * the preceding summary-part event.
 */
export function applyReasoningSummaryTextDone(
	item: ResponseReasoningItem,
	block: ThinkingContent,
	text: string,
	summaryIndex: number | undefined,
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	contentIndex: number,
): void {
	const snapshot = optionalResponsesText(text, "reasoning summary text");
	if (snapshot === undefined) return;
	text = snapshot;
	const part = ensureReasoningSummaryPart(item, summaryIndex);
	const previous = part.text;
	part.text = text;
	if (!text || text === previous) return;
	block.summary = true;
	if (!block.thinking) {
		block.thinking = text;
		stream.push({ type: "thinking_delta", contentIndex, delta: text, partial: output });
		return;
	}
	if (text.startsWith(previous) && block.thinking.endsWith(previous)) {
		const delta = text.slice(previous.length);
		if (!delta) return;
		block.thinking += delta;
		stream.push({ type: "thinking_delta", contentIndex, delta, partial: output });
	}
}

export function appendReasoningSummaryPartDone(
	item: ResponseReasoningItem,
	block: ThinkingContent,
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	contentIndex: number,
): void {
	item.summary = item.summary || [];
	const lastPart = item.summary[item.summary.length - 1];
	if (!lastPart) return;
	closedSummaryParts.add(lastPart);
	block.thinking += "\n\n";
	lastPart.text += "\n\n";
	stream.push({ type: "thinking_delta", contentIndex, delta: "\n\n", partial: output });
}

/**
 * Applies an atomic `response.reasoning_summary_text.done` snapshot.
 *
 * Sequential-cutoff summary indices are response-global: later reasoning items
 * replay earlier sections, resend the accumulated summary as one part, or
 * complete without new sections. The canonical summary is rebuilt in `state`
 * (spanning items) and only its append-only suffix is emitted into the current
 * block. Divergent corrections stay buffered until finalization so delta
 * consumers never receive suffixes based on unseen replacement text.
 */
export function applyReasoningSummaryDone(
	state: SequentialCutoffSummaryState,
	block: ThinkingContent,
	text: string,
	summaryIndex: number,
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	contentIndex: number,
): void {
	while (state.summary.length <= summaryIndex) {
		state.summary.push({ type: "summary_text", text: "" });
	}
	state.summary[summaryIndex].text = text;
	const after = foldReasoningSummary(state.summary);
	if (!after.startsWith(state.emitted)) return;
	let delta = after.slice(state.emitted.length);
	if (!delta) return;
	state.emitted = after;
	// A fresh block starts a new section: drop the inter-section separator so
	// each thinking block stands alone.
	if (!block.thinking) delta = delta.replace(/^\n+/, "");
	if (!delta) return;
	block.thinking += delta;
	stream.push({ type: "thinking_delta", contentIndex, delta, partial: output });
}

export function appendMessageContentPart(
	item: ResponseOutputMessage,
	part: ResponseContentPartAddedEvent["part"] | undefined,
): void {
	item.content = item.content || [];
	if (part && (part.type === "output_text" || part.type === "refusal")) {
		item.content.push(part);
	}
}

export function appendMessageTextDelta(
	item: ResponseOutputMessage,
	block: TextContent,
	delta: string,
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	contentIndex: number,
	partType: "output_text" | "refusal",
): void {
	delta = optionalResponsesText(delta, "message delta") ?? "";
	if (!delta) return;
	item.content = item.content || [];
	let lastPart = item.content[item.content.length - 1];
	if (lastPart?.type !== partType) {
		// `content_part.added` never arrived (lossy proxy) — synthesize the part
		// so live text still streams instead of freezing until output_item.done.
		lastPart =
			partType === "output_text"
				? { type: "output_text", text: "", annotations: [] }
				: { type: "refusal", refusal: "" };
		item.content.push(lastPart);
	}
	block.text += delta;
	if (lastPart.type === "output_text") {
		lastPart.text = (optionalResponsesText(lastPart.text, "output text") ?? "") + delta;
	} else {
		lastPart.refusal = (optionalResponsesText(lastPart.refusal, "refusal") ?? "") + delta;
	}
	stream.push({ type: "text_delta", contentIndex, delta, partial: output });
}

/** Recover text omitted from delta frames without replaying an already streamed prefix. */
function applyMessageTextDone(
	item: ResponseOutputMessage,
	block: TextContent,
	text: string,
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	contentIndex: number,
	partType: "output_text" | "refusal",
): void {
	const snapshot = optionalResponsesText(text, "message text");
	if (snapshot === undefined) return;
	const lastPart = item.content?.[item.content.length - 1];
	const previous =
		lastPart?.type === partType
			? (optionalResponsesText(lastPart.type === "output_text" ? lastPart.text : lastPart.refusal, "message text") ??
				"")
			: "";
	if (snapshot.startsWith(previous)) {
		appendMessageTextDelta(item, block, snapshot.slice(previous.length), stream, output, contentIndex, partType);
	} else if (lastPart?.type === partType) {
		// A correction cannot be represented as an append-only delta. Keep it for
		// the completed block rather than appending contradictory text.
		if (lastPart.type === "output_text") lastPart.text = snapshot;
		else lastPart.refusal = snapshot;
		block.text = finalizeMessageText(item, block.text);
	}
}
/** Chooses final message text while treating non-empty terminal content as authoritative. */
export function finalizeMessageText(item: ResponseOutputMessage, streamedText: string): string {
	if (!item.content?.length) return streamedText || "";
	return item.content.map(part => (part.type === "output_text" ? (part.text ?? "") : (part.refusal ?? ""))).join("");
}
export const JUICE_EFFORT_MAP: Record<string, number> = {
	none: 0,
	minimal: 2,
	low: 4,
	medium: 8,
	high: 48,
	xhigh: 112,
	max: 960,
};

export function getJuiceValue(effort?: string): number {
	if (!effort) return 8;
	return JUICE_EFFORT_MAP[effort] ?? 8;
}

export function accumulateToolCallArgumentsDelta(
	block: ResponsesToolCallBlock,
	delta: string,
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	contentIndex: number,
): void {
	delta = optionalResponsesText(delta, "function call arguments delta") ?? "";
	// A non-blank `.done` consumed the buffer; a late delta must not reopen it.
	if (!delta || block[kStreamingPartialJson] === undefined) return;
	appendStreamingArguments(block, delta);
	stream.push({ type: "toolcall_delta", contentIndex, delta, partial: output });
}

/**
 * Finalize streamed function-call arguments from the authoritative `.done`
 * payload. The caller owns the `argumentsDone` flag (generic Responses sets it;
 * Codex's block shape has no such field), so this only rewrites `arguments` and
 * drops the transient accumulation fields. A blank payload is not authoritative:
 * it parses the buffered deltas and keeps them so the final item can still win.
 */
export function finalizeToolCallArgumentsDone(block: ResponsesToolCallBlock, args: string): void {
	if (!args.trim()) {
		block.arguments = parseToolCallArguments(block[kStreamingPartialJson]);
		return;
	}
	block[kStreamingPartialJson] = args;
	block.arguments = parseToolCallArguments(block[kStreamingPartialJson]);
	clearStreamingPartialJson(block);
}

/** The input of a custom tool call as `block`'s tool in `tools` reads it ({@link customToolInput}); raw without a declared format. */
function customToolBlockInput(
	tools: readonly Tool[] | undefined,
	block: ResponsesToolCallBlock,
	input: string,
): string {
	const wireName = block.customWireName ?? block.name;
	const format = tools?.find(tool => (tool.customWireName ?? tool.name) === wireName)?.customFormat;
	return format ? customToolInput(format, input) : input;
}

export function accumulateCustomToolCallInputDelta(
	block: ResponsesToolCallBlock,
	delta: string,
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	contentIndex: number,
	tools: readonly Tool[] | undefined,
): void {
	delta = optionalResponsesText(delta, "custom tool input delta") ?? "";
	if (!delta) return;
	block[kStreamingPartialJson] += delta;
	block.arguments = { input: customToolBlockInput(tools, block, block[kStreamingPartialJson]) };
	stream.push({ type: "toolcall_delta", contentIndex, delta, partial: output });
}

export function finalizeCustomToolCallInputDone(
	block: ResponsesToolCallBlock,
	input: string,
	tools: readonly Tool[] | undefined,
): void {
	block.arguments = { input: customToolBlockInput(tools, block, input) };
}

/**
 * Record `input_transformations` a terminal Responses event reports. From
 * GPT-6.2 the API removes reasoning items that follow an edited or inserted
 * prefix and reports each removal with reason `prefix_mismatch`.
 */
export function recordResponsesInputTransformations(output: AssistantMessage, value: unknown): void {
	if (!Array.isArray(value)) return;
	const transformations: ProviderInputTransformation[] = [];
	for (const entry of value) {
		if (!isRecord(entry) || typeof entry.type !== "string") continue;
		transformations.push({ ...entry, type: entry.type });
	}
	if (transformations.length === 0) return;
	output.inputTransformations = transformations;
	const removed = transformations.filter(transformation => transformation.reason === "prefix_mismatch");
	if (removed.length === 0) return;
	logger.warn(`${output.provider}: API removed reasoning items after conversation prefix changed`, {
		model: output.model,
		count: removed.length,
		transformations: removed,
	});
}

type OpenAIResponsesTerminalStreamEvent =
	| Extract<ResponseStreamEvent, { type: "response.completed" | "response.incomplete" }>
	| { type: "response.done"; response?: Partial<OpenAIResponse> };

function getOpenAIResponsesTerminalEvent(event: ResponseStreamEvent): OpenAIResponsesTerminalStreamEvent | undefined {
	const type = (event as { type?: unknown }).type;
	return type === "response.completed" || type === "response.incomplete" || type === "response.done"
		? (event as OpenAIResponsesTerminalStreamEvent)
		: undefined;
}

export interface ProcessResponsesStreamOptions {
	onFirstToken?: () => void;
	onOutputItemDone?: (item: ResponseOutputItem) => void;
	/**
	 * Called when a terminal `response.completed`, `response.incomplete`, or
	 * `response.done` event is successfully processed. Only invoked on the
	 * successful-completion path; thrown failure (`response.failed`) and
	 * cancellation paths never call this.
	 * Used by callers to detect premature stream closure (i.e. the stream ended
	 * without a recognized terminal event).
	 */
	onCompleted?: () => void;
	/**
	 * Caller-requested service tier, used to bill the served tier when the
	 * response omits the `service_tier` echo. Only applied for `provider: "openai"`.
	 */
	requestServiceTier?: ServiceTier;
	/**
	 * Declared tool name per wire name (`toolNamesByWire` in `utils/tool-names`). A
	 * returned `function_call` dispatches to the tool it was offered as; a name
	 * the map lacks passes through unchanged.
	 */
	toolNamesByWire?: ReadonlyMap<string, string>;
	/** The request's tools: a custom tool call's input is read through its format ({@link customToolInput}). */
	tools?: readonly Tool[];
}

export function computerCallMetadata(item: ResponseComputerToolCall): ComputerToolCallMetadata {
	const actions = item.actions?.length ? item.actions : item.action ? [item.action] : [];
	return {
		type: "computer",
		providerItemId: item.id,
		actions: cloneJsonTree(actions) as ComputerAction[],
		pendingSafetyChecks: cloneJsonTree(item.pending_safety_checks ?? []),
	};
}

/** Append a native Responses image result and emit its completion event. */
export function appendResponsesImageResult(
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	result: string,
): void {
	const image: ImageContent = {
		type: "image",
		data: result,
		mimeType: parseImageMetadata(Buffer.from(result, "base64"))?.mimeType ?? "image/png",
	};
	output.content.push(image);
	stream.push({
		type: "image_end",
		contentIndex: output.content.length - 1,
		content: image,
		partial: output,
	});
}

export async function processResponsesStream<TApi extends Api>(
	openaiStream: AsyncIterable<ResponseStreamEvent>,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	model: Model<TApi>,
	options?: ProcessResponsesStreamOptions,
): Promise<void> {
	type StreamingToolCallBlock = ToolCall & {
		[kStreamingPartialJson]: string;
		[kStreamingLastParseLen]?: number;
		[kStreamingArgumentsDone]?: boolean;
	};
	interface StreamingItem {
		item:
			| ResponseReasoningItem
			| ResponseOutputMessage
			| ResponseFunctionToolCall
			| ResponseCustomToolCall
			| ResponseComputerToolCall
			| ResponseVideoMetadataCall
			| ResponseVideoReadCall;
		block: ThinkingContent | TextContent | StreamingToolCallBlock;
	}

	// Multiple items (parallel function_calls in particular) can be open at the same
	// time. OpenAI's spec routes every per-item event by `output_index`/`item_id`;
	// see https://github.com/can1357/oh-my-pi/issues/1880 — llama.cpp emits parallel
	// function_call deltas interleaved, and a singleton `current` reference would
	// fold them into the wrong block and drop arguments on every call but the last.
	//
	// OpenAI-compatible hosts can compound this by omitting `item.id` and
	// `output_index` on `output_item.added` while routing later argument deltas to
	// either the bare `call_id` or a synthesized `fc_<call_id>` item id. Register
	// both keys so each delta reaches its own block instead of falling back to the
	// most recently added parallel call.
	const openItemsByOutputIndex = new Map<number, StreamingItem>();
	const openItemsByItemId = new Map<string, StreamingItem>();
	const openItemsByPrefixedCallId = new Map<string, StreamingItem>();
	let lastOpenItem: StreamingItem | null = null;
	const openItemsInOrder: StreamingItem[] = [];

	const prefixedFunctionCallItemKey = (callId: string | undefined): string | undefined =>
		callId ? `fc_${callId}` : undefined;

	const registerOpenItem = (
		outputIndex: number | undefined,
		itemId: string | undefined,
		entry: StreamingItem,
		alternateItemKey?: string,
		prefixedAlternateItemKey?: string,
	): void => {
		if (typeof outputIndex === "number") openItemsByOutputIndex.set(outputIndex, entry);
		if (itemId) openItemsByItemId.set(itemId, entry);
		if (alternateItemKey && alternateItemKey !== itemId) openItemsByItemId.set(alternateItemKey, entry);
		if (
			prefixedAlternateItemKey &&
			prefixedAlternateItemKey !== itemId &&
			prefixedAlternateItemKey !== alternateItemKey
		) {
			openItemsByPrefixedCallId.set(prefixedAlternateItemKey, entry);
		}
		openItemsInOrder.push(entry);
		lastOpenItem = entry;
	};
	const lookupOpenItem = (event: { output_index?: number; item_id?: string }): StreamingItem | undefined => {
		const hasKey = typeof event.output_index === "number" || event.item_id !== undefined;
		if (typeof event.output_index === "number") {
			const found = openItemsByOutputIndex.get(event.output_index);
			if (found) return found;
		}
		if (event.item_id) {
			const found = openItemsByItemId.get(event.item_id);
			if (found) return found;
		}
		// Keyed events whose item already closed are stale; drop them instead of
		// routing to a sibling. Only fully identifierless mock/proxy events use the
		// legacy singleton fallback.
		return hasKey ? undefined : (lastOpenItem ?? undefined);
	};
	const hasOpenItemKey = (event: { output_index?: number; item_id?: string }): boolean =>
		typeof event.output_index === "number" || event.item_id !== undefined;
	const startsJsonObjectDelta = (delta: unknown): boolean => {
		if (typeof delta !== "string") return false;
		for (let index = 0; index < delta.length; index++) {
			const code = delta.charCodeAt(index);
			if (code === 0x09 || code === 0x0a || code === 0x0d || code === 0x20) continue;
			return code === 0x7b;
		}
		return false;
	};
	const shouldAdvanceIdentifierlessFunctionDelta = (
		event: { output_index?: number; item_id?: string; delta?: unknown },
		candidate: StreamingItem,
	): boolean => {
		const delta = event.delta;
		if (
			hasOpenItemKey(event) ||
			typeof delta !== "string" ||
			!startsJsonObjectDelta(delta) ||
			candidate.item.type !== "function_call" ||
			candidate.block.type !== "toolCall"
		) {
			return false;
		}
		const partial = candidate.block[kStreamingPartialJson];
		if (partial.trim().length === 0) return false;
		// A `{`-starting identifierless delta is ambiguous: the opening of a new
		// sibling call, or continuation bytes inside the candidate's own argument
		// JSON (`{"command":"echo ` + `{1..3}"}`). Advance only when the candidate
		// cannot absorb the delta: its buffer is already one complete JSON value,
		// already unsalvageable (lossy hosts abandon buffers mid-string, leaving
		// raw control characters strict JSON forbids), or the concatenation would
		// break it. Otherwise the delta is a legal continuation and must stay.
		const state = classifyJsonPrefix(partial);
		if (state !== "prefix") return true;
		return classifyJsonPrefix(partial + delta) === "invalid";
	};
	const hasLaterUnfinishedFunctionCall = (start: number): boolean => {
		for (let index = start + 1; index < openItemsInOrder.length; index++) {
			const candidate = openItemsInOrder[index];
			if (
				candidate?.item.type === "function_call" &&
				candidate.block.type === "toolCall" &&
				!candidate.block[kStreamingArgumentsDone]
			) {
				return true;
			}
		}
		return false;
	};

	let identifierlessFunctionDeltaTarget: StreamingItem | undefined;

	const lookupOpenToolCallAlias = (
		event: { output_index?: number; item_id?: string },
		type: "function_call" | "custom_tool_call",
	): StreamingItem | undefined => {
		if (typeof event.output_index === "number") {
			const byOutputIndex = openItemsByOutputIndex.get(event.output_index);
			if (byOutputIndex) return byOutputIndex;
			// A lossy host (llama.cpp/Ollama, issue #2015) can omit `output_index` on
			// `output_item.added` while still stamping the spec-required field on the
			// delta. The index was never registered, so fall through to the prefixed
			// alias / exact item-id maps instead of dropping to `lastOpenItem`.
		}
		if (event.item_id) {
			// Prefixed call-id aliases share the same wire namespace as real call ids.
			// Argument/input events can use the prefixed form, while final
			// output_item.done events below use exact call ids; keep aliases in a
			// separate map so a real `call_id: "fc_x"` cannot overwrite the alias
			// for `call_id: "x"`.
			const alias = openItemsByPrefixedCallId.get(event.item_id);
			if (alias?.item.type === type) return alias;
			const exact = openItemsByItemId.get(event.item_id);
			if (exact) return exact;
		}
		return lookupOpenItem(event);
	};
	const lookupOpenFunctionCallItem = (event: {
		output_index?: number;
		item_id?: string;
		delta?: unknown;
	}): StreamingItem | undefined => {
		if (hasOpenItemKey(event)) return lookupOpenToolCallAlias(event, "function_call");
		const canContinuePreviousIdentifierlessDelta = typeof event.delta === "string";
		if (canContinuePreviousIdentifierlessDelta && identifierlessFunctionDeltaTarget) {
			const targetIndex = openItemsInOrder.indexOf(identifierlessFunctionDeltaTarget);
			const target = targetIndex >= 0 ? openItemsInOrder[targetIndex] : undefined;
			if (
				target?.item.type === "function_call" &&
				target.block.type === "toolCall" &&
				!target.block[kStreamingArgumentsDone]
			) {
				const shouldAdvanceFromTarget =
					shouldAdvanceIdentifierlessFunctionDelta(event, target) && hasLaterUnfinishedFunctionCall(targetIndex);
				if (!shouldAdvanceFromTarget) return target;
			} else {
				identifierlessFunctionDeltaTarget = undefined;
			}
		}
		let skippedStartedCandidate = false;
		for (let index = 0; index < openItemsInOrder.length; index++) {
			const candidate = openItemsInOrder[index]!;
			if (
				candidate.item.type === "function_call" &&
				candidate.block.type === "toolCall" &&
				!candidate.block[kStreamingArgumentsDone]
			) {
				if (shouldAdvanceIdentifierlessFunctionDelta(event, candidate) && hasLaterUnfinishedFunctionCall(index)) {
					skippedStartedCandidate = true;
					continue;
				}
				if (canContinuePreviousIdentifierlessDelta) identifierlessFunctionDeltaTarget = candidate;
				return candidate;
			}
		}
		if (skippedStartedCandidate && startsJsonObjectDelta(event.delta)) return undefined;
		return lastOpenItem?.item.type === "function_call" ? lastOpenItem : undefined;
	};
	const closeOpenItem = (
		outputIndex: number | undefined,
		itemId: string | undefined,
		entry: StreamingItem | undefined,
		alternateItemKey?: string,
		prefixedAlternateItemKey?: string,
	): void => {
		if (typeof outputIndex === "number") openItemsByOutputIndex.delete(outputIndex);
		if (itemId) openItemsByItemId.delete(itemId);
		if (alternateItemKey && alternateItemKey !== itemId) openItemsByItemId.delete(alternateItemKey);
		if (
			prefixedAlternateItemKey &&
			prefixedAlternateItemKey !== itemId &&
			prefixedAlternateItemKey !== alternateItemKey &&
			openItemsByPrefixedCallId.get(prefixedAlternateItemKey) === entry
		) {
			openItemsByPrefixedCallId.delete(prefixedAlternateItemKey);
		}
		if (entry) {
			const index = openItemsInOrder.indexOf(entry);
			if (index >= 0) openItemsInOrder.splice(index, 1);
		}
		if (entry && identifierlessFunctionDeltaTarget === entry) identifierlessFunctionDeltaTarget = undefined;
		if (entry && lastOpenItem === entry) lastOpenItem = null;
	};
	// Content blocks are append-only for the lifetime of the stream, so each
	// block's index is stable once pushed. Map block → index to keep the
	// per-delta contentIndex lookup O(1); the legacy linear scan would turn a
	// long turn (many blocks × many deltas) quadratic and is what pegs the
	// shared JS main thread on streaming-heavy sessions (issue #10605).
	const contentIndexByBlock = new Map<object, number>();
	const pushContentBlock = (block: ThinkingContent | TextContent | StreamingToolCallBlock | ToolCall): void => {
		contentIndexByBlock.set(block, output.content.length);
		output.content.push(block);
	};
	const contentIndexOf = (block: ThinkingContent | TextContent | StreamingToolCallBlock): number => {
		const index = contentIndexByBlock.get(block);
		// Blocks appended outside this closure (e.g. images via
		// appendResponsesImageResult) never route through contentIndexOf, but
		// keep the fallback so an unexpected lookup stays correct.
		return index ?? output.content.indexOf(block);
	};
	/** Appends a streamed tool-call block, registers its open item and announces `toolcall_start`. */
	const openToolCall = (
		block: StreamingToolCallBlock,
		entry: StreamingItem,
		outputIndex: number | undefined,
		itemId: string | undefined,
		alternateItemKey?: string,
		prefixedAlternateItemKey?: string,
	): void => {
		pushContentBlock(block);
		registerOpenItem(outputIndex, itemId, entry, alternateItemKey, prefixedAlternateItemKey);
		stream.push({ type: "toolcall_start", contentIndex: contentIndexOf(block), partial: output });
	};
	/**
	 * Emits `toolcall_end` for a finished call on its streamed block (partial input
	 * cleared) or, when `output_item.added` never arrived (lossy proxy), on a
	 * synthesized block so the final message carries the call the consumer was
	 * told completed; then closes its open item.
	 */
	const endToolCall = (
		block: StreamingToolCallBlock | undefined,
		toolCall: ToolCall,
		entry: StreamingItem | undefined,
		outputIndex: number | undefined,
		itemId: string | undefined,
		alternateItemKey?: string,
		prefixedAlternateItemKey?: string,
	): void => {
		let contentIndex: number;
		if (block) {
			clearStreamingPartialJson(block);
			contentIndex = contentIndexOf(block);
		} else {
			pushContentBlock(toolCall);
			contentIndex = output.content.length - 1;
		}
		closeOpenItem(outputIndex, itemId, entry, alternateItemKey, prefixedAlternateItemKey);
		stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
	};

	let sawFirstToken = false;
	// Whether the current stream produced a completed native `web_search_call`
	// output item. A provider-hosted search that finishes without yield is
	// progress evidence: the turn should pause for continuation rather than end.
	let sawCompletedWebSearchCall = false;

	for await (const event of openaiStream) {
		const terminalEvent = getOpenAIResponsesTerminalEvent(event);
		// Cloud can forward a tier on the preamble and omit it on the usage-bearing final event.
		if (model.provider === "stencil" && !terminalEvent && "response" in event && isRecord(event.response)) {
			output.serviceTier = recordStencilServedTier(
				model,
				output.usage,
				event.response.service_tier,
				output.serviceTier,
			);
		}
		if (event.type === "response.created") {
			output.responseId = event.response.id;
		} else if (event.type === "response.output_item.added") {
			if (!sawFirstToken) {
				sawFirstToken = true;
				options?.onFirstToken?.();
			}
			const item = event.item;
			if (item.type === "reasoning") {
				const block: ThinkingContent = { type: "thinking", thinking: "", itemId: item.id };
				pushContentBlock(block);
				registerOpenItem(event.output_index, item.id, { item, block });
				stream.push({ type: "thinking_start", contentIndex: contentIndexOf(block), partial: output });
			} else if (item.type === "message") {
				const block: TextContent = {
					type: "text",
					text: "",
					textSignature: encodeTextSignatureV1(item.id, item.phase ?? undefined),
				};
				pushContentBlock(block);
				registerOpenItem(event.output_index, item.id, { item, block });
				stream.push({ type: "text_start", contentIndex: contentIndexOf(block), partial: output });
			} else if (item.type === "function_call") {
				const block: StreamingToolCallBlock = functionCallStreamingBlock(
					item,
					options?.toolNamesByWire?.get(item.name) ?? item.name,
				);
				openToolCall(
					block,
					{ item, block },
					event.output_index,
					item.id,
					item.call_id,
					prefixedFunctionCallItemKey(item.call_id),
				);
			} else if (item.type === "computer_call") {
				const block: StreamingToolCallBlock = computerCallStreamingBlock(item);
				openToolCall(block, { item, block }, event.output_index, item.id, item.call_id);
			} else if (item.type === "video_metadata_call") {
				const block: StreamingToolCallBlock = videoMetadataCallStreamingBlock(item);
				openToolCall(block, { item, block }, event.output_index, item.id, item.call_id);
			} else if (item.type === "video_read_call") {
				const block: StreamingToolCallBlock = videoReadCallStreamingBlock(item);
				openToolCall(block, { item, block }, event.output_index, item.id, item.call_id);
			} else if (item.type === "custom_tool_call") {
				const block: StreamingToolCallBlock = customToolCallStreamingBlock(item);
				openToolCall(
					block,
					{ item, block },
					event.output_index,
					item.id,
					item.call_id,
					prefixedFunctionCallItemKey(item.call_id),
				);
			}
		} else if (event.type === "response.reasoning_summary_part.added") {
			const entry = lookupOpenItem(event);
			if (entry?.item.type === "reasoning") appendReasoningSummaryPart(entry.item, event.part);
		} else if (event.type === "response.reasoning_summary_text.delta") {
			const entry = lookupOpenItem(event);
			if (entry?.item.type === "reasoning" && entry.block.type === "thinking") {
				appendReasoningSummaryTextDelta(
					entry.item,
					entry.block,
					event.delta,
					stream,
					output,
					contentIndexOf(entry.block),
					event.summary_index,
				);
			}
		} else if (event.type === "response.reasoning_summary_text.done") {
			const entry = lookupOpenItem(event);
			if (entry?.item.type === "reasoning" && entry.block.type === "thinking") {
				applyReasoningSummaryTextDone(
					entry.item,
					entry.block,
					event.text,
					event.summary_index,
					stream,
					output,
					contentIndexOf(entry.block),
				);
			}
		} else if (event.type === "response.reasoning_summary_part.done") {
			const entry = lookupOpenItem(event);
			if (entry?.item.type === "reasoning" && entry.block.type === "thinking") {
				appendReasoningSummaryPartDone(entry.item, entry.block, stream, output, contentIndexOf(entry.block));
			}
		} else if (event.type === "response.reasoning_text.delta") {
			// Raw reasoning text delta from local providers that stream thinking
			// directly rather than via the OpenAI summary tracking protocol.
			const entry = lookupOpenItem(event);
			const delta = optionalResponsesText(event.delta, "reasoning delta");
			if (entry?.item.type === "reasoning" && entry.block.type === "thinking" && delta) {
				entry.block.thinking += delta;
				stream.push({
					type: "thinking_delta",
					contentIndex: contentIndexOf(entry.block),
					delta,
					partial: output,
				});
			}
		} else if (event.type === "response.content_part.added") {
			const entry = lookupOpenItem(event);
			if (entry?.item.type === "message") appendMessageContentPart(entry.item, event.part);
		} else if (event.type === "response.output_text.delta" || event.type === "response.refusal.delta") {
			const entry = lookupOpenItem(event);
			if (entry?.item.type === "message" && entry.block.type === "text") {
				appendMessageTextDelta(
					entry.item,
					entry.block,
					event.delta,
					stream,
					output,
					contentIndexOf(entry.block),
					event.type === "response.output_text.delta" ? "output_text" : "refusal",
				);
			}
		} else if (event.type === "response.output_text.done" || event.type === "response.refusal.done") {
			const entry = lookupOpenItem(event);
			if (entry?.item.type === "message" && entry.block.type === "text") {
				applyMessageTextDone(
					entry.item,
					entry.block,
					event.type === "response.output_text.done" ? event.text : event.refusal,
					stream,
					output,
					contentIndexOf(entry.block),
					event.type === "response.output_text.done" ? "output_text" : "refusal",
				);
			}
		} else if (event.type === "response.function_call_arguments.delta") {
			const entry = lookupOpenFunctionCallItem(event);
			if (entry?.item.type === "function_call" && entry.block.type === "toolCall") {
				accumulateToolCallArgumentsDelta(entry.block, event.delta, stream, output, contentIndexOf(entry.block));
			}
		} else if (event.type === "response.function_call_arguments.done") {
			const entry = lookupOpenFunctionCallItem(event);
			const args = optionalResponsesText(event.arguments, "function call arguments");
			if (entry?.item.type === "function_call" && entry.block.type === "toolCall" && args !== undefined) {
				finalizeToolCallArgumentsDone(entry.block, args);
				entry.block[kStreamingArgumentsDone] = true;
			}
		} else if (event.type === "response.custom_tool_call_input.delta") {
			const entry = lookupOpenToolCallAlias(event, "custom_tool_call");
			if (entry?.item.type === "custom_tool_call" && entry.block.type === "toolCall") {
				accumulateCustomToolCallInputDelta(
					entry.block,
					event.delta,
					stream,
					output,
					contentIndexOf(entry.block),
					options?.tools,
				);
			}
		} else if (event.type === "response.custom_tool_call_input.done") {
			const entry = lookupOpenToolCallAlias(event, "custom_tool_call");
			const input = optionalResponsesText(event.input, "custom tool input");
			if (entry?.item.type === "custom_tool_call" && entry.block.type === "toolCall" && input !== undefined) {
				finalizeCustomToolCallInputDone(entry.block, input, options?.tools);
				entry.block[kStreamingArgumentsDone] = true;
			}
		} else if (event.type === "response.output_item.done") {
			const item = cloneJsonTree(event.item);
			const entry =
				item.type === "function_call" || item.type === "custom_tool_call"
					? lookupOpenItem({ output_index: event.output_index, item_id: item.id ?? item.call_id })
					: lookupOpenItem({ output_index: event.output_index, item_id: item.id ?? undefined });
			if (item.type === "reasoning") {
				// Prefer the routed entry; the bare itemId find misroutes when ids are
				// absent (`undefined === undefined` matches the FIRST thinking block) and
				// misses entirely when the done-event id drifts from the added-event id.
				const reasoningBlock =
					entry?.block.type === "thinking"
						? entry.block
						: (output.content.find(b => b.type === "thinking" && (b as ThinkingContent).itemId === item.id) as
								| ThinkingContent
								| undefined);
				if (reasoningBlock) {
					reasoningBlock.thinking = finalizeReasoningThinking(item, reasoningBlock.thinking);
					reasoningBlock.thinkingSignature = JSON.stringify(item);
					settleReasoningSummary(item, reasoningBlock);
					if (!output.upstreamModel) output.upstreamModel = servedModelFromOpenRouterReasoning(item);
					stream.push({
						type: "thinking_end",
						contentIndex: contentIndexOf(reasoningBlock),
						content: reasoningBlock.thinking,
						partial: output,
					});
				}
				closeOpenItem(event.output_index, item.id, entry);
			} else if (item.type === "message") {
				const block = entry?.block.type === "text" ? entry.block : undefined;
				const text = finalizeMessageText(item, block?.text ?? "");
				const textSignature = encodeTextSignatureV1(item.id, item.phase ?? undefined);
				let contentIndex: number;
				if (block) {
					block.text = text;
					block.textSignature = textSignature;
					contentIndex = contentIndexOf(block);
				} else {
					// `output_item.added` never arrived (lossy proxy) — synthesize the
					// block so the final message still carries the authoritative text.
					const synthesized: TextContent = { type: "text", text, textSignature };
					pushContentBlock(synthesized);
					contentIndex = output.content.length - 1;
				}
				stream.push({ type: "text_end", contentIndex, content: text, partial: output });
				closeOpenItem(event.output_index, item.id, entry);
			} else if (item.type === "function_call") {
				const block = entry?.block.type === "toolCall" ? entry.block : undefined;
				// A blank `.done` leaves the delta buffer in place, so the item's own arguments still win.
				const args =
					block?.[kStreamingArgumentsDone] && block[kStreamingPartialJson] === undefined
						? block.arguments
						: item.arguments
							? parseToolCallArguments(item.arguments)
							: parseToolCallArguments(block?.[kStreamingPartialJson]);
				item.arguments = replayableToolCallArguments(item.arguments, args);
				const toolCall: ToolCall = {
					type: "toolCall",
					id: encodeResponsesToolCallId(item.call_id, item.id),
					name: options?.toolNamesByWire?.get(item.name) ?? item.name,
					arguments: args,
					...(item.namespace ? { namespace: item.namespace } : {}),
				};
				if (block) {
					// Persist the authoritative final args on the stored block. The
					// throttled delta parser may have skipped the last partial parse,
					// leaving block.arguments stale (often `{}`); the emitted toolCall
					// and the persisted block must agree.
					block.arguments = args;
					if (item.namespace) block.namespace = item.namespace;
				}
				endToolCall(
					block,
					toolCall,
					entry,
					event.output_index,
					item.id,
					item.call_id,
					prefixedFunctionCallItemKey(item.call_id),
				);
			} else if (item.type === "computer_call") {
				const block = entry?.block.type === "toolCall" ? entry.block : undefined;
				const toolCall: ToolCall = {
					type: "toolCall",
					id: encodeResponsesToolCallId(item.call_id, item.id),
					name: "computer",
					arguments: {},
					providerMetadata: computerCallMetadata(item),
				};
				if (block) {
					block.id = toolCall.id;
					block.providerMetadata = toolCall.providerMetadata;
				}
				endToolCall(block, toolCall, entry, event.output_index, item.id, item.call_id);
			} else if (item.type === "video_metadata_call") {
				const block = entry?.block.type === "toolCall" ? entry.block : undefined;
				const toolCall: ToolCall = {
					type: "toolCall",
					id: encodeResponsesToolCallId(item.call_id, item.id),
					name: "video_read",
					arguments: videoMetadataToolArgs(item),
					providerMetadata: videoMetadataCallMetadata(item),
				};
				if (block) {
					block.id = toolCall.id;
					block.arguments = toolCall.arguments;
					block.providerMetadata = toolCall.providerMetadata;
				}
				endToolCall(block, toolCall, entry, event.output_index, item.id, item.call_id);
			} else if (item.type === "video_read_call") {
				const block = entry?.block.type === "toolCall" ? entry.block : undefined;
				const toolCall: ToolCall = {
					type: "toolCall",
					id: encodeResponsesToolCallId(item.call_id, item.id),
					name: "video_read",
					arguments: videoReadToolArgs(item),
					providerMetadata: videoReadCallMetadata(item),
				};
				if (block) {
					block.id = toolCall.id;
					block.arguments = toolCall.arguments;
					block.providerMetadata = toolCall.providerMetadata;
				}
				endToolCall(block, toolCall, entry, event.output_index, item.id, item.call_id);
			} else if (item.type === "custom_tool_call") {
				const block = entry?.block.type === "toolCall" ? entry.block : undefined;
				// A supplied null/non-string terminal input is malformed; an empty or
				// omitted one must not wipe input already completed through
				// `custom_tool_call_input.done` (mirrors the function-call path's
				// completed-args precedence).
				const terminalInput = optionalResponsesText(item.input, "custom tool input");
				const completedInput = block?.[kStreamingArgumentsDone]
					? optionalResponsesText(block.arguments.input, "custom tool input")
					: undefined;
				const streamedInput = block?.[kStreamingPartialJson];
				const rawInput =
					terminalInput !== undefined && terminalInput.length > 0
						? terminalInput
						: completedInput !== undefined && completedInput.length > 0
							? completedInput
							: streamedInput !== undefined && streamedInput.length > 0
								? streamedInput
								: "";
				const format = options?.tools?.find(tool => (tool.customWireName ?? tool.name) === item.name)?.customFormat;
				const input = format ? customToolInput(format, rawInput) : rawInput;
				const toolCall: ToolCall = {
					type: "toolCall",
					id: encodeResponsesToolCallId(item.call_id, item.id),
					name: item.name,
					arguments: { input },
					customWireName: item.name,
					...(item.namespace ? { namespace: item.namespace } : {}),
				};
				if (block) {
					// Persist the final input on the stored block, mirroring the function_call branch above.
					block.arguments = { input };
					if (item.namespace) block.namespace = item.namespace;
				}
				endToolCall(
					block,
					toolCall,
					entry,
					event.output_index,
					item.id,
					item.call_id,
					prefixedFunctionCallItemKey(item.call_id),
				);
			} else if (item.type === "web_search_call" && (item.status === undefined || item.status === "completed")) {
				// A completed provider-hosted web search is progress evidence even when
				// the model never surfaced an answer; the agent loop continues from it.
				sawCompletedWebSearchCall = true;
			} else if (item.type === "image_generation_call" && item.status === "completed" && item.result) {
				appendResponsesImageResult(output, stream, item.result);
			}
			// After the branches so the native history item carries any normalization above.
			options?.onOutputItemDone?.(item);
		} else if (terminalEvent) {
			const response = terminalEvent.response;
			const shouldPromoteIncompleteToolUse =
				response?.status === "incomplete" &&
				response.incomplete_details?.reason === "max_output_tokens" &&
				hasExecutableIncompleteResponsesToolCalls(output);
			finalizePendingResponsesToolCalls(output);
			if (response?.id) {
				output.responseId = response.id;
			}
			populateResponsesUsageFromResponse(output, response?.usage);
			if (resolveCatalogPolicy(model).reportsAiu === true) {
				// Copilot reports the charge as a top-level `copilot_usage` field of the
				// terminal event, a sibling of `response`.
				applyCopilotUsageFrame(output.usage, terminalEvent);
			}
			recordResponsesInputTransformations(output, response?.input_transformations);
			calculateCost(model, output.usage, output.timestamp);
			applyProviderReportedCost(model, output.usage, response?.usage);
			const echo = (response as { service_tier?: unknown } | undefined)?.service_tier;
			output.serviceTier = applyOpenAIResponsesServiceTierCost(
				model,
				output.usage,
				echo,
				options?.requestServiceTier,
				output.serviceTier,
			);
			output.stopReason = mapOpenAIResponsesStopReason(response?.status);
			const nativeError = getNativeFinishReasonError(
				(response as { native_finish_reason?: unknown } | undefined)?.native_finish_reason,
			);
			if (nativeError) {
				throw new AIError.ProviderResponseError(
					response?.id ? `${nativeError}; response ID: ${response.id}` : nativeError,
					{ provider: model.provider, kind: "output" },
				);
			}
			if (response?.status === "failed" || response?.status === "cancelled") {
				throwOpenAIResponsesEventError(event, output, model.provider);
			}
			if (response?.status === "incomplete" && response.incomplete_details?.reason === "content_filter") {
				// A content-filtered turn is a failure, not a token-cap truncation —
				// mapping it to "length" would route the agent loop into "shorten your
				// output" recovery against a filtered prompt.
				throw new AIError.ProviderResponseError("incomplete: content_filter", {
					provider: model.provider,
					kind: "content-blocked",
				});
			}
			promoteResponsesToolUseStopReason(
				output,
				(response as { end_turn?: boolean } | undefined)?.end_turn,
				shouldPromoteIncompleteToolUse,
			);
			// A completed provider-hosted web search that yielded no visible answer
			// (no text, image, or client tool call) is progress, not a dead end:
			// pause the turn so the agent loop re-samples with the search results
			// instead of silently ending. Reasoning/native output items are preserved
			// for replay. A search followed by visible output stays a normal stop.
			if (sawCompletedWebSearchCall && output.stopReason === "stop" && !hasVisibleAssistantContent(output)) {
				output.stopDetails = { type: "pause_turn" };
			}
			options?.onCompleted?.();
			// `response.completed`/`response.incomplete`/`response.done` is the last event of a
			// Responses stream. Stop pulling instead of waiting for the server to
			// close the connection: misbehaving providers keep the socket open
			// after the terminal event, which would park this loop until the idle
			// watchdog converts an already-successful turn into a timeout error.
			// Breaking unwinds the iterator chain (the consumer's `.return()`
			// reaches the SDK stream), actively releasing the connection.
			break;
		} else if (event.type === "error") {
			throwOpenAIResponsesEventError(event, output, model.provider);
		} else if (event.type === "response.failed") {
			throwOpenAIResponsesEventError(event, output, model.provider);
		}
	}
}

export function mapOpenAIResponsesStopReason(status: ResponseStatus | undefined): StopReason {
	if (!status) return "stop";
	switch (status) {
		case "completed":
			return "stop";
		case "incomplete":
			return "length";
		case "failed":
		case "cancelled":
			return "error";
		case "in_progress":
		case "queued":
			return "stop";
		default: {
			// Compile-time exhaustiveness; at runtime a brand-new status from the
			// server must degrade gracefully instead of failing a fully-streamed
			// response.
			const exhaustive: never = status;
			logger.warn("Unhandled OpenAI Responses stop reason", { status: exhaustive });
			return "stop";
		}
	}
}

export function hasExecutableIncompleteResponsesToolCalls(output: AssistantMessage): boolean {
	let hasToolCall = false;
	for (const block of output.content) {
		if (block.type !== "toolCall") continue;
		hasToolCall = true;
		const pending = block as ToolCall & {
			[kStreamingPartialJson]?: string;
			[kStreamingArgumentsDone]?: boolean;
		};
		if (pending.providerMetadata?.type === "computer") {
			if (pending.providerMetadata.actions.length === 0) return false;
			continue;
		}
		const rawArguments = pending[kStreamingPartialJson];
		// `output_item.done` is not positive completion proof: our Responses
		// compatibility encoder force-closes still-open calls before forwarding an
		// upstream `length` stop. Only an explicit arguments/input-done event sets
		// this marker; an open ordinary call can instead prove completion with its
		// retained strict-complete JSON.
		if (pending[kStreamingArgumentsDone]) continue;
		if (pending.customWireName !== undefined || rawArguments === undefined) return false;
		if (classifyJsonPrefix(rawArguments) !== "complete") return false;
	}
	return hasToolCall;
}

/**
 * Finalize any streamed toolCall block whose `output_item.done` never arrived
 * (lossy proxy, or a terminal event that raced the per-item done): parse the
 * accumulated `partialJson` into authoritative arguments and strip the transient
 * streaming fields so they never persist. Shared by the chat-Responses decoder
 * and the Codex decoder. Closed blocks already cleared these fields, so walking
 * the full content list leaves them untouched.
 */
export function finalizePendingResponsesToolCalls(output: AssistantMessage): void {
	for (const block of output.content) {
		if (block.type !== "toolCall") continue;
		const pending = block as ToolCall & {
			[kStreamingPartialJson]?: string;
			[kStreamingLastParseLen]?: number;
			[kStreamingArgumentsDone]?: boolean;
		};
		if (pending[kStreamingPartialJson] && !pending[kStreamingArgumentsDone]) {
			pending.arguments =
				pending.customWireName !== undefined
					? { input: pending[kStreamingPartialJson] }
					: parseToolCallArguments(pending[kStreamingPartialJson]);
		}
		clearStreamingPartialJson(pending);
	}
}

/**
 * Apply the Responses terminal stop-reason invariants shared by the chat-Responses
 * and Codex decoders: a turn that produced tool calls becomes `toolUse`, and a
 * Codex-lineage `end_turn: false` marker pauses the turn so the agent loop
 * re-samples instead of ending. Callers set `output.stopReason` from the wire
 * status first via {@link mapOpenAIResponsesStopReason}.
 */
export function promoteResponsesToolUseStopReason(
	output: AssistantMessage,
	endTurn: boolean | undefined,
	promoteIncompleteToolUse = false,
): void {
	if (
		output.content.some(block => block.type === "toolCall") &&
		(output.stopReason === "stop" || (promoteIncompleteToolUse && output.stopReason === "length"))
	) {
		output.stopReason = "toolUse";
	}
	if (endTurn === false && output.stopReason === "stop") {
		output.stopDetails = { type: "pause_turn" };
	}
}

/** A copy of `headers` carrying `X-Stainless-Timeout` (whole seconds) when the request has a timeout. */
export function withStainlessTimeout(
	headers: Record<string, string>,
	requestTimeoutMs: number | undefined,
): Record<string, string> {
	const out = { ...headers };
	if (requestTimeoutMs !== undefined) out["X-Stainless-Timeout"] = Math.floor(requestTimeoutMs / 1000).toString();
	return out;
}

/**
 * Forwards raw SSE frames to `onSseEvent`, naming untyped frames after their
 * JSON payload's `type` (or `object`) so diagnostics read like typed streams;
 * undefined without a listener so raw wire capture stays off.
 */
export function openAIRawSseObserver(
	onSseEvent: StreamOptions["onSseEvent"],
	model: Model<Api>,
): ((event: ServerSentEvent) => void) | undefined {
	if (!onSseEvent) return undefined;
	return event => {
		if (!event.event && event.data && event.data !== "[DONE]") {
			try {
				const parsed = JSON.parse(event.data);
				const resolvedEvent =
					typeof parsed.type === "string" ? parsed.type : typeof parsed.object === "string" ? parsed.object : null;
				if (resolvedEvent) {
					event.event = resolvedEvent;
					event.raw = [`event: ${resolvedEvent}`, ...event.raw];
				}
			} catch {}
		}
		onSseEvent(rawSseEvent(event), model);
	};
}

/** Extension fields we add on top of `ResponseCreateParamsStreaming` across the Responses-family providers. */
export type ResponsesSamplingParamsExtras = {
	top_p?: number;
	top_k?: number;
	min_p?: number;
	presence_penalty?: number;
	repetition_penalty?: number;
};

type CommonResponsesParams = ResponseCreateParamsStreaming & ResponsesSamplingParamsExtras;

type CommonSamplingOptions = Pick<
	StreamOptions,
	"temperature" | "topP" | "topK" | "minP" | "presencePenalty" | "repetitionPenalty" | "maxTokens"
> & { serviceTier?: ServiceTier };

/**
 * Apply the common `StreamOptions` → Responses sampling-parameter mapping (max output tokens,
 * temperature, top-p/k, min-p, presence/repetition penalties, service tier). Mutates `params`.
 *
 * `max_output_tokens` is suppressed when {@link Model.omitMaxOutputTokens} is `true`, so
 * proxies (notably Ollama) that forward to upstream APIs with an unknown output-token cap
 * can let the upstream apply its own default instead of 400-ing on `maxTokens` values that
 * reflect the model's context window rather than the upstream output limit.
 */
export function applyCommonResponsesSamplingParams<P extends CommonResponsesParams>(
	params: P,
	options: CommonSamplingOptions | undefined,
	model: CatalogPolicyInputs &
		Pick<Model, "omitMaxOutputTokens" | "maxTokens" | "identity"> & {
			compat: Pick<
				ResolvedOpenAISharedCompat,
				"supportsSamplingParams" | "samplingParameters" | "supportsPenaltyAndStopParams" | "clampOutputToModelMax"
			>;
		},
): void {
	if (options?.maxTokens && !model.omitMaxOutputTokens) {
		params.max_output_tokens = Math.min(
			options.maxTokens,
			model.maxTokens ?? Number.POSITIVE_INFINITY,
			resolveOpenAIResponsesOutputClamp(model) ?? OPENAI_MAX_OUTPUT_TOKENS,
		);
	}
	// OpenAI proprietary reasoning models (o-series, gpt-5+) reject explicit
	// sampling params with a 400 on every serving host (#5606).
	if (model.compat.supportsSamplingParams) {
		if (options?.temperature !== undefined || options?.topP !== undefined || options?.topK !== undefined) {
			const allowed = resolveOpenAISamplingParameters(model, model.compat.samplingParameters);
			if (options.temperature !== undefined && allowed.includes("temperature"))
				params.temperature = options.temperature;
			if (options.topP !== undefined && allowed.includes("top_p")) params.top_p = options.topP;
			if (options.topK !== undefined && allowed.includes("top_k")) params.top_k = options.topK;
		}
		if (options?.minP !== undefined) params.min_p = options.minP;
		if (model.compat.supportsPenaltyAndStopParams) {
			if (options?.presencePenalty !== undefined) params.presence_penalty = options.presencePenalty;
			if (options?.repetitionPenalty !== undefined) params.repetition_penalty = options.repetitionPenalty;
		}
	}
	applyOpenAIServiceTier(params, options?.serviceTier, model);
}

type ReasoningOptions = {
	reasoning?: string;
	reasoningSummary?: ReasoningSummary | null;
	disableReasoning?: boolean;
	toolChoice?: unknown;
};

/**
 * Resolve the caller's reasoning-summary request against catalog compat.
 * Hosts that reject `reasoning.summary` get an explicit `null` (wire omission)
 * whenever reasoning is engaged, so the policy never fills the `"auto"` default.
 */
export function resolveReasoningSummaryOption(
	model: Model<"openai-responses" | "azure-openai-responses" | "openai-codex-responses">,
	options: { reasoning?: string; reasoningSummary?: ReasoningSummary | null } | undefined,
): ReasoningSummary | null | undefined {
	if (model.compat.supportsReasoningSummary) {
		if (options?.reasoningSummary !== undefined) return options.reasoningSummary;
		return options?.reasoning === undefined ? undefined : model.compat.reasoningSummaryDefault;
	}
	return options?.reasoning === undefined ? undefined : null;
}

export interface ApplyResponsesCompatPolicyOptions {
	reasoningSummary?: ReasoningSummary | null;
	mapEffort?: (effort: string) => string;
	/**
	 * Suppress native reasoning by sending `reasoning.effort: "none"` — the only
	 * disable level the Responses API defines (`"off"` is not a wire value and
	 * 400s everywhere). Gateways that reject `none` for a given model are
	 * handled by the reasoning-effort fallback retry, which clamps to the
	 * lowest level the error reports as allowed.
	 */
	forceReasoningOff?: boolean;
}

export function applyResponsesCompatPolicy<P extends ResponseCreateParamsStreaming>(
	params: P,
	policy: OpenAICompatPolicy,
	options: ApplyResponsesCompatPolicyOptions | undefined,
): void {
	const reasoning = policy.reasoning;
	if (options?.forceReasoningOff) {
		params.reasoning = { effort: "none" } as P["reasoning"];
		return;
	}
	if (!reasoning.modelSupported) return;
	if (reasoning.includeEncryptedReasoning) {
		const include = params.include ?? [];
		if (!include.includes("reasoning.encrypted_content")) include.push("reasoning.encrypted_content");
		params.include = include;
	}

	if (reasoning.disabled) {
		if (reasoning.disableMode === "openrouter-enabled-false") {
			params.reasoning = { enabled: false } as P["reasoning"];
			return;
		}
		if (
			(reasoning.disableMode === "lowest-effort" || reasoning.disableMode === "none-effort") &&
			reasoning.wireEffort !== undefined &&
			!reasoning.omitReasoningEffort
		) {
			type ReasoningParam = NonNullable<ResponseCreateParamsStreaming["reasoning"]>;
			params.reasoning = { effort: reasoning.wireEffort as ReasoningParam["effort"] } as P["reasoning"] &
				ReasoningParam;
			return;
		}
		return;
	}

	type ReasoningParam = NonNullable<ResponseCreateParamsStreaming["reasoning"]>;
	const summary = options?.reasoningSummary;
	const requested = reasoning.requestedEffort;
	if (requested === undefined || reasoning.omitReasoningEffort) {
		// No effort on the wire: a summary level goes alone so the host keeps its default effort.
		if (summary) params.reasoning = { summary } as P["reasoning"] & ReasoningParam;
		return;
	}
	const wireEffort = reasoning.wireEffort ?? options?.mapEffort?.(requested) ?? requested;
	const reasoningParams: ReasoningParam = { effort: wireEffort as ReasoningParam["effort"] };
	if (summary !== null) reasoningParams.summary = summary ?? "auto";
	params.reasoning = reasoningParams as P["reasoning"];
}

/**
 * Apply reasoning-related Responses parameters. Default behavior comes from
 * catalog compat; include/omit arguments are explicit adapter-wrapper overrides.
 */
export function applyResponsesReasoningParams<P extends ResponseCreateParamsStreaming>(
	params: P,
	model: Model<"openai-responses" | "azure-openai-responses" | "openai-codex-responses">,
	options: ReasoningOptions | undefined,
	mapEffort?: (effort: string) => string,
	includeEncryptedReasoning?: boolean,
	omitReasoningEffort?: boolean,
): void {
	return applyResponsesCompatPolicy(
		params,
		resolveOpenAICompatPolicy(model, {
			endpoint: "responses",
			reasoning: options?.reasoning,
			disableReasoning: options?.disableReasoning,
			toolChoice: options?.toolChoice,
			includeEncryptedReasoning,
			omitReasoningEffort,
		}),
		{ reasoningSummary: resolveReasoningSummaryOption(model, options), mapEffort },
	);
}

/** Populate `output.usage` from a Responses-API `response.usage` payload. Does not invoke `calculateCost`. */
export function populateResponsesUsageFromResponse(
	output: AssistantMessage,
	usage:
		| {
				input_tokens?: number | null;
				output_tokens?: number | null;
				total_tokens?: number | null;
				prompt_cache_hit_tokens?: number | null;
				prompt_cache_miss_tokens?: number | null;
				input_tokens_details?: {
					cached_tokens?: number | null;
					cache_write_tokens?: number | null;
					cache_write_tokens_details?: ResponsesCacheWriteTtlDetails | null;
					orchestration_input_tokens?: number | null;
					orchestration_input_cached_tokens?: number | null;
				} | null;
				cache_write_tokens_details?: ResponsesCacheWriteTtlDetails | null;
				output_tokens_details?: {
					reasoning_tokens?: number | null;
					orchestration_output_tokens?: number | null;
				} | null;
		  }
		| null
		| undefined,
): void {
	if (!usage) return;
	const details = usage.input_tokens_details;
	const outputDetails = usage.output_tokens_details;
	const reportedInputTokens = usage.input_tokens ?? 0;
	const reportedOutputTokens = usage.output_tokens ?? 0;
	const reportedCachedTokens = details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? 0;
	const orchestrationInputTokens = details?.orchestration_input_tokens ?? 0;
	const orchestrationInputCachedTokens = details?.orchestration_input_cached_tokens ?? 0;
	const orchestrationOutputTokens = outputDetails?.orchestration_output_tokens ?? 0;
	const reportedTotalTokens = typeof usage.total_tokens === "number" ? usage.total_tokens : undefined;
	const reportedPrimaryTokens = reportedInputTokens + reportedOutputTokens;
	const reportedWithSeparateOrchestration =
		reportedPrimaryTokens + orchestrationInputTokens + orchestrationOutputTokens;
	const primaryIncludesOrchestration =
		reportedTotalTokens !== undefined &&
		orchestrationInputTokens + orchestrationOutputTokens > 0 &&
		Math.abs(reportedTotalTokens - reportedPrimaryTokens) <=
			Math.abs(reportedTotalTokens - reportedWithSeparateOrchestration);
	const orchestrationInputCached = Math.min(orchestrationInputTokens, orchestrationInputCachedTokens);
	const orchestrationInput = Math.max(0, orchestrationInputTokens - orchestrationInputCached);
	const accounting = calculateOpenAIUsageAccounting({
		promptTokens: Math.max(0, reportedInputTokens - (primaryIncludesOrchestration ? orchestrationInputTokens : 0)),
		outputTokens: Math.max(0, reportedOutputTokens - (primaryIncludesOrchestration ? orchestrationOutputTokens : 0)),
		cachedTokens: Math.max(0, reportedCachedTokens - (primaryIncludesOrchestration ? orchestrationInputCached : 0)),
		reasoningTokens: outputDetails?.reasoning_tokens ?? 0,
		cacheWriteOpenRouter: responsesCacheWriteTokens(
			details?.cache_write_tokens,
			details?.cache_write_tokens_details ?? usage.cache_write_tokens_details,
		),
		cacheWriteDeepSeek: usage.prompt_cache_miss_tokens ?? undefined,
		hasDeepSeekCacheHitAndMiss:
			usage.prompt_cache_hit_tokens !== undefined && usage.prompt_cache_miss_tokens !== undefined,
	});
	const orchestrationTotal = orchestrationInput + orchestrationInputCached + orchestrationOutputTokens;
	if (orchestrationTotal > 0) {
		accounting.orchestration = {
			...(orchestrationInput > 0 ? { input: orchestrationInput } : {}),
			...(orchestrationInputCached > 0 ? { cacheRead: orchestrationInputCached } : {}),
			...(orchestrationOutputTokens > 0 ? { output: orchestrationOutputTokens } : {}),
		};
		accounting.totalTokens = reportedTotalTokens ?? accounting.totalTokens + orchestrationTotal;
	}

	// Wholesale replacement must not drop provider-annotated extras (Copilot
	// premium-request accounting): the failed/cancelled paths throw right after
	// this call with no later chance to re-apply.
	const premiumRequests = output.usage.premiumRequests;
	output.usage = {
		...accounting,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	if (premiumRequests !== undefined) {
		output.usage.premiumRequests = premiumRequests;
	}
}

/**
 * Structural equality for the chain prefix/option check, equivalent to the
 * default {@link Bun.deepEquals} (own enumerable keys, `absent ≡ own-undefined`)
 * except for two deliberate exclusions:
 *  - **symbol-keyed properties are ignored** — `for…in` walks enumerable
 *    *string* keys only (never symbols); these are plain wire items whose
 *    prototype contributes no enumerable keys, so iteration is effectively
 *    own-string-keyed. That is how the transient streaming symbols
 *    (`block-symbols.ts`) stamped onto live request items are excluded (the
 *    deep-cloned baseline never carries them). Do NOT add an
 *    `Object.getOwnPropertySymbols` pass, or those symbols resurface and break
 *    chaining.
 *  - keys listed in `omitKeys` are skipped (the option compare omits `input`
 *    and the per-turn `client_metadata`).
 * A defined value differing across sides IS a difference; a key undefined or
 * absent on both stays equal. Nested values use full {@link Bun.deepEquals}.
 */
function deepEqualsWithout(
	a: unknown,
	b: unknown,
	omitKeys?: Readonly<Record<string, boolean>>,
	additionalOmitKeys?: Readonly<Record<string, boolean>>,
): boolean {
	if (!a || !b || typeof a !== "object" || typeof b !== "object") return Bun.deepEquals(a, b);
	const ao = a as Record<string, unknown>;
	const bo = b as Record<string, unknown>;
	for (const key in ao) {
		if (omitKeys?.[key] || additionalOmitKeys?.[key]) continue;
		const av = ao[key];
		const bv = bo[key];
		if (av !== bv && !Bun.deepEquals(av, bv)) return false;
	}
	for (const key in bo) {
		if (omitKeys?.[key] || additionalOmitKeys?.[key]) continue;
		if (bo[key] !== undefined && !(key in ao)) return false;
	}
	return true;
}

const TOP_LEVEL_EXCLUDE_MAP = {
	input: true,
	client_metadata: true,
};

/**
 * Output-only lifecycle metadata excluded from per-item prefix identity:
 * replay sanitization strips `status` from message/function_call/custom
 * tool items (they reject output lifecycle fields), so raw response items
 * must not be distinguished from their sanitized replay form.
 */
const ITEM_LIFECYCLE_EXCLUDE_MAP = {
	status: true,
};

/**
 * Replay sanitization strips output item IDs from message/function/custom
 * assistant items. A live transcript rebuilt from the corresponding agent
 * message may still retain that ID; it is output-only identity, while call_id
 * remains the semantic tool/result pairing key.
 */
const REPLAY_SANITIZED_ITEM_EXCLUDE_MAP = {
	status: true,
	id: true,
};

/**
 * Strict-prefix delta for stateful `previous_response_id` chaining, shared by
 * standard Responses HTTP/WS and Codex WS:
 * returns the input items the current request appends beyond the previous
 * request's input plus the previous response's output items, or null when the
 * request options differ or history mutated (the chain must break). Per-turn
 * `client_metadata` (e.g. rotating turn ids) is excluded from the option
 * comparison; codex-rs excludes it from the same check.
 */
export function buildResponsesDeltaInput<TItem extends ResponseInputItem | InputItem>(
	previous: { input?: string | TItem[] | null } | undefined,
	previousResponseItems: readonly TItem[] | undefined,
	current: { input?: string | TItem[] | null },
	additionalTopLevelExcludeMap?: Readonly<Record<string, boolean>>,
): TItem[] | null {
	if (!previous) return null;
	if (!Array.isArray(previous.input) || !Array.isArray(current.input)) return null;
	if (!deepEqualsWithout(previous, current, TOP_LEVEL_EXCLUDE_MAP, additionalTopLevelExcludeMap)) {
		return null;
	}

	const baselineLen = (previous.input?.length ?? 0) + (previousResponseItems?.length ?? 0);
	if (current.input.length <= baselineLen) return null;

	let index = 0;
	for (const series of [previous.input, previousResponseItems]) {
		if (!series) continue;
		for (const item of series) {
			const type = item.type;
			const omitKeys =
				type === "message" || type === "function_call" || type === "custom_tool_call"
					? REPLAY_SANITIZED_ITEM_EXCLUDE_MAP
					: ITEM_LIFECYCLE_EXCLUDE_MAP;
			if (deepEqualsWithout(item, current.input[index], omitKeys)) {
				index++;
			} else {
				return null;
			}
		}
	}
	return current.input.slice(index) as TItem[];
}

/** Stored HTTP responses and socket-local WS anchors use the same rejection vocabulary. */
export function isOpenAIResponsesStalePreviousResponseError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	if ("code" in error && error.code === "previous_response_not_found") return true;
	if (!("message" in error) || typeof error.message !== "string") return false;
	return (
		/previous[ _]?response/i.test(error.message) &&
		/not[ _]?found|invalid|expired|stale|unsupported/i.test(error.message)
	);
}

/**
 * The server refused a replayed `encrypted_content` blob it no longer honors:
 * issued under another key or credential (Meta: "reasoning `encrypted_content`
 * was not issued to this caller", also behind gateways that prefix their own
 * wording, and Bedrock with "encrypted reasoning was created for a different
 * account or provider"), expired, or unverifiable (OpenAI `invalid_encrypted_content`).
 * Resending the same history fails the same way; one without the blobs does not.
 */
export function isOpenAIResponsesRefusedEncryptedReasoningError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	if ("code" in error && error.code === "invalid_encrypted_content") return true;
	if (!("message" in error) || typeof error.message !== "string") return false;
	return /encrypted[ _](?:content|reasoning)\b.*?\b(?:was not issued to this caller|has expired|could not be verified|was created for a different account or provider)/i.test(
		error.message,
	);
}

/** Preserve one error/usage mapping for ordinary processing and pre-generation validation negotiation. */
export function throwOpenAIResponsesEventError(
	event: ResponseStreamEvent,
	output: AssistantMessage,
	provider: string,
): never {
	const envelope = event as unknown as Record<string, unknown>;
	if (event.type === "error") {
		const error = isRecord(envelope.error) ? envelope.error : envelope;
		const inBand = AIError.createInBandProviderError(event);
		if (inBand) throw inBand;
		throw new AIError.ProviderResponseError(
			`Error Code ${error.code ?? "unknown"}: ${error.message ?? "no message"}`,
			{ provider, kind: "output" },
		);
	}
	const response = isRecord(envelope.response) ? envelope.response : undefined;
	if (event.type === "response.failed") populateResponsesUsageFromResponse(output, event.response?.usage);
	const statusDetails = isRecord(response?.status_details) ? response.status_details : undefined;
	const error = isRecord(response?.error)
		? response.error
		: isRecord(statusDetails?.error)
			? statusDetails.error
			: undefined;
	const details = isRecord(response?.incomplete_details) ? response.incomplete_details : undefined;
	const inBand = details ? undefined : AIError.createInBandProviderError({ ...response, error });
	if (inBand) throw inBand;
	const message = error
		? `${error.code || "unknown"}: ${error.message || "no message"}`
		: details?.reason
			? `incomplete: ${details.reason}`
			: event.type !== "response.failed" &&
				  typeof statusDetails?.reason === "string" &&
				  statusDetails.reason.length > 0
				? `status_details: ${statusDetails.reason}`
				: "Unknown error (no error details in response)";
	throw new AIError.ProviderResponseError(message, { provider, kind: "output" });
}
