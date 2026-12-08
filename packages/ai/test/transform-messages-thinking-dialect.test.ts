import { describe, expect, it } from "bun:test";
import {
	budgetDemotedToolContext,
	DEMOTED_TOOL_CONTEXT_BLOCK_MAX_CHARS,
	DEMOTED_TOOL_CONTEXT_MAX_CHARS,
	extractStructuredDemotedThinking,
	getDialectDefinition,
	renderDemotedThinking,
} from "@oh-my-pi/pi-ai/dialect";
import { transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import type { Api, AssistantMessage, Message, Model, ToolResultMessage } from "@oh-my-pi/pi-ai/types";
import { assistantMessage, testModel } from "./helpers/uai2";

/**
 * Cross-provider switches cannot replay a prior turn's `thinking` natively, so
 * `transformMessages` demotes it to `text`, usually in the TARGET model's
 * canonical thinking dialect. Claude targets get bare prose instead: Anthropic's
 * `reasoning_extraction` classifier flags thinking tags in prior history.
 * Same-model continuations keep the native block.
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
		"claude-opus-5-5",
		"claude-opus-4-8",
		"claude-haiku-4-5",
		"claude-fable-5-2",
		"claude-mythos-5",
		// Bedrock cross-region inference profiles exercise dotted-prefix identity classification.
		"us.anthropic.claude-haiku-4-5-20251001-v1:0",
		"global.anthropic.claude-opus-4-8",
	])("drops narrative foreign reasoning from assistant turns for Claude target %s", id => {
		const turn = geminiTurn([{ type: "thinking", thinking: REASONING, thinkingSignature: "google-sig" }, REPLY]);
		expect(renderDemotedThinking(id, REASONING)).toBe(REASONING);
		expect(transformedContent(turn, claude(id))).toEqual([REPLY]);
	});

	it("relocates structured technical items into the turn's non-error toolResult for Claude targets on opt-in", () => {
		const structured = [
			"**Reconciling ABI**",
			"WHOA! Let's inspect `hook/include/ovnfs_shm_abi.h` carefully!",
			"- `ImageKind::Svg` boxed: 240 B -> 24 B in `crates/svg/src/options.rs:306`",
			"- Let's check `crates/ui/src/paint/svg/mod.rs` next!",
			"- Wait — should we drop `usvg`?",
			"```c",
			"typedef struct { uint32_t magic; } OvnfsCtrlHdr;",
			"```",
		].join("\n");
		const messages: Message[] = [
			{ role: "user", content: "continue", timestamp: 0 },
			assistantMessage(
				[
					{ type: "thinking", thinking: structured, thinkingSignature: "google-sig" },
					{ type: "toolCall", id: "call_err", name: "read", arguments: { path: "missing.rs" } },
					{ type: "toolCall", id: "call_ok", name: "read", arguments: { path: "options.rs" } },
				],
				{ api: "google-generative-ai", provider: "google", model: "gemini-3-pro-preview", stopReason: "toolUse" },
			),
			{
				role: "toolResult",
				toolCallId: "call_err",
				toolName: "read",
				content: [{ type: "text", text: "ENOENT" }],
				isError: true,
				timestamp: 0,
			},
			{
				role: "toolResult",
				toolCallId: "call_ok",
				toolName: "read",
				content: [{ type: "text", text: "pub enum ImageKind {}" }],
				isError: false,
				timestamp: 0,
			},
			{ role: "user", content: "keep going", timestamp: 0 },
		];

		const out = transformMessages(messages, claude("claude-opus-5-5"), undefined, {
			relocateDemotedReasoning: true,
		});
		const asst = out.find((m): m is AssistantMessage => m.role === "assistant")!;
		expect(asst.content.filter(b => b.type === "text")).toEqual([]);

		const results = out.filter((m): m is ToolResultMessage => m.role === "toolResult");
		expect(results[0]?.content).toEqual([{ type: "text", text: "ENOENT" }]);
		const okTexts = results[1]?.content.filter(b => b.type === "text").map(b => b.text) ?? [];
		expect(okTexts[0]).toBe("pub enum ImageKind {}");
		expect(okTexts[1]).toContain("---\nSession context:\n");
		expect(okTexts[1]).toContain("`ImageKind::Svg` boxed: 240 B -> 24 B");
		expect(okTexts[1]).toContain("typedef struct { uint32_t magic; } OvnfsCtrlHdr;");
		expect(okTexts[1]).not.toContain("WHOA");
		expect(okTexts[1]).not.toContain("Let's check");
		expect(okTexts[1]).not.toContain("should we drop");

		// Left out by default, and by the refusal retry even when relocation is on.
		for (const options of [undefined, { relocateDemotedReasoning: true, omitDemotedReasoning: true }]) {
			const omitted = transformMessages(messages, claude("claude-opus-5-5"), undefined, options);
			const omittedAsst = omitted.find((m): m is AssistantMessage => m.role === "assistant")!;
			expect(omittedAsst.content.filter(b => b.type === "text")).toEqual([]);
			const omittedOk = omitted.filter((m): m is ToolResultMessage => m.role === "toolResult")[1];
			expect(omittedOk?.content).toEqual([{ type: "text", text: "pub enum ImageKind {}" }]);
		}
	});

	it("budgets relocated structured tool_result context newest-first and closes split code fences", () => {
		const block = (tag: string) =>
			Array.from({ length: 12 }, (_, i) => `- \`src/${tag}/file_${i}.ts\`: verified invariant #${i} (100ms)`).join(
				"\n",
			);
		const entries = Array.from({ length: 8 }, (_, i) => block(`turn_${i}`));
		const budgeted = budgetDemotedToolContext(entries);
		const total = budgeted.reduce((sum, entry) => sum + entry.length, 0);
		expect(total).toBeLessThanOrEqual(DEMOTED_TOOL_CONTEXT_MAX_CHARS);
		expect(total).toBeGreaterThan(0);
		// Newest turn survives; oldest drops out once the budget fills.
		expect(budgeted[budgeted.length - 1]).toContain("turn_7");
		expect(budgeted[0]).toBe("");
		for (const entry of budgeted) {
			expect(entry.length).toBeLessThanOrEqual(DEMOTED_TOOL_CONTEXT_BLOCK_MAX_CHARS);
		}

		// A long code fence clipped by the per-entry cap must stay syntactically closed.
		const fenced = `\`\`\`ts\n${"const value_a = 1;\n".repeat(100)}\`\`\``;
		const [clipped] = budgetDemotedToolContext([extractStructuredDemotedThinking(fenced)], 4000, 120);
		expect(clipped.length).toBeLessThanOrEqual(120);
		expect((clipped.match(/```/g) ?? []).length % 2).toBe(0);
	});

	it("drops a thinking-only foreign turn targeting Claude instead of leaving an empty assistant message", () => {
		const turn = geminiTurn([
			{ type: "thinking", thinking: `${REASONING}\n`, thinkingSignature: "google-sig" },
			{ type: "thinking", thinking: " \n\t", thinkingSignature: "" },
		]);
		const out = transformMessages([{ role: "user", content: "weather in Paris?", timestamp: 0 }, turn], claude());
		expect(out.some(m => m.role === "assistant")).toBe(false);
	});

	it("keeps the native thinking block for a same-provider/same-model continuation", () => {
		const turn = geminiTurn([{ type: "thinking", thinking: REASONING, thinkingSignature: "g-sig" }]);
		expect(transformedContent(turn, gemini)[0]).toMatchObject({ type: "thinking", thinking: REASONING });
	});
});
