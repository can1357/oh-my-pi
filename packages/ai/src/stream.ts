import * as crypto from "node:crypto";
import { Effort, type StandardEffort } from "@oh-my-pi/pi-catalog/effort";
import {
	hasVertexUrlTemplate,
	isVertexAnthropicRawPredictUrl,
	isVertexExpressOpenAIUrl,
	isVertexRawPredictUrl,
	resolveVertexEndpointHost,
	vertexUrlTemplateValues,
} from "@oh-my-pi/pi-catalog/hosts";
import {
	defaultSupportedEffort,
	GOOGLE_THINKING_BUDGETS,
	mapEffortToAnthropicAdaptiveEffort,
	mapEffortToGoogleThinkingLevel,
	minimumSupportedEffort,
	requireSupportedEffort,
	resolveWireModelId,
	withoutUnverifiedThinking,
} from "@oh-my-pi/pi-catalog/model-thinking";
import { authPolicyFor } from "@oh-my-pi/pi-catalog/compat/auth";
import { isKimiCodeEndpoint } from "@oh-my-pi/pi-catalog/compat/kimi-code";
import { resolveSamplingParameters } from "@oh-my-pi/pi-catalog/compat/resolve";
import { $env, logger } from "@oh-my-pi/pi-utils";
import { getCustomApi } from "./api-registry";
import {
	type ApiKey,
	type ApiKeyResolution,
	createAuthRetryKeyState,
	isApiKeyResolver,
	preferAuthRetryError,
	resolvedApiKeyBearer,
	resolveNextAuthRetryKey,
	SERVICE_TIER_UNAVAILABLE_FEATURE,
	withRequestServiceTier,
} from "./auth-retry";
import { withProbedThinking } from "./thinking-probe";
import { getEnvApiKey } from "./env-api-key";
import * as AIError from "./error";
import { ProviderHttpError } from "./error";
import { assertProviderEnabled } from "./registry/oauth";
import { isConcurrencyCapExclusion, isUsageLimitOutcome } from "./error/rate-limit";
import type { BedrockOptions } from "./providers/amazon-bedrock";
import { mergeHeaders } from "./providers/anthropic-headers";
import { reachesOfficialEndpoint } from "./providers/anthropic-state";
import type { AnthropicOptions } from "./providers/anthropic";
import type { AntigravityCliOptions } from "./providers/antigravity-cli";
import type { AppleFoundationModelsOptions } from "./providers/apple-foundation-models";
import type { CursorOptions } from "./providers/cursor";
import type { DevinOptions } from "./providers/devin";
import { type FactoryDroidOptions, streamFactoryDroid } from "./providers/factory-droid";
import { streamGitLabDuo } from "./providers/gitlab-duo";
import { type GitLabDuoWorkflowOptions, streamGitLabDuoWorkflow } from "./providers/gitlab-duo-workflow";
import type { GoogleOptions } from "./providers/google";
import { getVertexAccessToken } from "./providers/google-auth";
import type { GoogleInteractionsOptions } from "./providers/google-interactions";
import type { GoogleVertexOptions } from "./providers/google-vertex";
import { streamKimi } from "./providers/kimi";
import type { KiroOptions } from "./providers/kiro/stream";
import type { OllamaChatOptions } from "./providers/ollama";
import type { OpenAICompletionsOptions } from "./providers/openai-completions";
import { streamPiNative } from "./providers/pi-native-client";
import { streamSynthetic } from "./providers/synthetic";
import {
	streamAnthropic,
	streamAntigravityCli,
	streamAppleFoundationModels,
	streamAzureOpenAIResponses,
	streamBedrock,
	streamCursor,
	streamDevin,
	streamGoogle,
	streamGoogleInteractions,
	streamGoogleVertex,
	streamKiro,
	streamOllama,
	streamOpenAICodexResponses,
	streamOpenAICompletions,
	streamOpenAIResponses,
} from "./providers/register-builtins";
import { getProviderHooks } from "./provider-hooks";
import { getProviderDefinition } from "./registry";
import type { PreparedProviderRequest } from "./registry/types";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	FetchImpl,
	Model,
	OptionsForApi,
	SimpleStreamOptions,
	StreamOptions,
	ThinkingBudgets,
	ToolChoice,
} from "./types";
import { getHeaderCaseInsensitive, resolveCacheRetention } from "./utils";
import { AssistantMessageEventStream } from "./utils/event-stream";
import { applyGlyphCodec } from "./utils/glyph-codec";
import { wrapLeakedThinkingStream } from "./utils/leaked-thinking-stream";
import { withResolvedHeaders } from "./utils/model-headers";
import { withThinkingLoopGuard } from "./utils/thinking-loop";
import { withDefusedToolMarkup } from "./utils/tool-markup-defuse";
import { withTransportFetch } from "./utils/transport-fetch";

function isGoogleVertexAuthenticatedModel(model: Model<Api>): boolean {
	return (
		model.provider === "google-vertex" &&
		((model.api === "openai-completions" &&
			(isVertexExpressOpenAIUrl(model.baseUrl) || isVertexRawPredictUrl(model.baseUrl))) ||
			(model.api === "anthropic-messages" && isVertexRawPredictUrl(model.baseUrl)))
	);
}

/**
 * Apply live leaked-thinking healing unless the request reaches the model's official endpoint
 * ({@link reachesOfficialEndpoint}): official Anthropic / OpenAI / Codex endpoints return structured
 * thinking blocks and never leak reasoning idioms into the visible text channel. `context` is the
 * request the provider is sent, its reasoning tags defused by {@link withDefusedToolMarkup} on the same
 * condition; one the model still writes next to a line of that request is a quote, and stays text.
 */
function healLeakedThinking(
	model: Model<Api>,
	context: Context,
	inner: AssistantMessageEventStream,
): AssistantMessageEventStream {
	return reachesOfficialEndpoint(model) ? inner : wrapLeakedThinkingStream(inner, { context });
}

/**
 * Admits a request to a provider against the requests of other processes
 * that share its limit (`maxInFlightRequests`). pi-ai bounds each process on
 * its own; a host running several processes installs one with
 * {@link configureProviderSlotBroker} (coding-agent: through its daemon).
 */
export interface ProviderSlotAcquireOptions {
	/**
	 * Lane to queue in instead of the provider: requests sharing one scope
	 * share one limit, other scopes of the same provider run independently.
	 * Omit to queue by provider. A broker may ignore it; the request still
	 * dispatches and this process's own lane bounds it.
	 */
	scope?: string;
	/**
	 * Queue priority: when a slot frees, waiters with higher priority are
	 * granted first (FIFO within a level — a stable sort preserves arrival
	 * order). A broker may ignore it; the local lane still applies it. The
	 * coding-agent layer resolves this from the session's settings (main
	 * sessions default 1, subagent sessions 0) and passes it explicitly; the
	 * pi-ai default covers direct callers only.
	 */
	priority?: number;
	/**
	 * Installed by the broker during `acquire()` (a broker chains any callback
	 * the dispatcher itself provided) and invoked by the dispatcher once the
	 * request is about to stream — its local slot is held and the provider
	 * request follows in the same continuation. Two uses: the broker marks the
	 * request as genuinely active (a reattaching broker adopts it as running,
	 * never re-queuing a stream in flight), and it is the admission checkpoint —
	 * a broker whose admission went stale (the daemon that granted it, or the
	 * fail-open that stood in for an unreachable one, was since replaced) throws
	 * an error carrying `staleAdmission: true`; the dispatcher then releases
	 * both slots and re-acquires from the broker, re-entering its queue with the
	 * request's priority, before dispatching. While the daemon is genuinely
	 * unreachable the admission stays valid and the request proceeds. Dispatchers
	 * invoke it after acquiring their local slot.
	 */
	onDispatch?: () => void;
}

export interface ProviderSlotBroker {
	/**
	 * Resolve with the slot's release once fewer than `limit` requests to
	 * `provider` (or `options.scope` when given) run across processes.
	 * Rejects with the abort reason when `signal` aborts first. The release
	 * never throws. Brokers are best-effort: a broker that cannot be reached
	 * resolves immediately instead of refusing the request.
	 */
	acquire(
		provider: string,
		limit: number,
		signal?: AbortSignal,
		options?: ProviderSlotAcquireOptions,
	): Promise<() => void>;
}

/** One lane's requests in this process: how many run, and who waits, granted by priority. */
interface LocalSlotWaiter {
	limit: number;
	grant: () => void;
	priority: number;
}

interface LocalSlots {
	running: number;
	waiting: LocalSlotWaiter[];
}

let configuredProviderMaxInFlightRequests: Record<string, number> = {};
let providerSlotBroker: ProviderSlotBroker | undefined;
let providerInFlightWaitObserver: ((provider: string) => void) | undefined;
const localSlots = new Map<string, LocalSlots>();

export function configureProviderMaxInFlightRequests(limits: Record<string, number> | undefined): void {
	configuredProviderMaxInFlightRequests = limits ?? {};
}

/** Share in-flight limits across processes through `broker`; `undefined` keeps them per process. */
export function configureProviderSlotBroker(broker: ProviderSlotBroker | undefined): void {
	providerSlotBroker = broker;
}

/** Whether a host has installed a cross-process broker with {@link configureProviderSlotBroker}. */
export function hasProviderSlotBroker(): boolean {
	return providerSlotBroker !== undefined;
}

function normalizeInFlightLimit(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.max(1, Math.floor(value)) : undefined;
}

/** The settings entry for `provider`, capped by its auth rule's plan ceiling when one is declared. */
function resolveProviderInFlightLimit(
	provider: string,
	plan: number | undefined,
	options?: Pick<StreamOptions, "maxInFlightRequests">,
): number | undefined {
	const configured = normalizeInFlightLimit(
		(options?.maxInFlightRequests ?? configuredProviderMaxInFlightRequests)[provider],
	);
	if (configured === undefined) return plan;
	return plan === undefined ? configured : Math.min(configured, plan);
}

/**
 * Whether requests to `provider` wait for an in-flight slot under `limits`
 * (`providers.maxInFlightRequests`) or its auth rule's plan cap.
 */
export function providerHasInFlightLimit(provider: string, limits: Record<string, number>): boolean {
	return (
		resolveProviderInFlightLimit(provider, authPolicyFor(provider)?.maxInFlight, { maxInFlightRequests: limits }) !==
		undefined
	);
}

/** The bearer an explicit `Authorization` header carries, without the scheme; undefined when absent or empty. */
function authorizationBearer(headers: Record<string, string> | undefined): string | undefined {
	if (!headers) return undefined;
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() !== "authorization") continue;
		const trimmed = value.trim();
		if (!trimmed) return undefined;
		return /^bearer\s+/i.test(trimmed) ? trimmed.replace(/^bearer\s+/i, "") : trimmed;
	}
	return undefined;
}

/**
 * Credential-scoped lane name: one plan slot per credential across the
 * processes that share a slot broker (one config root through the daemon;
 * separate roots, machines, or scripts do not meet). The credential is the
 * effective outbound bearer: the merged
 * `Authorization` header (model headers, then options `headers` and
 * `extraHeaders`, later winning as on the wire) over the API key.
 */
function providerSlotScope(
	provider: string,
	apiKey: ApiKey | undefined,
	model: Model<Api>,
	options: { headers?: Record<string, string>; extraHeaders?: Record<string, string> } | undefined,
): string {
	const credential =
		authorizationBearer(mergeHeaders(model.headers, options?.headers, options?.extraHeaders)) ??
		(typeof apiKey === "string" && apiKey ? apiKey : undefined) ??
		getEnvApiKey(provider);
	const fingerprint = credential ? Bun.SHA256.hash(credential, "base64url").slice(0, 22) : "anonymous";
	return `shared:${provider}:${fingerprint}`;
}

/**
 * Take one of this process's slots in `lane`. Waiters are granted by priority
 * (highest first, FIFO within a level — a stable sort preserves arrival order);
 * a waiter with a higher limit passes one
 * with a lower. Rejects with the abort reason when `signal` aborts first.
 * `provider` only labels wait observers and logs.
 */
function acquireLocalSlot(
	lane: string,
	provider: string,
	limit: number,
	signal?: AbortSignal,
	priority = 0,
): Promise<() => void> {
	let slots = localSlots.get(lane);
	if (!slots) {
		slots = { running: 0, waiting: [] };
		localSlots.set(lane, slots);
	}
	const owned = slots;
	let released = false;
	const release = () => {
		if (released) return;
		released = true;
		owned.running--;
		grantLocalSlots(lane, owned);
	};
	if (owned.running < limit) {
		owned.running++;
		return Promise.resolve(release);
	}
	if (signal?.aborted)
		return Promise.reject(signal.reason ?? new AIError.AbortError("Provider request aborted before dispatch"));
	providerInFlightWaitObserver?.(provider);
	logger.debug("Provider in-flight limit blocked request", { provider, lane, limit, priority });
	const { promise, resolve, reject } = Promise.withResolvers<() => void>();
	const waiter: LocalSlotWaiter = {
		limit,
		priority,
		grant: () => {
			signal?.removeEventListener("abort", onAbort);
			resolve(release);
		},
	};
	const onAbort = () => {
		owned.waiting.splice(owned.waiting.indexOf(waiter), 1);
		reject(signal?.reason ?? new AIError.AbortError("Provider request aborted before dispatch"));
	};
	owned.waiting.push(waiter);
	signal?.addEventListener("abort", onAbort, { once: true });
	return promise;
}

/**
 * Start every waiting request of `lane` that fits under its own limit, highest
 * priority first. `Array.prototype.sort` is stable, so sorting by priority
 * alone preserves FIFO within a level — no enqueue timestamps, no clock
 * dependence. Strict priority: an explicitly higher priority is never
 * overridden. Sustained higher-priority traffic can starve lower-priority
 * waiters — a documented trade-off, see `priority-scheduler.md`.
 */
function grantLocalSlots(lane: string, slots: LocalSlots): void {
	slots.waiting.sort((a, b) => b.priority - a.priority);
	const waiting: LocalSlots["waiting"] = [];
	for (const waiter of slots.waiting) {
		if (slots.running < waiter.limit) {
			slots.running++;
			waiter.grant();
		} else {
			waiting.push(waiter);
		}
	}
	slots.waiting = waiting;
	if (slots.running === 0 && waiting.length === 0) localSlots.delete(lane);
}

/**
 * Take a slot for a request to `provider`: one of this process's first, in
 * the credential-scoped lane when `sharedScope` names one, then the
 * broker's when one is installed. Best-effort across processes: with no
 * broker the local lane alone bounds the request, and a broker that goes
 * away mid-wait lets it go ahead rather than refusing dispatch. The plan
 * cap is the default limit on this path; a gateway that rejects over-limit
 * concurrency is the backstop, not this lease.
 * A request asks the broker before taking this process's slot, so the shared
 * scheduler — not local arrival — orders cross-process grants; the local lane
 * still bounds and orders this process's requests beneath the shared grant.
 */
/**
 * Provider-slot queue priority for one request: the explicit option wins, else
 * 1. Subagent backgrounding is the coding-agent layer's call — it pins the
 * child session's `providers.requestPriority` setting to 0 and that flows in
 * as an explicit option here — so pi-ai itself stays process-agnostic.
 */
function requestSlotPriority(options: Pick<StreamOptions, "requestPriority"> | undefined): number {
	const explicit = options?.requestPriority;
	if (typeof explicit === "number" && Number.isFinite(explicit)) return explicit;
	return 1;
}

async function acquireProviderSlot(
	provider: string,
	limit: number,
	signal?: AbortSignal,
	sharedScope?: string,
	priority = 0,
): Promise<() => void> {
	// Broker first when one is installed: the shared scheduler sees this request
	// (and its priority) immediately, instead of only after this process's local
	// slot frees. Local-first hid a higher-priority waiter behind a lower-
	// priority request streaming in the same process for that request's whole
	// duration — a full-response inversion window, not merely the local-to-
	// broker handover — letting another process's lower-priority request take
	// the shared slot first. A broker-granted request may still wait for its
	// process's local slot (holders always finish and the local queue is
	// priority-sorted too, so the wait is eventual and ordered); without a
	// broker, the local lane alone bounds the request, as before. Cross-process
	// order is therefore broker arrival order with priority, not global arrival.
	//
	// The broker-first order also moves where a blocked request waits: a request
	// whose local lane is already at its limit now queues at the broker instead
	// of the local lane, so the wait observer — whose contract is "each request
	// that has to wait for one of this process's slots" — is reported here, for
	// the broker-queued request, exactly where acquireLocalSlot reports a
	// locally-queued one. (When the local lane is full, this process's running
	// requests already hold their shared slots, so the request waits either way.)
	const lane = sharedScope ?? provider;
	const local = localSlots.get(lane);
	if (providerSlotBroker && local && local.running >= limit) providerInFlightWaitObserver?.(provider);
	// Fresh per request, so the broker can install `onDispatch` on it during
	// acquire() — the dispatcher invokes it below once the local slot is held.
	let releaseShared: (() => void) | undefined;
	try {
		for (;;) {
			// A throw from the checkpoint below means the admission went stale — the
			// daemon that granted it, or the fail-open that stood in for an
			// unreachable one, was replaced. The retry takes a fresh admission, so
			// the request re-enters the broker's queue with its priority and the
			// recovered daemon decides when it dispatches. The stale admission is
			// held until the fresh one resolves — releasing it first could empty the
			// broker's request set and tear its link down, fail-opening every other
			// pending acquire into the same stale state — and the retry holds no
			// local slot while it waits, so no local peer queues behind a broker wait.
			// A fresh options object each attempt: a broker chains the previously
			// installed callback, so reusing one object would re-run every earlier
			// attempt's checkpoint — including its stale rejection — on the new
			// admission, discarding a grant the current link just issued.
			const acquireOptions: ProviderSlotAcquireOptions = sharedScope
				? { scope: sharedScope, priority }
				: { priority };
			const next = await providerSlotBroker?.acquire(provider, limit, signal, acquireOptions);
			releaseShared?.();
			releaseShared = next;
			let releaseLocal: (() => void) | undefined;
			try {
				releaseLocal = await acquireLocalSlot(lane, provider, limit, signal, priority);
				// The request is genuinely active from here (dispatch follows in the
				// caller's continuation): let a reconnecting broker adopt it as running.
				acquireOptions.onDispatch?.();
				const local = releaseLocal;
				const shared = releaseShared;
				return () => {
					local();
					shared?.();
				};
			} catch (error) {
				releaseLocal?.();
				if (isStaleAdmission(error)) continue;
				throw error;
			}
		}
	} catch (error) {
		releaseShared?.();
		throw error;
	}
}

/** Whether an `onDispatch` checkpoint rejected the admission as stale (see ProviderSlotAcquireOptions). */
function isStaleAdmission(error: unknown): boolean {
	return (error as { staleAdmission?: unknown } | null | undefined)?.staleAdmission === true;
}

export const __providerInFlightForTesting = {
	/** Observe each request that has to wait for one of this process's slots. */
	setWaitObserver(observer: ((provider: string) => void) | undefined): void {
		providerInFlightWaitObserver = observer;
	},
	/** The installed broker, so a test can put back the exact instance it replaced. */
	getBroker(): ProviderSlotBroker | undefined {
		return providerSlotBroker;
	},
};

function withProviderInFlightLimit<
	TOptions extends Pick<
		StreamOptions,
		"signal" | "maxInFlightRequests" | "beforeDispatch" | "headers" | "requestPriority"
	> & {
		apiKey?: ApiKey;
		extraHeaders?: Record<string, string>;
	},
>(
	model: Model<Api>,
	context: Context,
	options: TOptions | undefined,
	dispatch: (limited: boolean) => AssistantMessageEventStream,
	planCapExempt = false,
): AssistantMessageEventStream {
	// Leaked-thinking healing folds in here — the one shared provider-dispatch
	// chokepoint — so the loop guard (which wraps this) sees healed events and all
	// provider exits are covered by one wrap. Official first-party providers are
	// exempt (see `healLeakedThinking`); healing is otherwise idempotent.
	// `planCapExempt` is set only by the actual pi-native dispatch: it rides
	// the gateway bearer, not the upstream credential the auth policy caps,
	// and the gateway enforces that lane server-side, so only a
	// user-configured limit applies client-side there. Keying the exemption
	// on the model flag instead would also exempt raw `stream()` calls that
	// dispatch upstream directly.
	const policy = planCapExempt ? undefined : authPolicyFor(model.provider);
	const limit = resolveProviderInFlightLimit(model.provider, policy?.maxInFlight, options);
	if (limit === undefined) {
		options?.beforeDispatch?.();
		return healLeakedThinking(model, context, dispatch(false));
	}
	const sharedScope =
		policy?.maxInFlight !== undefined
			? providerSlotScope(model.provider, options?.apiKey, model, options)
			: undefined;

	const outer = new AssistantMessageEventStream();
	void (async () => {
		let release: (() => void) | undefined;
		const releaseOnce = () => {
			release?.();
			release = undefined;
		};
		try {
			release = await acquireProviderSlot(
				model.provider,
				limit,
				options?.signal,
				sharedScope,
				requestSlotPriority(options),
			);
			if (options?.signal?.aborted) {
				throw options.signal.reason ?? new AIError.AbortError("Provider request aborted before dispatch");
			}
			options?.beforeDispatch?.();
			const inner = healLeakedThinking(model, context, dispatch(true));
			let terminalEvent: AssistantMessageEvent | undefined;
			for await (const event of inner) {
				if (event.type === "done" || event.type === "error") {
					terminalEvent = event;
					break;
				}
				outer.push(event);
				if (outer.done) {
					releaseOnce();
					return;
				}
			}
			const result = await inner.result();
			// Releasing the slot is part of request completion: publishing the
			// result first would let an immediate follow-up turn queue behind
			// its own finished request.
			releaseOnce();
			if (!outer.done) {
				if (terminalEvent) outer.push(terminalEvent);
				else outer.end(result);
			}
		} catch (error) {
			releaseOnce();
			if (!outer.done) outer.fail(error);
		}
	})();
	return outer;
}

function createVertexAuthenticatedFetch(options: StreamOptions | undefined): FetchImpl {
	const baseFetch = options?.fetch ?? fetch;
	const vertexFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const token = await getVertexAccessToken({ signal: options?.signal, fetch: baseFetch });
		const headers = new Headers(init?.headers);
		headers.set("Authorization", `Bearer ${token}`);
		const rewritten = resolveVertexRequest(input);
		const url = rewritten instanceof Request ? rewritten.url : rewritten.toString();
		// Partner publishers other than Anthropic (e.g. Mistral) take OpenAI-shaped
		// bodies, where `model` is required and `anthropic_version` is rejected.
		if (isVertexAnthropicRawPredictUrl(url)) {
			const bodyText = await readVertexRequestBody(rewritten, init);
			const transformed = transformVertexAnthropicBody(bodyText);
			return baseFetch(url, {
				...init,
				method: init?.method ?? (rewritten instanceof Request ? rewritten.method : "POST"),
				headers,
				body: transformed,
			});
		}
		return baseFetch(rewritten, { ...init, headers });
	};
	return Object.assign(vertexFetch, baseFetch.preconnect ? { preconnect: baseFetch.preconnect } : {});
}

async function readVertexRequestBody(input: string | URL | Request, init: RequestInit | undefined): Promise<string> {
	if (input instanceof Request) return input.clone().text();
	const body = init?.body;
	if (typeof body === "string") return body;
	if (body instanceof Uint8Array) return new TextDecoder().decode(body);
	if (body instanceof ArrayBuffer) return new TextDecoder().decode(body);
	return "";
}

// Vertex Claude rejects the standard Anthropic body shape: the `model` field
// is encoded in the URL path and `anthropic_version: "vertex-2023-10-16"` is
// required in the JSON body instead of the `anthropic-version` HTTP header.
function transformVertexAnthropicBody(bodyText: string): string {
	if (!bodyText) return bodyText;
	try {
		const payload = JSON.parse(bodyText) as Record<string, unknown>;
		delete payload.model;
		payload.anthropic_version = "vertex-2023-10-16";
		return JSON.stringify(payload);
	} catch {
		return bodyText;
	}
}

function resolveVertexRequest(input: string | URL | Request): string | URL | Request {
	const values = vertexUrlTemplateValues();
	if (!values) return input;
	const { project, location } = values;

	const rewriteUrl = (url: string): string => {
		const host = resolveVertexEndpointHost(location);
		const rewritten = hasVertexUrlTemplate(url)
			? url
					.replace("https://{location}-aiplatform.googleapis.com", `https://${host}`)
					.replace("https://%7Blocation%7D-aiplatform.googleapis.com", `https://${host}`)
					.replaceAll("{project}", encodeURIComponent(project))
					.replaceAll("%7Bproject%7D", encodeURIComponent(project))
					.replaceAll("{location}", encodeURIComponent(location))
					.replaceAll("%7Blocation%7D", encodeURIComponent(location))
			: url;
		return rewritten
			.replace(":streamRawPredict/v1/messages", ":streamRawPredict")
			.replace(":streamRawPredict/chat/completions", ":streamRawPredict");
	};

	if (input instanceof Request) {
		const rewrittenUrl = rewriteUrl(input.url);
		return rewrittenUrl === input.url ? input : new Request(rewrittenUrl, input);
	}
	if (input instanceof URL) {
		const rewrittenUrl = rewriteUrl(input.toString());
		return rewrittenUrl === input.toString() ? input : new URL(rewrittenUrl);
	}
	return rewriteUrl(input);
}

function withResolvedModelHeaders<TApi extends Api>(
	model: Model<TApi>,
	signal: AbortSignal | undefined,
	run: (resolvedModel: Model<TApi>) => AssistantMessageEventStream,
): AssistantMessageEventStream {
	if (!model.resolveHeaders) return run(model);

	const outer = new AssistantMessageEventStream();
	void (async () => {
		try {
			const inner = run(await withResolvedHeaders(model, signal));
			for await (const event of inner) {
				outer.push(event);
				if (outer.done) return;
			}
			if (!outer.done) outer.end(await inner.result());
		} catch (error) {
			outer.fail(error);
		}
	})();
	return outer;
}

export function stream<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options?: OptionsForApi<TApi>,
): AssistantMessageEventStream {
	return withThinkingLoopGuard(model, context, options, (ctx, opts) => streamUnguarded(model, ctx, opts));
}

/** {@link stream} without the loop guard; {@link streamSimple} guards the whole request itself. */
function streamUnguarded<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options: OptionsForApi<TApi> | undefined,
): AssistantMessageEventStream {
	if (model.resolveHeaders) {
		return withResolvedModelHeaders(model, options?.signal, resolvedModel =>
			streamUnguarded(resolvedModel, context, options),
		);
	}
	// Cursor's tool calls and results travel through exec handlers, outside the request: there
	// is no wire copy to defuse or reply to restore.
	if (model.api === "cursor-agent") return streamWire(model, context, options);
	return withDefusedToolMarkup(model, context, wire => streamWire(model, wire, options));
}

/** {@link streamUnguarded} once the request is in its wire form: markup defused, headers resolved. */
function streamWire<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options: OptionsForApi<TApi> | undefined,
): AssistantMessageEventStream {
	if (!model.requiresGlyphTokenization) {
		return withProviderInFlightLimit(model, context, options, limited =>
			streamDispatch(model, context, options, limited),
		);
	}
	const codec = applyGlyphCodec(context);
	const execHandlers = options?.execHandlers;
	const wireOptions: OptionsForApi<TApi> | undefined =
		execHandlers === undefined ? options : { ...options, execHandlers: codec.wrapCursorExecHandlers(execHandlers) };
	return codec.wrap(
		withProviderInFlightLimit(model, codec.context, wireOptions, limited =>
			streamDispatch(model, codec.context, wireOptions, limited),
		),
	);
}

/** Applies the provider's own model normalization and request shaping ahead of its api adapter. */
function prepareProviderRequest(model: Model<Api>, options: StreamOptions): PreparedProviderRequest {
	const definition = getProviderDefinition(model.provider);
	const requestModel = definition?.prepareModel?.(model) ?? model;
	return definition?.prepareRequest?.(requestModel, options) ?? { model: requestModel, options };
}

function streamDispatch<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options: OptionsForApi<TApi> | undefined,
	limited: boolean,
): AssistantMessageEventStream {
	// A provider turned off in its auth rules is never called, even with a key passed in directly.
	assertProviderEnabled(model.provider);
	const requestOptions = withSupportedSamplingParams(
		model,
		withTransportFetch(model, (options || {}) as StreamOptions),
	) as OptionsForApi<TApi>;
	assertExplicitOpenAIResponsesPromptCacheSupport(model, requestOptions);

	// A provider hook owns every request to the provider, ahead of api-level dispatch.
	const hooks = getProviderHooks(model.provider);
	if (hooks?.stream) {
		const prepared = prepareProviderRequest(model, requestOptions as StreamOptions);
		return hooks.stream(prepared.model, context, {
			...prepared.options,
			apiKey: prepared.options.apiKey || getEnvApiKey(prepared.model.provider),
			waitForTerminalDrain: limited,
		});
	}

	// Check custom API registry first (extension-provided APIs like "vertex-claude-api")
	const customApiProvider = getCustomApi(model.api);
	if (customApiProvider) {
		return customApiProvider.stream(model, context, { ...requestOptions, waitForTerminalDrain: limited });
	}

	if (model.provider === "gitlab-duo") {
		const apiKey = requestOptions.apiKey || getEnvApiKey(model.provider);
		if (!apiKey) {
			throw new AIError.MissingApiKeyError(model.provider);
		}
		return streamGitLabDuo(model, context, {
			...(requestOptions as SimpleStreamOptions),
			apiKey,
			waitForTerminalDrain: limited,
		});
	}

	if (model.api === "gitlab-duo-agent") {
		const apiKey = (requestOptions as StreamOptions | undefined)?.apiKey || getEnvApiKey(model.provider);
		if (!apiKey) {
			throw new AIError.MissingApiKeyError(model.provider);
		}
		return streamGitLabDuoWorkflow(model as Model<"gitlab-duo-agent">, context, {
			...(requestOptions as StreamOptions | undefined),
			apiKey,
		} as GitLabDuoWorkflowOptions);
	}

	// Vertex AI and Bedrock Converse authenticate outside the generic API-key path.
	if (model.api === "google-vertex") {
		return streamGoogleVertex(model as Model<"google-vertex">, context, requestOptions as GoogleVertexOptions);
	}
	if (model.api === "bedrock-converse-stream") {
		return streamBedrock(model as Model<"bedrock-converse-stream">, context, requestOptions as BedrockOptions);
	}
	if (model.api === "factory-droid-agent") {
		return streamFactoryDroid(model as Model<"factory-droid-agent">, context, {
			...(requestOptions as FactoryDroidOptions),
			waitForTerminalDrain: limited,
		});
	}

	const { model: providerModel, options: preparedOptions } = prepareProviderRequest(
		model,
		requestOptions as StreamOptions,
	);
	const apiKey = preparedOptions.apiKey || getEnvApiKey(providerModel.provider);
	if (!apiKey) {
		throw new AIError.MissingApiKeyError(providerModel.provider);
	}
	const providerOptions = isGoogleVertexAuthenticatedModel(providerModel)
		? {
				...preparedOptions,
				apiKey: "vertex-adc",
				fetch: createVertexAuthenticatedFetch(preparedOptions),
			}
		: { ...preparedOptions, apiKey };

	const api: Api = providerModel.api;
	if (api === "openrouter" && $env.PI_OPENROUTER_RESPONSES !== "0") {
		return streamOpenAIResponses(
			providerModel as Model<"openai-responses">,
			context,
			providerOptions as OptionsForApi<"openai-responses">,
		);
	}
	switch (api) {
		case "anthropic-messages": {
			const anthropicOptions = providerOptions as AnthropicOptions;
			return streamAnthropic(providerModel as Model<"anthropic-messages">, context, {
				...anthropicOptions,
				isOAuth: anthropicOptions.isOAuth ?? providerModel.isOAuth,
				waitForTerminalDrain: limited,
			});
		}

		case "openrouter":
		case "openai-completions":
			return streamOpenAICompletions(providerModel as Model<"openai-completions">, context, {
				...(providerOptions as OpenAICompletionsOptions),
				waitForTerminalDrain: limited,
			});

		case "openai-responses":
			return streamOpenAIResponses(
				providerModel as Model<"openai-responses">,
				context,
				providerOptions as OptionsForApi<"openai-responses">,
			);

		case "azure-openai-responses":
			return streamAzureOpenAIResponses(
				providerModel as Model<"azure-openai-responses">,
				context,
				providerOptions as OptionsForApi<"azure-openai-responses">,
			);

		case "openai-codex-responses":
			return streamOpenAICodexResponses(
				providerModel as Model<"openai-codex-responses">,
				context,
				providerOptions as OptionsForApi<"openai-codex-responses">,
			);

		case "google-generative-ai":
			return streamGoogle(providerModel as Model<"google-generative-ai">, context, providerOptions);

		case "google-interactions":
			return streamGoogleInteractions(
				providerModel as Model<"google-interactions">,
				context,
				providerOptions as GoogleInteractionsOptions,
			);

		case "ollama-chat":
			return streamOllama(providerModel as Model<"ollama-chat">, context, providerOptions as OllamaChatOptions);

		case "kiro-api":
			return streamKiro(providerModel as Model<"kiro-api">, context, providerOptions as KiroOptions);

		case "cursor-agent":
			return streamCursor(providerModel as Model<"cursor-agent">, context, providerOptions as CursorOptions);

		case "devin-agent":
			return streamDevin(providerModel as Model<"devin-agent">, context, providerOptions as DevinOptions);

		case "antigravity-acp":
			return streamAntigravityCli(
				providerModel as Model<"antigravity-acp">,
				context,
				providerOptions as AntigravityCliOptions,
			);

		case "apple-foundation-models":
			return streamAppleFoundationModels(
				providerModel as Model<"apple-foundation-models">,
				context,
				providerOptions as AppleFoundationModelsOptions,
			);

		default:
			throw new AIError.ConfigurationError(`Unhandled API: ${api}`);
	}
}

/**
 * The final message of a stream whose deltas the caller does not read. Draining
 * them as they arrive keeps the event queue from retaining the whole response.
 */
async function finalMessage(response: AssistantMessageEventStream): Promise<AssistantMessage> {
	for await (const _event of response) {
	}
	return response.result();
}

export async function complete<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options?: OptionsForApi<TApi>,
): Promise<AssistantMessage> {
	return finalMessage(stream(model, context, options));
}

type AuthRetryFailure = {
	error: unknown;
	bufferedEvents: AssistantMessageEvent[];
	terminalEvent?: Extract<AssistantMessageEvent, { type: "error" }>;
};

function extractStatusFromAssistantError(message: AssistantMessage): number | undefined {
	if (message.errorStatus !== undefined) return message.errorStatus;
	if (!message.errorMessage) return undefined;
	return AIError.status({ message: message.errorMessage });
}

function isRetryableUpstreamError(
	model: Model<Api>,
	error: unknown,
	status: number | undefined,
	message: string | undefined,
): boolean {
	// A signed-content rejection replays identically on any credential, whatever quota wording rides along.
	if (AIError.isSignedContentRejection(model.api, { errorStatus: status, errorMessage: message })) return false;
	if (AIError.isAuthRetryableError(error)) return true;
	if (AIError.isClientAccessDisabledMessage(message)) return false;
	// Zen's free tier serves only the OpenCode app: every key 403s identically (#12306).
	if (AIError.isOpenCodeFreeTierGateMessage(message)) return false;
	// 401 means the credential is bad; 403 is its valid-token twin (access
	// denied by plan, model policy, or org restriction — a sibling account may
	// not share it). Explicit account-scoped policy errors such as Codex
	// `cyber_policy` are likewise rotatable. A denial of only the requested
	// model (Codex ChatGPT account, Cursor plan, Anthropic model-not-found 404,
	// agy `Unknown model ID`, Gemini per-user quota model refusal) is rotatable
	// when its provider and requested model match.
	// Usage-limit phrasing (Codex's
	// "You have hit your ChatGPT usage limit", Anthropic's "usage_limit_reached",
	// Google's "resource_exhausted", OpenAI's "insufficient_quota") and 429s
	// without transient rate-limit wording mean this account is parked but a
	// sibling credential can usually pick the request up. Both are rotatable
	// via `onAuthError`, whose resolver hands the error to `limits.rotate` to
	// choose between a credential block and invalidation. Transient 429s
	// ("Too many requests", per-minute caps) classify as RATE_LIMIT_EXCEEDED in
	// `parseRateLimitReason` and stay in the provider's own backoff layer
	// instead of burning siblings.
	if (AIError.isModelEntitlementDenial(error, model.provider, model.id)) return true;
	if (status === 401 || (status === 403 && !isConcurrencyCapExclusion(status, message))) return true;
	return isUsageLimitOutcome(status, message);
}

function createAssistantAuthError(message: AssistantMessage): Error {
	const text = message.errorMessage ?? "Provider authentication failed";
	const status = extractStatusFromAssistantError(message);
	const error =
		status === undefined
			? new AIError.ProviderResponseError(text, { kind: "runtime" })
			: new ProviderHttpError(text, status);
	if (AIError.isModelScopedLimit(message)) AIError.markModelScopedLimit(error);
	return typeof message.errorId === "number" ? AIError.attach(error, message.errorId) : error;
}

function contextualizeAuthRetryError(model: Model<Api>, error: unknown): unknown {
	if (!error || typeof error !== "object" || AIError.isAccountPolicyError(error)) return error;
	const kinds = AIError.modelEntitlementDenialKinds(error, model.provider, model.id);
	return kinds === 0 ? error : AIError.attach(error, AIError.create(kinds));
}

function emitBufferedEvents(stream: AssistantMessageEventStream, events: AssistantMessageEvent[]): void {
	for (const event of events) {
		stream.push(event);
	}
}
function withInferenceSessionId(options?: SimpleStreamOptions): SimpleStreamOptions {
	if (options?.sessionId) return options;
	return { ...options, sessionId: crypto.randomUUID() };
}

type SamplingOptions = Pick<
	StreamOptions,
	"temperature" | "topP" | "topK" | "minP" | "presencePenalty" | "repetitionPenalty" | "frequencyPenalty"
>;

/**
 * Strip unsupported sampling options before dispatching to an adapter or gateway.
 * The model can reject all sampling overrides, or its route can allow only particular knobs.
 */
function withSupportedSamplingParams<T extends SamplingOptions>(model: Model<Api>, options: T): T {
	if (
		options.temperature === undefined &&
		options.topP === undefined &&
		options.topK === undefined &&
		options.minP === undefined &&
		options.presencePenalty === undefined &&
		options.repetitionPenalty === undefined &&
		options.frequencyPenalty === undefined
	) {
		return options;
	}
	const compat = model.compat;
	if (!compat) return options;
	if ("supportsSamplingParams" in compat && compat.supportsSamplingParams === false) {
		const supported = { ...options };
		delete supported.temperature;
		delete supported.topP;
		delete supported.topK;
		delete supported.minP;
		delete supported.presencePenalty;
		delete supported.repetitionPenalty;
		delete supported.frequencyPenalty;
		return supported;
	}

	if (options.temperature === undefined && options.topP === undefined && options.topK === undefined) return options;
	const allowed = resolveSamplingParameters(model);
	if (!allowed) return options;
	const dropTemperature = options.temperature !== undefined && !allowed.includes("temperature");
	const dropTopP = options.topP !== undefined && !allowed.includes("top_p");
	const dropTopK = options.topK !== undefined && !allowed.includes("top_k");
	if (!dropTemperature && !dropTopP && !dropTopK) return options;
	const supported = { ...options };
	if (dropTemperature) delete supported.temperature;
	if (dropTopP) delete supported.topP;
	if (dropTopK) delete supported.topK;
	return supported;
}

export function streamSimple<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	return withThinkingLoopGuard(model, context, withInferenceSessionId(options), (ctx, opts) =>
		streamSimpleAttempt(model, ctx, opts),
	);
}

/** One {@link streamSimple} request, inside the loop guard that wraps it. */
function streamSimpleAttempt<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options: SimpleStreamOptions,
): AssistantMessageEventStream {
	// Requests without an effort keep unknown thinking controls off the wire.
	const effortRequested = options.reasoning !== undefined && !options.disableReasoning && !options.forceReasoningOff;
	if (!effortRequested) model = withoutUnverifiedThinking(model);
	if (!model.requiresGlyphTokenization) {
		return streamSimpleRequest(model, context, options);
	}
	const codec = applyGlyphCodec(context);
	const execHandlers = options.cursorExecHandlers ?? options.execHandlers;
	const wrappedExecHandlers = execHandlers === undefined ? undefined : codec.wrapCursorExecHandlers(execHandlers);
	const wireOptions =
		wrappedExecHandlers === undefined
			? options
			: {
					...options,
					execHandlers: wrappedExecHandlers,
					cursorExecHandlers: wrappedExecHandlers,
				};
	return codec.wrap(streamSimpleRequest(model, codec.context, wireOptions));
}

/**
 * Forward a model-configured `User-Agent` override across the pi-native wire.
 * The model itself never crosses the wire — the client sends only `modelId`
 * and the gateway resolves its own model — so without this the gateway's
 * resolved Bedrock model always sends the default `omp/<version>` UA even
 * when the client's local model config set an override. Only the single
 * header is forwarded, not the rest of `model.headers` (which may carry
 * unrelated local config), and only when the caller hasn't already set their
 * own `User-Agent` — a per-call header still wins, matching `streamBedrock`'s
 * own caller-headers precedence.
 */
function forwardBedrockUserAgent(
	modelHeaders: Record<string, string> | undefined,
	callerHeaders: Record<string, string> | undefined,
): Record<string, string> | undefined {
	if (getHeaderCaseInsensitive(callerHeaders, "user-agent") !== undefined) return callerHeaders;
	const modelUserAgent = getHeaderCaseInsensitive(modelHeaders, "user-agent");
	return modelUserAgent === undefined ? callerHeaders : { ...callerHeaders, "User-Agent": modelUserAgent };
}

function streamSimpleRequest<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	const requestOptions = withSupportedSamplingParams(
		model,
		withTransportFetch(model, (options || {}) as SimpleStreamOptions),
	);

	// Every resolve carries the tier the request will ask for, so the credential is chosen for it.
	const apiKeyResolver = isApiKeyResolver(requestOptions?.apiKey)
		? withRequestServiceTier(requestOptions.apiKey, requestOptions.serviceTier)
		: undefined;
	if (apiKeyResolver) {
		const outer = new AssistantMessageEventStream();
		const signal = requestOptions?.signal;
		// One inner attempt against a resolved key, or against the Bedrock AWS
		// credential chain when its optional resolver has no stored bearer key.
		// Retryable auth failures are buffered until replay is safe.
		const runAttempt = async (resolved?: ApiKeyResolution): Promise<AuthRetryFailure | undefined> => {
			const bufferedEvents: AssistantMessageEvent[] = [];
			let emittedReplayUnsafeEvent = false;
			const flushBuffered = (): void => {
				emitBufferedEvents(outer, bufferedEvents);
				bufferedEvents.length = 0;
			};
			const credential = typeof resolved === "object" ? resolved : undefined;
			const credentialId = credential?.credentialId;
			// A credential known not to offer the requested tier serves at standard
			// speed; sending the tier anyway would only buy a rejected round trip.
			const withheldTier = credential?.serviceTierUnavailable === true && requestOptions.serviceTier !== undefined;
			const tagWithheldTier = (message: AssistantMessage): void => {
				if (!withheldTier || message.disabledFeatures?.includes(SERVICE_TIER_UNAVAILABLE_FEATURE)) return;
				message.disabledFeatures = [...(message.disabledFeatures ?? []), SERVICE_TIER_UNAVAILABLE_FEATURE];
			};

			try {
				const attemptOptions = {
					...requestOptions,
					apiKey: resolvedApiKeyBearer(resolved),
					credentialId,
					oauthIdentity: credential?.oauthIdentity,
					...(withheldTier ? { serviceTier: undefined } : {}),
				};
				const inner = streamSimpleRequest(model, context, attemptOptions);
				for await (const event of inner) {
					if (credentialId !== undefined) {
						if ("partial" in event) event.partial.credentialId = credentialId;
						else if (event.type === "done") event.message.credentialId = credentialId;
						else event.error.credentialId = credentialId;
					}
					if (event.type === "done") tagWithheldTier(event.message);
					if (!emittedReplayUnsafeEvent && event.type === "start") {
						bufferedEvents.push(event);
						continue;
					}
					if (
						!emittedReplayUnsafeEvent &&
						event.type === "error" &&
						isRetryableUpstreamError(
							model,
							event.error,
							extractStatusFromAssistantError(event.error),
							event.error.errorMessage,
						)
					) {
						return {
							error: contextualizeAuthRetryError(model, createAssistantAuthError(event.error)),
							bufferedEvents,
							terminalEvent: event,
						};
					}
					flushBuffered();
					emittedReplayUnsafeEvent = true;
					outer.push(event);
					if (outer.done) return undefined;
				}
				flushBuffered();
				if (!outer.done) {
					const result = await inner.result();
					if (credentialId !== undefined) result.credentialId = credentialId;
					tagWithheldTier(result);
					outer.end(result);
				}
			} catch (error) {
				if (
					!emittedReplayUnsafeEvent &&
					isRetryableUpstreamError(
						model,
						error,
						AIError.status(error),
						error instanceof Error ? error.message : undefined,
					)
				) {
					return { error: contextualizeAuthRetryError(model, error), bufferedEvents };
				}
				flushBuffered();
				outer.fail(error);
			}
			return undefined;
		};
		const emitFailure = (failure: AuthRetryFailure): void => {
			emitBufferedEvents(outer, failure.bufferedEvents);
			if (failure.terminalEvent) {
				outer.push(failure.terminalEvent);
			} else {
				outer.fail(failure.error);
			}
		};

		void (async () => {
			let lastKey: string | undefined;
			let initial: ApiKeyResolution;
			try {
				initial = await apiKeyResolver({ lastChance: false, error: undefined, signal });
				lastKey = resolvedApiKeyBearer(initial);
			} catch (error) {
				// A thrown resolver is a broker/OAuth/network failure, not a missing
				// key — surface the cause instead of masking it as "No API key".
				outer.fail(
					new AIError.ConfigurationError(
						`Failed to resolve API key for provider ${model.provider}: ${error instanceof Error ? error.message : String(error)}`,
						{ cause: error },
					),
				);
				return;
			}
			if (lastKey === undefined) {
				if (getProviderDefinition(model.provider)?.allowsMissingApiKey) {
					const failure = await runAttempt();
					if (failure) emitFailure(failure);
					return;
				}
				outer.fail(new AIError.MissingApiKeyError(model.provider));
				return;
			}
			const retryState = createAuthRetryKeyState(lastKey);
			let failure = await runAttempt(initial);
			if (!failure) return;
			let reportedFailure = failure;
			while (true) {
				// Caller aborted between attempts: don't mint a fresh token or fire
				// another doomed request — emit the captured failure instead.
				if (signal?.aborted) break;
				let nextResolved: ApiKeyResolution;
				const nextKey = await resolveNextAuthRetryKey(
					retryState,
					apiKeyResolver,
					failure.error,
					signal,
					resolved => {
						nextResolved = resolved;
					},
				);
				if (nextKey === undefined) break;
				const next = await runAttempt(nextResolved);
				if (!next) return;
				reportedFailure =
					preferAuthRetryError(reportedFailure.error, next.error) === reportedFailure.error
						? reportedFailure
						: next;
				failure = next;
			}
			emitFailure(reportedFailure);
		})();
		return outer;
	}

	if (model.resolveHeaders) {
		return withResolvedModelHeaders(model, requestOptions.signal, resolvedModel =>
			streamSimpleRequest(resolvedModel, context, requestOptions),
		);
	}

	if (requestOptions.reasoning === Effort.Persistent) {
		requireSupportedEffort(model, requestOptions.reasoning);
		if (model.api !== "openai-codex-responses") standardEffort(requestOptions.reasoning);
	}
	return withProbedThinking(model, context, requestOptions, streamSimpleDispatch);
}

function streamSimpleDispatch<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	requestOptions: SimpleStreamOptions,
): AssistantMessageEventStream {
	// Cursor's tool calls and results travel outside the request (see `streamUnguarded`).
	if (model.api === "cursor-agent") return streamSimpleRoute(model, context, requestOptions);
	// Some routes below heal reasoning without passing through `streamUnguarded`.
	return withDefusedToolMarkup(model, context, wire => streamSimpleRoute(model, wire, requestOptions));
}

function streamSimpleRoute<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	requestOptions: SimpleStreamOptions,
): AssistantMessageEventStream {
	// Pi-native transport short-circuits the per-provider dispatch entirely:
	// the gateway resolves provider + credential server-side, so we don't
	// need an `apiKey` from `getEnvApiKey` here — `options.apiKey` carries
	// the gateway bearer instead. Comes BEFORE the custom-API check so
	// extension-registered APIs can't accidentally override a configured
	// pi-native transport.
	if (model.transport === "pi-native") {
		return withProviderInFlightLimit(
			model,
			context,
			requestOptions,
			() => {
				const nativeOptions =
					model.api === "bedrock-converse-stream"
						? {
								...requestOptions,
								guardrailIdentifier: model.guardrailIdentifier ?? requestOptions.guardrailIdentifier,
								guardrailVersion: model.guardrailVersion ?? requestOptions.guardrailVersion,
								guardrailTrace: model.guardrailTrace ?? requestOptions.guardrailTrace,
								// The model itself never crosses the wire — the client sends only
								// `modelId` and the gateway resolves its own model — so the model's
								// tags must be flattened in here or they are lost entirely. Per-call
								// entries win per key; the merged map then wins per key over the
								// gateway-resolved model's own tags in its `streamBedrock`.
								requestMetadata:
									model.requestMetadata || requestOptions.requestMetadata
										? { ...model.requestMetadata, ...requestOptions.requestMetadata }
										: undefined,
								headers: forwardBedrockUserAgent(model.headers, requestOptions.headers),
							}
						: requestOptions;
				return streamPiNative(model, context, nativeOptions);
			},
			true,
		);
	}

	// A hooked provider keeps its api's option mapping; stream() then hands the request to the hook.
	if (getProviderHooks(model.provider)?.stream) {
		const providerModel = getProviderDefinition(model.provider)?.prepareModel?.(model) ?? model;
		const apiKey = typeof requestOptions.apiKey === "string" ? requestOptions.apiKey : getEnvApiKey(model.provider);
		return streamUnguarded(providerModel, context, mapOptionsForApi(providerModel, requestOptions, apiKey));
	}

	// Check custom API registry (extension-provided APIs)
	const customApiProvider = getCustomApi(model.api);
	if (customApiProvider) {
		return withProviderInFlightLimit(model, context, requestOptions, limited =>
			customApiProvider.streamSimple(model, context, { ...requestOptions, waitForTerminalDrain: limited }),
		);
	}

	// Vertex AI uses Application Default Credentials, not API keys
	if (model.api === "google-vertex") {
		const providerOptions = mapOptionsForApi(model, requestOptions, undefined);
		return streamUnguarded(model, context, providerOptions);
	} else if (model.api === "bedrock-converse-stream") {
		// Bedrock doesn't have any API keys instead it sources credentials from standard AWS env variables or from given AWS profile.
		const providerOptions = mapOptionsForApi(model, requestOptions, undefined);
		return streamUnguarded(model, context, providerOptions);
	} else if (getProviderDefinition(model.provider)?.allowsMissingApiKey) {
		const providerOptions = mapOptionsForApi(
			model,
			requestOptions,
			typeof requestOptions.apiKey === "string" ? requestOptions.apiKey : getEnvApiKey(model.provider),
		);
		return streamUnguarded(model, context, providerOptions);
	}

	// The resolver form is handled by the wrapper above; only a static string
	// key reaches this point.
	const apiKey =
		(typeof requestOptions?.apiKey === "string" ? requestOptions.apiKey : undefined) || getEnvApiKey(model.provider);
	if (!apiKey) {
		throw new AIError.MissingApiKeyError(model.provider);
	}

	// GitLab Duo - wraps Anthropic/OpenAI behind GitLab AI Gateway direct access tokens
	if (model.provider === "gitlab-duo") {
		return withProviderInFlightLimit(model, context, requestOptions, limited =>
			streamGitLabDuo(model, context, {
				...requestOptions,
				apiKey,
				waitForTerminalDrain: limited,
			}),
		);
	}

	// GitLab Duo Workflow - IDE workflow protocol + WebSocket action bridge
	if (model.api === "gitlab-duo-agent") {
		// Does not route through withProviderInFlightLimit, so heal explicitly.
		requestOptions.beforeDispatch?.();
		return healLeakedThinking(
			model,
			context,
			streamGitLabDuoWorkflow(model as Model<"gitlab-duo-agent">, context, {
				...requestOptions,
				apiKey,
			}),
		);
	}

	// Kimi Code managed endpoint (`kimi-code-endpoint` axis) - route to the
	// dedicated handler that wraps OpenAI or Anthropic API.
	if (isKimiCodeEndpoint(model)) {
		// streamKimi handles openai/anthropic format mapping internally, but the
		// mandatory-reasoning clamp is a request-shaping concern owned here: K3's
		// `supports_thinking_type: "only"` endpoint rejects disabled/omitted
		// thinking, so clamp disabled requests to the lowest supported effort
		// (mirrors the mapOptionsForApi path every other provider takes).
		const kimiOptions = normalizeMandatoryReasoningOptions(model, requestOptions);
		return withProviderInFlightLimit(model, context, kimiOptions, limited =>
			streamKimi(model as Model<"openai-completions">, context, {
				...kimiOptions,
				apiKey,
				format: kimiOptions?.kimiApiFormat,
				waitForTerminalDrain: limited,
			}),
		);
	}

	// Synthetic - route to dedicated handler that wraps OpenAI or Anthropic API
	if (model.provider === "synthetic") {
		// Pass raw SimpleStreamOptions - streamSynthetic handles mapping internally.
		return withProviderInFlightLimit(model, context, requestOptions, limited =>
			streamSynthetic(model as Model<"openai-completions">, context, {
				...requestOptions,
				apiKey,
				format: requestOptions.syntheticApiFormat ?? "openai",
				waitForTerminalDrain: limited,
			}),
		);
	}
	const providerModel = getProviderDefinition(model.provider)?.prepareModel?.(model) ?? model;
	const providerOptions = mapOptionsForApi(providerModel, requestOptions, apiKey);
	return streamUnguarded(providerModel, context, providerOptions);
}

export async function completeSimple<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options?: SimpleStreamOptions,
): Promise<AssistantMessage> {
	return finalMessage(streamSimple(model, context, options));
}

const MIN_OUTPUT_TOKENS = 1024;
// Fallback total output cap for models whose catalog entry has no maxTokens.
const OUTPUT_CAP_WHEN_UNKNOWN = 64_000;
function maxTokensWithThinkingBudget(
	baseMaxTokens: number | undefined,
	modelMaxTokens: number | null,
	thinkingBudget: number,
): number {
	const uncappedMaxTokens = baseMaxTokens === undefined ? OUTPUT_CAP_WHEN_UNKNOWN : baseMaxTokens + thinkingBudget;
	return Math.min(uncappedMaxTokens, modelMaxTokens ?? Number.POSITIVE_INFINITY);
}
export const OUTPUT_FALLBACK_BUFFER = 4000;
const ANTHROPIC_USE_INTERLEAVED_THINKING = Bun.env.PI_NO_INTERLEAVED_THINKING !== "1";

export const ANTHROPIC_THINKING: Record<StandardEffort, number> = {
	minimal: 1024,
	low: 4096,
	medium: 8192,
	high: 16384,
	xhigh: 32768,
	max: 32768,
};

/**
 * Estimated thinking spend for an effort, used to size Google's
 * `maxOutputTokens` (Gemini counts thinking against it). Level mode and the
 * dynamic budget (`-1`, from a custom or catalog budget) put no positive
 * number on the wire, so the effort default stands in for them.
 */
function googleThinkingHeadroom(model: Model<Api>, effort: StandardEffort, customBudgets?: ThinkingBudgets): number {
	const custom = customBudgets?.[effort];
	if (custom !== undefined && custom > 0) return custom;
	const catalog = model.thinking?.effortBudgets?.[effort];
	return catalog !== undefined && catalog > 0 ? catalog : GOOGLE_THINKING_BUDGETS[effort];
}

/**
 * Google total output cap for a caller answer budget: the budget plus thinking
 * headroom, bounded by the model cap. `undefined` (no cap sent) when neither
 * the caller nor the model has one.
 */
function googleMaxOutputTokens(
	baseMaxTokens: number | undefined,
	model: Model<Api>,
	headroom: number,
): number | undefined {
	return baseMaxTokens === undefined
		? undefined
		: maxTokensWithThinkingBudget(baseMaxTokens, model.maxTokens, headroom);
}

const BEDROCK_CLAUDE_THINKING: Record<StandardEffort, number> = {
	minimal: 1024,
	low: 2048,
	medium: 8192,
	high: 16384,
	xhigh: 16384,
	max: 32768,
};

function resolveBedrockThinkingBudget(
	model: Model<"bedrock-converse-stream">,
	options?: SimpleStreamOptions,
): { budget: number; level: Effort } | null {
	if (!options?.reasoning || !model.reasoning || options.disableReasoning || options.forceReasoningOff) return null;
	const level = standardEffort(requireSupportedEffort(model, options.reasoning));
	const budget = options.thinkingBudgets?.[level] ?? BEDROCK_CLAUDE_THINKING[level];
	return { budget, level };
}

export function mapAnthropicToolChoice(choice?: ToolChoice): AnthropicOptions["toolChoice"] {
	if (!choice) return undefined;
	if (typeof choice === "string") {
		if (choice === "required") return "any";
		if (choice === "auto" || choice === "none" || choice === "any") return choice;
		return undefined;
	}
	if (choice.type === "tool") {
		return choice.name ? { type: "tool", name: choice.name } : undefined;
	}
	if (choice.type === "function") {
		const name = "function" in choice ? choice.function?.name : choice.name;
		return name ? { type: "tool", name } : undefined;
	}
	return undefined;
}

export function mapGoogleToolChoice(
	choice?: ToolChoice,
): GoogleOptions["toolChoice"] | GoogleVertexOptions["toolChoice"] {
	if (!choice) return undefined;
	if (typeof choice === "string") {
		if (choice === "required") return "any";
		if (choice === "auto" || choice === "none" || choice === "any") return choice;
		return undefined;
	}
	// Named-tool routing on Google: emit an `ANY`-mode allow-list of one entry,
	// mirroring the Anthropic mapper that returns `{type: "tool", name}`.
	if (choice.type === "tool") {
		return choice.name ? { mode: "ANY", allowedFunctionNames: [choice.name] } : undefined;
	}
	if (choice.type === "function") {
		const name = "function" in choice ? choice.function?.name : choice.name;
		return name ? { mode: "ANY", allowedFunctionNames: [name] } : undefined;
	}
	return undefined;
}

function mapOpenAiToolChoice(choice?: ToolChoice): OpenAICompletionsOptions["toolChoice"] {
	if (!choice) return undefined;
	if (typeof choice === "string") {
		if (choice === "any") return "required";
		if (choice === "auto" || choice === "none" || choice === "required") return choice;
		return undefined;
	}
	if (choice.type === "tool") {
		return choice.name ? { type: "function", function: { name: choice.name } } : undefined;
	}
	if (choice.type === "function") {
		const name = "function" in choice ? choice.function?.name : choice.name;
		return name ? { type: "function", function: { name } } : undefined;
	}
	return undefined;
}

type ReasoningEffortMapCompat = {
	reasoningEffortMap?: Partial<Record<Effort, string>>;
};

function getCompatReasoningEffortMap<TApi extends Api>(
	model: Model<TApi>,
): Partial<Record<Effort, string>> | undefined {
	const compat = model.compat;
	if (compat === undefined || typeof compat !== "object" || !("reasoningEffortMap" in compat)) {
		return undefined;
	}
	return (compat as ReasoningEffortMapCompat).reasoningEffortMap;
}

function resolveSupportedMappedReasoningEffort<TApi extends Api>(
	model: Model<TApi>,
	reasoning: Effort,
): Effort | undefined {
	const mapped = getCompatReasoningEffortMap(model)?.[reasoning];
	if (!mapped) return undefined;
	const mappedEffort = mapped as Effort;
	return model.thinking?.efforts.includes(mappedEffort) ? mappedEffort : undefined;
}

/** Reject opt-in modes at transports and budget tables that accept only reasoning depths. */
export function standardEffort(effort: Effort): StandardEffort;
export function standardEffort(effort: Effort | undefined): StandardEffort | undefined;
export function standardEffort(effort: Effort | undefined): StandardEffort | undefined {
	if (effort === Effort.Persistent) throw new Error("Persistent reasoning requires a supported Codex model");
	return effort;
}

function resolveOpenAiReasoningEffort<TApi extends Api>(
	model: Model<TApi>,
	options?: SimpleStreamOptions,
): StandardEffort | undefined {
	return standardEffort(resolveMappedReasoningEffort(model, options));
}

function resolveMappedReasoningEffort<TApi extends Api>(
	model: Model<TApi>,
	options?: SimpleStreamOptions,
): Effort | undefined {
	const reasoning = options?.reasoning;
	if (!reasoning || !model.reasoning) return undefined;
	// Models that reason natively but expose no effort dial carry
	// `thinking: undefined` (baked at build time from
	// `compat.supportsReasoningEffort: false` on openai-responses*). The
	// wire-side omitReasoningEffort gate (stream.ts) is the actual strip; returning
	// undefined here avoids a redundant requireSupportedEffort throw that would
	// defeat the gate and surface a confusing "Compaction failed: Thinking effort
	// high is not supported by..." to the user.
	if (!model.thinking) return undefined;
	if (model.thinking.efforts.includes(reasoning)) return reasoning;
	const mappedReasoning = resolveSupportedMappedReasoningEffort(model, reasoning);
	if (mappedReasoning) return mappedReasoning;
	if (getCompatReasoningEffortMap(model)?.[reasoning] !== undefined) return reasoning;
	if (model.thinking.effortMap?.[reasoning] !== undefined) return reasoning;
	return requireSupportedEffort(model, reasoning);
}

function resolveGoogleThinkingOff<TApi extends Api>(model: Model<TApi>): NonNullable<GoogleOptions["thinking"]> {
	const thinking: NonNullable<GoogleOptions["thinking"]> = { enabled: false };
	if (!model.reasoning || !model.thinking) return thinking;
	if (model.thinking.mode === "budget" && (!model.thinking.requiresEffort || model.thinking.suppressWhenOff)) {
		thinking.budgetTokens = 0;
	} else if (model.thinking.mode === "google-level" && model.thinking.suppressWhenOff) {
		thinking.level = "MINIMAL";
	}
	return thinking;
}

const castApi = <TApi extends Api>(api: OptionsForApi<TApi>): OptionsForApi<Api> => api as OptionsForApi<Api>;

/**
 * Mandatory-reasoning endpoints (`thinking.requiresEffort`) reject disabled
 * or omitted thinking ("Reasoning is mandatory for this endpoint and cannot
 * be disabled") — clamp to the lowest supported effort instead.
 * `suppressWhenOff` models handle off provider-side via explicit wire
 * suppression. Collapsed pairs interplay: pair derivation strips member
 * flags (off routes to a bare SKU that CAN disable), while identity backfill
 * re-flags pairs whose logical id is itself mandatory (Gemini 3.x) — there
 * the clamp wins and the floored effort routes to the thinking SKU.
 */
function normalizeMandatoryReasoningOptions<TApi extends Api>(
	model: Model<TApi>,
	options?: SimpleStreamOptions,
): SimpleStreamOptions | undefined {
	if (
		!model.reasoning ||
		!model.thinking?.requiresEffort ||
		model.thinking.suppressWhenOff ||
		(options?.reasoning !== undefined && !options.disableReasoning && !options.forceReasoningOff)
	) {
		return options;
	}
	const floor = defaultSupportedEffort(model);
	if (floor === undefined) return options;
	return { ...options, reasoning: floor, disableReasoning: undefined, forceReasoningOff: undefined };
}

function supportsExplicitOpenAIResponsesPromptCache(compat: unknown): boolean {
	return (
		typeof compat === "object" &&
		compat !== null &&
		"supportsPromptCacheBreakpoints" in compat &&
		compat.supportsPromptCacheBreakpoints === true
	);
}

function isOpenAIResponsesPromptCacheSurface<TApi extends Api>(model: Model<TApi>): boolean {
	return (
		model.api === "openai-responses" ||
		model.api === "azure-openai-responses" ||
		(model.api === "openrouter" && $env.PI_OPENROUTER_RESPONSES !== "0")
	);
}

function assertExplicitOpenAIResponsesPromptCacheSupport<TApi extends Api>(
	model: Model<TApi>,
	options?: StreamOptions,
): void {
	if (
		model.transport === "pi-native" ||
		resolveCacheRetention(options?.cacheRetention) === "none" ||
		options?.promptCache?.mode !== "explicit" ||
		!isOpenAIResponsesPromptCacheSurface(model) ||
		supportsExplicitOpenAIResponsesPromptCache(model.compat)
	) {
		return;
	}
	throw new AIError.ConfigurationError(
		`OpenAI explicit prompt caching is unsupported for ${model.provider}/${model.id}; enable compat.supportsPromptCacheBreakpoints only for a compatible endpoint.`,
	);
}

function mapOptionsForApi<TApi extends Api>(
	model: Model<TApi>,
	rawOptions?: SimpleStreamOptions,
	apiKey?: string,
): OptionsForApi<TApi> {
	const options = normalizeMandatoryReasoningOptions(model, rawOptions);
	const reasoningSummary = options?.hideThinkingSummary ? null : options?.reasoningSummary;
	const simpleProviderOptions = getProviderDefinition(model.provider)?.mapSimpleOptions?.(options ?? {});
	const base = {
		temperature: options?.temperature,
		topP: options?.topP,
		topK: options?.topK,
		minP: options?.minP,
		presencePenalty: options?.presencePenalty,
		repetitionPenalty: options?.repetitionPenalty,
		stopSequences: options?.stopSequences,
		frequencyPenalty: options?.frequencyPenalty,
		maxTokens: options?.maxTokens ?? model.maxTokens ?? undefined,
		signal: options?.signal,
		maxHttpAttempts: options?.maxHttpAttempts,
		apiKey: apiKey ?? (typeof options?.apiKey === "string" ? options.apiKey : undefined),
		credentialId: options?.credentialId,
		oauthIdentity: options?.oauthIdentity,
		cacheRetention: options?.cacheRetention,
		headers: options?.headers,
		initiatorOverride: options?.initiatorOverride,
		maxRetryDelayMs: options?.maxRetryDelayMs,
		metadata: options?.metadata,
		taskBudget: options?.taskBudget,
		sessionId: options?.sessionId,
		promptCacheKey: options?.promptCacheKey,
		streamFirstEventTimeoutMs: options?.streamFirstEventTimeoutMs,
		streamIdleTimeoutMs: options?.streamIdleTimeoutMs,
		codexSseMaxAttempts: options?.codexSseMaxAttempts,
		providerSessionState: options?.providerSessionState,
		parentSessionId: options?.parentSessionId,
		parentProviderSessionState: options?.parentProviderSessionState,
		statefulResponses: options?.statefulResponses,
		minimizeEffort: options?.minimizeEffort,
		liveSteering: options?.liveSteering,
		maxInFlightRequests: options?.maxInFlightRequests,
		// Client-side queue priority, consumed by withProviderInFlightLimit before
		// dispatch: the default api path routes through this mapping before the
		// limiter runs (streamSimpleDispatch → streamUnguarded), so it must ride
		// the whitelist like maxInFlightRequests or the default (1) silently wins.
		requestPriority: options?.requestPriority,
		beforeDispatch: options?.beforeDispatch,
		onPayload: options?.onPayload,
		onResponse: options?.onResponse,
		onSseEvent: options?.onSseEvent,
		onProviderRetry: options?.onProviderRetry,
		onProviderLatch: options?.onProviderLatch,
		stallSignal: options?.stallSignal,
		execHandlers: options?.execHandlers,
		fetch: options?.fetch,
		fallbacks: options?.fallbacks,
		acceptEmptyResponse: options?.acceptEmptyResponse,
		onDiscardedAttempt: options?.onDiscardedAttempt,
		anthropicPrefixMismatchBehavior: options?.anthropicPrefixMismatchBehavior,
		omitDemotedReasoning: options?.omitDemotedReasoning,
		dumpRefusals: options?.dumpRefusals,
		textToolCalls: options?.textToolCalls,
		anthropicCompaction: options?.anthropicCompaction,
		anthropicSlowMode: options?.anthropicSlowMode,
		anthropicCacheKeepalive: options?.anthropicCacheKeepalive,
		streamFunctionCallArguments: options?.streamFunctionCallArguments,
		userProfileId: options?.userProfileId,
		prewarm: options?.prewarm,
		...simpleProviderOptions,
	};

	switch (model.api) {
		case "anthropic-messages": {
			// Omitted summaries win; progress updates replace them where the model writes them.
			const thinkingDisplay = options?.hideThinkingSummary
				? "omitted"
				: options?.thinkingProgressUpdates
					? "updates"
					: undefined;
			// Explicitly disable thinking when reasoning is not specified, the caller
			// disabled it, an external scratchpad replaces it, or the model doesn't
			// support it. These SimpleStreamOptions flags never reach AnthropicOptions
			// on their own, so fold them into thinkingEnabled here (mandatory-reasoning
			// models already clamp them away in normalizeMandatoryReasoningOptions).
			const reasoning = options?.reasoning;
			if (!reasoning || !model.reasoning || options?.disableReasoning || options?.forceReasoningOff) {
				return castApi<"anthropic-messages">({
					...base,
					requestModelId: resolveWireModelId(model, undefined),
					thinkingEnabled: false,
					toolChoice: mapAnthropicToolChoice(options?.toolChoice),
					thinkingDisplay,
					serviceTier: options?.serviceTier,
				});
			}

			let thinkingBudget = options.thinkingBudgets?.[reasoning] ?? ANTHROPIC_THINKING[standardEffort(reasoning)];
			if (thinkingBudget <= 0) {
				return castApi<"anthropic-messages">({
					...base,
					requestModelId: resolveWireModelId(model, undefined),
					thinkingEnabled: false,
					toolChoice: mapAnthropicToolChoice(options?.toolChoice),
					thinkingDisplay,
					serviceTier: options?.serviceTier,
				});
			}

			const thinkingMode = model.thinking?.mode;
			const effort =
				thinkingMode === "anthropic-adaptive" || thinkingMode === "anthropic-budget-effort"
					? mapEffortToAnthropicAdaptiveEffort(model, reasoning)
					: undefined;

			// A caller's maxTokens is the output it asked for, but thinking spends the
			// same max_tokens: adaptive thinking can use all of it and leave no answer.
			// Give thinking its budget on top, as the budget-only path below does. An
			// uncapped request keeps the provider default.
			const maxTokensWithThinking =
				base.maxTokens === undefined
					? undefined
					: maxTokensWithThinkingBudget(base.maxTokens, model.maxTokens, thinkingBudget);

			// For Opus 4.6+ and Sonnet 4.6+: use adaptive thinking with effort level
			// For older models: use budget-based thinking
			if (thinkingMode === "anthropic-adaptive") {
				return castApi<"anthropic-messages">({
					...base,
					maxTokens: maxTokensWithThinking,
					requestModelId: resolveWireModelId(model, reasoning),
					thinkingEnabled: true,
					effort,
					toolChoice: mapAnthropicToolChoice(options?.toolChoice),
					thinkingDisplay,
					serviceTier: options?.serviceTier,
				});
			}

			if (ANTHROPIC_USE_INTERLEAVED_THINKING) {
				if (
					model.maxTokens !== null &&
					model.maxTokens !== undefined &&
					model.maxTokens < thinkingBudget + OUTPUT_FALLBACK_BUFFER
				) {
					thinkingBudget = model.maxTokens - OUTPUT_FALLBACK_BUFFER;
				}
				if (thinkingBudget >= ANTHROPIC_THINKING.minimal) {
					return castApi<"anthropic-messages">({
						...base,
						maxTokens: maxTokensWithThinking,
						requestModelId: resolveWireModelId(model, reasoning),
						thinkingEnabled: true,
						thinkingBudgetTokens: thinkingBudget,
						effort,
						toolChoice: mapAnthropicToolChoice(options?.toolChoice),
						thinkingDisplay,
						serviceTier: options?.serviceTier,
					});
				}
			}

			// Caller's maxTokens is desired output, so add thinking budget on top. With no caller/model cap, use a finite total fallback.
			const maxTokens = maxTokensWithThinkingBudget(base.maxTokens, model.maxTokens, thinkingBudget);

			// Keep the provider's output buffer after thinking, reducing the
			// budget before its wire-level clamp could fall below the API minimum.
			if (maxTokens < thinkingBudget + OUTPUT_FALLBACK_BUFFER) {
				thinkingBudget = maxTokens - OUTPUT_FALLBACK_BUFFER;
			}

			// If thinking budget is too low, disable thinking
			if (thinkingBudget < ANTHROPIC_THINKING.minimal) {
				return castApi<"anthropic-messages">({
					...base,
					requestModelId: resolveWireModelId(model, undefined),
					thinkingEnabled: false,
					toolChoice: mapAnthropicToolChoice(options?.toolChoice),
					thinkingDisplay,
					serviceTier: options?.serviceTier,
				});
			} else {
				return castApi<"anthropic-messages">({
					...base,
					maxTokens,
					requestModelId: resolveWireModelId(model, reasoning),
					thinkingEnabled: true,
					thinkingBudgetTokens: thinkingBudget,
					effort,
					toolChoice: mapAnthropicToolChoice(options?.toolChoice),
					thinkingDisplay,
					serviceTier: options?.serviceTier,
				});
			}
		}

		case "bedrock-converse-stream": {
			const bedrockBase: BedrockOptions = {
				...base,
				// Explicit reasoning-off must fold here like the anthropic-messages
				// branch: the provider gates thinking only on `reasoning`, and the
				// budget path below must not inflate a capped request for thinking
				// that was turned off.
				reasoning:
					options?.disableReasoning || options?.forceReasoningOff ? undefined : standardEffort(options?.reasoning),
				thinkingBudgets: options?.thinkingBudgets,
				toolChoice: mapAnthropicToolChoice(options?.toolChoice),
				thinkingDisplay: options?.hideThinkingSummary ? "omitted" : undefined,
				reasoningSummary: options?.hideThinkingSummary ? null : undefined,
				guardrailIdentifier: model.guardrailIdentifier ?? options?.guardrailIdentifier,
				guardrailVersion: model.guardrailVersion ?? options?.guardrailVersion,
				guardrailTrace: model.guardrailTrace ?? options?.guardrailTrace,
				requestMetadata: options?.requestMetadata,
			};
			// Adaptive Claude shares max_tokens between thinking and the answer, like
			// the anthropic-messages adaptive path: a caller's cap is the output it
			// wants, so add the effort's budget on top. Uncapped requests keep the
			// provider default.
			if (model.thinking?.mode === "anthropic-adaptive") {
				const reasoning = bedrockBase.reasoning;
				const budget = reasoning
					? (options?.thinkingBudgets?.[reasoning] ?? BEDROCK_CLAUDE_THINKING[reasoning])
					: 0;
				if (!model.reasoning || bedrockBase.maxTokens === undefined || budget <= 0) {
					return castApi<"bedrock-converse-stream">(bedrockBase);
				}
				return castApi<"bedrock-converse-stream">({
					...bedrockBase,
					maxTokens: maxTokensWithThinkingBudget(bedrockBase.maxTokens, model.maxTokens, budget),
				});
			}
			// Effort mode sends effort directly, no budget_tokens — skip budget inflation.
			if (model.thinking?.mode === "effort") {
				return castApi<"bedrock-converse-stream">(bedrockBase);
			}
			const budgetInfo = resolveBedrockThinkingBudget(model as Model<"bedrock-converse-stream">, options);
			if (!budgetInfo) return bedrockBase as OptionsForApi<TApi>;
			let maxTokens = bedrockBase.maxTokens ?? model.maxTokens ?? OUTPUT_CAP_WHEN_UNKNOWN;
			let thinkingBudgets = bedrockBase.thinkingBudgets;
			if (maxTokens <= budgetInfo.budget) {
				const desiredMaxTokens = Math.min(
					model.maxTokens ?? Number.POSITIVE_INFINITY,
					budgetInfo.budget + MIN_OUTPUT_TOKENS,
				);
				if (desiredMaxTokens > maxTokens) {
					maxTokens = desiredMaxTokens;
				}
			}
			if (maxTokens <= budgetInfo.budget) {
				const adjustedBudget = Math.max(0, maxTokens - MIN_OUTPUT_TOKENS);
				thinkingBudgets = { ...thinkingBudgets, [budgetInfo.level]: adjustedBudget };
			}
			return castApi<"bedrock-converse-stream">({ ...bedrockBase, maxTokens, thinkingBudgets });
		}

		case "openrouter": {
			const useResponses = $env.PI_OPENROUTER_RESPONSES !== "0";
			if (useResponses) {
				return castApi<"openai-responses">({
					...base,
					reasoning: resolveOpenAiReasoningEffort(model, options),
					toolChoice: mapOpenAiToolChoice(options?.toolChoice),
					serviceTier: options?.serviceTier,
					reasoningSummary,
					openrouterVariant: options?.openrouterVariant,
					maxTokensExplicit: rawOptions?.maxTokens !== undefined,
					disableReasoning: options?.disableReasoning,
					// Forwarded, not folded: the Responses record reads both flags
					// itself (`applyResponsesCompatPolicy`).
					forceReasoningOff: options?.forceReasoningOff,
					textVerbosity: options?.textVerbosity,
					promptCache: options?.promptCache,
					preferWebsockets: options?.preferWebsockets,
				});
			}
			return castApi<"openai-completions">({
				...base,
				reasoning: resolveOpenAiReasoningEffort(model, options),
				// `OpenAICompletionsOptions` carries no forceReasoningOff; fold it.
				disableReasoning: options?.disableReasoning || options?.forceReasoningOff,
				toolChoice: mapOpenAiToolChoice(options?.toolChoice),
				serviceTier: options?.serviceTier,
				openrouterVariant: options?.openrouterVariant,
				maxTokensExplicit: rawOptions?.maxTokens !== undefined,
				promptCache: options?.promptCache,
			});
		}

		case "openai-completions":
			return castApi<"openai-completions">({
				...base,
				reasoning: resolveOpenAiReasoningEffort(model, options),
				// `OpenAICompletionsOptions` carries no forceReasoningOff; fold it.
				disableReasoning: options?.disableReasoning || options?.forceReasoningOff,
				toolChoice: mapOpenAiToolChoice(options?.toolChoice),
				serviceTier: options?.serviceTier,
				openrouterVariant: options?.openrouterVariant,
				maxTokensExplicit: rawOptions?.maxTokens !== undefined,
				promptCache: options?.promptCache,
			});

		case "openai-responses":
			return castApi<"openai-responses">({
				...base,
				reasoning: resolveOpenAiReasoningEffort(model, options),
				toolChoice: mapOpenAiToolChoice(options?.toolChoice),
				serviceTier: options?.serviceTier,
				reasoningSummary,
				openrouterVariant: options?.openrouterVariant,
				maxTokensExplicit: rawOptions?.maxTokens !== undefined,
				disableReasoning: options?.disableReasoning,
				forceReasoningOff: options?.forceReasoningOff,
				textVerbosity: options?.textVerbosity,
				promptCache: options?.promptCache,
				storeResponses: options?.storeResponses,
				preferWebsockets: options?.preferWebsockets,
			});

		case "azure-openai-responses":
			return castApi<"azure-openai-responses">({
				...base,
				reasoning: resolveOpenAiReasoningEffort(model, options),
				toolChoice: mapOpenAiToolChoice(options?.toolChoice),
				serviceTier: options?.serviceTier,
				reasoningSummary,
				promptCache: options?.promptCache,
				disableReasoning: options?.disableReasoning || options?.forceReasoningOff,
				forceReasoningOff: options?.forceReasoningOff,
			});

		case "openai-codex-responses":
			return castApi<"openai-codex-responses">({
				...base,
				reasoning: resolveMappedReasoningEffort(model, options),
				toolChoice: mapOpenAiToolChoice(options?.toolChoice),
				serviceTier: options?.serviceTier,
				preferWebsockets: options?.preferWebsockets,
				codexCompaction: options?.codexCompaction,
				codexAccessPrograms: options?.codexAccessPrograms,
				reasoningSummary,
				textVerbosity: options?.textVerbosity,
				disableReasoning: options?.disableReasoning,
				forceReasoningOff: options?.forceReasoningOff,
			});

		case "google-generative-ai": {
			// Explicitly disable thinking when reasoning is absent, unsupported, or
			// replaced by the caller's external scratchpad. Gemini defaults thinking on.
			const reasoning = options?.reasoning;
			const thinkingOff = () =>
				castApi<"google-generative-ai">({
					...base,
					serviceTier: options?.serviceTier,
					thinking: resolveGoogleThinkingOff(model),
					toolChoice: mapGoogleToolChoice(options?.toolChoice),
					cachedContent: options?.cachedContent,
				});
			if (!reasoning || !model.reasoning || options?.disableReasoning || options?.forceReasoningOff) {
				return thinkingOff();
			}

			const googleModel = model as Model<"google-generative-ai">;
			const effort = standardEffort(requireSupportedEffort(googleModel, reasoning));

			// Gemini 3+ models use thinkingLevel exclusively instead of thinkingBudget.
			// https://ai.google.dev/gemini-api/docs/thinking#set-budget
			if (googleModel.thinking?.mode === "google-level") {
				return castApi<"google-generative-ai">({
					...base,
					// Caller's maxTokens is desired output; Gemini counts thinking against the cap.
					maxTokens: googleMaxOutputTokens(
						base.maxTokens,
						model,
						googleThinkingHeadroom(model, effort, options?.thinkingBudgets),
					),
					serviceTier: options?.serviceTier,
					thinking: {
						enabled: true,
						level: mapEffortToGoogleThinkingLevel(effort, googleModel),
					},
					hideThinkingSummary: options?.hideThinkingSummary,
					toolChoice: mapGoogleToolChoice(options?.toolChoice),
					cachedContent: options?.cachedContent,
				});
			}

			const requestedBudget = getGoogleBudget(googleModel, effort, options?.thinkingBudgets);
			const maxTokens = googleMaxOutputTokens(
				base.maxTokens,
				model,
				requestedBudget > 0 ? requestedBudget : googleThinkingHeadroom(model, effort, options?.thinkingBudgets),
			);
			let budgetTokens = requestedBudget;
			// If not enough room for thinking + output, reduce thinking budget.
			if (requestedBudget > 0 && maxTokens !== undefined && maxTokens <= requestedBudget) {
				budgetTokens = maxTokens - MIN_OUTPUT_TOKENS;
				if (budgetTokens <= 0) return thinkingOff();
			}
			return castApi<"google-generative-ai">({
				...base,
				maxTokens,
				thinking: {
					enabled: true,
					budgetTokens,
				},
				hideThinkingSummary: options?.hideThinkingSummary,
				toolChoice: mapGoogleToolChoice(options?.toolChoice),
				cachedContent: options?.cachedContent,
			});
		}

		case "google-vertex": {
			// Explicitly disable thinking when reasoning is absent, unsupported, or
			// replaced by the caller's external scratchpad.
			const reasoning = options?.reasoning;
			const thinkingOff = () =>
				castApi<"google-vertex">({
					...base,
					serviceTier: options?.serviceTier,
					thinking: resolveGoogleThinkingOff(model),
					toolChoice: mapGoogleToolChoice(options?.toolChoice),
					cachedContent: options?.cachedContent,
				});
			if (!reasoning || !model.reasoning || options?.disableReasoning || options?.forceReasoningOff) {
				return thinkingOff();
			}

			const vertexModel = model as Model<"google-vertex">;
			const effort = standardEffort(requireSupportedEffort(vertexModel, reasoning));
			const geminiModel = vertexModel as unknown as Model<"google-generative-ai">;

			if (geminiModel.thinking?.mode === "google-level") {
				return castApi<"google-vertex">({
					...base,
					// Caller's maxTokens is desired output; Gemini counts thinking against the cap.
					maxTokens: googleMaxOutputTokens(
						base.maxTokens,
						model,
						googleThinkingHeadroom(model, effort, options?.thinkingBudgets),
					),
					serviceTier: options?.serviceTier,
					thinking: {
						enabled: true,
						level: mapEffortToGoogleThinkingLevel(effort, model),
					},
					hideThinkingSummary: options?.hideThinkingSummary,
					toolChoice: mapGoogleToolChoice(options?.toolChoice),
					cachedContent: options?.cachedContent,
				});
			}

			const requestedBudget = getGoogleBudget(geminiModel, effort, options?.thinkingBudgets);
			const maxTokens = googleMaxOutputTokens(
				base.maxTokens,
				model,
				requestedBudget > 0 ? requestedBudget : googleThinkingHeadroom(model, effort, options?.thinkingBudgets),
			);
			let budgetTokens = requestedBudget;
			// If not enough room for thinking + output, reduce thinking budget.
			if (requestedBudget > 0 && maxTokens !== undefined && maxTokens <= requestedBudget) {
				budgetTokens = maxTokens - MIN_OUTPUT_TOKENS;
				if (budgetTokens <= 0) return thinkingOff();
			}
			return castApi<"google-vertex">({
				...base,
				maxTokens,
				serviceTier: options?.serviceTier,
				thinking: {
					enabled: true,
					budgetTokens,
				},
				hideThinkingSummary: options?.hideThinkingSummary,
				toolChoice: mapGoogleToolChoice(options?.toolChoice),
				cachedContent: options?.cachedContent,
			});
		}

		case "google-interactions": {
			// Gemini cannot turn thinking off; reasoning-off maps to the model's lowest
			// level. `max_output_tokens` is sent only when the caller asked for a cap:
			// the row's 65,536 default would only restate the server's own.
			const thinkingOff = !options?.reasoning || options.disableReasoning || options.forceReasoningOff;
			const thinkingLevel = !model.reasoning
				? undefined
				: thinkingOff || !options?.reasoning
					? minimumSupportedEffort(model)
					: requireSupportedEffort(model, options.reasoning);
			return castApi<"google-interactions">({
				...base,
				maxTokens: rawOptions?.maxTokens,
				thinkingLevel,
				hideThinkingSummary: options?.hideThinkingSummary,
				toolChoice: mapGoogleToolChoice(options?.toolChoice),
			});
		}

		case "ollama-chat":
			return castApi<"ollama-chat">({
				...base,
				reasoning: resolveOpenAiReasoningEffort(model, options),
				disableReasoning: options?.disableReasoning,
				toolChoice: options?.toolChoice,
			});

		case "kiro-api":
			return castApi<"kiro-api">({
				...base,
				reasoning: options?.reasoning,
				disableReasoning: options?.disableReasoning || options?.forceReasoningOff,
				hideThinkingSummary: options?.hideThinkingSummary,
			});

		case "cursor-agent": {
			const execHandlers = options?.cursorExecHandlers ?? options?.execHandlers;
			const onToolResult = options?.cursorOnToolResult ?? execHandlers?.onToolResult;
			const cursorModel = model as Model<"cursor-agent">;
			const effort =
				options?.reasoning && !options.disableReasoning && !options.forceReasoningOff && cursorModel.reasoning
					? requireSupportedEffort(cursorModel, options.reasoning)
					: undefined;
			return castApi<"cursor-agent">({
				...base,
				execHandlers,
				onToolResult,
				externalToolExecutor: options?.cursorExternalToolExecutor,
				wireModelId: resolveWireModelId(cursorModel, effort),
				hideThinkingSummary: options?.hideThinkingSummary,
			});
		}

		case "factory-droid-agent": {
			const factoryModel = model as Model<"factory-droid-agent">;
			const reasoning =
				options?.reasoning && !options.disableReasoning && !options.forceReasoningOff
					? requireSupportedEffort(factoryModel, options.reasoning)
					: undefined;
			return castApi<"factory-droid-agent">({
				...base,
				// The wrapper resolves native defaults for the selected OAuth
				// account; do not turn the discovery scope's cap into a caller cap.
				maxTokens: options?.maxTokens,
				reasoning,
				disableReasoning: options?.disableReasoning || options?.forceReasoningOff,
				disableServerSideFallback: options?.disableServerSideFallback,
				hideThinkingSummary: options?.hideThinkingSummary,
				textVerbosity: options?.textVerbosity,
				serviceTier: options?.serviceTier,
				toolChoice: options?.toolChoice,
			});
		}

		case "gitlab-duo-agent":
			return castApi<"gitlab-duo-agent">({
				...base,
				cwd: options?.cwd,
				toolChoice: options?.toolChoice,
			});
		case "apple-foundation-models":
			return castApi<"apple-foundation-models">({
				...base,
				toolChoice: options?.toolChoice,
				reasoning:
					options?.disableReasoning || options?.forceReasoningOff ? undefined : standardEffort(options?.reasoning),
			});
		case "devin-agent": {
			const devinModel = model as Model<"devin-agent">;
			const effort =
				options?.reasoning && !options.disableReasoning
					? requireSupportedEffort(devinModel, options.reasoning)
					: undefined;
			return castApi<"devin-agent">({
				...base,
				chatModelUid: resolveWireModelId(devinModel, effort),
				serviceTier: options?.serviceTier,
			});
		}
		case "antigravity-acp": {
			const agyModel = model as Model<"antigravity-acp">;
			const reasoning =
				options?.reasoning && !options.disableReasoning && !options.forceReasoningOff && agyModel.reasoning
					? standardEffort(requireSupportedEffort(agyModel, options.reasoning))
					: undefined;
			return castApi<"antigravity-acp">({ ...base, cwd: options?.cwd, reasoning });
		}
		default:
			throw new AIError.ConfigurationError(`Unhandled API in mapOptionsForApi: ${model.api}`);
	}
}

function getGoogleBudget(
	model: Model<"google-generative-ai">,
	effort: Effort,
	customBudgets?: ThinkingBudgets,
): number {
	requireSupportedEffort(model, effort);

	// Custom budgets take precedence if provided for this level
	if (customBudgets?.[effort] !== undefined) {
		return customBudgets[effort]!;
	}

	// See https://ai.google.dev/gemini-api/docs/thinking#set-budget
	const resolvedBudget = model.thinking?.effortBudgets?.[effort];
	if (resolvedBudget !== undefined) return resolvedBudget;

	// Unknown model - use dynamic
	return -1;
}
