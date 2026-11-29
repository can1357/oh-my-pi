import { expect, it } from "bun:test";
import { convertAnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { Model, ToolResultMessage } from "@oh-my-pi/pi-ai/types";
import { testModel, userMessage } from "./helpers/uai7";
import { assistantTurn } from "./helpers/uai8";

const api = "anthropic-messages";
const model = testModel({ id: "claude-sonnet-4-6", api, provider: "anthropic", baseUrl: "https://api.anthropic.com" });
const vision = testModel({ ...model, input: ["text", "image"] });
const zai = testModel({ id: "glm-4.6", api, provider: "zai", baseUrl: "https://api.z.ai/api/anthropic" });
const id = "toolu_empty_error";
const assistant = assistantTurn({
	api,
	provider: model.provider,
	model: model.id,
	stopReason: "toolUse",
	content: [{ type: "toolCall", id, name: "bash", arguments: { command: "true" } }],
});

function encode(target: Model<typeof api>, text: string, isError: boolean) {
	const toolResult: ToolResultMessage = {
		role: "toolResult",
		toolCallId: id,
		toolName: "bash",
		content: [{ type: "text", text }],
		isError,
		timestamp: 0,
	};
	const turn = convertAnthropicMessages([userMessage("run the tool"), assistant, toolResult], target, false).at(-1);
	expect(turn?.role).toBe("user");
	return Array.isArray(turn?.content) ? turn.content.find(block => block.type === "tool_result") : undefined;
}

// Strict Anthropic-compatible endpoints reject an empty array even on vision models.
it.each([
	["error", model, "\n\n", true, "Tool failed with no output."],
	["success", model, "   \n\t", false, ""],
	["vision success", vision, "", false, ""],
] as const)("writes a string for an empty %s result", (_case, target, text, isError, expected) => {
	expect(encode(target, text, isError)).toMatchObject({ is_error: isError, content: expected });
});

// Z.AI's proxy reads `.id` on result blocks, unlike native Anthropic.
it("aliases tool_use_id to id only for Z.AI", () => {
	expect(encode(zai, "output", false)).toMatchObject({ tool_use_id: id, id });
	const native = encode(model, "output", false);
	expect(native).toHaveProperty("tool_use_id", id);
	expect(native).not.toHaveProperty("id");
});
