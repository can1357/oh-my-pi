/**
 * OpenTelemetry instrumentation for the agent loop.
 *
 * Implements the OpenTelemetry GenAI semantic conventions
 * (https://opentelemetry.io/docs/specs/semconv/gen-ai/) plus `omp.gen_ai.*`
 * extension attributes for run summaries, dashboard summaries, and cost hints
 * that are useful to downstream observability UIs.
 *
 * Span hierarchy emitted by the loop:
 *
 *   invoke_agent {agent.name}         (one per runLoop, gen_ai.operation.name=invoke_agent)
 *   ├── chat {model}                  (one per LLM call, gen_ai.operation.name=chat)
 *   ├── execute_tool {tool.name}      (one per tool call, gen_ai.operation.name=execute_tool)
 *   └── ...
 *
 * The `handoff` operation is emitted via the public {@link recordHandoff}
 * helper for hosts that route work between named agents.
 *
 * Activation is opt-in: callers pass an {@link AgentTelemetryConfig} on
 * `AgentLoopConfig.telemetry`. When unset, every helper short-circuits and
 * the loop performs zero tracer lookups. When set but no OTEL SDK is
 * registered, `@opentelemetry/api` returns a no-op tracer and all calls are
 * cheap pass-throughs.
 */

import {
	type Api,
	type AssistantMessage,
	type Context,
	completeSimple,
	type Message,
	type Model,
	type OneshotRetryOptions,
	retryTransientCompletion,
	type ServiceTier,
	type SimpleStreamOptions,
	type StopReason,
	shouldSendServiceTier,
	type ToolChoice,
	type Usage,
} from "@oh-my-pi/pi-ai";
import { joinTextContent } from "@oh-my-pi/pi-ai/utils/text-content";
import { $otelEnv } from "@oh-my-pi/pi-utils";
import type * as OtelApi from "@opentelemetry/api";
import type {
	Attributes,
	AttributeValue,
	Context as OtelContext,
	Span,
	SpanKind,
	SpanStatusCode,
	Tracer,
} from "@opentelemetry/api";
import type * as OtelCore from "@opentelemetry/core";

// Cached lazy loader: keeps @opentelemetry/api (~190ms of CJS require chains)
// off CLI startup until telemetry is actually enabled or a consumer touches it.
let otelApiCache: typeof OtelApi | undefined;
function otelApi(): typeof OtelApi {
	if (!otelApiCache) otelApiCache = require("@opentelemetry/api") as typeof OtelApi;
	return otelApiCache;
}

// Numeric constants matching @opentelemetry/api's SpanKind and SpanStatusCode enums.
const SPAN_KIND_INTERNAL = 0 as SpanKind;
const SPAN_KIND_CLIENT = 2 as SpanKind;
const SPAN_STATUS_OK = 1 as SpanStatusCode;
const SPAN_STATUS_ERROR = 2 as SpanStatusCode;
import { AgentRunCollector, type AgentRunCoverage, type AgentRunSummary, type ToolStatus } from "./run-collector";
import type { AgentTool } from "./types";

/** Default tracer name. Override via {@link AgentTelemetryConfig.tracerName}. */
export const DEFAULT_TRACER_NAME = "@oh-my-pi/pi-agent-core";

/** Env var matching the OTEL semconv content-capture toggle. */
const CONTENT_CAPTURE_ENV = "OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT";

const MAX_TELEMETRY_ARRAY_ITEMS = 64;
const MAX_TELEMETRY_MESSAGE_COUNT = 16;
const MAX_TELEMETRY_OBJECT_DEPTH = 3;
const MAX_TELEMETRY_OBJECT_KEYS = 12;
const MAX_TELEMETRY_TEXT_CHARS = 240;

/**
 * GenAI semantic-convention attribute keys grouped by operation. Hoisted so
 * call sites stay typo-proof and easy to grep.
 */
export const enum GenAIAttr {
	// Common identifiers
	ProviderName = "gen_ai.provider.name",
	OperationName = "gen_ai.operation.name",
	ConversationId = "gen_ai.conversation.id",
	OutputType = "gen_ai.output.type",
	// Agent identity
	AgentId = "gen_ai.agent.id",
	AgentName = "gen_ai.agent.name",
	AgentDescription = "gen_ai.agent.description",
	// Request shape
	RequestModel = "gen_ai.request.model",
	RequestMaxTokens = "gen_ai.request.max_tokens",
	RequestTemperature = "gen_ai.request.temperature",
	RequestTopP = "gen_ai.request.top_p",
	RequestTopK = "gen_ai.request.top_k",
	RequestFrequencyPenalty = "gen_ai.request.frequency_penalty",
	RequestPresencePenalty = "gen_ai.request.presence_penalty",
	RequestStopSequences = "gen_ai.request.stop_sequences",
	RequestSeed = "gen_ai.request.seed",
	RequestChoiceCount = "gen_ai.request.choice.count",
	RequestStream = "gen_ai.request.stream",
	// Response shape
	ResponseModel = "gen_ai.response.model",
	ResponseId = "gen_ai.response.id",
	ResponseFinishReasons = "gen_ai.response.finish_reasons",
	ResponseTimeToFirstChunk = "gen_ai.response.time_to_first_chunk",
	// Usage
	UsageInputTokens = "gen_ai.usage.input_tokens",
	UsageOutputTokens = "gen_ai.usage.output_tokens",
	UsageCacheReadInputTokens = "gen_ai.usage.cache_read.input_tokens",
	UsageCacheCreationInputTokens = "gen_ai.usage.cache_creation.input_tokens",
	UsageCacheWriteInputTokens = "gen_ai.usage.cache_write.input_tokens",
	UsageReasoningOutputTokens = "gen_ai.usage.reasoning.output_tokens",
	// Tools
	ToolCallId = "gen_ai.tool.call.id",
	ToolName = "gen_ai.tool.name",
	ToolDescription = "gen_ai.tool.description",
	ToolType = "gen_ai.tool.type",
	ToolCallArguments = "gen_ai.tool.call.arguments",
	ToolCallResult = "gen_ai.tool.call.result",
	ToolDefinitions = "gen_ai.tool.definitions",
	// Content capture (opt-in)
	InputMessages = "gen_ai.input.messages",
	OutputMessages = "gen_ai.output.messages",
	SystemInstructions = "gen_ai.system_instructions",
	// Errors
	ErrorType = "error.type",
}

/** OpenAI semantic-convention attribute keys. */
export const enum OpenAIAttr {
	RequestServiceTier = "openai.request.service_tier",
	ResponseServiceTier = "openai.response.service_tier",
}

/** Project extension attributes. Kept out of the reserved `gen_ai.*` namespace. */
export const enum OmpGenAIAttr {
	AgentStepNumber = "omp.gen_ai.agent.step.number",
	AgentOutputDisposition = "omp.gen_ai.agent.output.disposition",
	AgentDeadlineAfterReply = "omp.gen_ai.agent.deadline_after_reply",
	AgentStepCount = "omp.gen_ai.agent.step.count",
	RequestReasoningEffort = "omp.gen_ai.request.reasoning.effort",
	RequestToolChoice = "omp.gen_ai.request.tool.choice",
	RequestAvailableTools = "omp.gen_ai.request.available_tools",
	RequestMessages = "omp.gen_ai.request.messages",
	ResponseText = "omp.gen_ai.response.text",
	ResponseToolCalls = "omp.gen_ai.response.tool_calls",
	ResponseUpstreamProvider = "omp.gen_ai.response.upstream_provider",
	UsageTotalTokens = "omp.gen_ai.usage.total_tokens",
	UsageServerSideTools = "omp.gen_ai.usage.server_tool_requests",
	CostEstimatedUsd = "omp.gen_ai.cost.estimated_usd",
	CostInputUsd = "omp.gen_ai.cost.input_usd",
	CostOutputUsd = "omp.gen_ai.cost.output_usd",
	CostUnavailableReason = "omp.gen_ai.cost.unavailable_reason",
	ToolStatus = "omp.gen_ai.tool.status",
	ToolCallIntent = "omp.gen_ai.tool.call.intent",
	HandoffFromAgentName = "omp.gen_ai.handoff.from_agent.name",
	HandoffFromAgentId = "omp.gen_ai.handoff.from_agent.id",
	HandoffToAgentName = "omp.gen_ai.handoff.to_agent.name",
	HandoffToAgentId = "omp.gen_ai.handoff.to_agent.id",
	// Marks chat spans emitted outside the agent loop (compaction, handoff, branch
	// summary, image inspection, …). Lets dashboards split oneshot cost / latency
	// from main-turn cost without overloading the semconv `gen_ai.operation.name`.
	OneshotKind = "omp.gen_ai.oneshot.kind",
	// Gateway / proxy (LiteLLM, Helicone, Portkey, …) — populated when a known
	// gateway header pattern is detected on the upstream response. The base
	// `gen_ai.provider.name` continues to track the *upstream* provider (e.g.
	// `anthropic`) that the gateway routed to.
	GatewayName = "omp.gen_ai.gateway.name",
	GatewayEndpoint = "omp.gen_ai.gateway.endpoint",
	GatewayCallId = "omp.gen_ai.gateway.call_id",
	GatewayRoutedTo = "omp.gen_ai.gateway.routed_to",
	/** Cloudflare AI Gateway response-cache status (`cf-aig-cache-status`), never prompt-cache. */
	GatewayResponseCacheStatus = "omp.gen_ai.gateway.response_cache.status",
	/** Caller-level reason a judgment ran (`find`, `ttsr`, `judge_batch`, …). */
	JudgmentPurpose = "omp.gen_ai.judgment.purpose",
	/** Questions the caller asked in one judgment request. */
	JudgmentQuestions = "omp.gen_ai.judgment.questions",
	/** Questions answered from the local judgment cache instead of the provider. */
	JudgmentCachedQuestions = "omp.gen_ai.judgment.cached_questions",
}

/** GenAI operation names — values for {@link GenAIAttr.OperationName}. */
export const GenAIOperation = {
	Chat: "chat",
	ExecuteTool: "execute_tool",
	InvokeAgent: "invoke_agent",
	Handoff: "handoff",
	/** Typed judgment over a state (System One or a prompted judge model); a project extension value. */
	Judgment: "judgment",
	GenerateContent: "generate_content",
	TextCompletion: "text_completion",
	CreateAgent: "create_agent",
	Embeddings: "embeddings",
} as const;

export type GenAIOperationName = (typeof GenAIOperation)[keyof typeof GenAIOperation];

/** Identifies which agent span a callback is reporting on. */
export type TelemetrySpanKind = "invoke_agent" | "chat" | "execute_tool" | "handoff" | "judgment";

const OPENINFERENCE_SPAN_KIND: Record<TelemetrySpanKind, string> = {
	invoke_agent: "AGENT",
	chat: "LLM",
	execute_tool: "TOOL",
	handoff: "CHAIN",
	judgment: "EVALUATOR",
};

/**
 * Aggregated usage + cost surface passed to {@link AgentTelemetryConfig.costEstimator}.
 * Mirrors the bucketed shape we already emit as span attributes so the
 * estimator never has to re-derive cache-read vs cache-write breakdowns.
 */
export interface ChatUsageSnapshot {
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly totalTokens: number;
	readonly cachedInputTokens: number | undefined;
	readonly cacheWriteTokens: number | undefined;
	readonly reasoningOutputTokens: number | undefined;
}

/** Context passed to the cost estimator. */
export interface CostEstimatorContext {
	/** OTel provider label (`gen_ai.provider.name`). */
	readonly provider: string;
	/** Provider id before OTel normalization (e.g. `openai-codex` for the `openai` label). */
	readonly providerId: string | undefined;
	/** Model id reported on the response; a provider may report a served model instead of the requested one. */
	readonly model: string;
	/** Requested model id, when the caller knows it. */
	readonly modelId: string | undefined;
	readonly serviceTier: ServiceTier | undefined;
	readonly usage: ChatUsageSnapshot;
	/** Cost the provider already computed for this request; the value persisted with the message. */
	readonly usageCost: Usage["cost"];
}

/**
 * Cost estimator result.
 *   { usd: number }                — cost is known; emitted as omp.gen_ai.cost.estimated_usd
 *   { unavailable: string }        — cost is intentionally unknown; emitted as
 *                                    omp.gen_ai.cost.unavailable_reason
 *   undefined                      — no opinion; nothing emitted
 */
export type CostEstimate =
	| {
			readonly usd: number;
			/** Uncached input cost. Cache read/write costs are reported separately. */
			readonly inputUsd?: number;
			readonly outputUsd?: number;
			readonly cacheReadUsd?: number;
			readonly cacheWriteUsd?: number;
	  }
	| { readonly unavailable: string };

export interface CostDelta {
	readonly conversationId: string | undefined;
	readonly agent: AgentIdentity | undefined;
	readonly stepNumber: number | undefined;
	readonly provider: string;
	readonly model: string;
	readonly serviceTier: ServiceTier | undefined;
	readonly usage: ChatUsageSnapshot;
	readonly costUsd: number | undefined;
	readonly inputUsd: number | undefined;
	readonly outputUsd: number | undefined;
	readonly costUnavailableReason: string | undefined;
}

/**
 * Event fired for every chat step that produced usage, regardless of whether
 * a {@link AgentTelemetryConfig.costEstimator} is configured. Use this to
 * forward token usage to metrics pipelines or dashboards without taking a
 * dependency on the cost estimator path.
 */
export interface ChatUsageEvent {
	readonly span: Span;
	/** Operation that produced the usage: `chat` for model turns, `judgment` for typed judgments. */
	readonly operation: GenAIOperationName;
	readonly agent: AgentIdentity | undefined;
	readonly conversationId: string | undefined;
	readonly stepNumber: number | undefined;
	readonly model: string;
	readonly provider: string | undefined;
	readonly serviceTier: ServiceTier | undefined;
	readonly usage: ChatUsageSnapshot;
	readonly cost: CostEstimate | undefined;
	/** Resolved dynamic attributes for this chat span (from `resolveAttributes`). */
	readonly attributes: Attributes | undefined;
	/**
	 * Response headers captured from the upstream HTTP response, with keys
	 * lowercased (mirrors {@link ProviderResponseMetadata.headers}). `undefined`
	 * when the provider transport did not surface headers (non-HTTP providers,
	 * mocked streams, requests that aborted before headers arrived).
	 *
	 * Use this to reconcile gateway-issued ids (e.g. `x-litellm-call-id`) with
	 * downstream billing / spend dashboards. Known gateway patterns are also
	 * auto-stamped on the chat span as `omp.gen_ai.gateway.*` attributes.
	 */
	readonly headers: Readonly<Record<string, string>> | undefined;
}

export type TelemetryContentCapture = boolean | "none" | "summary" | "full";

export type ResolvedTelemetryContentCapture = "none" | "summary" | "full";

export interface TelemetryContentSerializer {
	readonly requestMessages?: (request: ChatRequestSnapshot) => string | undefined;
	readonly responseText?: (message: AssistantMessage) => string | undefined;
	readonly responseToolCalls?: (message: AssistantMessage) => string | undefined;
	readonly toolCallArguments?: (args: unknown) => string | undefined;
	readonly toolCallResult?: (result: unknown) => string | undefined;
}

/** Identity recorded on every invoke_agent and on emitted handoff spans. */
export interface AgentIdentity {
	readonly id?: string;
	readonly name?: string;
	readonly description?: string;
}

export interface AgentTelemetryWarning {
	readonly code:
		| "resolve_attributes_failed"
		| "content_serializer_failed"
		| "on_cost_delta_failed"
		| "on_chat_usage_failed"
		| "cost_estimator_failed"
		| "on_run_end_failed"
		| "on_span_start_failed"
		| "on_span_end_failed"
		| "normalize_agent_name_failed"
		| "normalize_provider_failed"
		| "on_telemetry_warning_failed";
	readonly message: string;
	readonly error?: unknown;
}

/** Context passed to attribute resolvers and lifecycle hooks. */
export interface TelemetryAttributeContext {
	readonly kind: TelemetrySpanKind;
	readonly model: Model | undefined;
	readonly agent: AgentIdentity | undefined;
	readonly conversationId: string | undefined;
	/** Per-step number on chat spans (0-indexed); undefined on other kinds. */
	readonly stepNumber?: number;
	/** Tool call info on execute_tool spans. */
	readonly toolCallId?: string;
	readonly toolName?: string;
}

/** Context passed to {@link AgentTelemetryConfig.onSpanStart} / `onSpanEnd`. */
export interface TelemetryHookContext extends TelemetryAttributeContext {
	readonly span: Span;
}
/**
 * Opt-in OpenTelemetry configuration accepted by the agent loop.
 *
 * All fields are optional. Passing the empty object `{}` enables
 * instrumentation with sensible defaults. Pass `undefined` (or omit the
 * `telemetry` field entirely) to disable everything — the loop performs zero
 * tracer lookups in that case.
 */
export interface AgentTelemetryConfig {
	/**
	 * Override the tracer instance. When omitted, the loop calls
	 * `trace.getTracer(tracerName ?? DEFAULT_TRACER_NAME)` lazily on first use.
	 */
	readonly tracer?: Tracer;
	/** Override the tracer name passed to `trace.getTracer`. */
	readonly tracerName?: string;
	/** Fallback parent for new traces when there is no valid active span. */
	readonly parentContext?: OtelContext;
	/**
	 * Capture request/response content. `true` preserves the historical full
	 * payload capture; `"summary"` emits bounded dashboard-friendly summaries;
	 * `"full"` emits both summaries and full OTEL message payloads.
	 *
	 * Defaults to the value of the `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT`
	 * env var (`true`/`1`/`yes` => `"full"`, `"summary"` => `"summary"`).
	 */
	readonly captureMessageContent?: TelemetryContentCapture;
	/** Extra attributes merged onto every emitted span. */
	readonly attributes?: Attributes;
	/**
	 * Attribute resolver merged onto every emitted span after static
	 * `attributes` and before span-specific attributes. Use this for ambient
	 * run, tenant, deployment, or request metadata.
	 */
	readonly resolveAttributes?: (ctx: TelemetryAttributeContext) => Attributes | undefined;
	/** Agent identity stamped onto invoke_agent + propagated to children. */
	readonly agent?: AgentIdentity;
	/**
	 * Conversation identifier. When omitted, the loop falls back to
	 * `AgentLoopConfig.sessionId` for the `gen_ai.conversation.id` attribute.
	 */
	readonly conversationId?: string;
	/**
	 * Per-step cost estimator. Synchronous on purpose — runs inside the chat
	 * span's finish path. Return `undefined` to emit no cost attribute.
	 */
	readonly costEstimator?: (input: CostEstimatorContext) => CostEstimate | undefined;
	/** Called after cost estimation for a chat step. */
	readonly onCostDelta?: (delta: CostDelta) => void;
	/**
	 * Fired once per chat step that produced usage, regardless of whether a
	 * {@link costEstimator} is configured. Use this for usage-only metrics
	 * pipelines (token counters, cache-hit ratios) without paying the cost of
	 * estimating dollars per call.
	 *
	 * **Non-fatal.** Synchronous and asynchronous failures are caught, surfaced
	 * via {@link onTelemetryWarning}, and swallowed.
	 */
	readonly onChatUsage?: (event: ChatUsageEvent) => void | Promise<void>;
	/** Override provider labels before they are emitted or passed to cost hooks. */
	readonly normalizeProvider?: (provider: string | undefined) => string | undefined;
	/** Override agent names before they are emitted on spans. */
	readonly normalizeAgentName?: (name: string | undefined) => string | undefined;
	/** Override the default bounded JSON serializers used by summary capture. */
	readonly contentSerializer?: TelemetryContentSerializer;
	/**
	 * Called immediately after a span starts. Use to stamp request-side
	 * context (user id, deployment id, route name) without forking the loop.
	 */
	readonly onSpanStart?: (ctx: TelemetryHookContext) => void;
	/**
	 * Called just before `span.end()`. Use to stamp response-side context
	 * that depends on the final result.
	 */
	readonly onSpanEnd?: (ctx: TelemetryHookContext) => void;
	/**
	 * Fired once per `invoke_agent`, immediately after the run-level summary
	 * is built and aggregate attributes are stamped on the `invoke_agent`
	 * span. Use this to persist, log, or forward the {@link AgentRunSummary} /
	 * {@link AgentRunCoverage} value without parsing OTEL spans.
	 *
	 * **Non-fatal.** Exceptions thrown from this callback are caught, logged
	 * via `console.warn`, and swallowed — a misbehaving telemetry consumer can
	 * NEVER turn a successful agent run into a failed one.
	 */
	readonly onRunEnd?: (summary: AgentRunSummary, coverage: AgentRunCoverage) => void;
	/** Receives non-fatal telemetry callback failures and host-defined warnings. */
	readonly onTelemetryWarning?: (warning: AgentTelemetryWarning) => void;
}

/**
 * Public handle used internally to thread the resolved tracer + config
 * through the loop. Constructed once per `agentLoop` invocation.
 */
export interface AgentTelemetry {
	readonly config: AgentTelemetryConfig;
	readonly tracer: Tracer;
	readonly captureMessageContent: boolean;
	readonly contentCapture: ResolvedTelemetryContentCapture;
	readonly conversationId: string | undefined;
	readonly agent: AgentIdentity | undefined;
	/** Per-invocation event collector. See {@link AgentRunCollector}. */
	readonly collector: AgentRunCollector;
}

/** Lazily resolve the {@link AgentTelemetry} handle. Returns `undefined` when disabled. */
export function resolveTelemetry(
	config: AgentTelemetryConfig | undefined,
	sessionId: string | undefined,
): AgentTelemetry | undefined {
	if (!config) return undefined;
	const tracer = config.tracer ?? otelApi().trace.getTracer(config.tracerName ?? DEFAULT_TRACER_NAME);
	const contentCapture = resolveContentCapture(config.captureMessageContent);
	return {
		config,
		tracer,
		captureMessageContent: contentCapture === "full",
		contentCapture,
		conversationId: config.conversationId ?? sessionId,
		agent: config.agent,
		collector: new AgentRunCollector(),
	};
}

let contentCaptureEnvCache: ResolvedTelemetryContentCapture | undefined;
function readContentCaptureEnv(): ResolvedTelemetryContentCapture {
	if (contentCaptureEnvCache !== undefined) return contentCaptureEnvCache;
	const raw = $otelEnv(CONTENT_CAPTURE_ENV);
	if (!raw) {
		contentCaptureEnvCache = "none";
		return "none";
	}
	const normalized = raw.trim().toLowerCase();
	if (normalized === "summary") {
		contentCaptureEnvCache = "summary";
	} else {
		contentCaptureEnvCache =
			normalized === "true" || normalized === "1" || normalized === "yes" || normalized === "full" ? "full" : "none";
	}
	return contentCaptureEnvCache;
}

function resolveContentCapture(value: TelemetryContentCapture | undefined): ResolvedTelemetryContentCapture {
	const capture = value ?? readContentCaptureEnv();
	if (capture === true || capture === "full") return "full";
	if (capture === "summary") return "summary";
	return "none";
}

/**
 * Prefer the active span, then a configured fallback, then the launcher's W3C
 * context. Inheriting a parent keeps the active context's other values.
 */
export function resolveSpanParentContext(active: OtelContext, fallback: OtelContext | undefined): OtelContext {
	const { createTraceState, trace, isSpanContextValid } = otelApi();
	const activeSpan = trace.getSpanContext(active);
	if (activeSpan && isSpanContextValid(activeSpan)) return active;
	if (!fallback) {
		const traceparent = process.env.TRACEPARENT?.trim();
		if (!traceparent) return active;
		const { parseTraceParent } = require("@opentelemetry/core") as typeof OtelCore;
		const remote = parseTraceParent(traceparent);
		if (!remote) return active;
		remote.isRemote = true;
		const tracestate = process.env.TRACESTATE;
		if (tracestate) remote.traceState = createTraceState(tracestate);
		return trace.setSpanContext(active, remote);
	}
	const fallbackSpan = trace.getSpanContext(fallback);
	const parent =
		fallbackSpan && isSpanContextValid(fallbackSpan) ? trace.setSpanContext(active, fallbackSpan) : active;
	const { isTracingSuppressed, suppressTracing } = require("@opentelemetry/core") as typeof OtelCore;
	return isTracingSuppressed(fallback) ? suppressTracing(parent) : parent;
}

/**
 * Start a span with the standard attribute envelope (provider, operation,
 * conversation, agent identity, user-supplied extras) pre-applied. Returns
 * `undefined` when telemetry is disabled.
 */
function startSpan(
	telemetry: AgentTelemetry | undefined,
	kind: TelemetrySpanKind,
	name: string,
	options: {
		readonly spanKind: SpanKind;
		readonly model?: Model;
		readonly parent?: Span;
		readonly attributes?: Attributes;
		readonly stepNumber?: number;
		readonly toolCallId?: string;
		readonly toolName?: string;
		/** Epoch ms; defaults to now. */
		readonly startTime?: number;
	},
): Span | undefined {
	if (!telemetry) return undefined;
	const attrCtx = buildTelemetryAttributeContext(telemetry, kind, options);
	const attrs: Attributes = { "openinference.span.kind": OPENINFERENCE_SPAN_KIND[kind] };
	const operation = kindToOperation(kind);
	if (operation) attrs[GenAIAttr.OperationName] = operation;
	if (options.model) {
		attrs[GenAIAttr.RequestModel] = options.model.id;
		attrs["llm.model_name"] = options.model.id;
		const provider = normalizeProviderName(telemetry, options.model.provider);
		if (kind === "chat") {
			attrs["llm.request.model_name"] = options.model.id;
			if (provider) attrs["llm.provider"] = provider;
		}
		if (provider) attrs[GenAIAttr.ProviderName] = provider;
	}
	if (telemetry.conversationId) {
		attrs[GenAIAttr.ConversationId] = telemetry.conversationId;
		attrs["session.id"] = telemetry.conversationId;
	}
	if (attrCtx.agent) applyAgentAttributes(attrs, attrCtx.agent);
	if (telemetry.config.attributes) Object.assign(attrs, telemetry.config.attributes);
	const dynamicAttributes = resolveDynamicAttributes(telemetry, attrCtx);
	if (dynamicAttributes) Object.assign(attrs, dynamicAttributes);
	if (options.attributes) Object.assign(attrs, options.attributes);

	const { context, trace } = otelApi();
	const active = context.active();
	const ctx = options.parent
		? trace.setSpan(active, options.parent)
		: resolveSpanParentContext(active, telemetry.config.parentContext);
	const span = telemetry.tracer.startSpan(
		name,
		{ kind: options.spanKind, attributes: attrs, startTime: options.startTime },
		ctx,
	);
	safeOnSpanStart(telemetry, { ...attrCtx, span });
	return span;
}

function buildTelemetryAttributeContext(
	telemetry: AgentTelemetry,
	kind: TelemetrySpanKind,
	options: {
		readonly model?: Model;
		readonly stepNumber?: number;
		readonly toolCallId?: string;
		readonly toolName?: string;
	},
): TelemetryAttributeContext {
	return {
		kind,
		model: options.model,
		agent: normalizedTelemetryAgent(telemetry),
		conversationId: telemetry.conversationId,
		stepNumber: options.stepNumber,
		toolCallId: options.toolCallId,
		toolName: options.toolName,
	};
}

function resolveDynamicAttributes(telemetry: AgentTelemetry, ctx: TelemetryAttributeContext): Attributes | undefined {
	const resolver = telemetry.config.resolveAttributes;
	if (!resolver) return undefined;
	try {
		return resolver(ctx);
	} catch (err) {
		emitTelemetryWarning(telemetry, {
			code: "resolve_attributes_failed",
			message: "resolveAttributes threw; ignoring dynamic telemetry attributes",
			error: err,
		});
		return undefined;
	}
}

function kindToOperation(kind: TelemetrySpanKind): GenAIOperationName | undefined {
	switch (kind) {
		case "invoke_agent":
			return GenAIOperation.InvokeAgent;
		case "chat":
			return GenAIOperation.Chat;
		case "execute_tool":
			return GenAIOperation.ExecuteTool;
		case "handoff":
			return GenAIOperation.Handoff;
		case "judgment":
			return GenAIOperation.Judgment;
	}
}

function applyAgentAttributes(attrs: Attributes, agent: AgentIdentity): void {
	if (agent.id) attrs[GenAIAttr.AgentId] = agent.id;
	if (agent.name) attrs[GenAIAttr.AgentName] = agent.name;
	if (agent.description) attrs[GenAIAttr.AgentDescription] = agent.description;
}

function normalizeProviderName(
	telemetry: AgentTelemetry | undefined,
	provider: string | undefined,
): string | undefined {
	const otelProvider = mapProviderNameToOtel(provider);
	const normalize = telemetry?.config.normalizeProvider;
	if (!normalize) return otelProvider;
	try {
		return normalize(provider) ?? otelProvider;
	} catch (err) {
		emitTelemetryWarning(telemetry, {
			code: "normalize_provider_failed",
			message: "normalizeProvider threw; using the OTEL provider label",
			error: err,
		});
		return otelProvider;
	}
}

function mapProviderNameToOtel(provider: string | undefined): string | undefined {
	switch (provider) {
		case undefined:
		case "":
			return provider;
		case "amazon-bedrock":
			return "aws.bedrock";
		case "google":
			return "gcp.gemini";
		case "google-vertex":
			return "gcp.vertex_ai";
		case "mistral":
			return "mistral_ai";
		case "openai-codex":
			return "openai";
		case "xai":
			return "x_ai";
		default:
			return provider;
	}
}

function normalizeAgentIdentity(telemetry: AgentTelemetry, agent: AgentIdentity): AgentIdentity {
	const normalize = telemetry.config.normalizeAgentName;
	if (!normalize || !agent.name) return agent;
	try {
		const name = normalize(agent.name);
		if (name === agent.name) return agent;
		return {
			...agent,
			name,
		};
	} catch (err) {
		emitTelemetryWarning(telemetry, {
			code: "normalize_agent_name_failed",
			message: "normalizeAgentName threw; using the original agent name",
			error: err,
		});
		return agent;
	}
}

function normalizedTelemetryAgent(telemetry: AgentTelemetry | undefined): AgentIdentity | undefined {
	return telemetry?.agent ? normalizeAgentIdentity(telemetry, telemetry.agent) : undefined;
}

export function recordTelemetryWarning(telemetry: AgentTelemetry | undefined, warning: AgentTelemetryWarning): void {
	emitTelemetryWarning(telemetry, warning);
}

function emitTelemetryWarning(telemetry: AgentTelemetry | undefined, warning: AgentTelemetryWarning): void {
	const hook = telemetry?.config.onTelemetryWarning;
	if (!hook) {
		if (warning.error === undefined) console.warn(`[pi-agent] ${warning.message}`);
		else console.warn(`[pi-agent] ${warning.message}`, warning.error);
		return;
	}
	try {
		hook(warning);
	} catch (err) {
		console.warn("[pi-agent] onTelemetryWarning threw; swallowing:", err);
	}
}

function safeOnSpanStart(telemetry: AgentTelemetry | undefined, ctx: TelemetryHookContext): void {
	const hook = telemetry?.config.onSpanStart;
	if (!hook) return;
	try {
		hook(ctx);
	} catch (err) {
		emitTelemetryWarning(telemetry, {
			code: "on_span_start_failed",
			message: "onSpanStart threw; swallowing telemetry hook failure",
			error: err,
		});
	}
}

function safeOnSpanEnd(telemetry: AgentTelemetry | undefined, ctx: TelemetryHookContext): void {
	const hook = telemetry?.config.onSpanEnd;
	if (!hook) return;
	try {
		hook(ctx);
	} catch (err) {
		emitTelemetryWarning(telemetry, {
			code: "on_span_end_failed",
			message: "onSpanEnd threw; swallowing telemetry hook failure",
			error: err,
		});
	}
}

/**
 * Start the outer `invoke_agent` span that wraps a full `runLoop` invocation.
 * Returns `undefined` when telemetry is disabled.
 */
export function startInvokeAgentSpan(telemetry: AgentTelemetry | undefined, model: Model): Span | undefined {
	const agentName = telemetry?.agent ? normalizeAgentIdentity(telemetry, telemetry.agent).name : undefined;
	const name = agentName ? `invoke_agent ${agentName}` : "invoke_agent";
	return startSpan(telemetry, "invoke_agent", name, { spanKind: SPAN_KIND_INTERNAL, model });
}

/** Capture only the prepared prompt, after the host's outbound content transforms. */
export function applyInvokeAgentInput(
	telemetry: AgentTelemetry,
	span: Span,
	input: Extract<Message, { role: "user" | "developer" }>,
): void {
	const summary = telemetry.contentCapture === "summary";
	if (summary && telemetry.config.contentSerializer?.requestMessages) return;
	const { content } = input;
	if (typeof content === "string" || content.every(part => part.type === "text")) {
		const text = typeof content === "string" ? content : content.map(part => part.text).join("\n");
		setSpanValue(span, "input", summary ? summarizeTelemetryText(text) : text);
	} else {
		const parts = summary ? summarizeTelemetryValue(content) : messageContentToOtelParts(content);
		setSpanValue(span, "input", stringifyJsonAttribute(parts), "application/json");
	}
}

function setSpanValue(
	span: Span,
	direction: "input" | "output",
	value: string | undefined,
	mimeType: "text/plain" | "application/json" = "text/plain",
): void {
	if (value === undefined) return;
	span.setAttribute(`${direction}.value`, value);
	span.setAttribute(`${direction}.mime_type`, mimeType);
}

/** Stamp the final step count on the `invoke_agent` span. */
export function applyInvokeAgentFinish(span: Span | undefined, stepCount: number): void {
	if (!span) return;
	span.setAttribute(OmpGenAIAttr.AgentStepCount, stepCount);
}

/**
 * Start a `chat` span representing one provider call. Parented under the
 * supplied `invoke_agent` span (or whatever is active if none is passed).
 */
export function startChatSpan(
	telemetry: AgentTelemetry | undefined,
	model: Model,
	options: {
		readonly parent?: Span;
		readonly stepNumber: number;
		readonly request: ChatRequestSnapshot;
	},
): Span | undefined {
	const span = startSpan(telemetry, "chat", `chat ${model.id}`, {
		spanKind: SPAN_KIND_CLIENT,
		model,
		parent: options.parent,
		stepNumber: options.stepNumber,
		attributes: buildChatRequestAttributes(options.stepNumber, options.request, model),
	});
	if (span) {
		telemetry?.collector.beginChat(span, {
			stepNumber: options.stepNumber,
			model,
			provider: normalizeProviderName(telemetry, model.provider),
		});
		telemetry?.collector.noteAvailableTools(options.request.tools);
		if (telemetry && span.isRecording() && telemetry.contentCapture !== "none") {
			applyContentCaptureForRequest(telemetry, span, options.request);
		}
	}
	return span;
}

/** Mutable snapshot of every request-side field worth recording. */
export interface ChatRequestSnapshot {
	readonly maxTokens?: number;
	readonly temperature?: number;
	readonly topP?: number;
	readonly topK?: number;
	readonly frequencyPenalty?: number;
	readonly presencePenalty?: number;
	readonly stopSequences?: readonly string[];
	readonly seed?: number;
	readonly serviceTier?: ServiceTier;
	readonly reasoningEffort?: string;
	readonly toolChoice?: ToolChoice;
	readonly tools?: readonly { readonly name: string }[];
	readonly systemPrompt?: string | readonly string[];
	readonly messages?: readonly Message[];
}

function buildChatRequestAttributes(stepNumber: number, request: ChatRequestSnapshot, model: Model): Attributes {
	const attrs: Attributes = {
		[OmpGenAIAttr.AgentStepNumber]: stepNumber,
		[GenAIAttr.OutputType]: "text",
		[GenAIAttr.RequestStream]: true,
	};
	if (request.maxTokens != null) attrs[GenAIAttr.RequestMaxTokens] = request.maxTokens;
	if (request.temperature != null) attrs[GenAIAttr.RequestTemperature] = request.temperature;
	if (request.topP != null) attrs[GenAIAttr.RequestTopP] = request.topP;
	if (request.topK != null) attrs[GenAIAttr.RequestTopK] = request.topK;
	if (request.frequencyPenalty != null) attrs[GenAIAttr.RequestFrequencyPenalty] = request.frequencyPenalty;
	if (request.presencePenalty != null) attrs[GenAIAttr.RequestPresencePenalty] = request.presencePenalty;
	if (request.seed != null) attrs[GenAIAttr.RequestSeed] = request.seed;
	if (request.stopSequences && request.stopSequences.length > 0) {
		attrs[GenAIAttr.RequestStopSequences] = [...request.stopSequences];
	}
	// Record the tier only when it reaches the wire for this model (Codex drops unadvertised tiers).
	if (request.serviceTier && shouldSendServiceTier(request.serviceTier, model)) {
		attrs[OpenAIAttr.RequestServiceTier] = request.serviceTier;
		attrs["gen_ai.request.service_tier"] = request.serviceTier;
	}
	if (request.reasoningEffort) {
		attrs[OmpGenAIAttr.RequestReasoningEffort] = request.reasoningEffort;
		attrs["gen_ai.request.reasoning.level"] = request.reasoningEffort;
	}
	const toolChoice = serializeToolChoice(request.toolChoice);
	if (toolChoice) attrs[OmpGenAIAttr.RequestToolChoice] = toolChoice;
	if (request.tools && request.tools.length > 0) {
		attrs[OmpGenAIAttr.RequestAvailableTools] = request.tools.map(tool => tool.name);
	}
	return attrs;
}

function serializeToolChoice(toolChoice: ToolChoice | undefined): string | undefined {
	if (toolChoice == null) return undefined;
	if (typeof toolChoice === "string") return toolChoice;
	if (typeof toolChoice === "object") {
		// `{ type: "tool", name: "foo" }` shapes used across providers.
		if ("name" in toolChoice && typeof toolChoice.name === "string") return toolChoice.name;
		if ("type" in toolChoice && typeof toolChoice.type === "string") return toolChoice.type;
	}
	return undefined;
}

function applyContentCaptureForRequest(telemetry: AgentTelemetry, span: Span, request: ChatRequestSnapshot): void {
	const requestMessages = serializeRequestMessagesForTelemetry(telemetry, request);
	if (requestMessages) span.setAttribute(OmpGenAIAttr.RequestMessages, requestMessages);
	if (telemetry.contentCapture !== "full") return;
	const systemInstructions = serializeFullSystemInstructionsForTelemetry(request);
	if (systemInstructions) span.setAttribute(GenAIAttr.SystemInstructions, systemInstructions);
	const inputMessages = serializeFullInputMessagesForTelemetry(request);
	if (inputMessages) span.setAttribute(GenAIAttr.InputMessages, inputMessages);
}

function applyContentCaptureForResponse(telemetry: AgentTelemetry, span: Span, message: AssistantMessage): void {
	const responseText = serializeResponseTextForTelemetry(telemetry, message);
	if (responseText) span.setAttribute(OmpGenAIAttr.ResponseText, responseText);
	const responseToolCalls = serializeResponseToolCallsForTelemetry(telemetry, message);
	if (responseToolCalls) span.setAttribute(OmpGenAIAttr.ResponseToolCalls, responseToolCalls);
	if (telemetry.contentCapture === "full") {
		const outputMessages = serializeFullOutputMessagesForTelemetry(message);
		if (outputMessages) span.setAttribute(GenAIAttr.OutputMessages, outputMessages);
	}
}

function normalizeSystemPromptParts(systemPrompt: string | readonly string[] | undefined): readonly string[] {
	if (!systemPrompt) return [];
	return typeof systemPrompt === "string" ? [systemPrompt] : systemPrompt;
}

function serializeRequestMessagesForTelemetry(
	telemetry: AgentTelemetry,
	request: ChatRequestSnapshot,
): string | undefined {
	const serializer = telemetry.config.contentSerializer?.requestMessages;
	if (serializer) return callContentSerializer(telemetry, "requestMessages", () => serializer(request));
	const systemParts = normalizeSystemPromptParts(request.systemPrompt);
	const requestMessages = request.messages ?? [];
	const total = systemParts.length + requestMessages.length;
	if (total === 0) return undefined;
	// Summarize only what survives the message cap; the rest is counted.
	const messages: TelemetryMessageSummary[] = [];
	for (const text of systemParts) {
		if (messages.length === MAX_TELEMETRY_MESSAGE_COUNT) break;
		messages.push({ role: "system", content: summarizeTelemetryValue(text) });
	}
	for (const message of requestMessages) {
		if (messages.length === MAX_TELEMETRY_MESSAGE_COUNT) break;
		messages.push({ role: message.role, content: summarizeTelemetryValue(message.content) });
	}
	if (total > MAX_TELEMETRY_MESSAGE_COUNT) {
		messages.push({
			role: "system",
			content: { kind: "truncated", omittedMessages: total - MAX_TELEMETRY_MESSAGE_COUNT },
		});
	}
	return stringifyJsonAttribute(messages);
}

function serializeResponseTextForTelemetry(telemetry: AgentTelemetry, message: AssistantMessage): string | undefined {
	const serializer = telemetry.config.contentSerializer?.responseText;
	if (serializer) return callContentSerializer(telemetry, "responseText", () => serializer(message));
	const texts: string[] = [];
	for (const part of message.content) {
		if (part.type === "text") texts.push(part.text);
	}
	return texts.length === 0 ? undefined : stringifyJsonAttribute(summarizeTelemetryTexts(texts));
}

function serializeResponseToolCallsForTelemetry(
	telemetry: AgentTelemetry,
	message: AssistantMessage,
): string | undefined {
	const serializer = telemetry.config.contentSerializer?.responseToolCalls;
	if (serializer) return callContentSerializer(telemetry, "responseToolCalls", () => serializer(message));
	const toolCalls: TelemetryToolCallSummary[] = [];
	for (const part of message.content) {
		if (part.type === "toolCall") {
			toolCalls.push({
				input: summarizeTelemetryValue(part.arguments),
				toolCallId: part.id,
				toolName: part.name,
			});
		}
	}
	return toolCalls.length === 0 ? undefined : stringifyJsonAttribute(limitTelemetryToolCalls(toolCalls));
}

interface TelemetryMessageSummary {
	readonly role: string;
	readonly content: unknown;
}

interface TelemetryToolCallSummary {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly input: unknown;
}

type OtelMessagePart =
	| { readonly type: "text"; readonly content: string }
	| { readonly type: "reasoning"; readonly content: string }
	| { readonly type: "blob"; readonly modality: "image"; readonly mime_type: string; readonly content: string }
	| { readonly type: "tool_call"; readonly id?: string; readonly name: string; readonly arguments?: unknown }
	| { readonly type: "tool_call_response"; readonly id?: string; readonly response: unknown }
	| { readonly type: string; readonly [key: string]: unknown };

interface OtelInputMessage {
	readonly role: string;
	readonly parts: readonly OtelMessagePart[];
	readonly name?: string;
}

interface OtelOutputMessage extends OtelInputMessage {
	readonly finish_reason: string;
}

function serializeFullSystemInstructionsForTelemetry(request: ChatRequestSnapshot): string | undefined {
	const systemPrompt = normalizeSystemPromptParts(request.systemPrompt);
	if (systemPrompt.length === 0) return undefined;
	return stringifyJsonAttribute(systemPrompt.map(text => ({ type: "text", content: text }) satisfies OtelMessagePart));
}

function serializeFullInputMessagesForTelemetry(request: ChatRequestSnapshot): string | undefined {
	const messages = request.messages;
	if (!messages || messages.length === 0) return undefined;
	return stringifyJsonAttribute(messages.map(messageToOtelInputMessage));
}

function serializeFullOutputMessagesForTelemetry(message: AssistantMessage): string | undefined {
	return stringifyJsonAttribute([assistantMessageToOtelOutputMessage(message)]);
}

function messageToOtelInputMessage(message: Message): OtelInputMessage {
	switch (message.role) {
		case "assistant":
			return { role: "assistant", parts: messageContentToOtelParts(message.content) };
		case "toolResult":
			return {
				role: "tool",
				name: message.toolName,
				parts: [
					{
						type: "tool_call_response",
						id: message.toolCallId,
						response: {
							content: messageContentToOtelParts(message.content),
							details: message.details,
							is_error: message.isError,
						},
					},
				],
			};
		default:
			return { role: message.role, parts: messageContentToOtelParts(message.content) };
	}
}

function assistantMessageToOtelOutputMessage(message: AssistantMessage): OtelOutputMessage {
	return {
		role: "assistant",
		parts: messageContentToOtelParts(message.content),
		finish_reason: mapStopReason(message.stopReason) ?? message.stopReason ?? "stop",
	};
}

function messageContentToOtelParts(content: Message["content"]): OtelMessagePart[] {
	if (typeof content === "string") return [{ type: "text", content }];
	const parts: OtelMessagePart[] = [];
	for (const part of content) {
		switch (part.type) {
			case "text":
				parts.push({ type: "text", content: part.text });
				break;
			case "image":
				parts.push({ type: "blob", modality: "image", mime_type: part.mimeType, content: part.data });
				break;
			case "thinking":
				parts.push({ type: "reasoning", content: part.thinking });
				break;
			case "redactedThinking":
				parts.push({ type: "reasoning", content: part.data });
				break;
			case "toolCall":
				parts.push({ type: "tool_call", id: part.id, name: part.name, arguments: part.arguments });
				break;
			default:
				break;
		}
	}
	return parts;
}

function callContentSerializer(
	telemetry: AgentTelemetry,
	name: keyof TelemetryContentSerializer,
	serialize: () => string | undefined,
): string | undefined {
	try {
		return serialize();
	} catch (err) {
		emitTelemetryWarning(telemetry, {
			code: "content_serializer_failed",
			message: `${name} content serializer threw; omitting telemetry content`,
			error: err,
		});
		return undefined;
	}
}

function limitTelemetryToolCalls(toolCalls: readonly TelemetryToolCallSummary[]): TelemetryToolCallSummary[] {
	const limited = toolCalls.slice(0, MAX_TELEMETRY_ARRAY_ITEMS);
	if (toolCalls.length > MAX_TELEMETRY_ARRAY_ITEMS) {
		limited.push({
			toolCallId: "[truncated]",
			toolName: "[truncated]",
			input: { kind: "truncated", omittedToolCalls: toolCalls.length - MAX_TELEMETRY_ARRAY_ITEMS },
		});
	}
	return limited;
}

function summarizeTelemetryTexts(texts: readonly string[]): string[] {
	const summarized = texts.slice(0, MAX_TELEMETRY_ARRAY_ITEMS).map(text => summarizeTelemetryText(text));
	if (texts.length > MAX_TELEMETRY_ARRAY_ITEMS) {
		summarized.push(`[${texts.length - MAX_TELEMETRY_ARRAY_ITEMS} additional text entries omitted]`);
	}
	return summarized;
}

function summarizeTelemetryText(text: string): string {
	if (text.length <= MAX_TELEMETRY_TEXT_CHARS) return text;
	return `${text.slice(0, MAX_TELEMETRY_TEXT_CHARS)} [${text.length - MAX_TELEMETRY_TEXT_CHARS} chars omitted]`;
}

function summarizeTelemetryValue(value: unknown, depth = 0, seen?: Set<object>): unknown {
	if (typeof value === "string") return summarizeTelemetryText(value);
	if (typeof value === "number" || typeof value === "boolean" || value == null) return value;
	if (typeof value === "bigint") return value.toString();
	if (typeof value === "function") return "[Function]";
	if (value instanceof Error) {
		return { name: value.name, message: summarizeTelemetryText(value.message) };
	}
	if (Array.isArray(value)) {
		// Cap array recursion at the same depth as plain-object recursion so
		// pathological nested-array shapes (or arrays containing themselves)
		// cannot blow the stack via `summarizeTelemetryValue`.
		if (depth >= MAX_TELEMETRY_OBJECT_DEPTH) {
			return { kind: "array", length: value.length };
		}
		const ancestors = seen ?? new Set<object>();
		if (ancestors.has(value)) return "[Circular]";
		ancestors.add(value);
		const items = value
			.slice(0, MAX_TELEMETRY_ARRAY_ITEMS)
			.map(item => summarizeTelemetryValue(item, depth + 1, ancestors));
		if (value.length > MAX_TELEMETRY_ARRAY_ITEMS) {
			items.push({ kind: "truncated", omittedItems: value.length - MAX_TELEMETRY_ARRAY_ITEMS });
		}
		ancestors.delete(value);
		return items;
	}
	if (!isPlainTelemetryRecord(value)) return String(value);
	const ancestors = seen ?? new Set<object>();
	if (ancestors.has(value)) return "[Circular]";
	const entries = Object.entries(value);
	if (depth >= MAX_TELEMETRY_OBJECT_DEPTH) {
		return summarizeTelemetryObjectKeys(entries);
	}
	ancestors.add(value);
	const summary: Record<string, unknown> = {};
	for (const [key, item] of entries.slice(0, MAX_TELEMETRY_OBJECT_KEYS)) {
		summary[key] = summarizeTelemetryValue(item, depth + 1, ancestors);
	}
	if (entries.length > MAX_TELEMETRY_OBJECT_KEYS) {
		summary.telemetrySummary = { omittedKeys: entries.length - MAX_TELEMETRY_OBJECT_KEYS };
	}
	ancestors.delete(value);
	return summary;
}

function summarizeTelemetryObjectKeys(entries: readonly (readonly [string, unknown])[]): Record<string, unknown> {
	const keys = entries.slice(0, MAX_TELEMETRY_OBJECT_KEYS).map(([key]) => key);
	return entries.length > MAX_TELEMETRY_OBJECT_KEYS
		? { kind: "object", keys, telemetrySummary: { omittedKeys: entries.length - MAX_TELEMETRY_OBJECT_KEYS } }
		: { kind: "object", keys };
}

function isPlainTelemetryRecord(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function stringifyJsonAttribute(value: unknown): string | undefined {
	try {
		return JSON.stringify(value);
	} catch {
		return undefined;
	}
}

function serializeToolCallArgumentsForTelemetry(telemetry: AgentTelemetry, args: unknown): string | undefined {
	const serializer = telemetry.config.contentSerializer?.toolCallArguments;
	if (serializer) return callContentSerializer(telemetry, "toolCallArguments", () => serializer(args));
	return stringifyJsonAttribute(telemetry.contentCapture === "full" ? args : summarizeTelemetryValue(args));
}

function serializeToolCallResultForTelemetry(telemetry: AgentTelemetry, result: unknown): string | undefined {
	const serializer = telemetry.config.contentSerializer?.toolCallResult;
	if (serializer) return callContentSerializer(telemetry, "toolCallResult", () => serializer(result));
	return stringifyJsonAttribute(telemetry.contentCapture === "full" ? result : summarizeTelemetryValue(result));
}

/**
 * Stamp the final response onto a chat span, fire the cost estimator hook,
 * and end the span. No-op when `span` is undefined.
 */
export async function finishChatSpan(
	telemetry: AgentTelemetry | undefined,
	span: Span | undefined,
	message: AssistantMessage,
	options: {
		readonly stepNumber: number;
		/** Requested model id; `message.model` may name a served fallback model instead. */
		readonly modelId?: string;
		readonly serviceTier?: ServiceTier;
		readonly responseHeaders?: Readonly<Record<string, string>>;
		readonly baseUrl?: string;
	},
): Promise<void> {
	if (!span) return;
	applyChatResponseAttributes(span, message, options.modelId);
	applyUsageAttributes(span, message.usage);
	applyGatewayAttributes(span, options.responseHeaders, options.baseUrl);
	const cost = applyCostEstimate(telemetry, span, message, options.serviceTier, options.stepNumber, options.modelId);
	if (telemetry) {
		await emitChatUsage(telemetry, span, {
			operation: GenAIOperation.Chat,
			model: message.model,
			provider: message.provider,
			serviceTier: options.serviceTier,
			stepNumber: options.stepNumber,
			usage: message.usage,
			cost,
			headers: options.responseHeaders,
		}).catch(err => {
			emitTelemetryWarning(telemetry, {
				code: "on_chat_usage_failed",
				message: "onChatUsage rejected; swallowing telemetry callback failure",
				error: err,
			});
		});
	}
	const errorType = message.stopReason === "error" && message.errorStatus ? String(message.errorStatus) : undefined;
	applyTerminalStatus(span, message.stopReason, message.errorMessage, errorType);
	if (telemetry && span.isRecording() && telemetry.contentCapture !== "none") {
		applyContentCaptureForResponse(telemetry, span, message);
	}
	safeOnSpanEnd(telemetry, {
		span,
		kind: "chat",
		model: undefined,
		agent: normalizedTelemetryAgent(telemetry),
		conversationId: telemetry?.conversationId,
		stepNumber: options.stepNumber,
	});
	telemetry?.collector.endChat(span, message, cost);
	span.end();
}

/**
 * Record a chat that failed before producing a final `AssistantMessage`
 * (e.g. the provider stream threw mid-iteration). Mirrors `finishChatSpan`'s
 * span-end side effects and pushes a failed `ChatRecord` to the collector so
 * the run summary still reflects the failed step.
 */
export function failChatSpan(
	telemetry: AgentTelemetry | undefined,
	span: Span | undefined,
	options: {
		readonly errorObject: unknown;
		readonly errorType?: string;
		readonly responseHeaders?: Readonly<Record<string, string>>;
		readonly baseUrl?: string;
	},
): void {
	if (!span) return;
	applyGatewayAttributes(span, options.responseHeaders, options.baseUrl);
	const err = options.errorObject;
	if (err instanceof Error) {
		span.recordException(err);
		span.setAttribute(GenAIAttr.ErrorType, options.errorType ?? err.name ?? "Error");
		span.setStatus({ code: SPAN_STATUS_ERROR, message: err.message });
	} else {
		span.setAttribute(GenAIAttr.ErrorType, options.errorType ?? "Error");
		span.setStatus({ code: SPAN_STATUS_ERROR, message: String(err) });
	}
	telemetry?.collector.failChat(span, {
		errorType: options.errorType ?? (err instanceof Error ? err.name || "Error" : "Error"),
	});
	span.end();
}

function applyChatResponseAttributes(span: Span, message: AssistantMessage, requestedModelId?: string): void {
	// A provider that promoted `model` to a served fallback has named the serving model;
	// `upstreamModel` can still hold the declined primary's signed id.
	const promoted = requestedModelId !== undefined && message.model !== requestedModelId;
	const responseModel = promoted ? message.model : (message.upstreamModel ?? message.model);
	span.setAttribute(GenAIAttr.ResponseModel, responseModel);
	span.setAttribute("llm.model_name", responseModel);
	span.setAttribute("llm.response.model_name", responseModel);
	if (message.responseId) span.setAttribute(GenAIAttr.ResponseId, message.responseId);
	if (message.upstreamProvider) {
		span.setAttribute(OmpGenAIAttr.ResponseUpstreamProvider, message.upstreamProvider);
	}
	if (message.ttft != null) span.setAttribute(GenAIAttr.ResponseTimeToFirstChunk, message.ttft / 1000);
	const finishReason = mapStopReason(message.stopReason);
	if (finishReason) span.setAttribute(GenAIAttr.ResponseFinishReasons, [finishReason]);
}

function applyUsageAttributes(span: Span, usage: Usage | undefined): void {
	if (!usage) return;
	const cacheReadTokens = usage.cacheRead ?? 0;
	const cacheCreationTokens = usage.cacheWrite ?? 0;
	const inputTokens = (usage.input ?? 0) + cacheReadTokens + cacheCreationTokens;
	const outputTokens = usage.output ?? 0;
	span.setAttribute(GenAIAttr.UsageInputTokens, inputTokens);
	span.setAttribute(GenAIAttr.UsageOutputTokens, outputTokens);
	span.setAttribute("llm.token_count.prompt", inputTokens);
	span.setAttribute("llm.token_count.completion", outputTokens);
	const total = usage.totalTokens ?? inputTokens + outputTokens;
	span.setAttribute(OmpGenAIAttr.UsageTotalTokens, total);
	span.setAttribute("llm.token_count.total", total);
	if (usage.cacheRead != null) {
		span.setAttribute(GenAIAttr.UsageCacheReadInputTokens, usage.cacheRead);
		span.setAttribute("llm.token_count.prompt_details.cache_read", usage.cacheRead);
	}
	if (usage.cacheWrite != null) {
		span.setAttribute(GenAIAttr.UsageCacheCreationInputTokens, usage.cacheWrite);
		span.setAttribute(GenAIAttr.UsageCacheWriteInputTokens, usage.cacheWrite);
		span.setAttribute("llm.token_count.prompt_details.cache_write", usage.cacheWrite);
	}
	if (usage.reasoningTokens != null) {
		span.setAttribute(GenAIAttr.UsageReasoningOutputTokens, usage.reasoningTokens);
		span.setAttribute("llm.token_count.completion_details.reasoning", usage.reasoningTokens);
	}
	if (usage.server) {
		const sums = (usage.server.webSearch ?? 0) + (usage.server.webFetch ?? 0);
		if (sums > 0) span.setAttribute(OmpGenAIAttr.UsageServerSideTools, sums);
	}
}

/**
 * Result of {@link detectGatewayFromHeaders}. `callId` and `routedTo` are
 * populated only when the gateway surfaces them; consumers should treat
 * `undefined` as "unknown for this gateway" rather than "no value".
 */
export interface GatewayHeaderDetection {
	readonly name: string;
	readonly callId: string | undefined;
	readonly routedTo: string | undefined;
}

/**
 * Identify a known LLM gateway / proxy from response headers (LiteLLM,
 * Helicone, Portkey). Returns `undefined` when no recognizable pattern is
 * present so direct-API traffic stays unaffected.
 *
 * Header keys are matched case-insensitively against the lowercased map that
 * {@link ProviderResponseMetadata.headers} produces.
 */
export function detectGatewayFromHeaders(
	headers: Readonly<Record<string, string>> | undefined,
): GatewayHeaderDetection | undefined {
	if (!headers) return undefined;
	const litellmCallId = headers["x-litellm-call-id"];
	if (litellmCallId) {
		return {
			name: "litellm",
			callId: litellmCallId,
			routedTo: headers["x-litellm-model-id"] ?? headers["x-litellm-model-group"],
		};
	}
	const heliconeId = headers["helicone-id"];
	if (heliconeId) {
		return { name: "helicone", callId: heliconeId, routedTo: headers["helicone-target-provider"] };
	}
	const portkeyId = headers["x-portkey-trace-id"] ?? headers["x-portkey-request-id"];
	if (portkeyId) {
		return {
			name: "portkey",
			callId: portkeyId,
			routedTo: headers["x-portkey-llm-provider"] ?? headers["x-portkey-provider"],
		};
	}
	const openRouterGenerationId = headers["x-generation-id"];
	if (openRouterGenerationId?.startsWith("gen-")) {
		// OpenRouter does not surface the upstream provider in response headers
		// (only the body's `provider` field carries it), so `routedTo` is left
		// undefined here. The `gen-` prefix on `x-generation-id` is OpenRouter-
		// specific and disambiguates from other proxies that also expose a
		// `x-generation-id` header.
		return { name: "openrouter", callId: openRouterGenerationId, routedTo: undefined };
	}
	return undefined;
}

/**
 * Bounded Cloudflare AI Gateway response-cache statuses emitted on
 * {@link OmpGenAIAttr.GatewayResponseCacheStatus}. Distinct from provider
 * prompt-cache token counters (`gen_ai.usage.cache_*`).
 *
 * Cloudflare documents `HIT` / `MISS` on `cf-aig-cache-status`; `bypass` covers
 * skip-cache / CDN-aligned BYPASS values. Any other present value is `unknown`.
 */
export type GatewayResponseCacheStatus = "hit" | "miss" | "bypass" | "unknown";

/**
 * Classify Cloudflare AI Gateway `cf-aig-cache-status` into a bounded
 * response-cache status. Returns `undefined` when the allow-listed header is
 * absent so non-Cloudflare traffic stays unaffected. Does not read TTL,
 * skip-cache, custom-key, or other Cloudflare headers.
 */
export function classifyGatewayResponseCacheStatus(
	headers: Readonly<Record<string, string>> | undefined,
): GatewayResponseCacheStatus | undefined {
	if (!headers) return undefined;
	const raw = headers["cf-aig-cache-status"];
	if (raw == null) return undefined;
	switch (raw.trim().toLowerCase()) {
		case "hit":
			return "hit";
		case "miss":
			return "miss";
		case "bypass":
			return "bypass";
		default:
			return "unknown";
	}
}

function applyGatewayAttributes(
	span: Span,
	headers: Readonly<Record<string, string>> | undefined,
	baseUrl: string | undefined,
): void {
	const gateway = detectGatewayFromHeaders(headers);
	if (gateway) {
		span.setAttribute(OmpGenAIAttr.GatewayName, gateway.name);
		if (baseUrl) span.setAttribute(OmpGenAIAttr.GatewayEndpoint, baseUrl);
		if (gateway.callId) span.setAttribute(OmpGenAIAttr.GatewayCallId, gateway.callId);
		if (gateway.routedTo) span.setAttribute(OmpGenAIAttr.GatewayRoutedTo, gateway.routedTo);
	}
	const responseCacheStatus = classifyGatewayResponseCacheStatus(headers);
	if (responseCacheStatus) {
		span.setAttribute(OmpGenAIAttr.GatewayResponseCacheStatus, responseCacheStatus);
	}
}

function applyCostEstimate(
	telemetry: AgentTelemetry | undefined,
	span: Span,
	message: AssistantMessage,
	serviceTier: ServiceTier | undefined,
	stepNumber: number | undefined,
	modelId: string | undefined,
): CostEstimate | undefined {
	if (!telemetry) return;
	return applyCostEstimateForUsage(telemetry, span, {
		model: message.model,
		modelId,
		provider: message.provider,
		serviceTier,
		stepNumber,
		usage: message.usage,
	});
}

function applyCostEstimateForUsage(
	telemetry: AgentTelemetry,
	span: Span,
	input: {
		readonly model: string;
		readonly modelId: string | undefined;
		readonly provider: string | undefined;
		readonly serviceTier: ServiceTier | undefined;
		readonly stepNumber: number | undefined;
		readonly usage: Usage | undefined;
	},
): CostEstimate | undefined {
	const estimator = telemetry.config.costEstimator;
	if (!estimator || !input.usage) return;
	const provider = normalizeProviderName(telemetry, input.provider);
	if (!provider) return;
	const usage = buildUsageSnapshot(input.usage);
	let result: CostEstimate | undefined;
	try {
		result = estimator({
			provider,
			providerId: input.provider,
			model: input.model,
			modelId: input.modelId,
			serviceTier: input.serviceTier,
			usage,
			usageCost: input.usage.cost,
		});
	} catch (err) {
		emitTelemetryWarning(telemetry, {
			code: "cost_estimator_failed",
			message: "costEstimator threw; omitting cost telemetry",
			error: err,
		});
		return;
	}
	if (!result) return;

	const estimate = "usd" in result ? result : undefined;
	const unavailable = "unavailable" in result ? result.unavailable : undefined;
	if (estimate) {
		span.setAttribute(OmpGenAIAttr.CostEstimatedUsd, estimate.usd);
		if (estimate.inputUsd !== undefined) span.setAttribute(OmpGenAIAttr.CostInputUsd, estimate.inputUsd);
		if (estimate.outputUsd !== undefined) span.setAttribute(OmpGenAIAttr.CostOutputUsd, estimate.outputUsd);
		applyOpenInferenceCost(span, estimate);
	} else if (unavailable !== undefined) {
		span.setAttribute(OmpGenAIAttr.CostUnavailableReason, unavailable);
	}
	emitCostDelta(telemetry, {
		agent: normalizedTelemetryAgent(telemetry),
		conversationId: telemetry.conversationId,
		costUsd: estimate?.usd,
		costUnavailableReason: unavailable,
		inputUsd: estimate?.inputUsd,
		model: input.model,
		outputUsd: estimate?.outputUsd,
		provider,
		serviceTier: input.serviceTier,
		stepNumber: input.stepNumber,
		usage,
	});
	return result;
}

function applyOpenInferenceCost(span: Span, cost: Extract<CostEstimate, { usd: number }>): void {
	const { usd, inputUsd, outputUsd, cacheReadUsd, cacheWriteUsd } = cost;
	span.setAttribute("llm.cost.total", usd);
	if (inputUsd !== undefined) {
		span.setAttribute("llm.cost.prompt", inputUsd + (cacheReadUsd ?? 0) + (cacheWriteUsd ?? 0));
	}
	if (outputUsd !== undefined) span.setAttribute("llm.cost.completion", outputUsd);
	if (cacheReadUsd !== undefined) span.setAttribute("llm.cost.prompt_details.cache_read", cacheReadUsd);
	if (cacheWriteUsd !== undefined) span.setAttribute("llm.cost.prompt_details.cache_write", cacheWriteUsd);
}

function buildUsageSnapshot(usage: Usage): ChatUsageSnapshot {
	return {
		inputTokens: (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0),
		outputTokens: usage.output ?? 0,
		totalTokens:
			usage.totalTokens ??
			(usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0) + (usage.output ?? 0),
		cachedInputTokens: usage.cacheRead,
		cacheWriteTokens: usage.cacheWrite,
		reasoningOutputTokens: usage.reasoningTokens,
	};
}

function emitCostDelta(telemetry: AgentTelemetry, delta: CostDelta): void {
	const hook = telemetry.config.onCostDelta;
	if (!hook) return;
	try {
		hook(delta);
	} catch (err) {
		emitTelemetryWarning(telemetry, {
			code: "on_cost_delta_failed",
			message: "onCostDelta threw; swallowing telemetry callback failure",
			error: err,
		});
	}
}

async function emitChatUsage(
	telemetry: AgentTelemetry,
	span: Span,
	input: {
		readonly operation: GenAIOperationName;
		readonly model: string;
		readonly provider: string | undefined;
		readonly serviceTier: ServiceTier | undefined;
		readonly stepNumber: number | undefined;
		readonly usage: Usage | undefined;
		readonly cost: CostEstimate | undefined;
		readonly headers: Readonly<Record<string, string>> | undefined;
	},
): Promise<void> {
	const hook = telemetry.config.onChatUsage;
	if (!hook || !input.usage) return;
	const event: ChatUsageEvent = {
		span,
		operation: input.operation,
		agent: normalizedTelemetryAgent(telemetry),
		conversationId: telemetry.conversationId,
		stepNumber: input.stepNumber,
		model: input.model,
		provider: normalizeProviderName(telemetry, input.provider),
		serviceTier: input.serviceTier,
		usage: buildUsageSnapshot(input.usage),
		cost: input.cost,
		attributes: resolveDynamicAttributes(
			telemetry,
			buildTelemetryAttributeContext(telemetry, input.operation === GenAIOperation.Judgment ? "judgment" : "chat", {
				stepNumber: input.stepNumber,
			}),
		),
		headers: input.headers,
	};
	try {
		await hook(event);
	} catch (err) {
		emitTelemetryWarning(telemetry, {
			code: "on_chat_usage_failed",
			message: "onChatUsage threw; swallowing telemetry callback failure",
			error: err,
		});
	}
}

function mapStopReason(reason: StopReason | undefined): string | undefined {
	switch (reason) {
		case "stop":
			return "stop";
		case "length":
			return "length";
		case "toolUse":
			return "tool_calls";
		case "error":
			return "error";
		case "aborted":
			return "interrupted";
		default:
			return undefined;
	}
}

function applyTerminalStatus(
	span: Span,
	stopReason: StopReason | undefined,
	errorMessage: string | undefined,
	errorType?: string,
): void {
	if (stopReason === "error" || stopReason === "aborted") {
		span.setAttribute(GenAIAttr.ErrorType, errorType ?? stopReason);
		span.setStatus({ code: SPAN_STATUS_ERROR, message: errorMessage ?? stopReason });
	} else {
		span.setStatus({ code: SPAN_STATUS_OK });
	}
}

export interface ManualChatToolCallTelemetry {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly input?: unknown;
}

export interface ManualChatTelemetryOptions {
	readonly span?: Span;
	readonly parent?: Span;
	readonly model: Model;
	readonly usage?: Usage;
	readonly finishReason?: StopReason;
	readonly serviceTier?: ServiceTier;
	readonly stepNumber?: number;
	readonly responseId?: string;
	readonly responseModel?: string;
	readonly responseText?: string;
	readonly responseToolCalls?: readonly ManualChatToolCallTelemetry[];
	readonly attributes?: Attributes;
	readonly responseHeaders?: Readonly<Record<string, string>>;
	readonly endSpan?: boolean;
}

export async function recordManualChatTelemetry(
	telemetry: AgentTelemetry | undefined,
	options: ManualChatTelemetryOptions,
): Promise<Span | undefined> {
	const span =
		options.span ??
		startSpan(telemetry, "chat", `chat ${options.model.id}`, {
			spanKind: SPAN_KIND_CLIENT,
			model: options.model,
			parent: options.parent,
			stepNumber: options.stepNumber,
			attributes: options.attributes,
		});
	if (!span) return undefined;
	if (options.span && options.attributes) span.setAttributes(options.attributes);
	if (options.stepNumber != null) span.setAttribute(OmpGenAIAttr.AgentStepNumber, options.stepNumber);
	span.setAttribute(GenAIAttr.ResponseModel, options.responseModel ?? options.model.name);
	if (options.responseId) span.setAttribute(GenAIAttr.ResponseId, options.responseId);
	const finishReason = mapStopReason(options.finishReason);
	if (finishReason) span.setAttribute(GenAIAttr.ResponseFinishReasons, [finishReason]);
	applyUsageAttributes(span, options.usage);
	applyGatewayAttributes(span, options.responseHeaders, options.model.baseUrl);
	if (telemetry) {
		const cost = applyCostEstimateForUsage(telemetry, span, {
			model: options.responseModel ?? options.model.id,
			modelId: options.model.id,
			provider: options.model.provider,
			serviceTier: options.serviceTier,
			stepNumber: options.stepNumber,
			usage: options.usage,
		});
		await emitChatUsage(telemetry, span, {
			operation: GenAIOperation.Chat,
			model: options.responseModel ?? options.model.id,
			provider: options.model.provider,
			serviceTier: options.serviceTier,
			stepNumber: options.stepNumber,
			usage: options.usage,
			cost,
			headers: options.responseHeaders,
		}).catch(err => {
			emitTelemetryWarning(telemetry, {
				code: "on_chat_usage_failed",
				message: "onChatUsage rejected; swallowing telemetry callback failure",
				error: err,
			});
		});
	}
	if (telemetry && telemetry.contentCapture !== "none" && options.responseText) {
		const responseText = stringifyJsonAttribute(summarizeTelemetryTexts([options.responseText]));
		if (responseText) span.setAttribute(OmpGenAIAttr.ResponseText, responseText);
	}
	if (telemetry && telemetry.contentCapture !== "none" && options.responseToolCalls?.length) {
		const calls = options.responseToolCalls.map(call => ({
			toolCallId: call.toolCallId,
			toolName: call.toolName,
			input: summarizeTelemetryValue(call.input),
		}));
		const responseToolCalls = stringifyJsonAttribute(limitTelemetryToolCalls(calls));
		if (responseToolCalls) span.setAttribute(OmpGenAIAttr.ResponseToolCalls, responseToolCalls);
	}
	applyTerminalStatus(span, options.finishReason, undefined);
	if (options.endSpan ?? options.span === undefined) span.end();
	return span;
}

/**
 * One judgment attempt reported to {@link recordJudgmentTelemetry}: a billed
 * System One request, one prompted-model attempt, or a request answered
 * entirely from the local judgment cache.
 */
export interface JudgmentTelemetryOptions {
	readonly provider: string;
	/** Requested model id. */
	readonly model: string;
	/** Model that answered, when the provider resolves an alias (`jev-latest` → `jev-1.14.0`). */
	readonly responseModel?: string;
	/** Caller-level reason the judgment ran; stamped as {@link OmpGenAIAttr.JudgmentPurpose}. */
	readonly purpose: string;
	/** Priced usage of this attempt — the same amount the session ledger bills. */
	readonly usage: Usage;
	readonly stopReason: StopReason;
	readonly errorMessage?: string;
	/** Epoch ms the attempt started. */
	readonly startTime: number;
	/** Questions in the request; omitted for prompted backends, which report per completion attempt. */
	readonly questions?: number;
	/** Questions answered from the local cache rather than the provider. */
	readonly cachedQuestions?: number;
}

/**
 * Emit one `judgment` span per judgment attempt and forward any billed usage
 * to `onCostDelta` / `onChatUsage` with `operation: "judgment"`. Cost is the
 * attempt's own priced usage rather than {@link AgentTelemetryConfig.costEstimator},
 * so spans, metrics, and the session ledger agree on every judgment dollar.
 * Attempts that billed nothing (cache hits, pre-response failures) keep their
 * span but fire no usage hooks. No-op when telemetry is disabled.
 */
export async function recordJudgmentTelemetry(
	telemetry: AgentTelemetry | undefined,
	options: JudgmentTelemetryOptions,
): Promise<void> {
	if (!telemetry) return;
	const attributes: Attributes = {
		[GenAIAttr.RequestModel]: options.model,
		[OmpGenAIAttr.JudgmentPurpose]: options.purpose,
	};
	const provider = normalizeProviderName(telemetry, options.provider);
	if (provider) attributes[GenAIAttr.ProviderName] = provider;
	if (options.questions !== undefined) attributes[OmpGenAIAttr.JudgmentQuestions] = options.questions;
	if (options.cachedQuestions !== undefined) {
		attributes[OmpGenAIAttr.JudgmentCachedQuestions] = options.cachedQuestions;
	}
	const span = startSpan(telemetry, "judgment", `judgment ${options.model}`, {
		spanKind: SPAN_KIND_CLIENT,
		attributes,
		startTime: options.startTime,
	});
	if (!span) return;
	const model = options.responseModel ?? options.model;
	span.setAttribute(GenAIAttr.ResponseModel, model);
	const finishReason = mapStopReason(options.stopReason);
	if (finishReason) span.setAttribute(GenAIAttr.ResponseFinishReasons, [finishReason]);
	applyUsageAttributes(span, options.usage);
	const { cost } = options.usage;
	span.setAttribute(OmpGenAIAttr.CostEstimatedUsd, cost.total);
	span.setAttribute(OmpGenAIAttr.CostInputUsd, cost.input);
	span.setAttribute(OmpGenAIAttr.CostOutputUsd, cost.output);
	const estimate = {
		usd: cost.total,
		inputUsd: cost.input,
		outputUsd: cost.output,
		cacheReadUsd: cost.cacheRead,
		cacheWriteUsd: cost.cacheWrite,
	};
	applyOpenInferenceCost(span, estimate);
	if (options.usage.totalTokens > 0 || cost.total > 0) {
		emitCostDelta(telemetry, {
			agent: normalizedTelemetryAgent(telemetry),
			conversationId: telemetry.conversationId,
			stepNumber: undefined,
			provider: provider ?? options.provider,
			model,
			serviceTier: undefined,
			usage: buildUsageSnapshot(options.usage),
			costUsd: cost.total,
			inputUsd: cost.input,
			outputUsd: cost.output,
			costUnavailableReason: undefined,
		});
		await emitChatUsage(telemetry, span, {
			operation: GenAIOperation.Judgment,
			model,
			provider: options.provider,
			serviceTier: undefined,
			stepNumber: undefined,
			usage: options.usage,
			cost: estimate,
			headers: undefined,
		});
	}
	applyTerminalStatus(span, options.stopReason, options.errorMessage);
	safeOnSpanEnd(telemetry, { ...buildTelemetryAttributeContext(telemetry, "judgment", {}), span });
	span.end();
}

/**
 * Options accepted by {@link instrumentedCompleteSimple}. Mirrors the
 * `streamAssistantResponse` chat-span lifecycle for oneshot LLM calls
 * (compaction summaries, handoff document, branch summary, image_question).
 */
export interface InstrumentedChatSpanOptions {
	readonly telemetry: AgentTelemetry | undefined;
	/** Optional explicit parent span. Defaults to `context.active()`. */
	readonly parent?: Span;
	/** Step index recorded on the span; defaults to `-1` for non-loop calls. */
	readonly stepNumber?: number;
	/**
	 * Tag stamped onto `omp.gen_ai.oneshot.kind`. Values used by the agent:
	 * `compaction_summary`, `compaction_short_summary`, `compaction_turn_prefix`,
	 * `handoff`, `branch_summary`, `image_question`, `skill_description`. Free-form
	 * to allow callers outside this package to add new kinds without bumping the helper.
	 */
	readonly oneshotKind?: string;
	/** Extra span attributes applied verbatim. */
	readonly attributes?: Attributes;
	/**
	 * Override for the underlying {@link completeSimple} call. Defaults to
	 * `completeSimple` from `@oh-my-pi/pi-ai`. Use to retain a test injection
	 * seam while still going through the chat-span lifecycle.
	 */
	readonly completeImpl?: <TApi extends Api>(
		model: Model<TApi>,
		ctx: Context,
		options: SimpleStreamOptions,
	) => Promise<AssistantMessage>;
	/**
	 * Opt in to transient-failure retry for this oneshot (Anthropic
	 * `overloaded_error`, `rate_limit_error`, 429/500/502/503/529). Omitted or
	 * `undefined` means **no retry** — the failure is surfaced exactly as before.
	 *
	 * Deliberately opt-in rather than default-on: `oneshotKind` is free-form and
	 * callers may pass arbitrary `ctx.tools` / `options.toolChoice`, so this
	 * funnel cannot itself prove a given request is replay-safe. Re-issuing is
	 * only safe when the call performs no side effect and nothing consumed
	 * partial output — true for summaries, titles, handoffs and image
	 * descriptions, which parse a complete response after it resolves. Enable it
	 * per call site, as a reviewed decision.
	 *
	 * Pass `{}` to accept the {@link retryTransientCompletion} defaults
	 * (3 attempts, 500ms base backoff, `retry-after` honored).
	 */
	readonly retry?: OneshotRetryOptions;
}

/**
 * Wrap a {@link completeSimple} round-trip with the same chat-span lifecycle
 * the agent loop uses for streamed turns: `startChatSpan` → run inside the
 * active span → `finishChatSpan` on success, `failChatSpan` on throw.
 *
 * Short-circuits when `telemetry` is `undefined` so cost / overhead stays at
 * zero for installations without an OTEL SDK. `onAttempt` sees every
 * completion, including failures a `retry` replaces, for billing.
 */
export async function instrumentedCompleteSimple<TApi extends Api>(
	model: Model<TApi>,
	ctx: Context,
	{ onAttempt, ...options }: SimpleStreamOptions & { onAttempt?: (message: AssistantMessage) => void },
	span: InstrumentedChatSpanOptions,
): Promise<AssistantMessage> {
	const { telemetry, parent, oneshotKind } = span;
	const stepNumber = span.stepNumber ?? -1;
	const reasoning = options.reasoning;
	const chatSpan = startChatSpan(telemetry, model, {
		parent,
		stepNumber,
		request: {
			maxTokens: options.maxTokens,
			temperature: options.temperature,
			topP: options.topP,
			topK: options.topK,
			presencePenalty: options.presencePenalty,
			serviceTier: options.serviceTier,
			reasoningEffort: typeof reasoning === "string" ? reasoning : undefined,
			toolChoice: options.toolChoice,
			tools: ctx.tools,
			systemPrompt: ctx.systemPrompt,
			messages: ctx.messages,
		},
	});
	if (chatSpan) {
		if (oneshotKind) chatSpan.setAttribute(OmpGenAIAttr.OneshotKind, oneshotKind);
		if (span.attributes) chatSpan.setAttributes(span.attributes);
	}

	// Wrap the user-supplied onResponse so we always capture response headers
	// for the cost / gateway hooks without stealing them from the caller.
	let capturedHeaders: Readonly<Record<string, string>> | undefined;
	const userOnResponse = options.onResponse;
	const captureOnResponse: NonNullable<SimpleStreamOptions["onResponse"]> = (response, modelInfo) => {
		capturedHeaders = response.headers;
		return userOnResponse?.(response, modelInfo);
	};

	try {
		return await runInActiveSpan(
			chatSpan,
			async () => {
				const complete = span.completeImpl ?? completeSimple;
				// Opt-in only (see `retry` on InstrumentedChatSpanOptions): each attempt
				// re-issues the whole request, which is safe only for replay-safe
				// oneshots. `getResponseHeaders` hands the failed attempt's headers to
				// the retry layer — an AssistantMessage carries none, so this is what
				// makes `retry-after` on a real 429/529 actually honored.
				const runOnce = async () => {
					// Clear first so a previous attempt's `retry-after` can never be
					// reused for a later failure that arrived without headers.
					capturedHeaders = undefined;
					const message = await complete(model, ctx, { ...options, onResponse: captureOnResponse });
					onAttempt?.(message);
					return message;
				};
				const message = span.retry
					? await retryTransientCompletion(runOnce, {
							...span.retry,
							provider: model.provider,
							baseUrl: model.baseUrl,
							// Framework-owned: the caller must not be able to detach the
							// abort signal or the header source by passing them itself.
							signal: options.signal,
							getResponseHeaders: () => capturedHeaders,
						})
					: await runOnce();
				await finishChatSpan(telemetry, chatSpan, message, {
					stepNumber,
					modelId: model.id,
					serviceTier: options.serviceTier,
					responseHeaders: capturedHeaders,
					baseUrl: model.baseUrl,
				});
				return message;
			},
			parent ? undefined : telemetry?.config.parentContext,
		);
	} catch (err) {
		failChatSpan(telemetry, chatSpan, {
			errorObject: err,
			responseHeaders: capturedHeaders,
			baseUrl: model.baseUrl,
		});
		throw err;
	}
}

/**
 * Start an `execute_tool` span representing one tool invocation. Parented
 * under the supplied `invoke_agent` span by default — pass `parent` to
 * override.
 */
export function startExecuteToolSpan(
	telemetry: AgentTelemetry | undefined,
	options: {
		readonly tool: AgentTool | undefined;
		readonly toolName: string;
		readonly toolCallId: string;
		readonly args: unknown;
		readonly parent?: Span;
	},
): Span | undefined {
	const attrs: Attributes = {
		[GenAIAttr.ToolName]: options.toolName,
		[GenAIAttr.ToolCallId]: options.toolCallId,
		[GenAIAttr.ToolType]: "function",
		"tool.name": options.toolName,
	};
	if (options.tool?.description) {
		attrs[GenAIAttr.ToolDescription] = options.tool.description;
		attrs["tool.description"] = options.tool.description;
	}
	const span = startSpan(telemetry, "execute_tool", `execute_tool ${options.toolName}`, {
		spanKind: SPAN_KIND_INTERNAL,
		parent: options.parent,
		toolCallId: options.toolCallId,
		toolName: options.toolName,
		attributes: attrs,
	});
	if (span) {
		telemetry?.collector.beginTool(span, { toolCallId: options.toolCallId, toolName: options.toolName });
		if (telemetry && span.isRecording() && telemetry.contentCapture !== "none") {
			const args = serializeToolCallArgumentsForTelemetry(telemetry, options.args);
			if (args !== undefined) {
				span.setAttribute(GenAIAttr.ToolCallArguments, args);
				setSpanValue(span, "input", args, "application/json");
			}
		}
	}
	return span;
}

/**
 * End an `execute_tool` span. Pass `status` to specify the terminal status
 * explicitly (`"ok" | "error" | "skipped" | "blocked" | "timeout" |
 * "aborted"`); when omitted, `status` is derived from `isError`. Passing
 * `errorObject` (the thrown value) additionally records an exception with
 * stack.
 */
export function finishExecuteToolSpan(
	telemetry: AgentTelemetry | undefined,
	span: Span | undefined,
	options: {
		readonly result?: unknown;
		readonly isError: boolean;
		readonly status?: ToolStatus;
		readonly errorMessage?: string;
		readonly errorObject?: unknown;
		readonly sanitizeText?: (text: string) => string;
		readonly toolCallId: string;
		readonly toolName: string;
	},
): void {
	if (!span) return;
	if (telemetry && span.isRecording() && telemetry.contentCapture !== "none" && options.result !== undefined) {
		const result = serializeToolCallResultForTelemetry(telemetry, options.result);
		if (result !== undefined) {
			span.setAttribute(GenAIAttr.ToolCallResult, result);
			setSpanValue(span, "output", result, "application/json");
		}
	}
	safeOnSpanEnd(telemetry, {
		span,
		kind: "execute_tool",
		model: undefined,
		agent: normalizedTelemetryAgent(telemetry),
		conversationId: telemetry?.conversationId,
		toolCallId: options.toolCallId,
		toolName: options.toolName,
	});
	const status: ToolStatus = options.status ?? (options.isError ? "error" : "ok");
	const error = options.errorObject instanceof Error ? options.errorObject : undefined;
	const sanitize = options.sanitizeText;
	const errorName = error && (sanitize ? sanitize(error.name) : error.name);
	const errorMessage = error && (sanitize ? sanitize(error.message) : error.message);
	let errorType: string | undefined;
	// `status` is the source of truth for the wire-level `error.type`. The
	// underlying `errorObject` (if any) still gets a `recordException` so the
	// stack trace is preserved, but the attribute reflects the run-level
	// category (`tool_blocked`, `tool_aborted`, …) instead of the JS class
	// name. This keeps dashboards groupable on one column.
	if (status !== "ok") {
		errorType = status === "error" && error ? errorName || "Error" : STATUS_ERROR_TYPE[status];
		span.setAttribute(GenAIAttr.ErrorType, errorType);
		span.setAttribute(EXECUTE_TOOL_STATUS_ATTR, status);
		const msg = errorMessage ?? options.errorMessage ?? errorType;
		span.setStatus({ code: SPAN_STATUS_ERROR, message: msg });
	} else {
		span.setAttribute(EXECUTE_TOOL_STATUS_ATTR, status);
		span.setStatus({ code: SPAN_STATUS_OK });
	}
	if (error) {
		if (sanitize) {
			const stack = error.stack;
			span.recordException({
				name: errorName ?? "Error",
				message: errorMessage ?? "",
				stack: stack && sanitize(stack),
			});
		} else {
			span.recordException(error);
		}
	}
	telemetry?.collector.endTool(span, { status, errorType });
	span.end();
}

/** Span attribute carrying the terminal {@link ToolStatus}. */
export const EXECUTE_TOOL_STATUS_ATTR = OmpGenAIAttr.ToolStatus;

/**
 * Mapping from non-ok {@link ToolStatus} values to the `error.type` attribute
 * string written on the span when no thrown error is available. The wire
 * format intentionally matches the status string so dashboards can group on
 * one column.
 */
const STATUS_ERROR_TYPE: Record<Exclude<ToolStatus, "ok">, string> = {
	error: "tool_error",
	skipped: "tool_skipped",
	blocked: "tool_blocked",
	timeout: "tool_timeout",
	aborted: "tool_aborted",
};

/**
 * Record a tool that bypassed the span lifecycle entirely (pre-run
 * interrupt, post-execution tail sweep for calls that never produced a
 * result message). The LLM still asked for the tool, so it counts toward
 * coverage and toward the relevant `tools.<status>` counter; no span is
 * emitted because the loop never started one.
 */
export function recordSkippedTool(
	telemetry: AgentTelemetry | undefined,
	options: {
		readonly toolCallId: string;
		readonly toolName: string;
		readonly status: Extract<ToolStatus, "skipped" | "aborted" | "error">;
	},
): void {
	telemetry?.collector.recordOrphanTool(options);
}

/**
 * End an `invoke_agent` span. Snapshots the run collector, stamps aggregate
 * `gen_ai.agent.*` attributes on the span, fires the non-fatal
 * {@link AgentTelemetryConfig.onRunEnd} hook, then records any uncaught
 * error and ends the span.
 */
export function finishInvokeAgentSpan(
	telemetry: AgentTelemetry | undefined,
	span: Span | undefined,
	options: {
		readonly stepCount: number;
		readonly message?: AssistantMessage;
		readonly terminalResult?: { readonly output: unknown; readonly failed: boolean; readonly submitted?: true };
		readonly deadlineAfterReply?: boolean;
		readonly failure?: { readonly error: unknown } | { readonly type: string; readonly message: string };
	},
): { readonly summary: AgentRunSummary; readonly coverage: AgentRunCoverage } | undefined {
	if (!span) return undefined;
	applyInvokeAgentFinish(span, options.stepCount);
	let snapshot: { readonly summary: AgentRunSummary; readonly coverage: AgentRunCoverage } | undefined;
	if (telemetry) {
		snapshot = telemetry.collector.snapshot({ stepCount: options.stepCount });
		applyAggregateAttributes(span, snapshot.summary, snapshot.coverage);
		if (snapshot.summary.cost.estimatedUsd !== 0 || telemetry.collector.hasEstimatedCost()) {
			span.setAttribute("llm.cost.total", snapshot.summary.cost.estimatedUsd);
		}
	}
	const { message, terminalResult, failure } = options;
	if (terminalResult?.submitted) span.setAttribute(OmpGenAIAttr.AgentOutputDisposition, "submitted");
	if (options.deadlineAfterReply) span.setAttribute(OmpGenAIAttr.AgentDeadlineAfterReply, true);
	if (span.isRecording() && telemetry && telemetry.contentCapture !== "none") {
		const summary = telemetry.contentCapture === "summary";
		const serializer = telemetry.config.contentSerializer;
		if (terminalResult) {
			if (!terminalResult.submitted && terminalResult.output !== undefined) {
				const value = serializeToolCallResultForTelemetry(telemetry, terminalResult.output);
				setSpanValue(span, "output", value, "application/json");
			}
		} else if (
			message &&
			message.stopReason !== "error" &&
			message.stopReason !== "aborted" &&
			!(summary && serializer?.responseText)
		) {
			const text = joinTextContent(message.content);
			if (text) setSpanValue(span, "output", summary ? summarizeTelemetryText(text) : text);
		}
	}
	const tools = snapshot?.summary.tools;
	if (failure && "error" in failure) {
		const err = failure.error;
		if (err instanceof Error) span.recordException(err);
		span.setAttribute(GenAIAttr.ErrorType, err instanceof Error ? err.name || "Error" : "error");
		const message = err instanceof Error ? err.message : typeof err === "string" ? err : "Agent run failed";
		span.setStatus({ code: SPAN_STATUS_ERROR, message });
	} else if (failure) {
		span.setAttribute(GenAIAttr.ErrorType, failure.type);
		span.setStatus({ code: SPAN_STATUS_ERROR, message: failure.message });
	} else if (terminalResult?.failed) {
		span.setAttribute(GenAIAttr.ErrorType, "terminal_tool_error");
		span.setStatus({ code: SPAN_STATUS_ERROR, message: "Terminal tool reported failure" });
	} else if (message?.stopReason === "error" || message?.stopReason === "aborted") {
		applyTerminalStatus(
			span,
			message.stopReason,
			message.errorMessage,
			message.errorStatus ? String(message.errorStatus) : undefined,
		);
	} else if (tools && (tools.error || tools.blocked || tools.timeout || tools.aborted)) {
		span.setAttribute(GenAIAttr.ErrorType, "tool_failure");
		span.setStatus({
			code: SPAN_STATUS_ERROR,
			message: "One or more tools failed, were blocked, timed out or were aborted",
		});
	} else {
		span.setStatus({ code: SPAN_STATUS_OK });
	}
	safeOnSpanEnd(telemetry, {
		span,
		kind: "invoke_agent",
		model: undefined,
		agent: normalizedTelemetryAgent(telemetry),
		conversationId: telemetry?.conversationId,
	});
	if (telemetry && snapshot && telemetry.collector.markRunEnded()) {
		fireOnRunEnd(telemetry, snapshot.summary, snapshot.coverage);
	}
	span.end();
	return snapshot;
}

/**
 * Invoke {@link AgentTelemetryConfig.onRunEnd} on `telemetry` if set. Throws
 * are caught and surfaced via the `onTelemetryWarning` hook (falling back to `console.warn`
 * when no hook is set) — telemetry callbacks NEVER turn a
 * successful agent run into a failed one. Idempotent at the call site via
 * {@link AgentRunCollector.markRunEnded}; callers must check that before
 * calling this helper.
 */
export function fireOnRunEnd(telemetry: AgentTelemetry, summary: AgentRunSummary, coverage: AgentRunCoverage): void {
	const hook = telemetry.config.onRunEnd;
	if (!hook) return;
	try {
		hook(summary, coverage);
	} catch (err) {
		emitTelemetryWarning(telemetry, {
			code: "on_run_end_failed",
			message: "onRunEnd threw; swallowing telemetry callback failure",
			error: err,
		});
	}
}

/** Aggregate `omp.gen_ai.agent.*` attributes stamped on the `invoke_agent` span. */
export const enum OmpGenAIAggregateAttr {
	ChatsCount = "omp.gen_ai.agent.chats.count",
	ChatsTotalLatencyMs = "omp.gen_ai.agent.chats.total_latency_ms",
	ChatsStopReasonPrefix = "omp.gen_ai.agent.chats.stop_reason.",
	ToolsCount = "omp.gen_ai.agent.tools.count",
	ToolsOkCount = "omp.gen_ai.agent.tools.ok.count",
	ToolsErrorCount = "omp.gen_ai.agent.tools.error.count",
	ToolsSkippedCount = "omp.gen_ai.agent.tools.skipped.count",
	ToolsBlockedCount = "omp.gen_ai.agent.tools.blocked.count",
	ToolsTimeoutCount = "omp.gen_ai.agent.tools.timeout.count",
	ToolsAbortedCount = "omp.gen_ai.agent.tools.aborted.count",
	ToolsTotalLatencyMs = "omp.gen_ai.agent.tools.total_latency_ms",
	ToolsInvoked = "omp.gen_ai.agent.tools.invoked",
	ToolsAvailable = "omp.gen_ai.agent.tools.available",
	ToolsUnused = "omp.gen_ai.agent.tools.unused",
	UsageInputTokensTotal = "omp.gen_ai.agent.usage.input_tokens.total",
	UsageOutputTokensTotal = "omp.gen_ai.agent.usage.output_tokens.total",
	UsageCacheReadInputTokensTotal = "omp.gen_ai.agent.usage.cache_read.input_tokens.total",
	UsageCacheCreationInputTokensTotal = "omp.gen_ai.agent.usage.cache_creation.input_tokens.total",
	UsageReasoningOutputTokensTotal = "omp.gen_ai.agent.usage.reasoning.output_tokens.total",
	UsageTotalTokensTotal = "omp.gen_ai.agent.usage.total_tokens.total",
	CostEstimatedUsdTotal = "omp.gen_ai.agent.cost.estimated_usd.total",
	ErrorsCount = "omp.gen_ai.agent.errors.count",
}

/** Stamp the aggregate `omp.gen_ai.agent.*` attributes on the given span. */
function applyAggregateAttributes(span: Span, summary: AgentRunSummary, coverage: AgentRunCoverage): void {
	span.setAttribute(OmpGenAIAggregateAttr.ChatsCount, summary.chats.total);
	span.setAttribute(OmpGenAIAggregateAttr.ChatsTotalLatencyMs, summary.chats.totalLatencyMs);
	for (const [reason, count] of Object.entries(summary.chats.byStopReason)) {
		span.setAttribute(`${OmpGenAIAggregateAttr.ChatsStopReasonPrefix}${reason}.count`, count);
	}
	span.setAttribute(OmpGenAIAggregateAttr.ToolsCount, summary.tools.total);
	span.setAttribute(OmpGenAIAggregateAttr.ToolsOkCount, summary.tools.ok);
	span.setAttribute(OmpGenAIAggregateAttr.ToolsErrorCount, summary.tools.error);
	span.setAttribute(OmpGenAIAggregateAttr.ToolsSkippedCount, summary.tools.skipped);
	span.setAttribute(OmpGenAIAggregateAttr.ToolsBlockedCount, summary.tools.blocked);
	span.setAttribute(OmpGenAIAggregateAttr.ToolsTimeoutCount, summary.tools.timeout);
	span.setAttribute(OmpGenAIAggregateAttr.ToolsAbortedCount, summary.tools.aborted);
	span.setAttribute(OmpGenAIAggregateAttr.ToolsTotalLatencyMs, summary.tools.totalLatencyMs);
	if (coverage.toolsInvoked.length > 0) {
		span.setAttribute(OmpGenAIAggregateAttr.ToolsInvoked, [...coverage.toolsInvoked]);
	}
	if (coverage.toolsAvailable.length > 0) {
		span.setAttribute(OmpGenAIAggregateAttr.ToolsAvailable, [...coverage.toolsAvailable]);
	}
	if (coverage.toolsUnused.length > 0) {
		span.setAttribute(OmpGenAIAggregateAttr.ToolsUnused, [...coverage.toolsUnused]);
	}
	span.setAttribute(OmpGenAIAggregateAttr.UsageInputTokensTotal, summary.usage.inputTokens);
	span.setAttribute(OmpGenAIAggregateAttr.UsageOutputTokensTotal, summary.usage.outputTokens);
	span.setAttribute(GenAIAttr.UsageInputTokens, summary.usage.inputTokens);
	span.setAttribute(GenAIAttr.UsageOutputTokens, summary.usage.outputTokens);
	span.setAttribute(OmpGenAIAggregateAttr.UsageCacheReadInputTokensTotal, summary.usage.cachedInputTokens);
	span.setAttribute(OmpGenAIAggregateAttr.UsageCacheCreationInputTokensTotal, summary.usage.cacheWriteTokens);
	span.setAttribute(OmpGenAIAggregateAttr.UsageReasoningOutputTokensTotal, summary.usage.reasoningOutputTokens);
	span.setAttribute(OmpGenAIAggregateAttr.UsageTotalTokensTotal, summary.usage.totalTokens);
	if (summary.cost.estimatedUsd > 0) {
		span.setAttribute(OmpGenAIAggregateAttr.CostEstimatedUsdTotal, summary.cost.estimatedUsd);
	}
	span.setAttribute(OmpGenAIAggregateAttr.ErrorsCount, summary.errors.total);
}

/**
 * Run `fn` with `span` activated on the OTEL context. Spans created
 * downstream (provider HTTP clients, MCP tools, user code) attach as
 * children. No-op when `span` is undefined.
 *
 * Required because `tracer.startSpan` creates the span object but does not
 * activate it — without this wrapper, downstream spans attach to whatever
 * context was active before and the parent linkage we advertise is lost.
 */
export function runInActiveSpan<T>(
	span: Span | undefined,
	fn: () => Promise<T>,
	fallbackParent?: OtelContext,
): Promise<T> {
	if (!span) return fn();
	const { context, trace } = otelApi();
	const active = context.active();
	const parentContext = fallbackParent ? resolveSpanParentContext(active, fallbackParent) : active;
	return context.with(trace.setSpan(parentContext, span), fn);
}

/**
 * Emit a one-shot `handoff` span describing a transition between two named
 * agents. Pass `parent` to make the span a child of an in-flight
 * invoke_agent span; otherwise the active context's span is used.
 */
export function recordHandoff(
	telemetry: AgentTelemetry | undefined,
	options: {
		readonly fromAgent: AgentIdentity | undefined;
		readonly toAgent: AgentIdentity;
		readonly parent?: Span;
		readonly attributes?: Attributes;
	},
): void {
	if (!telemetry) return;
	const attrs: Attributes = {};
	const fromAgent = options.fromAgent ? normalizeAgentIdentity(telemetry, options.fromAgent) : undefined;
	const toAgent = normalizeAgentIdentity(telemetry, options.toAgent);
	if (fromAgent?.name) attrs[OmpGenAIAttr.HandoffFromAgentName] = fromAgent.name;
	if (fromAgent?.id) attrs[OmpGenAIAttr.HandoffFromAgentId] = fromAgent.id;
	if (toAgent.name) attrs[OmpGenAIAttr.HandoffToAgentName] = toAgent.name;
	if (toAgent.id) attrs[OmpGenAIAttr.HandoffToAgentId] = toAgent.id;
	const name = toAgent.name
		? fromAgent?.name
			? `handoff ${fromAgent.name} → ${toAgent.name}`
			: `handoff to ${toAgent.name}`
		: "handoff";
	const span = startSpan(telemetry, "handoff", name, {
		spanKind: SPAN_KIND_INTERNAL,
		parent: options.parent,
		attributes: { ...attrs, ...options.attributes },
	});
	if (!span) return;
	safeOnSpanEnd(telemetry, {
		span,
		kind: "handoff",
		model: undefined,
		agent: toAgent,
		conversationId: telemetry.conversationId,
	});
	span.end();
}

/**
 * Set a single attribute on a possibly-undefined span. Use when the caller
 * needs to attach context outside the standard helpers without a branch.
 */
export function setSpanAttribute(span: Span | undefined, key: string, value: AttributeValue): void {
	if (!span) return;
	span.setAttribute(key, value);
}

/** Re-exports so consumers can write hooks without depending on @opentelemetry/api directly. */
export type { Attributes, Span, SpanKind, SpanStatusCode, Tracer };
