import { logger, resolveExtraCa, withExtraCaInit } from "@oh-my-pi/pi-utils";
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
import type { Api, FetchImpl, Model, StreamOptions } from "../types";
import { getProxyForProvider, withProxyInit } from "./proxy";
import { createFetchRequestDebugSession, isRequestDebugEnabled } from "./request-debug";

/** Stamped on a fetch already built by {@link transportFetch}: rebuilds that transport with one more admission. */
const TRANSPORT_FETCH = Symbol("omp.transportFetch");

/** Stamped on an admission that wraps another: transports dedupe admissions by the callback they stand for. */
const WRAPPED_ADMISSION = Symbol("omp.wrappedAdmission");

type Admission = (() => void) & { [WRAPPED_ADMISSION]?: Admission };

type TransportFetch = FetchImpl & {
	[TRANSPORT_FETCH]?: (
		beforeDispatch: (() => void) | undefined,
		onDispatchRefusal?: (error: unknown) => void,
	) => TransportFetch;
};

/** Whether `fetchImpl` was built by {@link transportFetch}. */
function isTransportFetch(fetchImpl: FetchImpl | undefined): boolean {
	return (fetchImpl as TransportFetch | undefined)?.[TRANSPORT_FETCH] !== undefined;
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
		logger.debug("Dispatch refusal observer threw", { error: String(observerError) });
	}
}

/**
 * Runs a caller's synchronous admission. A refusal is reported to `onRefusal`, whose own failure is only logged, and
 * rethrown: the caller's refusal is always the outcome.
 */
export function admitDispatch(admit: () => void, onRefusal?: (error: unknown) => void): void {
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

/** A logical request's root: its refusal record and the fence that enforces it ({@link createDispatchRefusalFence}). */
export interface DispatchRefusalFence extends DispatchRefusalRecord {
	/**
	 * Runs the admission; a refusal is recorded, aborts {@link signal} and is rethrown. Once the request is refused it
	 * rethrows that refusal without calling the admission again. Stands for `admit`.
	 */
	readonly beforeDispatch: () => void;
	/** The request's signal: the caller's, aborted too by a refusal, so no SDK or `fetchWithRetry` loop replays it. */
	readonly signal: AbortSignal;
	/**
	 * Aborted by a refusal only, never by the caller's signal: a send of the request that must outlive its caller's
	 * cancellation (a thinking probe other requests share) still stops on the request's refusal.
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
	const beforeDispatch: Admission = () => {
		record.throwIfRefused();
		try {
			admit();
		} catch (error) {
			if (signal?.aborted) throw signal.reason;
			record.refuse(error);
			throw error;
		}
	};
	beforeDispatch[WRAPPED_ADMISSION] = admit;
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

/**
 * Roots the logical request `options` describe ({@link createDispatchRefusalFence}): with a `beforeDispatch`, the
 * returned options carry the root's admission and no observer of their own, since the root tells the caller's once;
 * without one there is no root, and the options are returned as given.
 */
export function rootDispatchOptions<T extends Pick<StreamOptions, "beforeDispatch" | "onDispatchRefusal"> | undefined>(
	options: T,
	signal: AbortSignal | undefined,
): { root: DispatchRefusalFence | undefined; options: T } {
	const admit = options?.beforeDispatch;
	if (!options || !admit) return { root: undefined, options };
	const root = createDispatchRefusalFence(admit, signal, options.onDispatchRefusal);
	return { root, options: { ...options, beforeDispatch: root.beforeDispatch, onDispatchRefusal: undefined } };
}

/**
 * The fetch a request that bypasses `stream` (remote and native compaction) sends through with its admission. A
 * transport built by {@link transportFetch} is rebuilt with it, so it runs at each POST; any other fetch, a plain
 * caller fetch or a provider's signed one, is called as it is, the admission running right before each call.
 */
export function admittedFetch(
	model: Model<Api> | undefined,
	fetchImpl: FetchImpl,
	beforeDispatch: (() => void) | undefined,
	onRefusal?: (error: unknown) => void,
): FetchImpl {
	if (!beforeDispatch && !onRefusal) return fetchImpl;
	if (model && isTransportFetch(fetchImpl)) return transportFetch(model, fetchImpl, beforeDispatch, onRefusal);
	const admitted: FetchImpl = (input, init) => {
		if (beforeDispatch) admitDispatch(beforeDispatch, onRefusal);
		return fetchImpl(input, init);
	};
	return Object.assign(admitted, fetchImpl.preconnect ? { preconnect: fetchImpl.preconnect } : {});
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
 * send: after the awaited `PI_REQ_DEBUG` recording and before dispatch
 * bookkeeping. A thrown refusal prevents that attempt. Other methods (result
 * polls, generation lookups) carry no payload and are not admitted.
 * `onDispatchRefusal` observes only that refusal, before it is rethrown; a
 * caller with a retrying transport can stop its request without wrapping the
 * admission callback or changing its identity.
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

	const build = (admissions: readonly Admission[], onRefusal = onDispatchRefusal): TransportFetch => {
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
			if ((init?.method ?? (input instanceof Request ? input.method : "GET")) === "POST") {
				for (const admit of admissions) admitDispatch(admit, onRefusal);
				recordDispatchOrigin(model, input);
			}
			if (!session) return base(input, init);
			return session.wrapResponse(await base(input, init));
		};
		if (base.preconnect) fetch.preconnect = base.preconnect;
		fetch[TRANSPORT_FETCH] = (extra, reportRefusal) => {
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
			return next === admissions && report === onRefusal ? fetch : build(next, report);
		};
		return fetch;
	};
	return build(beforeDispatch ? [beforeDispatch] : []);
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
