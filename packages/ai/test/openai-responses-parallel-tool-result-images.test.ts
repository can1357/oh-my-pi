import { describe, expect, it } from "bun:test";
import { convertCodexResponsesMessages } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import type { ResponseInput } from "@oh-my-pi/pi-ai/providers/openai-responses-wire";
import { buildResponsesInput } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { Context, Model } from "@oh-my-pi/pi-ai/types";
import { assistantMessage, responsesModel, toolResult } from "./helpers/tai4";

function makeContext(model: Model): Context {
	const image = (data: string) => ({ type: "image" as const, mimeType: "image/png", data });
	return {
		messages: [
			assistantMessage(model, [
				{ type: "toolCall", id: "call_read_36", name: "read", arguments: { path: "a.png" } },
				{ type: "toolCall", id: "call_read_37", name: "read", arguments: { path: "b.png" } },
				{ type: "toolCall", id: "call_bash_38", name: "bash", arguments: { command: "true" } },
			]),
			toolResult("call_read_36", "read", [{ type: "text", text: "first" }, image("AAAA")]),
			toolResult("call_read_37", "read", [{ type: "text", text: "second" }, image("BBBB")]),
			toolResult("call_bash_38", "bash", "done"),
			{ role: "user", content: "continue", timestamp: 5 },
		],
	};
}

const outputWithImage = (callId: string, text: string, data: string) => ({
	type: "function_call_output",
	call_id: callId,
	output: [
		{ type: "input_text", text },
		{ type: "input_image", detail: "auto", image_url: `data:image/png;base64,${data}` },
	],
});

const genericModel = responsesModel({
	id: "moonshotai/kimi-k3",
	provider: "openrouter",
	baseUrl: "https://openrouter.ai/api/v1",
	reasoning: false,
	input: ["text", "image"],
});
const codexModel = responsesModel<"openai-codex-responses">({
	id: "gpt-5.5",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://chatgpt.com/backend-api/codex/responses",
	input: ["text", "image"],
	compat: { supportsImageDetailOriginal: true },
});
const nativeOpenAiModel = responsesModel({
	id: "gpt-5.5",
	input: ["text", "image"],
});

describe("parallel Responses tool-result images", () => {
	it("sends OpenRouter images as one user message after the tool-result batch", () => {
		const items = buildResponsesInput({
			model: genericModel,
			context: makeContext(genericModel),
			strictResponsesPairing: true,
			supportsImageDetailOriginal: true,
		});

		expect(items.slice(0, 3).map(item => ("call_id" in item ? item.call_id : undefined))).toEqual([
			"call_read_36",
			"call_read_37",
			"call_bash_38",
		]);
		expect<unknown[]>(items.slice(3)).toEqual([
			{ type: "function_call_output", call_id: "call_read_36", output: "first" },
			{ type: "function_call_output", call_id: "call_read_37", output: "second" },
			{ type: "function_call_output", call_id: "call_bash_38", output: "done" },
			{
				role: "user",
				content: [
					{ type: "input_text", text: "Attached image(s) from tool result:" },
					{ type: "input_image", detail: "auto", image_url: "data:image/png;base64,AAAA" },
					{ type: "input_image", detail: "auto", image_url: "data:image/png;base64,BBBB" },
				],
			},
			{ role: "user", content: [{ type: "input_text", text: "continue" }] },
		]);
	});

	it.each([
		[
			"native OpenAI Responses",
			() =>
				buildResponsesInput({
					model: nativeOpenAiModel,
					context: makeContext(nativeOpenAiModel),
					strictResponsesPairing: true,
					supportsImageDetailOriginal: true,
				}),
		],
		["Codex Responses", () => convertCodexResponsesMessages(codexModel, makeContext(codexModel))],
	] as Array<[string, () => ResponseInput]>)(
		"encodes %s parallel tool-result images inside their outputs",
		(_label, build) => {
			const items = build();
			expect(items.slice(0, 3).map(item => ("call_id" in item ? item.call_id : undefined))).toEqual([
				"call_read_36",
				"call_read_37",
				"call_bash_38",
			]);
			expect<unknown[]>(items.slice(3)).toEqual([
				outputWithImage("call_read_36", "first", "AAAA"),
				outputWithImage("call_read_37", "second", "BBBB"),
				{ type: "function_call_output", call_id: "call_bash_38", output: "done" },
				{ role: "user", content: [{ type: "input_text", text: "continue" }] },
			]);
		},
	);
});
