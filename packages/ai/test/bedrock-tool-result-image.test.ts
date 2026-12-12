import { assistant as replayedAssistant } from "./helpers/tai7";
import { testModel } from "./helpers/uai2";
import { describe, expect, it } from "bun:test";
import { streamBedrock } from "@oh-my-pi/pi-ai/providers/amazon-bedrock";
import { NON_AUDIO_PLACEHOLDER, NON_VIDEO_PLACEHOLDER } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { bedrockRequest } from "./helpers/uai4";
import { capturingBedrockFetch } from "./helpers/bedrock-stream";
import type { AssistantMessage, Model, ToolResultMessage, UserContentBlock } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

const PNG_DATA = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

function model(id: string, provider = "amazon-bedrock"): Model<"bedrock-converse-stream"> {
	return testModel("bedrock-converse-stream", provider, id, {
		baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
		reasoning: false,
		input: ["text", "image"],
		contextWindow: 400_000,
		maxTokens: 128_000,
	});
}

function assistant(target: Model<"bedrock-converse-stream">): AssistantMessage {
	return replayedAssistant([{ type: "toolCall", id: "call_read", name: "read", arguments: { path: "/tmp/t8.png" } }], {
		api: "bedrock-converse-stream",
		provider: "amazon-bedrock",
		model: target.id,
		stopReason: "toolUse",
		timestamp: 1,
	});
}

interface ContentBlock {
	text?: string;
	image?: { source: { bytes: string } };
	toolResult?: { status: string; content: ContentBlock[] };
}

async function finalUserContent(target: Model<"bedrock-converse-stream">, isError: boolean) {
	const result: ToolResultMessage = {
		role: "toolResult",
		toolCallId: "call_read",
		toolName: "read",
		content: [
			{ type: "text", text: isError ? "TypeError: boom" : "Read image file [image/png]" },
			{ type: "image", data: PNG_DATA, mimeType: "image/png" },
		],
		isError,
		timestamp: 2,
	};
	const payload = await bedrockRequest<{ messages: { content: ContentBlock[] }[] }>(target, {
		messages: [{ role: "user", content: "Read the image.", timestamp: 0 }, assistant(target), result],
	});
	return payload.messages.at(-1)?.content ?? [];
}

const opus = model("global.anthropic.claude-opus-5");
const sol = "global.openai.gpt-5.6-sol";

describe("Bedrock tool-result image placement", () => {
	it.each([
		["bundled OpenAI", getBundledModel<"bedrock-converse-stream">("amazon-bedrock", sol), false, true],
		["custom Converse OpenAI host", model(sol, "bedrock-oregon"), false, true],
		[
			"unknown inference profile",
			model("arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/company-gpt-sol"),
			false,
			true,
		],
		["Claude success", opus, false, false],
		["Claude error (#12809)", opus, true, true],
	] as const)("places the image for %s", async (_label, target, isError, hoist) => {
		const [tool, ...siblings] = await finalUserContent(target, isError);
		const nested = tool?.toolResult?.content ?? [];
		const imageBytes = (blocks: ContentBlock[]) =>
			blocks.flatMap(block => (block.image ? [block.image.source.bytes] : []));
		expect(tool?.toolResult?.status).toBe(isError ? "error" : "success");
		expect(nested).toContainEqual({ text: isError ? "TypeError: boom" : "Read image file [image/png]" });
		expect(imageBytes(nested)).toEqual(hoist ? [] : [PNG_DATA]);
		expect(imageBytes(siblings)).toEqual(hoist ? [PNG_DATA] : []);
		if (isError) expect(nested.every(block => typeof block.text === "string")).toBe(true);
	});

	it("maps audio/video to omission placeholders while still rejecting unknown user content blocks", async () => {
		const payload = await bedrockRequest<{ messages: { content: ContentBlock[] }[] }>(opus, {
			messages: [
				{
					role: "user",
					content: [
						{ type: "audio", data: "QVVESU8=", mimeType: "audio/mpeg" },
						{ type: "video_data", data: "VklERU8=", mimeType: "video/mp4" },
					],
					timestamp: 0,
				},
			],
		});
		expect(payload.messages[0]?.content.slice(0, 2)).toEqual([
			{ text: NON_AUDIO_PLACEHOLDER },
			{ text: NON_VIDEO_PLACEHOLDER },
		]);

		const bogus = { type: "document", data: "abc" } as unknown as UserContentBlock;
		const failed = await streamBedrock(
			opus,
			{ messages: [{ role: "user", content: [{ type: "text", text: "hi" }, bogus], timestamp: 0 }] },
			{ bearerToken: "test-token", fetch: capturingBedrockFetch({}) },
		).result();
		expect(failed.stopReason).toBe("error");
		expect(failed.errorMessage).toContain("Unknown user content type");
	});
});
