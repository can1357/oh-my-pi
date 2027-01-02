import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it } from "bun:test";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import type { Context } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { RawSseDebugBuffer } from "@oh-my-pi/pi-coding-agent/debug/raw-sse-buffer";
import { formatRefusalReport, PROVIDER_REFUSAL_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/provider-refusal";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistantMessage, sonnet, useSessionHarness, ZERO_USAGE } from "./helpers/agent-session-9";

const REFUSED_THINKING = "Planning entr.rs around the watcher core";
const DONE: MockResponse = { content: ["Done"] };
const h = useSessionHarness();

function refusal(thinking?: string): MockResponse {
	return {
		content: thinking ? [{ type: "thinking", thinking }] : [],
		stopReason: "error",
		stopDetails: {
			type: "refusal",
			category: "reasoning_extraction",
			explanation: "Blocked.",
			fallback_credit_token: "credit-token",
		},
		errorMessage: "Refusal (reasoning_extraction): Blocked.",
	};
}

async function run(responses: readonly MockResponse[]) {
	const mock = createMockModel({ responses: [...responses] });
	const contexts: Context[] = [];
	const { session, agent } = h.create({
		streamFn: (model, context, options) => {
			contexts.push(structuredClone(context));
			return mock.stream(model, context, options);
		},
		settings: { "compaction.enabled": false, "retry.baseDelayMs": 1, "retry.modelFallback": false },
		defaultRole: true,
	});
	await session.prompt("Implement entr");
	await session.waitForIdle();
	return { contexts, records: refusalRecords(session), last: agent.state.messages.at(-1) };
}

it("resamples a mid-stream reasoning_extraction refusal on the same model without replaying it, and records it", async () => {
	const { contexts, records, last } = await run([refusal(REFUSED_THINKING), DONE]);

	expect(contexts).toHaveLength(2);
	expect(JSON.stringify(contexts[1]?.messages)).not.toContain(REFUSED_THINKING);
	expect(last).toMatchObject({ role: "assistant", stopReason: "stop" });
	expect(records).toHaveLength(1);
	expect(records[0]?.data).toMatchObject({
		stopType: "refusal",
		category: "reasoning_extraction",
		explanation: "Blocked.",
		content: [{ type: "thinking", thinking: REFUSED_THINKING }],
	});
	expect(JSON.stringify(records[0]?.data)).not.toContain("credit-token");
});

it.each([
	{
		label: "resamples only once per turn",
		responses: [refusal(REFUSED_THINKING), refusal(REFUSED_THINKING)],
		requests: 2,
		recorded: 2,
	},
	{
		label: "does not resample a refusal of the request itself",
		responses: [refusal(), DONE],
		requests: 1,
		recorded: 1,
	},
])("$label", async ({ responses, requests, recorded }) => {
	const { contexts, records } = await run(responses);
	expect(contexts).toHaveLength(requests);
	expect(records).toHaveLength(recorded);
});

const REFUSAL_REQUEST_ID = "req_test_refusal";

function wire(event: string, fields: Record<string, unknown> = {}): string {
	return `event: ${event}\ndata: ${JSON.stringify({ type: event, ...fields })}\n\n`;
}

function persistentSession(streamFn: StreamFn, rawSseDebugBuffer?: RawSseDebugBuffer) {
	return h.create({
		sessionManager: SessionManager.create(h.dir.path(), h.dir.join("sessions")),
		settings: { "compaction.enabled": false, "retry.baseDelayMs": 1, "retry.modelFallback": false },
		defaultRole: true,
		streamFn,
		rawSseDebugBuffer,
	});
}

function refusalRecords(session: { sessionManager: SessionManager }) {
	return session.sessionManager
		.getEntries()
		.flatMap(entry => (entry.type === "custom" && entry.customType === PROVIDER_REFUSAL_CUSTOM_TYPE ? [entry] : []));
}

it("saves every refused-response event after raw-frame eviction without including private or interleaved payloads", async () => {
	const buffer = new RawSseDebugBuffer();
	const deltas = 1_002;
	const body = [
		wire("message_start", { message: { id: "msg_refused", usage: { input_tokens: 3, output_tokens: 0 } } }),
		": private-comment\n\n",
		wire("content_block_start", { index: 0, content_block: { type: "thinking", thinking: "" } }),
		wire("content_block_delta", { index: 0, delta: { type: "thinking_delta", thinking: "\u{1D11E}" } }).repeat(
			deltas,
		),
		wire("content_block_delta", { index: 0, delta: { type: "signature_delta", signature: "private-signature" } }),
		wire("content_block_stop", { index: 0 }),
		wire("message_delta", {
			delta: { stop_reason: "refusal", stop_details: { type: "refusal", category: "reasoning_extraction" } },
			usage: { output_tokens: 30, output_tokens_details: { thinking_tokens: 29 } },
		}),
		wire("message_stop"),
	].join("");
	const followup = createMockModel({ handler: DONE });
	let requested = false;
	const { session } = persistentSession((model, context, options) => {
		if (requested) return followup.stream(model, context, options);
		requested = true;
		return streamSimple(model, context, {
			...options,
			apiKey: "test-key",
			dumpRefusals: true,
			fetch: async () =>
				new Response(body, {
					headers: { "content-type": "text/event-stream", "request-id": REFUSAL_REQUEST_ID },
				}),
			onSseEvent: (event, source) => {
				options?.onSseEvent?.(event, source);
				if (event.event === "message_delta") {
					buffer.recordEvent(
						{ event: null, requestId: "req_other", data: "", raw: [": private-neighbor"] },
						source,
					);
				}
			},
		});
	}, buffer);
	await session.prompt("Inspect the fixture");
	await session.waitForIdle();

	expect(refusalRecords(session).map(record => record.data)).toMatchObject([{ requestId: REFUSAL_REQUEST_ID }]);
	const base = path.join(session.sessionManager.getArtifactsDir()!, `refusal-${REFUSAL_REQUEST_ID}`);
	const report = await Bun.file(`${base}.txt`).text();
	const rows = report
		.split("\n")
		.filter(line => /^\d+\t/.test(line))
		.map(line => line.split("\t"));
	expect(report).toContain(`request-id: ${REFUSAL_REQUEST_ID}`);
	expect(report).toContain("message-id: msg_refused");
	expect(report).not.toMatch(/private-|𝄞/u);
	expect(rows).toHaveLength(deltas + 7);
	expect(rows[0]?.[3]).toBe("message_start");
	expect(rows.at(-2)?.[4]).toContain("stop_reason=refusal category=reasoning_extraction");
	expect(rows.at(-1)?.[3]).toBe("message_stop");
	expect(rows.filter(row => row[4]?.includes("delta=thinking_delta")).at(-1)?.[4]).toContain(
		`chars=2 delta_chars_total=${deltas * 2}`,
	);
	expect(rows.at(-2)?.[4]).toContain("output_tokens=30 reasoning_tokens=29");
	expect(rows.at(-3)?.[4]).toMatch(/block_elapsed_ms=\d+\.\d{3} observed_deltas=1003/);

	const local = await Bun.file(`${base}.private.sse.log`).text();
	expect(local).toContain("private-signature");
	expect(local).not.toMatch(/private-neighbor|event: message_start/);
});

it("masks issued and redeemed fallback_credit_token in refusal records, reports, and raw SSE logs when the fallback also refuses", async () => {
	const previousFoundry = Bun.env.CLAUDE_CODE_USE_FOUNDRY;
	const previousFoundryUrl = Bun.env.FOUNDRY_BASE_URL;
	Bun.env.CLAUDE_CODE_USE_FOUNDRY = "0";
	delete Bun.env.FOUNDRY_BASE_URL;
	h.defer(() => {
		if (previousFoundry === undefined) delete Bun.env.CLAUDE_CODE_USE_FOUNDRY;
		else Bun.env.CLAUDE_CODE_USE_FOUNDRY = previousFoundry;
		if (previousFoundryUrl === undefined) delete Bun.env.FOUNDRY_BASE_URL;
		else Bun.env.FOUNDRY_BASE_URL = previousFoundryUrl;
	});

	const token = "test-credit-token";
	const requestId = "req_credit_refusal";
	const fallbackRequestId = "req_fallback_refusal";
	const refusalBody = [
		wire("message_start", { message: { id: "msg_refused_credit", usage: { input_tokens: 4, output_tokens: 0 } } }),
		wire("content_block_start", { index: 0, content_block: { type: "thinking", thinking: "" } }),
		wire("content_block_delta", {
			index: 0,
			delta: { type: "thinking_delta", thinking: "Reasoning before refusal" },
		}),
		wire("content_block_delta", { index: 0, delta: { type: "signature_delta", signature: "sig_refused_1" } }),
		wire("content_block_stop", { index: 0 }),
		wire("message_delta", {
			delta: {
				stop_reason: "refusal",
				stop_details: {
					type: "refusal",
					category: "cyber",
					explanation: `Blocked with token ${token}.`,
					fallback_credit_token: token,
					fallback_has_prefill_claim: true,
				},
			},
			usage: { output_tokens: 6 },
		}),
		wire("message_stop"),
	].join("");
	const fallbackRefusalBody = [
		wire("message_start", {
			message: { id: "msg_refused_fallback", usage: { input_tokens: 5, output_tokens: 0 } },
		}),
		wire("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
		wire("content_block_delta", { index: 0, delta: { type: "text_delta", text: `Fallback quoted ${token}` } }),
		wire("content_block_stop", { index: 0 }),
		wire("message_delta", {
			delta: {
				stop_reason: "refusal",
				stop_details: {
					type: "refusal",
					category: "cyber",
					explanation: `Fallback refused redeemed token ${token}.`,
				},
			},
			usage: { output_tokens: 4 },
		}),
		wire("message_stop"),
	].join("");

	const primary = getBundledModel("anthropic", "claude-fable-5");
	if (!primary) throw new Error("Expected bundled claude-fable-5");
	const buffer = new RawSseDebugBuffer();
	const outboundBodies: Array<Record<string, unknown>> = [];
	const created = h.create({
		model: primary,
		sessionManager: SessionManager.create(h.dir.path(), h.dir.join("sessions")),
		settings: {
			"compaction.enabled": false,
			"retry.baseDelayMs": 1,
			"retry.modelFallback": true,
			"retry.fallbackChains": { default: ["anthropic/claude-opus-4-8"] },
		},
		defaultRole: true,
		rawSseDebugBuffer: buffer,
		streamFn: (model, context, options) => {
			const fallbackCreditRedemption = created.session.consumeActiveFallbackCreditRedemption(model);
			return streamSimple({ ...model, baseUrl: "http://127.0.0.1:1" }, context, {
				...options,
				apiKey: "test-key",
				dumpRefusals: true,
				...(fallbackCreditRedemption ? { fallbackCreditRedemption } : {}),
				fetch: async (_input, init) => {
					const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
					outboundBodies.push(parsed);
					const isInitial = outboundBodies.length === 1;
					return new Response(isInitial ? refusalBody : fallbackRefusalBody, {
						headers: {
							"content-type": "text/event-stream",
							"request-id": isInitial ? requestId : fallbackRequestId,
						},
					});
				},
			});
		},
	});

	await created.session.prompt("Run security check");
	await created.session.waitForIdle();

	expect(outboundBodies).toHaveLength(2);
	expect(outboundBodies[1]).toMatchObject({
		model: "claude-opus-4-8",
		fallback_credit_token: token,
	});

	const records = refusalRecords(created.session);
	expect(records).toHaveLength(2);
	expect(records[0]?.data).toMatchObject({
		requestId,
		category: "cyber",
		explanation: "Blocked with token [redacted].",
		errorMessage: "Refusal (cyber): Blocked with token [redacted].",
	});
	expect(records[1]?.data).toMatchObject({
		requestId: fallbackRequestId,
		category: "cyber",
		explanation: "Fallback refused redeemed token [redacted].",
		errorMessage: "Refusal (cyber): Fallback refused redeemed token [redacted].",
		content: expect.arrayContaining([{ type: "text", text: "Fallback quoted [redacted]" }]),
	});
	expect(JSON.stringify(records)).not.toContain(token);

	const artifactsDir = created.session.sessionManager.getArtifactsDir()!;
	for (const [id, explanation] of [
		[requestId, "Blocked with token [redacted]."],
		[fallbackRequestId, "Fallback refused redeemed token [redacted]."],
	] as const) {
		const base = path.join(artifactsDir, `refusal-${id}`);
		const report = await Bun.file(`${base}.txt`).text();
		expect(report).toContain(`explanation: ${explanation}`);
		expect(report).not.toContain(token);

		const privateSse = await Bun.file(`${base}.private.sse.log`).text();
		expect(privateSse).toContain(explanation);
		expect(privateSse).not.toContain(token);
	}
	const initialPrivateSse = await Bun.file(path.join(artifactsDir, `refusal-${requestId}.private.sse.log`)).text();
	expect(initialPrivateSse).toContain('"fallback_credit_token":"[redacted]"');
	const fallbackPrivateSse = await Bun.file(
		path.join(artifactsDir, `refusal-${fallbackRequestId}.private.sse.log`),
	).text();
	expect(fallbackPrivateSse).toContain("Fallback quoted [redacted]");
});

it("writes no refusal report for a turn that fails without a refusal", async () => {
	const { session } = persistentSession(
		createMockModel({ responses: [{ stopReason: "error", errorMessage: "provider exploded" }, DONE] }).stream,
	);
	await session.prompt("Implement entr");
	await session.waitForIdle();

	const artifactsDir = session.sessionManager.getArtifactsDir()!;
	const reports = fs.existsSync(artifactsDir)
		? fs.readdirSync(artifactsDir).filter(name => name.startsWith("refusal-"))
		: [];
	expect(reports).toEqual([]);
});

it("marks a missing capture without fabricating events or attaching a private path or error body", () => {
	const report = formatRefusalReport(
		assistantMessage(sonnet(), [], {
			stopReason: "error",
			stopDetails: { type: "refusal", category: "reasoning_extraction", explanation: "Blocked.\nSecond line." },
			errorMessage: "private-error-body\nraw-http-request=/private/workspace/dump.json",
		}),
	);
	expect(report).toContain("explanation: Blocked. Second line.");
	expect(report).toContain("local request dump (not attached): dump.json");
	expect(report).toContain("Individual events were not captured for this response.");
	expect(report).not.toMatch(/private-|\/private\/|^\d+\t/m);
});

it("reports SDK arrivals, keeping thinking, signature and tool argument lengths separate even at equal timestamps", () => {
	const report = formatRefusalReport(
		assistantMessage(
			sonnet(),
			[
				{ type: "thinking", thinking: "abcde" },
				{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "private-file" } },
			],
			{
				stopReason: "error",
				stopDetails: { type: "refusal" },
				duration: 439_765,
				ttft: 1_187,
				usage: { ...ZERO_USAGE, input: 2, output: 12, reasoningTokens: 9, totalTokens: 14 },
				refusalTimeline: {
					source: "sdk",
					clock: "client",
					startedAt: Date.UTC(2026, 0, 2, 1, 0, 0),
					events: [
						{ elapsedMs: 10, event: "content_block_start", index: 0, blockType: "thinking" },
						{ elapsedMs: 10, event: "content_block_delta", index: 0, deltaType: "thinking_delta", chars: 3 },
						{ elapsedMs: 13, event: "content_block_delta", index: 0, deltaType: "signature_delta", chars: 9 },
						{
							elapsedMs: 14,
							event: "content_block_start",
							index: 1,
							blockType: "tool_use",
							toolName: "read",
							toolId: "call_1",
						},
						{ elapsedMs: 14, event: "content_block_delta", index: 1, deltaType: "input_json_delta", chars: 3 },
						{ elapsedMs: 16.5, event: "content_block_delta", index: 0, deltaType: "thinking_delta", chars: 2 },
						{
							elapsedMs: 20,
							event: "message_delta",
							stopReason: "refusal",
							outputTokens: 12,
							reasoningTokens: 9,
						},
					],
				},
			},
		),
	);
	expect(report).toContain("client timing: elapsed 7m 20s, first token after 1.2s");
	expect(report).toContain("streamed: 1 × thinking (5 chars) · 1 × toolCall");
	expect(report).toContain("7 observed SDK-decoded events (not wire frames)");
	expect(report).toContain("2026-01-02T01:00:00.000Z (provider client request start)");
	expect(report).toContain(
		"2\t10.000\t0.000\tcontent_block_delta\tblock=0 delta=thinking_delta chars=3 delta_chars_total=3",
	);
	expect(report).toContain("block=1 kind=tool_use tool=read tool_id=call_1");
	expect(report).toContain(
		"6\t16.500\t2.500\tcontent_block_delta\tblock=0 delta=thinking_delta chars=2 delta_chars_total=5",
	);
	expect(report).not.toMatch(/message_stop|private-file/);
});
