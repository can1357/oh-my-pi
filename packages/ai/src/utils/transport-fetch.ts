import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { stencilCloudTunnelUrl } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { logger, resolveExtraCa, withExtraCaInit } from "@oh-my-pi/pi-utils";
import type * as CoworkFetchModule from "../providers/cowork-fetch";
import { withInferenceUserAgent } from "../providers/inference-headers";
import { piNativeTunnelUrl } from "../providers/pi-native-client";

// Lazy loader: keeps cowork-fetch (node:https, internal:http, node:tls, node:zlib)
// off CLI startup until an Anthropic Messages request actually runs.
let coworkFetchPromise: Promise<typeof CoworkFetchModule.coworkFetch> | undefined;
import type { Api, FetchImpl, Model, StreamOptions } from "../types";
import { getProxyForProvider, withProxyInit } from "./proxy";
import { createFetchRequestDebugSession, isRequestDebugEnabled } from "./request-debug";
import type * as TunnelFetchModule from "./tunnel-fetch";

// Lazy loader: the delta tunnel brings node:zlib and the WebSocket channel, which only an
// opted-in request needs.
let tunnelFetchPromise: Promise<typeof TunnelFetchModule.tunnelFetch> | undefined;

/**
 * The delta tunnel `model`'s inference POSTs may ride: the `omp auth-gateway` a pi-native provider
 * streams through, or Stencil Cloud for a provider whose catalog rule marks one; else none.
 */
function deltaTunnelUrl(model: Model<Api>): string | undefined {
	if (model.transport === "pi-native") return piNativeTunnelUrl(model);
	return resolveCatalogPolicy(model).supportsDeltaTunnel === true ? stencilCloudTunnelUrl(model.baseUrl) : undefined;
}

/** Stamped on a fetch already built by {@link transportFetch} ({@link TransportStamp}): rebuilds that transport. */
const TRANSPORT_FETCH = Symbol("omp.transportFetch");

/** Stamped on an admission that wraps another: transports dedupe admissions by the callback they stand for. */
const WRAPPED_ADMISSION = Symbol("omp.wrappedAdmission");

/**
 * Stamped on a request root's admission ({@link createDispatchRefusalFence}): runs any admission of that request through
 * the root, so a transport rebuilt with the root's admission reports every admission it holds to the root.
 */
const REQUEST_ROOT = Symbol("omp.requestRoot");

/**
 * Runs one admission of a logical request through the request's root, as the root runs the request's own. `accepted`
 * hears the refusal the root records for that admission, or the one it recorded before and throws again, and never a
 * throw the root ends as the caller's cancellation. The observer's own failure is only logged.
 */
type RootAdmission = (admission: () => void, accepted?: (error: unknown) => void) => void;

type Admission = (() => void) & { [WRAPPED_ADMISSION]?: Admission; [REQUEST_ROOT]?: RootAdmission };

/** What {@link transportFetch} stamps on a fetch it built. */
interface TransportStamp {
	/** Whether the transport runs an admission at its sends. */
	readonly admits: boolean;
	/** The same transport with no admission and no refusal observer, for traffic that is not a model payload. */
	withoutDispatchAdmission(): TransportFetch;
	/**
	 * The same transport with one more admission and refusal observer. Its admissions run through `root`: by default
	 * the root `beforeDispatch` is the admission of, else the root the transport already reported to.
	 */
	rebuild(
		beforeDispatch: (() => void) | undefined,
		onDispatchRefusal?: (error: unknown) => void,
		root?: RootAdmission,
	): TransportFetch;
}

type TransportFetch = FetchImpl & { [TRANSPORT_FETCH]?: TransportStamp };

/** What {@link transportFetch} stamped on `fetchImpl`, if it built it. */
function transportStamp(fetchImpl: FetchImpl | undefined): TransportStamp | undefined {
	return (fetchImpl as TransportFetch | undefined)?.[TRANSPORT_FETCH];
}

/** Whether `fetchImpl` was built by {@link transportFetch}. */
function isTransportFetch(fetchImpl: FetchImpl | undefined): boolean {
	return transportStamp(fetchImpl) !== undefined;
}

/** The root `admission` is a request root's admission of ({@link createDispatchRefusalFence}), if it is one. */
function rootOf(admission: (() => void) | undefined): RootAdmission | undefined {
	return (admission as Admission | undefined)?.[REQUEST_ROOT];
}

/** Whether `outer` is `inner` or wraps it, directly or through other wrappers. */
function wrapsAdmission(outer: Admission, inner: Admission): boolean {
	for (let current: Admission | undefined = outer; current; current = current[WRAPPED_ADMISSION]) {
		if (current === inner) return true;
	}
	return false;
}

/** The caller callback an admission stands for, past every wrapper. */
function admissionOrigin(admission: Admission): Admission {
	let current = admission;
	while (current[WRAPPED_ADMISSION]) current = current[WRAPPED_ADMISSION];
	return current;
}

/** Tells `onRefusal` of a refusal; the observer's own failure is only logged, so the refusal stays the outcome. */
function tellRefusal(onRefusal: ((error: unknown) => void) | undefined, error: unknown): void {
	try {
		onRefusal?.(error);
	} catch (observerError) {
		logger.debug("Dispatch refusal observer threw", { error: observerError });
	}
}

/**
 * Runs a caller's synchronous admission. A refusal is reported to `onRefusal`, whose own failure is only logged, and
 * rethrown: the caller's refusal is always the outcome. A request root's admission runs through its root, so
 * `onRefusal` hears only a refusal the root accepted, never a throw the root ends as the caller's cancellation.
 *
 * @internal Used by this package's providers; not part of the SDK surface.
 */
export function admitDispatch(admit: () => void, onRefusal?: (error: unknown) => void): void {
	admitThrough(rootOf(admit), admit, onRefusal);
}

/**
 * Runs `admit`, a check a layer above the provider adds to a request's own admission (a cost cap), as that request's
 * admission: a request with a root ({@link rootDispatchOptions}) runs it through the root, which records the refusal
 * and ends the request with it; otherwise the request's `onDispatchRefusal` hears the refusal, unless the request
 * was already cancelled. The refusal is rethrown either way.
 *
 * @internal Shared with this repository's coding-agent package (the cost gate); not part of the SDK surface.
 */
export function admitWithinRequest(
	options: Pick<StreamOptions, "beforeDispatch" | "onDispatchRefusal" | "signal"> | undefined,
	admit: () => void,
): void {
	const root = rootOf(options?.beforeDispatch);
	if (root) {
		root(admit, options?.onDispatchRefusal);
		return;
	}
	try {
		admit();
	} catch (error) {
		if (!options?.signal?.aborted) tellRefusal(options?.onDispatchRefusal, error);
		throw error;
	}
}

/**
 * {@link admitDispatch} of an admission of a request with a root, run through `root` as the root runs its own. The root
 * decides what a throw is: `onRefusal` hears a refusal the root records or throws again, never a cancellation.
 */
function admitThrough(
	root: RootAdmission | undefined,
	admit: () => void,
	onRefusal: ((error: unknown) => void) | undefined,
): void {
	if (root) {
		root(admit, onRefusal);
		return;
	}
	try {
		admit();
	} catch (error) {
		tellRefusal(onRefusal, error);
		throw error;
	}
}

/**
 * One logical request's record of the refusal that ended it ({@link createDispatchRefusalRecord}): the request's
 * credential, protocol and retry attempts, and every automatic recovery of it, share this one terminal state.
 *
 * @internal Shared with this repository's agent and coding-agent packages; not part of the SDK surface.
 */
export interface DispatchRefusalRecord {
	/** The first refusal recorded, whatever value the admission refused with (`undefined` included). */
	readonly refusal: { error: unknown } | undefined;
	/**
	 * Records `error` as the request's refusal, as a send below the request's owner reports it; only the first
	 * counts. The owner reads {@link refusal} before it classifies a failure.
	 */
	refuse(error: unknown): void;
	/** What the request's failure surfaces as: the recorded refusal when one ended it, else `error`. */
	outcome(error: unknown): unknown;
	/** Throws the recorded refusal's value when one ended the request, as `AbortSignal.throwIfAborted` throws. */
	throwIfRefused(): void;
}

/**
 * A record of one logical request's refusal, kept by the value it holds so a primitive (which no mark can carry) is
 * a refusal as an Error is. `onRefusal` is told the first refusal, before anything converts it; its own failure is
 * only logged.
 *
 * @internal Shared with this repository's agent and coding-agent packages; not part of the SDK surface.
 */
export function createDispatchRefusalRecord(onRefusal?: (error: unknown) => void): DispatchRefusalRecord {
	let refusal: { error: unknown } | undefined;
	return {
		get refusal() {
			return refusal;
		},
		refuse: error => {
			if (refusal) return;
			refusal = { error };
			tellRefusal(onRefusal, error);
		},
		outcome: error => (refusal ? refusal.error : error),
		throwIfRefused: () => {
			if (refusal) throw refusal.error;
		},
	};
}

/**
 * A logical request's root: its refusal record and the fence that enforces it ({@link createDispatchRefusalFence}).
 *
 * @internal Shared with this repository's agent and coding-agent packages; not part of the SDK surface.
 */
export interface DispatchRefusalFence extends DispatchRefusalRecord {
	/**
	 * Runs the admission; a refusal is recorded, aborts {@link signal} and is rethrown. Once the request is refused it
	 * rethrows that refusal without calling the admission again. Stands for `admit`; a transport rebuilt with it runs
	 * every other admission it holds through the root the same way.
	 */
	readonly beforeDispatch: () => void;
	/** The request's signal: the caller's, aborted too by a refusal, so no SDK or `fetchWithRetry` loop replays it. */
	readonly signal: AbortSignal;
	/**
	 * Aborted by a refusal only, never by the caller's signal: an attempt with a signal of its own (the loop guard's, a
	 * thinking probe's) still stops on the request's refusal.
	 */
	readonly refusalSignal: AbortSignal;
}

/**
 * The root of one logical request admitted by `admit`, created above every automatic attempt of it (credential
 * rotation, thinking negotiation, protocol and completion retries, compaction windows): each send of the request
 * goes through {@link DispatchRefusalFence.beforeDispatch}, and the first refusal, of any value, is recorded before
 * it is told to `onRefusal` or converted, aborts the request's private signal (never the caller's), and ends the
 * request: the admission is not called again, and the owner fails the request with the refused value in place of the
 * abort or connection error that ended it. An admission that throws once `signal` aborted refused nothing: the
 * request ends as that cancellation, with the signal's reason, and no refusal is recorded or told. Transports treat
 * {@link DispatchRefusalFence.beforeDispatch} as `admit` itself, so one built with `admit` runs it once per send.
 *
 * A transport rebuilt with that admission ({@link transportFetch}) runs every admission it retained from an earlier
 * pass through the root as well, before `admit` or after it: their refusal is the request's, recorded and told as
 * `admit`'s is, a throw once `signal` aborted is that cancellation, and after a refusal none of them is called again.
 * The refusal observers that transport kept hear the refusal the root recorded, each time the root throws it, and
 * never that cancellation. A root over another root's admission (a lower owner's fence over its owner's) records
 * the ancestor's accepted refusal before interpreting cancellation, for its own admission and retained admissions.
 *
 * @internal Shared with this repository's agent and coding-agent packages; not part of the SDK surface.
 */
export function createDispatchRefusalFence(
	admit: () => void,
	signal: AbortSignal | undefined,
	onRefusal?: (error: unknown) => void,
): DispatchRefusalFence {
	const refused = new AbortController();
	const record = createDispatchRefusalRecord(error => {
		refused.abort(error);
		onRefusal?.(error);
	});
	const outer = rootOf(admit);
	const run = (admission: () => void, accepted: ((error: unknown) => void) | undefined): void => {
		const recorded = record.refusal;
		if (recorded) {
			tellRefusal(accepted, recorded.error);
			throw recorded.error;
		}
		try {
			if (outer) outer(admission, record.refuse);
			else admission();
		} catch (error) {
			// An ancestor's accepted refusal was recorded before its abort reaches this descendant.
			if (!record.refusal && signal?.aborted) throw signal.reason;
			record.refuse(error);
			const original = record.outcome(error);
			tellRefusal(accepted, original);
			throw original;
		}
	};
	const beforeDispatch: Admission = () => run(admit, undefined);
	beforeDispatch[WRAPPED_ADMISSION] = admit;
	beforeDispatch[REQUEST_ROOT] = (admission, accepted) => {
		run(admission === beforeDispatch ? admit : admission, accepted);
	};
	// Built on first read, which every root that reads it does before its first admission: a root that never reads it
	// keeps no listener on the caller's signal.
	let requestSignal: AbortSignal | undefined;
	return {
		beforeDispatch,
		get signal() {
			requestSignal ??= signal ? AbortSignal.any([signal, refused.signal]) : refused.signal;
			return requestSignal;
		},
		refusalSignal: refused.signal,
		get refusal() {
			return record.refusal;
		},
		refuse: record.refuse,
		outcome: record.outcome,
		throwIfRefused: record.throwIfRefused,
	};
}

/** The admission of a request with none of its own, rooted for the admissions its transport retained. */
const admitEverySend = (): void => {};

/**
 * Roots the logical request `options` describe ({@link createDispatchRefusalFence}) when they carry a `beforeDispatch`
 * or a `fetch` built by {@link transportFetch} with admissions retained from an earlier pass. The returned options
 * carry the root's admission (one admitting every send when the caller gave none) and no observer of their own, since
 * the root tells the caller's once. Their `fetch` runs the retained admissions through the root at every send, whether
 * the request is admitted at its send or at entry, as does the caller's fetch once a lower owner rebuilds it with the
 * root's admission. Otherwise there is no root, and the options are returned as given.
 *
 * @internal Shared with this repository's agent package (compaction); not part of the SDK surface.
 */
export function rootDispatchOptions<
	T extends Pick<StreamOptions, "beforeDispatch" | "onDispatchRefusal" | "fetch"> | undefined,
>(options: T, signal: AbortSignal | undefined): { root: DispatchRefusalFence | undefined; options: T } {
	const transport = transportStamp(options?.fetch);
	const retained = transport?.admits ? transport : undefined;
	const admit = options?.beforeDispatch ?? (retained ? admitEverySend : undefined);
	if (!options || !admit) return { root: undefined, options };
	const root = createDispatchRefusalFence(admit, signal, options.onDispatchRefusal);
	const rooted = { ...options, beforeDispatch: root.beforeDispatch, onDispatchRefusal: undefined };
	if (!retained) return { root, options: rooted };
	return { root, options: { ...rooted, fetch: retained.rebuild(undefined, undefined, rootOf(root.beforeDispatch)) } };
}

/**
 * The fetch a request that bypasses `stream` (remote and native compaction) sends through with its admission. A
 * transport built by {@link transportFetch} is rebuilt with it, so it runs at each POST; any other fetch, a plain
 * caller fetch, is called as it is, the admission running right before each call. A provider fetch that works
 * asynchronously before its send (Bedrock's request signing) takes the admission in the transport beneath it instead.
 *
 * @internal Shared with this repository's agent package (compaction); not part of the SDK surface.
 */
export function admittedFetch(
	model: Model<Api> | undefined,
	fetchImpl: FetchImpl,
	beforeDispatch: (() => void) | undefined,
	onRefusal?: (error: unknown) => void,
): FetchImpl {
	if (!beforeDispatch && !onRefusal) return fetchImpl;
	if (model && isTransportFetch(fetchImpl))
		return transportFetchWithRefusal(model, fetchImpl, beforeDispatch, onRefusal);
	const admitted: FetchImpl = (input, init) => {
		if (beforeDispatch) admitDispatch(beforeDispatch, onRefusal);
		return fetchImpl(input, init);
	};
	return Object.assign(admitted, fetchImpl.preconnect ? { preconnect: fetchImpl.preconnect } : {});
}

/**
 * The transport {@link transportFetch} built `fetchImpl` from, without its admissions or refusal observers: for a
 * request's prerequisite traffic (a credential lookup, a token exchange), which is not a model payload, so it neither
 * spends nor is refused by an admission of the payload. A fetch that admits nothing is returned as it is.
 *
 * @internal Used by this package's providers; not part of the SDK surface.
 */
export function withoutDispatchAdmission(fetchImpl: FetchImpl): FetchImpl {
	const stamp = transportStamp(fetchImpl);
	return stamp?.admits ? stamp.withoutDispatchAdmission() : fetchImpl;
}

/**
 * The one fetch every inference request goes through. Per call it applies, in
 * order: the inference User-Agent default, `NODE_EXTRA_CA_CERTS`, the
 * proxy, and `PI_REQ_DEBUG` request/response recording — then
 * calls `fetchImpl` (or the model's default fetch) exactly once.
 *
 * A request whose signal already aborted is refused with the signal's reason,
 * as `fetch` refuses it, before `beforeDispatch` and without calling
 * `fetchImpl`. `beforeDispatch` runs once for every other POST attempt (a
 * model payload send), including retries and resends, immediately before the
 * send: after the awaited `PI_REQ_DEBUG` recording and the first-use load of
 * the default Anthropic transport, and before dispatch bookkeeping; nothing
 * awaits between it and the send. A thrown refusal prevents that attempt.
 * Through the delta tunnel it runs again right before each attempt the tunnel
 * makes within the call (its socket's first send after connecting, a full
 * resend, the next socket, the HTTP fallback). Other methods (result polls,
 * generation lookups) carry no payload and are not admitted.
 *
 * Idempotent: the built fetch is stamped and returned as-is on later passes
 * that supply no callback or its own. `streamSimple` re-enters `stream`, and
 * `streamSimpleRequest` re-enters itself on auth retries, so without the stamp
 * each entry point would add another layer (three PI_REQ_DEBUG dumps for one
 * request). A pass with a new callback rebuilds the same transport once; the
 * rebuilt fetch runs the stamped fetch's callbacks and then the new one. A
 * callback standing for one the transport already runs (a
 * {@link createDispatchRefusalFence} of it) replaces it instead, so the caller's
 * admission still runs once per send.
 *
 * A callback that is a request root's admission ({@link createDispatchRefusalFence})
 * makes the rebuilt fetch report to that root: every admission it runs, those an
 * earlier pass stamped on it included, runs through the root at each send, so
 * a refusal by any of them is the request's refusal, which ends its retries,
 * and a throw once the caller cancelled is that cancellation, which no
 * refusal observer hears. A later pass with a plain callback keeps the root.
 *
 * `deltaTunnel` (the request's `deltaTunnel` option, with its session id) sends
 * the provider's inference POSTs through its WebSocket delta tunnel when it has
 * one ({@link deltaTunnelUrl}); without it no socket is ever opened. A rebuild
 * keeps the tunnel of the first build.
 */
export function transportFetch(
	model: Model<Api>,
	fetchImpl: FetchImpl | undefined,
	beforeDispatch?: () => void,
	deltaTunnel?: { sessionId?: string },
): FetchImpl {
	return transportFetchWithRefusal(model, fetchImpl, beforeDispatch, undefined, deltaTunnel);
}

/**
 * {@link transportFetch} with a refusal observer: `onDispatchRefusal` hears the refusal of an admission the transport
 * runs, before it is rethrown, so a caller with a retrying transport can stop its request without wrapping the
 * admission callback or changing its identity.
 *
 * @internal Shared with this repository's agent package; not part of the SDK surface.
 */
export function transportFetchWithRefusal(
	model: Model<Api>,
	fetchImpl: FetchImpl | undefined,
	beforeDispatch: (() => void) | undefined,
	onDispatchRefusal: ((error: unknown) => void) | undefined,
	deltaTunnel?: { sessionId?: string },
): FetchImpl {
	const stamp = transportStamp(fetchImpl);
	if (fetchImpl && stamp) {
		return beforeDispatch || onDispatchRefusal ? stamp.rebuild(beforeDispatch, onDispatchRefusal) : fetchImpl;
	}
	// With no fetch of its own, an Anthropic Messages request goes out through the Cowork transport, loaded on first use.
	const cowork = !fetchImpl && model.provider === "anthropic" && model.api === "anthropic-messages";
	const direct: FetchImpl | undefined = fetchImpl ?? (cowork ? undefined : globalThis.fetch);
	const proxyUrl = getProxyForProvider(model.provider);
	// Cowork uses node:https, which does not read the standard proxy variables.
	const proxyFallback = cowork ? "standard" : undefined;
	// The tunnel sits below the debug recorder: PI_REQ_DEBUG still sees whole requests and responses.
	const tunnelUrl = deltaTunnel ? deltaTunnelUrl(model) : undefined;
	const tunnel: TunnelFetchModule.TunnelFetchTarget | undefined =
		deltaTunnel && tunnelUrl ? { url: tunnelUrl, sessionId: deltaTunnel.sessionId } : undefined;
	// Built on first send and shared by every rebuild of this transport, as the one base they all send through.
	let tunneled: TunnelFetchModule.TunnelFetch | undefined;
	// The same transport without admissions, built once on first use for traffic that is not a model payload.
	let unheld: TransportFetch | undefined;

	const build = (
		admissions: readonly Admission[],
		onRefusal: ((error: unknown) => void) | undefined,
		root: RootAdmission | undefined,
	): TransportFetch => {
		const admit = (): void => {
			for (const admission of admissions) admitThrough(root, admission, onRefusal);
		};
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
			let send = direct;
			if (!send) {
				// Loaded before admission, so nothing awaits between the admission and the send.
				coworkFetchPromise ??= import("../providers/cowork-fetch").then(m => m.coworkFetch);
				send = await coworkFetchPromise;
				signal?.throwIfAborted();
			}
			let viaTunnel: TunnelFetchModule.TunnelFetch | undefined;
			if (tunnel) {
				if (!tunneled) {
					// Loaded before admission too, so nothing awaits between the admission and the send.
					tunnelFetchPromise ??= import("./tunnel-fetch").then(m => m.tunnelFetch);
					const tunnelFetch = await tunnelFetchPromise;
					tunneled ??= tunnelFetch(send, tunnel);
					signal?.throwIfAborted();
				}
				viaTunnel = tunneled;
			}
			const post = (init?.method ?? (input instanceof Request ? input.method : "GET")) === "POST";
			if (post) {
				admit();
				recordDispatchOrigin(model, input);
			}
			// The tunnel awaits its socket before it sends, and may resend or fall back to HTTP within this one send:
			// each attempt runs the admissions again, right before it goes out.
			const sent = viaTunnel ? viaTunnel(input, init, post ? admit : undefined) : send(input, init);
			if (!session) return sent;
			return session.wrapResponse(await sent);
		};
		if (direct?.preconnect) fetch.preconnect = direct.preconnect;
		fetch[TRANSPORT_FETCH] = {
			admits: admissions.length > 0,
			withoutDispatchAdmission: () => {
				unheld ??= build([], undefined, undefined);
				return unheld;
			},
			rebuild: (extra, reportRefusal, nextRoot = rootOf(extra) ?? root) => {
				let next = admissions;
				if (extra) {
					const index = admissions.findIndex(admit => admissionOrigin(admit) === admissionOrigin(extra));
					if (index < 0) next = [...admissions, extra];
					else if (!wrapsAdmission(admissions[index], extra)) next = admissions.with(index, extra);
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
				return next === admissions && report === onRefusal && nextRoot === root
					? fetch
					: build(next, report, nextRoot);
			},
		};
		return fetch;
	};
	return build(beforeDispatch ? [beforeDispatch] : [], onDispatchRefusal, rootOf(beforeDispatch));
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
export function withTransportFetch<T extends { fetch?: FetchImpl; deltaTunnel?: boolean; sessionId?: string }>(
	model: Model<Api>,
	options: T,
): T {
	const fetch = transportFetch(
		model,
		options.fetch,
		undefined,
		options.deltaTunnel === true ? { sessionId: options.sessionId } : undefined,
	);
	return fetch === options.fetch ? options : { ...options, fetch };
}
