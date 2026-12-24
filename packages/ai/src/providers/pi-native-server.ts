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
 * SSE carries canonical {@link AssistantMessageEvent}s. Clients opting into
 * `compactTextDeltas` rebuild append-only text and thinking from deltas rather
 * than receiving the growing message on each chunk. Tool arguments and
 * corrections are provider-owned and always travel in full.
 *
 * Endpoint contract:
 *   POST /v1/pi/stream
 *   body:    { modelId, context, options?, stream?, compactTextDeltas? }   // `stream` defaults to true
 *   200 SSE: stream of `AssistantMessageEvent` (terminated by `data: [DONE]`),
 *            interleaved with `: keepalive` comment frames
 *   200 JSON (stream=false): { message: AssistantMessage }
 *   4xx/5xx: { error: { type, message } }
 */

import { WIRE_OPTION_KEYS } from "../auth-gateway/caller-options";
import type { AuthGatewayStreamControl } from "../auth-gateway/types";
import * as AIError from "../error";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	Context,
	SimpleStreamOptions,
} from "../types";
import { isAppendOnlyDelta, subscribeCompactDeltas } from "../utils/event-stream";

export interface PiNativeParsedRequest {
	modelId: string;
	context: Context;
	options: SimpleStreamOptions;
	stream: boolean;
	compactTextDeltas?: boolean;
}

export interface PiNativeEncodeStreamOptions {
	/** Omit `partial` on append-only text and thinking deltas. */
	compactTextDeltas?: boolean;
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
		...(obj.compactTextDeltas === true ? { compactTextDeltas: true } : {}),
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

interface OpenBlock {
	kind: "text" | "thinking";
	snapshot: string;
	applied: number;
}

interface PartialSnapshot {
	fields: Map<string, unknown>;
	usage: number[];
	blocks: Map<string, unknown>[];
}

interface CompactState {
	open: Map<number, OpenBlock>;
	lastPartial?: PartialSnapshot;
}

function captureFields(obj: object, skipA?: string, skipB?: string): Map<string, unknown> {
	const fields = new Map<string, unknown>();
	for (const key in obj) {
		if (!Object.hasOwn(obj, key) || key === skipA || key === skipB) continue;
		fields.set(key, Reflect.get(obj, key));
	}
	return fields;
}

function sameFields(
	prev: Map<string, unknown>,
	obj: object,
	skipA?: string,
	skipB?: string,
	ignoreValueKey?: string,
): boolean {
	let count = 0;
	for (const key in obj) {
		if (!Object.hasOwn(obj, key) || key === skipA || key === skipB) continue;
		count++;
		if (!prev.has(key)) return false;
		if (key !== ignoreValueKey && !Object.is(prev.get(key), Reflect.get(obj, key))) return false;
	}
	return count === prev.size;
}

function usageValues(usage: AssistantMessage["usage"]): number[] {
	return [
		usage.input,
		usage.output,
		usage.cacheRead,
		usage.cacheWrite,
		usage.totalTokens,
		usage.cost.input,
		usage.cost.output,
		usage.cost.cacheRead,
		usage.cost.cacheWrite,
		usage.cost.total,
	];
}

function capturePartialSnapshot(partial: AssistantMessage): PartialSnapshot {
	return {
		fields: captureFields(partial, "content", "usage"),
		usage: usageValues(partial.usage),
		blocks: partial.content.map(block => captureFields(block)),
	};
}

function partialSnapshotMatches(
	prev: PartialSnapshot,
	partial: AssistantMessage,
	activeIndex: number,
	activeKind: "text" | "thinking",
): boolean {
	if (partial.content.length !== prev.blocks.length) return false;
	const usage = usageValues(partial.usage);
	for (let i = 0; i < usage.length; i++) {
		if (!Object.is(prev.usage[i], usage[i])) return false;
	}
	if (!sameFields(prev.fields, partial, "content", "usage")) return false;
	for (let i = 0; i < partial.content.length; i++) {
		if (
			!sameFields(
				prev.blocks[i],
				partial.content[i],
				undefined,
				undefined,
				i === activeIndex ? activeKind : undefined,
			)
		) {
			return false;
		}
	}
	return true;
}

function serializeWireEvent(event: AssistantMessageEvent, compact: CompactState | undefined): string {
	if (!compact) return JSON.stringify(event);
	switch (event.type) {
		case "text_start":
		case "thinking_start":
			compact.open.set(event.contentIndex, {
				kind: event.type === "text_start" ? "text" : "thinking",
				snapshot: "",
				applied: 0,
			});
			compact.lastPartial = capturePartialSnapshot(event.partial);
			return JSON.stringify(event);
		case "text_end":
		case "thinking_end":
			compact.open.delete(event.contentIndex);
			compact.lastPartial = capturePartialSnapshot(event.partial);
			return JSON.stringify(event);
		case "text_delta":
		case "thinking_delta": {
			const index = event.contentIndex;
			const expectedKind = event.type === "text_delta" ? "text" : "thinking";
			const block = event.partial.content[index];
			const value = block?.type === expectedKind ? (block.type === "text" ? block.text : block.thinking) : undefined;
			let appendOnly = false;
			if (isAppendOnlyDelta(event)) {
				compact.open.delete(index);
				appendOnly = true;
			} else {
				const state = compact.open.get(index);
				if (
					state &&
					state.kind === expectedKind &&
					value !== undefined &&
					value.length === state.applied + event.delta.length &&
					value.startsWith(state.snapshot) &&
					value.startsWith(event.delta, state.applied)
				) {
					state.snapshot = value;
					state.applied += event.delta.length;
					appendOnly = true;
				} else {
					compact.open.delete(index);
				}
			}
			if (
				appendOnly &&
				compact.lastPartial !== undefined &&
				partialSnapshotMatches(compact.lastPartial, event.partial, index, expectedKind)
			) {
				if (value !== undefined) compact.lastPartial.blocks[index].set(expectedKind, value);
				return JSON.stringify({ type: event.type, contentIndex: index, delta: event.delta });
			}
			compact.lastPartial = capturePartialSnapshot(event.partial);
			return JSON.stringify(event);
		}
		default:
			if ("partial" in event) compact.lastPartial = capturePartialSnapshot(event.partial);
			return JSON.stringify(event);
	}
}

export function encodeStream(
	events: AssistantMessageEventStream,
	_requestedModelId?: string,
	_options?: SimpleStreamOptions,
	control?: AuthGatewayStreamControl,
	wireOptions?: PiNativeEncodeStreamOptions,
): ReadableStream<Uint8Array> {
	let cancelled = control?.signal?.aborted === true;
	const compact: CompactState | undefined =
		!cancelled && wireOptions?.compactTextDeltas === true ? { open: new Map<number, OpenBlock>() } : undefined;
	const unsubscribeCompact = compact ? subscribeCompactDeltas() : undefined;
	let keepaliveTimer: NodeJS.Timeout | undefined;
	const stopKeepalive = () => {
		if (keepaliveTimer !== undefined) {
			clearInterval(keepaliveTimer);
			keepaliveTimer = undefined;
		}
	};
	const markCancelled = () => {
		cancelled = true;
		stopKeepalive();
		unsubscribeCompact?.();
	};
	control?.signal?.addEventListener("abort", markCancelled, { once: true });
	return new ReadableStream<Uint8Array>({
		async start(controller) {
			try {
				if (cancelled) {
					controller.close();
					return;
				}
				controller.enqueue(SSE_KEEPALIVE);
				keepaliveTimer = setInterval(() => {
					try {
						if (cancelled) {
							stopKeepalive();
							return;
						}
						controller.enqueue(SSE_KEEPALIVE);
					} catch {
						// Controller already closed/errored (client gone); stop the timer.
						stopKeepalive();
					}
				}, STREAM_KEEPALIVE_INTERVAL_MS);
				for await (const event of events) {
					if (cancelled) return;
					controller.enqueue(SSE_ENCODER.encode(`data: ${serializeWireEvent(event, compact)}\n\n`));
					if (event.type === "done" || event.type === "error") break;
				}
				if (!cancelled) {
					controller.enqueue(SSE_DONE);
					controller.close();
				}
			} catch (err) {
				if (!cancelled) {
					// Best-effort error envelope so the client iterator resolves
					// instead of hanging on the dropped connection. Shape matches the
					// canonical `error` event minus the `error: AssistantMessage`
					// payload (we don't have a usable one here); `streamPiNative`
					// rebuilds that payload from its own model.
					const message = err instanceof Error ? err.message : String(err);
					controller.enqueue(
						SSE_ENCODER.encode(
							`data: ${JSON.stringify({ type: "error", reason: "error", errorMessage: message })}\n\n`,
						),
					);
					controller.enqueue(SSE_DONE);
					controller.close();
				}
			} finally {
				stopKeepalive();
				unsubscribeCompact?.();
				control?.signal?.removeEventListener("abort", markCancelled);
			}
		},
		cancel(reason) {
			markCancelled();
			control?.signal?.removeEventListener("abort", markCancelled);
			control?.onCancel?.(reason);
		},
	});
}

/** @deprecated Use `noStoreErrorResponse` from `auth-gateway/http`. */
export { noStoreErrorResponse as formatError } from "../auth-gateway/http";
