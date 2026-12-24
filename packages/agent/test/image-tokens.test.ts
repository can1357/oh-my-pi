import { describe, expect, test } from "bun:test";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	countResponsesHistoryTokens,
	trimRemoteCompactionInputToContextWindow,
} from "@oh-my-pi/pi-agent-core/compaction/openai";
import { estimateImageTokens } from "@oh-my-pi/pi-agent-core/image-tokens";
import type { ImageContent, Model, UserMessage } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

/** Base64 PNG whose IHDR declares `width`x`height`; the pixel data is irrelevant to sizing. */
function pngWithSize(width: number, height: number): string {
	const bytes = Buffer.alloc(64);
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
	bytes.writeUInt32BE(13, 8);
	bytes.write("IHDR", 12, "ascii");
	bytes.writeUInt32BE(width, 16);
	bytes.writeUInt32BE(height, 20);
	bytes[24] = 8;
	bytes[25] = 6;
	return bytes.toString("base64");
}

const userImages = (content: ImageContent[]): UserMessage => ({ role: "user", content, timestamp: 0 });

function reader(provider: "anthropic" | "google" | "openai-codex", id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`missing bundled model ${provider}/${id}`);
	return model as Model;
}

test.each([
	// OpenAI's documented patch examples; 4096x4096 patches exceed the 2,500 budget and shrink to 50x50.
	[{ width: 1024, height: 1024 }, "high", 1229],
	[{ width: 2048, height: 2048 }, "high", 3000],
	[{ width: 4096, height: 512 }, "original", 2458],
	// Unknown dimensions charge the detail level's full budget.
	[null, "high", 3000],
	[null, "original", 12_000],
	[null, undefined, 12_000],
] as const)("estimateImageTokens(%o, %s) = %d", (size, detail, expected) => {
	expect(estimateImageTokens(size, detail)).toBe(expected);
});

describe("image pricing by the reading model", () => {
	const image: ImageContent = { type: "image", data: pngWithSize(1000, 1000), mimeType: "image/png" };

	test.each([
		// Claude's 28px patches: ⌈1000/28⌉² = 36².
		["Claude", reader("anthropic", "claude-opus-5-5"), 1296],
		// Gemini 3 bills a fixed budget per image.
		["Gemini", reader("google", "gemini-3-pro-preview"), 1120],
		// No reader keeps the OpenAI wire's estimate: 32px patches × 1.2.
		["no reader", undefined, 1229],
	] as const)("a user image costs what %s bills for it", (_reader, model, expected) => {
		expect(new Tokenizer(model).countMessage(userImages([image]))).toBe(expected);
	});

	test("the remote-compaction probe charges an image what the local count charges", () => {
		const tokenizer = new Tokenizer(reader("openai-codex", "gpt-6.1-sol"));
		const charges = (width: number, height: number) => {
			const data = pngWithSize(width, height);
			const local = tokenizer.countMessage(
				userImages([{ type: "image", data, mimeType: "image/png", detail: "original" }]),
			);
			const item = { type: "input_image", detail: "original", image_url: `data:image/png;base64,${data}` };
			return { local, remote: countResponsesHistoryTokens([{ role: "user", content: [item] }], tokenizer) };
		};
		const large = charges(4000, 4000);
		const tiny = charges(1, 1);

		// GPT-5.6+ `original` has no patch budget: 125² patches × 1.2.
		expect(large.local).toBe(18_750);
		// Both histories serialize to the same text, so the difference is the image price alone.
		expect(large.remote - tiny.remote).toBe(large.local - tiny.local);
	});
});

test("remote compaction sizes inline audio as media, not as its base64 text", () => {
	const model = reader("openai-codex", "gpt-6.3-astra");
	const contextWindow = model.contextWindow;
	if (!contextWindow) throw new Error("model has no context window");
	const clip = (byte: number) => `data:audio/pcm;base64,${Buffer.alloc(480_000, byte).toString("base64")}`;
	const trim = (text: string, audioUrl?: string) => {
		const audio = audioUrl
			? [{ type: "input_audio", audio_url: audioUrl, format: { type: "audio/pcm", sample_rate: 16000 } }]
			: [];
		const input = [{ type: "message", role: "user", content: [{ type: "input_text", text }, ...audio] }];
		return trimRemoteCompactionInputToContextWindow(input, new Tokenizer(model), contextWindow, "compact");
	};

	const silent = trim("transcribe", clip(0));
	const noisy = trim("transcribe", clip(1));

	expect(noisy.estimatedTokensBefore).toBe(silent.estimatedTokensBefore);
	expect(noisy.estimatedTokensBefore).toBeGreaterThan(trim("transcribe").estimatedTokensBefore);
	expect(noisy.fits).toBe(true);
	expect(noisy.input).toMatchObject([{ content: [{}, { audio_url: clip(1) }] }]);

	// A video_read soundtrack is the same data URL on a record with no `type`.
	const soundtrack = (byte: number) =>
		countResponsesHistoryTokens(
			[
				{
					type: "video_read_call_output",
					call_id: "c",
					output: { frames: [], audio: { start_seconds: 0, audio_url: clip(byte) } },
				},
			],
			new Tokenizer(model),
		);
	expect(soundtrack(1)).toBe(soundtrack(0));
	expect(soundtrack(1)).toBeLessThan(1_000);

	const overflow = Array.from({ length: contextWindow }, (_, index) => `word${index}`).join(" ");
	expect(trim(overflow, clip(1)).fits).toBe(false);
});

describe("image-heavy remote compaction sizing", () => {
	// 1568px is omp's default resize cap, so this is what screenshots look like on the wire.
	const screenshot = pngWithSize(1568, 882);
	const inputImages = (detail: string, imageUrl: string) => ({
		type: "message",
		role: "user",
		content: Array.from({ length: 25 }, () => ({ type: "input_image", detail, image_url: imageUrl })),
	});

	test("a transcript under the local trigger is sendable for native compaction", () => {
		const image: ImageContent = { type: "image", data: screenshot, mimeType: "image/png" };
		const contextWindow = new Tokenizer().countMessage(userImages(Array(25).fill(image))) + 2_000;
		const input = [inputImages("auto", `data:image/png;base64,${screenshot}`)];

		const result = trimRemoteCompactionInputToContextWindow(input, new Tokenizer(), contextWindow, "compact");

		expect(result.fits).toBe(true);
		expect(result.rewrittenOutputs).toBe(0);
	});

	test("sends an over-estimate caused only by images instead of refusing it", () => {
		const input = [
			inputImages("original", "https://example.com/screenshot.png"),
			{ type: "function_call_output", call_id: "call_1", output: "useful result" },
		];

		const result = trimRemoteCompactionInputToContextWindow(input, new Tokenizer(), 50_000, "compact");

		expect(result.estimatedTokensBefore).toBeGreaterThan(50_000);
		expect(result.fits).toBe(true);
		expect(result.rewrittenOutputs).toBe(0);
		expect(result.input).toEqual(input);
	});
});
