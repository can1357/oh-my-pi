/**
 * W3C trace-context propagation onto outbound HTTP requests.
 *
 * The transport stamps `traceparent` (and `tracestate`) on every inference
 * request so a provider gateway, relay, or mock that shares a collector can
 * correlate its server-side span with the `chat` span omp emitted for the same
 * call.
 *
 * `@oh-my-pi/pi-ai` never depends on an OpenTelemetry implementation: a host
 * with tracing installed registers the injector that reads its trace context
 * (`@oh-my-pi/pi-agent-core`'s telemetry layer does this when telemetry is
 * enabled). With no injector nothing is sent and the request path allocates
 * nothing.
 */

import { hasHeaderField, isHeaderRecord } from "../providers/inference-headers";

/** The two W3C trace-context fields; a propagator's other output is not ours to send. */
const TRACEPARENT = "traceparent";
const TRACESTATE = "tracestate";

/** Writes one request header; a field the request already carries is left untouched. */
export type TraceHeaderSetter = (key: string, value: string) => void;

/**
 * Serializes the trace context active for the current call into request
 * headers. Called once per dispatch: must stay cheap when nothing is being
 * traced, and never throw.
 */
export type TracePropagationInjector = (set: TraceHeaderSetter) => void;

let injector: TracePropagationInjector | undefined;

/**
 * Install (or with `undefined`, remove) the trace-context injector applied to
 * every request the transport dispatches. Replaces any previous injector.
 */
export function setTracePropagationInjector(next: TracePropagationInjector | undefined): void {
	injector = next;
}

/**
 * Return `init` with the active trace context stamped on its headers, or
 * `init` untouched when no injector is installed, the request already names
 * either W3C trace field, or nothing is being traced. Called per request by
 * `transportFetch`.
 *
 * A request that names `traceparent` or `tracestate` under any casing is left
 * completely alone: omp's parent must never be paired with trace state from
 * another trace, nor its state with a caller's parent.
 *
 * The caller's header container is never mutated, and a plain-object header set
 * stays a plain object: custom `fetch` implementations (the cowork transport,
 * proxies, tests) index `init.headers` by name and must not be handed a
 * `Headers` instance instead. A `HeadersInit` array becomes a `Headers` copy,
 * the same normalization `withInferenceUserAgent` applies.
 */
export function withTraceContext(
	input: string | URL | Request,
	init: RequestInit | undefined,
): RequestInit | undefined {
	if (!injector) return init;
	const source = init?.headers ?? (input instanceof Request ? input.headers : undefined);
	const headers: MutableHeaders =
		source === undefined ? new Headers() : isHeaderRecord(source) ? { ...source } : new Headers(source);
	// The caller owns the trace context: an odd-casing key suppresses both fields,
	// in either direction, so a parent and a state never come from different traces.
	if (hasField(headers, TRACEPARENT) || hasField(headers, TRACESTATE)) return init;

	let wrote = false;
	const set: TraceHeaderSetter = (key, value) => {
		// A host propagator can emit more than trace context — NodeSDK's default
		// set includes baggage, which carries tenant/user ids. Only the two W3C
		// trace fields reach a provider.
		const name = key.toLowerCase();
		if (name !== TRACEPARENT && name !== TRACESTATE) return;
		if (hasField(headers, key)) return;
		if (headers instanceof Headers) headers.set(key, value);
		else headers[key] = value;
		wrote = true;
	};

	try {
		injector(set);
	} catch {
		// Telemetry must never break a request: drop propagation, keep the call.
		return init;
	}
	return wrote ? { ...init, headers } : init;
}

type MutableHeaders = Headers | Record<string, string>;

function hasField(headers: MutableHeaders, name: string): boolean {
	return headers instanceof Headers ? headers.has(name) : hasHeaderField(headers, name);
}
