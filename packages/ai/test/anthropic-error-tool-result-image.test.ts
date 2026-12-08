import { describe, expect, it } from "bun:test";
import { convertAnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

import { assistant } from "./helpers/uai5";

const visionModel = buildModel({
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	id: "claude-sonnet-4-6",
	name: "Claude Sonnet 4.6",
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	maxTokens: 8192,
	contextWindow: 200000,
	reasoning: false,
});

const PNG_DATA = "iVBORw0KGgoAAAANSUhEUg==";

function toolResult(id: string, opts: { isError: boolean; text?: string; image?: boolean }): ToolResultMessage {
	const content: ToolResultMessage["content"] = [];
	if (opts.text !== undefined) content.push({ type: "text", text: opts.text });
	if (opts.image) content.push({ type: "image", data: PNG_DATA, mimeType: "image/png" });
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "browser",
		content,
		isError: opts.isError,
		timestamp: Date.now(),
	};
}

function lastUserBlocks(...results: ToolResultMessage[]): Array<Record<string, unknown>> {
	const previous = assistant(
		results.map(result => ({ type: "toolCall", id: result.toolCallId, name: "browser", arguments: {} })),
		{
			api: visionModel.api,
			provider: visionModel.provider,
			model: visionModel.id,
			stopReason: "toolUse",
		},
	);
	const params = convertAnthropicMessages(
		[{ role: "user", content: "run the tool", timestamp: 0 }, previous, ...results],
		visionModel,
		false,
	);
	const last = params.at(-1);
	expect(last?.role).toBe("user");
	return last?.content as unknown as Array<Record<string, unknown>>;
}

describe("anthropic error tool_result image hoisting", () => {
	it.each(["assertion failed", undefined])("hoists error images while keeping text-only content (text=%s)", text => {
		const blocks = lastUserBlocks(toolResult("toolu_err", { isError: true, text, image: true }));
		expect(blocks.map(block => block.type).filter(type => type !== "text")).toEqual(["tool_result", "image"]);
		expect(blocks[0].is_error).toBe(true);
		const content = blocks[0].content as Array<{ type: string; text: string }>;
		expect(content.length).toBeGreaterThan(0);
		expect(content.every(block => block.type === "text")).toBe(true);
		if (text) expect(content.map(block => block.text).join("\n")).toContain(text);
		expect(blocks.find(block => block.type === "image")).toHaveProperty("source.data", PNG_DATA);
	});

	it("hoists error images after the whole result run but leaves successful images nested", () => {
		const blocks = lastUserBlocks(
			toolResult("toolu_a", { isError: true, text: "boom", image: true }),
			toolResult("toolu_b", { isError: false, text: "ok", image: true }),
		);
		const [failed, ok, image] = blocks.filter(block => block.type !== "text");
		expect(failed).toMatchObject({ type: "tool_result", is_error: true });
		expect(ok).toMatchObject({ type: "tool_result" });
		expect(ok.content).toContainEqual(expect.objectContaining({ type: "image" }));
		expect(image).toMatchObject({ type: "image", source: { data: PNG_DATA } });
	});
});
