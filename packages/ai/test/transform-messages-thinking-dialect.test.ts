import { describe, expect, it } from "bun:test";
import { getDialectDefinition, renderDemotedThinking } from "@oh-my-pi/pi-ai/dialect";
import { transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import type { Api, AssistantMessage, Model } from "@oh-my-pi/pi-ai/types";
import { assistantMessage, testModel } from "./helpers/uai2";

/**
 * Cross-provider switches cannot replay a prior turn's `thinking` natively, so
 * `transformMessages` demotes it to `text`, usually in the TARGET model's
 * canonical thinking dialect. Claude is the exception: its `reasoning_extraction`
 * classifier refuses another model's reasoning in prior history whether it is
 * wrapped in thinking tags or written as bare prose, so every Claude target gets
 * the turn's reply without its thinking. Same-model continuations keep the
 * native block.
 */
const REASONING = "The user wants the Paris weather; I will call get_weather with city=Paris.";
const REPLY = { type: "text", text: "Checking the forecast." } as const;

const anthropicTurn = assistantMessage(
	[{ type: "thinking", thinking: REASONING, thinkingSignature: "anthropic-sig" }, REPLY],
	{ model: "claude-opus-4-8", stopReason: "stop" },
);
const geminiTurn = (content: AssistantMessage["content"]) =>
	assistantMessage(content, {
		api: "google-generative-ai",
		provider: "google",
		model: "gemini-3-pro-preview",
		stopReason: "stop",
	});
const gemini = testModel("google-generative-ai", "google", "gemini-3-pro-preview");
const claude = (id = "claude-sonnet-4-6") => testModel("anthropic-messages", "anthropic", id);

function transformedContent(turn: AssistantMessage, target: Model<Api>): AssistantMessage["content"] {
	const out = transformMessages([{ role: "user", content: "weather in Paris?", timestamp: 0 }, turn], target);
	const assistant = out.find((m): m is AssistantMessage => m.role === "assistant");
	if (!assistant) throw new Error("expected an assistant message in the transformed output");
	return assistant.content;
}

describe("transformMessages cross-provider thinking demotion → canonical dialect", () => {
	it("renders Anthropic reasoning as a Gemini ```thinking fence when switching to a Gemini target", () => {
		const fence = getDialectDefinition("gemini").renderThinking(REASONING);
		expect(fence).toContain("```thinking");
		expect(transformedContent(anthropicTurn, gemini)).toMatchObject([{ type: "text", text: fence }, REPLY]);
	});

	it("falls back to a neutral <think> block for control-token dialects", () => {
		// GPT resolves to harmony, whose renderThinking emits `<|channel|>` tokens that
		// must not leak into structured history.
		const [first] = transformedContent(anthropicTurn, testModel("openai-responses", "openai", "gpt-5"));
		const text = first?.type === "text" ? first.text : "";
		expect(text).toBe(renderDemotedThinking("gpt-5", REASONING));
		expect(text).not.toContain("<|");
		expect(text).toContain("<think>");
		expect(text).toContain(REASONING);
	});

	it.each([
		"claude-opus-4-8",
		"claude-haiku-4-5",
		"claude-fable-5",
		"claude-mythos-5",
		// Bedrock cross-region inference profiles exercise dotted-prefix identity classification.
		"us.anthropic.claude-haiku-4-5-20251001-v1:0",
		"global.anthropic.claude-opus-4-8",
	])("drops another model's reasoning for every Claude target and keeps its reply (%s)", id => {
		const turn = geminiTurn([{ type: "thinking", thinking: REASONING, thinkingSignature: "google-sig" }, REPLY]);
		expect(transformedContent(turn, claude(id))).toEqual([REPLY]);
	});

	it("leaves a Claude target no text from a turn that held only another model's thinking", () => {
		// Anthropic rejects a final assistant text that ends with whitespace;
		// these turns' reasoning ends with whitespace, and a Claude target gets
		// no text from them at all.
		for (const thoughts of [[`${REASONING}\n`, " \n\t"], ["The plan is complete.\n \t"]]) {
			const turn = geminiTurn(
				thoughts.map((thinking, i) => ({
					type: "thinking",
					thinking,
					thinkingSignature: i === 0 ? "google-sig" : "",
				})),
			);
			expect(transformedContent(turn, claude())).toEqual([]);
		}
	});

	it("trims a demoted <think> span another model wrote as the final block", () => {
		// A Claude target reads a foreign turn's leading `<think>` text as demoted
		// reasoning, so a demoted block can again be the last block sent, and
		// Anthropic rejects a final assistant text that ends with whitespace.
		const turn = assistantMessage([{ type: "text", text: "<think>\ncodex inline plan\n</think>\n" }], {
			api: "openai-codex-responses",
			provider: "openai-codex",
			model: "gpt-5.5",
			stopReason: "stop",
		});
		expect(transformedContent(turn, claude())).toMatchObject([{ type: "text", text: "\ncodex inline plan" }]);
	});

	it("keeps the native thinking block for a same-provider/same-model continuation", () => {
		const turn = geminiTurn([{ type: "thinking", thinking: REASONING, thinkingSignature: "g-sig" }]);
		expect(transformedContent(turn, gemini)[0]).toMatchObject({ type: "thinking", thinking: REASONING });
	});
});
