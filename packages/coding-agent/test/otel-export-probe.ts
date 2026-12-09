/**
 * Positive-path probe for the OTLP trace exporter, run as a subprocess by
 * telemetry-export.test.ts. Keeping it out-of-process means the global
 * TracerProvider singleton that initTelemetryExport() registers never leaks
 * into the test runner.
 *
 * Runs the trace startup path against a loopback OTLP/proto receiver, checking
 * context, sampling, span attributes, and signal-specific request headers.
 */

import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolveTelemetry, startInvokeAgentSpan } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import {
	createTelemetryExportConfig,
	flushTelemetryExport,
	initTelemetryExport,
	isTelemetryExportEnabled,
} from "@oh-my-pi/pi-coding-agent/telemetry-export";
import { readJsonl } from "@oh-my-pi/pi-utils";
import { TraceFlags } from "@opentelemetry/api";

const scenario = process.env.OMP_TEST_TRACE_SCENARIO;
const traceId = "0123456789abcdef0123456789abcdef";
const parentId = "fedcba9876543210";
const sampled = scenario !== "unsampled";
const malformed = scenario === "malformed";
const rpc = scenario === "rpc" || scenario === "rpc-no-content";
const capture = scenario === "rpc";
const payloads: { body: Buffer; headers: Headers }[] = [];

const server = Bun.serve({
	port: 0,
	async fetch(req) {
		const path = new URL(req.url).pathname;
		if (req.method === "POST" && path.endsWith("/v1/traces")) {
			const body = await req.arrayBuffer();
			if (body.byteLength > 0 && req.headers.get("content-type") === "application/x-protobuf") {
				payloads.push({ body: Buffer.from(body), headers: req.headers });
			}
			return new Response('{"partialSuccess":{}}', {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}
		return new Response("not found", { status: 404 });
	},
});

process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = `http://localhost:${server.port}/v1/traces`;
process.env.OTEL_TRACES_EXPORTER = "OTLP";
process.env.OTEL_SERVICE_NAME = "oh-my-pi-export-probe";
// Per the OTLP env contract, header values are percent-decoded and the
// signal-specific list is merged over the common one.
process.env.OTEL_EXPORTER_OTLP_HEADERS = "x-tenant=acme,authorization=Bearer%20common";
process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS = "authorization=Bearer%20traces";
process.env.TRACEPARENT = malformed ? "invalid" : `00-${traceId}-${parentId}-${sampled ? "01" : "00"}`;
process.env.TRACESTATE = "example=fixture";
process.env.OMP_TRACE_METADATA = malformed ? "[" : '{"deployment":"ci"}';
process.env.OMP_TRACE_TAGS = malformed ? '["api",42]' : '["api","nightly"]';
process.env.OMP_TRACE_USER_ID = "test-user";
process.env.OMP_TRACE_AGENT_NAME = malformed ? "" : "fixture-agent";
process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT = String(capture);

async function emitProbeSpan(): Promise<void> {
	await initTelemetryExport(true);
	assert.ok(isTelemetryExportEnabled(), "OTLP trace provider did not register");

	// Startup context must not change on later runs or from an in-process env mutation.
	process.env.TRACEPARENT = malformed ? `00-${traceId}-${parentId}-01` : "invalid";
	process.env.OMP_TRACE_TAGS = '["late-change"]';
	const config = createTelemetryExportConfig({ attributes: { "test.extra": "extension-attr" } });
	const span = startInvokeAgentSpan(resolveTelemetry(config, "test-conversation"), createMockModel());
	assert.ok(span);
	assert.equal(span.isRecording(), sampled);
	const spanContext = span.spanContext();
	if (malformed) {
		assert.notEqual(spanContext.traceId, traceId);
		assert.equal(spanContext.traceState, undefined);
	} else {
		assert.equal(spanContext.traceId, traceId);
		assert.equal(spanContext.traceState?.serialize(), "example=fixture");
		assert.equal(spanContext.traceFlags, sampled ? TraceFlags.SAMPLED : TraceFlags.NONE);
	}
	span.end();
	await flushTelemetryExport();
}

async function runRpcTurn(): Promise<void> {
	const home = process.env.HOME;
	assert.ok(home);
	const agentDir = `${home}/.omp/agent`;
	await mkdir(agentDir, { recursive: true });
	const fake = fileURLToPath(new URL("./rpc-wire/fake-openai-server.ts", import.meta.url));
	const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
	const signal = AbortSignal.timeout(12_000);
	const model = Bun.spawn([process.execPath, fake, agentDir], {
		cwd: home,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "inherit",
		signal,
	});
	try {
		const output = model.stdout.getReader();
		const ready = await output.read();
		output.releaseLock();
		assert.match(new TextDecoder().decode(ready.value), /^READY \d+/);
		const proc = Bun.spawn([process.execPath, cli, "--mode", "rpc", "--no-session", "--model", "fake/fake-model"], {
			cwd: home,
			env: process.env,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "inherit",
			signal,
		});
		try {
			let completed = false;
			let answered = false;
			for await (const frame of readJsonl<{ type?: string }>(proc.stdout)) {
				if (frame.type === "ready") {
					proc.stdin.write(`${JSON.stringify({ id: "trace-probe", type: "prompt", message: "Ping." })}\n`);
				} else if (frame.type === "message_end") {
					answered ||= JSON.stringify(frame).includes("pong");
				} else if (frame.type === "agent_end") {
					completed = true;
					proc.stdin.end();
				}
			}
			assert.equal(await proc.exited, 0);
			assert.ok(completed && answered, "RPC prompt did not complete against the fixture model");
		} finally {
			if (proc.exitCode === null) proc.kill();
			await proc.exited;
		}
	} finally {
		model.stdin.end();
		await model.exited;
	}
}

if (rpc) await runRpcTurn();
else await emitProbeSpan();
await server.stop(true);

if (!sampled) {
	assert.equal(payloads.length, 0);
	process.exit(0);
}

if (payloads.length === 0) {
	console.log("PROBE: NO_EXPORT");
	process.exit(1);
}
const includes = (value: string | Buffer) => payloads.some(({ body }) => body.includes(value));
if (rpc) {
	assert.ok(includes("chat fake-model"));
	for (const key of ["input.value", "output.value", "gen_ai.input.messages", "gen_ai.output.messages"]) {
		assert.equal(includes(key), capture, `${key} did not respect content capture`);
	}
} else {
	assert.ok(includes("extension-attr"));
}
assert.ok(includes("test-user"));
if (malformed) {
	assert.ok(includes("invoke_agent omp"));
	assert.ok(!includes("tag.tags"));
	assert.ok(!includes("metadata"));
} else {
	assert.ok(includes(Buffer.from(traceId, "hex")));
	assert.ok(includes("example=fixture"));
	assert.ok(includes(Buffer.from(parentId, "hex")));
	assert.ok(includes("invoke_agent fixture-agent"));
	assert.ok(includes("metadata"));
	assert.ok(includes('{"deployment":"ci"}'));
	assert.ok(includes("tag.tags"));
	assert.ok(includes("nightly"));
	assert.ok(!includes("late-change"));
}
if (
	!payloads.every(
		({ headers }) => headers.get("x-tenant") === "acme" && headers.get("authorization") === "Bearer traces",
	)
) {
	console.log("PROBE: BAD_HEADERS");
	process.exit(1);
}
console.log("PROBE: RECEIVED");
process.exit(0);
