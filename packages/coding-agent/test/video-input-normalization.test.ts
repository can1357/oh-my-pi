// Contract: a video attachment reaches a `video`-input model as the media
// itself. Admission persists only the source path (session persistence
// truncates large base64), and the provider boundary reads the bytes per
// request; a model that only reads images keeps the contact-sheet preview.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Message } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	normalizeModelContextImages,
	normalizeModelContextMessages,
} from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { type SourceTaggedImage, tagImageAttachmentSource } from "@oh-my-pi/pi-coding-agent/utils/image-source";

const PREVIEW_PNG = Buffer.from("preview frames are opaque here").toString("base64");
const VIDEO_BYTES = Buffer.from("a real test does not decode the container");
const MAX_VIDEO_INPUT_BYTES = 7_500_000;

let dir: string;

beforeAll(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-video-input-"));
});

afterAll(() => fs.rm(dir, { recursive: true, force: true }));

async function videoAttachment(name: string): Promise<SourceTaggedImage> {
	const filePath = path.join(dir, name);
	await Bun.write(filePath, VIDEO_BYTES);
	return tagImageAttachmentSource({ type: "image", data: PREVIEW_PNG, mimeType: "image/png" }, filePath, "video");
}

/** Normalize one attachment at admission the way the agent session does. */
async function admission(image: SourceTaggedImage) {
	const [normalized] = (await normalizeModelContextImages([image], {
		model: videoModel,
		autoResize: false,
		cwd: dir,
	}))!;
	return normalized!;
}

const videoModel = buildModel({
	id: "qwen4-max",
	name: "Qwen4 Max",
	api: "openai-completions",
	provider: "alibaba-token-plan",
	baseUrl: "https://token-plan.example.com/compatible-mode/v1",
	reasoning: true,
	input: ["text", "image", "video"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 131_072,
});
const imageModel = getBundledModel("anthropic", "claude-sonnet-4-5");

function userMessage(image: unknown): Message {
	return { role: "user", content: [image as never], timestamp: Date.now() } as Message;
}

describe("video input at the model boundary", () => {
	test("persists the source path, not the bytes", async () => {
		const image = await admission(await videoAttachment("clip.mp4"));
		expect(image.video).toEqual({ path: path.join(dir, "clip.mp4"), mimeType: "video/mp4" });
		expect(image.video?.data).toBeUndefined();
		expect(image.data).toBe(PREVIEW_PNG);

		// Session persistence round-trips the message through JSON.
		const restored = JSON.parse(JSON.stringify(userMessage(image))) as Message;
		const [loaded] = (await normalizeModelContextMessages([restored], videoModel, false))!;
		expect((loaded!.content as { video?: { data?: string } }[])[0]!.video?.data).toBe(VIDEO_BYTES.toBase64());
	});

	test("re-reads the file over a truncated payload from an older session", async () => {
		const image = await admission(await videoAttachment("legacy.mp4"));
		const legacy = { ...image, video: { ...image.video!, data: "truncated-by-persistence" } };
		const [loaded] = (await normalizeModelContextMessages([userMessage(legacy)], videoModel, false))!;
		expect((loaded!.content as { video?: { data?: string } }[])[0]!.video?.data).toBe(VIDEO_BYTES.toBase64());
	});

	test("leaves the preview untouched for an image-only model", async () => {
		const image = await admission(await videoAttachment("other.mp4"));
		const [loaded] = (await normalizeModelContextMessages([userMessage(image)], imageModel, false))!;
		expect((loaded!.content as { video?: { data?: string } }[])[0]!.video?.data).toBeUndefined();
	});

	test("keeps the preview when the video exceeds the inline base64 cap", async () => {
		const filePath = path.join(dir, "huge.mp4");
		await Bun.write(filePath, "");
		await fs.truncate(filePath, MAX_VIDEO_INPUT_BYTES + 1);
		const attachment = tagImageAttachmentSource(
			{ type: "image", data: PREVIEW_PNG, mimeType: "image/png" },
			filePath,
			"video",
		);
		const [loaded] = (await normalizeModelContextMessages(
			[userMessage(await admission(attachment))],
			videoModel,
			false,
		))!;
		expect((loaded!.content as { video?: { data?: string } }[])[0]!.video?.data).toBeUndefined();
	});

	test("keeps the preview when the container is not a supported video", async () => {
		const image = await admission(await videoAttachment("clip.txt"));
		expect(image.video).toBeUndefined();
	});

	test("inlines at most four videos per request", async () => {
		const images = await Promise.all(
			Array.from({ length: 5 }, async (_, index) => admission(await videoAttachment(`clip-${index}.mp4`))),
		);
		const messages = images.map(image => userMessage(image));
		const loaded = (await normalizeModelContextMessages(messages, videoModel, false))!;
		const inlined = loaded.filter(message =>
			(message.content as { video?: { data?: string } }[]).some(part => part.video?.data !== undefined),
		);
		expect(inlined).toHaveLength(4);
	});
});
