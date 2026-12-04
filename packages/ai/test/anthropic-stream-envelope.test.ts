import { afterEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { type AnthropicOptions, convertAnthropicMessages, streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { AnthropicMessages, type AnthropicRequestOptions } from "@oh-my-pi/pi-ai/providers/anthropic-client";
import type {
	ToolSearchToolResultBlockParam,
	WebSearchToolResultBlockParam,
} from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import type {
	AnthropicFallbackCreditHandle,
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	Model,
	ModelSpec,
	ProviderSessionState,
	StopReason,
} from "@oh-my-pi/pi-ai/types";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { structuredCloneJSON } from "@oh-my-pi/pi-utils";
import { withEnv, withOfficialAnthropicEndpoint } from "./helpers";
import {
	type AnthropicEvent,
	sayHiContext as context,
	contentOf,
	fakeClient,
	httpError,
	messageEnd,
	messageStart,
	type MockReply,
	anthropicSonnet as model,
	textBlock,
	textEvents,
	thinkingBlock,
	toolUseBlock,
	toRequest,
	wholeBlock,
} from "./helpers/tai10-anthropic";

const umansModel: Model<"anthropic-messages"> = buildModel({
	id: "umans-kimi-k2.7",
	name: "Umans Kimi K2.7 Code",
	api: "anthropic-messages",
	provider: "umans",
	baseUrl: "https://api.code.umans.ai",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 262_144,
	maxTokens: 32_768,
});

const withCompat = (compat: Record<string, unknown>, overrides: Record<string, unknown> = {}) =>
	buildModel({
		...model,
		...overrides,
		compat: { ...model.compatConfig, ...compat },
	} as ModelSpec<"anthropic-messages">);

const fallbackModel = { ...model, id: "claude-opus-4-8" };

const queryObjectSchema = { type: "object", properties: { query: { type: "string" } }, required: ["query"] };
const cityObjectSchema = { type: "object", properties: { city: { type: "string" } }, required: ["city"] };

/**
 * Spies the internal client's `create`; `reply` answers each attempt. Returns the
 * request bodies, cloned at call time.
 */
function stubCreate(
	reply: (attempt: number, params: Record<string, unknown>, options?: AnthropicRequestOptions) => MockReply,
): Record<string, unknown>[] {
	const bodies: Record<string, unknown>[] = [];
	vi.spyOn(AnthropicMessages.prototype, "create").mockImplementation(((
		params: Record<string, unknown>,
		options?: AnthropicRequestOptions,
	) => {
		bodies.push(structuredClone(params));
		return toRequest(reply(bodies.length, params, options));
	}) as never);
	return bodies;
}

/** Streams to completion, collecting every event. */
async function run(options: AnthropicOptions = {}, testModel = model, testContext = context) {
	const stream = streamAnthropic(testModel, testContext, { apiKey: "sk-ant-test", ...options });
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	const result = await stream.result();
	const count = (type: AssistantMessageEvent["type"]) => events.filter(event => event.type === type).length;
	return { events, result, count };
}

const sseFrame = (event: AnthropicEvent) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
const textFrames = (text: string) => textEvents(text).map(sseFrame);
/** Content finished streaming but no `message_delta` stop_reason / `message_stop`: the envelope is still open. */
const openMessageFrames = (text: string) => textFrames(text).slice(0, 4);
const withoutMessageStop = (frames: string[]) => frames.filter(frame => !frame.includes("event: message_stop"));

/**
 * Raw-SSE request the provider parses itself; `neverClose` keeps the body open after the last frame,
 * and `headers` adds response headers.
 */
function rawSse(frames: string[], neverClose = false, headers: Record<string, string> = {}) {
	return {
		async asResponse() {
			const encoder = new TextEncoder();
			const body = neverClose
				? new ReadableStream<Uint8Array>({
						start(controller) {
							for (const frame of frames) controller.enqueue(encoder.encode(frame));
						},
					})
				: encoder.encode(frames.join(""));
			return new Response(body, {
				status: 200,
				headers: { "content-type": "text/event-stream", "request-id": "req_raw", ...headers },
			});
		},
	};
}

const vertexStructuredOutputsDenied = (feature = "structured_outputs") =>
	httpError(
		400,
		`400 FAILED_PRECONDITION: Organization Policy constraint constraints/vertexai.allowedPartnerModelFeatures violated for \`projects/123456789012\` attempting to use a disallowed feature ${feature} for Partner model claude-opus-5-5. Please contact your organization administrator to ask for the feature to be allowed.`,
	);
const otherInvalidRequest = () =>
	httpError(
		400,
		'400 {"type":"error","error":{"type":"invalid_request_error","message":"Some other validation error."},"request_id":"req_test"}',
	);

// Provider session state is keyed per endpoint+model (`anthropic-messages:<baseUrl>\0<id>`), with a
// legacy unscoped `anthropic-messages` key still honored.
function anthropicStrictToolsDisabled(map: Map<string, ProviderSessionState>): boolean | undefined {
	for (const [key, value] of map) {
		if (key === "anthropic-messages" || key.startsWith("anthropic-messages:")) {
			return (value as { strictToolsDisabled?: boolean }).strictToolsDisabled;
		}
	}
	return undefined;
}

const strictFlags = (bodies: Record<string, unknown>[]) =>
	bodies.map(body => (body.tools as Array<{ strict?: unknown }>).map(tool => tool.strict === true));

function redemption(
	overrides: Partial<AnthropicFallbackCreditHandle> = {},
	params: Partial<AnthropicFallbackCreditHandle["params"]> = {},
): AnthropicFallbackCreditHandle {
	return {
		token: "fct_test",
		prefillClaim: true,
		params: {
			model: "claude-fable-5",
			messages: [{ role: "user", content: "Hello" }],
			max_tokens: 1024,
			stream: true,
			...params,
		},
		betas: ["fallback-credit-2026-06-01"],
		expiresAt: Date.now() + 60_000,
		...overrides,
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

withOfficialAnthropicEndpoint();

describe("anthropic stream envelope handling", () => {
	const helloBlock = textBlock(0, "hello");
	const lateEnvelope = {
		type: "message_start",
		message: { id: "msg_late", usage: { input_tokens: 99, output_tokens: 99 } },
	};

	it.each([
		[
			"a duplicate message_start mid-block",
			[messageStart(), helloBlock[0], lateEnvelope, ...helloBlock.slice(1), ...messageEnd()],
			"stop",
			"msg_text_success",
			4,
		],
		[
			// A replaying proxy splices the same envelope again before the terminal message_delta.
			"replayed closed blocks after a duplicate message_start",
			[messageStart("msg_first"), ...helloBlock, messageStart("msg_replay"), ...helloBlock, ...messageEnd()],
			"stop",
			"msg_first",
			4,
		],
		[
			// The completed first envelope owns the stop reason and usage.
			"a spliced second envelope after the terminal stop",
			[...textEvents("hello"), lateEnvelope, ...messageEnd("tool_use"), { type: "message_stop" }],
			"stop",
			"msg_text_success",
			4,
		],
		["ping before message_start", [{ type: "ping" }, ...textEvents("hello")], "stop", "msg_text_success", 4],
		[
			"an unknown preamble event",
			[{ type: "custom_preamble_event", trace_id: "trace_123" }, ...textEvents("hello")],
			"stop",
			"msg_text_success",
			4,
		],
		[
			"an unknown content block",
			[
				messageStart("msg_unknown_block"),
				...toolUseBlock(0, "srv_1", "web_search", '{"query":"weather"}', { type: "future_server_block" }),
				...textBlock(1, "hello"),
				...messageEnd(),
			],
			"stop",
			"msg_unknown_block",
			4,
		],
		[
			// A malformed gateway's non-string block type is ignored like an unknown one, not a TypeError.
			"a non-string content block type",
			[messageStart("msg_bad_type"), ...wholeBlock(0, { type: 1 }), ...textBlock(1, "hello"), ...messageEnd()],
			"stop",
			"msg_bad_type",
			4,
		],
		[
			// Proxies that omit usage/delta objects must degrade to anomaly logs, not TypeErrors.
			"envelopes missing usage and delta payloads",
			[
				{ type: "message_start", message: { id: "msg_lenient" } },
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				{ type: "content_block_delta", index: 0 },
				...helloBlock.slice(1),
				{ type: "message_delta" },
				{ type: "message_delta", delta: { stop_reason: "end_turn" } },
				{ type: "message_stop" },
			],
			"stop",
			"msg_lenient",
			0,
		],
		// Arrives after all content streamed: must not burn a retry or surface as an error.
		["an unknown stop reason", textEvents("hello", "weird_new_reason"), "stop", "msg_text_success", 4],
		[
			"model_context_window_exceeded",
			textEvents("hello", "model_context_window_exceeded"),
			"length",
			"msg_text_success",
			4,
		],
	])("streams the text once despite %s", async (_case, events, stopReason, responseId, outputTokens) => {
		const bodies = stubCreate(() => events);

		const { result, count } = await run();

		expect(bodies).toHaveLength(1);
		expect([count("text_start"), count("text_end"), count("done"), count("error")]).toEqual([1, 1, 1, 0]);
		expect(result.stopReason).toBe(stopReason as StopReason);
		expect(result.errorMessage).toBeUndefined();
		expect(result.responseId).toBe(responseId);
		expect(result.usage.output).toBe(outputTokens);
		expect(contentOf(result)).toEqual([{ type: "text", text: "hello" }]);
	});

	it.each([
		["_web_search", "web_search"],
		["__web_search", "_web_search"],
	])("decodes the escaped Umans tool name %s", async (wireName, name) => {
		stubCreate(() => [
			messageStart(),
			...toolUseBlock(0, "tool_1", wireName, '{"query":"q"}'),
			...messageEnd("tool_use"),
		]);

		const { result, count } = await run({}, umansModel);

		expect(count("toolcall_start")).toBe(1);
		expect(result.stopReason).toBe("toolUse");
		expect(contentOf(result)).toEqual([{ type: "toolCall", id: "tool_1", name, arguments: { query: "q" } }]);
	});

	it("ignores Umans gateway web search server blocks and keeps final text", async () => {
		stubCreate(() => [
			messageStart(),
			...wholeBlock(0, { type: "server_tool_use", id: "srv_1", name: "web_search", input: { query: "5+54" } }),
			...wholeBlock(1, { type: "web_search_tool_result", tool_use_id: "srv_1", content: [] }),
			...textBlock(2, "59"),
			...messageEnd(),
		]);

		const { result, count } = await run({ headers: { "X-Umans-Websearch-Provider": "exa" } }, umansModel);

		expect(count("toolcall_start")).toBe(0);
		expect(result.stopReason).toBe("stop");
		expect(contentOf(result)).toEqual([{ type: "text", text: "59" }]);
	});

	it("passes Umans gateway web search headers to custom clients", async () => {
		const { client, calls } = fakeClient(() => textEvents("59"));
		const tools = [{ name: "web_search", description: "Search the web", parameters: queryObjectSchema }];

		const { result } = await run({ client, headers: { "X-Umans-Websearch-Provider": "exa" } }, umansModel, {
			...context,
			tools,
		});

		expect(contentOf(result)).toEqual([{ type: "text", text: "59" }]);
		expect(calls[0]?.params.tools).toEqual([expect.objectContaining({ name: "web_search" })]);
		expect(calls[0]?.options?.headers).toEqual({ "X-Umans-Websearch-Provider": "exa" });
	});

	const webSearchResult: WebSearchToolResultBlockParam = {
		type: "web_search_tool_result",
		tool_use_id: "srvtoolu_1",
		content: [
			{
				type: "web_search_result",
				url: "https://example.com/result",
				title: "Search result",
				encrypted_content: "encrypted-result",
				page_age: "July 24, 2026",
			},
		],
	};
	const toolSearchResult: ToolSearchToolResultBlockParam = {
		type: "tool_search_tool_result",
		tool_use_id: "srvtoolu_1",
		content: {
			type: "tool_search_tool_search_result",
			tool_references: [{ type: "tool_reference", tool_name: "_read" }],
		},
	};
	it.each([
		["native web search", "web_search", { query: "current weather" }, webSearchResult, "read"],
		["tool search", "tool_search_tool_regex", { pattern: "read" }, toolSearchResult, "_read"],
	])(
		"replays %s server blocks in their original order around signed thinking and a client tool call",
		async (_case, serverName, serverInput, resultBlock, toolName) => {
			stubCreate(() => [
				messageStart(),
				...thinkingBlock(0, "Search first.", "sig-1"),
				...toolUseBlock(1, "srvtoolu_1", serverName, JSON.stringify(serverInput), { type: "server_tool_use" }),
				...wholeBlock(2, resultBlock),
				...thinkingBlock(3, "Read the file.", "sig-2"),
				...textBlock(4, "I found it."),
				...toolUseBlock(5, "tool_1", toolName, '{"path":"notes.txt"}'),
				...messageEnd("tool_use"),
			]);

			const { result } = await run();
			const replay = convertAnthropicMessages(
				[
					context.messages[0],
					structuredCloneJSON(result),
					{
						role: "toolResult",
						toolCallId: "tool_1",
						toolName,
						content: [{ type: "text", text: "notes" }],
						isError: false,
						timestamp: 2,
					},
				],
				model,
				false,
			);

			expect(replay.find(message => message.role === "assistant")?.content).toEqual([
				{ type: "thinking", thinking: "Search first.", signature: "sig-1" },
				{ type: "server_tool_use", id: "srvtoolu_1", name: serverName, input: serverInput },
				resultBlock,
				{ type: "thinking", thinking: "Read the file.", signature: "sig-2" },
				{ type: "text", text: "I found it." },
				{ type: "tool_use", id: "tool_1", name: toolName, input: { path: "notes.txt" } },
			]);
			expect(replay.at(-1)?.content).toEqual([
				{ type: "tool_result", tool_use_id: "tool_1", content: "notes", is_error: false },
			]);
		},
	);

	it("does not persist a code-execution call without its unsupported result block", async () => {
		stubCreate(() => [
			messageStart(),
			...toolUseBlock(0, "srvtoolu_code", "bash_code_execution", '{"command":"printf ok"}', {
				type: "server_tool_use",
			}),
			...wholeBlock(1, {
				type: "bash_code_execution_tool_result",
				tool_use_id: "srvtoolu_code",
				content: { type: "bash_code_execution_result", stdout: "ok", stderr: "", return_code: 0, content: [] },
			}),
			...textBlock(2, "done"),
			...messageEnd(),
		]);

		const { result } = await run();

		expect(contentOf(result)).toEqual([{ type: "text", text: "done" }]);
	});

	it("does not send context_management through injected clients", async () => {
		const { client, calls } = fakeClient(() => textEvents("done"));

		await run({ client, thinkingEnabled: true });

		expect(calls[0]?.params.thinking).toMatchObject({ type: "enabled" });
		expect(calls[0]?.params.context_management).toBeUndefined();
	});

	const signedThinking = "\nCheck logs before accepting container health.\n";
	it.each([
		// The unwrapped block carries no signature. On same-model replay to signature-enforcing
		// Anthropic an unsigned thinking block is dropped entirely (a "" signature 400s; demotion to
		// text trips the reasoning_extraction classifier), so the assistant turn falls away.
		[
			"unwraps literal thinking tags and drops the unsigned block on replay",
			`<thinking>\n<thinking>${signedThinking}</thinking></thinking>`,
			[{ type: "thinking", thinking: signedThinking.trim(), duration: expect.any(Number) }],
			[],
		],
		[
			"preserves signed thinking bytes when no literal thinking envelope is present",
			signedThinking,
			[
				{
					type: "thinking",
					thinking: signedThinking,
					thinkingSignature: "sig_thinking",
					duration: expect.any(Number),
				},
			],
			// The measured duration stays home: the replayed wire block is exactly what Anthropic signed.
			[[{ type: "thinking", thinking: signedThinking, signature: "sig_thinking" }]],
		],
	])("%s", async (_case, streamed, content, replayedAssistants) => {
		stubCreate(() => [messageStart(), ...thinkingBlock(0, streamed, "sig_thinking"), ...messageEnd()]);

		const { result, count } = await run();
		const replay = convertAnthropicMessages(
			[
				{ role: "user", content: "Say hi", timestamp: 1 },
				result,
				{ role: "user", content: "follow up", timestamp: 2 },
			],
			model,
			false,
		);

		expect([count("thinking_start"), count("thinking_end")]).toEqual([1, 1]);
		expect(result.stopReason).toBe("stop");
		expect(contentOf(result)).toEqual(content);
		const assistantContents: unknown[] = replay
			.filter(param => param.role === "assistant")
			.map(param => param.content);
		expect(assistantContents).toEqual(replayedAssistants);
	});

	it("retries malformed envelopes before content starts without duplicating streamed text events", async () => {
		const bodies = stubCreate(attempt =>
			attempt === 1
				? [{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }]
				: textEvents("recovered"),
		);
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);

		const { result, count } = await run();

		expect(bodies).toHaveLength(2);
		expect([count("text_start"), count("text_delta"), count("text_end"), count("done")]).toEqual([1, 1, 1, 1]);
		expect(contentOf(result)).toEqual([{ type: "text", text: "recovered" }]);
	});

	describe("strict tool fallback", () => {
		const toolContext: Context = {
			...context,
			tools: [{ name: "edit", description: "Edit a value", strict: true, parameters: queryObjectSchema }],
		};

		it.each([
			[
				"an Anthropic compiled grammar that is too large",
				httpError(
					400,
					'400 {"type":"error","error":{"type":"invalid_request_error","message":"The compiled grammar is too large, which would cause performance issues. Simplify your tool schemas or reduce the number of strict tools."},"request_id":"req_test"}',
				),
			],
			[
				"unsupported structured outputs",
				httpError(400, '400 {"error":{"code":"BadRequest","message":"structured_outputs not supported"}}'),
			],
			[
				"an unsupported strict field",
				httpError(
					400,
					'400 {"error":{"message":"{\\"message\\":\\"tools.2.custom.strict: Extra inputs are not permitted\\"}"}}',
				),
			],
			[
				"a strict tool schema a translating gateway forwarded to an OpenAI upstream",
				httpError(
					400,
					"400 {\"error\":{\"message\":\"Invalid schema for function 'bash': In context=(), 'required' is required to be supplied and to be an array including every key in properties. Missing 'timeout'.\"}}",
				),
			],
			["a Vertex org-policy denial of structured outputs", vertexStructuredOutputsDenied()],
		])(
			"retries without strict tools and keeps them disabled when the endpoint rejects %s",
			async (_case, rejection) => {
				const providerSessionState = new Map<string, ProviderSessionState>();
				const bodies = stubCreate(attempt =>
					attempt === 1 ? rejection : textEvents(attempt === 2 ? "recovered" : "later"),
				);

				const first = await run({ providerSessionState }, model, toolContext);
				expect(first.result.errorMessage).toBeUndefined();
				expect(contentOf(first.result)).toEqual([{ type: "text", text: "recovered" }]);
				expect([first.count("done"), first.count("error")]).toEqual([1, 0]);
				expect(anthropicStrictToolsDisabled(providerSessionState)).toBe(true);

				const next = await run({ providerSessionState }, model, toolContext);
				expect(contentOf(next.result)).toEqual([{ type: "text", text: "later" }]);
				expect(strictFlags(bodies)).toEqual([[true], [false], [false]]);
			},
		);

		it("does not disable strict tools for unrelated invalid request errors", async () => {
			const providerSessionState = new Map<string, ProviderSessionState>();
			const bodies = stubCreate(() => otherInvalidRequest());

			const { result, count } = await run({ providerSessionState }, model, toolContext);

			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("Some other validation error");
			expect([count("error"), count("done")]).toEqual([1, 0]);
			expect(strictFlags(bodies)).toEqual([[true]]);
			expect(anthropicStrictToolsDisabled(providerSessionState)).toBe(false);
		});

		it("flags only the Vertex org-policy denial of structured_outputs as a strict-tools rejection", () => {
			expect(AIError.isGrammarError(vertexStructuredOutputsDenied())).toBe(true);
			// Another partner feature denied by the same org policy says nothing about `strict`.
			expect(AIError.isGrammarError(vertexStructuredOutputsDenied("web_search"))).toBe(false);
			// Both words present but not as the denied feature.
			expect(
				AIError.isGrammarError(
					httpError(
						400,
						"400 INVALID_ARGUMENT: disallowed characters in tool name; structured_outputs beta header is malformed.",
					),
				),
			).toBe(false);
			expect(AIError.isGrammarError(otherInvalidRequest())).toBe(false);
		});
	});

	it.each([
		["truncated", '{"city":"Par'],
		["unparseable", '{"city": Par'],
	])("finalizes a tool call with %s argument JSON as a non-executable parse error", async (_case, json) => {
		const bodies = stubCreate(() => [
			messageStart(),
			...toolUseBlock(0, "tool_broken", "lookup_weather", json),
			...messageEnd(),
		]);

		const { result, count } = await run();

		expect(bodies).toHaveLength(1);
		expect([count("toolcall_start"), count("toolcall_delta"), count("toolcall_end")]).toEqual([1, 1, 1]);
		expect([count("done"), count("error")]).toEqual([1, 0]);
		expect(result.stopReason).toBe("stop");
		const toolCall = result.content[0];
		if (toolCall?.type !== "toolCall") throw new Error("Expected toolCall content in degraded payload");
		// Keep the turn non-fatal, but never execute the auto-closed preview.
		expect(toolCall.arguments).toEqual({ __parseError: expect.any(String), __rawJson: json });
		expect(() =>
			validateToolArguments({ name: "lookup_weather", description: "", parameters: cityObjectSchema }, toolCall),
		).toThrow("Tool call arguments are not valid JSON");
		expect(toolCall).not.toHaveProperty("partialJson");
	});

	it("finalizes a tool call left open by a spliced reconnect instead of erroring", async () => {
		// The tool call drops before any argument bytes or content_block_stop; a transparent
		// reconnect splices a fresh envelope that supplies the terminal stop.
		stubCreate(() => [
			messageStart("msg_tool_truncated"),
			...toolUseBlock(0, "tool_truncated", "lookup_weather", "", { close: false }),
			messageStart("msg_reconnect"),
			...messageEnd(),
		]);

		const { result, count } = await run();

		expect([count("toolcall_start"), count("toolcall_end"), count("done"), count("error")]).toEqual([1, 1, 1, 0]);
		expect(result.stopReason).toBe("stop");
		expect(contentOf(result)).toEqual([
			{ type: "toolCall", id: "tool_truncated", name: "lookup_weather", arguments: {} },
		]);
	});

	const [startEvent, textStartEvent, , , deltaEvent] = textEvents("unused");
	it.each([
		[
			"skips unknown event types",
			rawSse([sseFrame({ type: "anthropic_internal_trace", trace_id: "trace_123" }), ...textFrames("hello")]),
			"hello",
		],
		["finishes on message_stop when the connection stays open", rawSse(textFrames("complete"), true), "complete"],
		[
			"degrades to best-effort content when closed before message_stop",
			rawSse(withoutMessageStop(textFrames("partial"))),
			"partial",
		],
		[
			// The unparseable delta is dropped; the surrounding text block streams empty.
			"skips malformed event frames",
			rawSse([
				sseFrame(startEvent),
				sseFrame(textStartEvent),
				'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"line\\qbreak"}}\n\n',
				sseFrame({ type: "content_block_stop", index: 0 }),
				sseFrame(deltaEvent),
				sseFrame({ type: "message_stop" }),
			]),
			"",
		],
	])("raw SSE parsing %s", async (_case, request, text) => {
		stubCreate(() => request);

		const { result, count } = await run({ signal: AbortSignal.timeout(500) });

		expect([count("done"), count("error")]).toEqual([1, 0]);
		expect(result.stopReason).toBe("stop");
		expect(contentOf(result)).toEqual([{ type: "text", text }]);
	});

	const rateLimitMessage = "Number of request tokens has exceeded your per-minute rate limit";
	const prefixes = {
		// Nothing streamed: the frame is the provider declining the request.
		none: { frames: [], content: [] },
		messageStart: { frames: [sseFrame(startEvent)], content: [] },
		open: {
			frames: openMessageFrames("Here is the first half"),
			content: [{ type: "text", text: "Here is the first half" }],
		},
		// `message_delta` with a stop_reason already ended the turn; only message_stop is missing.
		afterStopReason: {
			frames: withoutMessageStop(textFrames("complete answer")),
			content: [{ type: "text", text: "complete answer" }],
		},
	};
	const truncated = (fields: string) => ["error frame received before message_stop", fields];
	const overloaded = { type: "overloaded_error", message: "Overloaded" };
	const rateLimited = { type: "rate_limit_error", message: rateLimitMessage };
	// [prefix, error frame, truncation message parts (else the exact provider message), errorStatus, attempts, retriable]
	it.each<
		[
			keyof typeof prefixes,
			{ type: string; message: string; code?: string },
			string[] | undefined,
			number | undefined,
			number,
			boolean,
		]
	>([
		// A gateway cutting the upstream stream substitutes an in-band error after the message
		// started: stream health, so the turn stays continuable without replaying committed text.
		[
			"open",
			{
				type: "server_error",
				code: "upstream_stream_truncated",
				message: "upstream stream truncated (no completion event)",
			},
			truncated("type=server_error code=upstream_stream_truncated"),
			undefined,
			1,
			true,
		],
		["open", overloaded, truncated("type=overloaded_error"), undefined, 1, true],
		// A rate limit is the provider refusing the request, not a dropped wire: the caller sees the 429.
		["open", rateLimited, undefined, 429, 1, true],
		// A documented rejection keeps its terminal verdict even inside an open envelope.
		[
			"messageStart",
			{ type: "invalid_request_error", message: "prompt is too long: 210000 tokens > 200000 maximum" },
			undefined,
			undefined,
			1,
			false,
		],
		["messageStart", { type: "authentication_error", message: "invalid x-api-key" }, undefined, undefined, 1, false],
		[
			"messageStart",
			{ type: "billing_error", message: "Your credit balance is too low to access the Anthropic API" },
			undefined,
			undefined,
			1,
			false,
		],
		[
			"messageStart",
			{ type: "permission_error", message: "You don't have permission to use this model" },
			undefined,
			undefined,
			1,
			false,
		],
		// Not a truncation: continuing a completed turn would duplicate an answer that already ended.
		[
			"afterStopReason",
			{ type: "server_error", message: "An unexpected error occurred" },
			undefined,
			undefined,
			1,
			true,
		],
		["none", { type: "api_error", message: "invalid response" }, undefined, undefined, 1, false],
		// Streamed rate limits/overloads carry the HTTP status of the same refusal.
		["none", rateLimited, undefined, 429, 11, true],
		["none", overloaded, undefined, 529, 11, true],
	])(
		"classifies an in-band error frame after the %s prefix: %j",
		async (prefix, error, truncationParts, status, attempts, retriable) => {
			const { frames, content } = prefixes[prefix];
			const bodies = stubCreate(() => rawSse([...frames, sseFrame({ type: "error", error })]));

			const { result, count } = await run({ providerRetryWait: async () => {} });

			expect(bodies).toHaveLength(attempts);
			expect([count("done"), count("error")]).toEqual([0, 1]);
			expect(result.stopReason).toBe("error");
			const errorMessage = result.errorMessage ?? "";
			if (truncationParts) for (const part of truncationParts) expect(errorMessage).toContain(part);
			else expect(errorMessage).toBe(`Anthropic stream error (${error.type}): ${error.message}`);
			expect(AIError.isStreamEnvelopeErrorText(errorMessage)).toBe(Boolean(truncationParts));
			expect(AIError.isStreamEnvelopeTruncationText(errorMessage)).toBe(Boolean(truncationParts));
			expect(result.errorStatus).toBe(status);
			expect(AIError.retriable(AIError.classifyMessage(result))).toBe(retriable);
			expect(contentOf(result)).toEqual(content);
		},
	);

	it.each([
		// An `error` frame with no data line: nothing in it to quote.
		[
			"an error frame without a payload",
			() => rawSse(["event: error\n\n"]),
			"Anthropic stream error frame without a payload",
		],
		// A rejection whose error has an empty message but keeps its status and type.
		[
			"a rejection with an empty message",
			() => new AIError.ProviderHttpError("", 403, { code: "permission_error" }),
			"anthropic request failed: HTTP 403, permission_error",
		],
	] as const)("names the cause of %s", async (_label, reply, expected) => {
		stubCreate(() => reply());

		const { result } = await run({ providerRetryWait: async () => {} });

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe(expected);
	});

	it("resends an in-band rate limit that follows a content block showing nothing", async () => {
		// Any content block start, an ignored one included, marks the first token,
		// which ends the resend of an HTTP refusal. An ignored block shows the caller
		// nothing, so a rate limit after it is as safe to resend as one before any
		// block; without the resend the caller gets an empty failed turn.
		const bodies = stubCreate(attempt =>
			rawSse(
				attempt === 1
					? [
							sseFrame(startEvent),
							sseFrame({ type: "content_block_start", index: 0, content_block: { type: "future_block" } }),
							sseFrame({ type: "error", error: rateLimited }),
						]
					: textFrames("recovered"),
			),
		);

		const { result, count } = await run({ providerRetryWait: async () => {} });

		expect(bodies).toHaveLength(2);
		expect(count("error")).toBe(0);
		expect(count("done")).toBe(1);
		expect(result.stopReason).toBe("stop");
		expect(contentOf(result)).toEqual([{ type: "text", text: "recovered" }]);
	});

	// A rate limit after a block that showed nothing, once `message_start` reported 30 input tokens.
	const refusedStart = {
		type: "message_start",
		message: { id: "msg_refused", usage: { input_tokens: 30, output_tokens: 0 } },
	};
	const refusedAttempt = [
		sseFrame(refusedStart),
		sseFrame({ type: "content_block_start", index: 0, content_block: { type: "future_block" } }),
		sseFrame({ type: "error", error: rateLimited }),
	];

	it("reports the attempt that a resent rate limit after a content block showing nothing discards", async () => {
		// `message_start` reported the refused attempt's input tokens, which the
		// provider may bill. The resend replaces that attempt: unreported, its
		// tokens and cost never reach the caller's usage journal.
		const bodies = stubCreate(attempt => rawSse(attempt === 1 ? refusedAttempt : textFrames("recovered")));
		const discarded: Array<{ reason: string; message: AssistantMessage }> = [];

		const { result } = await run({
			providerRetryWait: async () => {},
			onDiscardedAttempt: (message, reason) => void discarded.push({ reason, message }),
		});

		expect(bodies).toHaveLength(2);
		expect(result.stopReason).toBe("stop");
		expect(discarded).toHaveLength(1);
		expect(discarded[0]?.reason).toBe("provider-error");
		expect(discarded[0]?.message).toMatchObject({
			stopReason: "error",
			errorMessage: `Anthropic stream error (rate_limit_error): ${rateLimitMessage}`,
			usage: { input: 30, output: 0, totalTokens: 30 },
		});
		expect(result.usage).toMatchObject({ input: 12, output: 4, totalTokens: 16 });
	});

	it("ends a turn aborted while waiting to resend a refused attempt, keeping the attempt's usage", async () => {
		// A retry wait can return after the caller aborted, and then nothing replaces
		// the refused attempt. Treated as a resend, the attempt is reported as
		// discarded and cleared from the aborted turn, so the turn loses its tokens.
		const controller = new AbortController();
		const bodies = stubCreate(attempt => rawSse(attempt === 1 ? refusedAttempt : textFrames("recovered")));
		const discarded: AssistantMessage[] = [];

		const { result } = await run({
			signal: controller.signal,
			providerRetryWait: async () => controller.abort(),
			onDiscardedAttempt: message => void discarded.push(message),
		});

		expect(bodies).toHaveLength(1);
		expect(discarded).toEqual([]);
		expect(result.stopReason).toBe("aborted");
		expect(result.usage).toMatchObject({ input: 30, totalTokens: 30 });
	});

	it("does not resend a request whose gateway web search already ran", async () => {
		// The Umans gateway runs `web_search` itself and streams the call and its
		// result as blocks the turn leaves out. They show the caller nothing, but the
		// search ran: a resend after a rate limit or a cut stream runs and bills it
		// again, up to the provider retry budget.
		const searched = [
			messageStart(),
			...wholeBlock(0, { type: "server_tool_use", id: "srv_1", name: "web_search", input: { query: "5+54" } }),
			...wholeBlock(1, { type: "web_search_tool_result", tool_use_id: "srv_1", content: [] }),
		].map(sseFrame);
		for (const ending of [
			[sseFrame({ type: "error", error: { type: "rate_limit_error", message: "Rate limited" } })],
			// The stream ends before `message_stop`.
			[],
		]) {
			const bodies = stubCreate(attempt =>
				rawSse(attempt === 1 ? [...searched, ...ending] : textFrames("recovered")),
			);

			const { result } = await run(
				{ headers: { "X-Umans-Websearch-Provider": "exa" }, providerRetryWait: async () => {} },
				umansModel,
			);

			expect(bodies).toHaveLength(1);
			expect(result.stopReason).toBe("error");
		}
	});

	it("does not resend a request whose server tool ran, even when the turn cannot keep its blocks", async () => {
		// The turn keeps only web-search and tool-search server-tool blocks. A code
		// execution's call and result stay out of it and show the caller nothing, but
		// the command ran: a resend after a rate limit or a cut stream runs it again,
		// up to the provider retry budget.
		const codeCall = toolUseBlock(0, "srvtoolu_code", "bash_code_execution", '{"command":"printf ok"}', {
			type: "server_tool_use",
		});
		const codeResult = wholeBlock(1, {
			type: "bash_code_execution_tool_result",
			tool_use_id: "srvtoolu_code",
			content: { type: "bash_code_execution_result", stdout: "ok", stderr: "", return_code: 0, content: [] },
		});
		const mcpCall = wholeBlock(0, {
			type: "mcp_tool_use",
			id: "mcptoolu_1",
			name: "echo",
			server_name: "s",
			input: {},
		});
		const rateLimit = { type: "error", error: { type: "rate_limit_error", message: "Rate limited" } };
		for (const events of [
			[messageStart(), ...codeCall, rateLimit],
			[messageStart(), ...mcpCall, rateLimit],
			// The stream ends before `message_stop`.
			[messageStart(), ...codeCall, ...codeResult],
		]) {
			const bodies = stubCreate(attempt => rawSse(attempt === 1 ? events.map(sseFrame) : textFrames("recovered")));

			const { result } = await run({ providerRetryWait: async () => {} });

			expect(bodies).toHaveLength(1);
			expect(result.stopReason).toBe("error");
		}
	});

	it("reads the retry headers of the 200 response that streamed a rate limit", async () => {
		// An in-band rate limit arrives in a 200 response whose headers carry the
		// server's wait (`retry-after-ms`) and retry verdict (`x-should-retry`), as an
		// HTTP 429's do. Dropped, the resend fires before the window clears, and a
		// refusal the server marked final is sent again ten times.
		const rateLimitFrame = sseFrame({ type: "error", error: rateLimited });

		// The stated wait paces the resend.
		const paced = stubCreate(attempt =>
			attempt === 1
				? rawSse([rateLimitFrame], false, { "retry-after-ms": "4321" })
				: rawSse(textFrames("recovered")),
		);
		const waits: number[] = [];
		const { result: recovered } = await run({ providerRetryWait: async delayMs => void waits.push(delayMs) });

		expect(recovered.stopReason).toBe("stop");
		expect(paced).toHaveLength(2);
		expect(waits).toEqual([4321]);

		// `x-should-retry: false` surfaces the 429 at once, carrying the stated wait
		// for the caller's own retry.
		const vetoed = stubCreate(() =>
			rawSse([rateLimitFrame], false, { "retry-after-ms": "4321", "x-should-retry": "false" }),
		);
		const { result: refused } = await run({ providerRetryWait: async () => {} });

		expect(vetoed).toHaveLength(1);
		expect(refused.stopReason).toBe("error");
		expect(refused.errorStatus).toBe(429);
		expect(refused.errorMessage).toBe(
			`Anthropic stream error (rate_limit_error): ${rateLimitMessage} retry-after-ms=4321`,
		);
	});

	it("keeps the 529 and its retry headers for an overload inside the message before any output", async () => {
		// An overload frame after `message_start` ends a message that showed the
		// caller nothing, so it is the same refusal as an HTTP 529: the resend waits
		// the 200 response's `retry-after-ms`, and a wait over the cap surfaces the
		// 529 at once. As a stream cut without the headers, it waited the generic
		// backoff and was resent past the cap.
		const opened = sseFrame(startEvent);
		const ignoredBlock = sseFrame({ type: "content_block_start", index: 0, content_block: { type: "future_block" } });
		const overloadFrame = sseFrame({ type: "error", error: overloaded });
		const retryAfter = { "retry-after-ms": "4321" };
		for (const preamble of [[opened], [opened, ignoredBlock]]) {
			const bodies = stubCreate(attempt =>
				attempt === 1 ? rawSse([...preamble, overloadFrame], false, retryAfter) : rawSse(textFrames("recovered")),
			);
			const waits: number[] = [];
			const { result } = await run({ providerRetryWait: async delayMs => void waits.push(delayMs) });

			expect(result.stopReason).toBe("stop");
			expect(bodies).toHaveLength(2);
			expect(waits).toEqual([4321]);
		}

		const overCap = stubCreate(() => rawSse([opened, overloadFrame], false, retryAfter));
		const { result: refused } = await run({ maxRetryDelayMs: 1_000, providerRetryWait: async () => {} });

		expect(overCap).toHaveLength(1);
		expect(refused.stopReason).toBe("error");
		expect(refused.errorStatus).toBe(529);
		expect(refused.errorMessage).toBe("Anthropic stream error (overloaded_error): Overloaded retry-after-ms=4321");
	});

	it("reports an overload after committed text as a stream truncation, even when marked `x-should-retry: false`", async () => {
		// Turn recovery continues a stream truncation from the text the caller
		// already shows; a 529 ends the turn. `x-should-retry: false` refuses a
		// resend of the request, which never happens after committed text, so it
		// must not turn the cut stream into a 529.
		const frames = [...openMessageFrames("Here is the first half"), sseFrame({ type: "error", error: overloaded })];
		const bodies = stubCreate(() => rawSse(frames, false, { "x-should-retry": "false" }));

		const { result } = await run({ providerRetryWait: async () => {} });

		expect(bodies).toHaveLength(1);
		expect(result.stopReason).toBe("error");
		const errorMessage = result.errorMessage ?? "";
		expect(errorMessage).toContain("error frame received before message_stop (type=overloaded_error): Overloaded");
		expect(AIError.isStreamEnvelopeTruncationText(errorMessage)).toBe(true);
		expect(AIError.retriable(AIError.classifyMessage(result))).toBe(true);
		expect(contentOf(result)).toEqual([{ type: "text", text: "Here is the first half" }]);
	});

	it("retries a stream cut before any stop_reason when no content streamed", async () => {
		// Only message_start arrived. (Any content_block_start already marks the stream replay-unsafe.)
		const bodies = stubCreate(attempt => (attempt === 1 ? [messageStart()] : textEvents("recovered")));

		const { result, count } = await run({ providerRetryWait: async () => {} });

		expect(bodies).toHaveLength(2);
		expect([count("done"), count("error")]).toEqual([1, 0]);
		expect(contentOf(result)).toEqual([{ type: "text", text: "recovered" }]);
	});

	it("does not keep an earlier attempt's request id when the retry fails before its stream opens", async () => {
		// The first attempt opens a stream (request id `req_mock`) that dies before any content.
		const bodies = stubCreate(attempt => (attempt === 1 ? [messageStart()] : otherInvalidRequest()));

		const { result } = await run({ providerRetryWait: async () => {} });

		expect(bodies).toHaveLength(2);
		expect(result.stopReason).toBe("error");
		expect(result.requestId).toBeUndefined();
	});

	it("fails the turn instead of finalizing a clean stop when the stream dies mid-generation", async () => {
		// Streamed text is replay-unsafe, so no transparent retry; never a silent "stop".
		const bodies = stubCreate(() => textEvents("partial").slice(0, 3));

		const { result, count } = await run({ providerRetryWait: async () => {} });

		expect(bodies).toHaveLength(1);
		expect([count("done"), count("error")]).toEqual([0, 1]);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("message_stop");
	});

	it("fails a truncated turn with mixed closed and half-streamed tool calls, keeping the closed call", async () => {
		// The turn must error (never finalize the half-streamed sibling into an executable call); the
		// closed call stays so the agent loop's `retainCompletedToolCalls` salvage can run it.
		stubCreate(() => [
			messageStart(),
			...toolUseBlock(0, "tool_closed", "lookup_weather", '{"city":"Paris"}'),
			...toolUseBlock(1, "tool_open", "lookup_weather", '{"city":"Ber', { close: false }),
		]);

		const { result, events, count } = await run({ providerRetryWait: async () => {} });

		expect([count("done"), count("error")]).toEqual([0, 1]);
		expect(result.errorMessage).toContain("message_stop");
		expect(result.content.some(block => block.type === "toolCall" && block.id === "tool_closed")).toBe(true);
		const endedIds = events.flatMap(event => (event.type === "toolcall_end" ? [event.toolCall.id] : []));
		expect(endedIds).toEqual(["tool_closed"]);
	});

	it("surfaces a refusal fallback message when stop_details is null", async () => {
		stubCreate(() => [messageStart(), ...messageEnd("refusal", { stop_sequence: null, stop_details: null })]);

		const { result, count } = await run();

		expect(result.stopReason).toBe("error");
		expect(result.stopDetails).toEqual({ type: "refusal" });
		expect(result.errorMessage).toContain("Refusal (no details provided)");
		expect(result.errorMessage).not.toContain("An unknown error occurred");
		// Support asks for the request id of a refused request.
		expect(result.requestId).toBe("req_mock");
		expect([count("error"), count("done")]).toEqual([1, 0]);
	});

	it("emits per-tool eager_input_streaming only when Anthropic compat allows it", async () => {
		const toolContext: Context = {
			...context,
			tools: [{ name: "lookup_weather", description: "Lookup weather", parameters: cityObjectSchema }],
		};
		const bodies = stubCreate(() => textEvents("ok"));

		await run({}, model, toolContext);
		await run({}, withCompat({ supportsEagerToolInputStreaming: false }), toolContext);

		const [eagerTool, disabledTool] = bodies.map(body => (body.tools as Array<Record<string, unknown>>)[0]);
		expect(eagerTool?.eager_input_streaming).toBe(true);
		expect(disabledTool).not.toHaveProperty("eager_input_streaming");
	});

	it.each([
		["long retention on the canonical API", model, "long", undefined, { type: "ephemeral", ttl: "1h" }],
		[
			"long retention without long-cache compat",
			withCompat({ supportsLongCacheRetention: false }),
			"long",
			undefined,
			{ type: "ephemeral" },
		],
		[
			"long retention on a proxy base URL",
			withCompat({}, { baseUrl: "https://proxy.example.com/anthropic" }),
			"long",
			undefined,
			{ type: "ephemeral" },
		],
		["default retention", model, undefined, undefined, { type: "ephemeral" }],
		["PI_CACHE_RETENTION=long", model, undefined, "long", { type: "ephemeral", ttl: "1h" }],
	] as const)("sets the cache TTL for %s", async (_case, testModel, cacheRetention, envRetention, cacheControl) => {
		const bodies = stubCreate(() => textEvents("ok"));

		await withEnv({ PI_CACHE_RETENTION: envRetention }, async () => {
			await run({ cacheRetention }, testModel);
		});

		expect(bodies[0]?.messages).toEqual([
			{ role: "user", content: [expect.objectContaining({ cache_control: cacheControl })] },
		]);
	});

	it("captures fallback_credit_token into fallbackCreditHandle on refusal", async () => {
		stubCreate(() => [
			messageStart(),
			...textBlock(0, "Partial thoughts"),
			...messageEnd("refusal", {
				stop_sequence: null,
				stop_details: {
					type: "refusal",
					category: "cyber",
					explanation: "Declined",
					fallback_credit_token: "fct_test_123",
					fallback_has_prefill_claim: true,
				},
			}),
		]);

		const { result } = await run();

		expect(result.stopReason).toBe("error");
		expect(result.stopDetails).toMatchObject({
			fallback_credit_token: "fct_test_123",
			fallback_has_prefill_claim: true,
		});
		expect(result.fallbackCreditHandle).toMatchObject({
			token: "fct_test_123",
			prefillClaim: true,
			params: expect.any(Object),
		});
		expect(result.fallbackCreditHandle?.expiresAt).toBeGreaterThan(Date.now());
	});

	describe("demoted cross-model reasoning", () => {
		// Gemini's reasoning crosses APIs and Kimi's signature cannot verify on official Anthropic,
		// so both replay as text. Opus signed its own turn here: its unsigned block is the turn's own.
		const assistant = (
			api: AssistantMessage["api"],
			provider: string,
			id: string,
			content: AssistantMessage["content"],
		): AssistantMessage => ({
			role: "assistant",
			content,
			api,
			provider,
			model: id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 0,
		});
		const reasoningContext: Context = {
			messages: [
				{ role: "user", content: "Plan the migration", timestamp: 0 },
				assistant("google-generative-ai", "google", "gemini-3-pro-preview", [
					{ type: "thinking", thinking: "gemini private plan" },
					{ type: "text", text: "Gemini answer" },
				]),
				{ role: "user", content: "Refine it", timestamp: 0 },
				assistant("anthropic-messages", "kimi-code", "k3", [
					{ type: "thinking", thinking: "kimi private plan", thinkingSignature: "kimi-signature" },
					{ type: "text", text: "Kimi answer" },
				]),
				{ role: "user", content: "Check it", timestamp: 0 },
				assistant("anthropic-messages", "anthropic", "claude-opus-4-5", [
					{ type: "thinking", thinking: "opus signed plan", thinkingSignature: "sig_opus" },
					{ type: "thinking", thinking: "opus unsigned note" },
					{ type: "text", text: "Opus answer" },
				]),
				{ role: "user", content: "Ship it", timestamp: 0 },
			],
		};
		/** A client that refuses every request (as `reasoning_extraction` by default). */
		const refusingClient = (
			stopDetails: Record<string, unknown> = { category: "reasoning_extraction", explanation: null },
		) =>
			fakeClient(() => [
				messageStart(),
				...thinkingBlock(0, "Considering the plan"),
				...messageEnd("refusal", { stop_sequence: null, stop_details: { type: "refusal", ...stopDetails } }),
			]);
		const sentBody = (calls: { params: unknown }[]) => {
			expect(calls).toHaveLength(1);
			return JSON.stringify(calls[0]?.params);
		};

		it("reports the other models' reasoning a refused request replayed as text", async () => {
			const { client, calls } = refusingClient();
			const result = await streamAnthropic(model, reasoningContext, { client }).result();

			const sent = sentBody(calls);
			for (const reasoning of ["gemini private plan", "kimi private plan", "opus unsigned note"]) {
				expect(sent).toContain(reasoning);
			}
			expect(result.errorMessage).toBe("Refusal (reasoning_extraction)");
			expect(result.demotedReasoningBlocks).toBe(2);
		});

		it("leaves other models' reasoning out under omitDemotedReasoning and keeps a turn's own", async () => {
			const { client, calls } = refusingClient();
			const result = await streamAnthropic(model, reasoningContext, { client, omitDemotedReasoning: true }).result();

			const sent = sentBody(calls);
			expect(sent).not.toContain("gemini private plan");
			expect(sent).not.toContain("kimi private plan");
			for (const kept of ["Gemini answer", "Kimi answer", "opus signed plan", "opus unsigned note"]) {
				expect(sent).toContain(kept);
			}
			expect(result.stopReason).toBe("error");
			expect(result.demotedReasoningBlocks).toBeUndefined();
		});

		it("counts and omits reasoning a Codex model wrote as <think> text", async () => {
			// Official Codex streams are not healed, so a GPT turn that wrote its reasoning
			// inline is stored as one text block.
			const thinkTextContext: Context = {
				messages: [
					{ role: "user", content: "Plan the migration", timestamp: 0 },
					assistant("openai-codex-responses", "openai-codex", "gpt-5.5", [
						{ type: "text", text: "<think>\ncodex inline plan\n</think>\n\nCodex answer" },
					]),
					{ role: "user", content: "Ship it", timestamp: 0 },
				],
			};

			const sent = refusingClient();
			const refused = await streamAnthropic(model, thinkTextContext, { client: sent.client }).result();
			expect(sentBody(sent.calls)).toContain("codex inline plan");
			expect(refused.demotedReasoningBlocks).toBe(1);

			const omitted = refusingClient();
			await streamAnthropic(model, thinkTextContext, {
				client: omitted.client,
				omitDemotedReasoning: true,
			}).result();
			const body = sentBody(omitted.calls);
			expect(body).not.toContain("codex inline plan");
			expect(body).not.toContain("<think>");
			expect(body).toContain("Codex answer");
		});

		const thinkTextTurn = (text: string): Context => ({
			messages: [
				{ role: "user", content: "Plan the migration", timestamp: 0 },
				assistant("openai-codex-responses", "openai-codex", "gpt-5.5", [{ type: "text", text }]),
				{ role: "user", content: "Ship it", timestamp: 0 },
			],
		});

		it.each([
			["prose that opens with another tag", "<b>Note</b>: the parser strips <think>...</think> spans."],
			["a leading span left open", "<think>\nplan\n</think>\n<think>\nsecond plan never closed"],
			["a span after the answer began", "<think>\nplan\n</think>\n\nThe parser strips <think>x</think> spans."],
		])("keeps %s as written", async (_, text) => {
			const { client, calls } = refusingClient();
			const result = await streamAnthropic(model, thinkTextTurn(text), {
				client,
				omitDemotedReasoning: true,
			}).result();
			expect(sentBody(calls)).toContain(JSON.stringify(text).slice(1, -1));
			expect(result.demotedReasoningBlocks).toBeUndefined();
		});

		it("leaves <think> text untouched for a non-Claude model on the Anthropic API", async () => {
			const text = "<think>\ncodex inline plan\n</think>\n\nCodex answer";
			const { client, calls } = refusingClient();
			const result = await streamAnthropic(umansModel, thinkTextTurn(text), {
				client,
				omitDemotedReasoning: true,
			}).result();
			expect(sentBody(calls)).toContain(JSON.stringify(text).slice(1, -1));
			expect(result.demotedReasoningBlocks).toBeUndefined();
		});

		it("keeps the refused request's demoted reasoning count through a fallback-credit redemption", async () => {
			const refusing = refusingClient({
				category: "cyber",
				explanation: null,
				fallback_credit_token: "fct_carried",
			});
			const refused = await streamAnthropic(model, reasoningContext, { client: refusing.client }).result();
			expect(refused.fallbackCreditHandle?.demotedReasoningBlocks).toBe(2);

			// The fallback model replays the frozen body, which carries the same reasoning.
			const redeeming = refusingClient();
			const redeemed = await streamAnthropic(fallbackModel, reasoningContext, {
				client: redeeming.client,
				fallbackCreditRedemption: refused.fallbackCreditHandle,
			}).result();

			expect(sentBody(redeeming.calls)).toContain("fct_carried");
			expect(redeemed.errorMessage).toBe("Refusal (reasoning_extraction)");
			expect(redeemed.demotedReasoningBlocks).toBe(2);
		});
	});

	describe("fallback credit redemption", () => {
		it("redeems with the frozen request body and continuation prefill", async () => {
			const bodies = stubCreate(() => textEvents("Resumed seamlessly"));

			const { result } = await run(
				{
					fallbackCreditRedemption: redemption({
						refusedContent: [{ type: "text", text: "Partial before refusal  " }],
					}),
				},
				fallbackModel,
			);

			expect(result.stopReason).toBe("stop");
			expect(bodies[0]).toMatchObject({ model: "claude-opus-4-8", fallback_credit_token: "fct_test" });
			expect(bodies[0]?.messages).toEqual([
				{ role: "user", content: "Hello" },
				{ role: "assistant", content: [{ type: "text", text: "Partial before refusal" }] },
			]);
			expect(contentOf(result)).toEqual([
				{ type: "text", text: "Partial before refusal" },
				{ type: "text", text: "Resumed seamlessly" },
			]);
		});

		it("steps down from the continuation shape to the unchanged body on a 400", async () => {
			const bodies = stubCreate(attempt =>
				attempt === 1 ? httpError(400, "400 continuation prefill not accepted for model") : textEvents("Recovered"),
			);

			const { result } = await run(
				{
					fallbackCreditRedemption: redemption(
						{
							betas: ["fallback-credit-2026-06-01", "server-side-fallback-2026-06-01"],
							refusedContent: [{ type: "text", text: "Refused mid-way" }],
						},
						{ fallbacks: [{ model: "claude-opus-4-8" }] },
					),
				},
				fallbackModel,
			);

			expect(result.stopReason).toBe("stop");
			expect(
				bodies.map(body => [(body.messages as unknown[]).length, body.fallback_credit_token, body.fallbacks]),
			).toEqual([
				[2, "fct_test", undefined],
				[1, "fct_test", undefined],
			]);
		});

		it("drops the credit token and retries a standard request when a 400 names fallback_credit_token", async () => {
			const bodies = stubCreate(attempt =>
				attempt === 1 ? httpError(400, "400 invalid fallback_credit_token expired") : textEvents("Standard"),
			);

			const { result } = await run({ fallbackCreditRedemption: redemption({ prefillClaim: false }) }, fallbackModel);

			expect(result.stopReason).toBe("stop");
			expect(bodies.map(body => body.fallback_credit_token)).toEqual(["fct_test", undefined]);
		});

		it("echoes refused thinking and server tools, and keeps the stored turn opening with the signed thinking", async () => {
			const bodies = stubCreate(() => textEvents("Done"));
			const serverToolUse = {
				type: "server_tool_use",
				id: "stu_123",
				name: "web_search",
				input: { query: "weather" },
			} as const;

			const { result } = await run(
				{
					fallbackCreditRedemption: redemption({
						refusedContent: [
							{ type: "thinking", thinking: "Search first.", thinkingSignature: "sig-refused" },
							{ type: "anthropicServerTool", block: serverToolUse },
							// Unsigned thinking has no continuation wire form.
							{ type: "thinking", thinking: "Unsigned aside." },
							{ type: "text", text: "Based on search: " },
						],
					}),
				},
				fallbackModel,
			);

			const signedThinking = { type: "thinking", thinking: "Search first.", signature: "sig-refused" };
			expect(result.stopReason).toBe("stop");
			expect(bodies[0]?.messages).toEqual([
				expect.anything(),
				{ role: "assistant", content: [signedThinking, serverToolUse, { type: "text", text: "Based on search:" }] },
			]);
			// A later replay (e.g. a tool loop's tool_result request) must open the turn with its
			// thinking block and keep the server tool call.
			const replay = convertAnthropicMessages(
				[context.messages[0], structuredCloneJSON(result)],
				fallbackModel,
				false,
			);
			const replayed = replay.find(message => message.role === "assistant")?.content as unknown[];
			expect(replayed[0]).toEqual(signedThinking);
			expect(replayed).toContainEqual(serverToolUse);
		});

		it("surfaces the error when transient redemption retries run out without stepping down", async () => {
			const bodies = stubCreate(() => httpError(400, "400 redemption temporarily unavailable"));

			const { result } = await run(
				{ fallbackCreditRedemption: redemption({ refusedContent: [{ type: "text", text: "Partial" }] }) },
				fallbackModel,
			);

			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("redemption temporarily unavailable");
			// 1 initial + 2 transient retries, all still in continuation shape.
			expect(bodies.map(body => (body.messages as unknown[]).length)).toEqual([2, 2, 2]);
		});

		it("surfaces the error instead of retrying tokenless when the refused turn executed server tools", async () => {
			const bodies = stubCreate(() => httpError(400, "400 invalid fallback_credit_token rejected"));

			const { result } = await run(
				{
					fallbackCreditRedemption: redemption({
						prefillClaim: false,
						refusedContent: [
							{
								type: "anthropicServerTool",
								block: {
									type: "server_tool_use",
									id: "stu_executed",
									name: "web_search",
									input: { query: "weather" },
								},
							},
						],
					}),
				},
				fallbackModel,
			);

			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("fallback_credit_token");
			expect(bodies).toHaveLength(1);
		});

		it("forfeits the credit token when an in-loop retry rebuilds the request body", async () => {
			const bodies = stubCreate(attempt =>
				attempt === 1
					? httpError(
							400,
							'400 {"type":"error","error":{"type":"invalid_request_error","message":"The compiled grammar is too large"}}',
						)
					: textEvents("Rebuilt"),
			);

			const { result } = await run(
				{
					fallbackCreditRedemption: redemption(
						{ prefillClaim: false, betas: undefined, betaHeader: "fallback-credit-2026-06-01" },
						{ tools: [{ name: "read", input_schema: { type: "object", properties: {} }, strict: true }] },
					),
				},
				fallbackModel,
			);

			expect(result.stopReason).toBe("stop");
			// Stripping strict tools changes `tools`, which must match the refused request exactly,
			// so the retry is a standard request without the token.
			expect(bodies.map(body => body.fallback_credit_token)).toEqual(["fct_test", undefined]);
		});

		it("keeps the redemption shape when a non-400 error mentions 400", async () => {
			const bodies = stubCreate(attempt =>
				attempt === 1 ? httpError(529, "529 overloaded, retry in 400 ms") : textEvents("Retried"),
			);

			await run(
				{
					providerRetryWait: async () => {},
					fallbackCreditRedemption: redemption({ refusedContent: [{ type: "text", text: "Partial" }] }),
				},
				fallbackModel,
			);

			expect(bodies).toHaveLength(2);
			for (const body of bodies) {
				expect((body.messages as unknown[]).length).toBe(2);
				expect(body.fallback_credit_token).toBe("fct_test");
			}
		});

		it("does not add the 06-01 credit beta beside a newer frozen credit beta", async () => {
			let sentBeta: string[] = [];
			stubCreate((_attempt, _params, options) => {
				sentBeta = new Headers(options?.headers).get("anthropic-beta")?.split(",") ?? [];
				return textEvents("OK");
			});

			await run(
				{
					fallbackCreditRedemption: redemption({
						prefillClaim: false,
						betas: undefined,
						betaHeader: "fallback-credit-2026-07-01",
					}),
				},
				fallbackModel,
			);

			expect(sentBeta).toContain("fallback-credit-2026-07-01");
			expect(sentBeta).not.toContain("fallback-credit-2026-06-01");
		});
	});
});
