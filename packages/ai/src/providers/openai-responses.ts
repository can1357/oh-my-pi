import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { resolveResponsesWebSocketPreference } from "@oh-my-pi/pi-catalog/compat/responses-websocket";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { minimumSupportedEffort } from "@oh-my-pi/pi-catalog/model-thinking";
import {
	$flag,
	cloneJsonTree,
	extractHttpStatusFromError,
	isRecord,
	isUnexpectedSocketCloseMessage,
	logger,
	structuredCloneJSON,
} from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import { getEnvApiKey } from "../env-api-key";
import type {
	AssistantMessage,
	CacheRetention,
	Context,
	Model,
	OpenAICompat,
	ProviderSessionState,
	ReasoningSummary,
	ServiceTier,
	StreamFunction,
	StreamOptions,
	Tool,
	ToolChoice,
} from "../types";
import {
	createOpenAIResponsesHistoryPayload,
	normalizeSystemPrompts,
	resolveCacheRetention,
	sanitizeOpenAIResponsesAssistantHistoryItemsForReplay,
} from "../utils";
import { createAbortSourceTracker } from "../utils/abort";
import { withReplaySafeStreamRetry } from "../utils/empty-completion-retry";
import { AssistantMessageEventStream } from "../utils/event-stream";
import type { CapturedHttpErrorResponse, RawHttpRequestDump } from "../utils/http-inspector";
import {
	getOpenAIStreamFirstEventTimeoutMs,
	getOpenAIStreamIdleTimeoutMs,
	iterateWithIdleTimeout,
} from "../utils/idle-iterator";
import { wrapLeakedThinkingStream } from "../utils/leaked-thinking-stream";
import { OpenAIHttpError, postOpenAIStream } from "../utils/openai-http";
import { notifyProviderResponse } from "../utils/provider-response";
import { getProxyForUrl } from "../utils/proxy";
import { toolNamesByWire } from "../utils/tool-names";
import { isOpenAIResponsesProgressEvent } from "../utils/websocket";
import { wrapFetchForRequestCompression } from "../utils/request-compression";
import { notifyProviderRetry, waitForRetry } from "../utils/retry-wait";
import {
	adaptSchemaForStrict,
	findStrictToolSchemaViolation,
	flattenExclusiveRequiredRootUnion,
	NO_STRICT,
	normalizeSchemaForMoonshot,
	sanitizeSchemaForOpenAIResponses,
	stripSchemaPatterns,
	toolWireSchema,
} from "../utils/schema";
import {
	isForcedToolChoice,
	mapToOpenAIResponsesToolChoice,
	type OpenAIResponsesToolChoice,
} from "../utils/tool-choice";
import { compactGrammarDefinition } from "./grammar";
import {
	createOpenAIEffortControlState,
	type OpenAIEffortControlState,
	planStableOpenAIEffort,
	releaseOpenAIEffortControlSession,
	resolveOpenAIEffortControlState,
} from "./openai-configuration-update";
import {
	applyOpenAIReasoningEffortFallback,
	clearOpenAIReasoningEffortFallbackState,
	createOpenAIReasoningEffortFallbackKey,
	createOpenAIReasoningEffortFallbackState,
	getOpenAIReasoningEffortFallback,
	type OpenAIReasoningEffortFallback,
	type OpenAIReasoningEffortFallbackState,
	rememberOpenAIReasoningEffortFallback,
	resolveOpenAIReasoningEffortFallback,
} from "./openai-reasoning-fallback";
import { markMissingCopilotUsageFrame } from "./github-copilot-billing";
import { resolveCopilotRequestIdentity, wrapFetchForCopilotFallback } from "./github-copilot-headers";
import { OpenAIResponsesRequestRejection } from "./openai-request-error";
import type {
	OpenAIResponsesPrefix,
	OpenAIResponsesPrefixStore,
	OpenAIResponsesSystemPrompt,
} from "./openai-responses-prefix";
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
	type BuildResponsesInputOptions,
	clearOpenAIStrictToolsState,
	createOpenAIStrictToolsState,
	disableStrictToolsForScope,
	encodeResponsesToolName,
	getJuiceValue,
	getOpenAIPromptCacheKey,
	getOpenAIResponsesRoutingSessionId,
	hasResponsesVideoItems,
	normalizeOpenAIPromptCacheKey,
	getOpenAIStrictToolsScope,
	getOpenRouterResponsesSessionId,
	isCompiledGrammarTooLargeStrictError,
	isAppendOnlyResponsesModel,
	isOpenAIResponsesRefusedEncryptedReasoningError,
	isOpenAIResponsesStalePreviousResponseError,
	isStrictToolsDisabledForScope,
	modelSupportsVideoRead,
	markOpenAIPromptCacheBoundaries,
	readOpenRouterRawMetadata,
	type OpenAIPromptCacheBoundary,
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
	/**
	 * Send no `X-Stainless-Timeout` for the first-event budget. For adapter
	 * wrappers whose native client strips the SDK telemetry headers.
	 */
	omitStainlessTimeoutHeader?: boolean;
	/**
	 * The conversation's kept prefix on an append-only model (`isAppendOnlyResponsesModel`): requests send its
	 * fields, and each accepted request whose prefix differs is recorded. Ignored on other models. A request whose
	 * tools carry MCP credentials or that forces a named tool on a host that cannot name one keeps only the system
	 * prompt: it sends the kept one, or records the one it sent while none is kept.
	 */
	openAIResponsesPrefix?: OpenAIResponsesPrefixStore;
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
		},
	};
	return state;
}

export function getOpenAIResponsesProviderSessionState(
	model: Model<"openai-responses">,
	providerSessionState: Map<string, ProviderSessionState> | undefined,
): OpenAIResponsesProviderSessionState | undefined {
	if (!providerSessionState) return undefined;
	const key = `${OPENAI_RESPONSES_PROVIDER_SESSION_STATE_PREFIX}${model.provider}`;
	const existing = providerSessionState.get(key) as OpenAIResponsesProviderSessionState | undefined;
	if (existing) return existing;
	const created = createOpenAIResponsesProviderSessionState(model);
	providerSessionState.set(key, created);
	return created;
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
	reasoning?: OpenAIResponsesPrefix["reasoning"];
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

function isPreSendTransportFallback(error: unknown, signal: AbortSignal): boolean {
	if (signal.aborted || !(error instanceof ResponsesWebSocketTransportError)) return false;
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
			// Keep request routing on `sessionId` while allowing callers to pin a
			// stable prompt-cache key independently. Side-channel calls use this to
			// avoid perturbing provider conversation state without cold-starting the cache.
			const routingSessionId = getOpenAIResponsesRoutingSessionId(options);
			const promptCacheSessionId = getOpenAIPromptCacheKey(options);
			const apiKey = options?.apiKey || getEnvApiKey(model.provider) || "";
			const { headers, copilotPremiumRequests, baseUrl, copilotCacheKey, copilotCacheSnapshot } =
				resolveOpenAIRequestSetup(model, {
					apiKey,
					extraHeaders: options?.headers,
					initiatorOverride: options?.initiatorOverride,
					messages: context.messages,
					sessionId: options?.sessionId ?? routingSessionId,
					promptCacheSessionId,
					// The family affinity key rides only an explicit prompt-cache
					// identity; the sessionId-derived cache-id fallback never does.
					promptCacheAffinityKey: options?.promptCacheKey ? promptCacheSessionId : undefined,
					parentSessionId: options?.parentSessionId,
				});
			const premiumRequestsTotal = copilotPremiumRequests;
			const providerSessionState = (attemptContext.providerSessionState ??= getOpenAIResponsesProviderSessionState(
				model,
				options?.providerSessionState,
			));
			const resolvedBaseUrl = (baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
			const requestUrl = `${resolvedBaseUrl}/responses`;
			let transportSessions = providerSessionState?.transports;
			attemptContext.mode ??= resolveResponsesWebSocketPreference(model, options?.preferWebsockets)
				? "websocket"
				: "sse";
			const idleTimeoutMs =
				options?.streamIdleTimeoutMs ?? getOpenAIStreamIdleTimeoutMs(model.compat.streamIdleTimeoutMs);
			const firstEventTimeoutMs =
				options?.streamFirstEventTimeoutMs ??
				getOpenAIStreamFirstEventTimeoutMs(idleTimeoutMs, model.compat.streamFirstEventTimeoutMs);
			const requestTimeoutMs =
				firstEventTimeoutMs !== undefined && firstEventTimeoutMs > 0 ? firstEventTimeoutMs : undefined;
			if (attemptContext.mode === "websocket") {
				const endpoint = new URL(requestUrl);
				const scope = {
					url: endpoint.href,
					modelId: model.id,
					sessionId: providerSessionState ? normalizeOpenAIPromptCacheKey(options?.sessionId) : undefined,
				};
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
						retainConnection: routingSessionId !== undefined,
					});
				}
			}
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
			// An append-only model's conversation keeps its prefix (see `buildParams`). `heldPrefix` is the record the
			// request started from; a strict-schema fallback replaces it with the refused attempt's fields minus
			// `strict`, for the rest of this request. The session's record changes only when an attempt is accepted.
			// `keptSystemPrompt` is the kept system prompt, also when no accepted request kept the other fields yet.
			const prefixStore = isAppendOnlyResponsesModel(model) ? options?.openAIResponsesPrefix : undefined;
			const recordedPrefix = prefixStore?.previous;
			const keptSystemPrompt = prefixStore?.previousSystemPrompt;
			let heldPrefix = recordedPrefix;
			let activePrefix: OpenAIResponsesPrefix | undefined;
			let activeSystemPrompt: OpenAIResponsesSystemPrompt | undefined;
			let activeVideoReadForPrefix = false;
			const buildOptions: OpenAIResponsesOptions | undefined = prefixStore
				? {
						...options,
						openAIResponsesPrefix: {
							get previous() {
								return heldPrefix;
							},
							get previousSystemPrompt() {
								return heldPrefix ?? keptSystemPrompt;
							},
							record() {},
							recordSystemPrompt() {},
						},
					}
				: options;
			const requestReasoningEffortFallbacks = new Map<string, OpenAIReasoningEffortFallback>();
			const attemptedReasoningEffortFallbacks = new Set<string>();
			let pendingReasoningEffortFallback: { key: string; fallback: OpenAIReasoningEffortFallback } | undefined;
			let activeReasoningEffortFallbackKey: string | undefined;
			let activeRequestParams: OpenAIResponsesSamplingParams | undefined;
			const applyReasoningEffortFallbackForRequest = (requestParams: OpenAIResponsesSamplingParams): string => {
				const fallbackKey = createOpenAIReasoningEffortFallbackKey(
					"responses",
					resolvedBaseUrl,
					typeof requestParams.model === "string" ? requestParams.model : model.id,
				);
				// A kept prefix keeps its reasoning: an effort fallback would rewrite it.
				if (recordedPrefix) return fallbackKey;
				const requestReasoningEffortFallback = requestReasoningEffortFallbacks.has(fallbackKey)
					? requestReasoningEffortFallbacks.get(fallbackKey)
					: getOpenAIReasoningEffortFallback(providerSessionState, fallbackKey);
				if (requestReasoningEffortFallback !== undefined) {
					applyOpenAIReasoningEffortFallback(requestParams, requestReasoningEffortFallback);
				}
				return fallbackKey;
			};
			const applyPayloadReplacement = async (requestParams: OpenAIResponsesSamplingParams) => {
				// The hook gets copies of the kept fields, so an in-place edit cannot reach the record, and a request
				// that keeps its prefix sends the kept fields whatever the hook returns. Every request sends the kept
				// system prompt, also one that keeps no other field.
				const hookParams =
					heldPrefix && options?.onPayload
						? {
								...requestParams,
								tools: structuredClone(requestParams.tools),
								reasoning: structuredClone(requestParams.reasoning),
								text: structuredClone(requestParams.text),
							}
						: requestParams;
				const replacementPayload = await options?.onPayload?.(hookParams, model);
				const payload =
					replacementPayload !== undefined ? (replacementPayload as OpenAIResponsesSamplingParams) : hookParams;
				applyReasoningEffortFallbackForRequest(payload);
				// Tools the hook gave MCP credentials keep this request from keeping its prefix (see `buildParams`); the
				// effort change it planned waits for the next request that keeps it, which places the update itself.
				if (carriesToolCredentials(payload.tools)) {
					if (activePrefix) withoutPlannedEffortUpdate(payload, activePrefix.effort, heldPrefix?.effort);
					// Without a prefix, `video_read` goes only with a video item.
					if (activeVideoReadForPrefix) payload.tools = payload.tools?.filter(tool => tool.type !== "video_read");
					activePrefix = undefined;
				}
				if (heldPrefix && activePrefix) applyResponsesPrefixFields(payload, heldPrefix);
				const keptPrompt = heldPrefix ?? keptSystemPrompt;
				if (keptPrompt) restoreResponsesSystemPrompt(payload, keptPrompt.systemPrompt);
				return payload;
			};
			// Rebuilt with each request so the table reflects the tools that
			// survived construction (schema quarantine, strict-mode retry).
			let wireToolNames: ReadonlyMap<string, string> | undefined;
			const prepareRequest = async (disableStrictTools = false) => {
				const builtParams = buildParams(
					model,
					context,
					buildOptions,
					providerSessionState,
					strictToolsScope,
					disableStrictTools,
					attemptContext.dropEncryptedReasoning,
				);
				const { params, trailingScaffoldingItems } = builtParams;
				wireToolNames = builtParams.toolNamesByWire;
				activePrefix = builtParams.appendOnlyPrefix;
				activeSystemPrompt = builtParams.appendOnlySystemPrompt;
				activeVideoReadForPrefix = builtParams.videoReadForPrefix;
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
			const openResponsesStream = async (
				requestParams: OpenAIResponsesSamplingParams,
			): Promise<AsyncIterable<ResponseStreamEvent>> => {
				activeReasoningEffortFallbackKey = createOpenAIReasoningEffortFallbackKey(
					"responses",
					resolvedBaseUrl,
					typeof requestParams.model === "string" ? requestParams.model : model.id,
				);
				activeRequestParams = requestParams;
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
						});
					}
					const headersWithTimeout = withStainlessTimeout(
						headers,
						options?.omitStainlessTimeoutHeader ? undefined : requestTimeoutMs,
					);
					const { events, response, requestId } = await postOpenAIStream<ResponseStreamEvent>({
						url: requestUrl,
						headers: headersWithTimeout,
						body: requestParams,
						signal: requestSignal,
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
							const keptPrompt = heldPrefix ?? keptSystemPrompt;
							const built = activePrefix;
							const builtSystemPrompt = keptPrompt ? undefined : activeSystemPrompt;
							if (prefixStore && (built || builtSystemPrompt)) {
								// Recorded at the stream's first event that accepts the request: a 200 can still reject it.
								// A request that keeps no prefix records only the system prompt it sent, while none is kept.
								const sent = chained.params;
								const startsRecord = !recordedPrefix;
								openaiStream = onAcceptance(openaiStream, () => {
									if (built) {
										recordAcceptedPrefix(prefixStore, built, sent, startsRecord, keptPrompt !== undefined);
									} else if (builtSystemPrompt) {
										recordAcceptedSystemPrompt(prefixStore, builtSystemPrompt, sent);
									}
								});
							}
							if (pendingReasoningEffortFallback) {
								// Explicit-disable fallbacks (none -> lowest allowed) are
								// per-request: persisting them under the model key would
								// silently downgrade later normal turns sharing the
								// session state. A retained effort preference does not
								// make the disable less explicit. Keep them in the
								// per-request map only.
								const isExplicitDisable =
									options?.forceReasoningOff === true || options?.disableReasoning === true;
								if (!isExplicitDisable) {
									rememberOpenAIReasoningEffortFallback(
										providerSessionState,
										pendingReasoningEffortFallback.key,
										pendingReasoningEffortFallback.fallback,
									);
								}
								pendingReasoningEffortFallback = undefined;
							}
							break;
						} catch (error) {
							const capturedErrorResponse = error instanceof OpenAIHttpError ? error.captured : undefined;
							const reasoningEffortFallback =
								!recordedPrefix &&
								activeReasoningEffortFallbackKey &&
								activeRequestParams &&
								!requestSignal.aborted
									? resolveOpenAIReasoningEffortFallback(error, capturedErrorResponse, activeRequestParams, {
											explicitDisable:
												options?.forceReasoningOff === true || options?.disableReasoning === true,
										})
									: undefined;
							if (reasoningEffortFallback !== undefined && activeReasoningEffortFallbackKey) {
								const retryMarker = `${activeReasoningEffortFallbackKey}:${String(reasoningEffortFallback)}`;
								if (attemptedReasoningEffortFallbacks.has(retryMarker)) throw error;
								attemptedReasoningEffortFallbacks.add(retryMarker);
								requestReasoningEffortFallbacks.set(activeReasoningEffortFallbackKey, reasoningEffortFallback);
								applyOpenAIReasoningEffortFallback(chained.params, reasoningEffortFallback);
								applyOpenAIReasoningEffortFallback(activeParams, reasoningEffortFallback);
								activeRawRequestDump.body = chained.params;
								pendingReasoningEffortFallback = {
									key: activeReasoningEffortFallbackKey,
									fallback: reasoningEffortFallback,
								};
								continue;
							}
							if (await prepareEncryptedReasoningRetry(error)) continue;
							const compiledGrammarTooLarge =
								model.compat.retryWithoutStrictOnGrammarError &&
								isCompiledGrammarTooLargeStrictError(error, capturedErrorResponse);
							// Once a record holds the kept declarations, only a refusal of one of their strict
							// functions may drop `strict`: the retry must not change any other declaration.
							const canRetryWithoutStrictTools =
								strictRetryAvailable &&
								!requestSignal.aborted &&
								(recordedPrefix
									? refusesKeptStrictTool(error, capturedErrorResponse, chained.params.tools)
									: compiledGrammarTooLarge ||
										shouldRetryWithoutStrictTools(error, capturedErrorResponse, {
											model,
											strictToolsApplied: activeStrictToolsApplied,
											tools: context.tools,
										}));
							if (canRetryWithoutStrictTools) {
								strictRetryAvailable = false;
								forceDisableStrictTools = true;
								if (prefixStore && activePrefix) {
									// Repeat the refused attempt's prefix with the same schemas, only without `strict`.
									const { tools, reasoning, text } = chained.params;
									heldPrefix = {
										...activePrefix,
										tools: tools?.map(withoutResponsesToolStrict),
										reasoning,
										textFormat: text?.format,
									};
								} else {
									disableStrictToolsForScope(providerSessionState, strictToolsScope);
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
							const isPromptBlocked =
								error instanceof Error &&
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
								buildOptions,
								providerSessionState,
								strictToolsScope,
								forceDisableStrictTools,
								attemptContext.dropEncryptedReasoning,
							);
							const currentParams = currentBuilt.params;
							activePrefix = currentBuilt.appendOnlyPrefix;
							activeSystemPrompt = currentBuilt.appendOnlySystemPrompt;
							activeVideoReadForPrefix = currentBuilt.videoReadForPrefix;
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
			if (attemptContext.dropEncryptedReasoning) historyPayload.encryptedReasoningFloor = true;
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
				if (providerSessionState && providerSessionState.closeCount === closeCountAtStart) {
					providerSessionState.nativeHistoryReplayWarmed = true;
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

/**
 * Public entry: retry benign empty completions before they reach the agent
 * loop. Transient stream failures are retried inside the attempt so stateful
 * Responses request metadata remains stable.
 */
export const streamOpenAIResponses: StreamFunction<"openai-responses"> = (model, context, options) => {
	const attemptContext: ResponsesAttemptContext = { mode: undefined, dropEncryptedReasoning: false };
	const stream = withReplaySafeStreamRetry(
		model,
		context,
		options,
		(attemptModel, attemptContextMessages, attemptOptions) =>
			streamOpenAIResponsesOnce(attemptModel, attemptContextMessages, attemptOptions, attemptContext),
		{ retryEmptyCompletion: () => attemptContext.mode === "sse" },
	);
	// Kimi, DeepSeek and Qwen write tool calls as text on Responses hosts too
	// (OpenRouter); heal them live like the chat-completions route does.
	const toolCallPattern = model.compat.streamMarkupHealingPattern;
	return toolCallPattern && toolCallPattern !== "thinking"
		? wrapLeakedThinkingStream(stream, { toolCallPattern })
		: stream;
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

function markedResponsesContent<T extends object>(content: string | T[]): ResponseInputText[] | T[] | undefined {
	if (typeof content !== "string") {
		return withOpenAIPromptCacheBreakpoint(content, isResponsesPromptCacheableContentBlock);
	}
	return content ? [{ type: "input_text", text: content, prompt_cache_breakpoint: { mode: "explicit" } }] : undefined;
}

/** A copy of `item` with its last cacheable block marked; undefined when nothing in it can carry a breakpoint. */
function withResponsesItemBreakpoint(item: ResponseInput[number]): ResponseInput[number] | undefined {
	// The SDK's two tool output types allow different input_file fields.
	if (item.type === "custom_tool_call_output") {
		const output = markedResponsesContent(item.output);
		return output && { ...item, output };
	}
	if (item.type === "function_call_output") {
		const output = markedResponsesContent(item.output);
		return output && { ...item, output };
	}
	if (!("role" in item) || item.role === "assistant" || !("content" in item)) return undefined;
	const content = markedResponsesContent(item.content);
	return content && { ...item, content };
}

function applyOpenAIResponsesPromptCachePolicy(
	params: OpenAIResponsesSamplingParams,
	model: Model<"openai-responses">,
	options: OpenAIResponsesOptions | undefined,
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

	// GPT-5.6+ replaces `prompt_cache_retention` with `prompt_cache_options.ttl`;
	// long retention selects the 12h minimum lifetime even without an explicit policy.
	const ttl = promptCache?.ttl ?? (cacheRetention === "long" ? "12h" : undefined);
	if (!promptCache && ttl === undefined) return;
	params.prompt_cache_options = {
		mode: promptCache?.mode ?? "implicit",
		ttl: ttl ?? model.compat.promptCacheBreakpointTtl,
	};
	if (promptCache?.mode === "explicit" && promptCache.breakpoint !== "none" && params.input)
		markOpenAIPromptCacheBoundaries(params.input, responsesPromptCacheBoundary, withResponsesItemBreakpoint);
}

export function buildParams(
	model: Model<"openai-responses">,
	context: Context,
	options: OpenAIResponsesOptions | undefined,
	providerSessionState: OpenAIResponsesProviderSessionState | undefined,
	strictToolsScope?: OpenAIStrictToolsScope,
	disableStrictToolsOverride = false,
	dropEncryptedReasoning = false,
): {
	params: OpenAIResponsesSamplingParams;
	trailingScaffoldingItems: number;
	strictToolsApplied: boolean;
	toolNamesByWire: ReadonlyMap<string, string> | undefined;
	/** The request's prefix fields, when its conversation keeps them (an append-only model with a prefix store). */
	appendOnlyPrefix?: OpenAIResponsesPrefix;
	/** The request's system prompt, kept by every request of an append-only conversation (with a prefix store). */
	appendOnlySystemPrompt?: OpenAIResponsesSystemPrompt;
	/** The request declares `video_read` only because it keeps a prefix: its input has no video item yet. */
	videoReadForPrefix: boolean;
} {
	// An append-only model's conversation keeps the first accepted request's leading developer items, tools,
	// reasoning and `text.format` until it compacts; `kept` is that record, once there is one, and `keptSystemPrompt`
	// its system prompt, or before it, the one an accepted request that kept no prefix sent.
	const appendOnly = isAppendOnlyResponsesModel(model);
	const prefixStore = appendOnly ? options?.openAIResponsesPrefix : undefined;
	const kept = prefixStore?.previous;
	const keptSystemPrompt = prefixStore?.previousSystemPrompt;
	// A request keeps no prefix when its tools carry MCP credentials, which its record would persist, or when it must
	// restrict its tools to a named function (below): it sends its own fields and records only its system prompt.
	let keepsPrefix = prefixStore !== undefined && !carriesToolCredentials(options?.extraBody?.tools);
	// Thinking Off runs at the model's lowest effort there: `none` cannot ride a `configuration_update`, and the
	// request-level reasoning cannot change.
	const lowestEffort =
		prefixStore && (options?.disableReasoning || options?.forceReasoningOff)
			? minimumSupportedEffort(model)
			: undefined;
	const reasoningOptions: OpenAIResponsesOptions | undefined = lowestEffort
		? {
				...options,
				reasoning: lowestEffort as OpenAIResponsesOptions["reasoning"],
				disableReasoning: false,
				forceReasoningOff: false,
			}
		: options;
	const policy = resolveOpenAICompatPolicy(model, {
		endpoint: "responses",
		reasoning: reasoningOptions?.reasoning,
		disableReasoning: reasoningOptions?.disableReasoning,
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
	// Functions an `additional_tools` item declares, so returned calls map back to their tool too.
	const addedFunctionTools: Tool[] = [];
	// A request declares `video_read` from the kept tools once its conversation keeps a prefix, and before that from its
	// own tools. One that cannot declare it (a kept prefix without it, such as an earlier build's record, or an epoch's
	// first request whose tools lack it) sends a video as for a model without `video_read`, by its preview: an
	// `additional_tools` item cannot carry the tool, so the kept prefix lacks it until a new epoch. A request that keeps
	// no prefix repeats the kept requests' input, so it does too.
	const declaresVideoRead = kept
		? kept.tools?.some(tool => tool.type === "video_read")
		: context.tools?.some(tool => tool.native?.type === "video_read");
	const inputModel =
		prefixStore && modelSupportsVideoRead(model) && !declaresVideoRead ? withoutVideoRead(model) : model;
	const inputOptions: Omit<BuildResponsesInputOptions<"openai-responses">, "model"> = {
		context,
		strictResponsesPairing,
		supportsImageDetailOriginal: model.compat.supportsImageDetailOriginal,
		developerPromptChanges: appendOnly,
		convertAdditionalTools: appendOnly
			? additionalTools => {
					const emitted: Tool[] = [];
					const tools = convertResponsesAdditionalTools(additionalTools, model, emitted);
					addedFunctionTools.push(...emitted.filter((_, index) => tools[index]?.type === "function"));
					return tools;
				}
			: undefined,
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
	};
	const messages = buildResponsesInput({ ...inputOptions, model: inputModel });
	// The conversation's items, which follow the system prompt's.
	const conversationItems = messages.length;

	const systemPrompts = keptSystemPrompt?.systemPrompt ?? normalizeSystemPrompts(context.systemPrompt);
	const appendOnlySystemPrompt: OpenAIResponsesSystemPrompt | undefined =
		prefixStore && (keptSystemPrompt ? systemPromptOf(keptSystemPrompt) : { systemPrompt: systemPrompts });
	let systemInstructions: string | undefined;
	if (systemPrompts.length > 0) {
		if (policy.messages.systemRole === "developer" || model.compat.uncachedInstructions) {
			// Reasoning models on known OpenAI-compatible endpoints require the
			// `developer` role, and models that never prompt-cache top-level
			// `instructions` (GPT-6.2) need it on every host, proxies included.
			// Send all system prompts inline in `input`.
			messages.unshift(
				...systemPrompts.map(systemPrompt => ({ role: "developer" as const, content: systemPrompt })),
			);
		} else {
			// All other endpoints (including third-party /v1/responses proxies) use
			// the canonical top-level `instructions` field so that proxies that
			// reject `input[{role:"system"}]` work out of the box.
			systemInstructions = systemPrompts.join("\n\n");
		}
	}

	const cacheRetention = resolveCacheRetention(options?.cacheRetention);
	const promptCacheKey = getOpenAIPromptCacheKey(options);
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

	let strictToolsApplied = false;
	let wireToolNames: ReadonlyMap<string, string> | undefined;
	let declaredToolNames: string[] = [];
	const declaredFunctionTools: Tool[] = [];
	const videoItems = hasResponsesVideoItems(messages);
	if (context.tools) {
		const disableStrictTools =
			disableStrictToolsOverride || isStrictToolsDisabledForScope(providerSessionState, strictToolsScope);
		const strictMode = !disableStrictTools && model.compat.supportsStrictMode !== false;
		const emittedTools: Tool[] = [];
		// A request declares `video_read` once a video item exists. One that keeps a prefix declares it from the
		// conversation's first request: the kept tools never change, and an `additional_tools` item cannot carry it.
		const tools = convertTools(context.tools, strictMode, model, undefined, emittedTools, videoItems || keepsPrefix);
		params.tools = tools;
		strictToolsApplied = tools.some(t => (t as { strict?: boolean }).strict === true);
		declaredToolNames = emittedTools.map(tool => tool.name);
		declaredFunctionTools.push(...emittedTools.filter((_, index) => tools[index]?.type === "function"));
		if (options?.toolChoice) {
			// Map tool_choice against the tools that survived quarantine, not the
			// original list: a forced choice for a dropped tool — or "required" when
			// every tool was dropped — would otherwise send a tool_choice with no
			// matching tool, which the provider rejects just like the bad schema did (#2652).
			const toolChoice = mapOpenAIResponsesToolChoiceForTools(options.toolChoice, emittedTools, model);
			if (toolChoice !== undefined && params.tools.length > 0) {
				if (
					typeof toolChoice === "object" &&
					toolChoice.type === "function" &&
					!model.compat.supportsNamedToolChoice
				) {
					// String-only hosts cannot receive the named object. Restrict the
					// catalogue first so "required" still forces the requested tool.
					params.tools = params.tools.filter(tool => tool.type === "function" && tool.name === toolChoice.name);
					params.tool_choice = "required";
					// Kept declarations cannot be restricted: this request keeps no prefix.
					keepsPrefix = false;
				} else {
					params.tool_choice = toolChoice;
				}
			}
		}
	}
	// A request declares `video_read` only in its top-level tools. When its final ones lack it while its input needs it
	// (`extraBody` tools replace the built ones, or a forced tool its host cannot name narrows them), its conversation
	// is built again as for a model without `video_read`, so its videos go as their previews. Such a request keeps no
	// prefix, or starts one without `video_read`, whose later requests send previews too.
	const rebuilt =
		prefixStore !== undefined &&
		videoItems &&
		!finalToolsDeclareVideoRead(params.tools, options?.extraBody, keepsPrefix ? kept : undefined);
	if (rebuilt) {
		addedFunctionTools.length = 0;
		messages.length -= conversationItems;
		for (const item of buildResponsesInput({ ...inputOptions, model: withoutVideoRead(model) })) messages.push(item);
	}
	if (toolNaming && (context.tools || kept || addedFunctionTools.length > 0)) {
		// Built from what was declared, so returned calls map back to their tool
		// and a quarantined tool cannot cause a false wire-name collision.
		const declared = kept
			? kept.toolNames.filter((_, index) => kept.tools?.[index]?.type === "function").map(name => ({ name }))
			: declaredFunctionTools;
		wireToolNames = toolNamesByWire([...declared, ...addedFunctionTools], name =>
			encodeResponsesToolName(name, toolNaming),
		);
	}

	if (shouldDropAutoToolChoiceForReasoning(model, model.compat, params.tool_choice, reasoningOptions)) {
		delete params.tool_choice;
	}

	const reasoningPolicy = resolveOpenAICompatPolicy(model, {
		endpoint: "responses",
		reasoning: reasoningOptions?.reasoning,
		disableReasoning: reasoningOptions?.disableReasoning,
		toolChoice: params.tool_choice,
		strictResponsesPairing: options?.strictResponsesPairing,
		includeEncryptedReasoning: options?.includeEncryptedReasoning,
		filterReasoningHistory: options?.filterReasoningHistory,
		omitReasoningEffort: options?.omitReasoningEffort,
	});
	applyResponsesCompatPolicy(params, reasoningPolicy, {
		reasoningSummary: resolveReasoningSummaryOption(model, options),
		forceReasoningOff: reasoningOptions?.forceReasoningOff,
		mapEffort: effort => mapResponsesEffort(model, effort as NonNullable<OpenAIResponsesOptions["reasoning"]>),
	});
	// Catalog pro aliases (`gpt-5.6-*-pro`): merge AFTER the compat policy so the
	// mode survives every policy branch (disabled/omitted effort included) while
	// keeping whatever effort/summary the policy produced — mode and effort are
	// independent wire fields.
	if (model.reasoningMode && !reasoningOptions?.forceReasoningOff) {
		params.reasoning = { ...params.reasoning, mode: model.reasoningMode };
	}
	// A kept prefix carries its own effort plan; others keep theirs in the provider session state. A request rebuilt for
	// its previews over a kept prefix keeps none: the kept updates' places count the items the kept requests send, so
	// it puts in none of them and sends its own effort.
	const effortControls =
		prefixStore && !(rebuilt && kept)
			? planAppendOnlyEffort(model, params, messages, options, kept, keepsPrefix)
			: undefined;
	if (!prefixStore) applyResponsesStableEffort(model, params, messages, options, providerSessionState);

	if (model.compat.isVercelGatewayHost) {
		applyVercelResponsesCacheControls(params, model.compat, cacheRetention);
	} else {
		applyOpenAIGatewayRouting(params, model.compat);
	}

	applyOpenAIExtraBody(params, options?.extraBody);
	let appendOnlyPrefix: OpenAIResponsesPrefix | undefined;
	let videoReadForPrefix = false;
	if (keepsPrefix && appendOnlySystemPrompt) {
		if (kept) applyResponsesPrefixFields(params, kept);
		appendOnlyPrefix = {
			...appendOnlySystemPrompt,
			tools: params.tools,
			toolNames: kept?.toolNames ?? declaredToolNames,
			reasoning: params.reasoning,
			textFormat: params.text?.format,
			effort: effortControls,
		};
		strictToolsApplied = params.tools?.some(tool => tool.type === "function" && tool.strict === true) ?? false;
		videoReadForPrefix = !videoItems && (params.tools?.some(tool => tool.type === "video_read") ?? false);
	}
	applyOpenAIResponsesPromptCachePolicy(params, model, options);

	let trailingScaffoldingItems = 0;
	if (reasoningOptions?.forceReasoningOff && model.compat.requiresReasoningOffJuiceInstruction) {
		const effort = reasoningOptions.reasoning ?? "medium";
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
		appendOnlyPrefix,
		appendOnlySystemPrompt,
		videoReadForPrefix,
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
): void {
	if (!model.compat.supportsConfigurationUpdate || model.reasoningMode === "pro" || !providerSessionState) return;
	const reasoning = params.reasoning;
	if (!reasoning || !("effort" in reasoning)) return;
	const effort = reasoning.effort;
	if (effort === undefined || effort === null || effort === "none") return;
	const sessionId = getOpenAIResponsesRoutingSessionId(options);
	if (!sessionId) return;
	const state = resolveOpenAIEffortControlState(
		providerSessionState.effortControls,
		id => `${model.baseUrl ?? ""}\u0000${model.id}\u0000${id}`,
		sessionId,
		normalizeOpenAIPromptCacheKey(options?.parentSessionId),
		options?.forkEffortControls,
	);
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
 * An append-only request's effort plan, from the kept state: the epoch's first request sets the baseline, and a
 * later change goes as a `configuration_update` at its input position, sent again by every later request. A
 * model without `configuration_update` keeps the first effort until the conversation compacts. A request that keeps
 * no prefix sends the kept updates but plans no new one: the next request that keeps it places the change.
 */
function planAppendOnlyEffort(
	model: Model<"openai-responses">,
	params: OpenAIResponsesSamplingParams,
	input: ResponseInput,
	options: OpenAIResponsesOptions | undefined,
	kept: OpenAIResponsesPrefix | undefined,
	keepsPrefix: boolean,
): OpenAIEffortControlState {
	const state = kept?.effort
		? structuredClone(kept.effort)
		: createOpenAIEffortControlState<string>(getOpenAIResponsesRoutingSessionId(options) ?? "");
	const reasoning = params.reasoning;
	const requested = reasoning && "effort" in reasoning ? reasoning.effort : undefined;
	if (
		model.compat.supportsConfigurationUpdate &&
		model.reasoningMode !== "pro" &&
		typeof requested === "string" &&
		requested !== "none"
	) {
		if (keepsPrefix) {
			planStableOpenAIEffort(state, input, requested, minimizedResponsesEffort(model, options), true);
		} else {
			planStableOpenAIEffort(state, input, state.currentEffort ?? requested, undefined, true);
		}
	}
	return state;
}

/** Puts a kept prefix's tools, reasoning and `text.format` on a request, over whatever was built or hooked in. */
function applyResponsesPrefixFields(params: OpenAIResponsesSamplingParams, prefix: OpenAIResponsesPrefix): void {
	params.tools = prefix.tools;
	params.reasoning = prefix.reasoning;
	if (params.text?.format !== prefix.textFormat) params.text = { ...params.text, format: prefix.textFormat };
}

/**
 * Reports an accepted request's prefix, as sent after any payload hook, unless the store already holds it. The
 * request that starts a record takes the effort it sent as the baseline later updates follow. A full request
 * whose hook removed or reordered its leading developer items reports nothing: they no longer stand for the
 * system prompt blocks.
 */
function recordAcceptedPrefix(
	store: OpenAIResponsesPrefixStore,
	built: OpenAIResponsesPrefix,
	sent: OpenAIResponsesSamplingParams,
	startsRecord: boolean,
	keptSystemPrompt: boolean,
): void {
	const systemPrompt = acceptedSystemPrompt(built, sent, keptSystemPrompt);
	if (!systemPrompt) return;
	const { tools, reasoning, text } = sent;
	let effort = built.effort;
	const sentEffort = reasoning && "effort" in reasoning ? reasoning.effort : undefined;
	if (startsRecord && effort && typeof sentEffort === "string") {
		effort = { ...effort, baseEffort: sentEffort, currentEffort: sentEffort };
	}
	const accepted: OpenAIResponsesPrefix = {
		...systemPrompt,
		tools,
		toolNames: built.toolNames,
		reasoning,
		textFormat: text?.format,
		effort,
	};
	const previous = store.previous;
	const fields = (prefix: OpenAIResponsesPrefix) => [
		prefix.systemPrompt,
		prefix.builtSystemPrompt,
		prefix.tools,
		prefix.toolNames,
		prefix.reasoning,
		prefix.textFormat,
		prefix.effort,
	];
	if (!previous || !Bun.deepEquals(fields(previous), fields(accepted))) store.record(accepted);
}

/** Reports the system prompt an accepted request that keeps no prefix sent, while the conversation keeps none. */
function recordAcceptedSystemPrompt(
	store: OpenAIResponsesPrefixStore,
	built: OpenAIResponsesSystemPrompt,
	sent: OpenAIResponsesSamplingParams,
): void {
	const systemPrompt = acceptedSystemPrompt(built, sent, false);
	if (systemPrompt) store.recordSystemPrompt(systemPrompt);
}

/**
 * The system prompt an accepted request kept. A request that started from a kept one sent it as kept
 * (`restoreResponsesSystemPrompt`), and a chained request sent it with the response it continues. Otherwise it is
 * the developer items that stand for the blocks as sent (`sentSystemPrompt`), beside the blocks they were built from
 * when a payload hook changed them; undefined when the hook removed or reordered them.
 */
function acceptedSystemPrompt(
	built: OpenAIResponsesSystemPrompt,
	sent: OpenAIResponsesSamplingParams,
	keptSystemPrompt: boolean,
): OpenAIResponsesSystemPrompt | undefined {
	if (keptSystemPrompt || sent.previous_response_id != null) return systemPromptOf(built);
	const systemPrompt = sentSystemPrompt(sent.input, built.systemPrompt);
	if (!systemPrompt) return undefined;
	return systemPrompt.every((text, index) => text === built.systemPrompt[index])
		? { systemPrompt }
		: { systemPrompt, builtSystemPrompt: built.systemPrompt };
}

/** The system prompt fields of a kept prompt or prefix. */
function systemPromptOf(prompt: OpenAIResponsesSystemPrompt): OpenAIResponsesSystemPrompt {
	const { systemPrompt, builtSystemPrompt } = prompt;
	return builtSystemPrompt ? { systemPrompt, builtSystemPrompt } : { systemPrompt };
}

/**
 * `events`, calling `accept` once, at the first event, when that event does not reject the request (`error`,
 * `response.failed`): an HTTP 200 stream can still refuse it there.
 */
async function* onAcceptance(
	events: AsyncIterable<ResponseStreamEvent>,
	accept: () => void,
): AsyncGenerator<ResponseStreamEvent> {
	let first = true;
	for await (const event of events) {
		if (first) {
			first = false;
			if (event.type !== "error" && event.type !== "response.failed") accept();
		}
		yield event;
	}
}

/**
 * Whether `tools` declares an MCP server with an `authorization` or `headers` value. A request that sends one keeps
 * no prefix: its record would store the credential in the session and send it again after it rotates.
 */
function carriesToolCredentials(tools: unknown): boolean {
	return (
		Array.isArray(tools) &&
		tools.some(tool => isRecord(tool) && tool.type === "mcp" && (tool.authorization != null || tool.headers != null))
	);
}

/** `model` as a model without `video_read`: a video goes as its contact-sheet preview. */
function withoutVideoRead(model: Model<"openai-responses">): Model<"openai-responses"> {
	return { ...model, compat: { ...model.compat, supportsVideoRead: false } };
}

/**
 * Whether a request's final top-level tools declare `video_read`: the tools of the prefix it keeps, which go over
 * the rest, else the `extraBody` tools `applyOpenAIExtraBody` puts over the built ones, else the built ones.
 */
function finalToolsDeclareVideoRead(
	built: OpenAIResponsesSamplingParams["tools"],
	extraBody: Record<string, unknown> | undefined,
	kept: OpenAIResponsesPrefix | undefined,
): boolean {
	let tools: unknown = built;
	if (kept) tools = kept.tools;
	else if (extraBody && Object.hasOwn(extraBody, "tools")) tools = extraBody.tools;
	return Array.isArray(tools) && tools.some(tool => isRecord(tool) && tool.type === "video_read");
}

/**
 * The text of a developer message item: a system prompt block as `buildParams` sends it (plain string content), or
 * the explicit form a payload hook may return (one `input_text` part).
 */
function developerItemText(item: ResponseInput[number]): string | undefined {
	if (!("role" in item) || item.role !== "developer" || !("content" in item)) return undefined;
	const content = item.content;
	if (typeof content === "string") return content;
	const part = content.length === 1 ? content[0] : undefined;
	return part?.type === "input_text" ? part.text : undefined;
}

/**
 * The system prompt blocks a full request sent, found with the search `restoreResponsesSystemPrompt` makes: the run
 * of developer items that holds a built block, wherever a payload hook moved it, or with none, the leading run of
 * blocks the hook edited. An item the hook put in front only shifts the blocks. Undefined when it removed blocks of
 * `built` or put them out of order, so the items no longer stand for them.
 */
function sentSystemPrompt(
	input: OpenAIResponsesSamplingParams["input"],
	built: readonly string[],
): string[] | undefined {
	const texts = (Array.isArray(input) ? input : []).map(developerItemText);
	const found = texts.findIndex(text => text !== undefined && built.includes(text));
	let start = Math.max(found, 0);
	while (start > 0 && texts[start - 1] !== undefined) start--;
	let end = start;
	while (end < texts.length && texts[end] !== undefined) end++;
	const run = texts.slice(start, end).filter((text): text is string => text !== undefined);
	const blocks = run.filter(text => built.includes(text));
	if (blocks.some((text, index) => index > 0 && built.indexOf(text) <= built.indexOf(blocks[index - 1]!))) {
		return undefined;
	}
	if (blocks.length === built.length) return blocks;
	return run.length === built.length ? run : undefined;
}

/**
 * Puts a kept system prompt back as a full request's developer items after a payload hook, once. The hook's copies
 * of the kept blocks, in either form and wherever it left them, are replaced in place; with none left, the leading
 * developer items it edited are; only with neither do the kept items go in front.
 */
function restoreResponsesSystemPrompt(params: OpenAIResponsesSamplingParams, systemPrompt: readonly string[]): void {
	const input = params.input;
	if (params.previous_response_id != null || !Array.isArray(input)) return;
	const kept = systemPrompt.map(content => ({ role: "developer" as const, content }));
	const copies = new Set(
		input.filter(item => {
			const text = developerItemText(item);
			return text !== undefined && systemPrompt.includes(text);
		}),
	);
	if (copies.size === 0) {
		let leading = 0;
		while (leading < input.length && developerItemText(input[leading]!) !== undefined) leading++;
		params.input = [...kept, ...input.slice(leading)];
		return;
	}
	const at = input.findIndex(item => copies.has(item));
	const rest = input.filter(item => !copies.has(item));
	params.input = [...rest.slice(0, at), ...kept, ...rest.slice(at)];
}

/**
 * Takes out the `configuration_update` item a request planned for an effort change (`planAppendOnlyEffort`) and sends
 * the new effort at the request level instead, once the request turned out to keep no prefix. The next request that
 * keeps it places the update at its own position; this one must not leave an earlier item that request lacks. The
 * planned update is the transition `kept` lacks, at the latest position, so it is the request's last such item.
 */
function withoutPlannedEffortUpdate(
	params: OpenAIResponsesSamplingParams,
	planned: OpenAIEffortControlState | undefined,
	kept: OpenAIEffortControlState | undefined,
): void {
	const update = planned?.transitions.find(
		transition => !kept?.transitions.some(sent => sent.index === transition.index),
	);
	const input = params.input;
	if (!update || !Array.isArray(input)) return;
	const at = input.findLastIndex(item => item.type === "configuration_update");
	if (at < 0) return;
	params.input = input.toSpliced(at, 1);
	const reasoning = params.reasoning;
	if (!reasoning || !("effort" in reasoning)) return;
	// Transitions hold wire efforts, planned from this request's own reasoning.
	params.reasoning = { ...reasoning, effort: update.effort as ResponsesStableEffort };
}

/**
 * Whether a 400 refuses the strict schema of a function that kept declarations mark `strict`. Any other refusal
 * leaves them as they are: the schema of an added or unknown function is not theirs to change.
 */
function refusesKeptStrictTool(
	error: unknown,
	captured: CapturedHttpErrorResponse | undefined,
	tools: OpenAITool[] | undefined,
): boolean {
	const status = extractHttpStatusFromError(error) ?? captured?.status;
	if (status !== 400 && !(status === undefined && error instanceof OpenAIResponsesRequestRejection)) return false;
	const message = [error instanceof Error ? error.message : undefined, captured?.bodyText]
		.filter(part => part !== undefined)
		.join("\n");
	const name =
		/\binvalid (?:schema for function|tool parameters schema for(?: function)?)\s+(['"`])([^'"`\r\n]+)\1/i.exec(
			message,
		)?.[2];
	return (
		name !== undefined &&
		tools?.some(tool => tool.type === "function" && tool.strict === true && tool.name === name) === true
	);
}

function withoutResponsesToolStrict(tool: OpenAITool): OpenAITool {
	if (tool.type !== "function" || !("strict" in tool)) return tool;
	const { strict: _strict, ...declaration } = tool;
	// An absent `strict` is what the non-strict wire sends; the SDK type marks the field required.
	const loose = declaration as OpenAITool;
	return loose;
}

/**
 * The declarations of tools added after an append-only conversation's first request, for an `additional_tools`
 * input item: converted like top-level tools, but without `strict` and schema `pattern`s, which hosts that check
 * or adapt tool schemas handle only in the top-level `tools` field.
 */
export function convertResponsesAdditionalTools(
	tools: Tool[],
	model: Model<"openai-responses">,
	emittedTools?: Tool[],
): OpenAITool[] {
	return convertTools(tools, false, model, undefined, emittedTools).map(tool => {
		if (tool.type !== "function") return tool;
		const { strict: _strict, parameters, ...declaration } = tool;
		// An absent `strict` is what the non-strict wire sends; the SDK type marks the field required.
		const loose = { ...declaration, parameters: parameters && stripSchemaPatterns(parameters) } as OpenAITool;
		return loose;
	});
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
					definition: compactGrammarDefinition(tool.customFormat.syntax, tool.customFormat.definition),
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
