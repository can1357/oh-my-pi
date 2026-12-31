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
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { Effort } from "@oh-my-pi/pi-ai";
import { kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { completionsModel, deltaStream, recordingFetch } from "../../ai/test/helpers/tai8";
import { cursorAssistant } from "../../ai/test/helpers/tai9";
import { createAssistantMessage } from "./helpers";

const model = getBundledModel("anthropic", "claude-sonnet-4-5");
const chatSpec = { provider: "custom", id: "local-chat", baseUrl: "http://127.0.0.1:1234/v1" };
const chatModel = completionsModel({ ...chatSpec, compat: { handoffToolChoice: "omit" } });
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
	test("generates handoff with the live cache prefix and tool use disabled", async () => {
		const spy = vi.spyOn(ai, "completeSimple").mockResolvedValue(
			createAssistantMessage([
				{ type: "text", text: "## Goal\nContinue" },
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
			toolChoice: "none",
			initiatorOverride: "agent",
			metadata: { session: "handoff-test" },
		});
		const prompt = context.messages.at(-1)!;
		expect(prompt).toMatchObject({ role: "user", attribution: "agent" });
		expect((prompt.content as { text: string }[])[0]!.text).toContain("preserve failing test name");
	});

	test("generateHandoffFromContext forwards the context and cache routing, overriding reasoning and toolChoice", async () => {
		const spy = vi.spyOn(ai, "completeSimple").mockResolvedValue(reply("## Goal\nGo"));
		const context = handoffContext();

		const document = await generateHandoffFromContext(context, model, {
			// Caller-provided reasoning/toolChoice must be overridden by the handoff contract.
			streamOptions: { ...routing, reasoning: Effort.Low, toolChoice: "auto" },
			thinkingLevel: ThinkingLevel.Medium,
		});

		expect(document).toBe("## Goal\nGo");
		const [calledModel, calledContext, options] = spy.mock.calls[0]!;
		expect(calledModel).toBe(model);
		expect(calledContext).toBe(context);
		expect(options).toMatchObject({ ...routing, toolChoice: "none", reasoning: Effort.Medium });
	});

	test("an unset Chat Completions handoff disables tool calls without removing the schemas", async () => {
		const bodies: unknown[] = [];
		const document = await generateHandoffFromContext(handoffContext(), completionsModel(chatSpec), {
			streamOptions: {
				...routing,
				toolChoice: "auto",
				fetch: async (_url, init) => {
					bodies.push(JSON.parse(String(init?.body)));
					return deltaStream([{ content: "## Goal\nContinue" }]);
				},
			},
		});
		expect(document).toBe("## Goal\nContinue");
		expect(bodies).toMatchObject([
			{ tool_choice: "none", tools: [{ type: "function", function: { name: probeTool.name } }] },
		]);
	});

	test("a custom transport keeps none even on an engine configured to omit", async () => {
		const spy = vi.spyOn(ai, "completeSimple").mockResolvedValue(reply("## Goal\nContinue"));
		await generateHandoffFromContext(
			handoffContext(),
			{ ...chatModel, transport: "pi-native" },
			{ streamOptions: routing },
		);
		expect(spy.mock.calls.map(([, , options]) => options?.toolChoice)).toEqual(["none"]);
	});

	const interruptedHandoff = () =>
		recordingFetch(
			deltaStream(
				[
					{ content: "## Goal\nLet me check first." },
					{
						tool_calls: [
							{
								index: 0,
								id: "call_probe",
								type: "function",
								function: { name: probeTool.name, arguments: "{}" },
							},
						],
					},
				],
				"tool_calls",
			),
			deltaStream([{ content: "## Goal\nComplete handoff" }]),
		);

	test("discards a partial Goal and retries with none without changing the cached context", async () => {
		const fetch = interruptedHandoff();
		const document = await generateHandoffFromContext(handoffContext(), chatModel, {
			streamOptions: { ...routing, fetch },
		});
		expect(document).toBe("## Goal\nComplete handoff");
		expect(fetch.bodies.map(body => body.tool_choice)).toEqual([undefined, "none"]);
		expect(fetch.bodies[1]).toEqual({ ...fetch.bodies[0], tool_choice: "none" });
	});

	test.each([
		{ base: true, thinking: false, suppressOnChoice: false, retry: false },
		{ base: false, thinking: true, suppressOnChoice: false, retry: true },
		{ base: true, thinking: false, suppressOnChoice: true, retry: true },
	])(
		"checks whether the fallback will send none (base $base, thinking $thinking, suppress on choice $suppressOnChoice)",
		async ({ base, thinking, suppressOnChoice, retry }) => {
			const endpoint = completionsModel({
				...chatSpec,
				providerType: "sglang",
				reasoning: true,
				compat: {
					handoffToolChoice: "omit",
					supportsToolChoice: base,
					whenThinking: { supportsToolChoice: thinking },
					disableReasoningOnToolChoice: suppressOnChoice,
				},
			});
			const fetch = interruptedHandoff();
			const result = generateHandoffFromContext(handoffContext(), endpoint, {
				conversationShaped: true,
				streamOptions: { ...routing, reasoning: Effort.Medium, fetch },
			});
			if (retry) {
				expect(await result).toBe("## Goal\nComplete handoff");
				expect(fetch.bodies.map(body => body.tool_choice)).toEqual([undefined, "none"]);
			} else {
				await expect(result).rejects.toThrow("tool call");
				expect(fetch.bodies.map(body => body.tool_choice)).toEqual([undefined]);
			}
		},
	);

	const call = { type: "toolCall", id: "call_probe", name: probeTool.name, arguments: {} } as const;
	const interrupted = createAssistantMessage([{ type: "text", text: "## Goal\nIncomplete" }, call], "stop");
	const autoOnly = errorReply("400 Bad Request: Only a tool_choice of 'auto' is supported for this model");

	const cursor = getBundledModel("cursor", "default");
	const resolvedSearch = { ...call, id: "search", name: "web_search", [kCursorExecResolved]: true } as const;

	test("accepts a complete document after Cursor resolved a search in the same response", async () => {
		const text = "## Goal\nShip the fix.\n\n## Next Steps\nRun the tests.";
		const completeImpl = vi.fn(async () => cursorAssistant([resolvedSearch, { type: "text", text }]));
		const document = await generateHandoffFromContext(handoffContext(), cursor, {
			streamOptions: routing,
			completeImpl,
		});
		expect(document).toBe(text);
		expect(completeImpl).toHaveBeenCalledTimes(1);
	});

	test("a resolved Cursor search does not excuse a later unresolved call on a normal stop", async () => {
		const completeImpl = async () => cursorAssistant([resolvedSearch, ...interrupted.content]);
		await expect(
			generateHandoffFromContext(handoffContext(), cursor, { streamOptions: routing, completeImpl }),
		).rejects.toThrow("tool call");
	});

	test("rejects a tool call on the auto-only retry even with a normal stop", async () => {
		const spy = vi.spyOn(ai, "completeSimple").mockResolvedValueOnce(autoOnly).mockResolvedValue(interrupted);
		await expect(generateHandoffFromContext(handoffContext(), model, { streamOptions: routing })).rejects.toThrow(
			"tool call",
		);
		expect(spy.mock.calls.map(([, , options]) => options?.toolChoice)).toEqual(["none", "auto"]);
	});

	test("a tool-only reply followed by an auto-only rejection never escalates to a third request", async () => {
		const spy = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(createAssistantMessage([call], "toolUse"))
			.mockResolvedValue(autoOnly);
		await expect(
			generateHandoffFromContext(handoffContext(), chatModel, { streamOptions: routing }),
		).rejects.toMatchObject({ status: 400 });
		expect(spy.mock.calls.map(([, , options]) => options?.toolChoice)).toEqual([undefined, "none"]);
	});

	test("rejects a tool-use stop without replaying a request when tool_choice is unsupported", async () => {
		const unsupported = { ...chatModel, compat: { ...chatModel.compat, supportsToolChoice: false } };
		const completeImpl = vi.fn(async () => reply("## Goal\nPartial", "toolUse"));
		await expect(
			generateHandoffFromContext(handoffContext(), unsupported, { streamOptions: routing, completeImpl }),
		).rejects.toThrow("tool call");
		expect(completeImpl).toHaveBeenCalledTimes(1);
	});

	test("generateHandoffFromContext retries auto-only tool_choice rejection with live tools", async () => {
		const spy = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(autoOnly)
			.mockResolvedValueOnce(reply("## Goal\nRecovered on retry"));
		const context = handoffContext();

		const document = await generateHandoffFromContext(context, model, {
			streamOptions: routing,
			thinkingLevel: ThinkingLevel.Medium,
		});

		expect(document).toBe("## Goal\nRecovered on retry");
		expect(spy.mock.calls.map(([, ctx, options]) => [ctx, options?.toolChoice])).toEqual([
			[context, "none"],
			[context, "auto"],
		]);
		expect(spy.mock.calls[1]![2]).toMatchObject({ ...routing, reasoning: Effort.Medium });
	});

	test("generateHandoffFromContext never retries with callable tools on the live session", async () => {
		const spy = vi.spyOn(ai, "completeSimple").mockResolvedValue(autoOnly);
		await expect(
			generateHandoffFromContext(handoffContext(), chatModel, { streamOptions: routing, liveSession: true }),
		).rejects.toThrow("tool_choice");
		expect(spy.mock.calls.map(([, , options]) => options?.toolChoice)).toEqual(["none"]);
	});

	test("generateHandoffFromContext resends a transient failure on a fork but never on the live session", async () => {
		const overloaded = () => ({ ...errorReply("529 overloaded_error: Overloaded"), errorStatus: 529 });
		const spy = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(overloaded())
			.mockResolvedValue(reply("## Goal\nGo"));
		const run = (liveSession: boolean) =>
			generateHandoffFromContext(handoffContext(), model, { streamOptions: routing, liveSession });
		expect(await run(false)).toBe("## Goal\nGo");
		expect(spy).toHaveBeenCalledTimes(2);

		spy.mockClear();
		spy.mockResolvedValueOnce(overloaded());
		await expect(run(true)).rejects.toThrow("Overloaded");
		expect(spy).toHaveBeenCalledTimes(1);
	});

	test("generateHandoffFromContext surfaces unrelated provider 400 without retrying", async () => {
		const spy = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(errorReply("400 Bad Request: unsupported max_tokens; param=max_tokens"));

		const promise = generateHandoffFromContext(handoffContext(), model, {
			streamOptions: routing,
			thinkingLevel: ThinkingLevel.Medium,
		});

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

	test("generateHandoffFromContext keeps a conversation-shaped request's reasoning", async () => {
		const completeImpl = vi.fn(
			async (_model: unknown, _context: unknown, _options: { maxTokens?: number; reasoning?: Effort }) =>
				reply("## Goal\nContinue"),
		);
		await generateHandoffFromContext(handoffContext(), model, {
			streamOptions: { apiKey: "test-key", reasoning: Effort.Low },
			completeImpl,
			thinkingLevel: ThinkingLevel.Medium,
			conversationShaped: true,
		});
		const options = completeImpl.mock.calls[0]![2];
		expect(options.reasoning).toBe(Effort.Low);
		expect(options.maxTokens).toBe(MAX_SUMMARY_TOKENS);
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
