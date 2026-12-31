/**
 * Pi-native wire format for the auth-gateway.
 *
 * Where the OpenAI / Anthropic / Responses route modules translate foreign
 * wire shapes through pi-ai's canonical {@link Context}, this module accepts
 * the canonical shape *directly* — for clients that already speak pi-ai
 * (containerized omp, robomp's sidecar auth-gateway).
 * Skipping the wire-format → Context → wire-format round-trip cuts
 * per-request CPU but, more importantly, avoids the quantization that those
 * translations impose on first-class pi-ai fields (service tier, cache
 * markers, thinking budgets, tool-choice variants, …).
 *
 * The streaming wire is SSE-framed {@link AssistantMessageEvent}s. Same type
 * pi-ai already produces internally; the client feeds each parsed event
 * straight into `AssistantMessageEventStream.push()` with no translation.
 * Every frame carries the whole `partial: AssistantMessage`, so frames are
 * built only as the reader takes them (see {@link encodeStream}).
 *
 * Endpoint contract:
 *   POST /v1/pi/stream
 *   body:    { modelId, context, options?, stream? }   // `stream` defaults to true
 *   200 SSE: stream of `AssistantMessageEvent` (terminated by `data: [DONE]`),
 *            interleaved with `: keepalive` comment frames
 *   200 JSON (stream=false): { message: AssistantMessage }
 *   4xx/5xx: { error: { type, message } }
 */

import { WIRE_OPTION_KEYS } from "../auth-gateway/caller-options";
import type { AuthGatewayStreamControl } from "../auth-gateway/types";
import * as AIError from "../error";
import type { AssistantMessageEvent, AssistantMessageEventStream, Context, SimpleStreamOptions } from "../types";

export interface PiNativeParsedRequest {
	modelId: string;
	context: Context;
	options: SimpleStreamOptions;
	stream: boolean;
}

// ---------------------------------------------------------------------------
// parseRequest
// ---------------------------------------------------------------------------

/**
 * Parse a pi-native request body. Validation is intentionally minimal — only
 * the shape the gateway itself reads is checked (`modelId`, `context.messages`
 * array, options is an object). Everything downstream is the canonical pi-ai
 * type surface; mis-shaped values surface as a `502 upstream_error` from
 * `streamSimple` rather than being re-validated here.
 *
 * Accepts both `{ modelId: string }` and `{ model: { id: string } }` so the
 * existing `streamProxy` client (which sends the full Model object) can target
 * the gateway with only a URL swap.
 */
export function parseRequest(body: unknown, _headers?: Headers): PiNativeParsedRequest {
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		throw new AIError.ValidationError("Request body must be a JSON object");
	}
	const obj = body as Record<string, unknown>;

	let modelId: string | undefined;
	if (typeof obj.modelId === "string" && obj.modelId.length > 0) {
		modelId = obj.modelId;
	} else if (typeof obj.model === "string" && obj.model.length > 0) {
		modelId = obj.model;
	} else if (typeof obj.model === "object" && obj.model !== null) {
		const m = obj.model as Record<string, unknown>;
		if (typeof m.id === "string" && m.id.length > 0) modelId = m.id;
	}
	if (!modelId) throw new AIError.ValidationError("Missing `modelId` (or `model.id`) field");

	const context = obj.context;
	if (typeof context !== "object" || context === null || Array.isArray(context)) {
		throw new AIError.ValidationError("Missing `context` object");
	}
	const ctxObj = context as Record<string, unknown>;
	if (!Array.isArray(ctxObj.messages)) {
		throw new AIError.ValidationError("`context.messages` must be an array");
	}
	if (ctxObj.systemPrompt !== undefined && !Array.isArray(ctxObj.systemPrompt)) {
		throw new AIError.ValidationError("`context.systemPrompt` must be an array of strings when present");
	}
	if (ctxObj.tools !== undefined && !Array.isArray(ctxObj.tools)) {
		throw new AIError.ValidationError("`context.tools` must be an array when present");
	}

	const options: SimpleStreamOptions = {};
	const rawOpts = obj.options;
	if (typeof rawOpts === "object" && rawOpts !== null && !Array.isArray(rawOpts)) {
		const optsBag = options as Record<string, unknown>;
		for (const [k, v] of Object.entries(rawOpts)) {
			if (v === undefined || v === null) continue;
			// Server-owned and unknown keys are dropped rather than rejected, so
			// clients can forward `SimpleStreamOptions` from older or newer omp builds.
			if (!WIRE_OPTION_KEYS.has(k)) continue;
			optsBag[k] = v;
		}
	}

	// `stream` defaults to true — pi-native clients overwhelmingly stream, and
	// matching `streamProxy`'s implicit-stream behavior avoids a one-flag papercut.
	const stream = typeof obj.stream === "boolean" ? obj.stream : true;

	return {
		modelId,
		context: context as Context,
		options,
		stream,
	};
}
// ---------------------------------------------------------------------------
// encodeStream (SSE)
// ---------------------------------------------------------------------------

const SSE_ENCODER = new TextEncoder();
const SSE_DONE = SSE_ENCODER.encode("data: [DONE]\n\n");
// SSE comment frame, skipped by the client's parser. Sent once up front so the
// status line and headers leave Bun.serve before the first event, then on an
// interval so a model thinking for minutes keeps bytes on the wire: Bun fetch,
// proxies, and server idle timers otherwise cut the silent connection
// (issue #17363).
const SSE_KEEPALIVE = SSE_ENCODER.encode(": keepalive\n\n");
const STREAM_KEEPALIVE_INTERVAL_MS = 15_000;

function encodeFrame(payload: unknown): Uint8Array {
	return SSE_ENCODER.encode(`data: ${JSON.stringify(payload)}\n\n`);
}

/**
 * Ship {@link AssistantMessageEvent}s SSE-framed, in order.
 *
 * The pi-native client is pi-ai itself, so the canonical event type IS the
 * wire type. Each frame repeats the whole reply so far in `partial`, so a
 * frame is serialized only when the reader asks for one: waiting events share
 * the provider's live `partial` and cost a few bytes each, while serialized
 * ones would pile up quadratically behind a slow reader (issue #24919).
 * Adjacent deltas of one block that are already waiting leave as one frame;
 * a reader that keeps up gets every delta as it arrives.
 */
export function encodeStream(
	events: AssistantMessageEventStream,
	_requestedModelId?: string,
	_options?: SimpleStreamOptions,
	control?: AuthGatewayStreamControl,
): ReadableStream<Uint8Array> {
	const iterator = events[Symbol.asyncIterator]();
	// Absent when a custom API returns a plain async iterable; its deltas go out one by one.
	const backlog: readonly AssistantMessageEvent[] | undefined = events.queue;
	/** Event read while merging that belongs in the next frame. */
	let held: AssistantMessageEvent | undefined;
	let settled = false;
	let keepaliveTimer: NodeJS.Timeout | undefined;
	const settle = () => {
		if (settled) return;
		settled = true;
		clearInterval(keepaliveTimer);
		control?.signal?.removeEventListener("abort", settle);
		held = undefined;
		void closeSource();
	};
	// A custom API's iterator may throw from `return()`; that must not keep `onCancel` from running.
	const closeSource = async () => {
		try {
			await iterator.return?.();
		} catch {}
	};

	const nextEvent = async (): Promise<AssistantMessageEvent | undefined> => {
		let event = held;
		held = undefined;
		if (!event) {
			const next = await iterator.next();
			if (next.done) return undefined;
			event = next.value;
		}
		if (!("delta" in event) || !backlog?.length) return event;
		let delta = event.delta;
		while (backlog.length > 0) {
			const next = await iterator.next();
			if (next.done) break;
			const following = next.value;
			if (
				!("delta" in following) ||
				following.type !== event.type ||
				following.contentIndex !== event.contentIndex
			) {
				held = following;
				break;
			}
			delta += following.delta;
			event = following;
		}
		return { ...event, delta };
	};

	return new ReadableStream<Uint8Array>({
		start(controller) {
			if (control?.signal?.aborted) {
				settle();
				controller.close();
				return;
			}
			control?.signal?.addEventListener("abort", settle, { once: true });
			controller.enqueue(SSE_KEEPALIVE);
			keepaliveTimer = setInterval(() => {
				// Bytes already waiting for the reader keep the connection busy by themselves.
				if ((controller.desiredSize ?? 0) > 0) controller.enqueue(SSE_KEEPALIVE);
			}, STREAM_KEEPALIVE_INTERVAL_MS);
		},
		async pull(controller) {
			if (settled) return;
			try {
				const event = await nextEvent();
				if (settled) return;
				if (event) {
					controller.enqueue(encodeFrame(event));
					if (event.type !== "done" && event.type !== "error") return;
				}
			} catch (err) {
				if (settled) return;
				// Best-effort error envelope so the client iterator resolves
				// instead of hanging on the dropped connection. Shape matches the
				// canonical `error` event minus the `error: AssistantMessage`
				// payload (we don't have a usable one here); `streamPiNative`
				// rebuilds that payload from its own model.
				const message = err instanceof Error ? err.message : String(err);
				controller.enqueue(encodeFrame({ type: "error", reason: "error", errorMessage: message }));
			}
			controller.enqueue(SSE_DONE);
			controller.close();
			settle();
		},
		cancel(reason) {
			settle();
			control?.onCancel?.(reason);
		},
	});
}

/** @deprecated Use `noStoreErrorResponse` from `auth-gateway/http`. */
export { noStoreErrorResponse as formatError } from "../auth-gateway/http";
