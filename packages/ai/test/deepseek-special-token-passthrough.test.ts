import { describe, expect, it } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { Context, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

const base = getBundledModel("openai", "gpt-4o-mini");
const model: Model<"openai-completions"> = buildModel({
	...base,
	api: "openai-completions",
	provider: "deepseek",
	baseUrl: "https://api.deepseek.com/v1",
	id: "deepseek-v4-pro",
	reasoning: false,
	compat: { ...base.compatConfig, stripDeepseekSpecialTokens: true },
} as ModelSpec<"openai-completions">);

const CONTEXT: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };

function sse(texts: string[]): Response {
	const chunks = texts.map(text =>
		JSON.stringify({
			id: "c1",
			object: "chat.completion.chunk",
			created: 0,
			choices: [{ index: 0, delta: { content: text } }],
		}),
	);
	const finish = JSON.stringify({
		id: "c1",
		object: "chat.completion.chunk",
		created: 0,
		choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
	});
	const payload = [...chunks, finish].map(chunk => `data: ${chunk}\n\n`).join("");
	return new Response(`${payload}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
}

describe("DeepSeek chat-template-looking content", () => {
	it("streams pipe-delimited tokens through verbatim, including across chunk boundaries", async () => {
		const text = "<|box_start|>L45<|box_end|>";
		const result = await streamOpenAICompletions(model, CONTEXT, {
			apiKey: "test",
			fetch: async () => sse(["<|box_", "start|>L45<|box_", "end|>"]),
		}).result();

		expect(result.content).toEqual([{ type: "text", text }]);
		expect(result.stopReason).toBe("stop");
	});
});
