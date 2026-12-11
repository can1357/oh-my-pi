import { mock } from "bun:test";
import { type FactoryDroidOptions, streamFactoryDroid } from "../../src/providers/factory-droid";
import type { AssistantMessage, Context, Model } from "../../src/types";
import { type CapturedRequest, captureFetch, WORKOS_TOKEN } from "./factory-droid";

/**
 * A 200 SSE response that sends `prefix` and then stalls; aborting the fetch
 * signal (the stream watchdog) rejects the pending read, as real fetch does.
 */
export function stalledFetch(prefix: string): typeof fetch {
	let fail: ((reason: unknown) => void) | undefined;
	const abort = () => fail?.(new DOMException("Aborted", "AbortError"));
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(prefix));
			fail = reason => controller.error(reason);
		},
		cancel: abort,
	});
	return mock(async (_url: string | URL | Request, init?: RequestInit) => {
		init?.signal?.addEventListener("abort", abort);
		return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
	}) as unknown as typeof fetch;
}

/** Event types a stream emits, in order. */
export async function eventTypes(stream: AsyncIterable<{ type: string }>): Promise<string[]> {
	const types: string[] = [];
	for await (const event of stream) types.push(event.type);
	return types;
}

/** A lone user prompt as a context. */
export function prompt(content: string): Context {
	return { messages: [{ role: "user", content, timestamp: 1 }] };
}

/**
 * Stream one Factory Droid turn (WorkOS credential unless `options` overrides)
 * answered by `chunks`; returns the result with every captured request and the first.
 */
export async function factoryTurn(
	model: Model<"factory-droid-agent">,
	chunks: string[],
	options: FactoryDroidOptions = {},
	context: Context | string = "hello",
): Promise<{ result: AssistantMessage; request: CapturedRequest; captured: CapturedRequest[] }> {
	const captured: CapturedRequest[] = [];
	const result = await streamFactoryDroid(model, typeof context === "string" ? prompt(context) : context, {
		apiKey: WORKOS_TOKEN,
		fetch: captureFetch(captured, chunks),
		...options,
	}).result();
	return { result, request: captured[0], captured };
}
