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

/** JPEG header with `segments` large APP5 blocks before its baseline or progressive SOF. */
function jpegWithMetadata(width: number, height: number, segments: number, marker: number): string {
	const app = Buffer.alloc(65_004, 0x41);
	app.writeUInt32BE(0xffe5_fdea, 0);
	const sof = Buffer.from([0xff, marker, 0, 11, 8, 0, 0, 0, 0, 1, 1, 0x11, 0]);
	sof.writeUInt16BE(height, 5);
	sof.writeUInt16BE(width, 7);
	return Buffer.concat([
		Buffer.from([0xff, 0xd8]),
		...Array.from({ length: segments }, () => app),
		sof,
		Buffer.from([0xff, 0xd9]),
	]).toString("base64");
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

describe("original-detail image estimates on GPT-6.3 Astra", () => {
	const tokenizer = new Tokenizer(reader("openai-codex", "gpt-6.3-astra"));
	const mimeType = "image/jpeg";

	test.each([
		[16, 16, 2, 0xc0, 2],
		[4096, 2304, 6, 0xc2, 11_060],
	])("prices a %d×%d JPEG with %d APP5 segments from its SOF", (width, height, segments, marker, tokens) => {
		const data = jpegWithMetadata(width, height, segments, marker);
		const local = tokenizer.countMessage(userImages([{ type: "image", data, mimeType }]));
		const remote = countResponsesHistoryTokens(
			[{ type: "input_image", image_url: `data:${mimeType};base64,${data}` }],
			tokenizer,
		);
		expect(local).toBe(tokens);
		expect(remote).toBe(tokens);
	});

	test("bounds URL-backed images at auto detail without downloading them", () => {
		const url = "https://example.test/phone.jpg";
		expect(tokenizer.countMessage(userImages([{ type: "image", data: "", mimeType, url }]))).toBe(12_000);
		expect(countResponsesHistoryTokens([{ type: "input_image", image_url: url, detail: "auto" }], tokenizer)).toBe(
			12_000,
		);
	});

	test("bounds provider file references at explicit original detail", () => {
		const id = "file_example";
		const image: ImageContent = {
			type: "image",
			data: "",
			mimeType,
			detail: "original",
			providerFile: { provider: "openai", id },
		};
		expect(tokenizer.countMessage(userImages([image]))).toBe(12_000);
		expect(countResponsesHistoryTokens([{ type: "input_image", file_id: id, detail: "original" }], tokenizer)).toBe(
			12_000,
		);
	});

	test("uses the bounded estimate for a truncated APP5 segment", () => {
		const data = Buffer.from([0xff, 0xd8, 0xff, 0xe5, 0xfd, 0xea]).toString("base64");
		expect(tokenizer.countMessage(userImages([{ type: "image", mimeType, data }]))).toBe(12_000);
	});

	test("keeps the low-detail pixel limit and the high-detail patch budget for unknown dimensions", () => {
		expect(tokenizer.imageTokens(null, "low")).toBe(308);
		expect(tokenizer.imageTokens(null, "high")).toBe(3000);
	});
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
