/**
 * Trace-context propagation from the agent loop's spans onto provider requests.
 *
 * With an OTEL SDK registered and the W3C propagator installed, a request
 * prepared while a `chat` span is active carries that span's `traceparent`, so
 * a provider-side span joins omp's trace; an inbound `traceparent` makes the
 * whole run a child of the caller's trace. A host that never enables telemetry
 * leaves the transport injector uninstalled, so nothing is stamped.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
	type AgentTelemetry,
	installTracePropagation,
	resolveTelemetry,
	runInActiveSpan,
	startChatSpan,
} from "@oh-my-pi/pi-agent-core/telemetry";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { setTracePropagationInjector, withTraceContext } from "@oh-my-pi/pi-ai/utils/trace-propagation";
import { context, propagation, type SpanContext, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { TracerProvider } from "@opentelemetry/sdk-trace";

const TRACE_ID = "0af7651916cd43dd8448eb211c80319c";
const URL_ = "https://provider.invalid/v1/messages";

/** The headers a request got, with the identity of the span that was active. */
interface StampedRequest {
	headers: Record<string, string>;
	spanContext: SpanContext;
}

/** The headers `withTraceContext` produced, as a plain record. */
function stampedHeaders(init: RequestInit | undefined): Record<string, string> {
	if (init === undefined) throw new Error("no request init returned");
	const headers = init.headers;
	if (headers instanceof Headers) return Object.fromEntries(headers);
	return headers as Record<string, string>;
}

/** Starts a chat span, prepares the request inside it, and returns the stamped headers with the span's identity. */
async function stampInsideChatSpan(telemetry: AgentTelemetry | undefined): Promise<StampedRequest> {
	const model = createMockModel({ id: "mock-model", provider: "mock-provider" });
	const chatSpan = startChatSpan(telemetry, model.model, { stepNumber: 0, request: {} });
	if (!chatSpan) throw new Error("telemetry disabled");
	try {
		return {
			headers: stampedHeaders(
				await runInActiveSpan(chatSpan, async () => withTraceContext(URL_, { method: "POST", headers: {} })),
			),
			spanContext: chatSpan.spanContext(),
		};
	} finally {
		chatSpan.end();
	}
}

let provider: TracerProvider;

beforeAll(() => {
	trace.disable();
	context.disable();
	context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
	provider = new TracerProvider({ spanProcessors: [] });
	trace.setGlobalTracerProvider(provider);
	propagation.setGlobalPropagator(new W3CTraceContextPropagator());
});

afterEach(() => {
	setTracePropagationInjector(undefined);
});

// The globals above are process-wide: shut the provider down and disable all
// three, or the span-less tracer provider and the W3C propagator leak into
// later test files.
afterAll(async () => {
	await provider.shutdown();
	propagation.disable();
	context.disable();
	trace.disable();
});

describe("provider request traceparent propagation", () => {
	it("stamps the active chat span's trace context onto the request", async () => {
		installTracePropagation();
		const { headers, spanContext } = await stampInsideChatSpan(resolveTelemetry({}, "conv-1"));
		// A fresh trace: the request carries the chat span's own ids, sampled.
		expect(headers.traceparent).toBe(`00-${spanContext.traceId}-${spanContext.spanId}-01`);
	});

	it("keeps an inbound trace id so provider and caller share one trace", async () => {
		installTracePropagation();
		const telemetry = resolveTelemetry({}, "conv-2");
		// A request omp itself received: its traceparent seeds the local trace.
		const inbound = propagation.extract(context.active(), {
			traceparent: `00-${TRACE_ID}-00f067aa0ba790b7-01`,
		});
		const { headers, spanContext } = await context.with(inbound, () => stampInsideChatSpan(telemetry));
		expect(headers.traceparent).toBe(`00-${TRACE_ID}-${spanContext.spanId}-01`);
	});

	it("leaves the request untouched when telemetry is disabled", () => {
		// The zero-cost path: a host that never resolved telemetry has no injector
		// (afterEach removes it), so the transport gets the identical init back.
		const init: RequestInit = { method: "POST", headers: {} };
		expect(withTraceContext(URL_, init)).toBe(init);
	});
});
