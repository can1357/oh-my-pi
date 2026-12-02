// Wire regression from oh-my-pi#9522: the DeepInfra host, not the client, applies DeepSeek's dialect.
import { expect, it } from "bun:test";
import { convertMessages } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { AssistantMessage, ToolCall } from "@oh-my-pi/pi-ai/types";
import { assistantMessage } from "./helpers/tai8";
import { scriptedChat, testModel } from "./helpers/uai7";

const baseUrl = "https://api.deepinfra.com/v1/openai";
const model = testModel({
	id: "deepseek-ai/DeepSeek-V4-Flash-0731",
	api: "openai-completions",
	provider: "deepinfra",
	baseUrl,
	reasoning: true,
	cost: { input: 0.27, output: 0.4, cacheRead: 0.054, cacheWrite: 0 },
	contextWindow: 163_840,
	maxTokens: 65_536,
});

it.each(["low", "high", "max", undefined] as const)(
	"sends only the wire-exact effort %j to DeepInfra",
	async reasoning => {
		const { url, payload, result } = await scriptedChat(model, { reasoning });
		expect(result.stopReason).toBe("stop");
		expect(url).toBe(`${baseUrl}/chat/completions`);
		expect(payload.reasoning_effort).toBe(reasoning);
		for (const field of ["thinking", "reasoning", "enable_thinking", "chat_template_kwargs"]) {
			expect(payload).not.toHaveProperty(field);
		}
	},
);

it("joins reasoning_content deltas into a thinking block ahead of the answer", async () => {
	const { result } = await scriptedChat(model, { reasoning: "high" }, [
		{ reasoning_content: '1. The user asks "What is 2+2?"' },
		{ reasoning_content: " Trivial arithmetic." },
		{ content: "4" },
	]);
	expect(result.stopReason).toBe("stop");
	expect(result.content).toEqual([
		{
			type: "thinking",
			thinking: '1. The user asks "What is 2+2?" Trivial arithmetic.',
			thinkingSignature: "reasoning_content",
			summary: false,
			duration: expect.any(Number),
		},
		{ type: "text", text: "4" },
	]);
});

const call: ToolCall = { type: "toolCall", id: "call_read", name: "read", arguments: { path: "README.md" } };
const thinking = "I should read the file before answering.";

it.each<[string, AssistantMessage["content"], string]>([
	[
		"a signed reasoning/tool turn",
		[{ type: "thinking", thinking, thinkingSignature: "reasoning_content" }, call],
		thinking,
	],
	["a tool-only turn", [call], ""],
	["an ordinary text turn", [{ type: "text", text: "Earlier answer" }], ""],
])("uses reasoning_content (never a synthetic placeholder) on %s", (_name, content, reasoning_content) => {
	const turn = assistantMessage(content, { api: model.api, provider: model.provider, model: model.id });
	const messages = convertMessages(model, { messages: [turn] }, model.compat);
	const assistant = messages.find(message => message.role === "assistant");
	expect(assistant).toMatchObject({ reasoning_content });
	if (content[0]?.type === "toolCall") expect(assistant).toMatchObject({ content: "" });
});
