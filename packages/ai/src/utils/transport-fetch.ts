import { resolveExtraCa, withExtraCaInit } from "@oh-my-pi/pi-utils";
import type * as CoworkFetchModule from "../providers/cowork-fetch";
import { withInferenceUserAgent } from "../providers/inference-headers";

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

/** Stamped on a fetch already built by {@link transportFetch}: rebuilds that transport with one more admission. */
const TRANSPORT_FETCH = Symbol("omp.transportFetch");

type TransportFetch = FetchImpl & {
	[TRANSPORT_FETCH]?: (
		beforeDispatch: (() => void) | undefined,
		onDispatchRefusal?: (error: unknown) => void,
	) => TransportFetch;
};

/**
 * The one fetch every inference request goes through. Per call it applies, in
 * order: the inference User-Agent default, `NODE_EXTRA_CA_CERTS`, the
 * proxy, and `PI_REQ_DEBUG` request/response recording — then
 * calls `fetchImpl` (or the model's default fetch) exactly once.
 *
 * A request whose signal already aborted is refused with the signal's reason,
 * as `fetch` refuses it, before `beforeDispatch` and without calling
 * `fetchImpl`. `beforeDispatch` runs once for every other HTTP attempt,
 * including retries and resends, immediately before the send: after the
 * awaited `PI_REQ_DEBUG` recording and before dispatch bookkeeping. A thrown
 * refusal prevents that attempt.
 * `onDispatchRefusal` observes only that refusal, before it is rethrown; a
 * caller with a retrying transport can stop its request without wrapping the
 * admission callback or changing its identity.
 *
 * Idempotent: the built fetch is stamped and returned as-is on later passes
 * that supply no callback or its own. `streamSimple` re-enters `stream`, and
 * `streamSimpleRequest` re-enters itself on auth retries, so without the stamp
 * each entry point would add another layer (three PI_REQ_DEBUG dumps for one
 * request). A pass with a new callback rebuilds the same transport once; the
 * rebuilt fetch runs the stamped fetch's callback and then the new one.
 */
export function transportFetch(
	model: Model<Api>,
	fetchImpl: FetchImpl | undefined,
	beforeDispatch?: () => void,
	onDispatchRefusal?: (error: unknown) => void,
): FetchImpl {
	const given = fetchImpl as TransportFetch | undefined;
	const rebuild = given?.[TRANSPORT_FETCH];
	if (given && rebuild) {
		return beforeDispatch || onDispatchRefusal ? rebuild(beforeDispatch, onDispatchRefusal) : given;
	}
	const base =
		given ??
		(model.provider === "anthropic" && model.api === "anthropic-messages" ? lazyCoworkFetch : globalThis.fetch);
	const proxyUrl = getProxyForProvider(model.provider);
	// Cowork uses node:https, which does not read the standard proxy variables.
	const proxyFallback = base === lazyCoworkFetch ? "standard" : undefined;

	const build = (
		admissions: (() => void) | readonly (() => void)[] | undefined,
		onRefusal = onDispatchRefusal,
	): TransportFetch => {
		const fetch: TransportFetch = async (input, init) => {
			// A wrapper above the transport (body compression) can still be preparing
			// when the caller aborts; a fetch that ignores the signal would send anyway.
			const signal = init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : undefined;
			signal?.throwIfAborted();
			init = withInferenceUserAgent(input, init);
			const extraCa = resolveExtraCa();
			if (extraCa) init = withExtraCaInit(init, extraCa);
			if (proxyUrl || proxyFallback) init = withProxyInit(input, init, proxyUrl, proxyFallback);
			// Recording the request awaits a file write, so admission waits for it and decides the send itself.
			const session = isRequestDebugEnabled() ? await createFetchRequestDebugSession(input, init) : undefined;
			if (session) signal?.throwIfAborted();
			try {
				if (typeof admissions === "function") admissions();
				else if (admissions) for (const admit of admissions) admit();
			} catch (error) {
				try {
					onRefusal?.(error);
				} finally {
					throw error;
				}
			}
			if ((init?.method ?? (input instanceof Request ? input.method : "GET")) === "POST") {
				recordDispatchOrigin(model, input);
			}
			if (!session) return base(input, init);
			return session.wrapResponse(await base(input, init));
		};
		if (base.preconnect) fetch.preconnect = base.preconnect;
		fetch[TRANSPORT_FETCH] = (extra, reportRefusal) => {
			let next = admissions;
			if (extra) {
				if (typeof admissions === "function") {
					if (extra !== admissions) next = [admissions, extra];
				} else if (!admissions?.includes(extra)) {
					next = admissions ? [...admissions, extra] : extra;
				}
			}
			const report =
				onRefusal && reportRefusal && onRefusal !== reportRefusal
					? (error: unknown) => {
							try {
								onRefusal(error);
							} finally {
								reportRefusal(error);
							}
						}
					: (reportRefusal ?? onRefusal);
			return next === admissions && report === onRefusal ? fetch : build(next, report);
		};
		return fetch;
	};
	return build(beforeDispatch);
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

/** Options-bag form of {@link transportFetch}; returns `options` untouched when its fetch is already built. */
export function withTransportFetch<T extends { fetch?: FetchImpl }>(model: Model<Api>, options: T): T {
	const fetch = transportFetch(model, options.fetch);
	return fetch === options.fetch ? options : { ...options, fetch };
}
