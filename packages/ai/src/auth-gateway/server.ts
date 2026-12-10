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
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import { classifyGatewayError } from "../error/gateway";
import * as anthropicMessages from "../providers/anthropic-messages-server";
import * as openaiChat from "../providers/openai-chat-server";
import * as openaiResponses from "../providers/openai-responses-server";
import * as piNative from "../providers/pi-native-server";
import { completeSimple, streamSimple } from "../stream";
import type { ResolvedApiKey } from "../auth-retry";
import type { Api, AssistantMessage, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from "../types";
import type { ClientUsageIdentity } from "../usage";
import { deterministicUuid } from "../utils/deterministic-id";
import { parseBind } from "../utils/parse-bind";
import { resolvePeer } from "../utils/resolve-peer";
import { applyCallerTrust } from "./caller-options";
import { type AuthGatewayClientScope, AuthGatewayClientTable } from "./clients";
import {
	type AuthGatewayBootOptions,
	type AuthGatewayRouteOptions,
	buildGatewayApiKeyResolver,
	gatewayRequestLogFields,
	normalizeClientSessionKey,
	recordGatewayUsage,
	resolveGatewayAccount,
	resolveGatewayApiKey,
} from "./dispatch";
import {
	beginGatewayJsonRequest,
	codedErrorResponse,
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
import { handleEmbeddings } from "./routes/embeddings";
import { handleImageEdits, handleImageGenerations } from "./routes/images";
import { handleRerank } from "./routes/rerank";
import { handleSpeech } from "./routes/speech";
import { handleSpotlight } from "./routes/spotlight";
import { handleSystemOne } from "./routes/systemone";
import { handleTranscriptions } from "./routes/transcriptions";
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

/**
 * The client's `response_format` when it asks for structured output
 * (`json_object` / `json_schema`), or `undefined` when absent or `{type:"text"}`
 * (the default every API already serves).
 */
function structuredResponseFormat(responseFormat: unknown): unknown {
	if (responseFormat === undefined) return undefined;
	if (typeof responseFormat === "object" && responseFormat !== null && "type" in responseFormat) {
		if (responseFormat.type === "text") return undefined;
	}
	return responseFormat;
}

/**
 * Structured output is forwarded only to Chat Completions upstreams, which take
 * `response_format` verbatim. Any other wire would return unconstrained text as
 * a 200, so the request is rejected and the caller can fall back on purpose.
 */
function responseFormatUnsupported(model: Model<Api>): string {
	return `response_format (structured output) is not supported by ${model.provider}/${model.id} (${model.api}); put the schema in the prompt or force a tool call instead`;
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
	if (options.explicitThinkingBudgetTokens !== undefined) {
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
		// The route already rejected non-Chat-Completions models; a provider
		// shim can still re-route the wire (Kimi / Cloudflare to Anthropic), so
		// check the model the payload is actually built for.
		opts.onPayload = (payload, payloadModel = model) => {
			if (payloadModel.api !== "openai-completions") {
				throw new AIError.ValidationError(responseFormatUnsupported(payloadModel));
			}
			return { ...(payload as Record<string, unknown>), response_format: responseFormat };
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
	lease: AuthGatewaySessionStateLease;
	controller: AbortController;
	requestId: string;
	startedAt: number;
	peer: string;
	wire: GatewayTurnWire;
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
				return wire.errorResponse(classified.status, classified.type, errorMessage);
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
			return wire.errorResponse(classified.status, classified.type, classified.message);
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

	// All three supported wire formats put the model id on a top-level `model`
	// field. Read it without running the full strict schema so the route can
	// produce a coherent error envelope when the model id is missing.
	const modelId =
		typeof body === "object" && body !== null && typeof (body as { model?: unknown }).model === "string"
			? (body as { model: string }).model
			: undefined;
	if (!modelId) {
		return route.module.formatError(400, "invalid_request_error", "Missing top-level `model` field");
	}

	const model = bootOpts.resolveModel(modelId, { api: route.api });
	if (!model) {
		return route.module.formatError(404, "invalid_request_error", `Unknown model: ${modelId}`);
	}
	const kindRejection = chatRouteRejection(model);
	if (kindRejection) return route.module.formatError(400, "invalid_request_error", kindRejection);
	const client = resolveClientIdentity(req.headers);

	// Parse the wire-format request BEFORE resolving the credential so we
	// have a stable per-conversation `sessionId` to thread into AuthStorage.
	// Sticky-credential tracking and `markUsageLimitReached` both key off
	// this id; without it `getApiKey` would re-roundrobin every request
	// and `markUsageLimitReached` would no-op (it can only mark the
	// credential it last handed out to that session).
	let parsed: ParsedFormatRequest;
	try {
		parsed = route.module.parseRequest(body, req.headers);
		if (route.module === openaiChat) openaiChat.adoptReplayedGeminiSignatures(parsed.context, model);
	} catch (error) {
		if (controller.signal.aborted) return clientClosedResponse(route);
		const message = error instanceof Error ? error.message : String(error);
		return route.module.formatError(400, "invalid_request_error", message);
	}
	if (controller.signal.aborted) return clientClosedResponse(route);
	if (model.api !== "openai-completions" && structuredResponseFormat(parsed.options.responseFormat) !== undefined) {
		return route.module.formatError(400, "invalid_request_error", responseFormatUnsupported(model));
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
		return route.module.formatError(
			400,
			"invalid_request_error",
			"OpenAI image file IDs in tool outputs require a Responses-compatible upstream model",
		);
	}

	// Sticky credential id: honour the client's `prompt_cache_key` when
	// supplied (so external session ids align), otherwise derive from
	// modelId + system + tools + first message. Mirrored into
	// streamOpts.sessionId / promptCacheKey by `buildStreamOptions`.
	const clientKey = normalizeClientSessionKey(parsed.options.promptCacheKey);
	const toolsJson = clientKey === undefined ? serializeTools(parsed.context) : undefined;
	const sessionId = clientKey ?? deriveSessionId(parsed.modelId, parsed.context, toolsJson);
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
	streamOpts.apiKey = buildGatewayApiKeyResolver(
		bootOpts,
		model,
		sessionId,
		apiKey,
		controller.signal,
		route.label,
		peer,
		resolved => lease.updateAccount(resolveGatewayAccount(resolved)),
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

	const model = bootOpts.resolveModel(parsed.modelId);
	if (!model) {
		return noStoreErrorResponse(404, "invalid_request_error", `Unknown model: ${parsed.modelId}`);
	}
	const kindRejection = chatRouteRejection(model);
	if (kindRejection) return noStoreErrorResponse(400, "invalid_request_error", kindRejection);
	const client = resolveClientIdentity(req.headers);
	// Pi-native already parsed `streamOpts.sessionId` (when set by the
	// client); fall back to the derived key so credential-stickiness lines
	// up with cache-prefix stickiness — same identity used for both means
	// the next turn of this conversation reuses the same credential until
	// it hits a usage cap, then markUsageLimitReached can hand off.
	const clientKey = normalizeClientSessionKey(parsed.options.sessionId);
	const toolsJson = clientKey === undefined ? serializeTools(parsed.context) : undefined;
	const sessionId = clientKey ?? deriveSessionId(parsed.modelId, parsed.context, toolsJson);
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
	streamOpts.apiKey = buildGatewayApiKeyResolver(
		bootOpts,
		model,
		sessionId,
		apiKey,
		controller.signal,
		"pi-native",
		peer,
		resolved => lease.updateAccount(resolveGatewayAccount(resolved)),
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
	input_modalities: ("text" | "image")[];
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
			input_modalities: model.input,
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

/** Only static routes reach logs verbatim; dynamic or unknown paths may carry caller-supplied secrets. */
function loggablePath(pathname: string): string {
	return Object.hasOwn(FORMAT_ROUTES, pathname) || Object.hasOwn(LOGGABLE_PATHS, pathname) ? pathname : "<unrouted>";
}

/** The gateway's `/v1/*` routes, for a transport that has already admitted the caller. */
export interface AuthGatewayRouter {
	/**
	 * Answers one request; `peer` names the caller in logs, `client` is the
	 * scoped client the transport admitted, if any. Never rejects: a crashed
	 * route answers 500.
	 */
	route(req: Request, peer: string, client?: AuthGatewayClientScope): Promise<Response>;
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

/** Largest request body the router keeps a copy of to resend to a fallback model. */
const MAX_FALLBACK_BODY_BYTES = 32 * 1024 * 1024;
const FALLBACK_BODY_TOO_LARGE = "Request payload exceeds the 32 MiB fallback limit";

/**
 * POST routes whose JSON body names its model in a top-level `model`, so a
 * failed attempt can be resent to another model. `/v1/pi/stream` is not one:
 * its clients are omp's own, which walk their own fallback chains.
 */
const FALLBACK_ROUTES: Record<string, true> = {
	"/v1/chat/completions": true,
	"/v1/messages": true,
	"/v1/responses": true,
	"/v1/systemone": true,
	"/alpha/decisions": true,
	"/v1/images/generations": true,
	"/v1/images": true,
	"/v1/images/edits": true,
	"/v1/audio/speech": true,
	"/v1/audio/transcriptions": true,
	"/v1/embeddings": true,
	"/v1/rerank": true,
};

/** The declared length selects candidates. The actual byte count limits replay. */
function mayFallBack(req: Request, pathname: string, opts: AuthGatewayRouteOptions): boolean {
	if (!opts.fallbackModels || req.method !== "POST" || !Object.hasOwn(FALLBACK_ROUTES, pathname)) return false;
	if (req.headers.get("content-type")?.toLowerCase().startsWith("multipart/")) return false;
	const declared = Number(req.headers.get("content-length"));
	return Number.isSafeInteger(declared) && declared > 0 && declared <= MAX_FALLBACK_BODY_BYTES;
}

/** Each attempt may advance on exhausted credits, rate limits, or server failures (including network errors). */
function canRetryModel(status: number): boolean {
	return status === 402 || status === 429 || (status >= 500 && status < 600);
}

/** A failed request that can move on: its JSON body and the models to resend it to. */
interface FallbackPlan {
	body: Record<string, unknown>;
	fallbacks: Model<Api>[];
}

/**
 * The fallback plan for a request whose `model` failed, from its JSON `body`;
 * undefined when the body names no model to swap or no fallback is left. A
 * fallback must be of the failed model's kind, which the same route serves,
 * and one a scoped client may call.
 */
function fallbackPlan(body: unknown, model: Model<Api>, opts: AuthGatewayRouteOptions): FallbackPlan | undefined {
	if (!isRecord(body) || typeof body.model !== "string" || !opts.fallbackModels) return undefined;
	const kind = modelKind(model);
	const { client } = opts;
	const fallbacks = opts
		.fallbackModels(model)
		.filter(candidate => modelKind(candidate) === kind && (client?.allows(candidate) ?? true));
	return fallbacks.length > 0 ? { body, fallbacks } : undefined;
}

/**
 * The gateway's routes over `hostOpts`, owning their per-session provider state:
 * two routers in one process never share (or tear down) each other's.
 */
export function createAuthGatewayRouter(hostOpts: AuthGatewayRouteOptions): AuthGatewayRouter {
	const sessionStates = new AuthGatewaySessionStateStore();
	const dispatch = async (req: Request, peer: string, opts: AuthGatewayRouteOptions): Promise<Response> => {
		const pathname = new URL(req.url).pathname;
		try {
			// Aggregated usage — backed by AuthStorage's 5-min per-credential cache.
			// Same shape as the broker's `/v1/usage`, so widget/llm-git speak to either with the
			// same client struct.
			if (req.method === "GET" && pathname === "/v1/usage") {
				if (opts.client) return json(403, { error: GATEWAY_WIDE_ROUTE });
				return await handleUsage(opts, req.signal);
			}

			// Per-credential auth probe — diagnoses which row in a multi-account
			// pool is producing 401s. Aggregated `/v1/usage` silently drops failed
			// credentials, so we need a separate endpoint that captures errors.
			if (req.method === "GET" && pathname === "/v1/credentials/check") {
				if (opts.client) return json(403, { error: GATEWAY_WIDE_ROUTE });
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

			// Stencil Spotlight ranking: no catalog model, forwarded to Stencil Cloud
			// under the gateway's stencil.so credential.
			if (req.method === "POST" && pathname === "/v1/spotlight") {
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
	const route = async (req: Request, peer: string, client?: AuthGatewayClientScope): Promise<Response> => {
		const pathname = new URL(req.url).pathname;
		const opts = client ? scopeRouteOptions(hostOpts, client) : hostOpts;
		if (!mayFallBack(req, pathname, opts) || req.bodyUsed || !req.body || req.body.locked) {
			return dispatch(req, peer, opts);
		}
		// Capture only bytes the route reads. Its reader can stop at a smaller limit
		// without waiting for a second consumer or for the end of the upload.
		const replay = new Bun.ArrayBufferSink();
		replay.start();
		let received = 0;
		const bodyStream = req.body.pipeThrough(
			new TransformStream<Uint8Array, Uint8Array>({
				transform(chunk, controller) {
					received += chunk.byteLength;
					if (received > MAX_FALLBACK_BODY_BYTES) {
						controller.error(new RangeError(FALLBACK_BODY_TOO_LARGE));
						return;
					}
					replay.write(chunk);
					controller.enqueue(chunk);
				},
			}),
			{ signal: req.signal },
		);
		const request = new Request(req.url, {
			method: req.method,
			headers: req.headers,
			body: bodyStream,
			signal: req.signal,
		});
		// The model the first attempt ran on, so its chain applies even if a catalog rebuild changes the lookup meanwhile.
		const first: { model?: Model<Api> } = {};
		const failure = await dispatch(request, peer, {
			...opts,
			resolveModel: (id, options) => {
				const resolved = opts.resolveModel(id, options);
				first.model ??= resolved;
				return resolved;
			},
		});
		// Some routes reject a declared length or content type before reading.
		if (!bodyStream.locked) void bodyStream.cancel().catch(() => {});
		if (received > MAX_FALLBACK_BODY_BYTES) {
			const formatError =
				FORMAT_ROUTES[pathname]?.module.formatError ??
				(pathname === "/v1/systemone" || pathname === "/alpha/decisions"
					? noStoreErrorResponse
					: codedErrorResponse);
			return formatError(413, "invalid_request_error", FALLBACK_BODY_TOO_LARGE);
		}
		const model = first.model;
		if (!model || !canRetryModel(failure.status) || req.signal.aborted) {
			return failure;
		}
		let plan: FallbackPlan | undefined;
		try {
			plan = fallbackPlan(JSON.parse(new TextDecoder().decode(replay.end())), model, opts);
		} catch (error) {
			// `route` never rejects: a chain lookup that throws leaves the failure as the answer.
			logger.error("auth-gateway fallback lookup failed", {
				path: loggablePath(pathname),
				peer,
				client: client?.name,
				error: String(error),
			});
			return failure;
		}
		if (!plan) return failure;
		const { body, fallbacks } = plan;
		logger.warn("auth-gateway model failed; trying fallbacks", {
			client: client?.name,
			model: `${model.provider}/${model.id}`,
			status: failure.status,
			fallbacks: fallbacks.map(fallback => `${fallback.provider}/${fallback.id}`),
		});
		const headers = new Headers(req.headers);
		headers.delete("content-length");
		for (const fallback of fallbacks) {
			if (req.signal.aborted) break;
			const id = `${fallback.provider}/${fallback.id}`;
			let attempt: Request;
			try {
				attempt = new Request(req.url, {
					method: req.method,
					headers,
					body: JSON.stringify({ ...body, model: id }),
					signal: req.signal,
				});
			} catch {
				// Valid JSON can be too deeply nested to serialize for a retry.
				return failure;
			}
			// Use the chain's model so its upstream pin reaches the provider.
			const response = await dispatch(attempt, peer, {
				...opts,
				resolveModel: (requested, options) => (requested === id ? fallback : opts.resolveModel(requested, options)),
			});
			if (response.status < 400) {
				await failure.body?.cancel().catch(() => {});
				return response;
			}
			logger.warn("auth-gateway fallback model failed", {
				client: client?.name,
				model: id,
				status: response.status,
			});
			await response.body?.cancel().catch(() => {});
			if (!canRetryModel(response.status)) break;
		}
		return failure;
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

	const server = Bun.serve({
		hostname: bind.hostname,
		port: bind.port,
		fetch: async (req, server): Promise<Response> => {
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
