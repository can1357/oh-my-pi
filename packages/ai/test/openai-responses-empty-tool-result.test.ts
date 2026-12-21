import { expect, it } from "bun:test";
import { buildResponsesInput } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai/types";
import { assistantMessage, responsesModel, toolResult } from "./helpers/tai4";

const model = responsesModel({ id: "test-vision", reasoning: false, input: ["text", "image"] });

// Regression: an empty tool result (e.g. reading an empty file with `:raw`) was serialized as
// "(see attached image)" with no image anywhere in the turn.
it.each([
	["keeps an empty text result empty", [{ type: "text", text: "" }], ""],
	[
		"encodes an image-only result as native output content",
		[{ type: "image", data: "ZmFrZQ==", mimeType: "image/png" }],
		[{ type: "input_image", detail: "auto", image_url: "data:image/png;base64,ZmFrZQ==" }],
	],
] as Array<[string, (TextContent | ImageContent)[], unknown]>)("%s", (_label, content, expected) => {
	const call = { type: "toolCall", id: "call_1", name: "read", arguments: { path: "empty.txt" } } as const;
	const items = buildResponsesInput({
		model,
		context: { messages: [assistantMessage(model, [call]), toolResult("call_1", "read", content)] },
		strictResponsesPairing: true,
		supportsImageDetailOriginal: true,
	});
	expect(items.find(item => "type" in item && item.type === "function_call_output")).toMatchObject({
		output: expected,
	});
});
