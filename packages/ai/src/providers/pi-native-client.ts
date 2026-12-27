/**
 * Client half of the pi-native auth-gateway protocol.
 *
 * Dispatches a {@link streamSimple}-shaped request to an `omp auth-gateway`
 * via `POST /v1/pi/stream`, reads the SSE event stream back, and pushes the
 * parsed events into a local {@link AssistantMessageEventStream} — the same
 * stream type every other provider client produces. Callers downstream of
 * `streamSimple` cannot tell whether the events came from a real provider
 * SDK or from a gateway hop; they consume `AssistantMessageEvent`s either
 * way.
 *
 * Activated when a {@link Model} has `transport: "pi-native"` set; the
 * dispatch hook lives in `streamSimple()` (see `../stream.ts`). Used by
 * containerized omp deployments (such as robomp slots) that
 * route every LLM call through a credential-holding sidecar so the slot
 * itself stays credential-free.
 */
import * as os from "node:os";
import { supportsOutputTokenLimit } from "@oh-my-pi/pi-catalog/compat/output-limits";
import { getAppName, getInstallId, readSseJson } from "@oh-my-pi/pi-utils";
import { WIRE_OPTION_KEYS } from "../auth-gateway/caller-options";
import { PI_NATIVE_COMPACT_HEADER, PI_NATIVE_COMPACT_HEADER_VALUE } from "../auth-gateway/types";
import * as AIError from "../error";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream as AssistantMessageEventStreamType,
	Context,
	Model,
	SimpleStreamOptions,
} from "../types";
import { createAbortSourceTracker } from "../utils/abort";
import { AssistantMessageEventStream } from "../utils/event-stream";
import {
	armPreResponseTimeout,
	getStreamFirstEventTimeoutMs,
	getStreamIdleTimeoutMs,
	iterateWithIdleTimeout,
} from "../utils/idle-iterator";
import { notifyProviderResponse } from "../utils/provider-response";
import { createInitialAssistantMessage } from "./assistant-stream";

const PI_NATIVE_STREAM_IDLE_TIMEOUT_ERROR = "pi-native stream stalled while waiting for the next event";
const PI_NATIVE_STREAM_FIRST_EVENT_TIMEOUT_ERROR = "pi-native stream timed out while waiting for the first event";

function isPiNativeProgressEvent(event: unknown): boolean {
	if (typeof event !== "object" || event === null || !("type" in event)) return true;
	return event.type !== "start";
}

/**
 * The options the gateway accepts ({@link WIRE_OPTION_KEYS}); it drops every
 * other key, so sending server-tier values (callbacks, `providerOptions`, the
 * fallback-credit replay body) only inflates the request. `apiKey` is server
 * tier too: the client's is the gateway bearer, sent in `Authorization`.
 * `maxTokens` stays home for a model that cannot take an output cap: a strict
 * gateway answers 400 to it.
 */
function buildWireOptions(model: Model<Api>, options: SimpleStreamOptions | undefined): Record<string, unknown> {
	if (!options) return {};
	const wire: Record<string, unknown> = {};
	for (const k in options) {
		if (!WIRE_OPTION_KEYS.has(k)) continue;
		const v: unknown = Reflect.get(options, k);
		if (v !== undefined) wire[k] = v;
	}
	if (wire.maxTokens !== undefined && !supportsOutputTokenLimit(model)) delete wire.maxTokens;
	return wire;
}

async function decodeGatewayError(response: Response): Promise<AIError.AuthGatewayError> {
	const status = response.status;
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		body = await response.text().catch(() => "");
	}
	if (typeof body === "object" && body !== null && "error" in body) {
		const err = (body as { error: unknown }).error;
		if (typeof err === "object" && err !== null) {
			const message = (err as { message?: unknown }).message;
			const type = (err as { type?: unknown }).type;
			return new AIError.AuthGatewayError(
				typeof message === "string" ? message : `auth-gateway ${status}`,
				status,
				response.headers,
				typeof type === "string" ? type : undefined,
			);
		}
	}
	const text = typeof body === "string" ? body : JSON.stringify(body);
	return new AIError.AuthGatewayError(
		`auth-gateway ${status}: ${text || response.statusText}`,
		status,
		response.headers,
	);
}

/**
 * Resolve the `/v1/pi/stream` endpoint URL from the model's `baseUrl`.
 * Trims a trailing slash so concatenation can't double-slash; throws when
 * the baseUrl is missing (transport=pi-native without a gateway target is
 * a configuration error, not a runtime recoverable one).
 */
function resolveStreamUrl(model: Model<Api>): string {
	if (!model.baseUrl) {
		throw new AIError.ConfigurationError(
			`pi-native transport requires \`baseUrl\` on model ${model.id} (set it on the provider config in models.yml)`,
		);
	}
	return `${model.baseUrl.replace(/\/+$/, "")}/v1/pi/stream`;
}

/**
 * The delta tunnel of the gateway a pi-native model streams through (`GET /v1/tunnel`), which carries
 * its `/v1/pi/stream` turns when the request asks for it; undefined without a `baseUrl`.
 */
export function piNativeTunnelUrl(model: Model<Api>): string | undefined {
	return model.baseUrl ? `${model.baseUrl.replace(/\/+$/, "")}/v1/tunnel` : undefined;
}

function buildHeaders(model: Model<Api>, apiKey: string | undefined): Record<string, string> {
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "text/event-stream",
		// Usage-attribution identity: the gateway reports this request's token
		// burn to the broker under the ORIGINATING client, not the gateway host.
		// Attribution-only — the gateway never forwards x-omp-* upstream. Header
		// values must stay ISO-8859-1-safe, hence the hostname scrub.
		"x-omp-install-id": getInstallId(),
		"x-omp-hostname": os.hostname().replace(/[^\x20-\x7e]/g, "?"),
		"x-omp-app": getAppName(),
		// Ask the gateway for compact delta framing (no cumulative `partial` on
		// text/thinking deltas). Old gateways ignore it and answer without the
		// confirmation header, in which case every frame stays verbatim.
		[PI_NATIVE_COMPACT_HEADER]: PI_NATIVE_COMPACT_HEADER_VALUE,
		...model.headers,
	};
	if (apiKey) {
		let authHeader = "Authorization";
		for (const name in model.headers) {
			if (name.toLowerCase() === "authorization") {
				authHeader = name;
				break;
			}
		}
		if (!headers[authHeader]) headers[authHeader] = `Bearer ${apiKey}`;
	}
	return headers;
}

/**
 * Stream a turn through an `omp auth-gateway` over the pi-native protocol.
 *
 * The returned {@link AssistantMessageEventStream} receives each parsed
 * `AssistantMessageEvent` verbatim from the gateway; the terminal `done` /
 * `error` event resolves `.result()` automatically via the base class's
 * completion check. Non-streaming consumers just call `.result()` and pay
 * for SSE framing they don't use — that overhead is dominated by provider
 * latency, so we always stream rather than maintaining a parallel
 * non-streaming path.
 */
export function streamPiNative<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStreamType {
	const stream = new AssistantMessageEventStream();

	void (async () => {
		const callerSignal = options?.signal;
		const abortTracker = createAbortSourceTracker(callerSignal);
		// Abort propagation: cancel the response body when the caller's signal
		// fires. Mirror `streamProxy`'s shape — explicit listener + finally
		// cleanup — so we don't leak listeners on the long-running case.
		let response: Response | null = null;
		const onAbort = (): void => {
			const body = response?.body;
			if (body) body.cancel("Request aborted by caller").catch(() => {});
		};
		if (callerSignal) {
			if (callerSignal.aborted) {
				stream.fail(
					callerSignal.reason instanceof Error
						? callerSignal.reason
						: new Error(String(callerSignal.reason ?? "aborted")),
				);
				return;
			}
			callerSignal.addEventListener("abort", onAbort, { once: true });
		}

		try {
			const url = resolveStreamUrl(model as Model<Api>);
			const fetchImpl = options?.fetch ?? globalThis.fetch;
			const headers = buildHeaders(
				model as Model<Api>,
				typeof options?.apiKey === "string" ? options.apiKey : undefined,
			);
			const body = JSON.stringify({
				modelId: `${model.provider}/${model.id}`,
				context,
				options: buildWireOptions(model as Model<Api>, options),
				stream: true,
			});

			const idleTimeoutMs = options?.streamIdleTimeoutMs ?? getStreamIdleTimeoutMs();
			const firstEventTimeoutMs = options?.streamFirstEventTimeoutMs ?? getStreamFirstEventTimeoutMs(idleTimeoutMs);
			// Bun's native fetch ceiling (~300 s of silence) is disabled so the
			// configurable first-event watchdog governs slow-prefill turns: a gateway
			// may legitimately hold headers while the upstream model thinks
			// (issue #17363). The pre-response guard bounds time-to-headers and stays
			// armed across the error-body read.
			const watchdog = armPreResponseTimeout(abortTracker.requestSignal, firstEventTimeoutMs);
			// `timeout` is a Bun fetch extension absent from the DOM `RequestInit`.
			const init: RequestInit & { timeout: false } = {
				method: "POST",
				headers,
				body,
				signal: watchdog.signal,
				timeout: false,
			};
			try {
				response = await fetchImpl(url, init);
				if (!response.ok) {
					stream.fail(await decodeGatewayError(response));
					return;
				}
			} finally {
				watchdog.clear();
			}
			// Callers can truthfully inspect the gateway HTTP response, but its
			// request body is opaque here; callbacks themselves never cross the wire.
			await notifyProviderResponse(
				options,
				response,
				model,
				response.headers.get("x-request-id") ?? response.headers.get("request-id"),
			);
			if (!response.body) {
				stream.fail(
					new AIError.AuthGatewayError("auth-gateway returned empty body", response.status, response.headers),
				);
				return;
			}

			const source = readSseJson<PiNativeWireEvent>(
				response.body as ReadableStream<Uint8Array>,
				abortTracker.requestSignal,
			);
			const watchedSource = iterateWithIdleTimeout(source, {
				idleTimeoutMs,
				firstItemTimeoutMs: firstEventTimeoutMs,
				errorMessage: PI_NATIVE_STREAM_IDLE_TIMEOUT_ERROR,
				firstItemErrorMessage: PI_NATIVE_STREAM_FIRST_EVENT_TIMEOUT_ERROR,
				onIdle: () =>
					abortTracker.abortLocally(new AIError.StreamTimeoutError(PI_NATIVE_STREAM_IDLE_TIMEOUT_ERROR)),
				onFirstItemTimeout: () =>
					abortTracker.abortLocally(new AIError.StreamTimeoutError(PI_NATIVE_STREAM_FIRST_EVENT_TIMEOUT_ERROR)),
				isProgressItem: isPiNativeProgressEvent,
			});
			// Compact framing is only active when the gateway confirms it in the
			// response: a pre-compact gateway ignores the request header and sends
			// full `partial` snapshots, which pass through untouched.
			const compactWire = response.headers.get(PI_NATIVE_COMPACT_HEADER) === PI_NATIVE_COMPACT_HEADER_VALUE;
			let compactPartial: AssistantMessage | undefined;
			let sawTerminal = false;
			for await (const frame of watchedSource) {
				let event: AssistantMessageEvent | GatewayFailureFrame;
				if (compactWire && !isGatewayFailureFrame(frame)) {
					const wireEvent = frame as AssistantMessageEvent | PiNativeCompactDeltaFrame;
					if (wireEvent.type === "text_delta" || wireEvent.type === "thinking_delta") {
						if (wireEvent.partial === undefined) {
							// Delta frame without `partial`: append `delta` to our local snapshot.
							const next = compactPartial
								? applyCompactPiNativeDelta(compactPartial, wireEvent as PiNativeCompactDeltaFrame)
								: undefined;
							if (!next) {
								stream.fail(
									new AIError.ProviderResponseError(
										"pi-native compact delta arrived without a base partial",
										{ provider: model.provider, kind: "envelope" },
									),
								);
								return;
							}
							compactPartial = next;
							event = { ...(wireEvent as PiNativeCompactDeltaFrame), partial: next } as AssistantMessageEvent;
						} else {
							compactPartial = wireEvent.partial;
							event = wireEvent as AssistantMessageEvent;
						}
					} else {
						event = wireEvent as AssistantMessageEvent;
						// Structural frames carry the authoritative snapshot; adopt it.
						if (event.type !== "done" && event.type !== "error" && event.partial !== undefined) {
							compactPartial = event.partial;
						}
					}
				} else {
					event = isGatewayFailureFrame(frame) ? gatewayFailureEvent(model as Model<Api>, frame) : frame;
				}
				if (event.type === "done" || event.type === "error") sawTerminal = true;
				stream.push(event);
				// `stream.push` resolves `.result()` on `done`/`error`; subsequent
				// pushes are silently dropped by the base class. We still iterate
				// to drain any trailing bytes from the wire so the underlying TCP
				// stream closes cleanly.
			}

			if (!sawTerminal) {
				const aborted = abortTracker.wasCallerAbort();
				const partial = createInitialAssistantMessage(model.api, model.provider, model.id);
				if (aborted) {
					partial.stopReason = "aborted";
					partial.errorMessage = "stream closed without terminal event";
					stream.push({ type: "error", reason: "aborted", error: partial });
				} else {
					stream.fail(
						new AIError.ProviderResponseError(
							"pi-native stream read error: stream closed before a terminal response event",
							{
								provider: model.provider,
								kind: "incomplete-stream",
							},
						),
					);
					return;
				}
			}
			stream.end();
		} catch (err) {
			stream.fail(err);
		} finally {
			if (callerSignal) callerSignal.removeEventListener("abort", onAbort);
		}
	})();

	return stream;
}

/**
 * `encodeStream`'s transport-failure envelope (`pi-native-server.ts`): an
 * `error` event carrying only `errorMessage`, because the gateway had no
 * `AssistantMessage` to attach when the upstream iterator threw.
 */
interface GatewayFailureFrame {
	type: "error";
	reason: "error";
	errorMessage?: string;
	error?: undefined;
}

/** Frames a gateway can put on the `/v1/pi/stream` wire. */
type PiNativeWireEvent = AssistantMessageEvent | GatewayFailureFrame;

/**
 * Compact delta frame: `encodeStream` with `compact: true` omits the
 * cumulative `partial` on `text_delta` / `thinking_delta` frames.
 */
type PiNativeCompactDeltaFrame = {
	type: "text_delta" | "thinking_delta";
	contentIndex: number;
	delta: string;
	partial?: AssistantMessage;
};

/**
 * Rebuild the message snapshot a compact delta frame refers to by appending
 * `delta` to a fresh copy of the growing text/thinking block. The previous
 * snapshot is never mutated, so every delivered event keeps the immutable
 * `partial` view that full framing gives it.
 */
function applyCompactPiNativeDelta(
	previous: AssistantMessage,
	frame: PiNativeCompactDeltaFrame,
): AssistantMessage | undefined {
	const block = previous.content[frame.contentIndex];
	if (frame.type === "text_delta") {
		if (block?.type !== "text") return undefined;
		const content = previous.content.slice();
		content[frame.contentIndex] = { ...block, text: block.text + frame.delta };
		return { ...previous, content };
	}
	if (block?.type !== "thinking") return undefined;
	const content = previous.content.slice();
	content[frame.contentIndex] = { ...block, thinking: block.thinking + frame.delta };
	return { ...previous, content };
}

function isGatewayFailureFrame(frame: PiNativeWireEvent): frame is GatewayFailureFrame {
	return frame.type === "error" && frame.error === undefined;
}

/** Canonical `error` event for a {@link GatewayFailureFrame}, attributed to the requested model. */
function gatewayFailureEvent(model: Model<Api>, frame: GatewayFailureFrame): AssistantMessageEvent {
	const error = createInitialAssistantMessage(model.api, model.provider, model.id);
	error.stopReason = "error";
	error.errorMessage = frame.errorMessage || "auth-gateway stream failed";
	return { type: "error", reason: "error", error };
}
