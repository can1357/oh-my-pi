import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { resolveResponsesWebSocketPreference } from "@oh-my-pi/pi-catalog/compat/responses-websocket";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { minimumSupportedEffort } from "@oh-my-pi/pi-catalog/model-thinking";
import { $flag, cloneJsonTree, isUnexpectedSocketCloseMessage, logger, structuredCloneJSON } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import { getEnvApiKey } from "../env-api-key";
import { stripStencilBodySpeed } from "./stencil-speed";
import type {
	Api,
	AssistantMessage,
	CacheRetention,
	Context,
	Model,
	OpenAICompat,
	ProviderSessionState,
	ReasoningSummary,
	ResponsesToolControls,
	ServiceTier,
	StreamFunction,
	StreamOptions,
	Tool,
	ToolChoice,
} from "../types";
import {
	createOpenAIResponsesHistoryPayload,
	normalizeSystemPrompts,
	resolveCacheAffinitySessionId,
	resolveCacheRetention,
	sanitizeOpenAIResponsesAssistantHistoryItemsForReplay,
	systemPromptCacheAnchor,
} from "../utils";
import { createAbortSourceTracker } from "../utils/abort";
import { sendsAdditionalTools } from "../utils/tool-carry";
import { withReplaySafeStreamRetry } from "../utils/empty-completion-retry";
import { AssistantMessageEventStream } from "../utils/event-stream";
import type { RawHttpRequestDump } from "../utils/http-inspector";
import {
	getOpenAIStreamFirstEventTimeoutMs,
	getOpenAIStreamIdleTimeoutMs,
	iterateWithIdleTimeout,
} from "../utils/idle-iterator";
import { wrapLeakedThinkingStream } from "../utils/leaked-thinking-stream";
import { replyCallGrammar } from "../utils/stream-markup-healing";
import { withDefusedToolMarkup } from "../utils/tool-markup-defuse";
import { OpenAIHttpError, postOpenAIStream } from "../utils/openai-http";
import { notifyProviderResponse } from "../utils/provider-response";
import { getProxyForUrl } from "../utils/proxy";
import { toolNamesByWire } from "../utils/tool-names";
import { isOpenAIResponsesProgressEvent } from "../utils/websocket";
import { wrapFetchForRequestCompression } from "../utils/request-compression";
import { reportProviderLatch } from "../utils/provider-latch";
import {
	additionalToolsScopeKey,
	isAdditionalToolsRejection,
	planResponsesRequestTools,
	recordResponsesToolControls,
} from "./responses-tool-controls";
import { notifyProviderRetry, waitForRetry } from "../utils/retry-wait";
import {
	adaptSchemaForStrict,
	findStrictToolSchemaViolation,
	flattenExclusiveRequiredRootUnion,
	NO_STRICT,
	normalizeSchemaForMoonshot,
	sanitizeSchemaForOpenAIResponses,
	toolWireSchema,
} from "../utils/schema";
import {
	isForcedToolChoice,
	mapToOpenAIResponsesToolChoice,
	type OpenAIResponsesToolChoice,
} from "../utils/tool-choice";
import { wireGrammarDefinition } from "./grammar";
import {
	applyEffortFallbackToControlState,
	type OpenAIEffortControlState,
	planStableOpenAIEffort,
	releaseOpenAIEffortControlSession,
	resolveOpenAIEffortControlState,
} from "./openai-configuration-update";
import {
	applyOpenAIReasoningEffortFallback,
	applyOpenAIReasoningEffortRemaps,
	clearOpenAIReasoningEffortFallbackState,
	createOpenAIReasoningEffortFallbackKey,
	createOpenAIReasoningEffortFallbackState,
	getOpenAIReasoningEffortFallback,
	type OpenAIReasoningEffortFallback,
	type OpenAIReasoningEffortFallbackState,
	readOpenAIReasoningEfforts,
	rememberOpenAIReasoningEffortFallback,
	resolveOpenAIReasoningEffortFallback,
} from "./openai-reasoning-fallback";
import { markMissingCopilotUsageFrame } from "./github-copilot-billing";
import { resolveCopilotRequestIdentity, wrapFetchForCopilotFallback } from "./github-copilot-headers";
import { OpenAIResponsesRequestRejection } from "./openai-request-error";
import type {
	Tool as OpenAITool,
	ReasoningEffort,
	ResponseCreateParamsStreaming,
	ResponseInput,
	ResponseInputContent,
	ResponseInputText,
	ResponseStreamEvent,
} from "./openai-responses-wire";
import { type StandardResponsesWebSocketLease, OpenAIResponsesTransportSessions } from "./openai-responses-session";
import {
	applyCommonResponsesSamplingParams,
	applyOpenAIExtraBody,
	applyOpenAIGatewayRouting,
	applyResponsesCompatPolicy,
	applyVercelResponsesCacheControls,
	applyWireModelIdTransform,
	buildResponsesDeltaInput,
	buildResponsesInput,
	clearOpenAIStrictToolsState,
	createOpenAIStrictToolsState,
	disableStrictToolsForScope,
	encodeResponsesToolName,
	getJuiceValue,
	getOpenAIPromptCacheKey,
	getOpenAIRequestPromptCacheKey,
	getOpenAIResponsesRoutingSessionId,
	hasResponsesVideoItems,
	normalizeOpenAIPromptCacheKey,
	getOpenAIStrictToolsScope,
	getOpenRouterResponsesSessionId,
	isCompiledGrammarTooLargeStrictError,
	isOpenAIResponsesRefusedEncryptedReasoningError,
	isOpenAIResponsesStalePreviousResponseError,
	isStrictToolsDisabledForScope,
	markOpenAIPromptCacheBoundaries,
	readOpenRouterRawMetadata,
	type OpenAIPromptCacheBoundary,
	type OpenAIPromptCacheBreakpoint,
	type OpenAIPromptCacheOptions,
	type OpenAIStrictToolsScope,
	type OpenAIStrictToolsState,
	processResponsesStream,
	replaysEncryptedReasoning,
	resolveOpenAICompatPolicy,
	resolveOpenAIOutputTokenParam,
	resolveOpenAIRequestSetup,
	resolveOpenAIResponsesOutputClamp,
	resolveReasoningSummaryOption,
	type ResponsesToolNaming,
	shouldDropAutoToolChoiceForReasoning,
	shouldRetryWithoutStrictTools,
	throwOpenAIResponsesEventError,
	withOpenAIPromptCacheBreakpoint,
	openAIRawSseObserver,
	type ProcessResponsesStreamOptions,
	withStainlessTimeout,
} from "./openai-shared";
import { readOpenRouterGenerationError } from "./openrouter-generation";
import { extractOpenAIWireCacheRoot } from "./openai-wire-prefix";
import {
	OPENAI_RESPONSES_PROVIDER_SESSION_STATE_PREFIX,
	resetOpenAIResponsesChainState,
	storesResponsesServerSide,
} from "./openai-responses-state";
import { isResponsesWebSocketProgressEvent, ResponsesWebSocketTransportError } from "./responses-websocket-connection";
import {
	applyFinalizeResult,
	assertStreamSucceeded,
	createInitialAssistantMessage,
	stampStreamTiming,
} from "./assistant-stream";

// OpenAI Responses-specific options
export interface OpenAIResponsesOptions extends StreamOptions {
	/**
	 * Prefer WebSocket response.create on the standard /responses endpoint.
	 * Disabled unless this option or model.preferWebsockets is true; either
	 * explicit false vetoes true. WebSockets always require catalog compatibility.
	 * Reuses socket-local previous_response_id anchors when history is append-only.
	 * Pre-send transport failures may fall back to HTTP; sent generations never replay.
	 */
	preferWebsockets?: boolean;
	reasoning?: `${Effort}`;
	reasoningSummary?: ReasoningSummary | null;
	serviceTier?: ServiceTier;
	textVerbosity?: "low" | "medium" | "high";
	toolChoice?: ToolChoice;
	openrouterVariant?: string;
	maxTokensExplicit?: boolean;
	disableReasoning?: boolean;
	/**
	 * Enables or disables `previous_response_id` chaining. Precedence: this
	 * option, then `PI_OPENAI_STATEFUL`, then `compat.statefulResponses`, then a
	 * transport default. WebSockets default ON with socket-local continuation and
	 * no forced storage; HTTP/SSE defaults ON only against the official OpenAI API
	 * and forces `store: true` (the platform only resolves stored responses).
	 * Three consecutive stale-anchor rejections disable chaining for the session.
	 * HTTP/SSE chaining requires `sessionId` + `providerSessionState`. Falls back
	 * to a full replay whenever history
	 * mutates or the server reports a stale id.
	 */
	statefulResponses?: boolean;
	/**
	 * Override catalog compat for strict tool call/result pairing when building
	 * Responses API inputs. Default behavior is catalog compat; this is only for
	 * debugging/adapter wrappers.
	 */
	strictResponsesPairing?: boolean;
	/**
	 * Override catalog compat for `include: ["reasoning.encrypted_content"]`.
	 * Default behavior is catalog compat; this is only for debugging/adapter wrappers.
	 */
	includeEncryptedReasoning?: boolean;
	/**
	 * Override catalog compat for stripping `type: "reasoning"` items from
	 * replayed conversation history before request encoding. Default behavior is
	 * catalog compat; this is only for debugging/adapter wrappers.
	 */
	filterReasoningHistory?: boolean;
	/**
	 * Override catalog compat for suppressing the `reasoning.effort` wire param.
	 * Default behavior is catalog compat; this is only for debugging/adapter wrappers.
	 */
	omitReasoningEffort?: boolean;
	/**
	 * Extra request headers merged onto the model/copilot defaults. Used by
	 * adapter wrappers to inject provider-specific
	 * routing or cache hints.
	 */
	headers?: Record<string, string>;
	/**
	 * Extra body fields merged into the Responses request payload. Used by
	 * adapter wrappers to inject provider-specific body keys (e.g.,
	 * prompt_cache_key for prompt-cache routing).
	 */
	extraBody?: Record<string, unknown>;
	/** Prompt-cache policy. Explicit caching is opt-in. */
	promptCache?: OpenAIPromptCacheOptions;
}

const OPENAI_RESPONSES_FIRST_EVENT_TIMEOUT_MESSAGE =
	"OpenAI responses stream timed out while waiting for the first event";
/** Consecutive stale-previous-response failures before chaining is disabled for the session. */
const OPENAI_RESPONSES_CHAIN_STALE_FAILURE_LIMIT = 3;
const OPENAI_RESPONSES_MAX_TRANSIENT_STREAM_RETRIES = 1;
const OPENAI_RESPONSES_TRANSIENT_STREAM_RETRY_DELAY_MS = 500;

function isOpenAIResponsesReplayUnsafeEvent(event: ResponseStreamEvent): boolean {
	switch (event.type) {
		case "response.output_text.delta":
		case "response.refusal.delta":
		case "response.reasoning_summary_text.delta":
		case "response.reasoning_text.delta":
		case "response.function_call_arguments.delta":
		case "response.custom_tool_call_input.delta":
			return typeof event.delta === "string" && event.delta.length > 0;
		case "response.reasoning_summary_part.done":
			return true;
		case "response.output_item.done":
			return true;
		default:
			return false;
	}
}

function isRetryableOpenAIResponsesStreamFailure(error: unknown): boolean {
	// Terminal malformed output needs the agent's corrective reminder, not an
	// identical billable replay inside the transport adapter.
	if (
		error instanceof AIError.ProviderResponseError &&
		error.kind === "output" &&
		AIError.is(AIError.classify(error), AIError.Flag.MalformedFunctionCall)
	) {
		return false;
	}
	return (
		AIError.isTransientStreamParseError(error) ||
		(error instanceof AIError.ProviderResponseError && error.kind === "incomplete-stream") ||
		AIError.isProviderRetryableError(error)
	);
}

const OPENAI_RESPONSES_RESUME_POLL_INTERVAL_MS = 5_000;
/** Wall-clock budget for the whole recovery: a long high-effort turn finishing server-side. */
const OPENAI_RESPONSES_RESUME_DEADLINE_MS = 120_000;
/** Backstop on request count, independent of the clock. */
const OPENAI_RESPONSES_RESUME_MAX_POLLS = 24;
const OPENAI_RESPONSES_RESUME_POLL_ATTEMPT_TIMEOUT_MS = 30_000;

/** Decoded `GET /responses/{id}` body; only the fields resume needs. */
interface OpenAIResponsesPolledResult {
	id?: unknown;
	status?: unknown;
	output?: unknown;
}

/**
 * Poll a stored Responses result until it reaches an adoptable terminal state.
 * 404s, 5xx, and transport failures mean "not yet" (an in-flight run only
 * becomes retrievable once the server finishes it); any other status, a
 * mismatched id, or a failed/cancelled run ends the poll immediately. The
 * whole recovery is bounded by one wall-clock deadline: each request's timeout
 * is clamped to the time left, and no sleep may cross the deadline, so a
 * stalled host cannot hold an already-failed turn past it. Returns the
 * terminal object, or undefined on give-up/abort.
 *
 * @internal Exported for tests.
 */
export async function pollOpenAIResponsesResultForCompletion(args: {
	fetchImpl: NonNullable<StreamOptions["fetch"]>;
	url: string;
	headers: Record<string, string>;
	responseId: string;
	signal?: AbortSignal;
	/** Sleep between polls; defaults to a real wait honoring `signal`. */
	wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
}): Promise<Record<string, unknown> | undefined> {
	const deadline = Date.now() + OPENAI_RESPONSES_RESUME_DEADLINE_MS;
	for (let attempt = 0; attempt < OPENAI_RESPONSES_RESUME_MAX_POLLS; attempt++) {
		if (args.signal?.aborted) return undefined;
		if (attempt > 0) {
			if (Date.now() + OPENAI_RESPONSES_RESUME_POLL_INTERVAL_MS >= deadline) return undefined;
			try {
				await waitForRetry(args.wait, OPENAI_RESPONSES_RESUME_POLL_INTERVAL_MS, args.signal);
			} catch {
				return undefined;
			}
			if (args.signal?.aborted) return undefined;
		}
		const remainingMs = deadline - Date.now();
		if (remainingMs <= 0) return undefined;
		const attemptTimeout = AbortSignal.timeout(
			Math.min(OPENAI_RESPONSES_RESUME_POLL_ATTEMPT_TIMEOUT_MS, remainingMs),
		);
		let status: number | undefined;
		let body: OpenAIResponsesPolledResult | undefined;
		try {
			const response = await args.fetchImpl(args.url, {
				headers: args.headers,
				signal: args.signal ? AbortSignal.any([args.signal, attemptTimeout]) : attemptTimeout,
			});
			status = response.status;
			if (status === 200) {
				const decoded: unknown = await response.json().catch(() => undefined);
				if (decoded !== null && typeof decoded === "object") {
					body = decoded as OpenAIResponsesPolledResult;
				}
			}
		} catch {
			body = undefined;
		}
		if (status === 200) {
			if (body?.id !== args.responseId) return undefined;
			if (
				body.status === "completed" ||
				(body.status === "incomplete" && Array.isArray(body.output) && body.output.length > 0)
			) {
				// Validated above (id match, adoptable terminal status): hand the
				// decoded body to the event synthesizer as untyped wire JSON.
				const record: Record<string, unknown> = body as unknown as Record<string, unknown>;
				return record;
			}
			if (body.status === "failed" || body.status === "cancelled") return undefined;
		} else if (status !== undefined && status !== 404 && status < 500) {
			return undefined;
		}
	}
	return undefined;
}

/**
 * Whether a failed attempt may resume the server-side run instead of replaying
 * the turn: the failure is a mid-stream socket close (or premature close), the
 * request stored its result, a response id was captured, and the dead partial
 * streamed only reasoning. Visible text is excluded: delta-only consumers (ACP)
 * already rendered it and cannot retract it, so an adopted answer that differs
 * would leave the client showing stale text. Tool/image/server-tool blocks are
 * excluded because they may already have side effects.
 */
function canResumeOpenAIResponsesResultAfterDrop(args: {
	responseId: string | undefined;
	storeEnabled: boolean;
	partialContent: AssistantMessage["content"];
	failure: unknown;
}): boolean {
	if (!args.responseId || !args.storeEnabled) return false;
	let hasThinking = false;
	for (const block of args.partialContent) {
		if (block.type === "thinking") {
			if (block.thinking.trim().length > 0) hasThinking = true;
			continue;
		}
		if (block.type === "text" && block.text.trim().length === 0) continue;
		return false;
	}
	if (!hasThinking) return false;
	const message = args.failure instanceof Error ? args.failure.message : String(args.failure ?? "");
	const prematureClose =
		args.failure instanceof AIError.ProviderResponseError && args.failure.kind === "incomplete-stream";
	return isUnexpectedSocketCloseMessage(message) || prematureClose;
}

/**
 * Replays a polled terminal response through the normal item pipeline the way
 * a live stream would deliver it, so delta-only consumers render the adopted
 * answer: each item is announced (messages with empty content), message text
 * arrives as `output_text`/`refusal` deltas, then the item completes and the
 * terminal event closes the run. Reasoning is not re-streamed as deltas (the
 * dead partial's reasoning already reached the client); it lands in the final
 * message through `output_item.done`. The double assertion is load-bearing:
 * the polled body is untyped wire JSON whose items only become typed when the
 * pipeline validates them per item.
 */
async function* resumeOpenAIResponsesEventStream(
	response: Record<string, unknown>,
): AsyncGenerator<ResponseStreamEvent> {
	const items: unknown[] = Array.isArray(response.output) ? response.output : [];
	let sequenceNumber = 0;
	for (let index = 0; index < items.length; index++) {
		const item = items[index];
		const isRecord = item !== null && typeof item === "object";
		const isMessage = isRecord && "type" in item && item.type === "message";
		const parts: unknown[] = isMessage && "content" in item && Array.isArray(item.content) ? item.content : [];
		const itemId = isRecord && "id" in item ? item.id : undefined;
		yield {
			type: "response.output_item.added",
			output_index: index,
			item: isMessage ? { ...item, content: [] } : item,
			sequence_number: sequenceNumber++,
		} as unknown as ResponseStreamEvent;
		for (let partIndex = 0; partIndex < parts.length; partIndex++) {
			const part = parts[partIndex];
			if (part === null || typeof part !== "object" || !("type" in part)) continue;
			if (part.type === "output_text" && "text" in part && typeof part.text === "string") {
				yield {
					type: "response.output_text.delta",
					output_index: index,
					item_id: itemId,
					content_index: partIndex,
					delta: part.text,
					sequence_number: sequenceNumber++,
				} as unknown as ResponseStreamEvent;
			} else if (part.type === "refusal" && "refusal" in part && typeof part.refusal === "string") {
				yield {
					type: "response.refusal.delta",
					output_index: index,
					item_id: itemId,
					content_index: partIndex,
					delta: part.refusal,
					sequence_number: sequenceNumber++,
				} as unknown as ResponseStreamEvent;
			}
		}
		yield {
			type: "response.output_item.done",
			output_index: index,
			item,
			sequence_number: sequenceNumber++,
		} as unknown as ResponseStreamEvent;
	}
	yield {
		type: "response.completed",
		response,
		sequence_number: sequenceNumber,
	} as unknown as ResponseStreamEvent;
}

export interface OpenAIResponsesProviderSessionState
	extends ProviderSessionState, OpenAIStrictToolsState, OpenAIReasoningEffortFallbackState {
	/**
	 * Replay native history items. Starts false only on connection-bound hosts;
	 * `close()` clears it so the next request rebuilds history from message
	 * content; the first successful response sets it.
	 */
	nativeHistoryReplayWarmed: boolean;
	/** Bumped by `close()`; a response warms the state only if no close happened since its request started. */
	closeCount: number;
	/** Stateful `previous_response_id` chain baselines, keyed by baseUrl/model/session. */
	chains: Map<string, OpenAIResponsesChainState>;
	/** `configuration_update` effort baselines, keyed by baseUrl/model/session. */
	effortControls: Map<string, OpenAIEffortControlState<ResponsesStableEffort>>;
	/** Model scopes whose endpoint rejected `additional_tools` items: they redeclare their tools instead. */
	additionalToolsRejected: Set<string>;
	transports?: OpenAIResponsesTransportSessions;
}

/** Wire efforts a `configuration_update` can carry: every real tier, never `none`/null. */
type ResponsesStableEffort = Exclude<ReasoningEffort, "none" | null>;

const RESPONSES_STABLE_EFFORTS: Record<ResponsesStableEffort, true> = {
	minimal: true,
	low: true,
	medium: true,
	high: true,
	xhigh: true,
	max: true,
};

function isResponsesStableEffort(effort: string): effort is ResponsesStableEffort {
	return Object.hasOwn(RESPONSES_STABLE_EFFORTS, effort);
}

/** Wire `reasoning.effort` for `level` on this model: catalog effort maps first, else the level itself. */
function mapResponsesEffort(
	model: Model<"openai-responses">,
	level: Effort | NonNullable<OpenAIResponsesOptions["reasoning"]>,
): string {
	return model.compat.reasoningEffortMap?.[level] ?? model.thinking?.effortMap?.[level] ?? level;
}

export interface OpenAIResponsesChainState {
	sessionId: string;
	/**
	 * Wire params of the last successful turn; never carries
	 * `previous_response_id`.
	 */
	lastParams?: OpenAIResponsesSamplingParams;
	lastPromptCacheBreakpointPolicy?: OpenAIPromptCacheOptions["breakpoint"];
	lastResponseId?: string;
	/** Output items of the last response, in replay-sanitized form (matches next-turn input). */
	lastResponseItems?: ResponseInput;
	canAppend: boolean;
	/** Consecutive stale-previous-response failures; reset on a successful chained completion. */
	staleFailures: number;
	/** Set once chaining is judged unsupported for this session (circuit breaker). */
	disabled: boolean;
}

function createOpenAIResponsesProviderSessionState(
	model: Model<"openai-responses">,
): OpenAIResponsesProviderSessionState {
	const strictToolsState = createOpenAIStrictToolsState();
	const reasoningEffortFallbackState = createOpenAIReasoningEffortFallbackState();
	const state: OpenAIResponsesProviderSessionState = {
		...strictToolsState,
		...reasoningEffortFallbackState,
		nativeHistoryReplayWarmed: !model.compat.connectionBoundNativeHistory,
		closeCount: 0,
		chains: new Map(),
		effortControls: new Map(),
		additionalToolsRejected: new Set(),
		releaseSession: sessionId => {
			const normalizedSessionId = normalizeOpenAIPromptCacheKey(sessionId);
			if (!normalizedSessionId) return;
			for (const [key, chain] of state.chains) {
				if (chain.sessionId === normalizedSessionId) state.chains.delete(key);
			}
			releaseOpenAIEffortControlSession(state.effortControls, normalizedSessionId);
			state.transports?.releaseSession(normalizedSessionId);
		},
		close: () => {
			state.nativeHistoryReplayWarmed = false;
			state.closeCount++;
			state.chains.clear();
			state.effortControls.clear();
			state.transports?.close();
			state.transports = undefined;
			clearOpenAIStrictToolsState(state);
			clearOpenAIReasoningEffortFallbackState(state);
			state.additionalToolsRejected.clear();
		},
	};
	return state;
}

export function getOpenAIResponsesProviderSessionState(
	model: Model<"openai-responses">,
	providerSessionState: Map<string, ProviderSessionState> | undefined,
): OpenAIResponsesProviderSessionState | undefined {
	if (!providerSessionState) return undefined;
	const existing = peekOpenAIResponsesProviderSessionState(model, providerSessionState);
	if (existing) return existing;
	const created = createOpenAIResponsesProviderSessionState(model);
	providerSessionState.set(`${OPENAI_RESPONSES_PROVIDER_SESSION_STATE_PREFIX}${model.provider}`, created);
	return created;
}

/** The state a session's Responses requests to `model`'s provider already created, without creating one. */
function peekOpenAIResponsesProviderSessionState(
	model: Model<"openai-responses">,
	providerSessionState: Map<string, ProviderSessionState>,
): OpenAIResponsesProviderSessionState | undefined {
	return providerSessionState.get(`${OPENAI_RESPONSES_PROVIDER_SESSION_STATE_PREFIX}${model.provider}`) as
		| OpenAIResponsesProviderSessionState
		| undefined;
}

function isOpenAIResponsesStatefulEnabled(
	options: OpenAIResponsesOptions | undefined,
	model: Model<"openai-responses">,
): boolean {
	// Chaining forces `store: true`, so a storing host whose storage is off
	// must never chain — not even when the caller asks for it.
	if (model.compat.storeResponses === true && !storesResponsesServerSide(model, options)) return false;
	if (options?.statefulResponses === false) return false;
	if (options?.statefulResponses === true) return true;
	// Default ON only against the official OpenAI API: chaining forces
	// `store: true`, and third-party /v1/responses proxies routinely ignore or
	// reject `previous_response_id`.
	return $flag("PI_OPENAI_STATEFUL", model.compat.statefulResponses ?? model.compat.officialEndpoint);
}

/**
 * Socket-local continuation needs no stored responses, so the official-endpoint
 * default does not apply. Explicit opt-outs (option, env, compat) still do: a
 * gateway that ignores `previous_response_id` would silently drop prior turns.
 */
function isOpenAIResponsesWebSocketChainEnabled(
	options: OpenAIResponsesOptions | undefined,
	model: Model<"openai-responses">,
): boolean {
	if (options?.statefulResponses !== undefined) return options.statefulResponses;
	return $flag("PI_OPENAI_STATEFUL", model.compat.statefulResponses ?? true);
}

function getOpenAIResponsesChainState(
	providerSessionState: OpenAIResponsesProviderSessionState,
	model: Model<"openai-responses">,
	resolvedBaseUrl: string | undefined,
	sessionId: string,
): OpenAIResponsesChainState {
	const key = `${resolvedBaseUrl ?? model.baseUrl ?? ""}\u0000${model.id}\u0000${sessionId}`;
	const existing = providerSessionState.chains.get(key);
	if (existing) return existing;
	const created: OpenAIResponsesChainState = { sessionId, canAppend: false, staleFailures: 0, disabled: false };
	providerSessionState.chains.set(key, created);
	return created;
}

interface OpenAIResponsesChainedParams {
	params: OpenAIResponsesSamplingParams;
	/** Set iff the params carry previous_response_id (delta request). */
	previousResponseId?: string;
}

/**
 * Shape the next turn's request: when the session's append baseline is intact
 * (same options, strict history prefix), chain via `previous_response_id` +
 * delta-only `input`; otherwise break the chain and replay the full transcript.
 *
 * The prefix check runs on the wire form of the conversation arguments, so
 * history mutations or option changes force a full replay.
 */
function buildOpenAIResponsesChainedParams(
	params: OpenAIResponsesSamplingParams,
	trailingScaffoldingItems: number,
	chain: OpenAIResponsesChainState,
): OpenAIResponsesChainedParams {
	const historyParams =
		trailingScaffoldingItems > 0 && Array.isArray(params.input)
			? { ...params, input: params.input.slice(0, params.input.length - trailingScaffoldingItems) }
			: params;
	const deltaInput = chain.canAppend
		? buildResponsesDeltaInput(chain.lastParams, chain.lastResponseItems, historyParams)
		: null;
	if (deltaInput && deltaInput.length > 0 && chain.lastResponseId) {
		const scaffolding =
			historyParams !== params && Array.isArray(params.input)
				? params.input.slice(params.input.length - trailingScaffoldingItems)
				: [];
		return {
			params: { ...params, previous_response_id: chain.lastResponseId, input: [...deltaInput, ...scaffolding] },
			previousResponseId: chain.lastResponseId,
		};
	}
	if (chain.canAppend) {
		// History mutated or options changed — break the chain and replay in full.
		resetOpenAIResponsesChainState(chain);
	}
	return { params };
}

function registerOpenAIResponsesChainStaleFailure(chain: OpenAIResponsesChainState, error: unknown): void {
	resetOpenAIResponsesChainState(chain);
	chain.staleFailures += 1;
	if (chain.staleFailures >= OPENAI_RESPONSES_CHAIN_STALE_FAILURE_LIMIT) {
		chain.disabled = true;
	}
	logger.debug("OpenAI responses previous_response_id rejected; falling back to full context", {
		error: error instanceof Error ? error.message : String(error),
		consecutiveFailures: chain.staleFailures,
		disabled: chain.disabled,
	});
}

/**
 * One-shot ZDR signal: the org will never resolve a stored response, so skip
 * the staleFailures counter and disable chaining immediately for this session.
 */
function markOpenAIResponsesChainZeroDataRetention(chain: OpenAIResponsesChainState, error: unknown): void {
	resetOpenAIResponsesChainState(chain);
	chain.disabled = true;
	chain.staleFailures = OPENAI_RESPONSES_CHAIN_STALE_FAILURE_LIMIT;
	logger.debug("OpenAI responses chaining disabled (Zero Data Retention)", {
		error: error instanceof Error ? error.message : String(error),
	});
}

type OpenRouterAnthropicCacheControl = { type: "ephemeral"; ttl?: "1h" };

type OpenAIResponsesSamplingParams = ResponseCreateParamsStreaming & {
	top_p?: number;
	top_k?: number;
	min_p?: number;
	presence_penalty?: number;
	repetition_penalty?: number;
	session_id?: string;
	stream_options?: { include_obfuscation?: boolean };
	provider?: OpenAICompat["openRouterRouting"];
	reasoning?: { effort?: string } | { enabled: false };
	cache_control?: OpenRouterAnthropicCacheControl;
	caching?: "auto";
	cache_anchor_items?: number;
	cache_ttl?: "5m" | "1h";
};

function maybeAddOpenRouterAnthropicCacheControl(
	params: OpenAIResponsesSamplingParams,
	model: Model<"openai-responses">,
	cacheRetention: CacheRetention,
): void {
	if (cacheRetention === "none" || model.compat.cacheControlFormat !== "anthropic") return;
	if (params.cache_control != null) return;
	params.cache_control = cacheRetention === "long" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
}

type ResponsesTransport = "websocket" | "sse";

interface ResponsesAttemptContext {
	mode: ResponsesTransport | undefined;
	/** Set once the server refused replayed encrypted reasoning; later attempts build without it. */
	dropEncryptedReasoning: boolean;
	/**
	 * Provider session state the first attempt resolved. Retries reuse it: the host may have retired
	 * the map entry since (a model switch), and a retry must not put a fresh one back under that key.
	 */
	providerSessionState?: OpenAIResponsesProviderSessionState;
}

function isPreSendTransportFallback(error: unknown, signal?: AbortSignal): boolean {
	if (signal?.aborted || !(error instanceof ResponsesWebSocketTransportError)) return false;
	if (error.status !== undefined) return [404, 405, 426, 501].includes(error.status);
	return (
		error.reason === "closed" ||
		error.reason === "socket-error" ||
		error.reason === "timeout" ||
		error.reason === "unavailable"
	);
}

function isPostSendTransportFailure(error: unknown): boolean {
	return (
		error instanceof AIError.StreamTimeoutError ||
		(error instanceof ResponsesWebSocketTransportError &&
			(error.reason === "closed" ||
				error.reason === "socket-error" ||
				error.reason === "send" ||
				error.reason === "unavailable"))
	);
}

/** Prime inside parameter fallback handling, without another parser or stream deadline. */
async function primeResponsesWebSocketStream(
	events: AsyncIterable<ResponseStreamEvent>,
): Promise<AsyncIterable<ResponseStreamEvent>> {
	const iterator = events[Symbol.asyncIterator]();
	let first: IteratorResult<ResponseStreamEvent>;
	try {
		first = await iterator.next();
	} catch (error) {
		await iterator.return?.();
		throw error;
	}
	return (async function* (): AsyncGenerator<ResponseStreamEvent> {
		try {
			if (!first.done) {
				yield first.value;
				yield* { [Symbol.asyncIterator]: () => iterator };
			}
		} finally {
			await iterator.return?.();
		}
	})();
}

/**
 * Generate function for OpenAI Responses API
 */
const streamOpenAIResponsesOnce = (
	model: Model<"openai-responses">,
	context: Context,
	options: OpenAIResponsesOptions | undefined,
	attemptContext: ResponsesAttemptContext,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();

	// Start async processing
	(async () => {
		const startTime = performance.now();
		let firstTokenTime: number | undefined;

		const output: AssistantMessage = createInitialAssistantMessage(model.api, model.provider, model.id);
		let rawRequestDump: RawHttpRequestDump | undefined;
		let chainState: OpenAIResponsesChainState | undefined;
		let sentPreviousResponseId: string | undefined;
		let lastSubmittedRequestWasFullReplay: boolean | undefined;
		let webSocketLease: StandardResponsesWebSocketLease | undefined;
		const abortTracker = createAbortSourceTracker(options?.signal);
		const firstEventTimeoutAbortError = new AIError.StreamTimeoutError(OPENAI_RESPONSES_FIRST_EVENT_TIMEOUT_MESSAGE);
		const { requestAbortController, requestSignal } = abortTracker;
		const onSseEvent = options?.onSseEvent;
		const rawSseObserver = openAIRawSseObserver(onSseEvent, model);

		try {
			// Keep transport and continuation state on the fork's session even when
			// the request headers route it to the parent's cache.
			const routingSessionId = getOpenAIResponsesRoutingSessionId(options);
			const promptCacheSessionId = getOpenAIPromptCacheKey(options);
			const apiKey = options?.apiKey || getEnvApiKey(model.provider) || "";
			const { headers, copilotPremiumRequests, baseUrl, copilotCacheKey, copilotCacheSnapshot } =
				resolveOpenAIRequestSetup(model, {
					apiKey,
					serviceTier: options?.serviceTier,
					extraHeaders: options?.headers,
					initiatorOverride: options?.initiatorOverride,
					messages: context.messages,
					sessionId: options?.sessionId ?? routingSessionId,
					promptCacheSessionId,
					// The family affinity key rides only an explicit prompt-cache
					// identity; the sessionId-derived cache-id fallback never does.
					promptCacheAffinityKey: options?.promptCacheKey ? promptCacheSessionId : undefined,
					affinitySessionId: resolveCacheAffinitySessionId(options),
				});
			const premiumRequestsTotal = copilotPremiumRequests;
			const providerSessionState = (attemptContext.providerSessionState ??= getOpenAIResponsesProviderSessionState(
				model,
				options?.providerSessionState,
			));
			const resolvedBaseUrl = (baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
			const requestUrl = `${resolvedBaseUrl}/responses`;
			let transportSessions = providerSessionState?.transports;
			// A Stencil speed belongs to one generation, not a Responses WebSocket handshake.
			// Its own delta tunnel carries this HTTP header separately on every turn.
			attemptContext.mode ??=
				model.provider !== "stencil" && resolveResponsesWebSocketPreference(model, options?.preferWebsockets)
					? "websocket"
					: "sse";
			const idleTimeoutMs =
				options?.streamIdleTimeoutMs ?? getOpenAIStreamIdleTimeoutMs(model.compat.streamIdleTimeoutMs);
			const firstEventTimeoutMs =
				options?.streamFirstEventTimeoutMs ??
				getOpenAIStreamFirstEventTimeoutMs(idleTimeoutMs, model.compat.streamFirstEventTimeoutMs);
			const requestTimeoutMs =
				firstEventTimeoutMs !== undefined && firstEventTimeoutMs > 0 ? firstEventTimeoutMs : undefined;
			const transportScope = providerSessionState
				? {
						url: new URL(requestUrl).href,
						modelId: model.id,
						sessionId: normalizeOpenAIPromptCacheKey(options?.sessionId),
					}
				: undefined;
			const isSameSessionFork =
				options?.cursorRole === "fork" &&
				(options.parentSessionId === undefined || options.parentSessionId === options.sessionId);
			if (attemptContext.mode === "websocket") {
				const endpoint = new URL(requestUrl);
				const scope = transportScope ?? { url: endpoint.href, modelId: model.id, sessionId: undefined };
				if (transportSessions?.isSseOnly(scope)) {
					attemptContext.mode = "sse";
				} else {
					transportSessions ??= new OpenAIResponsesTransportSessions();
					if (providerSessionState) providerSessionState.transports = transportSessions;
					webSocketLease = transportSessions.acquire({
						scope,
						headers,
						proxy: getProxyForUrl(model.provider, endpoint),
						connectTimeoutMs: Math.min(30_000, requestTimeoutMs ?? 30_000),
						role: routingSessionId !== undefined && !isSameSessionFork ? "main" : "fork",
					});
				}
			}
			const recordsLiveRoot = routingSessionId !== undefined && options?.cursorRole === "main";
			let useWebSocket = attemptContext.mode === "websocket";
			const closeCountAtStart = providerSessionState?.closeCount;
			const strictToolsScope = getOpenAIStrictToolsScope(model, baseUrl);
			const promptCacheBreakpointPolicy =
				resolveCacheRetention(options?.cacheRetention) !== "none" && options?.promptCache?.mode === "explicit"
					? (options.promptCache.breakpoint ?? "message-boundaries")
					: undefined;
			if (
				!useWebSocket &&
				isOpenAIResponsesStatefulEnabled(options, model) &&
				routingSessionId &&
				providerSessionState
			) {
				chainState = getOpenAIResponsesChainState(providerSessionState, model, baseUrl, routingSessionId);
				if (chainState.canAppend && chainState.lastPromptCacheBreakpointPolicy !== promptCacheBreakpointPolicy) {
					resetOpenAIResponsesChainState(chainState);
				}
			}
			const requestReasoningEffortFallbacks = createOpenAIReasoningEffortFallbackState();
			const attemptedReasoningEffortFallbacks = new Set<string>();
			const pendingReasoningEffortFallbacks: Array<{
				key: string;
				fallback: OpenAIReasoningEffortFallback;
				rejectedEffort: string | undefined;
			}> = [];
			let activeReasoningEffortFallbackKey: string | undefined;
			let activeRequestParams: OpenAIResponsesSamplingParams | undefined;
			const applyReasoningEffortFallbackForRequest = (requestParams: OpenAIResponsesSamplingParams): string => {
				const fallbackKey = createOpenAIReasoningEffortFallbackKey(
					"responses",
					resolvedBaseUrl,
					typeof requestParams.model === "string" ? requestParams.model : model.id,
				);
				const modelWideFallback =
					getOpenAIReasoningEffortFallback(requestReasoningEffortFallbacks, fallbackKey) ??
					getOpenAIReasoningEffortFallback(providerSessionState, fallbackKey);
				if (modelWideFallback !== undefined) {
					applyOpenAIReasoningEffortFallback(requestParams, modelWideFallback);
					return fallbackKey;
				}
				let remaps: Map<string, string> | undefined;
				for (const effort of readOpenAIReasoningEfforts(requestParams)) {
					const fallback =
						getOpenAIReasoningEffortFallback(requestReasoningEffortFallbacks, fallbackKey, effort) ??
						getOpenAIReasoningEffortFallback(providerSessionState, fallbackKey, effort);
					if (typeof fallback === "string") {
						remaps ??= new Map();
						remaps.set(effort, fallback);
					}
				}
				if (remaps !== undefined) {
					applyOpenAIReasoningEffortRemaps(requestParams, remaps);
				}
				return fallbackKey;
			};
			let pendingLiveRoot: Readonly<Record<string, unknown>> | undefined;
			const capturePendingLiveRoot = (payload: OpenAIResponsesSamplingParams): void => {
				pendingLiveRoot = undefined;
				if (recordsLiveRoot && transportScope && model.provider !== "stencil") {
					const bodyRecord = payload as unknown as Record<string, unknown>;
					if (bodyRecord.tool_choice === undefined || bodyRecord.tool_choice === "auto") {
						const root = extractOpenAIWireCacheRoot(bodyRecord);
						delete root.tool_choice;
						pendingLiveRoot = Object.freeze(root);
					}
				}
			};
			const applyPayloadReplacement = async (requestParams: OpenAIResponsesSamplingParams) => {
				const replacementPayload = await options?.onPayload?.(requestParams, model);
				const payload =
					replacementPayload !== undefined ? (replacementPayload as OpenAIResponsesSamplingParams) : requestParams;
				applyReasoningEffortFallbackForRequest(payload);
				if (model.provider === "stencil") stripStencilBodySpeed(payload);
				capturePendingLiveRoot(payload);
				return payload;
			};
			// Rebuilt with each request so the table reflects the tools that
			// survived construction (schema quarantine, strict-mode retry).
			let wireToolNames: ReadonlyMap<string, string> | undefined;
			// The endpoint rejected `additional_tools` items: this request and the scope's later ones
			// redeclare their tools instead.
			let additionalToolsRejected =
				strictToolsScope !== undefined &&
				providerSessionState?.additionalToolsRejected.has(additionalToolsScopeKey(strictToolsScope)) === true;
			const prepareRequest = async (disableStrictTools = false) => {
				const builtParams = buildParams(
					model,
					context,
					options,
					providerSessionState,
					strictToolsScope,
					disableStrictTools,
					attemptContext.dropEncryptedReasoning,
					additionalToolsRejected,
					resolvedBaseUrl,
				);
				const { params, trailingScaffoldingItems } = builtParams;
				wireToolNames = builtParams.toolNamesByWire;
				recordResponsesToolControls(output, builtParams.responsesToolControls);
				if (chainState && !chainState.disabled) params.store = true;
				applyReasoningEffortFallbackForRequest(params);
				const chained: OpenAIResponsesChainedParams =
					chainState && !chainState.disabled
						? buildOpenAIResponsesChainedParams(params, trailingScaffoldingItems, chainState)
						: { params };
				sentPreviousResponseId = chained.previousResponseId;
				return { builtParams, chained: { ...chained, params: await applyPayloadReplacement(chained.params) } };
			};
			let { builtParams, chained } = await prepareRequest();
			let activeParams = builtParams.params;
			let activeTrailingScaffoldingItems = builtParams.trailingScaffoldingItems;
			if (webSocketLease) {
				const connection = webSocketLease.session.connection;
				const freshHandshake = !connection.isOpen();
				try {
					await connection.connect(requestSignal);
					if (freshHandshake && connection.handshakeHeaders) {
						await options?.onResponse?.(
							{
								status: 101,
								headers: Object.fromEntries(connection.handshakeHeaders),
								metadata: { transport: "websocket", phase: "handshake" },
							},
							model,
						);
					}
				} catch (error) {
					const upgrade = error instanceof ResponsesWebSocketTransportError ? error : undefined;
					try {
						if (!isPreSendTransportFallback(error, requestSignal)) {
							if (upgrade?.status !== undefined && !requestSignal.aborted) {
								throw new AIError.ProviderHttpError(upgrade.message, upgrade.status, {
									headers: upgrade.headers,
									cause: upgrade,
								});
							}
							throw error;
						}
						// A definite upgrade rejection proves the endpoint lacks WS; a network
						// failure or timeout may be a blip, so only repeated ones stick.
						if (upgrade?.status !== undefined) webSocketLease.markSseOnly();
						else webSocketLease.recordConnectFailure();
						attemptContext.mode = "sse";
						useWebSocket = false;
						if (providerSessionState && routingSessionId) {
							const state = getOpenAIResponsesChainState(providerSessionState, model, baseUrl, routingSessionId);
							resetOpenAIResponsesChainState(state);
							if (isOpenAIResponsesStatefulEnabled(options, model)) chainState = state;
						}
					} finally {
						webSocketLease.release();
						webSocketLease = undefined;
					}
					// A different transport is a different candidate: rebuild HTTP
					// storage/chaining controls, then let the hook replace that body.
					({ builtParams, chained } = await prepareRequest());
					activeParams = builtParams.params;
					activeTrailingScaffoldingItems = builtParams.trailingScaffoldingItems;
				}
			}
			const activeRawRequestDump: RawHttpRequestDump = {
				provider: model.provider,
				api: output.api,
				model: model.id,
				method: "POST",
				url: requestUrl,
				body: chained.params,
			};
			rawRequestDump = activeRawRequestDump;
			// The input the latest frame actually sent: a chained WebSocket frame sends only its
			// delta, so validation errors name positions within it.
			let sentInput: OpenAIResponsesSamplingParams["input"];
			const openResponsesStream = async (
				requestParams: OpenAIResponsesSamplingParams,
			): Promise<AsyncIterable<ResponseStreamEvent>> => {
				activeReasoningEffortFallbackKey = createOpenAIReasoningEffortFallbackKey(
					"responses",
					resolvedBaseUrl,
					typeof requestParams.model === "string" ? requestParams.model : model.id,
				);
				activeRequestParams = requestParams;
				sentInput = requestParams.input;
				lastSubmittedRequestWasFullReplay = requestParams.previous_response_id === undefined;
				let requestTimeout: NodeJS.Timeout | undefined;
				if (!useWebSocket && requestTimeoutMs !== undefined) {
					requestTimeout = setTimeout(
						() => abortTracker.abortLocally(firstEventTimeoutAbortError),
						requestTimeoutMs,
					);
				}
				try {
					if (useWebSocket) {
						if (requestParams.previous_response_id != null) {
							throw new Error(
								"OpenAI responses WebSocket previous_response_id is connection-owned and cannot be injected",
							);
						}
						if ("background" in requestParams && requestParams.background === true) {
							throw new Error("OpenAI responses WebSocket requests do not support background: true");
						}
						const lease = webSocketLease!;
						return lease.session.events(requestParams, {
							signal: requestSignal,
							chain: isOpenAIResponsesWebSocketChainEnabled(options, model) && !lease.chainDisabled,
							supportsImageDetailOriginal: model.compat.supportsImageDetailOriginal,
							onSseEvent: rawSseObserver,
							onChainResult: accepted => lease.recordChainResult(accepted),
							onSend: input => {
								sentInput = input;
							},
						});
					}
					const headersWithTimeout = withStainlessTimeout(headers, requestTimeoutMs);
					const { events, response, requestId } = await postOpenAIStream<ResponseStreamEvent>({
						url: requestUrl,
						headers: headersWithTimeout,
						body: requestParams,
						signal: requestSignal,
						maxAttempts: options?.maxHttpAttempts,
						maxRetryDelayMs: options?.maxRetryDelayMs,
						onRetry: retry => notifyProviderRetry(options, model, retry),
						fetch: wrapFetchForCopilotFallback(
							wrapFetchForRequestCompression(options?.fetch ?? fetch, model),
							model.provider === "github-copilot",
							resolveCopilotRequestIdentity(options?.headers),
							copilotCacheKey,
							copilotCacheSnapshot,
						),
						shouldRetryResponse: (response, bodyText) =>
							!AIError.isRequestBodyReadTimeout(response.status, bodyText) ||
							lastSubmittedRequestWasFullReplay !== true,
						// Transient 408/429/5xx get Retry-After-aware transport
						// retries; the first-event watchdog aborts `requestSignal`,
						// so retries cannot extend the caller's deadline.
						onSseEvent: rawSseObserver,
					});
					// Disarm the first-event watchdog as soon as headers arrive — a slow
					// onResponse callback must not abort an already-connected stream.
					clearTimeout(requestTimeout);
					await notifyProviderResponse(options, response, model, requestId);
					return events;
				} finally {
					clearTimeout(requestTimeout);
				}
			};
			let webSocketFirstEventDeadline: number | undefined;
			const timeResponsesStream = (
				events: AsyncIterable<ResponseStreamEvent>,
			): AsyncGenerator<ResponseStreamEvent> => {
				let firstItemTimeoutMs = firstEventTimeoutMs;
				if (useWebSocket && requestTimeoutMs !== undefined) {
					webSocketFirstEventDeadline ??= Date.now() + requestTimeoutMs;
					firstItemTimeoutMs = webSocketFirstEventDeadline - Date.now();
					if (firstItemTimeoutMs <= 0) throw abortTracker.abortLocally(firstEventTimeoutAbortError);
				}
				return iterateWithIdleTimeout(events, {
					idleTimeoutMs,
					firstItemTimeoutMs,
					firstItemErrorMessage: OPENAI_RESPONSES_FIRST_EVENT_TIMEOUT_MESSAGE,
					errorMessage: "OpenAI responses stream stalled while waiting for the next event",
					onFirstItemTimeout: () => abortTracker.abortLocally(firstEventTimeoutAbortError),
					onIdle: () =>
						useWebSocket
							? abortTracker.abortLocally(
									new AIError.StreamTimeoutError(
										"OpenAI responses stream stalled while waiting for the next event",
									),
								)
							: requestAbortController.abort(),
					abortSignal: options?.signal,
					isProgressItem: useWebSocket ? isResponsesWebSocketProgressEvent : isOpenAIResponsesProgressEvent,
				});
			};
			let strictRetryAvailable = true;
			let activeStrictToolsApplied = builtParams.strictToolsApplied;
			let forceDisableStrictTools = false;
			let encryptedReasoningRetryAvailable = true;
			// The server refused a replayed encrypted reasoning blob (key rotation,
			// another credential): resending fails the same way, so rebuild the full
			// transcript once without any earlier blob. Text, tool calls and results stay.
			const prepareEncryptedReasoningRetry = async (error: unknown): Promise<boolean> => {
				if (
					!encryptedReasoningRetryAvailable ||
					requestSignal.aborted ||
					!isOpenAIResponsesRefusedEncryptedReasoningError(error) ||
					!replaysEncryptedReasoning(activeParams.input)
				) {
					return false;
				}
				encryptedReasoningRetryAvailable = false;
				attemptContext.dropEncryptedReasoning = true;
				if (chainState) resetOpenAIResponsesChainState(chainState);
				const retry = await prepareRequest(forceDisableStrictTools);
				chained = retry.chained;
				activeRawRequestDump.body = chained.params;
				activeParams = retry.builtParams.params;
				activeTrailingScaffoldingItems = retry.builtParams.trailingScaffoldingItems;
				activeStrictToolsApplied = retry.builtParams.strictToolsApplied;
				logger.debug("OpenAI responses replayed encrypted reasoning refused; retrying without it", {
					provider: model.provider,
					model: model.id,
					error: error instanceof Error ? error.message : String(error),
				});
				return true;
			};
			const openResponsesStreamWithFallbacks = async (): Promise<AsyncIterable<ResponseStreamEvent>> => {
				let openaiStream: AsyncIterable<ResponseStreamEvent>;
				try {
					while (true) {
						try {
							openaiStream = await openResponsesStream(chained.params);
							if (useWebSocket) {
								openaiStream = await primeResponsesWebSocketStream(timeResponsesStream(openaiStream));
							}
							if (pendingReasoningEffortFallbacks.length > 0) {
								// Explicit-disable fallbacks (none -> lowest allowed) are
								// per-request: persisting them under the model key would
								// silently downgrade later normal turns sharing the
								// session state. A retained effort preference does not
								// make the disable less explicit. Keep them in the
								// per-request map only.
								const isExplicitDisable =
									options?.forceReasoningOff === true || options?.disableReasoning === true;
								if (!isExplicitDisable) {
									const controlState =
										routingSessionId !== undefined && providerSessionState
											? providerSessionState.effortControls.get(
													`${model.baseUrl ?? ""}\u0000${model.id}\u0000${routingSessionId}`,
												)
											: undefined;
									for (const pending of pendingReasoningEffortFallbacks) {
										if (typeof pending.fallback === "string" && pending.rejectedEffort === pending.fallback) {
											continue;
										}
										rememberOpenAIReasoningEffortFallback(
											providerSessionState,
											pending.key,
											pending.fallback,
											pending.rejectedEffort,
										);
										if (controlState) {
											const fb = pending.fallback;
											applyEffortFallbackToControlState(
												controlState,
												pending.rejectedEffort,
												typeof fb === "string" && isResponsesStableEffort(fb) ? fb : null,
											);
										}
									}
								}
								pendingReasoningEffortFallbacks.length = 0;
							}
							break;
						} catch (error) {
							const capturedErrorResponse = error instanceof OpenAIHttpError ? error.captured : undefined;
							const resolvedFallback =
								activeReasoningEffortFallbackKey && activeRequestParams && !requestSignal.aborted
									? resolveOpenAIReasoningEffortFallback(error, capturedErrorResponse, activeRequestParams, {
											explicitDisable:
												options?.forceReasoningOff === true || options?.disableReasoning === true,
											sentInput,
										})
									: undefined;
							if (resolvedFallback !== undefined && activeReasoningEffortFallbackKey) {
								const { fallback: reasoningEffortFallback, rejectedEffort } = resolvedFallback;
								const retryMarker = `${activeReasoningEffortFallbackKey}:${rejectedEffort ?? ""}:${String(reasoningEffortFallback)}`;
								if (attemptedReasoningEffortFallbacks.has(retryMarker)) throw error;
								attemptedReasoningEffortFallbacks.add(retryMarker);
								rememberOpenAIReasoningEffortFallback(
									requestReasoningEffortFallbacks,
									activeReasoningEffortFallbackKey,
									reasoningEffortFallback,
									rejectedEffort,
								);
								if (typeof reasoningEffortFallback === "string") {
									let updatedExisting = false;
									for (let index = pendingReasoningEffortFallbacks.length - 1; index >= 0; index--) {
										const entry = pendingReasoningEffortFallbacks[index]!;
										if (entry.key !== activeReasoningEffortFallbackKey) continue;
										if (rejectedEffort !== undefined && entry.fallback === rejectedEffort) {
											entry.fallback = reasoningEffortFallback;
											rememberOpenAIReasoningEffortFallback(
												requestReasoningEffortFallbacks,
												entry.key,
												entry.fallback,
												entry.rejectedEffort,
											);
											if (entry.rejectedEffort === entry.fallback) {
												pendingReasoningEffortFallbacks.splice(index, 1);
											}
										} else if (entry.rejectedEffort === rejectedEffort) {
											entry.fallback = reasoningEffortFallback;
											updatedExisting = true;
										}
									}
									if (!updatedExisting) {
										pendingReasoningEffortFallbacks.push({
											key: activeReasoningEffortFallbackKey,
											fallback: reasoningEffortFallback,
											rejectedEffort,
										});
									}
								} else {
									for (let index = pendingReasoningEffortFallbacks.length - 1; index >= 0; index--) {
										if (pendingReasoningEffortFallbacks[index]!.key === activeReasoningEffortFallbackKey) {
											pendingReasoningEffortFallbacks.splice(index, 1);
										}
									}
									pendingReasoningEffortFallbacks.push({
										key: activeReasoningEffortFallbackKey,
										fallback: reasoningEffortFallback,
										rejectedEffort,
									});
								}
								applyOpenAIReasoningEffortFallback(chained.params, reasoningEffortFallback, rejectedEffort);
								applyOpenAIReasoningEffortFallback(activeParams, reasoningEffortFallback, rejectedEffort);
								capturePendingLiveRoot(chained.params);
								activeRawRequestDump.body = chained.params;
								continue;
							}
							if (await prepareEncryptedReasoningRetry(error)) continue;
							if (
								!additionalToolsRejected &&
								!requestSignal.aborted &&
								isAdditionalToolsRejection(
									error,
									capturedErrorResponse,
									Array.isArray(sentInput) ? sentInput : undefined,
								)
							) {
								additionalToolsRejected = true;
								if (strictToolsScope && providerSessionState) {
									const key = additionalToolsScopeKey(strictToolsScope);
									if (!providerSessionState.additionalToolsRejected.has(key)) {
										providerSessionState.additionalToolsRejected.add(key);
										reportProviderLatch(options, model, "additional-tools");
									}
								}
								const fallback = await prepareRequest(forceDisableStrictTools);
								chained = fallback.chained;
								activeRawRequestDump.body = chained.params;
								activeParams = fallback.builtParams.params;
								activeTrailingScaffoldingItems = fallback.builtParams.trailingScaffoldingItems;
								activeStrictToolsApplied = fallback.builtParams.strictToolsApplied;
								continue;
							}
							const compiledGrammarTooLarge =
								model.compat.retryWithoutStrictOnGrammarError &&
								isCompiledGrammarTooLargeStrictError(error, capturedErrorResponse);
							const canRetryWithoutStrictTools =
								strictRetryAvailable &&
								!requestSignal.aborted &&
								(compiledGrammarTooLarge ||
									shouldRetryWithoutStrictTools(error, capturedErrorResponse, {
										model,
										strictToolsApplied: activeStrictToolsApplied,
										tools: context.tools,
									}));
							if (canRetryWithoutStrictTools) {
								strictRetryAvailable = false;
								forceDisableStrictTools = true;
								if (disableStrictToolsForScope(providerSessionState, strictToolsScope)) {
									reportProviderLatch(options, model, "strict-tools");
								}
								const fallback = await prepareRequest(true);
								chained = fallback.chained;
								activeRawRequestDump.body = chained.params;
								activeParams = fallback.builtParams.params;
								activeTrailingScaffoldingItems = fallback.builtParams.trailingScaffoldingItems;
								continue;
							}
							if (!chainState || !sentPreviousResponseId || requestSignal.aborted) {
								throw error;
							}
							const zdrRejection =
								error instanceof Error &&
								/previous[ _]?response/i.test(error.message) &&
								/zero[ _-]?data[ _-]?retention/i.test(error.message);
							// A poisoned chain answers a bare `invalid_prompt`; a usage-policy verdict
							// judges the prompt, so replaying the full transcript is refused too.
							const isPromptBlocked =
								error instanceof Error &&
								!AIError.isPromptPolicyRefusal(error.message) &&
								((error as { code?: string }).code === "invalid_prompt" ||
									/invalid_prompt|Request blocked/i.test(error.message));
							if (!zdrRejection && !isPromptBlocked && !isOpenAIResponsesStalePreviousResponseError(error)) {
								throw error;
							}
							// Server rejected the chain baseline: reset, count the failure (or
							// disable categorically on ZDR), and retry once with the full
							// transcript. Structurally cannot loop — the retry carries no
							// previous_response_id.
							if (zdrRejection) {
								markOpenAIResponsesChainZeroDataRetention(chainState, error);
								// ZDR orgs cannot store responses; the retry uses `store: false`.
							} else {
								registerOpenAIResponsesChainStaleFailure(chainState, error);
							}
							sentPreviousResponseId = undefined;
							const currentBuilt = buildParams(
								model,
								context,
								options,
								providerSessionState,
								strictToolsScope,
								forceDisableStrictTools,
								attemptContext.dropEncryptedReasoning,
								additionalToolsRejected,
								resolvedBaseUrl,
							);
							const currentParams = currentBuilt.params;
							recordResponsesToolControls(output, currentBuilt.responsesToolControls);
							// Only ZDR forces `store: false` (the org never persists responses). A
							// non-ZDR stale baseline is transient, so keep storing: the full-context
							// retry must be chainable next turn, and the consecutive stale-failure
							// breaker only trips when each retry stores and the next turn re-chains.
							currentParams.store = !zdrRejection;
							const retryParams = await applyPayloadReplacement(currentParams);
							chained = { params: retryParams };
							activeRawRequestDump.body = retryParams;
							activeParams = currentParams;
							activeTrailingScaffoldingItems = currentBuilt.trailingScaffoldingItems;
							activeStrictToolsApplied = currentBuilt.strictToolsApplied;
						}
					}
				} catch (error) {
					if (error instanceof OpenAIResponsesRequestRejection) {
						throwOpenAIResponsesEventError(error.event, output, model.provider);
					}
					throw error;
				}
				return openaiStream;
			};
			let openaiStream = await openResponsesStreamWithFallbacks();
			if (premiumRequestsTotal !== undefined) output.usage.premiumRequests = premiumRequestsTotal;
			stream.push({ type: "start", partial: output });

			const nativeOutputItems: Array<Record<string, unknown>> = [];
			let transientStreamRetryAttempt = 0;
			while (true) {
				let sawReplayUnsafeOutput = false;
				let sawTerminalResponseEvent = false;
				const attemptStream = new AssistantMessageEventStream();
				let forwardAttemptLive = false;
				const forwardAttemptEvents = () => {
					for (const event of attemptStream.queue) stream.push(event);
					attemptStream.queue.length = 0;
				};
				nativeOutputItems.length = 0;
				const timedOpenaiStream = useWebSocket ? openaiStream : timeResponsesStream(openaiStream);
				const observedOpenaiStream = (async function* (): AsyncGenerator<ResponseStreamEvent> {
					for await (const event of timedOpenaiStream) {
						if (isOpenAIResponsesReplayUnsafeEvent(event)) {
							sawReplayUnsafeOutput = true;
							if (!forwardAttemptLive) {
								forwardAttemptEvents();
								forwardAttemptLive = true;
							}
						}
						yield event;
						if (forwardAttemptLive) forwardAttemptEvents();
					}
				})();

				/** Stream-processing options shared by the live attempt and a resumed response; `onCompleted` marks its terminal event. */
				const processOptions = (onCompleted: () => void): ProcessResponsesStreamOptions => ({
					onFirstToken: () => {
						if (!firstTokenTime) firstTokenTime = performance.now();
					},
					onOutputItemDone: item => {
						// The processor hands over a private clone; no second deep copy needed.
						nativeOutputItems.push(item as unknown as Record<string, unknown>);
					},
					onCompleted,
					requestServiceTier: options?.serviceTier,
					toolNamesByWire: wireToolNames,
					tools: context.tools,
				});
				try {
					await processResponsesStream(
						observedOpenaiStream,
						output,
						attemptStream,
						model,
						processOptions(() => {
							sawTerminalResponseEvent = true;
						}),
					);

					const localAbortReason = abortTracker.getLocalAbortReason();
					if (localAbortReason) throw localAbortReason;
					if (abortTracker.wasCallerAbort()) throw new AIError.AbortError();

					// Detect premature stream closure: the HTTP stream ended without the
					// provider sending a recognized terminal response event.
					if (!sawTerminalResponseEvent) {
						throw new AIError.ProviderResponseError(
							"OpenAI responses stream closed before a terminal response event was received",
							{ provider: model.provider, kind: "incomplete-stream" },
						);
					}

					// OpenRouter's Responses translation can hide a native failure behind
					// "completed". Consult metadata only for stops with no progress the
					// caller could act on: no visible output, no provider-hosted tool
					// items, and (when a reasoning item is present) no billed reasoning
					// tokens. An encrypted reasoning item with neither reasoning text
					// nor reasoning tokens is not replayable progress and must not
					// suppress the probe.
					// Gate on the cheap flags first so ordinary non-OpenRouter
					// completions never run the output scans below.
					if (
						model.compat.isOpenRouterHost &&
						output.stopReason === "stop" &&
						!output.stopDetails &&
						output.responseId
					) {
						const hasVisibleOutput = output.content.some(block =>
							block.type === "thinking" ? false : block.type === "text" ? block.text.trim().length > 0 : true,
						);
						const hasNonReasoningOutputItem = nativeOutputItems.some(
							item => item.type !== "reasoning" && item.type !== "thinking",
						);
						const hasReasoningOutputItem = nativeOutputItems.some(
							item => item.type === "reasoning" || item.type === "thinking",
						);
						if (
							!hasVisibleOutput &&
							!hasNonReasoningOutputItem &&
							(!hasReasoningOutputItem || (output.usage.reasoningTokens ?? 0) === 0)
						) {
							const nativeError = await readOpenRouterGenerationError({
								baseUrl: resolvedBaseUrl,
								headers,
								responseId: output.responseId,
								outputTokens: output.usage.output,
								reasoningTokens: output.usage.reasoningTokens,
								fetch: options?.fetch,
								signal: requestSignal,
							});
							if (abortTracker.wasCallerAbort()) throw new AIError.AbortError();
							if (nativeError) {
								throw new AIError.ProviderResponseError(nativeError, {
									provider: model.provider,
									kind: "output",
								});
							}
						}
					}

					assertStreamSucceeded(output, model.provider, "runtime");
					forwardAttemptEvents();
					break;
				} catch (error) {
					const streamFailure = abortTracker.getLocalAbortReason() ?? error;
					// A socket that died after the server accepted the run may still
					// finish server-side: adopt the stored result instead of replaying
					// the turn when the dead partial executed nothing. Falls through
					// to the normal retry handling when resume is ineligible or the
					// poll gives up, leaving all existing behavior unchanged.
					const resumeId = output.responseId;
					if (
						!useWebSocket &&
						resumeId !== undefined &&
						canResumeOpenAIResponsesResultAfterDrop({
							responseId: resumeId,
							// Gate on the host contract, not the wire flag: stateful chaining
							// forces `store: true` on official OpenAI too, where a dropped run
							// is not known to finish server-side and polling would only park
							// a turn that used to fail fast.
							storeEnabled: storesResponsesServerSide(model, options),
							partialContent: output.content,
							failure: streamFailure,
						})
					) {
						const resumedResponse = await pollOpenAIResponsesResultForCompletion({
							fetchImpl: wrapFetchForCopilotFallback(
								options?.fetch,
								model.provider === "github-copilot",
								resolveCopilotRequestIdentity(options?.headers),
								copilotCacheKey,
								copilotCacheSnapshot,
							),
							url: `${resolvedBaseUrl}/responses/${resumeId}`,
							headers,
							responseId: resumeId,
							signal: options?.signal,
							wait: options?.providerRetryWait,
						});
						if (resumedResponse !== undefined) {
							const deadContent = [...output.content];
							const deadResponseId = output.responseId;
							const deadUsage = structuredCloneJSON(output.usage);
							const deadServiceTier = output.serviceTier;
							const deadUpstreamModel = output.upstreamModel;
							const deadUpstreamProvider = output.upstreamProvider;
							const deadStopDetails = output.stopDetails;
							// The replay re-emits every output item, including any reasoning
							// item that already hit `output_item.done` before the drop; keep a
							// copy and start empty so no id is recorded twice for chaining.
							const deadNativeItems = [...nativeOutputItems];
							const deadQueueLength = attemptStream.queue.length;
							let resumedSawTerminal = false;
							try {
								output.content.length = 0;
								nativeOutputItems.length = 0;
								output.stopReason = "stop";
								output.stopDetails = undefined;
								await processResponsesStream(
									resumeOpenAIResponsesEventStream(resumedResponse),
									output,
									attemptStream,
									model,
									processOptions(() => {
										resumedSawTerminal = true;
									}),
								);
								const resumedLocalAbort = abortTracker.getLocalAbortReason();
								if (resumedLocalAbort) throw resumedLocalAbort;
								if (abortTracker.wasCallerAbort()) throw new AIError.AbortError();
								if (!resumedSawTerminal) {
									throw new AIError.ProviderResponseError(
										"OpenAI responses resume poll returned a result without a terminal event",
										{ provider: model.provider, kind: "incomplete-stream" },
									);
								}
								assertStreamSucceeded(output, model.provider, "runtime");
								forwardAttemptEvents();
								break;
							} catch (adoptError) {
								logger.debug("OpenAI responses resume adoption failed; keeping the dead partial", {
									provider: model.provider,
									model: model.id,
									responseId: resumeId,
									error: adoptError instanceof Error ? adoptError.message : String(adoptError),
								});
								output.content.length = 0;
								output.content.push(...deadContent);
								output.responseId = deadResponseId;
								output.usage = deadUsage;
								output.serviceTier = deadServiceTier;
								output.upstreamModel = deadUpstreamModel;
								output.upstreamProvider = deadUpstreamProvider;
								output.stopDetails = deadStopDetails;
								nativeOutputItems.length = 0;
								nativeOutputItems.push(...deadNativeItems);
								attemptStream.queue.length = deadQueueLength;
								if (abortTracker.wasCallerAbort()) throw new AIError.AbortError();
								const adoptLocalAbort = abortTracker.getLocalAbortReason();
								if (adoptLocalAbort) throw adoptLocalAbort;
							}
						}
					}
					const replaySafe =
						!useWebSocket && !sawReplayUnsafeOutput && !requestSignal.aborted && !abortTracker.wasCallerAbort();
					// An in-stream refusal of replayed encrypted reasoning, before any output.
					const encryptedReasoningRetry = replaySafe && (await prepareEncryptedReasoningRetry(streamFailure));
					const canRetry =
						encryptedReasoningRetry ||
						(replaySafe &&
							options?.maxHttpAttempts === undefined &&
							transientStreamRetryAttempt < OPENAI_RESPONSES_MAX_TRANSIENT_STREAM_RETRIES &&
							isRetryableOpenAIResponsesStreamFailure(streamFailure));
					if (!canRetry) {
						forwardAttemptEvents();
						throw streamFailure;
					}

					if (!encryptedReasoningRetry) {
						transientStreamRetryAttempt++;
						logger.debug("OpenAI responses stream ended before replay-unsafe output; retrying", {
							provider: model.provider,
							model: model.id,
							attempt: transientStreamRetryAttempt,
							error: streamFailure instanceof Error ? streamFailure.message : String(streamFailure),
						});
					}
					const retryOutput = createInitialAssistantMessage(model.api, model.provider, model.id);
					output.content.length = 0;
					output.responseId = undefined;
					output.serviceTier = undefined;
					output.upstreamProvider = undefined;
					output.errorMessage = undefined;
					output.errorStatus = undefined;
					output.errorId = undefined;
					output.stopDetails = undefined;
					output.providerPayload = undefined;
					output.usage = retryOutput.usage;
					if (premiumRequestsTotal !== undefined) output.usage.premiumRequests = premiumRequestsTotal;
					output.stopReason = "stop";
					output.duration = undefined;
					output.ttft = undefined;
					firstTokenTime = undefined;
					nativeOutputItems.length = 0;

					if (!encryptedReasoningRetry) {
						notifyProviderRetry(options, model, {
							attempt: transientStreamRetryAttempt,
							maxAttempts: OPENAI_RESPONSES_MAX_TRANSIENT_STREAM_RETRIES + 1,
							reason: streamFailure instanceof Error ? streamFailure.message : String(streamFailure),
							delayMs: OPENAI_RESPONSES_TRANSIENT_STREAM_RETRY_DELAY_MS,
						});
						await waitForRetry(
							options?.providerRetryWait,
							OPENAI_RESPONSES_TRANSIENT_STREAM_RETRY_DELAY_MS,
							options?.signal,
						);
					}
					if (abortTracker.wasCallerAbort()) throw new AIError.AbortError();
					openaiStream = await openResponsesStreamWithFallbacks();
				}
			}

			const historyPayload = createOpenAIResponsesHistoryPayload(model.provider, nativeOutputItems);
			// Persisted with the turn so later requests, even after a restart, omit the refused blobs.
			if (attemptContext.dropEncryptedReasoning) {
				historyPayload.encryptedReasoningFloor = true;
				reportProviderLatch(options, model, "encrypted-reasoning");
			}
			output.providerPayload = historyPayload;
			const replayableResponseItems = sanitizeOpenAIResponsesAssistantHistoryItemsForReplay(
				cloneJsonTree(nativeOutputItems),
				{
					supportsImageDetailOriginal: model.compat.supportsImageDetailOriginal,
				},
			);
			/** The params this turn sent, minus trailing scaffolding items, as the next turn's baseline. */
			const sentParamsSnapshot = () =>
				cloneJsonTree(
					activeTrailingScaffoldingItems > 0 && Array.isArray(activeParams.input)
						? {
								...activeParams,
								input: activeParams.input.slice(0, activeParams.input.length - activeTrailingScaffoldingItems),
							}
						: activeParams,
				);
			if (replayableResponseItems) {
				if (
					providerSessionState &&
					providerSessionState.closeCount === closeCountAtStart &&
					!providerSessionState.nativeHistoryReplayWarmed
				) {
					providerSessionState.nativeHistoryReplayWarmed = true;
					reportProviderLatch(options, model, "native-history");
				}
				if (chainState) {
					chainState.lastParams = sentParamsSnapshot();
					chainState.lastPromptCacheBreakpointPolicy = promptCacheBreakpointPolicy;
					if (output.responseId && replayableResponseItems.length === nativeOutputItems.length) {
						chainState.lastResponseId = output.responseId;
						chainState.lastResponseItems = replayableResponseItems;
						chainState.canAppend = true;
						// Only a successful CHAINED completion clears the stale counter — a
						// full-context success must not mask categorical rejection.
						if (sentPreviousResponseId) chainState.staleFailures = 0;
					} else {
						// No response id, or replay sanitization dropped an item the server
						// still holds. Sanitization is 1:1-or-fewer, so either case makes the
						// append baseline untrustworthy; next turn must replay in full.
						chainState.canAppend = false;
						chainState.lastResponseId = undefined;
						chainState.lastResponseItems = undefined;
					}
				}
			} else if (chainState) {
				// Hidden-empty / fully sanitized successes cannot be used as an append
				// baseline, but `lastParams` still records the successful wire controls
				// without re-enabling `previous_response_id` chaining.
				chainState.canAppend = false;
				chainState.lastParams = sentParamsSnapshot();
				chainState.lastPromptCacheBreakpointPolicy = promptCacheBreakpointPolicy;
				chainState.lastResponseId = undefined;
				chainState.lastResponseItems = undefined;
			}
			// Commit activeTransport and liveRoot only once the server accepted the turn so
			// a failed or aborted attempt never overwrites the prior accepted lineage.
			if (recordsLiveRoot && transportScope && model.provider !== "stencil") {
				const acceptedTransport = attemptContext.mode === "websocket" ? "websocket" : "sse";
				if (webSocketLease) {
					webSocketLease.recordActiveTransport(acceptedTransport, pendingLiveRoot);
				} else if (providerSessionState && providerSessionState.closeCount === closeCountAtStart) {
					transportSessions ??= new OpenAIResponsesTransportSessions();
					providerSessionState.transports = transportSessions;
					transportSessions.recordActiveTransport(transportScope, acceptedTransport, pendingLiveRoot);
				}
			}
		} catch (error) {
			if (chainState) resetOpenAIResponsesChainState(chainState);
			const failure = abortTracker.getLocalAbortReason() ?? error;
			if (
				attemptContext.mode === "websocket" &&
				!abortTracker.wasCallerAbort() &&
				isPostSendTransportFailure(failure)
			) {
				webSocketLease?.markSseOnly();
			}
			webSocketLease?.session.close();
			const classifiedError =
				attemptContext.mode === "websocket" &&
				failure instanceof ResponsesWebSocketTransportError &&
				(failure.reason === "closed" ||
					failure.reason === "socket-error" ||
					failure.reason === "send" ||
					failure.reason === "unavailable")
					? new AIError.ProviderResponseError(
							"OpenAI responses stream closed before a terminal response event was received",
							{ provider: model.provider, kind: "incomplete-stream", cause: failure },
						)
					: failure;
			const capturedErrorResponse = error instanceof OpenAIHttpError ? error.captured : undefined;
			const result = await AIError.finalize(classifiedError, {
				api: model.api,
				provider: model.provider,
				abortTracker,
				rawRequestDump,
				capturedErrorResponse,
			});
			applyFinalizeResult(output, result);
			if (AIError.isRequestBodyReadTimeout(result.status, result.message) && lastSubmittedRequestWasFullReplay) {
				output.requestBodyReadTimeoutFullReplay = true;
			}
			// Some providers via OpenRouter include extra details here.
			const rawMetadata = readOpenRouterRawMetadata(capturedErrorResponse);
			if (rawMetadata) output.errorMessage += `\n${rawMetadata}`;
		} finally {
			webSocketLease?.release();
		}
		stampStreamTiming(output, startTime, firstTokenTime);
		markMissingCopilotUsageFrame(model, output);
		if (output.stopReason === "error" || output.stopReason === "aborted") {
			stream.push({ type: "error", reason: output.stopReason, error: output });
		} else {
			stream.push({ type: "done", reason: output.stopReason, message: output });
		}
		stream.end();
	})();

	return stream;
};

function isOpenAIResponsesModel(model: Model<Api>): model is Model<"openai-responses"> {
	return model.api === "openai-responses";
}

/**
 * Whether `model`'s requests write their system prompt and tools head to a
 * prompt cache other sessions read: GPT-5.6+ on OpenAI's own endpoint, with
 * caching on. Callers starting several agents on one head let one request
 * write it while the others wait to read it.
 */
export function sharesPromptCacheHead(model: Model<Api>, cacheRetention?: CacheRetention): boolean {
	return (
		isOpenAIResponsesModel(model) &&
		model.compat.supportsPromptCacheBreakpoints === true &&
		resolveCacheRetention(cacheRetention) !== "none"
	);
}

/**
 * Public entry: retry benign empty completions before they reach the agent
 * loop. Transient stream failures are retried inside the attempt so stateful
 * Responses request metadata remains stable.
 */
export const streamOpenAIResponses: StreamFunction<"openai-responses"> = (model, context, options) => {
	const attemptContext: ResponsesAttemptContext = { mode: undefined, dropEncryptedReasoning: false };
	// A host given a tool-call grammar writes calls as text on Responses too.
	// Its request is defused and its reply healed here together, like the
	// chat-completions route: no caller gets one without the other.
	return withDefusedToolMarkup(model, context, wire => {
		const stream = withReplaySafeStreamRetry(
			model,
			wire,
			options,
			(attemptModel, attemptContextMessages, attemptOptions) =>
				streamOpenAIResponsesOnce(attemptModel, attemptContextMessages, attemptOptions, attemptContext),
			{ retryEmptyCompletion: () => attemptContext.mode === "sse" },
		);
		const grammar = replyCallGrammar(model, options?.textToolCalls);
		return grammar
			? wrapLeakedThinkingStream(stream, {
					toolCallPattern: grammar.pattern,
					callsRun: grammar.runs,
					textCallLacksIntent: options?.textCallLacksIntent,
					context: wire,
				})
			: stream;
	});
};

function isResponsesPromptCacheableContentBlock(block: unknown): block is ResponseInputContent {
	if (typeof block !== "object" || block === null || !("type" in block)) return false;
	return (
		block.type === "input_text" ||
		block.type === "input_image" ||
		block.type === "input_file" ||
		block.type === "input_audio"
	);
}

function isResponsesToolOutputBoundary(item: ResponseInput[number]) {
	return item.type === "function_call_output" || item.type === "custom_tool_call_output";
}

function responsesPromptCacheBoundary(item: ResponseInput[number]): OpenAIPromptCacheBoundary | undefined {
	const role = "role" in item ? item.role : undefined;
	if (role === "developer" || role === "system") return "instructions";
	if (role === "user") return "user";
	return isResponsesToolOutputBoundary(item) ? "output" : undefined;
}

function markedResponsesContent<T extends object>(
	content: string | T[],
	breakpoint: OpenAIPromptCacheBreakpoint = { mode: "explicit" },
): ResponseInputText[] | T[] | undefined {
	if (typeof content !== "string") {
		return withOpenAIPromptCacheBreakpoint(content, isResponsesPromptCacheableContentBlock, breakpoint);
	}
	return content ? [{ type: "input_text", text: content, prompt_cache_breakpoint: breakpoint }] : undefined;
}

/** A copy of `item` with its last cacheable block marked; undefined when nothing in it can carry a breakpoint. */
function withResponsesItemBreakpoint(
	item: ResponseInput[number],
	breakpoint?: OpenAIPromptCacheBreakpoint,
): ResponseInput[number] | undefined {
	// The SDK's two tool output types allow different input_file fields.
	if (item.type === "custom_tool_call_output") {
		const output = markedResponsesContent(item.output, breakpoint);
		return output && { ...item, output };
	}
	if (item.type === "function_call_output") {
		const output = markedResponsesContent(item.output, breakpoint);
		return output && { ...item, output };
	}
	if (!("role" in item) || item.role === "assistant" || !("content" in item)) return undefined;
	const content = markedResponsesContent(item.content, breakpoint);
	return content && { ...item, content };
}

/**
 * GPT-5.6+ prompt caching. Every request marks the cache head on the system
 * prompt item at `headItem` (see {@link systemPromptCacheAnchor}), so sessions,
 * subagents and forks on the same tools and static prompt read one cached head;
 * OpenAI's implicit breakpoint still closes the newest message. Long retention
 * gives only that head a 12h lifetime: conversation writes stay at 30m, half the
 * 12h write price. An explicit `promptCache` policy sets the request-wide mode and
 * lifetime; `breakpoint: "none"` places no markers at all.
 */
function applyOpenAIResponsesPromptCachePolicy(
	params: OpenAIResponsesSamplingParams,
	model: Model<"openai-responses">,
	options: OpenAIResponsesOptions | undefined,
	headItem: number,
): void {
	const cacheRetention = resolveCacheRetention(options?.cacheRetention);
	if (cacheRetention === "none") return;
	const promptCache = options?.promptCache;
	if (!model.compat.supportsPromptCacheBreakpoints) {
		if (promptCache?.mode === "explicit") {
			throw new AIError.ConfigurationError(
				`OpenAI explicit prompt caching is unsupported for ${model.provider}/${model.id}; enable compat.supportsPromptCacheBreakpoints only for a compatible endpoint.`,
			);
		}
		return;
	}

	if (promptCache) {
		params.prompt_cache_options = {
			mode: promptCache.mode,
			ttl: promptCache.ttl ?? model.compat.promptCacheBreakpointTtl,
		};
	}
	const input = params.input;
	if (promptCache?.breakpoint === "none" || !input) return;
	if (promptCache?.mode === "explicit")
		markOpenAIPromptCacheBoundaries(input, responsesPromptCacheBoundary, item => withResponsesItemBreakpoint(item));
	// After the boundaries, which may close on the same item: the head's lifetime wins.
	const head = input[headItem];
	const breakpoint: OpenAIPromptCacheBreakpoint =
		cacheRetention === "long" ? { mode: "explicit", ttl: "12h" } : { mode: "explicit" };
	const marked = head && withResponsesItemBreakpoint(head, breakpoint);
	if (marked) input[headItem] = marked;
}

export function buildParams(
	model: Model<"openai-responses">,
	context: Context,
	options: OpenAIResponsesOptions | undefined,
	providerSessionState: OpenAIResponsesProviderSessionState | undefined,
	strictToolsScope?: OpenAIStrictToolsScope,
	disableStrictToolsOverride = false,
	dropEncryptedReasoning = false,
	disableAdditionalTools = false,
	resolvedFallbackBaseUrl?: string,
): {
	params: OpenAIResponsesSamplingParams;
	trailingScaffoldingItems: number;
	strictToolsApplied: boolean;
	toolNamesByWire: ReadonlyMap<string, string> | undefined;
	responsesToolControls: ResponsesToolControls | undefined;
} {
	const sourceContext = context;
	// The session latch holds for every rebuild (stale-anchor recovery, compaction), not only the
	// request that tripped it.
	const additionalToolsLatched =
		strictToolsScope !== undefined &&
		providerSessionState?.additionalToolsRejected.has(additionalToolsScopeKey(strictToolsScope)) === true;
	const toolPlan = planResponsesRequestTools(
		sourceContext,
		sendsAdditionalTools(model) && !disableAdditionalTools && !additionalToolsLatched,
		options?.toolChoice,
		// `tool_choice` may only name a top-level tool. String-only hosts force by narrowing
		// top-level tools to the chosen one, so carried tools would stay callable next to it.
		planned =>
			!model.compat.supportsToolChoice ||
			(mapOpenAIResponsesToolChoiceForTools(options?.toolChoice, planned.tools ?? [], model) !== undefined &&
				(model.compat.supportsNamedToolChoice || planned.messages === sourceContext.messages)),
	);
	context = toolPlan.context;
	const disableStrictTools =
		disableStrictToolsOverride || isStrictToolsDisabledForScope(providerSessionState, strictToolsScope);
	const strictMode = !disableStrictTools && model.compat.supportsStrictMode !== false;
	// Function tools the request's `additional_tools` items declare, and whether any is strict.
	const additionalFunctionTools: Tool[] = [];
	let additionalStrict = false;
	// Carried items declaring `video_read`, re-converted once the input is known to hold video.
	const videoReadCarriers: { item: { tools: OpenAITool[] }; tools: Tool[] }[] = [];
	const policy = resolveOpenAICompatPolicy(model, {
		endpoint: "responses",
		reasoning: options?.reasoning,
		disableReasoning: options?.disableReasoning,
		toolChoice: options?.toolChoice,
		strictResponsesPairing: options?.strictResponsesPairing,
		includeEncryptedReasoning: options?.includeEncryptedReasoning,
		filterReasoningHistory: options?.filterReasoningHistory,
		omitReasoningEffort: options?.omitReasoningEffort,
	});
	const strictResponsesPairing = policy.tools.strictResponsesPairing;
	const shouldReplayNativeHistory = providerSessionState?.nativeHistoryReplayWarmed ?? true;
	// Filtering native reasoning must not be undone by reconstruction when the
	// target also rejects synthetic items (Muse on OpenRouter). Unfiltered targets
	// retain required text/placeholder replay, including DeepSeek's #10690 fallback.
	const canReconstructReasoningReplay =
		!policy.reasoning.filterReasoningHistory || policy.reasoning.allowsSyntheticReasoningContentForToolCalls;
	const toolNaming = responsesToolNaming(model);
	const messages = buildResponsesInput({
		model,
		context,
		strictResponsesPairing,
		supportsImageDetailOriginal: model.compat.supportsImageDetailOriginal,
		nativeHistory: {
			replay: shouldReplayNativeHistory,
			filterReasoning: policy.reasoning.filterReasoningHistory,
		},
		includeThinkingSignatures: shouldReplayNativeHistory && !policy.reasoning.filterReasoningHistory,
		requiresReasoningReplayForAllTurns:
			policy.reasoning.enabled &&
			policy.reasoning.requiresReasoningContentForAllAssistantTurns &&
			canReconstructReasoningReplay,
		requiresReasoningReplayForToolCalls:
			policy.reasoning.enabled &&
			policy.reasoning.requiresReasoningContentForToolCalls &&
			canReconstructReasoningReplay,
		repairOrphanOutputs: true,
		toolNaming,
		dropEncryptedReasoning,
		additionalToolsItem: tools => {
			const emitted: Tool[] = [];
			const converted = convertTools(tools, strictMode, model, undefined, emitted);
			emitted.forEach((tool, index) => {
				if (converted[index]?.type === "function") additionalFunctionTools.push(tool);
			});
			additionalStrict ||= converted.some(tool => (tool as { strict?: boolean }).strict === true);
			const item = { type: "additional_tools" as const, role: "developer" as const, tools: converted };
			if (tools.some(tool => tool.native?.type === "video_read")) videoReadCarriers.push({ item, tools });
			return item;
		},
	});
	// `video_read` is declared only when the input holds video, which is known once it is built:
	// a carried `video_read` must still reach the model then.
	if (videoReadCarriers.length > 0 && hasResponsesVideoItems(messages)) {
		for (const carrier of videoReadCarriers) {
			carrier.item.tools = convertTools(carrier.tools, strictMode, model, undefined, undefined, true);
		}
	}

	const systemPrompts = normalizeSystemPrompts(context.systemPrompt);
	let systemInstructions: string | undefined;
	// Top-level `instructions` cannot carry a breakpoint: only leading developer items get a cache head.
	let cacheHeadItem = -1;
	if (systemPrompts.length > 0) {
		if (policy.messages.systemRole === "developer" || model.compat.uncachedInstructions) {
			// Use leading developer items for reasoning models that require them
			// and for hosts where top-level instructions would miss the cache.
			messages.unshift(
				...systemPrompts.map(systemPrompt => ({ role: "developer" as const, content: systemPrompt })),
			);
			cacheHeadItem = systemPromptCacheAnchor(systemPrompts);
		} else {
			// All other endpoints (including third-party /v1/responses proxies) use
			// the canonical top-level `instructions` field so that proxies that
			// reject `input[{role:"system"}]` work out of the box.
			systemInstructions = systemPrompts.join("\n\n");
		}
	}

	const cacheRetention = resolveCacheRetention(options?.cacheRetention);
	const promptCacheKey = getOpenAIRequestPromptCacheKey(model, options);
	const modelId = applyWireModelIdTransform(
		model.requestModelId ?? model.id,
		model.compat.wireModelIdMode,
		options?.openrouterVariant,
	);
	const params: OpenAIResponsesSamplingParams = {
		model: modelId,
		input: messages,
		instructions: systemInstructions,
		stream: true,
		prompt_cache_key: promptCacheKey,
		// GPT-5.6+ ignores the legacy retention field; its lifetime rides `prompt_cache_options.ttl`.
		prompt_cache_retention:
			promptCacheKey &&
			cacheRetention === "long" &&
			model.compat.supportsLongPromptCacheRetention &&
			!model.compat.supportsPromptCacheBreakpoints
				? "24h"
				: undefined,
		// Gateway routing: OpenRouter-only Responses wire field for sticky upstream
		// routing + observability grouping; no equivalent on direct OpenAI.
		session_id: model.compat.isOpenRouterHost ? getOpenRouterResponsesSessionId(options) : undefined,
		store: storesResponsesServerSide(model, options),
		stream_options: model.compat.supportsObfuscationOptOut ? { include_obfuscation: false } : undefined,
	};
	if (options?.include?.length) params.include = Array.from(new Set(options.include));
	maybeAddOpenRouterAnthropicCacheControl(params, model, cacheRetention);
	const outputToken = resolveOpenAIOutputTokenParam({
		field: "max_output_tokens",
		maxTokens: options?.maxTokens,
		maxTokensExplicit: options?.maxTokensExplicit ?? options?.maxTokens !== undefined,
		modelMaxTokens: model.maxTokens,
		omitMaxOutputTokens: model.omitMaxOutputTokens ?? false,
		isOpenRouterHost: model.compat.isOpenRouterHost,
		alwaysSendMaxTokens: model.compat.alwaysSendMaxTokens,
		providerOutputClamp: resolveOpenAIResponsesOutputClamp(model),
	});

	applyCommonResponsesSamplingParams(params, { ...options, maxTokens: outputToken?.value }, model);
	if (options?.textVerbosity && model.compat.officialEndpoint) {
		params.text = { ...params.text, verbosity: options.textVerbosity };
	}
	// TODO: openai responses has no top-level `stop`/`stop_sequences`; surface via reasoning.stop?
	// `StreamOptions.stopSequences` is intentionally dropped for this provider.
	// TODO: openai responses has no top-level `frequency_penalty` field as of the current SDK;
	// `StreamOptions.frequencyPenalty` is intentionally dropped for this provider.

	let strictToolsApplied = additionalStrict;
	let wireToolNames: ReadonlyMap<string, string> | undefined;
	if (context.tools) {
		const emittedTools: Tool[] = [];
		const tools = convertTools(
			context.tools,
			strictMode,
			model,
			undefined,
			emittedTools,
			hasResponsesVideoItems(messages),
		);
		params.tools = tools;
		strictToolsApplied ||= tools.some(t => (t as { strict?: boolean }).strict === true);
		if (toolNaming) {
			// Built from what was declared, so returned calls map back to their tool
			// and a quarantined tool cannot cause a false wire-name collision.
			wireToolNames = toolNamesByWire(
				[...emittedTools.filter((_, index) => tools[index]?.type === "function"), ...additionalFunctionTools],
				name => encodeResponsesToolName(name, toolNaming),
			);
		}
		if (options?.toolChoice) {
			// Map tool_choice against the tools that survived quarantine, not the
			// original list: a forced choice for a dropped tool — or "required" when
			// every tool was dropped — would otherwise send a tool_choice with no
			// matching tool, which the provider rejects just like the bad schema did (#2652).
			// Carried `additional_tools` items declare tools too: an empty top-level roster with
			// carried tools still needs the caller's constraint.
			const toolChoice = mapOpenAIResponsesToolChoiceForTools(options.toolChoice, emittedTools, model);
			if (
				toolChoice !== undefined &&
				(params.tools.length > 0 || messages.some(item => item.type === "additional_tools"))
			) {
				if (
					typeof toolChoice === "object" &&
					toolChoice.type === "function" &&
					!model.compat.supportsNamedToolChoice
				) {
					// String-only hosts cannot receive the named object. Restrict the
					// catalogue first so "required" still forces the requested tool.
					params.tools = params.tools.filter(tool => tool.type === "function" && tool.name === toolChoice.name);
					params.tool_choice = "required";
				} else {
					params.tool_choice = toolChoice;
				}
			}
		}
	}

	if (shouldDropAutoToolChoiceForReasoning(model, model.compat, params.tool_choice, options)) {
		delete params.tool_choice;
	}

	const reasoningPolicy = resolveOpenAICompatPolicy(model, {
		endpoint: "responses",
		reasoning: options?.reasoning,
		disableReasoning: options?.disableReasoning,
		toolChoice: params.tool_choice,
		strictResponsesPairing: options?.strictResponsesPairing,
		includeEncryptedReasoning: options?.includeEncryptedReasoning,
		filterReasoningHistory: options?.filterReasoningHistory,
		omitReasoningEffort: options?.omitReasoningEffort,
	});
	applyResponsesCompatPolicy(params, reasoningPolicy, {
		reasoningSummary: resolveReasoningSummaryOption(model, options),
		forceReasoningOff: options?.forceReasoningOff,
		mapEffort: effort => mapResponsesEffort(model, effort as NonNullable<OpenAIResponsesOptions["reasoning"]>),
	});
	// Catalog pro aliases (`gpt-5.6-*-pro`): merge AFTER the compat policy so the
	// mode survives every policy branch (disabled/omitted effort included) while
	// keeping whatever effort/summary the policy produced — mode and effort are
	// independent wire fields.
	if (model.reasoningMode && !options?.forceReasoningOff) {
		params.reasoning = { ...params.reasoning, mode: model.reasoningMode };
	}
	applyResponsesStableEffort(model, params, messages, options, providerSessionState, resolvedFallbackBaseUrl);

	if (model.compat.isVercelGatewayHost) {
		applyVercelResponsesCacheControls(params, model.compat, cacheRetention);
	} else {
		applyOpenAIGatewayRouting(params, model.compat);
	}

	applyOpenAIExtraBody(params, options?.extraBody);
	applyOpenAIResponsesPromptCachePolicy(params, model, options, cacheHeadItem);

	let trailingScaffoldingItems = 0;
	if (options?.forceReasoningOff && model.compat.requiresReasoningOffJuiceInstruction) {
		const effort = options.reasoning ?? "medium";
		const juice = getJuiceValue(effort);
		messages.push({
			role: "developer",
			content: [{ type: "input_text", text: `# Juice: ${juice} !important` }],
		});
		trailingScaffoldingItems = 1;
	}

	return {
		params,
		trailingScaffoldingItems,
		strictToolsApplied,
		toolNamesByWire: wireToolNames,
		responsesToolControls: toolPlan.record,
	};
}

/**
 * Keep the request-level effort byte-stable across a conversation and carry
 * later changes as `configuration_update` items (GPT-6 family, standard
 * reasoning mode). Requires a routing session id and provider session state to
 * remember the baseline; without them every request stands alone and sends its
 * own effort.
 */
function applyResponsesStableEffort(
	model: Model<"openai-responses">,
	params: OpenAIResponsesSamplingParams,
	input: ResponseInput,
	options: OpenAIResponsesOptions | undefined,
	providerSessionState: OpenAIResponsesProviderSessionState | undefined,
	resolvedFallbackBaseUrl?: string,
): void {
	if (!model.compat.supportsConfigurationUpdate || model.reasoningMode === "pro" || !providerSessionState) return;
	const reasoning = params.reasoning;
	if (!reasoning || !("effort" in reasoning)) return;
	const effort = reasoning.effort;
	if (effort === undefined || effort === null || effort === "none") return;
	const sessionId = getOpenAIResponsesRoutingSessionId(options);
	if (!sessionId) return;
	const fallbackBaseUrl = (resolvedFallbackBaseUrl ?? model.baseUrl ?? "https://api.openai.com/v1").replace(
		/\/+$/,
		"",
	);
	const fallbackKey = createOpenAIReasoningEffortFallbackKey(
		"responses",
		fallbackBaseUrl,
		typeof params.model === "string" ? params.model : model.id,
	);
	const rememberedFallback = getOpenAIReasoningEffortFallback(providerSessionState, fallbackKey);
	if (rememberedFallback === null) return;
	const rememberedEffortFallback = getOpenAIReasoningEffortFallback(providerSessionState, fallbackKey, effort);
	const state = resolveOpenAIEffortControlState(
		providerSessionState.effortControls,
		id => `${model.baseUrl ?? ""}\u0000${model.id}\u0000${id}`,
		sessionId,
		normalizeOpenAIPromptCacheKey(options?.parentSessionId),
		options?.forkEffortControls,
		options?.parentProviderSessionState
			? peekOpenAIResponsesProviderSessionState(model, options.parentProviderSessionState)?.effortControls
			: providerSessionState.effortControls,
	);
	if (typeof rememberedEffortFallback === "string" && isResponsesStableEffort(rememberedEffortFallback)) {
		applyEffortFallbackToControlState(state, effort, rememberedEffortFallback);
	}
	params.reasoning = {
		...reasoning,
		effort: planStableOpenAIEffort(state, input, effort, minimizedResponsesEffort(model, options)),
	};
}

/** The model's lowest effort on the wire when the caller asked to minimize it (`minimizeEffort`). */
function minimizedResponsesEffort(
	model: Model<"openai-responses">,
	options: OpenAIResponsesOptions | undefined,
): ResponsesStableEffort | undefined {
	const lowest = options?.minimizeEffort ? minimumSupportedEffort(model) : undefined;
	if (lowest === undefined) return undefined;
	const wire = mapResponsesEffort(model, lowest);
	return isResponsesStableEffort(wire) ? wire : undefined;
}

/**
 * Whether this model should get the OpenAI custom-tool grammar variant
 * for `apply_patch`. The generated model catalog sets
 * `model.applyPatchToolType` for first-party GPT-5 Responses models; this
 * runtime path only consumes that metadata.
 * @internal Exported for tests.
 */
export function supportsFreeformApplyPatch(
	model: Model<"openai-responses" | "azure-openai-responses" | "openai-codex-responses">,
): boolean {
	return model.applyPatchToolType === "freeform";
}

/**
 * Tool-name rule for the model's host (`compat.toolNamePrefix` plus the catalog
 * name-length limit), or undefined when the host takes names unchanged.
 */
function responsesToolNaming(
	model: Model<"openai-responses" | "azure-openai-responses" | "openai-codex-responses">,
): ResponsesToolNaming | undefined {
	const prefix = model.compat.toolNamePrefix;
	if (!prefix) return undefined;
	const maxLength = resolveCatalogPolicy(model).toolCallNameMaxLength;
	return { prefix, maxLength: typeof maxLength === "number" ? maxLength : undefined };
}

/** @internal Exported for tests. */
export function mapOpenAIResponsesToolChoiceForTools(
	choice: ToolChoice | undefined,
	tools: Tool[],
	model: Model<"openai-responses">,
): OpenAIResponsesToolChoice {
	if (!model.compat.supportsToolChoice) return undefined;
	const naming = responsesToolNaming(model);
	if (isForcedToolChoice(choice) && !model.compat.supportsForcedToolChoice) {
		return "auto";
	}
	if (typeof choice !== "string" && choice?.type === "computer") {
		const computer = tools.find(tool => tool.native?.type === "computer");
		if (!computer) return undefined;
		return model.supportsComputerUse === true
			? { type: "computer" }
			: { type: "function", name: encodeResponsesToolName(computer.name, naming) };
	}
	const mapped = mapToOpenAIResponsesToolChoice(choice);
	if (!mapped || typeof mapped === "string" || mapped.type !== "function") {
		return mapped;
	}

	const directTool = tools.find(tool => tool.name === mapped.name);
	const customTool = supportsFreeformApplyPatch(model)
		? tools.find(tool => tool.customFormat && (tool.name === mapped.name || tool.customWireName === mapped.name))
		: undefined;
	const offeredTool = customTool ?? directTool;
	if (offeredTool?.native?.type === "computer") {
		return model.supportsComputerUse === true
			? { type: "computer" }
			: { type: "function", name: encodeResponsesToolName(offeredTool.name, naming) };
	}
	if (!offeredTool) {
		return undefined;
	}
	return customTool
		? { type: "custom", name: customTool.customWireName ?? customTool.name }
		: { ...mapped, name: encodeResponsesToolName(mapped.name, naming) };
}

/** @internal Exported for tests. */
export function convertTools(
	tools: Tool[],
	strictMode: boolean,
	model: Model<"openai-responses" | "azure-openai-responses" | "openai-codex-responses">,
	onQuarantine: (toolName: string, schemaPath: string) => void = (toolName, schemaPath) =>
		logger.warn(
			`Tool "${toolName}" omitted from the openai-responses request: its parameter schema is invalid for this provider at ${schemaPath} (an enum/const value cannot match its declared type). Other tools are unaffected.`,
		),
	/** Filled with the source tool of each returned entry, index-aligned with the result. */
	emittedTools?: Tool[],
	includeVideoRead = false,
): OpenAITool[] {
	const allowFreeform = supportsFreeformApplyPatch(model);
	const rejectRootObjectUnion = model.compat.rejectRootObjectUnion;
	const toolNaming = responsesToolNaming(model);
	const out: OpenAITool[] = [];
	let emittedVideoRead = false;
	for (const tool of tools) {
		if (tool.native?.type === "video_read") {
			if (model.compat.supportsVideoRead === true && includeVideoRead && !emittedVideoRead) {
				emittedVideoRead = true;
				emittedTools?.push(tool);
				out.push({ type: "video_read", execution: tool.native.execution });
			}
			continue;
		}
		if (tool.native?.type === "computer" && model.supportsComputerUse === true) {
			emittedTools?.push(tool);
			out.push({ type: "computer" });
			continue;
		}
		// Models without native computer support fall through and receive the
		// tool as a plain function tool (name/description/schema below), so
		// function-calling models can still drive the desktop.
		if (allowFreeform && tool.customFormat) {
			emittedTools?.push(tool);
			out.push({
				type: "custom",
				// Tool advertises its wire-level name (e.g. `apply_patch`) — the
				// agent-loop dispatcher will match incoming calls by either the
				// internal `name` or `customWireName`.
				name: tool.customWireName ?? tool.name,
				description: tool.description || "",
				format: {
					type: "grammar",
					syntax: tool.customFormat.syntax,
					definition: wireGrammarDefinition(tool.customFormat),
				},
			} as unknown as OpenAITool);
			continue;
		}
		const strict = !NO_STRICT && strictMode && tool.strict !== false;
		const baseParameters = toolWireSchema(tool);
		// MFJS must run AFTER the Responses sanitizer: the sanitizer normalizes
		// `{}` → `true` (issue #1179), and Moonshot's validator rejects boolean
		// subschemas ("property schema … must be an object"), so the Moonshot
		// pass re-coerces them last.
		const sanitized = sanitizeSchemaForOpenAIResponses(baseParameters);
		const providerParameters = rejectRootObjectUnion ? flattenExclusiveRequiredRootUnion(sanitized) : sanitized;
		const responseParameters =
			model.compat.toolSchemaFlavor === "moonshot-mfjs"
				? (normalizeSchemaForMoonshot(providerParameters) as Record<string, unknown>)
				: providerParameters;
		const { schema: parameters, strict: effectiveStrict } = adaptSchemaForStrict(responseParameters, strict);
		// Quarantine a tool whose emitted schema carries a provider-rejecting
		// enum/const-vs-type contradiction: dropping just that tool keeps the rest
		// of the request valid instead of letting one bad MCP schema 400 the whole
		// turn (#2652). Other tools and built-ins are unaffected. Leftover
		// object-root unions are rejected only when declared by compatibility policy.
		const violation = findStrictToolSchemaViolation(parameters, "#", { rejectRootObjectUnion });
		if (violation) {
			onQuarantine(tool.name, violation);
			continue;
		}
		emittedTools?.push(tool);
		out.push({
			type: "function",
			name: encodeResponsesToolName(tool.name, toolNaming),
			description: tool.description || "",
			parameters,
			// `strict: false` and an omitted `strict` are NOT equivalent for every
			// OpenAI-compat backend — some over-fill optional args when the flag is
			// absent (#4336). Preserve the author's explicit `false` unless the
			// provider is explicitly known not to understand the field
			// (`supportsStrictMode: false`) or the strict-schema fallback is
			// active — both paths rely on a uniformly absent wire flag. Mirrors the
			// `supportsStrictMode !== false` gate used by openai-completions
			// (#4527).
			...(effectiveStrict
				? { strict: true }
				: !NO_STRICT && strictMode && tool.strict === false
					? { strict: false }
					: {}),
		} as OpenAITool);
	}
	return out;
}

export interface OpenAIResponsesCompactionStreamOptions {
	endpoint: string;
	headers: Record<string, string>;
	sessionId: string | undefined;
	providerSessionState: Map<string, ProviderSessionState> | undefined;
	preferWebsockets: boolean | undefined;
	signal: AbortSignal | undefined;
	callerSignal: AbortSignal | undefined;
	timeoutMs: number | undefined;
}

/**
 * Read the frozen cache-defining root recorded by the last live main turn on this
 * `openai-responses` scope so forked V2 compaction extends the exact same root.
 */
export function getOpenAIResponsesLivePrefix(
	model: Model<"openai-responses">,
	endpoint: string,
	sessionId: string | undefined,
	providerSessionState: Map<string, ProviderSessionState> | undefined,
): Readonly<Record<string, unknown>> | undefined {
	const routingSessionId = getOpenAIResponsesRoutingSessionId({ sessionId });
	if (!routingSessionId || !providerSessionState) return undefined;
	const state = peekOpenAIResponsesProviderSessionState(model, providerSessionState);
	if (!state) return undefined;
	const scope = { url: new URL(endpoint).href, modelId: model.id, sessionId: routingSessionId };
	return state.transports?.getLiveRoot(scope);
}
/**
 * Open an isolated ephemeral WebSocket stream for `openai-responses` V2 compaction.
 * Returns `undefined` when WebSocket is disabled, sticky SSE-only, or fails pre-send
 * so the caller falls back to HTTP POST. Post-send transport failures mark the scope
 * SSE-only and reject without hidden HTTP replay.
 */
export async function openOpenAIResponsesCompactionEventStream(
	model: Model<"openai-responses">,
	body: Record<string, unknown>,
	options: OpenAIResponsesCompactionStreamOptions,
): Promise<AsyncGenerator<Record<string, unknown>> | undefined> {
	if (model.provider === "stencil" || !resolveResponsesWebSocketPreference(model, options.preferWebsockets)) {
		return undefined;
	}
	const providerSessionState = getOpenAIResponsesProviderSessionState(model, options.providerSessionState);
	const endpointUrl = new URL(options.endpoint);
	const scope = {
		url: endpointUrl.href,
		modelId: model.id,
		sessionId: providerSessionState ? normalizeOpenAIPromptCacheKey(options.sessionId) : undefined,
	};
	let transportSessions = providerSessionState?.transports;
	if (transportSessions?.isSseOnly(scope) || transportSessions?.getActiveTransport(scope) === "sse") {
		return undefined;
	}

	transportSessions ??= new OpenAIResponsesTransportSessions();
	if (providerSessionState) providerSessionState.transports = transportSessions;
	const wsHeaders: Record<string, string> = {};
	for (const [key, value] of Object.entries(options.headers)) {
		if (key.toLowerCase() !== "content-type") wsHeaders[key] = value;
	}
	const lease = transportSessions.acquire({
		scope,
		headers: wsHeaders,
		proxy: getProxyForUrl(model.provider, endpointUrl),
		connectTimeoutMs: Math.min(30_000, options.timeoutMs ?? 30_000),
		role: "fork",
	});
	try {
		await lease.session.connection.connect(options.signal);
	} catch (error) {
		const upgrade = error instanceof ResponsesWebSocketTransportError ? error : undefined;
		try {
			if (!isPreSendTransportFallback(error, options.signal)) {
				if (upgrade?.status !== undefined && !options.signal?.aborted) {
					throw new AIError.ProviderHttpError(upgrade.message, upgrade.status, {
						headers: upgrade.headers,
						cause: upgrade,
					});
				}
				throw error;
			}
			if (upgrade?.status !== undefined) lease.markSseOnly();
			else lease.recordConnectFailure();
			return undefined;
		} finally {
			lease.release();
		}
	}

	const streamSignal = options.signal ?? new AbortController().signal;
	return (async function* (): AsyncGenerator<Record<string, unknown>> {
		try {
			for await (const event of lease.session.events(body as unknown as ResponseCreateParamsStreaming, {
				signal: streamSignal,
				chain: false,
				supportsImageDetailOriginal: model.compat.supportsImageDetailOriginal,
			})) {
				yield event as unknown as Record<string, unknown>;
			}
		} catch (error) {
			if (isPostSendTransportFailure(error) && !options.signal?.aborted) {
				lease.markSseOnly();
			} else if (options.signal?.aborted && !options.callerSignal?.aborted) {
				lease.markSseOnly();
				throw new ResponsesWebSocketTransportError(
					"timeout",
					"stream",
					"OpenAI responses WebSocket compaction timed out after send",
				);
			}
			throw error;
		} finally {
			lease.release();
		}
	})();
}
