import { describe, expect, it } from "bun:test";
import { type OpenAIResponsesOptions, streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { AssistantMessageEvent, Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { postOpenAIStream } from "@oh-my-pi/pi-ai/utils/openai-http";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { type ResponsesWireEvent, sse, textEvents, toolEvents } from "./fixtures/openai-responses-server";
import { scriptedFetch, type WireItem, ZERO_USAGE } from "./helpers/tai4";

const model = getBundledModel("openai", "gpt-5-mini") as Model<"openai-responses">;
const firstUser = { role: "user" as const, content: "Read the file", timestamp: 1_000 };
const context: Context = { messages: [firstUser] };
const noWait = async () => {};

const sseBody = (events: ResponsesWireEvent[]) => events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
const created = (id: string) => ({ type: "response.created", response: { id, status: "in_progress" } });
const text = (value: string, id: string) => sse(textEvents(value, id));
const pendingCall = (id: string) => ({
	type: "function_call",
	id: `fc_${id}`,
	call_id: `call_${id}`,
	name: "read",
	arguments: "",
	status: "in_progress",
});

/** A stream cut mid-event after `events`, as when the connection drops. */
const truncated = (events: ResponsesWireEvent[], tail: string) =>
	new Response(sseBody(events) + tail, { headers: { "content-type": "text/event-stream" } });
const truncatedToolCall = () =>
	truncated(
		[created("resp_partial"), { type: "response.output_item.added", output_index: 0, item: pendingCall("partial") }],
		'data: {"type":"response.function_call_arguments.delta","item_id":"fc_partial","delta":',
	);

const timeout408 = (error: Record<string, string>) => Response.json({ error }, { status: 408 });

async function run(fetch: FetchImpl, options: Partial<OpenAIResponsesOptions> = {}, ctx = context) {
	const stream = streamOpenAIResponses(model, ctx, {
		apiKey: "test-key",
		fetch,
		providerRetryWait: noWait,
		...options,
	});
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return { result: await stream.result(), types: events.map(event => event.type) };
}

describe("OpenAI Responses transient stream retry", () => {
	for (const [label, first, attempts, expectedTypes] of [
		[
			"recovers from an HTTP-200 gateway WebSocket error before output",
			() =>
				sse([
					created("resp_gateway"),
					{
						type: "error",
						error: { code: "stream_incomplete", message: "Upstream websocket closed before response.completed" },
					},
				]),
			2,
		],
		[
			"keeps retrying an ordinary Responses 408",
			() => timeout408({ message: "Request timed out before processing." }),
			2,
		],
		["bounds repeated pre-output stream corruption to one retry", truncatedToolCall, 2],
		[
			"does not retry after a tool argument delta was emitted",
			() =>
				sse([
					created("resp_partial"),
					{ type: "response.output_item.added", output_index: 0, item: pendingCall("partial") },
					{ type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_partial", delta: "{}" },
				]),
			1,
		],
		...[
			{ code: "invalid_request_error", message: "Tool schema is invalid" },
			{ code: "insufficient_quota", message: "Persistent quota exhausted" },
		].map(error => [
			`does not retry terminal ${error.code} failures`,
			() => sse([{ type: "response.failed", response: { id: "resp_failed", status: "failed", error } }]),
			1,
		]),
		[
			"does not retry after a reasoning summary part completion emitted thinking",
			() => {
				const part = {
					item_id: "rs_1",
					output_index: 0,
					summary_index: 0,
					part: { type: "summary_text", text: "" },
				};
				const events = [
					created("resp_reasoning"),
					{
						type: "response.output_item.added",
						output_index: 0,
						item: { type: "reasoning", id: "rs_1", summary: [] },
					},
					{ type: "response.reasoning_summary_part.added", ...part },
					{ type: "response.reasoning_summary_part.done", ...part },
				];
				return truncated(events, 'data: {"type":"response.output_text.delta","item_id":"missing","delta":');
			},
			1,
			["start", "thinking_start", "thinking_delta", "error"],
		],
	] as Array<[string, () => Response, number, string[]?]>) {
		it(label, async () => {
			// A retry of the corrupted stream corrupts again; every other retry succeeds.
			const retry = first === truncatedToolCall ? truncatedToolCall : () => text("recovered", "resp_recovered");
			const { fetch, bodies } = scriptedFetch(first, retry);
			const { result, types } = await run(fetch);
			if (expectedTypes) expect<string[]>(types).toEqual(expectedTypes);

			expect(bodies).toHaveLength(attempts);
			if (attempts === 2 && first !== truncatedToolCall) {
				expect(result.stopReason).toBe("stop");
				expect(result.content).toMatchObject([{ type: "text", text: "recovered" }]);
			} else {
				expect(result.stopReason).toBe("error");
			}
		});
	}

	it("retries a truncated pending tool call with a fresh request and clean state", async () => {
		let payloadCalls = 0;
		const { fetch, bodies } = scriptedFetch(
			truncatedToolCall,
			() => sse(toolEvents("read", JSON.stringify({ path: "README.md" }), "resp_retry", "call_recovered")),
			() => text("Follow-up", "resp_followup"),
		);
		const options = {
			providerSessionState: new Map(),
			sessionId: "stream-retry-session",
			statefulResponses: true,
			onPayload: (payload: unknown) => {
				payloadCalls++;
				return { ...(payload as WireItem), metadata: { retry_test: "preserved" } };
			},
		};

		const { result, types } = await run(fetch, options);

		expect(bodies).toHaveLength(2);
		expect(payloadCalls).toBe(1);
		expect(bodies[0]?.metadata).toEqual({ retry_test: "preserved" });
		expect(bodies[1]).toEqual(bodies[0]);
		expect(result.stopReason).toBe("toolUse");
		expect(JSON.parse(JSON.stringify(result.content))).toEqual([
			{ type: "toolCall", id: "call_recovered|fc_resp_retry", name: "read", arguments: { path: "README.md" } },
		]);
		expect(types).toEqual(["start", "toolcall_start", "toolcall_delta", "toolcall_end", "done"]);
		expect(JSON.stringify(result.providerPayload)).not.toContain("partial");

		const next = { role: "user" as const, content: "What did it contain?", timestamp: 1_001 };
		const followup = await run(fetch, options, { messages: [firstUser, result, next] });
		expect(followup.result.stopReason).toBe("stop");
		expect(bodies[2]?.previous_response_id).toBe("resp_retry");
	});

	it("falls back to full transcript when a fresh stream retry finds a stale chain baseline", async () => {
		const notFound = {
			message: "Previous response with id 'resp_baseline' not found.",
			type: "invalid_request_error",
			param: "previous_response_id",
			code: "previous_response_not_found",
		};
		const { fetch, bodies } = scriptedFetch(
			() => text("Baseline", "resp_baseline"),
			truncatedToolCall,
			() => Response.json({ error: notFound }, { status: 404 }),
			() => text("Recovered", "resp_recovered"),
			() => text("Follow-up", "resp_followup"),
		);
		const options = { providerSessionState: new Map(), sessionId: "stale-chain-session", statefulResponses: true };

		const baseline = (await run(fetch, options)).result;
		const secondUser = { role: "user" as const, content: "Continue after baseline", timestamp: 1_001 };
		const { result: recovered, types } = await run(fetch, options, { messages: [firstUser, baseline, secondUser] });

		// The truncated delta retries unchanged, then the stale chain falls back to the full stored transcript.
		expect(bodies.map(body => body.previous_response_id)).toEqual([
			undefined,
			"resp_baseline",
			"resp_baseline",
			undefined,
		]);
		expect(bodies[2]).toEqual(bodies[1]);
		expect(JSON.stringify(bodies[1]?.input)).toContain("Continue after baseline");
		expect(JSON.stringify(bodies[1]?.input)).not.toContain("Read the file");
		expect(bodies[3]?.store).toBe(true);
		for (const part of ["Read the file", "Baseline", "Continue after baseline"])
			expect(JSON.stringify(bodies[3]?.input)).toContain(part);
		expect(recovered.responseId).toBe("resp_recovered");
		expect(types).toEqual(["start", "text_start", "text_delta", "text_end", "done"]);

		const third = { role: "user" as const, content: "One more question", timestamp: 1_002 };
		const followup = await run(fetch, options, { messages: [firstUser, baseline, secondUser, recovered, third] });
		expect(followup.result.stopReason).toBe("stop");
		expect(bodies.map(body => body.previous_response_id).slice(4)).toEqual(["resp_recovered"]);
	});

	it("forwards text and tool deltas live with their delta-time partial state", async () => {
		const [, added, delta, done, completed] = toolEvents(
			"read",
			'{"path":"README.md"}',
			"resp_live",
			"call_live",
		).map(event => ({ ...event, output_index: 1 }));
		const nonTerminal = [
			...textEvents("draft", "resp_live").slice(0, -1),
			added,
			{ ...delta, delta: '{"path":"README' },
		];
		const terminal = [done, completed];
		// Holds the terminal events until the test has observed every non-terminal one.
		const terminalGate = Promise.withResolvers<void>();
		const terminalRequested = Promise.withResolvers<void>();
		let sentNonTerminal = false;
		const body = new ReadableStream<Uint8Array>(
			{
				async pull(controller) {
					if (!sentNonTerminal) {
						sentNonTerminal = true;
						return controller.enqueue(new TextEncoder().encode(sseBody(nonTerminal)));
					}
					terminalRequested.resolve();
					await terminalGate.promise;
					controller.enqueue(new TextEncoder().encode(sseBody(terminal)));
					controller.close();
				},
			},
			{ highWaterMark: 0 },
		);
		const response = new Response(body, { headers: { "content-type": "text/event-stream" } });
		const stream = streamOpenAIResponses(model, context, {
			apiKey: "test-key",
			fetch: (async () => response) as FetchImpl,
		});
		const observedBeforeTerminal = (async () => {
			const observed: Array<{ type: AssistantMessageEvent["type"]; content: unknown }> = [];
			for await (const event of stream) {
				const content =
					event.type !== "start" && "partial" in event ? structuredClone(event.partial.content) : undefined;
				observed.push({ type: event.type, content });
				if (event.type === "toolcall_delta") return observed;
			}
			throw new Error("stream ended before the tool delta");
		})();

		await terminalRequested.promise;
		const draft = { type: "text", text: "draft", textSignature: JSON.stringify({ v: 1, id: "msg_resp_live" }) };
		const liveCall = (args: unknown) => ({
			type: "toolCall",
			id: "call_live|fc_resp_live",
			name: "read",
			arguments: args,
		});
		expect(await observedBeforeTerminal).toEqual([
			{ type: "start", content: undefined },
			{ type: "text_start", content: [draft] },
			{ type: "text_delta", content: [draft] },
			{ type: "text_end", content: [draft] },
			{ type: "toolcall_start", content: [draft, liveCall({})] },
			{ type: "toolcall_delta", content: [draft, liveCall({ path: "README" })] },
		]);

		terminalGate.resolve();
		const result = await stream.result();
		expect(result.stopReason).toBe("toolUse");
		expect(JSON.parse(JSON.stringify(result.content[1]))).toEqual(liveCall({ path: "README.md" }));
	});

	it("honors caller abort during the retry wait", async () => {
		const controller = new AbortController();
		const { fetch, bodies } = scriptedFetch(truncatedToolCall);

		const { result, types } = await run(fetch, {
			signal: controller.signal,
			providerRetryWait: async () => controller.abort(),
		});

		expect(bodies).toHaveLength(1);
		expect(types).toEqual(["start", "error"]);
		expect(result).toMatchObject({ stopReason: "aborted", content: [], usage: ZERO_USAGE });
		expect(result.responseId).toBeUndefined();
		expect(result.providerPayload).toBeUndefined();
		expect(result.ttft).toBeUndefined();
	});

	it("keeps the exact 408 retryable for an Azure Responses transport caller", async () => {
		const { fetch, bodies } = scriptedFetch(
			() => timeout408({ message: "Timed out reading request body." }),
			() => text("Azure recovered", "resp_azure_408"),
		);
		const { response } = await postOpenAIStream({
			url: "https://example.openai.azure.com/openai/v1/responses",
			headers: {},
			body: {},
			signal: new AbortController().signal,
			fetch,
		});
		expect(response.status).toBe(200);
		expect(bodies).toHaveLength(2);
	});

	// An explicit body-read 408 on a full request is not retried unchanged; a previous-response delta is.
	it.each([
		["surfaces a full request's", {}, undefined],
		[
			"retries a stateful chained delta's",
			{ providerSessionState: new Map(), sessionId: "stateful-408-test", statefulResponses: true },
			"resp_baseline",
		],
		[
			"retries an onPayload previous-response delta's",
			{ onPayload: (payload: unknown) => ({ ...(payload as WireItem), previous_response_id: "resp_from_payload" }) },
			"resp_from_payload",
		],
	])("%s request-body-read 408", async (_label, options: Partial<OpenAIResponsesOptions>, previousId) => {
		const message = "Timed out reading request body. Try again, or use a smaller request size.";
		const stateful = options.statefulResponses === true;
		const { fetch, bodies } = scriptedFetch(
			...(stateful ? [() => text("baseline", "resp_baseline")] : []),
			() => timeout408({ code: "user_request_timeout", message }),
			() => text("recovered", "resp_recovered"),
		);
		const followup = { role: "user" as const, content: "Continue", timestamp: 1_001 };
		const ctx = stateful ? { messages: [firstUser, (await run(fetch, options)).result, followup] } : context;
		const sent = bodies.length;
		const { result } = await run(fetch, options, ctx);

		if (previousId === undefined) {
			expect(bodies).toHaveLength(1);
			expect(result).toMatchObject({ stopReason: "error", errorStatus: 408 });
			expect(result.errorMessage).toContain("Timed out reading request body");
		} else {
			expect(result.stopReason).toBe("stop");
			expect(bodies.slice(sent).map(body => body.previous_response_id)).toEqual([previousId, previousId]);
		}
	});
});
