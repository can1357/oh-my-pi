// Contract: a video attachment reaches a `video`-input model as the media
// itself (base64 payload attached at the model boundary), while a model that
// only reads images keeps the contact-sheet preview.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { normalizeModelContextImages } from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { tagImageAttachmentSource } from "@oh-my-pi/pi-coding-agent/utils/image-source";

const PREVIEW_PNG = Buffer.from("preview frames are opaque here").toString("base64");
const VIDEO_BYTES = Buffer.from("a real test does not decode the container");

const dir = await mkdtemp(join(tmpdir(), "omp-video-input-"));
afterAll(() => rm(dir, { recursive: true, force: true }));

async function videoAttachment(name: string): Promise<ReturnType<typeof tagImageAttachmentSource>> {
	const path = join(dir, name);
	await Bun.write(path, VIDEO_BYTES);
	return tagImageAttachmentSource({ type: "image", data: PREVIEW_PNG, mimeType: "image/png" }, path, "video");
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

describe("video input at the model boundary", () => {
	test("attaches the video bytes for a model that declares video input", async () => {
		const [image] = (await normalizeModelContextImages([await videoAttachment("clip.mp4")], {
			model: videoModel,
			autoResize: false,
		}))!;
		expect(image?.video).toEqual({ data: VIDEO_BYTES.toBase64(), mimeType: "video/mp4" });
		expect(image?.data).toBe(PREVIEW_PNG);
	});

	test("leaves the preview untouched for an image-only model", async () => {
		const [image] = (await normalizeModelContextImages([await videoAttachment("other.mp4")], {
			model: imageModel,
			autoResize: false,
		}))!;
		expect(image?.video).toBeUndefined();
		expect(image?.data).toBe(PREVIEW_PNG);
	});

	test("keeps the preview when the video exceeds the inline base64 cap", async () => {
		const path = join(dir, "huge.mp4");
		await Bun.write(path, new Uint8Array(7_500_001));
		const attachment = tagImageAttachmentSource(
			{ type: "image", data: PREVIEW_PNG, mimeType: "image/png" },
			path,
			"video",
		);
		const [image] = (await normalizeModelContextImages([attachment], {
			model: videoModel,
			autoResize: false,
		}))!;
		expect(image?.video).toBeUndefined();
	});

	test("keeps the preview when the container is not a supported video", async () => {
		const [image] = (await normalizeModelContextImages([await videoAttachment("clip.txt")], {
			model: videoModel,
			autoResize: false,
		}))!;
		expect(image?.video).toBeUndefined();
	});
});
