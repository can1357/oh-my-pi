// Contract: a video-backed ImageContent ships `video_url` (never the preview
// frames) to a model whose catalog row declares `video` input, and keeps the
// contact-sheet image for every other model.
import { describe, expect, it } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai/types";
import { serializeAlibabaTokenPlanCredential } from "@oh-my-pi/pi-catalog/wire/alibaba-token-plan";
import { scriptedChat, testModel, userMessage } from "./helpers/uai7";

const VIDEO_B64 = Buffer.from("not-actually-mp4, but bytes are opaque here").toString("base64");
const PREVIEW_B64 = Buffer.from("not-actually-png either").toString("base64");
const VIDEO_URL = "https://media.example.com/clip.mp4";
const text = { type: "text", text: "what happens in this clip?" } as const;

function videoPreview(video: NonNullable<ImageContent["video"]>): ImageContent {
	return { type: "image", data: PREVIEW_B64, mimeType: "image/png", video };
}

const baseUrl = "https://token-plan.example.com/compatible-mode/v1";
const withVideo = testModel({
	id: "qwen4-max",
	api: "openai-completions",
	provider: "alibaba-token-plan",
	baseUrl,
	input: ["text", "image", "video"],
});
const withoutVideo = testModel({
	id: "qwen3.8-max",
	api: "openai-completions",
	provider: "alibaba-token-plan",
	baseUrl,
	input: ["text", "image"],
});

type Part = { type: string; text?: string; image_url?: { url: string }; video_url?: { url: string } };

async function userParts(model: typeof withVideo, content: ImageContent[]): Promise<Part[]> {
	const { payload } = await scriptedChat(model, {
		apiKey: serializeAlibabaTokenPlanCredential("sk-sp-test", ""),
		context: { messages: [userMessage([text, ...content])] },
	});
	const messages = payload.messages as Array<{ content: Part[] }>;
	return messages[0]!.content;
}

describe("video url parts", () => {
	it("sends an inline video as a base64 video_url part instead of preview frames", async () => {
		const parts = await userParts(withVideo, [videoPreview({ data: VIDEO_B64, mimeType: "video/mp4" })]);
		expect(parts.map(part => part.type)).toEqual(["text", "video_url"]);
		expect(parts[1]!.video_url?.url).toBe(`data:video/mp4;base64,${VIDEO_B64}`);
		expect(JSON.stringify(parts)).not.toContain(PREVIEW_B64);
	});

	it("sends a remote video by URL", async () => {
		const parts = await userParts(withVideo, [videoPreview({ url: VIDEO_URL, mimeType: "video/mp4" })]);
		expect(parts[1]!.video_url?.url).toBe(VIDEO_URL);
	});

	it("keeps the contact-sheet preview for a model without video input", async () => {
		const parts = await userParts(withoutVideo, [videoPreview({ data: VIDEO_B64, mimeType: "video/mp4" })]);
		expect(parts.map(part => part.type)).toEqual(["text", "image_url"]);
		expect(parts[1]!.image_url?.url).toBe(`data:image/png;base64,${PREVIEW_B64}`);
		expect(JSON.stringify(parts)).not.toContain(VIDEO_B64);
	});
});
