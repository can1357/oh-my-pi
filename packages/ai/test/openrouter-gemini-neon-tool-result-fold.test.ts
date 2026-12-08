import { describe, expect, it } from "bun:test";
import { stream } from "@oh-my-pi/pi-ai";
import { repairOrphanResponsesToolCalls } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { AssistantMessage, Context, Model } from "@oh-my-pi/pi-ai/types";
import { inspectPayload, modelFixture } from "./helpers/uai9";

// Gemini 4 Neon ends ~half of the requests that close on a user message right
// after a function response with an empty MALFORMED_RESPONSE. Such a message
// must ride inside the preceding tool output; user text after an assistant
// turn stays its own message.
const neon: Model<"openrouter"> = modelFixture({
	id: "google/gemini-4-neon",
	api: "openrouter",
	provider: "openrouter",
	baseUrl: "https://openrouter.ai/api/v1",
	reasoning: true,
	input: ["text", "image"],
	contextWindow: 1_048_576,
	maxTokens: 65_536,
});

const zeroUsage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: neon.api,
		provider: neon.provider,
		model: neon.id,
		usage: zeroUsage,
		stopReason,
		timestamp: 1,
	};
}

interface WireItem {
	type?: string;
	role?: string;
	output?: unknown;
}

async function captureInput(context: Context): Promise<WireItem[]> {
	const { payload } = await inspectPayload<{ input: WireItem[] }>(observer =>
		stream(neon, context, { ...observer, apiKey: "test-key" }),
	);
	return payload.input.filter(item => item.type !== "reasoning");
}

it("folds user text that directly follows a tool result into that result's output", async () => {
	const irc = "<irc>GfxPassAudit: build is done.</irc>";
	const context: Context = {
		messages: [
			{ role: "user", content: "Audit the render passes.", timestamp: 1 },
			assistant([{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "plan.rs" } }], "toolUse"),
			{
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "read",
				content: [{ type: "text", text: "fn plan() {}" }],
				isError: false,
				timestamp: 2,
			},
			{ role: "user", content: irc, timestamp: 3 },
			assistant([{ type: "text", text: "Acknowledged." }], "stop"),
			{ role: "user", content: "Continue.", timestamp: 4 },
		],
	};

	const input = await captureInput(context);
	expect(
		input.map(item => (item.type === undefined || item.type === "message" ? `message:${item.role}` : item.type)),
	).toEqual(["message:user", "function_call", "function_call_output", "message:assistant", "message:user"]);
	expect(input[2]?.output).toBe(JSON.stringify({ output: `fn plan() {}\n${irc}` }));
});

describe("OpenRouter Gemini JSON tool-result wrapping", () => {
	const trickyText = [
		"ALPHA_LINE_1",
		"packages/ai/src/providers/openai-completions.ts:3004: } else if (compat.foo) {",
		'  samples: ["pub struct Foo { pub node: String, pub scopes: bool }"]',
		'{"a":1,"b":2}',
		'<stdin>:14: SyntaxWarning: "\\`" is an invalid escape sequence.',
		"OMEGA_LINE_3",
	].join("\n");

	const makeModel = <TApi extends "openrouter" | "openai-completions">(api: TApi, id: string): Model<TApi> =>
		modelFixture({
			id,
			api,
			provider: "openrouter",
			baseUrl: "https://openrouter.ai/api/v1",
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 1_048_576,
			maxTokens: 65_536,
		});

	const toolContext = (
		model: Model<"openrouter" | "openai-completions">,
		content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>,
		isError = false,
	): Context => ({
		messages: [
			{ role: "user", content: "Read test.txt", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "test.txt" } }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: zeroUsage,
				stopReason: "toolUse",
				timestamp: 1,
			},
			{
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "read",
				content,
				isError,
				timestamp: 2,
			},
		],
	});

	it.each([
		["success", false, "output"],
		["error", true, "error"],
	] as const)(
		"wraps Responses function_call_output as a JSON %s object for OpenRouter Gemini",
		async (_label, isError, key) => {
			const input = await captureInput(toolContext(neon, [{ type: "text", text: trickyText }], isError));
			const outputItem = input.find(item => item.type === "function_call_output");
			expect(outputItem?.output).toBe(JSON.stringify({ [key]: trickyText }));
			expect(JSON.parse(outputItem?.output as string)).toEqual({ [key]: trickyText });
		},
	);

	it("wraps each input_text part of a multimodal Responses tool output while preserving images", async () => {
		const input = await captureInput(
			toolContext(neon, [
				{ type: "text", text: trickyText },
				{ type: "image", data: "ZmFrZQ==", mimeType: "image/png" },
				{ type: "text", text: "AFTER_IMG" },
			]),
		);
		const outputItem = input.find(item => item.type === "function_call_output");
		expect(outputItem?.output).toEqual([
			{ type: "input_text", text: JSON.stringify({ output: trickyText }) },
			{ type: "input_image", image_url: "data:image/png;base64,ZmFrZQ==", detail: "auto" },
			{ type: "input_text", text: JSON.stringify({ output: "AFTER_IMG" }) },
		]);
	});

	it("wraps synthesized orphan-call placeholders only when wrapToolResultJson is enabled", () => {
		const orphan = [{ type: "function_call" as const, call_id: "call_orphan", name: "read", arguments: "{}" }];
		const wrapped = repairOrphanResponsesToolCalls(orphan, true);
		const wrappedOut = wrapped.find(item => item.type === "function_call_output");
		expect(wrappedOut && "output" in wrappedOut ? JSON.parse(wrappedOut.output as string) : undefined).toEqual({
			output: expect.stringContaining("No tool output recorded"),
		});

		const plain = repairOrphanResponsesToolCalls(orphan, false);
		const plainOut = plain.find(item => item.type === "function_call_output");
		expect(plainOut && "output" in plainOut ? plainOut.output : undefined).toContain("No tool output recorded");
		expect(plainOut && "output" in plainOut ? (plainOut.output as string).startsWith("{") : true).toBe(false);
	});

	it.each([
		["success", false, "output"],
		["error", true, "error"],
	] as const)(
		"wraps Chat Completions tool role content as a JSON %s object for OpenRouter Gemini",
		async (_label, isError, key) => {
			const chatGemini = makeModel("openai-completions", "google/gemini-4-neon");
			const { payload } = await inspectPayload<{ messages: Array<{ role: string; content: unknown }> }>(observer =>
				stream(chatGemini, toolContext(chatGemini, [{ type: "text", text: trickyText }], isError), {
					...observer,
					apiKey: "test-key",
				}),
			);
			const toolMsg = payload.messages.find(m => m.role === "tool");
			expect(toolMsg?.content).toBe(JSON.stringify({ [key]: trickyText }));
		},
	);

	it.each(["openai/gpt-5", "google/gemma-3-12b-it"] as const)(
		"leaves raw string tool output untouched on OpenRouter for non-Gemini model %s",
		async id => {
			const respModel = makeModel("openrouter", id);
			const { payload: respPayload } = await inspectPayload<{ input: WireItem[] }>(observer =>
				stream(respModel, toolContext(respModel, [{ type: "text", text: trickyText }]), {
					...observer,
					apiKey: "test-key",
				}),
			);
			expect(respPayload.input.find(item => item.type === "function_call_output")?.output).toBe(trickyText);

			const chatModel = makeModel("openai-completions", id);
			const { payload: chatPayload } = await inspectPayload<{
				messages: Array<{ role: string; content: unknown }>;
			}>(observer =>
				stream(chatModel, toolContext(chatModel, [{ type: "text", text: trickyText }]), {
					...observer,
					apiKey: "test-key",
				}),
			);
			expect(chatPayload.messages.find(m => m.role === "tool")?.content).toBe(trickyText);
		},
	);
});
