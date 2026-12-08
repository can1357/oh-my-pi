// Contract: an ImageContent carrying `url` ships the URL to providers whose
// APIs fetch remote images — and its base64 payload stays off the wire.
// Undecorated blocks keep the inline base64 forms byte-for-byte.
import { describe, expect, it } from "bun:test";
import { convertAnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic";
import { convertMessages as convertGoogleMessages } from "@oh-my-pi/pi-ai/providers/google-shared";
import { convertResponsesInputContent } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { ImageContent, Model, ProviderFileReference } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { assistantMessage, gpt4oMini, toolResult } from "./helpers/tai8";
import { scriptedChat, userMessage } from "./helpers/uai7";

const PNG_B64 = Buffer.from("not-actually-a-png, but bytes are opaque here").toString("base64");
const BLOB_URL = "https://blobs.example.com/0123456789abcdef0123456789abcdef.png";
const image: ImageContent = { type: "image", data: PNG_B64, mimeType: "image/png" };
const decorated = { ...image, url: BLOB_URL };
const text = { type: "text", text: "what is in these?" } as const;
const images = [text, decorated, image];
const anthropic = getBundledModel("anthropic", "claude-sonnet-4-5") as Model<"anthropic-messages">;
const google = getBundledModel("google", "gemini-2.5-flash") as Model<"google-generative-ai">;
const providerImage = (providerFile: ProviderFileReference) => ({ ...decorated, providerFile });

function anthropicImages(...inputs: ImageContent[]) {
	const params = convertAnthropicMessages([userMessage([text, ...inputs])], anthropic, false);
	expect(params).toHaveLength(1);
	const content = params[0]?.content;
	if (!Array.isArray(content)) throw new Error("Expected Anthropic content blocks");
	return content.filter(block => block.type === "image");
}

describe("image url parts", () => {
	it("only lets its own Anthropic file reference override the URL and base64", () => {
		const [anthropicFile, otherProvider, inline] = anthropicImages(
			providerImage({ provider: "anthropic", id: "file_anthropic_123" }),
			providerImage({ provider: "openai", id: "file_openai_123" }),
			image,
		);
		expect(anthropicFile?.source).toEqual({ type: "file", file_id: "file_anthropic_123" });
		expect(otherProvider?.source).toEqual({ type: "url", url: BLOB_URL });
		expect(inline?.source).toMatchObject({ type: "base64", media_type: "image/png", data: PNG_B64 });
		expect(JSON.stringify([anthropicFile, otherProvider])).not.toContain(PNG_B64);
	});

	it("openai responses prefer its provider file over the url and base64 payload", () => {
		const converted = convertResponsesInputContent(
			[text, providerImage({ provider: "openai", id: "file_openai_123" })],
			true,
			true,
		);

		expect(converted?.find(part => part.type === "input_image")).toEqual({
			type: "input_image",
			detail: "auto",
			file_id: "file_openai_123",
		});
	});

	it("google prefers its provider file over the url and base64 payload", () => {
		const uri = "https://generativelanguage.googleapis.com/v1/files/abc";
		const contents = convertGoogleMessages(google, {
			messages: [userMessage([text, providerImage({ provider: "google", uri })])],
		});

		expect(contents[0].parts?.find(part => part.fileData !== undefined)).toEqual({
			fileData: {
				fileUri: "https://generativelanguage.googleapis.com/v1/files/abc",
				mimeType: "image/png",
			},
		});
	});

	it("responses input uses the url as image_url and a data URI otherwise", () => {
		const converted = convertResponsesInputContent(images, true, true);

		const imageParts = (converted ?? []).flatMap(part => (part.type === "input_image" ? [part] : []));
		expect(imageParts[0].image_url).toBe(BLOB_URL);
		expect(imageParts[1].image_url).toBe(`data:image/png;base64,${PNG_B64}`);
	});

	it("google emits fileData for decorated blocks in user turns and tool results", () => {
		const id = "call_1";
		const call = assistantMessage([{ type: "toolCall", id, name: "screenshot", arguments: {} }], {
			api: google.api,
			provider: google.provider,
			model: google.id,
		});
		const result = toolResult(id, "", { toolName: "screenshot", content: [decorated] });
		const contents = convertGoogleMessages(google, { messages: [userMessage(images), call, result] });

		const userParts = contents[0].parts ?? [];
		expect(userParts).toContainEqual({ fileData: { fileUri: BLOB_URL, mimeType: "image/png" } });
		expect(userParts).toContainEqual({ inlineData: { mimeType: "image/png", data: PNG_B64 } });

		const trailingParts = contents.flatMap(content => content.parts ?? []);
		const fileDataParts = trailingParts.filter(part => part.fileData !== undefined);
		// User turn + tool result each carry the decorated block as fileData.
		expect(fileDataParts).toHaveLength(2);
		expect(fileDataParts[1].fileData).toEqual({ fileUri: BLOB_URL, mimeType: "image/png" });
	});

	it("completions sends the url in image_url content parts", async () => {
		const { payload } = await scriptedChat(gpt4oMini, { context: { messages: [userMessage(images)] } });
		const messages = payload.messages as Array<{ content: Array<{ type: string; image_url?: { url: string } }> }>;
		const parts = messages[0]!.content;
		const imageParts = parts.filter(part => part.type === "image_url");
		expect(imageParts[0].image_url?.url).toBe(BLOB_URL);
		expect(imageParts[1].image_url?.url).toBe(`data:image/png;base64,${PNG_B64}`);
	});
});

const BLOB_REF = `blob:sha256:${"a".repeat(64)}`;

describe("unresolved blob image refs", () => {
	it("responses input degrades unresolved blob data without a url to a placeholder", () => {
		const converted = convertResponsesInputContent(
			[
				{ type: "text", text: "look" },
				{ type: "image", data: BLOB_REF, mimeType: "image/png" },
			],
			true,
			true,
		);

		expect(converted).toEqual([
			{ type: "input_text", text: "look" },
			{ type: "input_text", text: "[image omitted: unresolved blob reference]" },
		]);
	});

	it("responses input prefers a fetchable url over unresolved blob data", () => {
		const converted = convertResponsesInputContent(
			[
				{ type: "text", text: "look" },
				{ type: "image", data: BLOB_REF, mimeType: "image/png", url: BLOB_URL },
			],
			true,
			true,
		);

		expect(converted?.find(part => part.type === "input_image")).toEqual({
			type: "input_image",
			detail: "auto",
			image_url: BLOB_URL,
		});
		expect(JSON.stringify(converted)).not.toContain(BLOB_REF);
	});
});
