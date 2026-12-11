/**
 * End-to-end probe for `traceparent` propagation onto provider requests.
 *
 * Subprocess counterpart of the unit tests: it registers the real OTLP trace
 * provider (which installs the W3C propagator), starts the span hierarchy the
 * agent loop starts, then dispatches a request through `transportFetch` at a
 * loopback "provider" server. Exit 0 only if that request carried a
 * `traceparent` for the active `chat` span — proving the pi-ai transport hook,
 * the agent-core injector, and the host's propagator registration line up.
 *
 * Out-of-process because `initTelemetryExport` registers global OTEL singletons
 * that must not leak into the test runner.
 */

import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	resolveTelemetry,
	runInActiveSpan,
	startChatSpan,
	startInvokeAgentSpan,
} from "@oh-my-pi/pi-agent-core/telemetry";
import { transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import {
	flushTelemetryExport,
	initTelemetryExport,
	isTelemetryExportEnabled,
} from "@oh-my-pi/pi-coding-agent/telemetry-export";

let traceparent: string | null = null;

const provider = Bun.serve({
	port: 0,
	async fetch(req) {
		traceparent = req.headers.get("traceparent");
		await req.arrayBuffer();
		return new Response('{"choices":[]}', { status: 200 });
	},
});

const collector = Bun.serve({
	port: 0,
	async fetch() {
		return new Response('{"partialSuccess":{}}', { status: 200 });
	},
});

process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = `http://localhost:${collector.port}/v1/traces`;
process.env.OTEL_TRACES_EXPORTER = "OTLP";

function fail(message: string, detail: string): never {
	console.log(`PROBE: ${message} ${detail}`);
	process.exit(1);
}

await initTelemetryExport(true);
if (!isTelemetryExportEnabled()) fail("NO_PROVIDER", "trace provider did not register");

const model = buildModel({
	id: "probe-model",
	name: "probe-model",
	provider: "probe",
	api: "openai-completions",
	baseUrl: `http://localhost:${provider.port}/v1`,
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 1024,
});

const telemetry = resolveTelemetry({}, "probe-conversation");
if (!telemetry) fail("NO_TELEMETRY", "telemetry handle not resolved");

const invoke = startInvokeAgentSpan(telemetry, model);
if (!invoke) fail("NO_INVOKE_SPAN", "invoke_agent span not started");
const chat = startChatSpan(telemetry, model, {
	parent: invoke,
	stepNumber: 0,
	request: { maxTokens: 1024 },
});
if (!chat) fail("NO_CHAT_SPAN", "chat span not started");

// The agent loop dispatches every provider request inside its `chat` span; the
// probe mirrors that, which is what makes the span the active trace context.
const send = transportFetch(model, undefined);
await runInActiveSpan(chat, () =>
	send(`http://localhost:${provider.port}/v1/chat/completions`, { method: "POST", body: "{}" }),
);

chat.end();
invoke.end();
await flushTelemetryExport();
await provider.stop(true);
await collector.stop(true);

// The W3C format: version-traceid-spanid-flags, carrying the chat span's ids.
const expected = new RegExp(`^00-${chat.spanContext().traceId}-${chat.spanContext().spanId}-0[01]$`);
if (!expected.test(traceparent ?? "")) fail("BAD_TRACEPARENT", `got ${String(traceparent)}`);
console.log("PROBE: PROPAGATED");
process.exit(0);
