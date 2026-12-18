import { describe, expect, it } from "bun:test";
import { convertAnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { AssistantMessage, Message, Model } from "@oh-my-pi/pi-ai/types";
import { assistantMessage, testModel, toolResultMessage, type WireBlock } from "./helpers/uai2";

// Anthropic 400s on thinking blocks without a valid signature. The latest assistant turn must
// replay its signed thinking unmodified; historical/partial signatures are stripped and the
// block dropped (never demoted to text, which trips the reasoning_extraction classifier).

const model = testModel("anthropic-messages", "anthropic", "claude-opus-4-8", {
	baseUrl: "https://api.anthropic.com",
});
const user = (content: string): Message => ({ role: "user", content, timestamp: 1 });
const turn = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]) =>
	assistantMessage(content, { model: model.id, stopReason });

function weatherTurn(stopReason: AssistantMessage["stopReason"], signature = "sig_valid"): Message[] {
	return [
		user("reason, then call the tool"),
		turn(
			[
				{ type: "thinking", thinking: "deliberating about the forecast", thinkingSignature: signature },
				{ type: "text", text: "I'll check the weather." },
				{ type: "toolCall", id: "toolu_1", name: "get_weather", arguments: { location: "Paris" } },
			],
			stopReason,
		),
		toolResultMessage("toolu_1", "15C, partly cloudy"),
	];
}

function assistantBlocks(messages: Message[], m: Model<"anthropic-messages"> = model): WireBlock[] {
	const params = convertAnthropicMessages(messages, m, false);
	const blocks = (params.find(p => p.role === "assistant")?.content ?? []) as WireBlock[];
	for (const block of blocks) {
		if (block.type === "thinking") expect(block.signature).toBeTruthy();
	}
	return blocks;
}

function has(blocks: WireBlock[], match: Partial<WireBlock>): boolean {
	return blocks.some(b => {
		for (const k in match) if (b[k] !== match[k]) return false;
		return true;
	});
}

describe("Anthropic abandoned/aborted tool-use replay", () => {
	it.each(["toolUse", "stop"] as const)("preserves signed thinking on the latest %s tool-use turn", stopReason => {
		const blocks = assistantBlocks(weatherTurn(stopReason));
		expect(has(blocks, { type: "thinking", signature: "sig_valid" })).toBe(true);
		expect(has(blocks, { type: "tool_use" })).toBe(true);
	});

	it("preserves the latest surviving abandoned turn when trailing truncated thinking is dropped", () => {
		const [u, abandoned] = weatherTurn("stop");
		const truncated = turn(
			[{ type: "thinking", thinking: "truncated final thought", thinkingSignature: "sig_truncated" }],
			"length",
		);
		const blocks = assistantBlocks([u!, abandoned!, truncated]);
		expect(has(blocks, { type: "thinking", signature: "sig_valid" })).toBe(true);
		expect(JSON.stringify(blocks.filter(b => b.type === "text"))).not.toContain("deliberating");
		expect(has(blocks, { type: "tool_use" })).toBe(true);
	});

	it("drops unsigned thinking from the latest abandoned tool-use turn instead of demoting it to text (#19740)", () => {
		const content: AssistantMessage["content"] = [
			{ type: "thinking", thinking: "first, list them", thinkingSignature: "sig_done" },
			{ type: "toolCall", id: "toolu_1", name: "list", arguments: {} },
			{ type: "thinking", thinking: "now decide which to open" },
		];
		const history = (c: AssistantMessage["content"]) => [
			user("go"),
			turn(c, "length"),
			toolResultMessage("toolu_1", "a, b"),
		];
		const blocks = assistantBlocks(history(content));
		expect(has(blocks, { type: "thinking", signature: "sig_done" })).toBe(true);
		expect(JSON.stringify(blocks)).not.toContain("now decide which to open");
		expect(has(blocks, { type: "tool_use" })).toBe(true);

		// Fully unsigned (signatures cleared by a history rewrite): nothing replays as text either.
		const unsigned = assistantBlocks(
			history(content.map(b => (b.type === "thinking" ? { ...b, thinkingSignature: undefined } : b))),
		);
		expect(has(unsigned, { type: "thinking" })).toBe(false);
		expect(JSON.stringify(unsigned)).not.toContain("first, list them");
	});

	it("drops historical end_turn(stop) tool-use thinking so the continuation stays wire-valid", () => {
		const blocks = assistantBlocks([
			...weatherTurn("stop"),
			user("continue after tool result"),
			turn([{ type: "text", text: "done" }], "stop"),
		]);
		expect(has(blocks, { type: "thinking" })).toBe(false);
		expect(JSON.stringify(blocks)).not.toContain("deliberating");
		expect(has(blocks, { type: "text", text: "I'll check the weather." })).toBe(true);
		expect(has(blocks, { type: "tool_use" })).toBe(true);
	});

	it("strips only the mid-stream final block of an aborted interleaved turn, keeping earlier signed thinking", () => {
		const aborted = turn(
			[
				{ type: "thinking", thinking: "first, list them", thinkingSignature: "sig_done" },
				{ type: "toolCall", id: "toolu_1", name: "list", arguments: {} },
				{ type: "thinking", thinking: "now decide", thinkingSignature: "trunc" },
			],
			"aborted",
		);
		const blocks = assistantBlocks([user("go"), aborted]);
		expect(has(blocks, { type: "thinking", signature: "sig_done" })).toBe(true);
		expect(has(blocks, { type: "thinking", signature: "trunc" })).toBe(false);
		expect(JSON.stringify(blocks)).not.toContain("now decide");
		expect(has(blocks, { type: "tool_use" })).toBe(true);
	});

	it("replays completed signed thinking when an aborted turn is interrupted during output behind a gateway baseUrl", () => {
		const gatewayModel = testModel("anthropic-messages", "anthropic", "claude-opus-4-8", {
			baseUrl: "https://llm2.example.com/abc/v1/messages",
		});
		const aborted = turn(
			[
				{ type: "thinking", thinking: "23 phones are ready to update", thinkingSignature: "sig_valid" },
				{ type: "text", text: "Updating the phones now" },
			],
			"aborted",
		);
		const blocks = assistantBlocks([user("deploy the update"), aborted, user("don't update phones")], gatewayModel);
		expect(has(blocks, { type: "thinking", signature: "sig_valid" })).toBe(true);
		expect(has(blocks, { type: "text", text: "Updating the phones now" })).toBe(true);
	});
});
