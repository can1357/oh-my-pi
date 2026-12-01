import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { complete } from "@oh-my-pi/pi-ai";
import type { Api, Context, Model, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { e2eApiKey, resolveApiKey } from "./oauth";

const [anthropic, copilot, codex] = await Promise.all([
	resolveApiKey("anthropic"),
	resolveApiKey("github-copilot"),
	resolveApiKey("openai-codex"),
]);
const keyCases = [
	["google", "gemini-2.5-flash", "GEMINI_API_KEY"],
	["openai", "gpt-4o-mini", "OPENAI_API_KEY"],
	["openai", "gpt-5-mini", "OPENAI_API_KEY"],
	["anthropic", "claude-haiku-4-5", "ANTHROPIC_API_KEY"],
	["openrouter", "z-ai/glm-4.5v", "OPENROUTER_API_KEY"],
	["mistral", "pixtral-12b", "MISTRAL_API_KEY"],
] as const;
const oauthCases = [
	["anthropic", "claude-sonnet-4-5", anthropic],
	["github-copilot", "gpt-4o", copilot],
	["github-copilot", "claude-sonnet-4", copilot],
	["openai-codex", "gpt-5.5", codex],
] as const;

async function checkImageResult(model: Model<Api>, mixed: boolean, apiKey?: string) {
	if (!model.input.includes("image")) return;

	const tool = { name: "get_circle", description: "Returns an image", parameters: type({}) };
	const context: Context = {
		systemPrompt: ["You are a helpful assistant that uses tools when asked."],
		messages: [
			{
				role: "user",
				content: mixed
					? "Call get_circle and describe what you learn from its text and image, including the picture's color and shape."
					: "Call get_circle and describe the picture's color and shape.",
				timestamp: Date.now(),
			},
		],
		tools: [tool],
	};
	const first = await complete(model, context, { apiKey });
	expect(first.stopReason).toBe("toolUse");
	const call = first.content.find(block => block.type === "toolCall");
	if (!call) throw new Error("Expected tool call");
	expect(call.name).toBe(tool.name);

	const content: ToolResultMessage["content"] = [];
	if (mixed) content.push({ type: "text", text: "This circle has a diameter of 100 pixels." });
	const image = Bun.file(`${import.meta.dir}/data/red-circle.png`);
	content.push({ type: "image", data: (await image.bytes()).toBase64(), mimeType: "image/png" });
	context.messages.push(first, {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content,
		isError: false,
		timestamp: Date.now(),
	});

	const second = await complete(model, context, { apiKey });
	expect(second.stopReason).toBe("stop");
	expect(second.errorMessage).toBeFalsy();
	const text = second.content.find(block => block.type === "text")?.text.toLowerCase();
	expect(text).toContain("red");
	expect(text).toContain("circle");
	if (mixed) expect(text).toMatch(/diameter|100|pixel/);
}

function checkProvider(label: string, enabled: boolean, model: () => Model<Api>, apiKey?: string) {
	for (const mixed of [false, true]) {
		it.skipIf(!enabled)(
			`${label} handles ${mixed ? "text and image" : "image-only"} tool results`,
			async () => {
				await checkImageResult(model(), mixed, apiKey);
			},
			{ retry: 3, timeout: 30_000 },
		);
	}
}

describe("Tool results with images", () => {
	for (const [provider, id, key] of keyCases) {
		checkProvider(`${provider}/${id}`, !!e2eApiKey(key), () => {
			const model = getBundledModel(provider, id);
			return id === "gpt-4o-mini" ? { ...model, api: "openai-completions" } : model;
		});
	}
	for (const [provider, id, token] of oauthCases) {
		checkProvider(`${provider}/${id} (OAuth)`, !!token, () => getBundledModel(provider, id), token);
	}
});
