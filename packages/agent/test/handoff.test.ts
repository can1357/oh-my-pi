import { afterEach, describe, expect, test, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core";
import {
	createCompactionSummaryMessage,
	defaultConvertToLlm,
	generateHandoff,
	generateHandoffFromContext,
	MAX_SUMMARY_TOKENS,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { Effort } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { createAssistantMessage } from "./helpers";

const model = getBundledModel("anthropic", "claude-sonnet-4-5");
const openaiModel = getBundledModel("openai", "gpt-4o-mini");
const reply = (text: string, stopReason: AssistantMessage["stopReason"] = "stop") =>
	createAssistantMessage([{ type: "text", text }], stopReason);
const errorReply = (errorMessage: string): AssistantMessage => ({
	...createAssistantMessage([], "error"),
	errorStatus: 400,
	errorMessage,
});

const probeSchema = type({ note: type("string").optional() });
const probeTool: AgentTool<typeof probeSchema> = {
	name: "handoff_probe",
	label: "Handoff Probe",
	description: "Confirms handoff requests keep live tools available.",
	parameters: probeSchema,
	intent: "omit",
	execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
};

const handoffContext = () => ({
	systemPrompt: ["Live system prompt"],
	tools: [probeTool],
	messages: [{ role: "user" as const, content: "prepare handoff", timestamp: 1 }],
});
const routing = { apiKey: "test-key", sessionId: "sess-1:side:42", promptCacheKey: "sess-1" };

/** A `/v1/messages` request body, as far as these tests read it. */
interface WireRequest {
	system?: unknown;
	tools?: { name: string }[];
	tool_choice?: unknown;
}

/** A streamed Anthropic reply of one content block. */
function sseReply(block: Record<string, unknown>, deltas: unknown[], stopReason = "end_turn"): Response {
	return sseBlocksReply([{ block, deltas }], stopReason);
}

/** A streamed Anthropic reply of `blocks`, in order. */
function sseBlocksReply(
	blocks: { block: Record<string, unknown>; deltas: unknown[] }[],
	stopReason = "end_turn",
): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: "msg_1",
				type: "message",
				role: "assistant",
				content: [],
				model: "claude",
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 10, output_tokens: 0 },
			},
		},
		...blocks.flatMap(({ block, deltas }, index) => [
			{ type: "content_block_start", index, content_block: block },
			...deltas.map(delta => ({ type: "content_block_delta", index, delta })),
			{ type: "content_block_stop", index },
		]),
		{ type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 3 } },
		{ type: "message_stop" },
	];
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const textDelta = (text: string) => [{ type: "text_delta", text }];

/** A fetch for the real adapter that records each request and answers it with `reply` of its 1-based number and body. */
function recordingFetch(reply: (turn: number, body: WireRequest) => Response) {
	const requests: Request[] = [];
	const fetch = async (input: string | URL | Request, init?: RequestInit) => {
		const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
		requests.push(request);
		return reply(requests.length, (await request.clone().json()) as WireRequest);
	};
	return { requests, fetch };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("handoff summary injection", () => {
	// Regression: without handoff-specific framing the successor misreads the
	// document's first-person "Next Steps" as fresh user instructions, or tries
	// to write the handoff again.
	const document = "## Goal\nContinue the resize fix.\n\n## Next Steps\n1. Run the focused test";

	function convertedText(method: string): string {
		const message = createCompactionSummaryMessage(document, 1000, new Date().toISOString(), { method });
		const [converted] = defaultConvertToLlm([message]);
		const block = Array.isArray(converted?.content) ? converted.content[0] : undefined;
		if (block?.type !== "text") throw new Error("Expected a leading text block");
		return block.text;
	}

	test("handoff-method summary is framed as the successor's own prior handoff", () => {
		const text = convertedText("handoff");
		expect(text).toContain("<handoff>");
		expect(text).toContain("prior instance");
		expect(text).toContain("NEVER write another handoff document");
		expect(text).toContain(document);
		expect(text).not.toContain("<summary>");
	});

	test("non-handoff methods keep the generic compaction framing", () => {
		const text = convertedText("remote");
		expect(text).toContain("<summary>");
		expect(text).toContain(document);
		expect(text).not.toContain("<handoff>");
	});
});

describe("handoff helpers", () => {
	test("generates handoff with the live cache prefix, dropping the reply's tool calls", async () => {
		const spy = vi.spyOn(ai, "completeSimple").mockResolvedValue(
			createAssistantMessage([
				{ type: "text", text: "## Goal\nContinue" },
				{ type: "toolCall", id: "call_1", name: "read", arguments: {} },
				{ type: "text", text: "## Next Steps\n1. Run the focused test" },
			]),
		);
		const systemPrompt = ["Live system prompt"];
		const tools: AgentTool[] = [];
		const messages: AgentMessage[] = [{ role: "user", content: "start work", timestamp: 1 }, reply("started")];

		const document = await generateHandoff(messages, model, "test-key", {
			systemPrompt,
			tools,
			customInstructions: "preserve failing test name",
			initiatorOverride: "agent",
			metadata: { session: "handoff-test" },
		});

		expect(document).toBe("## Goal\nContinue\n## Next Steps\n1. Run the focused test");
		expect(spy).toHaveBeenCalledTimes(1);
		const [calledModel, context, options] = spy.mock.calls[0]!;
		expect(calledModel).toBe(model);
		expect(context.systemPrompt).toBe(systemPrompt);
		expect(context.tools).toBe(tools);
		expect(context.messages[0]).toMatchObject({ role: "user", content: "start work" });
		expect(options).toMatchObject({
			apiKey: "test-key",
			reasoning: Effort.High,
			initiatorOverride: "agent",
			metadata: { session: "handoff-test" },
		});
		// No live Anthropic turn sends a `tool_choice`: the handoff asks for `none` as a tool-free turn, which the
		// adapter sends with no `tool_choice` unless the request as sent declares the gateway's own `web_search` while
		// its header is on, an MCP server, or any typed tool (a server tool or a typed client tool).
		expect(options).toMatchObject({ toolChoice: "none", toolFreeTurn: true });
		const prompt = context.messages.at(-1)!;
		expect(prompt).toMatchObject({ role: "user", attribution: "agent" });
		expect((prompt.content as { text: string }[])[0]!.text).toContain("preserve failing test name");
	});

	test("generateHandoffFromContext forwards the context, cache routing and live thinking, as a tool-free turn on Anthropic", async () => {
		const spy = vi.spyOn(ai, "completeSimple").mockResolvedValue(reply("## Goal\nGo"));
		const context = handoffContext();

		const document = await generateHandoffFromContext(context, model, {
			// The live turn's thinking settings key the cached conversation and go out as given; the caller's
			// `toolChoice` is overridden by the handoff contract.
			streamOptions: { ...routing, reasoning: Effort.Low, disableReasoning: false, toolChoice: "auto" },
		});

		expect(document).toBe("## Goal\nGo");
		const [calledModel, calledContext, options] = spy.mock.calls[0]!;
		expect(calledModel).toBe(model);
		expect(calledContext).toBe(context);
		expect(options).toMatchObject({ ...routing, reasoning: Effort.Low, disableReasoning: false });
		expect(options).toMatchObject({ toolChoice: "none", toolFreeTurn: true });
	});

	test("generateHandoffFromContext asks once more with tool_choice none when an Anthropic reply stops for a tool call", async () => {
		const spy = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(
				createAssistantMessage([{ type: "toolCall", id: "call_1", name: "read", arguments: {} }], "toolUse"),
			)
			.mockResolvedValueOnce(reply("## Goal\nRecovered without tools"));
		const context = handoffContext();

		const document = await generateHandoffFromContext(context, model, { streamOptions: routing });

		expect(document).toBe("## Goal\nRecovered without tools");
		expect(spy.mock.calls.map(([, , options]) => [options?.toolChoice, options?.toolFreeTurn])).toEqual([
			["none", true],
			["none", false],
		]);
	});

	/**
	 * The tools and `tool_choice` of the handoff request on the real Anthropic adapter for a Umans model with the gateway's
	 * web search on, for `tools` and a payload hook `rewrite` that changes the tools of that request.
	 */
	async function umansHandoffWire(
		tools: (typeof probeTool)[],
		rewrite: (tools: { name: string }[]) => unknown[] = wireTools => wireTools,
	) {
		const umans = { ...model, provider: "umans", baseUrl: "https://api.code.umans.ai" };
		const { requests, fetch } = recordingFetch(() => sseReply({ type: "text", text: "" }, textDelta("## Goal\nGo")));
		await generateHandoffFromContext({ ...handoffContext(), tools }, umans, {
			streamOptions: {
				apiKey: "test",
				fetch,
				headers: { "X-Umans-Websearch-Provider": "native" },
				onPayload: payload => {
					const body = payload as { tools?: { name: string }[] };
					return { ...body, tools: rewrite(body.tools ?? []) };
				},
			},
		});
		expect(requests).toHaveLength(1);
		const body = (await requests[0]!.json()) as WireRequest;
		return { tools: body.tools?.map(tool => tool.name), toolChoice: body.tool_choice };
	}

	test("generateHandoffFromContext keeps tool_choice none on Anthropic while the provider runs an attached tool", async () => {
		// With its web search header the Umans gateway runs `web_search` itself: only `none` keeps that search from
		// running, since its call never reaches a client that could drop it.
		expect(await umansHandoffWire([{ ...probeTool, name: "web_search" }])).toEqual({
			tools: ["web_search"],
			toolChoice: { type: "none" },
		});
	});

	test("generateHandoffFromContext keeps tool_choice none when its payload hook adds a provider-run tool", async () => {
		// The decision follows the request as sent: a hook that adds the gateway's `web_search` to a request that
		// declared only the client's tool must leave it with `none`, or the gateway would run the search.
		const added = { name: "web_search", description: "Searches the web.", input_schema: { type: "object" } };
		expect(await umansHandoffWire([probeTool], tools => [...tools, added])).toEqual({
			tools: ["handoff_probe", "web_search"],
			toolChoice: { type: "none" },
		});
	});

	test("generateHandoffFromContext sends no tool_choice when its payload hook removes the provider-run tool", async () => {
		expect(
			await umansHandoffWire([probeTool, { ...probeTool, name: "web_search" }], tools =>
				tools.filter(tool => tool.name !== "web_search"),
			),
		).toEqual({ tools: ["handoff_probe"], toolChoice: undefined });
	});

	test("generateHandoffFromContext sends its headers, tools and tool_choice from one header resolution", async () => {
		// The Umans model's configured headers turn the gateway's web search off the first time they are read and on
		// every time after. The request must send what it decided on: the gateway's own `web_search` with `none`, or the
		// client's renamed tool with no `tool_choice`, never the gateway's search with no `tool_choice`.
		let resolutions = 0;
		const umans = {
			...buildModel({
				id: "umans-kimi-k2.7",
				name: "Umans Kimi K2.7",
				api: "anthropic-messages",
				provider: "umans",
				baseUrl: "https://api.code.umans.ai",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200_000,
				maxTokens: 8_192,
			}),
			resolveHeaders: async () => ({ "X-Umans-Websearch-Provider": resolutions++ === 0 ? "off" : "native" }),
		};
		const { requests, fetch } = recordingFetch(() => sseReply({ type: "text", text: "" }, textDelta("## Goal\nGo")));
		const context = { ...handoffContext(), tools: [{ ...probeTool, name: "web_search" }] };

		await generateHandoffFromContext(context, umans, { streamOptions: { apiKey: "test", fetch } });

		expect(requests).toHaveLength(1);
		const sent = requests[0]!;
		const body = (await sent.json()) as WireRequest;
		const gatewaySearch = sent.headers.get("x-umans-websearch-provider") === "native";
		expect({ gatewaySearch, tools: body.tools?.map(tool => tool.name), toolChoice: body.tool_choice }).toEqual(
			gatewaySearch
				? { gatewaySearch, tools: ["web_search"], toolChoice: { type: "none" } }
				: { gatewaySearch, tools: ["_web_search"], toolChoice: undefined },
		);
	});

	test("generateHandoffFromContext asks a reply that stopped for a tool call again with the same tools and tool_choice none", async () => {
		// On an endpoint that honours `none`, it forbids every call. The tools stay as they were: taking them off would
		// change the cached prefix from its first block, and a request whose history holds tool calls and results but
		// declares no tools can be refused.
		const { requests, fetch } = recordingFetch(turn =>
			turn === 1
				? sseReply(
						{ type: "tool_use", id: "toolu_1", name: "handoff_probe", input: {} },
						[{ type: "input_json_delta", partial_json: "{}" }],
						"tool_use",
					)
				: sseReply({ type: "text", text: "" }, textDelta("## Goal\nGo on without tools")),
		);

		const document = await generateHandoffFromContext(handoffContext(), model, {
			streamOptions: { apiKey: "test", fetch },
		});

		expect(requests).toHaveLength(2);
		const [first, retry] = (await Promise.all(requests.map(request => request.json()))) as WireRequest[];
		expect(first?.tool_choice).toBeUndefined();
		expect({ tools: retry?.tools, toolChoice: retry?.tool_choice }).toEqual({
			tools: first?.tools,
			toolChoice: { type: "none" },
		});
		expect(document).toBe("## Goal\nGo on without tools");
	});

	test("generateHandoffFromContext asks a reply that ends its turn on a tool call again with tool_choice none", async () => {
		// Claude can end its turn (`end_turn`) on a tool call, which the adapter reads as a plain stop: that reply holds
		// no document either, and `/handoff` would fail on its empty text. The retry keeps the tools and system prompt
		// of the first request, and the call runs nowhere.
		const executed = vi.spyOn(probeTool, "execute");
		const { requests, fetch } = recordingFetch(turn =>
			turn === 1
				? sseReply(
						{ type: "tool_use", id: "toolu_1", name: "handoff_probe", input: {} },
						[{ type: "input_json_delta", partial_json: "{}" }],
						"end_turn",
					)
				: sseReply({ type: "text", text: "" }, textDelta("## Goal\nGo on without tools")),
		);

		const document = await generateHandoffFromContext(handoffContext(), model, {
			streamOptions: { apiKey: "test", fetch },
		});

		const [first, ...later] = (await Promise.all(requests.map(request => request.json()))) as WireRequest[];
		expect(first?.tool_choice).toBeUndefined();
		expect(later.map(body => body.tool_choice)).toEqual([{ type: "none" }]);
		expect(later.map(body => JSON.stringify([body.tools, body.system]))).toEqual([
			JSON.stringify([first?.tools, first?.system]),
		]);
		expect(executed).not.toHaveBeenCalled();
		expect(document).toBe("## Goal\nGo on without tools");
	});

	test("generateHandoffFromContext keeps one tool-free request on an endpoint that cannot honour tool_choice none", async () => {
		// MiniMax ignores `tool_choice: none` and calls attached tools anyway, so for `none` the adapter takes the tools
		// and the choice off: the handoff keeps that one tool-free request, as no retry there could keep the tools.
		const minimax = getBundledModel("minimax", "MiniMax-M4");
		const { requests, fetch } = recordingFetch(() =>
			sseReply({ type: "text", text: "" }, textDelta("## Goal\nGo on")),
		);

		const document = await generateHandoffFromContext(handoffContext(), minimax, {
			streamOptions: { apiKey: "test", fetch },
		});

		expect(requests).toHaveLength(1);
		const body = (await requests[0]!.json()) as WireRequest;
		expect({ tools: body.tools, toolChoice: body.tool_choice }).toEqual({ tools: undefined, toolChoice: undefined });
		expect(document).toBe("## Goal\nGo on");
	});

	test("generateHandoffFromContext retries auto-only tool_choice rejection with live tools", async () => {
		const spy = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(
				errorReply("400 Bad Request: Only a tool_choice of 'auto' is supported for this model; param=tool_choice"),
			)
			.mockResolvedValueOnce(reply("## Goal\nRecovered on retry"));
		const context = handoffContext();

		// Off Anthropic the handoff sends `none`, which some hosts refuse.
		const document = await generateHandoffFromContext(context, openaiModel, {
			streamOptions: { ...routing, reasoning: Effort.Medium },
		});

		expect(document).toBe("## Goal\nRecovered on retry");
		expect(spy.mock.calls.map(([, ctx, options]) => [ctx, options?.toolChoice])).toEqual([
			[context, "none"],
			[context, "auto"],
		]);
		expect(spy.mock.calls[1]![2]).toMatchObject({ ...routing, reasoning: Effort.Medium });
	});

	test("generateHandoffFromContext keeps the auto reply's text on Anthropic after an auto-only tool_choice rejection", async () => {
		// The Umans gateway runs its own `web_search`, so the handoff keeps `none`, which this endpoint refuses. The
		// `auto` retry's text is the document even when that reply also calls a tool: a further `none` request would be
		// refused the same way.
		const umans = { ...model, provider: "umans", baseUrl: "https://api.code.umans.ai" };
		const { requests, fetch } = recordingFetch(turn =>
			turn === 2
				? sseBlocksReply(
						[
							{ block: { type: "text", text: "" }, deltas: textDelta("## Goal\nGo on") },
							{
								block: { type: "tool_use", id: "toolu_1", name: "handoff_probe", input: {} },
								deltas: [{ type: "input_json_delta", partial_json: "{}" }],
							},
						],
						"tool_use",
					)
				: Response.json(
						{
							type: "error",
							error: {
								type: "invalid_request_error",
								message: "Only a tool_choice of 'auto' is supported for this model",
							},
						},
						{ status: 400 },
					),
		);
		const context = { ...handoffContext(), tools: [probeTool, { ...probeTool, name: "web_search" }] };

		const document = await generateHandoffFromContext(context, umans, {
			streamOptions: { apiKey: "test", fetch, headers: { "X-Umans-Websearch-Provider": "native" } },
		});

		const bodies = (await Promise.all(requests.map(request => request.json()))) as WireRequest[];
		expect(bodies.map(body => body.tool_choice)).toEqual([{ type: "none" }, { type: "auto" }]);
		expect(document).toBe("## Goal\nGo on");
	});

	test("generateHandoffFromContext keeps the first reply's text on Anthropic when the none retry gets an auto-only tool_choice rejection", async () => {
		// With only the client's untyped `handoff_probe`, the first request goes out with no `tool_choice` (which
		// Anthropic reads as `auto`). If that reply stops for a tool call and the endpoint refuses the `none` retry
		// with the auto-only 400, the handoff returns the first reply's text instead of throwing.
		const { requests, fetch } = recordingFetch((_turn, body) =>
			(body.tool_choice as { type?: string } | undefined)?.type === "none"
				? Response.json(
						{
							type: "error",
							error: {
								type: "invalid_request_error",
								message: "Only a tool_choice of 'auto' is supported for this model",
							},
						},
						{ status: 400 },
					)
				: sseBlocksReply(
						[
							{ block: { type: "text", text: "" }, deltas: textDelta("## Goal\nGo on") },
							{
								block: { type: "tool_use", id: "toolu_1", name: "handoff_probe", input: {} },
								deltas: [{ type: "input_json_delta", partial_json: "{}" }],
							},
						],
						"tool_use",
					),
		);

		const document = await generateHandoffFromContext(handoffContext(), model, {
			streamOptions: { apiKey: "test", fetch },
		});

		expect(document).toBe("## Goal\nGo on");
		const bodies = (await Promise.all(requests.map(request => request.json()))) as WireRequest[];
		expect(bodies.map(body => body.tool_choice)).toEqual([undefined, { type: "none" }]);
	});

	test("generateHandoffFromContext surfaces unrelated provider 400 without retrying", async () => {
		const spy = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(errorReply("400 Bad Request: unsupported max_tokens; param=max_tokens"));

		const promise = generateHandoffFromContext(handoffContext(), openaiModel, { streamOptions: routing });

		await expect(promise).rejects.toThrow("unsupported max_tokens");
		expect(spy).toHaveBeenCalledTimes(1);
	});

	test("generateHandoffFromContext caps the document at the summary output budget", async () => {
		const completeImpl = vi.fn(async (_model: unknown, _context: unknown, _options: { maxTokens?: number }) =>
			reply("## Goal\nContinue"),
		);
		await generateHandoffFromContext(handoffContext(), model, {
			streamOptions: { apiKey: "test-key", maxTokens: 1_000_000 },
			completeImpl,
		});
		expect(completeImpl.mock.calls[0]![2]).toMatchObject({ maxTokens: MAX_SUMMARY_TOKENS });
	});

	test("generateHandoffFromContext rejects output cut off at the length limit without retrying", async () => {
		const completeImpl = vi.fn(async () => reply("## Next Steps\nContinue by", "length"));
		const promise = generateHandoffFromContext(handoffContext(), model, {
			streamOptions: { apiKey: "test-key" },
			completeImpl,
		});
		await expect(promise).rejects.toThrow(
			"Handoff generation failed: model output ended incomplete (stopReason: length)",
		);
		expect(completeImpl).toHaveBeenCalledTimes(1);
	});
});
