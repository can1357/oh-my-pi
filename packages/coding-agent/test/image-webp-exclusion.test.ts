import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Api, ImageContent, Message, Model, UserMessage } from "@oh-my-pi/pi-ai";
import { buildResponsesInput } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionProviderBoundary } from "@oh-my-pi/pi-coding-agent/session/session-provider-boundary";
import {
	normalizeModelContextImages,
	normalizeModelContextMessages,
} from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { modelLacksWebpSupport, webpExclusionForModel } from "@oh-my-pi/pi-coding-agent/utils/image-input";

// 1x1 red PNG seed, upscaled + re-encoded as WebP at test time so no binary
// fixture is checked in. Bun.Image sniffs format from bytes.
const RED_1X1_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

async function makeRedWebP(width: number, height: number): Promise<string> {
	const seed = Buffer.from(RED_1X1_PNG_BASE64, "base64");
	const upscaled = await new Bun.Image(seed)
		.resize(width, height, { filter: "nearest" })
		.webp({ quality: 90 })
		.bytes();
	return Buffer.from(upscaled).toBase64();
}

function buildLocalVisionModel(provider: string, api: Api = "openai-completions"): Model {
	return buildModel({
		id: "local-vision",
		name: "Local vision",
		api,
		provider,
		baseUrl: "http://localhost:8001/v1",
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
	});
}

function buildStbVisionModel(provider: string, api: Api = "openai-completions"): Model {
	return buildModel({
		...buildLocalVisionModel(provider, api),
		imageInputDecoder: "stb",
	});
}

const stb = buildStbVisionModel("managed-primary");
const corrupt = {
	type: "image",
	data: Buffer.from("RIFF0000WEBPcorrupt").toBase64(),
	mimeType: "image/webp",
} satisfies ImageContent;

function persistedToolResult(content: unknown[]): Message {
	return {
		role: "toolResult",
		toolCallId: "read-1",
		toolName: "read",
		content,
		isError: false,
		timestamp: 1,
	} as Message;
}

describe("modelLacksWebpSupport", () => {
	test.each([
		{ provider: "ollama", api: "openai-responses" },
		{ provider: "ollama-cloud", api: "ollama-chat" },
		{ provider: "custom-ollama", api: "ollama-chat" },
		...["llama.cpp", "lm-studio", "local-server"].map(provider => ({ provider, api: "openai-completions" as const })),
		{ provider: "custom-stb", api: "openai-completions", imageInputDecoder: "stb" },
	] satisfies NonNullable<Parameters<typeof modelLacksWebpSupport>[0]>[])("excludes WebP for $provider", model => {
		expect(modelLacksWebpSupport(model)).toBe(true);
		expect(webpExclusionForModel(model)).toBe(true);
	});

	test("leaves the environment fallback active for capable APIs and unknown models", () => {
		for (const model of [
			{ provider: "anthropic", api: "anthropic-messages" },
			{ provider: "openai", api: "openai-responses" },
			undefined,
		] as const) {
			expect(modelLacksWebpSupport(model)).toBe(false);
			expect(webpExclusionForModel(model)).toBeUndefined();
		}
	});
});

describe("normalizeModelContextImages model-aware WebP exclusion", () => {
	const prior = Bun.env.OMP_NO_WEBP;

	beforeEach(() => {
		delete (Bun.env as Record<string, string | undefined>).OMP_NO_WEBP;
	});

	afterEach(() => {
		if (prior === undefined) delete (Bun.env as Record<string, string | undefined>).OMP_NO_WEBP;
		else Bun.env.OMP_NO_WEBP = prior;
	});

	test.each(["ollama-cloud", "anthropic"] as const)("normalizes image encoding for %s", async provider => {
		const [model] = getBundledModels(provider);
		const webp = { type: "image" as const, data: await makeRedWebP(200, 200), mimeType: "image/webp" };
		const result = await normalizeModelContextImages([webp], { model, autoResize: true });
		const expected = provider === "anthropic" ? ["image/webp"] : ["image/png", "image/jpeg"];
		expect(result).toHaveLength(1);
		expect(expected).toContain(result![0]!.mimeType);
	});

	test("honors resize options when caching STB image normalization", async () => {
		const webp = { type: "image" as const, data: await makeRedWebP(400, 400), mimeType: "image/webp" };
		const model = stb;

		const first = await normalizeModelContextImages([webp], {
			model,
			resize: { maxWidth: 120, maxHeight: 120, minDimension: 1 },
			autoResize: true,
		});
		const second = await normalizeModelContextImages([webp], {
			model,
			resize: { maxWidth: 60, maxHeight: 60, minDimension: 1 },
			autoResize: true,
		});
		const firstMetadata = await new Bun.Image(Buffer.from(first![0]!.data, "base64")).metadata();
		const secondMetadata = await new Bun.Image(Buffer.from(second![0]!.data, "base64")).metadata();

		expect(firstMetadata.width).toBe(120);
		expect(secondMetadata.width).toBe(60);
	});

	test("preserves an undecodable WebP attachment slot for provider-boundary omission", async () => {
		const result = await normalizeModelContextImages([corrupt], {
			model: stb,
			autoResize: true,
		});

		expect(result).toEqual([corrupt]);
	});

	test("keeps custom-message image slots aligned when one WebP is undecodable", async () => {
		const validPng = {
			type: "image" as const,
			data: RED_1X1_PNG_BASE64,
			mimeType: "image/png",
		};
		const message: CustomMessage = {
			role: "custom",
			customType: "image-audit",
			content: [corrupt, { type: "text", text: "between images" }, validPng],
			display: false,
			timestamp: 1,
		};
		const boundary = new SessionProviderBoundary({
			model: () => stb,
			settings: Settings.isolated(),
		} as never);

		const normalized = await boundary.normalizeAgentMessageImages(message);

		expect(normalized.content).not.toBeString();
		if (typeof normalized.content === "string") throw new Error("Expected block content");
		expect(normalized.content.map(part => part?.type)).toEqual(["image", "text", "image"]);
		expect(normalized.content[0]).toBe(corrupt);
	});

	test("rewrites resumed tool-result WebP blocks at the STB provider boundary", async () => {
		const original = {
			type: "image" as const,
			data: await makeRedWebP(200, 200),
			// Exercise byte sniffing as well as declared-MIME handling.
			mimeType: "image/png",
			detail: "original" as const,
		};
		const messages = [persistedToolResult([{ type: "text", text: "screenshot" }, original])];
		const result = await normalizeModelContextMessages(messages, stb, true);
		const resultMessage = result[0]!;
		expect(resultMessage.role).toBe("toolResult");
		if (resultMessage.role !== "toolResult") throw new Error("Expected tool result message");
		const image = resultMessage.content[1]!;

		expect(image.type).toBe("image");
		if (image.type !== "image") throw new Error("Expected normalized image block");
		expect(image.mimeType).not.toBe("image/webp");
		expect(["image/png", "image/jpeg"]).toContain(image.mimeType);
		expect(Buffer.from(image.data.slice(0, 16), "base64").toString("ascii", 8, 12)).not.toBe("WEBP");
		expect(image.detail).toBe("original");
		// Provider-boundary normalization is ephemeral; persisted history is not mutated.
		expect(messages[0]).toMatchObject({ content: [{ type: "text", text: "screenshot" }, original] });
	});

	test.each([false, true])("rewrites native Responses replay WebP (also in generic content: %s)", async shared => {
		const model = buildStbVisionModel("managed-primary", "openai-responses");
		const webp: ImageContent = { type: "image", data: await makeRedWebP(200, 200), mimeType: "image/webp" };
		const providerPayload = {
			type: "openaiResponsesHistory" as const,
			provider: model.provider,
			dt: true,
			items: [
				{
					type: "message",
					role: "user",
					content: [{ type: "input_image", image_url: `data:image/webp;base64,${webp.data}` }],
				},
			],
		};
		const message: UserMessage = {
			role: "user",
			content: shared ? [webp] : "inspect native image",
			providerPayload,
			timestamp: 1,
		};
		const messages = await normalizeModelContextMessages([message], model, true);
		const normalized = messages[0];
		if (normalized?.role !== "user") throw new Error("Expected user message");
		expect(normalized.providerPayload).not.toBe(providerPayload);
		expect(JSON.stringify(normalized.providerPayload)).not.toContain(webp.data);
		expect(message.providerPayload).toBe(providerPayload);
		if (!shared) expect(normalized.content).toBe(message.content);

		const wire = JSON.stringify(
			buildResponsesInput({
				model,
				context: { messages },
				strictResponsesPairing: false,
				supportsImageDetailOriginal: true,
				nativeHistory: { replay: true, filterReasoning: false },
			}),
		);
		expect(wire).toContain("input_image");
		expect(wire).not.toContain("image/webp");
		expect(wire).not.toContain(webp.data);
	});

	test("keeps a WebP retained only in native Responses history at full size when autoResize is off", async () => {
		const model = buildStbVisionModel("managed-primary", "openai-responses");
		const webp = await makeRedWebP(2048, 1024);
		const providerPayload = {
			type: "openaiResponsesHistory" as const,
			provider: model.provider,
			dt: true,
			items: [
				{
					type: "message",
					role: "user",
					content: [{ type: "input_image", image_url: `data:image/webp;base64,${webp}` }],
				},
			],
		};
		const message: Message = { role: "user", content: "inspect native image", providerPayload, timestamp: 1 };

		const messages = await normalizeModelContextMessages([message], model, false);
		const replayed = new RegExp("data:(image/[a-z]+);base64,([A-Za-z0-9+/=]+)").exec(JSON.stringify(messages[0]));
		if (!replayed) throw new Error("Expected a replayed native image");
		expect(replayed[1]).not.toBe("image/webp");
		const metadata = await new Bun.Image(Buffer.from(replayed[2]!, "base64")).metadata();
		expect({ width: metadata.width, height: metadata.height }).toEqual({ width: 2048, height: 1024 });
	});

	test("replaces undecodable historical WebP with an omission even with malformed MIME metadata", async () => {
		const images = [corrupt, ...[undefined, null, 42].map(mimeType => ({ ...corrupt, mimeType }))];
		const messages = [persistedToolResult(images)];
		const result = await normalizeModelContextMessages(messages, stb, true);
		expect(result[0]).toMatchObject({
			role: "toolResult",
			content: images.map(() => ({
				type: "text",
				text: "[image omitted: WebP could not be decoded for this model]",
			})),
		});
		expect<unknown>(messages[0]?.content).toBe(images);
	});

	test("does not throw or modify persisted blocks with nonstring data", async () => {
		const images = [undefined, null, 42].map(data => ({ ...corrupt, data }));
		const messages = [persistedToolResult(images)];
		expect(await normalizeModelContextMessages(messages, stb, true)).toBe(messages);
		expect<unknown>(messages[0]?.content).toBe(images);
	});
});
