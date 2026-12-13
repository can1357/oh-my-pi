import { describe, expect, it } from "bun:test";
import { convertAnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic";
import { convertMessages as convertGoogleMessages } from "@oh-my-pi/pi-ai/providers/google-shared";
import { convertCodexResponsesMessages } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { convertMessages as convertOpenAICompletionsMessages } from "@oh-my-pi/pi-ai/providers/openai-completions";
import {
	appendResponsesToolResultMessages,
	convertResponsesInputContent,
} from "@oh-my-pi/pi-ai/providers/openai-shared";
import { NON_VISION_IMAGE_PLACEHOLDER as PLACEHOLDER } from "@oh-my-pi/pi-ai/providers/vision-guard";
import type { Api, Context, ImageContent, Model, ToolResultMessage } from "@oh-my-pi/pi-ai/types";
import { assistantMessage, testModel, toolResultMessage } from "./helpers/uai2";

const IMAGE: ImageContent = { type: "image", mimeType: "image/png", data: "ZmFrZQ==" };
const SAVED = { type: "text" as const, text: "saved plot to /tmp/plot.png" };

const textOnly = <TApi extends Api>(api: TApi, provider: string): Model<TApi> =>
	testModel(api, provider, `${provider}-${api}-text-only`, { baseUrl: "https://example.com", reasoning: false });
const toolResult = (content: ToolResultMessage["content"]) =>
	toolResultMessage("call_1", "", { toolName: "python", content });

/** A user turn with text + image, a tool call, and a tool result carrying `toolContent`. */
function imageContext(model: Model, toolContent: ToolResultMessage["content"] = [IMAGE]): Context {
	return {
		messages: [
			{ role: "user", content: [{ type: "text", text: "plot summary" }, IMAGE], timestamp: 1 },
			assistantMessage([{ type: "toolCall", id: "call_1", name: "python", arguments: { code: "plot()" } }], {
				api: model.api,
				provider: model.provider,
				model: model.id,
			}),
			toolResult(toolContent),
		],
	};
}

/** Count nested objects matching `match` (e.g. a `type` tag or an own key). */
function count(value: unknown, match: (record: Record<string, unknown>) => boolean): number {
	if (Array.isArray(value)) return value.reduce((sum, item) => sum + count(item, match), 0);
	if (!value || typeof value !== "object") return 0;
	const record = value as Record<string, unknown>;
	let total = match(record) ? 1 : 0;
	for (const key in record) total += count(record[key], match);
	return total;
}
const tagged = (tag: string) => (record: Record<string, unknown>) => record.type === tag;

describe("vision guard for text-only models", () => {
	it("strips non-vision images from OpenAI chat-completions user and tool-result payloads", () => {
		const model = textOnly("openai-completions", "openrouter");
		const messages = convertOpenAICompletionsMessages(model, imageContext(model, [SAVED, IMAGE]), model.compat);
		expect(count(messages, tagged("image_url"))).toBe(0);
		expect(messages.filter(message => message.role === "user")).toHaveLength(1);
		expect(messages[0]).toMatchObject({
			role: "user",
			content: [
				{ type: "text", text: "plot summary" },
				{ type: "text", text: PLACEHOLDER },
			],
		});
		expect(messages.find(message => message.role === "tool")).toMatchObject({
			content: `${SAVED.text}\n${PLACEHOLDER}`,
		});
	});

	it("strips non-vision images from OpenAI responses payload builders", () => {
		const model = textOnly("openai-responses", "openrouter");
		const detail = model.compat.supportsImageDetailOriginal;
		expect(convertResponsesInputContent([{ type: "text", text: "plot summary" }, IMAGE], false, detail)).toEqual([
			{ type: "input_text", text: "plot summary" },
			{ type: "input_text", text: PLACEHOLDER },
		]);
		const payload: unknown[] = [];
		appendResponsesToolResultMessages(
			payload as never,
			toolResult([SAVED, IMAGE]),
			model,
			true,
			detail,
			new Set(["call_1"]),
		);
		expect(payload).toEqual([
			{ type: "function_call_output", call_id: "call_1", output: `${SAVED.text}\n${PLACEHOLDER}` },
		]);
	});

	it("strips non-vision images from Codex responses user and tool-result payloads", () => {
		const model = textOnly("openai-codex-responses", "openai-codex");
		const messages = convertCodexResponsesMessages(model, imageContext(model));
		expect(count(messages, tagged("input_image"))).toBe(0);
		expect(messages.filter(item => "role" in item && item.role === "user")).toHaveLength(1);
		expect(messages[0]).toMatchObject({
			role: "user",
			content: [
				{ type: "input_text", text: "plot summary" },
				{ type: "input_text", text: PLACEHOLDER },
			],
		});
		expect(messages.find(item => item.type === "function_call_output")).toMatchObject({ output: PLACEHOLDER });
	});

	it("strips non-vision images from Anthropic payloads", () => {
		const model = textOnly("anthropic-messages", "anthropic");
		const messages = convertAnthropicMessages(imageContext(model).messages, model, false);
		expect(count(messages, tagged("image"))).toBe(0);
		expect(messages[0]).toMatchObject({ role: "user", content: `plot summary\n${PLACEHOLDER}` });
		expect(messages.at(-1)).toMatchObject({ role: "user", content: [{ type: "tool_result", content: PLACEHOLDER }] });
	});

	it("strips non-vision images from Google payloads", () => {
		const model = textOnly("google-generative-ai", "google");
		const messages = convertGoogleMessages(model, imageContext(model));
		expect(count(messages, record => Object.hasOwn(record, "inlineData"))).toBe(0);
		expect(messages[0]).toMatchObject({ role: "user", parts: [{ text: "plot summary" }, { text: PLACEHOLDER }] });
		expect(messages.at(-1)).toMatchObject({
			role: "user",
			parts: [{ functionResponse: { response: { output: PLACEHOLDER } } }],
		});
	});
});
