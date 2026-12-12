import { describe, expect, test } from "bun:test";
import type {
	Context,
	ImageContent,
	Model,
	ProviderPayload,
	TextContent,
	ToolResultMessage,
	UserMessage,
} from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { dropUnreadableContextImages } from "@oh-my-pi/pi-coding-agent/session/provider-image-budget";

// This PNG decodes despite unusual IEND framing; the corrupt variant retains the signature and trailer.
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const bytes = Buffer.from(png, "base64");
const brokenPng = Buffer.concat([bytes.subarray(0, 20), bytes.subarray(40)]).toString("base64");
const inline = { type: "image", data: png, mimeType: "image/png" } satisfies ImageContent;
const broken = { ...inline, data: brokenPng };
const blob = `blob:sha256:${"a".repeat(64)}`;
const url = "https://cdn.example/shot.png";
const model = buildModel({
	id: "gpt-4.1",
	name: "GPT 4.1",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
});
const bedrock: Model = { ...model, api: "bedrock-converse-stream", provider: "amazon-bedrock" };

function user(content: (TextContent | ImageContent)[], providerPayload?: ProviderPayload): UserMessage {
	return { role: "user", content, timestamp: 0, providerPayload };
}

function tool(content: (TextContent | ImageContent)[]): ToolResultMessage {
	return { role: "toolResult", toolCallId: "call_1", toolName: "read", content, isError: false, timestamp: 0 };
}

function guard(context: Context, provider: Model = model): Promise<Context> {
	return dropUnreadableContextImages(context, provider);
}

const plain = { type: "text", text: "what is in this screenshot?" } as const;
const nativeText = { type: "input_text", text: plain.text };

function native(imageUrl: string): ProviderPayload {
	return {
		type: "openaiResponsesHistory",
		dt: true,
		items: [
			{
				type: "message",
				role: "user",
				content: [nativeText, { type: "input_image", detail: "auto", image_url: imageUrl }],
			},
		],
	};
}

describe("dropUnreadableContextImages", () => {
	test("degrades only the undecodable block and keeps sibling bytes", async () => {
		const valid = user([inline]);
		const { messages } = await guard({ messages: [valid, tool([plain, broken, inline])] });
		expect(messages[0]).toBe(valid);
		expect(messages[1]).toMatchObject({
			role: "toolResult",
			content: [plain, { type: "text", text: expect.stringContaining("image omitted") }, inline],
		});
	});

	test("degrades invalid inline data and references unsupported by the active API", async () => {
		// Bun.Image tolerates this cut JPEG, but strict provider decoders reject it.
		const jpeg = Buffer.from(await new Bun.Image(bytes).jpeg().bytes());
		const samples: [ImageContent, string][] = [
			[{ ...inline, mimeType: "image/jpeg", data: jpeg.subarray(0, -8).toString("base64") }, "truncated JPEG data"],
			[{ ...inline, data: "" }, "empty image data"],
			[{ ...broken, providerFile: { provider: "anthropic", id: "file-anthropic" } }, "image omitted"],
			[{ ...inline, data: `${png.slice(0, 20)}!${png.slice(20)}` }, "invalid base64"],
			[{ ...inline, mimeType: "image/jpeg" }, "contains image/png"],
		];
		const { messages } = await guard({ messages: [user(samples.map(([image]) => image))] });
		expect(messages[0]).toMatchObject({
			content: samples.map(([, reason]) => ({ type: "text", text: expect.stringContaining(reason) })),
		});
		const rejected = await guard({ messages: [user([{ ...broken, url }])] }, bedrock);
		expect(rejected.messages[0]).toMatchObject({
			content: [{ type: "text", text: expect.stringContaining("image omitted") }],
		});
	});

	test("keeps decodable and reference-backed blocks without decoding absent reference bytes", async () => {
		const images: ImageContent[] = [
			inline,
			{ ...inline, data: "", url },
			{
				...inline,
				data: "",
				mimeType: "application/octet-stream",
				providerFile: { provider: "openai", id: "file-abc" },
			},
		];
		const context = { messages: [user(images), tool(images)] };
		expect(await guard(context)).toBe(context);
	});

	test.each([
		[`data:image/png;base64,${brokenPng}`, "image omitted"],
		["data:image/png,", "image omitted"],
		["data:image/png,%ZZ", "image omitted"],
		[blob, "unresolved blob reference"],
	])("replaces invalid native replay images with wire-safe text (%s)", async (reference, reason) => {
		const original = user([plain], native(reference));
		const { messages } = await guard({ messages: [original] });
		const message = messages[0];
		if (message?.role !== "user") throw new Error("expected user message");
		expect(message.content).toBe(original.content);
		expect(message.providerPayload).toMatchObject({
			type: "openaiResponsesHistory",
			items: [{ content: [nativeText, { type: "input_text", text: expect.stringContaining(reason) }] }],
		});
		if (reference === blob) expect(JSON.stringify(message.providerPayload)).not.toContain(blob);
	});

	test.each([`data:image/png;base64,${png}`, url])("keeps usable native replay images (%s)", async reference => {
		const context = { messages: [user([plain], native(reference))] };
		expect(await guard(context)).toBe(context);
	});

	test.each([
		[`data:image/png;base64,${brokenPng}`, false],
		[blob, false],
		[`data:image/png;base64,${png}`, true],
	] as const)("retains only usable computer screenshots (%s)", async (reference, valid) => {
		const result: ToolResultMessage = {
			...tool([plain]),
			toolName: "computer",
			providerMetadata: {
				type: "computer",
				screenshot: { type: "computer_screenshot", image_url: reference },
				acknowledgedSafetyChecks: [],
			},
		};
		const context = { messages: [result] };
		const guarded = await guard(context);
		if (valid) expect(guarded).toBe(context);
		else {
			const message = guarded.messages[0];
			if (message?.role !== "toolResult") throw new Error("expected tool result");
			expect(message.providerMetadata).toBeUndefined();
			expect(message.content).toBe(result.content);
		}
	});
});
