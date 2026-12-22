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
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { createAssistantMessage } from "./helpers";

const model = getBundledModel("anthropic", "claude-sonnet-4-5");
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

	test("generateHandoffFromContext retries auto-only tool_choice rejection with live tools", async () => {
		const spy = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(
				errorReply("400 Bad Request: Only a tool_choice of 'auto' is supported for this model; param=tool_choice"),
			)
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

	test("generateHandoffFromContext lets a configured summary budget replace the fixed ceiling", async () => {
		const completeImpl = vi.fn(async (_model: unknown, _context: unknown, _options: { maxTokens?: number }) =>
			reply("## Goal\nContinue"),
		);
		await generateHandoffFromContext(handoffContext(), model, {
			streamOptions: { apiKey: "test-key" },
			completeImpl,
			summaryMaxTokens: 64_000,
		});
		expect(completeImpl.mock.calls[0]![2]).toMatchObject({ maxTokens: 64_000 });
	});

	test("generateHandoffFromContext clamps a configured summary budget to the model output limit", async () => {
		const completeImpl = vi.fn(async (_model: unknown, _context: unknown, _options: { maxTokens?: number }) =>
			reply("## Goal\nContinue"),
		);
		await generateHandoffFromContext(
			handoffContext(),
			{ ...model, maxTokens: 32_000 },
			{
				streamOptions: { apiKey: "test-key" },
				completeImpl,
				summaryMaxTokens: 640_000,
			},
		);
		expect(completeImpl.mock.calls[0]![2]).toMatchObject({ maxTokens: 32_000 });
	});

	test("generateHandoffFromContext ignores a configured budget below one token", async () => {
		const completeImpl = vi.fn(async (_model: unknown, _context: unknown, _options: { maxTokens?: number }) =>
			reply("## Goal\nContinue"),
		);
		await generateHandoffFromContext(handoffContext(), model, {
			streamOptions: { apiKey: "test-key" },
			completeImpl,
			summaryMaxTokens: 0.5,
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
