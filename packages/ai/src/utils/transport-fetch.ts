import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { stencilCloudTunnelUrl } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { isUnexpectedSocketCloseMessage, resolveExtraCa, withExtraCaInit } from "@oh-my-pi/pi-utils";
import { ConnectionLostBeforeResponseError } from "../error";
import type * as CoworkFetchModule from "../providers/cowork-fetch";
import { withInferenceUserAgent } from "../providers/inference-headers";
import { piNativeTunnelUrl } from "../providers/pi-native-client";

// Lazy loader: keeps cowork-fetch (node:https, internal:http, node:tls, node:zlib)
// off CLI startup until an Anthropic Messages request actually runs.
let coworkFetchPromise: Promise<typeof CoworkFetchModule.coworkFetch> | undefined;
const lazyCoworkFetch: FetchImpl = async (input, init) => {
	coworkFetchPromise ??= import("../providers/cowork-fetch").then(m => m.coworkFetch);
	const fn = await coworkFetchPromise;
	return fn(input, init);
};
import type { Api, FetchImpl, Model } from "../types";
import { getProxyForProvider, withProxyInit } from "./proxy";
import { createFetchRequestDebugSession, isRequestDebugEnabled } from "./request-debug";
import type * as TunnelFetchModule from "./tunnel-fetch";

// Lazy loader: the delta tunnel brings node:zlib and the WebSocket channel, which only an
// opted-in request needs.
let tunnelFetchPromise: Promise<typeof TunnelFetchModule.tunnelFetch> | undefined;
function lazyTunnelFetch(direct: FetchImpl, target: TunnelFetchModule.TunnelFetchTarget): FetchImpl {
	let tunneled: FetchImpl | undefined;
	const fetch: FetchImpl = async (input, init) => {
		if (!tunneled) {
			tunnelFetchPromise ??= import("./tunnel-fetch").then(m => m.tunnelFetch);
			tunneled = (await tunnelFetchPromise)(direct, target);
		}
		return tunneled(input, init);
	};
	if (direct.preconnect) fetch.preconnect = direct.preconnect;
	return fetch;
}

/**
 * The delta tunnel `model`'s inference POSTs may ride: the `omp auth-gateway` a pi-native provider
 * streams through, or Stencil Cloud for a provider whose catalog rule marks one; else none.
 */
function deltaTunnelUrl(model: Model<Api>): string | undefined {
	if (model.transport === "pi-native") return piNativeTunnelUrl(model);
	return resolveCatalogPolicy(model).supportsDeltaTunnel === true ? stencilCloudTunnelUrl(model.baseUrl) : undefined;
}

/** Bytes `fetch` sends for `body`, or `undefined` when only reading it would tell. */
function requestBodyBytes(body: RequestInit["body"]): number | undefined {
	if (typeof body === "string") return Buffer.byteLength(body);
	return body instanceof ArrayBuffer || ArrayBuffer.isView(body) ? body.byteLength : undefined;
}

/**
 * Calls `fetch` with the request untouched. A socket closed before the response
 * headers rejects with how long the request ran and how large its body was,
 * keeping Bun's error as `cause`. Once headers arrive `fetch` has resolved, so a
 * later drop fails the body read with its own error.
 */
async function fetchNamingLostConnection(
	fetch: FetchImpl,
	input: string | URL | Request,
	init: RequestInit | undefined,
): Promise<Response> {
	const startedAt = performance.now();
	try {
		return await fetch(input, init);
	} catch (error) {
		if (!(error instanceof Error) || !isUnexpectedSocketCloseMessage(error.message)) throw error;
		throw new ConnectionLostBeforeResponseError(error, {
			bodyBytes: requestBodyBytes(init?.body),
			bodySent: undefined,
			elapsedMs: performance.now() - startedAt,
		});
	}
}

/** Stamped on a fetch already built by {@link transportFetch}: the admissions it runs before each attempt. */
const TRANSPORT_FETCH = Symbol("omp.transportFetch");

type TransportFetch = FetchImpl & { [TRANSPORT_FETCH]?: ReadonlySet<() => void> };

function requestSignal(input: string | URL | Request, init: RequestInit | undefined): AbortSignal | null | undefined {
	return init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : undefined;
}

/**
 * The one fetch every inference request goes through. Per call it applies, in
 * order: the inference User-Agent default, `NODE_EXTRA_CA_CERTS`, the
 * proxy, and `PI_REQ_DEBUG` request/response recording — then
 * calls `fetchImpl` (or the model's default fetch) exactly once. A connection
 * the default fetch loses before the response is reported with the request's
 * elapsed time and body size.
 *
 * A request whose signal already aborted is refused with the signal's reason,
 * as `fetch` refuses it, before `beforeDispatch` and without calling
 * `fetchImpl`. `beforeDispatch` runs for every other HTTP attempt, including
 * retries, before dispatch bookkeeping; a thrown refusal prevents that attempt.
 *
 * `deltaTunnel` (the request's `deltaTunnel` option, with its session id) sends
 * the provider's inference POSTs through its WebSocket delta tunnel when it has
 * one ({@link deltaTunnelUrl}); without it no socket is ever opened.
 *
 * Idempotent: the built fetch is stamped and returned as-is on later passes,
 * unless a pass brings a `beforeDispatch` it does not run yet: that admission
 * then runs first, over the built fetch, whose own admissions, tunnel and
 * recording stay as built. `streamSimple` re-enters `stream`, and
 * `streamSimpleRequest` re-enters itself on auth retries, so without the stamp
 * each entry point would add another layer (three PI_REQ_DEBUG dumps for one
 * request).
 */
export function transportFetch(
	model: Model<Api>,
	fetchImpl: FetchImpl | undefined,
	beforeDispatch?: () => void,
	deltaTunnel?: { sessionId?: string },
): FetchImpl {
	const given = fetchImpl as TransportFetch | undefined;
	const admissions = given?.[TRANSPORT_FETCH];
	if (given && admissions) {
		return !beforeDispatch || admissions.has(beforeDispatch) ? given : admitted(given, admissions, beforeDispatch);
	}
	const direct =
		given ??
		(model.provider === "anthropic" && model.api === "anthropic-messages" ? lazyCoworkFetch : globalThis.fetch);
	const http: FetchImpl = given ?? ((input, init) => fetchNamingLostConnection(direct, input, init));
	const proxyUrl = getProxyForProvider(model.provider);
	// Cowork uses node:https, which does not read the standard proxy variables.
	const proxyFallback = direct === lazyCoworkFetch ? "standard" : undefined;
	// The tunnel sits below the debug recorder: PI_REQ_DEBUG still sees whole requests and responses.
	const tunnelUrl = deltaTunnel ? deltaTunnelUrl(model) : undefined;
	const base =
		deltaTunnel && tunnelUrl
			? lazyTunnelFetch(http, {
					url: tunnelUrl,
					sessionId: deltaTunnel.sessionId,
					lane: model.transport === "pi-native" ? model.provider : undefined,
				})
			: http;

	const fetch: TransportFetch = async (input, init) => {
		// A wrapper above the transport (body compression) can still be preparing
		// when the caller aborts; a fetch that ignores the signal would send anyway.
		requestSignal(input, init)?.throwIfAborted();
		beforeDispatch?.();
		if ((init?.method ?? (input instanceof Request ? input.method : "GET")) === "POST") {
			recordDispatchOrigin(model, input);
		}
		init = withInferenceUserAgent(input, init);
		const extraCa = resolveExtraCa();
		if (extraCa) init = withExtraCaInit(init, extraCa);
		if (proxyUrl || proxyFallback) init = withProxyInit(input, init, proxyUrl, proxyFallback);
		if (!isRequestDebugEnabled()) return base(input, init);
		const session = await createFetchRequestDebugSession(input, init);
		return session.wrapResponse(await base(input, init));
	};
	if (direct.preconnect) fetch.preconnect = direct.preconnect;
	fetch[TRANSPORT_FETCH] = new Set(beforeDispatch ? [beforeDispatch] : []);
	return fetch;
}

/** `built` behind `beforeDispatch`, which runs first on every attempt; `built` keeps its own admissions. */
function admitted(
	built: TransportFetch,
	admissions: ReadonlySet<() => void>,
	beforeDispatch: () => void,
): TransportFetch {
	const fetch: TransportFetch = async (input, init) => {
		requestSignal(input, init)?.throwIfAborted();
		beforeDispatch();
		return built(input, init);
	};
	if (built.preconnect) fetch.preconnect = built.preconnect;
	fetch[TRANSPORT_FETCH] = new Set([...admissions, beforeDispatch]);
	return fetch;
}

const dispatchOrigins = new Map<string, string>();
const DISPATCH_ORIGIN_CACHE_MAX = 1024;

function dispatchKey(model: Model<Api>): string {
	return `${model.provider}\u0000${model.baseUrl}`;
}

function recordDispatchOrigin(model: Model<Api>, input: string | URL | Request): void {
	let origin: string;
	try {
		origin = new URL(input instanceof Request ? input.url : input).origin;
	} catch {
		return;
	}
	const key = dispatchKey(model);
	if (dispatchOrigins.get(key) === origin) return;
	if (dispatchOrigins.size >= DISPATCH_ORIGIN_CACHE_MAX) dispatchOrigins.clear();
	dispatchOrigins.set(key, origin);
}

/**
 * Origin of the last inference request {@link model} actually sent, after
 * every dispatch-time rewrite (credential endpoints, env overrides, regional
 * hosts); `undefined` before its first request.
 */
export function lastDispatchOrigin(model: Model<Api>): string | undefined {
	return dispatchOrigins.get(dispatchKey(model));
}

/** Test hook: forgets every recorded dispatch origin. */
export function resetDispatchOriginsForTesting(): void {
	dispatchOrigins.clear();
}

/**
 * Options-bag form of {@link transportFetch}, with the request's `beforeHttpAttempt` as its admission; returns
 * `options` untouched when its fetch is already built and runs that admission.
 */
export function withTransportFetch<
	T extends { fetch?: FetchImpl; beforeHttpAttempt?: () => void; deltaTunnel?: boolean; sessionId?: string },
>(model: Model<Api>, options: T): T {
	const fetch = transportFetch(
		model,
		options.fetch,
		options.beforeHttpAttempt,
		options.deltaTunnel === true ? { sessionId: options.sessionId } : undefined,
	);
	return fetch === options.fetch ? options : { ...options, fetch };
}
