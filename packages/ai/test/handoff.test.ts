import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { complete } from "@oh-my-pi/pi-ai/stream";
import type { AssistantMessage, Message, Tool } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { assistantMessage, gpt4oMini, toolResult } from "./helpers/tai8";
import { e2eApiKey } from "./oauth";

const weatherTool: Tool = {
	name: "get_weather",
	description: "Get the weather for a location",
	parameters: type({ location: type("string").describe("City name") }),
};

function handoff(
	source: Pick<AssistantMessage, "api" | "provider" | "model">,
	id: string,
	[factor, multiplier, product, capital, city, temperature]: [number, number, number, string, string, number],
	signature?: string,
	textSignature?: string,
) {
	return {
		facts: [product, capital, city, temperature],
		messages: [
			assistantMessage(
				[
					{ type: "thinking", thinking: `Checking ${factor} × ${multiplier}.`, thinkingSignature: signature },
					{ type: "text", text: `The product is ${product}, and the capital is ${capital}.`, textSignature },
					{ type: "toolCall", id, name: weatherTool.name, arguments: { location: city } },
				],
				source,
			),
			toolResult(id, `Weather in ${city}: ${temperature}°C`, { toolName: weatherTool.name }),
		],
	};
}

const sources = [
	handoff(
		{ api: "anthropic-messages", provider: "anthropic", model: "claude-haiku-4-5-20251001" },
		"toolu_01abc123",
		[17, 23, 391, "Vienna", "Tokyo", 18],
		"signature_abc123",
	),
	handoff({ api: "google-generative-ai", provider: "google", model: "gemini-2.5-flash" }, "call_gemini_123", [
		19,
		24,
		456,
		"Paris",
		"Berlin",
		22,
	]),
	handoff(
		{ api: "openai-completions", provider: "openai", model: "gpt-4o-mini" },
		"call_abc123",
		[21, 25, 525, "Madrid", "London", 15],
		"reasoning_content",
	),
	handoff(
		{ api: "openai-responses", provider: "openai", model: "gpt-5-mini" },
		"call_789|item_012",
		[18, 27, 486, "Rome", "Sydney", 25],
		'{"type":"reasoning","id":"rs_2b2342acdde","summary":[{"type":"summary_text","text":"Checking 18 × 27."}]}',
		"msg_response_456",
	),
	{
		facts: [],
		messages: [
			assistantMessage(
				[
					{ type: "thinking", thinking: "Checking 20 × 30.", thinkingSignature: "partial_sig" },
					{ type: "text", text: "I was about to calculate 20 × 30." },
				],
				{
					api: "anthropic-messages",
					provider: "test",
					model: "test-model",
					stopReason: "error",
					errorMessage: "Request was aborted",
				},
			),
		],
	},
];

const targets = [
	["ANTHROPIC_API_KEY", getBundledModel("anthropic", "claude-haiku-4-5-20251001")],
	["GEMINI_API_KEY", getBundledModel("google", "gemini-2.5-flash")],
	["OPENAI_API_KEY", gpt4oMini],
	["OPENAI_API_KEY", getBundledModel("openai", "gpt-5-mini")],
	["MISTRAL_API_KEY", getBundledModel("mistral", "devstral-medium-latest")],
] as const;

for (const [key, target] of targets) {
	it.skipIf(!e2eApiKey(key))(
		`hands foreign history to ${target.provider}/${target.id}`,
		async () => {
			for (const { facts, messages: replay } of sources) {
				const source = replay[0] as AssistantMessage;
				if (source.model === target.id) continue;
				const messages: Message[] = [
					{
						role: "user",
						content: "Multiply the numbers, give the capital, and check the weather.",
						timestamp: 0,
					},
					...replay,
					{
						role: "user",
						content: "Repeat the product, capital, weather city and temperature from our conversation.",
						timestamp: 1,
					},
				];
				const label = `${source.provider}/${source.model} → ${target.provider}/${target.id}`;
				const result = await complete(target, { messages, tools: [weatherTool] }, {});
				expect(result.stopReason, `${label}: ${result.errorMessage ?? ""}`).not.toBe("error");
				if (source.stopReason === "error") {
					expect(["stop", "toolUse"], label).toContain(result.stopReason);
					expect(
						result.content.some(block => ["thinking", "text", "toolCall"].includes(block.type)),
						label,
					).toBe(true);
					continue;
				}
				const text = result.content
					.filter(block => block.type === "text")
					.map(block => block.text)
					.join(" ")
					.toLowerCase();
				for (const fact of facts) expect(text, label).toContain(String(fact).toLowerCase());
			}
		},
		target.provider === "mistral" ? 60_000 : undefined,
	);
}
