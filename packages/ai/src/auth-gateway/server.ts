/**
 * omp auth-gateway router and HTTP server.
 *
 * Accepts any provider-format request (OpenAI chat-completions, Anthropic
 * messages, OpenAI Responses) and dispatches through pi-ai's `streamSimple()`
 * — which handles credential injection, anthropic-beta headers, codex
 * websocket transport, and all the per-provider intricacies. The gateway is
 * pure protocol translation: foreign wire → omp Context → pi-ai stream() →
 * omp events → foreign wire.
 *
 * Endpoints:
 *   GET  /healthz                          → unauth; ok + version
 *   GET  /v1/usage                         → aggregated provider usage (5-min per-credential cache via AuthStorage)
 *   GET  /v1/credentials/check             → per-credential auth probe (diagnose 401s in a multi-account pool)
 *   GET  /v1/models                        → list known models from the registry
 *   GET  /v1/pi/models                     → the same catalog as pi-native model specs (pi-native clients' rosters)
 *   POST /v1/chat/completions              → OpenAI chat-completions in/out
 *   POST /v1/messages                      → Anthropic messages in/out
 *   POST /v1/responses                     → OpenAI Responses in/out
 *   POST /v1/pi/stream                     → native pi-ai stream in/out
 *   POST /v1/systemone | /alpha/decisions  → TypeSafe System One judgments (routes/systemone)
 *   POST /v1/images[/generations|/edits]   → image generation, OpenAI/OpenRouter wire (routes/images)
 *   POST /v1/audio/speech                  → text-to-speech, raw audio out (routes/speech)
 *   POST /v1/audio/transcriptions          → speech-to-text, multipart or JSON base64 in (routes/transcriptions)
 *
 * Chat routes live in this file; every other modality is a `routes/*` module
 * built on the shared plumbing in `dispatch.ts`. {@link createAuthGatewayRouter}
 * answers the `/v1/*` routes for any transport: {@link startAuthGateway}
 * serves them over HTTP behind bearer auth, `stdio.ts` over JSON lines.
 */

import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { clampThinkingLevelForModel, getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { type PiNativeModelsResponse, toPiNativeModelSpec } from "@oh-my-pi/pi-catalog/discovery/pi-native";
import { type ModelKind, modelKind } from "@oh-my-pi/pi-catalog/types";
import { logger } from "@oh-my-pi/pi-utils";
import { STENCIL_SPEED_HEADER } from "@oh-my-pi/pi-wire";
import * as AIError from "../error";
import { classifyGatewayError } from "../error/gateway";
import * as anthropicMessages from "../providers/anthropic-messages-server";
import * as openaiChat from "../providers/openai-chat-server";
import * as openaiResponses from "../providers/openai-responses-server";
import * as piNative from "../providers/pi-native-server";
import { completeSimple, streamSimple } from "../stream";
import type { ResolvedApiKey } from "../auth-retry";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEventStream,
	Context,
	Model,
	ServiceTier,
	SimpleStreamOptions,
} from "../types";
import type { ClientUsageIdentity } from "../usage";
import { deterministicUuid } from "../utils/deterministic-id";
import { parseBind } from "../utils/parse-bind";
import { resolvePeer } from "../utils/resolve-peer";
import { appendRetryAfterHint, extractProviderRetryHint, getHeadersFromError } from "../utils/retry-after";
import { TUNNEL_SUBPROTOCOL } from "../providers/delta-tunnel-frame";
import { applyCallerTrust } from "./caller-options";
import { type AuthGatewayClientScope, AuthGatewayClientTable } from "./clients";
import {
	type AuthGatewayBootOptions,
	type AuthGatewayRouteOptions,
	buildGatewayApiKeyResolver,
	gatewayRequestLogFields,
	type ModelResolver,
	normalizeClientSessionKey,
	recordGatewayUsage,
	resolveGatewayAccount,
	resolveGatewayApiKey,
} from "./dispatch";
import {
	beginGatewayJsonRequest,
	corsHeaders,
	gatewayResponseHeaders,
	hasMisplacedBearer,
	isAuthorized,
	json,
	noStoreErrorResponse,
	readBearerToken,
	resolveClientIdentity,
	withCors,
} from "./http";
import { responseFormatUnsupported, structuredResponseFormat, withResponseFormat } from "./response-format";
import { handleEmbeddings } from "./routes/embeddings";
import { handleImageEdits, handleImageGenerations } from "./routes/images";
import { handleRerank } from "./routes/rerank";
import { handleSpeech } from "./routes/speech";
import { handleSpotlight } from "./routes/spotlight";
import { handleSystemOne } from "./routes/systemone";
import { handleTranscriptions } from "./routes/transcriptions";
import { AuthGatewayTunnel, AuthGatewayTunnelSocket } from "./tunnel";
import { handleVideoContent, handleVideoPoll, handleVideoSubmit } from "./routes/video";
import { type AuthGatewaySessionStateLease, AuthGatewaySessionStateStore } from "./session-state";
import type {
	AuthGatewayServerHandle,
	AuthGatewayFormatModule as FormatModule,
	AuthGatewayParsedRequest as ParsedFormatRequest,
	AuthGatewayStreamControl,
} from "./types";
import { DEFAULT_AUTH_GATEWAY_BIND } from "./types";

// `parseBind` lives in ../utils/parse-bind so the gateway and broker can't
// drift on accepted inputs (e.g. empty hostname, IPv6 brackets).

/** A foreign chat wire the gateway translates: its codec, log label, and the pi-ai api it speaks natively. */
interface FormatRoute {
	module: FormatModule;
	label: string;
	api: Api;
}

const FORMAT_ROUTES: Record<string, FormatRoute> = {
	"/v1/chat/completions": { module: openaiChat, label: "openai-chat", api: "openai-completions" },
	"/v1/messages": { module: anthropicMessages, label: "anthropic-messages", api: "anthropic-messages" },
	"/v1/responses": { module: openaiResponses, label: "openai-responses", api: "openai-responses" },
};

// (passthrough fast-path removed — it bypassed pi-ai provider logic, in
// particular the Anthropic Claude-Code OAuth system-prompt prefix injection.
// Every request now takes the translate path so credential-specific request
// shaping always applies.)

// Options the caller's wire format may carry but the resolved provider can't
// honour are dropped silently in `buildStreamOptions`. We used to 400 here
// (`Unsupported option: temperature for openai-codex-responses`), but every
// realistic client (llm-git, openai SDK, anthropic SDK) bakes some of these
// defaults in without knowing which model they'll resolve to. Failing loudly
// just turned that into per-call config hell. Silent strip is what the
// upstream provider would do anyway when it ignores extra fields.

/**
 * Derive a stable cache identity from the parts of the request that don't
 * change turn-to-turn within a logical conversation: model id, system prompt,
 * tool definitions, and the first message (the conversation seed). Codex-class
 * backends only cache prefixes when an explicit `prompt_cache_key` is set;
 * without one, two requests with the same prefix but different trailing
 * messages don't coalesce. This bridges Anthropic-style clients (which signal
 * caching via `cache_control` markers rather than an opaque key) to Codex's
 * keyed model so cross-protocol caching "just works".
 *
 * Including the first message scopes the key to one logical conversation:
 * two different chats with the same system prompt no longer share a cache
 * bucket and can't trample each other's prefix-tree entries.
 *
 * Anthropic-backed requests ignore `sessionId`; the key is harmless there.
 *
 * The derivation MUST stay byte-stable: AuthStorage persists credential pins
 * under this id, so changing it re-routes every in-flight conversation.
 * `toolsJson` lets the caller share one `JSON.stringify(context.tools)` with
 * {@link AuthGatewaySessionStateStore.acquire}.
 */
function deriveSessionId(modelId: string, context: Context, toolsJson = serializeTools(context)): string {
	const parts: string[] = [modelId];
	if (context.systemPrompt && context.systemPrompt.length > 0) {
		parts.push(context.systemPrompt.join("\n\n"));
	}
	if (toolsJson !== undefined) {
		parts.push(toolsJson);
	}
	const first = context.messages?.[0];
	if (first) {
		// Strip timestamp / provider metadata so the hash is stable across turns
		// of the same conversation (omp re-stamps every parsed Message). role +
		// content is what's actually on the wire.
		parts.push(JSON.stringify({ role: first.role, content: first.content }));
	}
	const seed = parts.join("\u0000");
	// The 36-char UUID flows through unchanged:
	// `normalizeOpenAIPromptCacheKey` accepts ≤64 chars verbatim.
	return deterministicUuid(seed);
}

/** `JSON.stringify(context.tools)`, or `undefined` when the request declares none. */
function serializeTools(context: Context): string | undefined {
	return context.tools && context.tools.length > 0 ? JSON.stringify(context.tools) : undefined;
}

/**
 * The credential session a chat request resolves under: the client's own key,
 * else the one {@link deriveSessionId} derives. `toolsJson` is the tools the
 * derivation serialized, for {@link AuthGatewaySessionStateStore.acquire}.
 */
function chatSessionKey(
	clientKey: string | undefined,
	modelId: string,
	context: Context,
): { sessionId: string; toolsJson: string | undefined } {
	const toolsJson = clientKey === undefined ? serializeTools(context) : undefined;
	return { sessionId: clientKey ?? deriveSessionId(modelId, context, toolsJson), toolsJson };
}

/**
 * Fit a client-requested effort to the resolved model. Clients speak their own
 * effort vocabulary: omp's `lowest-effort` reasoning-off sends `minimal` to a
 * generic OpenAI-compatible endpoint, and Claude ladders have no `minimal`.
 * `streamSimple` throws on an effort the model cannot serve, so clamp it to the
 * nearest supported tier as in-process callers do. Efforts the model maps onto
 * its wire values, and models without an effort ladder, pass through unchanged.
 * Carry the requested tier's budget with a clamp unless the destination tier
 * already has an explicit budget (including zero).
 */
function normalizeGatewayThinking(model: Model<Api>, options: SimpleStreamOptions): void {
	const requested = options.reasoning;
	if (requested === undefined) return;
	const efforts = getSupportedEfforts(model);
	if (efforts.length === 0 || efforts.includes(requested)) return;
	if (model.thinking?.effortMap?.[requested] !== undefined) return;
	if (
		model.compat &&
		"reasoningEffortMap" in model.compat &&
		model.compat.reasoningEffortMap[requested] !== undefined
	) {
		return;
	}
	const reasoning = clampThinkingLevelForModel(model, requested) ?? requested;
	options.reasoning = reasoning;
	const budgets = options.thinkingBudgets;
	if (reasoning !== requested && budgets?.[requested] !== undefined && budgets[reasoning] === undefined) {
		options.thinkingBudgets = { ...budgets, [reasoning]: budgets[requested] };
	}
}

function buildStreamOptions(parsed: ParsedFormatRequest, model: Model<Api>, signal: AbortSignal): SimpleStreamOptions {
	const opts: SimpleStreamOptions = { signal, cursorExternalToolExecutor: true };
	const { options } = parsed;
	// Backends that reject sampling controls (Codex: `Unsupported parameter: …`, #3117)
	// get the full set stripped; everything else is harmless to forward —
	// `streamSimple` ignores what the underlying provider doesn't honour.
	const sampling = !(
		model.compat &&
		"supportsSamplingParams" in model.compat &&
		model.compat.supportsSamplingParams === false
	);
	if (options.maxOutputTokens !== undefined) opts.maxTokens = options.maxOutputTokens;
	if (options.temperature !== undefined && sampling) opts.temperature = options.temperature;
	if (options.topP !== undefined && sampling) opts.topP = options.topP;
	if (options.topK !== undefined && sampling) opts.topK = options.topK;
	if (options.minP !== undefined && sampling) opts.minP = options.minP;
	if (options.stopSequences !== undefined && sampling) opts.stopSequences = options.stopSequences;
	if (options.presencePenalty !== undefined && sampling) opts.presencePenalty = options.presencePenalty;
	if (options.frequencyPenalty !== undefined && sampling) opts.frequencyPenalty = options.frequencyPenalty;
	if (options.repetitionPenalty !== undefined && sampling) opts.repetitionPenalty = options.repetitionPenalty;
	if (options.metadata !== undefined) opts.metadata = options.metadata;
	if (options.userProfileId !== undefined) opts.userProfileId = options.userProfileId;
	if (options.headers !== undefined) opts.headers = { ...opts.headers, ...options.headers };
	if (options.toolChoice !== undefined) {
		opts.toolChoice =
			typeof options.toolChoice !== "object"
				? options.toolChoice
				: "type" in options.toolChoice
					? options.toolChoice
					: { type: "tool", name: options.toolChoice.name };
	}
	if (options.reasoning !== undefined) opts.reasoning = options.reasoning;
	if (options.disableReasoning !== undefined) opts.disableReasoning = options.disableReasoning;
	if (options.forceReasoningOff !== undefined) {
		opts.disableReasoning = options.forceReasoningOff;
		opts.forceReasoningOff = options.forceReasoningOff;
	}
	if (options.hideThinkingSummary !== undefined) opts.hideThinkingSummary = options.hideThinkingSummary;
	if (options.reasoningSummary !== undefined) opts.reasoningSummary = options.reasoningSummary;
	if (options.taskBudget !== undefined) opts.taskBudget = options.taskBudget;
	if (options.anthropicPrefixMismatchBehavior !== undefined) {
		opts.anthropicPrefixMismatchBehavior = options.anthropicPrefixMismatchBehavior;
	}
	if (options.serviceTier !== undefined) opts.serviceTier = options.serviceTier;
	if (options.cacheRetention !== undefined) opts.cacheRetention = options.cacheRetention;
	if (options.include !== undefined) opts.include = options.include;
	// Client-supplied `prompt_cache_key` wins; otherwise derive a stable
	// key from the model + system + tools so prefix caching engages on
	// Codex-class backends across turns of the same logical conversation.
	const promptCacheKey =
		normalizeClientSessionKey(options.promptCacheKey) ?? deriveSessionId(parsed.modelId, parsed.context);
	opts.promptCacheKey = promptCacheKey;
	opts.sessionId = promptCacheKey;
	if (options.thinkingBudgets) {
		opts.thinkingBudgets = { ...opts.thinkingBudgets, ...options.thinkingBudgets };
	}
	normalizeGatewayThinking(model, opts);
	if (options.explicitThinkingBudgetTokens !== undefined && opts.reasoning !== Effort.Persistent) {
		// Mirror Rust's `resolve_thinking_budget`: explicit budget pins onto
		// whichever effort the client requested (or High when unspecified) and
		// ALSO sets the effort so providers that gate on `reasoning` actually
		// surface the budget.
		const effort = opts.reasoning ?? Effort.High;
		opts.thinkingBudgets = {
			...opts.thinkingBudgets,
			[effort]: options.explicitThinkingBudgetTokens,
		};
		opts.reasoning ??= effort;
	}
	const responseFormat = structuredResponseFormat(options.responseFormat);
	if (responseFormat !== undefined) {
		// The route already rejected models whose API has no structured output; a
		// provider shim can still re-route the wire (Kimi / Cloudflare to
		// Anthropic), so check the model the payload is actually built for.
		opts.onPayload = (payload, payloadModel = model) => {
			const replacement = withResponseFormat(payloadModel.api, payload, responseFormat);
			if (!replacement) throw new AIError.ValidationError(responseFormatUnsupported(payloadModel));
			return replacement;
		};
	}
	// Fields that don't yet have a matching pi-ai `SimpleStreamOptions` slot.
	// Surfaced once in debug logs so they show up when wiring a new provider,
	// but NEVER widened into `options.extra` — every consumer would have to
	// re-implement the typed parse to read them back out.
	// TODO(pi-ai): land first-class fields and replace these blocks.
	if (
		options.parallelToolCalls !== undefined ||
		options.previousResponseId !== undefined ||
		options.seed !== undefined ||
		options.logitBias !== undefined ||
		options.user !== undefined
	) {
		logger.debug("auth-gateway dropped unsupported typed options", {
			api: model.api,
			parallelToolCalls: options.parallelToolCalls,
			previousResponseId: options.previousResponseId,
			seed: options.seed,
			hasLogitBias: options.logitBias !== undefined,
			user: options.user,
		});
	}
	return opts;
}

function clientClosedResponse(route: { module: FormatModule }): Response {
	return route.module.formatError(499, "request_aborted", "client closed request");
}

/** Route that serves each non-chat catalog kind the gateway advertises. */
const KIND_ROUTES: Partial<Record<ModelKind, string>> = {
	judge: "POST /v1/systemone",
	image: "POST /v1/images/generations",
	tts: "POST /v1/audio/speech",
	stt: "POST /v1/audio/transcriptions",
	embedding: "POST /v1/embeddings",
	rerank: "POST /v1/rerank",
	video: "POST /v1/videos",
};

/** Chat routes cannot drive a non-chat model; name the route that does, or `undefined` for chat models. */
function chatRouteRejection(model: Model<Api>): string | undefined {
	const kind = modelKind(model);
	const route = KIND_ROUTES[kind];
	return route && `Model ${model.provider}/${model.id} is a ${kind} model; use ${route}`;
}

/** A chat route's answer for a requested model id: the model it dispatches to, or the error it answers with. */
type ChatModelAdmission = { model: Model<Api> } | { status: 400 | 404; message: string };

/**
 * The model a chat route dispatches `modelId` to (resolved for the route's
 * `api`, when it has one), or the error it answers instead: an unknown model
 * is a 404, a non-chat model a 400 that names its own route.
 */
function admitChatModel(resolveModel: ModelResolver, modelId: string, api?: Api): ChatModelAdmission {
	const model = resolveModel(modelId, api === undefined ? undefined : { api });
	if (!model) return { status: 404, message: `Unknown model: ${modelId}` };
	const rejection = chatRouteRejection(model);
	return rejection ? { status: 400, message: rejection } : { model };
}

/** A wire-format request as its route parses it for `model`. Throws the parser's error. */
function parseFormatRequest(
	route: FormatRoute,
	body: unknown,
	headers: Headers,
	model: Model<Api>,
): ParsedFormatRequest {
	const parsed = route.module.parseRequest(body, headers);
	if (route.module === openaiChat) openaiChat.adoptReplayedOpaqueReasoning(parsed.context, model);
	return parsed;
}

/**
 * Applies a Stencil Cloud speed (`x-stencil-speed`) to a request on a Stencil
 * model: sets the service tier it selects, or returns the error the route
 * answers instead. Native body fields never opt a caller into a paid Cloud
 * route; like a pi-native `serviceTier` option, only an unscoped gateway
 * credential (`scopedClient` false) can select it.
 */
function applyStencilSpeed(
	headers: Headers,
	parsed: ParsedFormatRequest,
	model: Model<Api>,
	scopedClient: boolean,
): { status: 400 | 403; type: string; message: string } | undefined {
	if (model.provider !== "stencil") return undefined;
	const speed = headers.get(STENCIL_SPEED_HEADER);
	const tier = speed === "fast" ? "priority" : speed === "ultrafast" ? "ultrafast" : undefined;
	if (speed !== null && scopedClient) {
		return { status: 403, type: "permission_error", message: "This client cannot select a Stencil speed" };
	}
	if (speed !== null && (!tier || !model.serviceTiers?.includes(tier))) {
		return { status: 400, type: "invalid_request_error", message: "Unsupported Stencil speed for this model" };
	}
	parsed.options.serviceTier = tier;
	return undefined;
}

/**
 * What a wire-format route refuses for this parsed request on `model` before
 * it sends anything: structured output on a model that cannot give it, and
 * OpenAI image file ids in tool outputs on a model that is not
 * Responses-compatible.
 */
function formatRouteModelRejection(
	route: FormatRoute,
	parsed: ParsedFormatRequest,
	model: Model<Api>,
): string | undefined {
	const responseFormat = structuredResponseFormat(parsed.options.responseFormat);
	if (responseFormat !== undefined && !withResponseFormat(model.api, {}, responseFormat)) {
		return responseFormatUnsupported(model);
	}
	const supportsOpenAIImageFileReferences =
		model.api === "openai-responses" ||
		model.api === "azure-openai-responses" ||
		model.api === "openai-codex-responses";
	if (
		route.label === "openai-responses" &&
		!supportsOpenAIImageFileReferences &&
		parsed.context.messages.some(
			message =>
				message.role === "toolResult" &&
				message.content.some(
					block => block.type === "image" && block.providerFile?.provider === "openai" && block.providerFile.id,
				),
		)
	) {
		return "OpenAI image file IDs in tool outputs require a Responses-compatible upstream model";
	}
	return undefined;
}

/**
 * What a chat route does with a request before it sends anything: the status
 * and message it refuses the request with, or the model it dispatches to and
 * the credential session and service tier it resolves the credential under.
 */
export type GatewayChatAdmission =
	| { status: 400 | 403 | 404; message: string }
	| { model: Model<Api>; sessionId: string; serviceTier: ServiceTier | undefined };

/**
 * The {@link GatewayChatAdmission} of the chat route for `req` with `body`,
 * without running the route: the same parse, model admission, request
 * refusals and credential session as dispatch, so a caller that walks models
 * judges each one as the gateway will. `undefined` when no chat route takes
 * the request.
 */
export function gatewayChatAdmission(
	opts: Pick<AuthGatewayRouteOptions, "resolveModel" | "client">,
	req: Request,
	body: unknown,
): GatewayChatAdmission | undefined {
	const pathname = new URL(req.url).pathname;
	if (pathname === "/v1/pi/stream") {
		let parsed: piNative.PiNativeParsedRequest;
		try {
			parsed = piNative.parseRequest(body, req.headers);
		} catch (error) {
			return { status: 400, message: error instanceof Error ? error.message : String(error) };
		}
		const admission = admitChatModel(opts.resolveModel, parsed.modelId);
		if ("status" in admission) return admission;
		const { sessionId } = chatSessionKey(
			normalizeClientSessionKey(parsed.options.sessionId),
			parsed.modelId,
			parsed.context,
		);
		return { model: admission.model, sessionId, serviceTier: parsed.options.serviceTier };
	}
	const route = FORMAT_ROUTES[pathname];
	if (!route) return undefined;
	const modelId = formatRequestModelId(body);
	if (!modelId) return { status: 400, message: "Missing top-level `model` field" };
	const admission = admitChatModel(opts.resolveModel, modelId, route.api);
	if ("status" in admission) return admission;
	let parsed: ParsedFormatRequest;
	try {
		parsed = parseFormatRequest(route, body, req.headers, admission.model);
	} catch (error) {
		return { status: 400, message: error instanceof Error ? error.message : String(error) };
	}
	const speedRejection = applyStencilSpeed(req.headers, parsed, admission.model, opts.client !== undefined);
	if (speedRejection) return { status: speedRejection.status, message: speedRejection.message };
	const rejection = formatRouteModelRejection(route, parsed, admission.model);
	if (rejection) return { status: 400, message: rejection };
	const { sessionId } = chatSessionKey(
		normalizeClientSessionKey(parsed.options.promptCacheKey),
		parsed.modelId,
		parsed.context,
	);
	return { model: admission.model, sessionId, serviceTier: parsed.options.serviceTier };
}

/**
 * The model id on a wire-format request's top-level `model` field, which all
 * three formats carry, read without the full strict schema so a route can
 * answer a missing id in its own error envelope.
 */
function formatRequestModelId(body: unknown): string | undefined {
	return typeof body === "object" && body !== null && "model" in body && typeof body.model === "string"
		? body.model
		: undefined;
}

// (handlePassthrough removed — see note above.)

/** How a chat route speaks its wire: log label, error envelope, and the non-streaming and SSE encoders. */
interface GatewayTurnWire {
	label: string;
	errorResponse: (status: number, type: string, message: string) => Response;
	encodeResponse: (message: AssistantMessage) => unknown;
	encodeStream: (events: AssistantMessageEventStream, control: AuthGatewayStreamControl) => ReadableStream<Uint8Array>;
}

/** A resolved chat turn: credential, provider-state lease and stream options already in place. */
interface GatewayTurn {
	bootOpts: AuthGatewayRouteOptions;
	model: Model<Api>;
	client: ClientUsageIdentity;
	context: Context;
	streamOpts: SimpleStreamOptions;
	stream: boolean;
	modelId: string;
	apiKey: ResolvedApiKey;
	/** When the last rotation left the turn no free account, the epoch ms the first other one it may use unblocks. */
	siblingRetryAtMs: () => number | undefined;
	lease: AuthGatewaySessionStateLease;
	controller: AbortController;
	requestId: string;
	startedAt: number;
	peer: string;
	wire: GatewayTurnWire;
}

/**
 * A failed turn in its wire's envelope. A 429 whose provider said when to retry, in `message` or in
 * the headers of the thrown `error`, repeats that wait as `Retry-After`, or the time until another
 * account the turn may use unblocks when that is sooner.
 */
function turnErrorResponse(
	turn: GatewayTurn,
	status: number,
	type: string,
	message: string,
	error?: unknown,
): Response {
	const response = turn.wire.errorResponse(status, type, message);
	if (status === 429) {
		const detail = appendRetryAfterHint(message, getHeadersFromError(error));
		const providerWaitMs = extractProviderRetryHint(turn.model.provider, detail, turn.model.baseUrl) ?? 0;
		const siblingWaitMs = (turn.siblingRetryAtMs() ?? Number.POSITIVE_INFINITY) - Date.now();
		const seconds = Math.ceil(Math.min(providerWaitMs, siblingWaitMs) / 1000);
		// Provider text can name any number; `Retry-After` only takes decimal digits.
		if (seconds > 0 && Number.isSafeInteger(seconds)) response.headers.set("Retry-After", String(seconds));
	}
	return response;
}

/**
 * Runs a chat turn for a gateway route and answers in its wire: one completion for a non-streaming
 * request, otherwise an SSE stream that takes over the provider-state lease (and a scoped client's
 * hold) until the turn settles. Records observed usage either way.
 */
async function runGatewayTurn(turn: GatewayTurn): Promise<Response> {
	const { bootOpts, model, client, context, streamOpts, lease, controller, requestId, startedAt, peer, wire } = turn;
	const aborted = (): Response => wire.errorResponse(499, "request_aborted", "client closed request");

	logger.info("auth-gateway request", {
		requestId,
		format: wire.label,
		model: turn.modelId,
		resolvedProvider: model.provider,
		resolvedModel: model.id,
		stream: turn.stream,
		peer,
		...gatewayRequestLogFields(bootOpts, turn.apiKey),
	});

	if (!turn.stream) {
		try {
			if (controller.signal.aborted) return aborted();
			const message = await completeSimple(model, context, streamOpts);
			recordGatewayUsage(bootOpts.storage, model, client, message.usage, message.timestamp || undefined);
			if (message.stopReason === "aborted" || message.stopReason === "error") {
				const errorMessage =
					message.errorMessage ??
					(message.stopReason === "aborted" ? "Request was aborted" : "Upstream request failed");
				logger.warn("auth-gateway non-streaming failed", {
					format: wire.label,
					reason: message.stopReason,
					error: errorMessage,
					peer,
				});
				if (message.stopReason === "aborted") {
					return wire.errorResponse(499, "request_aborted", errorMessage);
				}
				const classified = classifyGatewayError(message.errorClassificationMessage ?? errorMessage);
				return turnErrorResponse(turn, classified.status, classified.type, errorMessage);
			}
			return json(
				200,
				wire.encodeResponse(message),
				gatewayResponseHeaders(model, { requestId, costUsd: message.usage.cost.total, startedAt }),
			);
		} catch (error) {
			if (controller.signal.aborted) return aborted();
			const classified = classifyGatewayError(error);
			logger.warn("auth-gateway non-streaming aborted", { format: wire.label, error: classified.message, peer });
			return turnErrorResponse(turn, classified.status, classified.type, classified.message, error);
		} finally {
			// Every non-streaming outcome — answered, upstream error, thrown,
			// client gone — is done with the provider state here.
			lease.release();
		}
	}

	// A streamed turn outlives this function, so the lease, and a scoped
	// client's hold on its account restriction, travel with the event stream and
	// are released when the turn settles. Until that handoff happens, the
	// `finally` below owns them.
	const clientHold = bootOpts.client?.retain();
	const settle = (): void => {
		lease.release();
		clientHold?.();
	};
	let streamOwnsLease = false;
	try {
		let events: AssistantMessageEventStream;
		try {
			if (controller.signal.aborted) return aborted();
			events = streamSimple(model, context, streamOpts);
		} catch (error) {
			const classified = classifyGatewayError(error);
			logger.warn("auth-gateway streamSimple threw", { format: wire.label, error: classified.message, peer });
			return wire.errorResponse(classified.status, classified.type, classified.message);
		}
		if (controller.signal.aborted) return aborted();
		void events
			.result()
			.then(message =>
				recordGatewayUsage(bootOpts.storage, model, client, message.usage, message.timestamp || undefined),
			)
			.catch(() => {})
			.finally(settle);
		streamOwnsLease = true;

		const sseStream = wire.encodeStream(events, {
			signal: controller.signal,
			onCancel: reason => {
				if (!controller.signal.aborted) {
					controller.abort(reason instanceof Error ? reason : new Error("client closed request"));
				}
			},
		});
		return new Response(sseStream, {
			status: 200,
			headers: {
				...gatewayResponseHeaders(model, { requestId }),
				"Content-Type": "text/event-stream; charset=utf-8",
				"Cache-Control": "no-cache",
				Connection: "keep-alive",
				// Disable proxy buffering (nginx and ingress controllers honor this).
				// Without it the SSE stream gets held until the buffer flushes, which
				// stalls the long-thinking-budget calls we exist to support.
				"X-Accel-Buffering": "no",
			},
		});
	} finally {
		if (!streamOwnsLease) settle();
	}
}

async function handleFormatEndpoint(
	route: FormatRoute,
	bootOpts: AuthGatewayRouteOptions,
	req: Request,
	peer: string,
	sessionStates: AuthGatewaySessionStateStore,
): Promise<Response> {
	const begun = await beginGatewayJsonRequest(req, route.module.formatError);
	if (begun instanceof Response) return begun;
	const { startedAt, requestId, controller, body } = begun;

	const modelId = formatRequestModelId(body);
	if (!modelId) {
		return route.module.formatError(400, "invalid_request_error", "Missing top-level `model` field");
	}

	const admission = admitChatModel(bootOpts.resolveModel, modelId, route.api);
	if ("status" in admission) {
		return route.module.formatError(admission.status, "invalid_request_error", admission.message);
	}
	const { model } = admission;
	const client = resolveClientIdentity(req.headers);

	// Parse the wire-format request BEFORE resolving the credential so we
	// have a stable per-conversation `sessionId` to thread into AuthStorage.
	// Sticky-credential tracking and `markUsageLimitReached` both key off
	// this id; without it `getApiKey` would re-roundrobin every request
	// and `markUsageLimitReached` would no-op (it can only mark the
	// credential it last handed out to that session).
	let parsed: ParsedFormatRequest;
	try {
		parsed = parseFormatRequest(route, body, req.headers, model);
	} catch (error) {
		if (controller.signal.aborted) return clientClosedResponse(route);
		const message = error instanceof Error ? error.message : String(error);
		return route.module.formatError(400, "invalid_request_error", message);
	}
	if (controller.signal.aborted) return clientClosedResponse(route);
	const speedRejection = applyStencilSpeed(req.headers, parsed, model, bootOpts.client !== undefined);
	if (speedRejection)
		return route.module.formatError(speedRejection.status, speedRejection.type, speedRejection.message);
	const rejection = formatRouteModelRejection(route, parsed, model);
	if (rejection) return route.module.formatError(400, "invalid_request_error", rejection);

	// Sticky credential id: honour the client's `prompt_cache_key` when
	// supplied (so external session ids align), otherwise derive from
	// modelId + system + tools + first message. Mirrored into
	// streamOpts.sessionId / promptCacheKey by `buildStreamOptions`.
	const clientKey = normalizeClientSessionKey(parsed.options.promptCacheKey);
	const { sessionId, toolsJson } = chatSessionKey(clientKey, parsed.modelId, parsed.context);
	parsed.options.promptCacheKey = sessionId;

	// pi-ai's stream() does NOT consult AuthStorage — the caller (us) is
	// expected to resolve the credential and pass it as `options.apiKey`.
	// For OAuth providers this returns the access token (refreshed via the
	// broker override on AuthStorage when needed).
	const apiKey = await resolveGatewayApiKey(
		bootOpts,
		model,
		sessionId,
		controller.signal,
		peer,
		parsed.options.serviceTier,
	);
	if (controller.signal.aborted) return clientClosedResponse(route);
	if ("status" in apiKey) return route.module.formatError(apiKey.status, apiKey.type, apiKey.message);

	const streamOpts = buildStreamOptions(parsed, model, controller.signal);
	// Only the upstream-bound options: `encodeStream` reads the caller's parsed
	// request, and the Anthropic encoder answers its `anthropic-beta`.
	applyCallerTrust(streamOpts, req, bootOpts.client !== undefined);
	if (bootOpts.fetch) streamOpts.fetch = bootOpts.fetch;
	// The transport sends a refused request to another model itself.
	if (bootOpts.retryRateLimits !== undefined) streamOpts.retryRateLimits = bootOpts.retryRateLimits;
	// Per-session provider learning (sticky strict-tools / fast-mode / thinking
	// fallbacks, Codex transport sessions). Owned by this gateway instance: the
	// map is non-serializable, so no client can supply it and every turn would
	// otherwise re-learn each lesson from a fresh upstream rejection. The lease
	// keeps the entry out of reach of eviction until this request is done with
	// it, so it MUST be released on every exit path.
	const lease = sessionStates.acquire({
		clientKey,
		model,
		context: parsed.context,
		toolsJson,
		account: resolveGatewayAccount(apiKey),
		client: bootOpts.client?.name,
	});
	streamOpts.providerSessionState = lease.states;
	let siblingRetryAtMs: number | undefined;
	streamOpts.apiKey = buildGatewayApiKeyResolver(
		bootOpts,
		model,
		sessionId,
		apiKey,
		controller.signal,
		route.label,
		peer,
		resolved => lease.updateAccount(resolveGatewayAccount(resolved)),
		retryAtMs => {
			siblingRetryAtMs = retryAtMs;
		},
	);

	return runGatewayTurn({
		bootOpts,
		model,
		client,
		context: parsed.context,
		streamOpts,
		stream: parsed.stream,
		modelId: parsed.modelId,
		apiKey,
		siblingRetryAtMs: () => siblingRetryAtMs,
		lease,
		controller,
		requestId,
		startedAt,
		peer,
		wire: {
			label: route.label,
			errorResponse: route.module.formatError,
			encodeResponse: message => route.module.encodeResponse(message, parsed.modelId),
			encodeStream: (events, control) => route.module.encodeStream(events, parsed.modelId, parsed.options, control),
		},
	});
}

/**
 * Pi-native fast path: `POST /v1/pi/stream`. Accepts the canonical pi-ai
 * `Context` directly (no wire-format round-trip) and emits a bandwidth-shrunk
 * event stream matching `pi-agent`'s `streamProxy`. Skips the OpenAI /
 * Anthropic / Responses translation layers — those exist to bridge foreign
 * SDKs (llm-git, anthropic-sdk, openai-sdk), and bridging back to pi-native
 * just to bridge forward again is wasted work.
 *
 * Every other gateway concern (bearer auth, model resolve, credential fetch,
 * abort mirroring, codex temperature/topP strip, prefix-cache key derivation,
 * Claude-Code OAuth shaping inside `streamSimple`) still applies — only
 * `parseRequest`/`encodeResponse`/`encodeStream` differ from the format-endpoint
 * path.
 */
async function handlePiNative(
	bootOpts: AuthGatewayRouteOptions,
	req: Request,
	peer: string,
	sessionStates: AuthGatewaySessionStateStore,
): Promise<Response> {
	const begun = await beginGatewayJsonRequest(req, noStoreErrorResponse);
	if (begun instanceof Response) return begun;
	const { startedAt, requestId, controller, aborted } = begun;

	let parsed: piNative.PiNativeParsedRequest;
	try {
		parsed = piNative.parseRequest(begun.body, req.headers);
	} catch (error) {
		if (controller.signal.aborted) return aborted();
		const message = error instanceof Error ? error.message : String(error);
		return noStoreErrorResponse(400, "invalid_request_error", message);
	}

	const admission = admitChatModel(bootOpts.resolveModel, parsed.modelId);
	if ("status" in admission) return noStoreErrorResponse(admission.status, "invalid_request_error", admission.message);
	const { model } = admission;
	const client = resolveClientIdentity(req.headers);
	// Pi-native already parsed `streamOpts.sessionId` (when set by the
	// client); fall back to the derived key so credential-stickiness lines
	// up with cache-prefix stickiness — same identity used for both means
	// the next turn of this conversation reuses the same credential until
	// it hits a usage cap, then markUsageLimitReached can hand off.
	const clientKey = normalizeClientSessionKey(parsed.options.sessionId);
	const { sessionId, toolsJson } = chatSessionKey(clientKey, parsed.modelId, parsed.context);
	parsed.options.sessionId = sessionId;

	const apiKey = await resolveGatewayApiKey(
		bootOpts,
		model,
		sessionId,
		controller.signal,
		peer,
		parsed.options.serviceTier,
	);
	if (controller.signal.aborted) return aborted();
	if ("status" in apiKey) return noStoreErrorResponse(apiKey.status, apiKey.type, apiKey.message);

	// Per-session provider learning, owned by this gateway instance. The map is
	// non-serializable, so `parseRequest` cannot accept one from the wire and
	// every turn would otherwise re-learn each lesson from a fresh upstream
	// rejection. The lease keeps the entry out of reach of eviction until this
	// request is done with it, so it MUST be released on every exit path.
	const lease = sessionStates.acquire({
		clientKey,
		model,
		context: parsed.context,
		toolsJson,
		account: resolveGatewayAccount(apiKey),
		client: bootOpts.client?.name,
	});
	// Build the SimpleStreamOptions actually handed to `streamSimple`, then
	// normalize thinking against the resolved model. The sampling strip mirrors
	// `buildStreamOptions` — backends with `supportsSamplingParams: false` 400 on them (#3117).
	const streamOpts: SimpleStreamOptions = {
		...parsed.options,
		signal: controller.signal,
		cursorExternalToolExecutor: true,
		providerSessionState: lease.states,
	};
	normalizeGatewayThinking(model, streamOpts);
	if (bootOpts.fetch) streamOpts.fetch = bootOpts.fetch;
	let siblingRetryAtMs: number | undefined;
	streamOpts.apiKey = buildGatewayApiKeyResolver(
		bootOpts,
		model,
		sessionId,
		apiKey,
		controller.signal,
		"pi-native",
		peer,
		resolved => lease.updateAccount(resolveGatewayAccount(resolved)),
		retryAtMs => {
			siblingRetryAtMs = retryAtMs;
		},
	);
	if (model.compat && "supportsSamplingParams" in model.compat && model.compat.supportsSamplingParams === false) {
		delete streamOpts.temperature;
		delete streamOpts.topP;
		delete streamOpts.topK;
		delete streamOpts.minP;
		delete streamOpts.stopSequences;
		delete streamOpts.presencePenalty;
		delete streamOpts.frequencyPenalty;
		delete streamOpts.repetitionPenalty;
	}
	applyCallerTrust(streamOpts, req, bootOpts.client !== undefined);
	if (bootOpts.retryRateLimits !== undefined) streamOpts.retryRateLimits = bootOpts.retryRateLimits;
	streamOpts.sessionId = sessionId;

	return runGatewayTurn({
		bootOpts,
		model,
		client,
		context: parsed.context,
		streamOpts,
		stream: parsed.stream,
		modelId: parsed.modelId,
		apiKey,
		siblingRetryAtMs: () => siblingRetryAtMs,
		lease,
		controller,
		requestId,
		startedAt,
		peer,
		wire: {
			label: "pi-native",
			errorResponse: noStoreErrorResponse,
			encodeResponse: message => ({ message }),
			encodeStream: (events, control) => piNative.encodeStream(events, parsed.modelId, parsed.options, control),
		},
	});
}

/**
 * Snapshot of `GET /v1/usage` — `fetchUsageReports` already caches reports at
 * a 5-minute per-credential TTL (with jitter, plus last-good fallback on
 * failure) inside `AuthStorage`, so this handler is a thin wrapper that
 * surfaces the same data to HTTP callers (notably the macOS usage widget).
 */
async function handleUsage(opts: AuthGatewayRouteOptions, signal: AbortSignal): Promise<Response> {
	const reports = (await opts.storage.usage.reports?.({ signal })) ?? [];
	// Drop the heavy provider-specific `raw` payload — UI consumers only need
	// `limits` + `metadata`. Match the broker's `/v1/usage` shape so a single
	// client struct (Swift widget, llm-git, ...) works against either endpoint.
	const trimmed = reports
		.filter(report => !opts.excludeProviders?.has(report.provider))
		.map(({ raw: _raw, ...rest }) => rest);
	return json(200, { generatedAt: Date.now(), reports: trimmed });
}

/**
 * Per-credential health probe surfaced on `GET /v1/credentials/check`. Tells
 * the caller exactly which row in their broker is producing 401s — the
 * aggregate `/v1/usage` endpoint silently drops failed credentials, which is
 * the wrong shape when you're diagnosing auth.
 *
 * The probe is sequential (one credential at a time) to avoid synchronized
 * N-account fan-out tripping per-IP rate limits on provider `/usage`
 * endpoints. For multi-account pools that's the difference between getting
 * a clean diagnosis and getting a 429 storm.
 */
async function handleCredentialsCheck(opts: AuthGatewayRouteOptions, signal: AbortSignal): Promise<Response> {
	const credentials = await opts.storage.health.check({ signal, excludeProviders: opts.excludeProviders });
	return json(200, { generatedAt: Date.now(), credentials });
}

/**
 * Row shape for `GET /v1/models`. Beyond the OpenAI-standard `id`/`object`/
 * `owned_by`, rows advertise the catalog metadata OpenAI-compatible clients
 * (omp's own proxy discovery, Zed's openai_compatible provider, ...) read to
 * size and capability-gate discovered models: `context_length`,
 * `max_output_tokens`, `input_modalities`, and `supports_tools` (only emitted
 * when the catalog explicitly reports `false`; absent means usable). `kind` is
 * emitted for non-chat rows (`judge`, `image`, `tts`, `stt`, `embedding`,
 * `rerank`, `video`) so clients can keep them off chat routes; absent means chat.
 */
interface ModelListRow {
	id: string;
	object: "model";
	owned_by: string;
	api: Api;
	kind?: ModelKind;
	display_name: string;
	context_length?: number;
	max_output_tokens?: number;
	input_modalities: ("text" | "image" | "audio")[];
	supports_tools?: boolean;
}

/** Every served model once, keyed by `provider/id`; the first listing of a key wins. */
function* uniqueListedModels(opts: AuthGatewayRouteOptions): Generator<Model<Api>> {
	const seen = new Set<string>();
	for (const model of opts.listModels?.() ?? []) {
		const id = `${model.provider}/${model.id}`;
		if (seen.has(id)) continue;
		seen.add(id);
		yield model;
	}
}

function handleModelsList(opts: AuthGatewayRouteOptions): Response {
	const data: ModelListRow[] = [];
	for (const model of uniqueListedModels(opts)) {
		const row: ModelListRow = {
			id: `${model.provider}/${model.id}`,
			object: "model",
			owned_by: model.provider,
			api: model.api,
			display_name: model.name,
			// The gateway's chat parsers take no video.
			input_modalities: model.input.filter(modality => modality !== "video"),
		};
		if (modelKind(model) !== "chat") row.kind = modelKind(model);
		if (model.contextWindow != null) row.context_length = model.contextWindow;
		if (model.maxTokens != null) row.max_output_tokens = model.maxTokens;
		if (model.supportsTools === false) row.supports_tools = false;
		data.push(row);
	}
	return json(200, { object: "list", data });
}

/** `GET /v1/pi/models`: the `/v1/models` catalog as specs, from which pi-native clients build their rosters. */
function handlePiNativeModelsList(opts: AuthGatewayRouteOptions): Response {
	const body: PiNativeModelsResponse = { models: [...uniqueListedModels(opts)].map(toPiNativeModelSpec) };
	return json(200, body);
}

/** `GET /v1/videos/:id` (poll) and `GET /v1/videos/:id/content` (download); group 1 = id, group 2 = `/content`. */
const VIDEO_JOB_PATH = /^\/v1\/videos\/([^/]+)(\/content)?$/;

// Only exact static routes are safe to include in unauthorized request logs.
// Dynamic video IDs and unknown paths may carry credentials.
const LOGGABLE_PATHS: Record<string, true> = {
	"/v1/tunnel": true,
	"/v1/usage": true,
	"/v1/credentials/check": true,
	"/v1/pi/stream": true,
	"/v1/systemone": true,
	"/alpha/decisions": true,
	"/v1/images/generations": true,
	"/v1/images": true,
	"/v1/images/edits": true,
	"/v1/audio/speech": true,
	"/v1/audio/transcriptions": true,
	"/v1/embeddings": true,
	"/v1/rerank": true,
	"/v1/spotlight": true,
	"/v1/videos": true,
	"/v1/models": true,
	"/v1/pi/models": true,
};

/**
 * Upgrade headers a tunnel socket's virtual requests carry, as the caller's HTTP requests would;
 * `x-omp-*` keeps a pi-native client's usage attribution (`resolveClientIdentity` in `http.ts`).
 */
const TUNNEL_CALLER_HEADERS = [
	"authorization",
	"x-api-key",
	"user-agent",
	"x-stencil-client",
	"x-omp-install-id",
	"x-omp-hostname",
	"x-omp-app",
];

/** Only static routes reach logs verbatim; dynamic or unknown paths may carry caller-supplied secrets. */
function loggablePath(pathname: string): string {
	return Object.hasOwn(FORMAT_ROUTES, pathname) || Object.hasOwn(LOGGABLE_PATHS, pathname) ? pathname : "<unrouted>";
}

/** What a transport decides for one request, beyond the request itself and its client. */
export interface AuthGatewayRequestOptions {
	/** `false`: a rate limit ends this request after one attempt; see `AuthGatewayRouteOptions.retryRateLimits`. */
	retryRateLimits?: boolean;
}

/** The gateway's `/v1/*` routes, for a transport that has already admitted the caller. */
export interface AuthGatewayRouter {
	/**
	 * Answers one request; `peer` names the caller in logs, `client` is the
	 * scoped client the transport admitted, if any, and `request` what the
	 * transport decided for this request alone. Never rejects: a crashed route
	 * answers 500.
	 */
	route(
		req: Request,
		peer: string,
		client?: AuthGatewayClientScope,
		request?: AuthGatewayRequestOptions,
	): Promise<Response>;
	/**
	 * Closes the retained provider session state (Codex WebSockets, GitLab Duo
	 * workflows), whose sockets and timers would otherwise keep the process alive.
	 */
	close(): void;
}

/** Why a scoped client cannot read `/v1/usage` or `/v1/credentials/check`: both cover every account the gateway holds. */
const GATEWAY_WIDE_ROUTE = "client tokens cannot read gateway-wide usage or credential health";

/**
 * Route options for a request from scoped `client`. Its models narrow
 * `resolveModel` and `listModels`, so every route refuses a model outside them
 * as unknown before any credential lookup; `client` itself binds the
 * request's credential lookups (see `dispatch.ts`).
 */
function scopeRouteOptions(opts: AuthGatewayRouteOptions, client: AuthGatewayClientScope): AuthGatewayRouteOptions {
	if (!client.limitsModels) return { ...opts, client };
	const { resolveModel, listModels } = opts;
	return {
		...opts,
		client,
		resolveModel: (id, options) => {
			const accepts = (model: Model<Api>): boolean => client.allows(model) && (options?.accepts?.(model) ?? true);
			const model = resolveModel(id, { ...options, accepts });
			// Checked again so a resolver that ignores `accepts` still never serves a refused model.
			return model && accepts(model) ? model : undefined;
		},
		listModels: listModels && (() => [...listModels()].filter(model => client.allows(model))),
	};
}

/**
 * The gateway's routes over `hostOpts`, owning their per-session provider state:
 * two routers in one process never share (or tear down) each other's.
 */
export function createAuthGatewayRouter(hostOpts: AuthGatewayRouteOptions): AuthGatewayRouter {
	const sessionStates = new AuthGatewaySessionStateStore();
	const route = async (
		req: Request,
		peer: string,
		client?: AuthGatewayClientScope,
		request?: AuthGatewayRequestOptions,
	): Promise<Response> => {
		const pathname = new URL(req.url).pathname;
		const scoped = client ? scopeRouteOptions(hostOpts, client) : hostOpts;
		const opts =
			request?.retryRateLimits === undefined ? scoped : { ...scoped, retryRateLimits: request.retryRateLimits };
		try {
			// Aggregated usage — backed by AuthStorage's 5-min per-credential cache.
			// Same shape as the broker's `/v1/usage`, so widget/llm-git speak to either with the
			// same client struct.
			if (req.method === "GET" && pathname === "/v1/usage") {
				if (client) return json(403, { error: GATEWAY_WIDE_ROUTE });
				return await handleUsage(opts, req.signal);
			}

			// Per-credential auth probe — diagnoses which row in a multi-account
			// pool is producing 401s. Aggregated `/v1/usage` silently drops failed
			// credentials, so we need a separate endpoint that captures errors.
			if (req.method === "GET" && pathname === "/v1/credentials/check") {
				if (client) return json(403, { error: GATEWAY_WIDE_ROUTE });
				return await handleCredentialsCheck(opts, req.signal);
			}

			// Provider-format dispatch.
			const formatRoute = FORMAT_ROUTES[pathname];
			if (formatRoute && req.method === "POST") {
				return await handleFormatEndpoint(formatRoute, opts, req, peer, sessionStates);
			}

			// Pi-native fast path. Same auth + provider plumbing as the
			// foreign-wire routes, just without the wire-format translation.
			if (req.method === "POST" && pathname === "/v1/pi/stream") {
				return await handlePiNative(opts, req, peer, sessionStates);
			}

			// TypeSafe System One judgments (jev). TypeSafe SDKs and omp's own
			// judge point `TYPESAFE_BASE_URL` at the gateway; OpenRouter SDKs
			// reach the same handler through their Decisions path.
			if (req.method === "POST" && (pathname === "/v1/systemone" || pathname === "/alpha/decisions")) {
				return await handleSystemOne(opts, req, peer);
			}

			// Image generation: OpenAI `/v1/images/generations` + OpenRouter `/v1/images`
			// (JSON), and OpenAI multipart / OpenRouter JSON edits.
			if (req.method === "POST" && (pathname === "/v1/images/generations" || pathname === "/v1/images")) {
				return await handleImageGenerations(opts, req, peer);
			}
			if (req.method === "POST" && pathname === "/v1/images/edits") {
				return await handleImageEdits(opts, req, peer);
			}

			// Text-to-speech, OpenAI/OpenRouter wire; answers raw audio bytes.
			if (req.method === "POST" && pathname === "/v1/audio/speech") {
				return await handleSpeech(opts, req, peer);
			}

			// Speech-to-text, OpenAI multipart or OpenRouter JSON base64 wire.
			if (req.method === "POST" && pathname === "/v1/audio/transcriptions") {
				return await handleTranscriptions(opts, req, peer);
			}

			// Embeddings, OpenAI wire (OpenRouter is compatible).
			if (req.method === "POST" && pathname === "/v1/embeddings") {
				return await handleEmbeddings(opts, req, peer);
			}

			// Rerank, OpenRouter wire.
			if (req.method === "POST" && pathname === "/v1/rerank") {
				return await handleRerank(opts, req, peer);
			}

			// Spotlight ranking and access checks use the gateway's Stencil Cloud credential.
			if (pathname === "/v1/spotlight" && (req.method === "POST" || req.method === "GET")) {
				return await handleSpotlight(opts, req, peer);
			}

			// Video generation, OpenRouter's asynchronous wire: submit, then poll
			// and download by the gateway-issued job id (stateless — the id
			// encodes provider, model, and upstream job).
			if (req.method === "POST" && pathname === "/v1/videos") {
				return await handleVideoSubmit(opts, req, peer);
			}
			const videoJob = req.method === "GET" ? VIDEO_JOB_PATH.exec(pathname) : null;
			if (videoJob) {
				const gatewayId = decodeURIComponent(videoJob[1]);
				const handler = videoJob[2] ? handleVideoContent : handleVideoPoll;
				return await handler(opts, req, peer, gatewayId);
			}

			// Model catalog.
			if (req.method === "GET" && pathname === "/v1/models") {
				return handleModelsList(opts);
			}
			if (req.method === "GET" && pathname === "/v1/pi/models") {
				return handlePiNativeModelsList(opts);
			}

			// Route-table miss: no format module to defer to, so we emit a
			// plain JSON 404 rather than guessing at a protocol-specific envelope.
			return json(404, { error: `No route: ${req.method} ${pathname}` });
		} catch (error) {
			logger.error("auth-gateway handler crashed", {
				method: req.method,
				path: loggablePath(pathname),
				peer,
				error: String(error),
			});
			return json(500, { error: "internal error" });
		}
	};
	return { route, close: () => sessionStates.close() };
}

export function startAuthGateway(opts: AuthGatewayBootOptions): AuthGatewayServerHandle {
	const bind = parseBind(opts.bind ?? DEFAULT_AUTH_GATEWAY_BIND);
	const tokens = new Set<string>(opts.bearerTokens);
	const clients = new AuthGatewayClientTable(opts.storage.sessions, tokens);
	if (opts.clients) clients.set(opts.clients);
	// A client table, even an empty one, keeps bearer auth on without a gateway token.
	let requireBearer = tokens.size > 0 || opts.clients !== undefined;
	const version = opts.version;
	const router = createAuthGatewayRouter(opts);
	const tunnel = new AuthGatewayTunnel(router.route, [...Object.keys(FORMAT_ROUTES), "/v1/pi/stream"], opts.tunnel);

	const server = Bun.serve<AuthGatewayTunnelSocket>({
		hostname: bind.hostname,
		port: bind.port,
		websocket: tunnel.websocket,
		fetch: async (req, server): Promise<Response | undefined> => {
			const url = new URL(req.url);
			const pathname = url.pathname;
			const socketPeer = server.requestIP(req)?.address ?? "unknown";
			// CORS preflight is always answered without auth — browsers send
			// preflights pre-authentication and a 401 here breaks the actual
			// request before the bearer is ever attached.
			if (req.method === "OPTIONS") {
				return new Response(null, { status: 204, headers: corsHeaders(req) });
			}
			if (req.method === "GET" && pathname === "/healthz") {
				return withCors(json(200, { ok: true, version }), req);
			}
			let client: AuthGatewayClientScope | undefined;
			let misplaceable: ReadonlySet<string> = tokens;
			if (requireBearer && !(tokens.size > 0 && isAuthorized(req, tokens))) {
				const bearer = readBearerToken(req);
				client = bearer === undefined ? undefined : clients.authenticate(bearer);
				if (bearer === undefined || client === undefined) {
					logger.info("auth-gateway request unauthorized", {
						method: req.method,
						path: loggablePath(pathname),
						peer: socketPeer,
					});
					return withCors(json(401, { error: "unauthorized" }), req);
				}
				// Client tokens are configured as digests; the presented one is the only one held in full.
				misplaceable = new Set([...tokens, bearer]);
			}
			if (hasMisplacedBearer(req, url, misplaceable)) {
				return withCors(json(400, { error: "gateway bearer token outside Authorization" }), req);
			}
			const peer = resolvePeer(req, socketPeer, opts.trustProxyHeaders);
			// The delta tunnel: every REQ on the socket is routed below as if it had been POSTed.
			if (req.method === "GET" && pathname === "/v1/tunnel") {
				if (!AuthGatewayTunnel.accepts(req)) {
					return withCors(json(426, { error: `WebSocket upgrade to ${TUNNEL_SUBPROTOCOL} required` }), req);
				}
				const bearer = readBearerToken(req);
				const gatewayToken = tokens.size > 0 && isAuthorized(req, tokens);
				const headers: Record<string, string> = {};
				for (const name of TUNNEL_CALLER_HEADERS) {
					const value = req.headers.get(name);
					if (value !== null) headers[name] = value;
				}
				const socket = new AuthGatewayTunnelSocket({
					peer,
					origin: url.origin,
					headers,
					// Checked again each turn, as each HTTP request is: a client removed mid-socket is refused next turn.
					admit: () => {
						if (!requireBearer || gatewayToken) return { release: () => {} };
						const current = bearer === undefined ? undefined : clients.authenticate(bearer);
						return current && { client: current, release: current.retain() };
					},
				});
				const upgraded = server.upgrade(req, {
					data: socket,
					headers: { "Sec-WebSocket-Protocol": TUNNEL_SUBPROTOCOL },
				});
				return upgraded ? undefined : withCors(json(400, { error: "WebSocket upgrade failed" }), req);
			}
			if (!client) return withCors(await router.route(req, peer), req);
			// Taken in the tick `authenticate` ran, so a reload cannot lift the restriction first.
			const release = client.retain();
			try {
				return withCors(await router.route(req, peer, client), req);
			} finally {
				release();
			}
		},
		// Max-out Bun's idle timeout. Long thinking-budget calls can sit idle
		// for minutes before the first token arrives; the default kills them.
		idleTimeout: 255,
	});

	const boundHost = server.hostname ?? bind.hostname;
	const boundPort = server.port ?? bind.port;
	return {
		url: `http://${boundHost}:${boundPort}`,
		port: boundPort,
		hostname: boundHost,
		close: async () => {
			tunnel.close();
			server.stop(true);
			// Drain after the listener is down: the retained provider states own
			// sockets and timers (Codex WebSockets, GitLab Duo workflows), so the
			// process can't settle until each one is closed.
			router.close();
			clients.close();
		},
		setClients: list => {
			clients.set(list);
			requireBearer = true;
		},
	};
}
