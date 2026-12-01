import { describe, expect, it } from "bun:test";
import * as AIError from "../src/error";
import { generateImage, type ImageInput } from "../src/images";
import type { FetchImpl } from "../src/types";
import { type CapturedRequest, captureFetch, factoryModel, WORKOS_TOKEN, workosJwt } from "./helpers/factory-droid";

const IMAGE = Buffer.from("png bytes").toString("base64");
const GPT = "gpt-image-2.5-flare";
const GEMINI = "gemini-3-pro-image-preview";
const imagesResponse = { data: [{ b64_json: IMAGE }], usage: { input_tokens: 18, output_tokens: 229 } };
const png = (data = IMAGE): ImageInput => ({ data, mimeType: "image/png" });

/** Fake Images endpoint answering every request with one JSON body and status. */
function jsonFetch(captured: CapturedRequest[], body: unknown = imagesResponse, status = 200): FetchImpl {
	return async (url, init) => {
		const headers: Record<string, string> = {};
		for (const [key, value] of new Headers(init?.headers)) headers[key] = value;
		captured.push({ url: String(url), headers, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
		return Response.json(body, { status });
	};
}

/** Gemini stream answering one inline PNG with `finishReason`. */
function geminiFetch(captured: CapturedRequest[], finishReason?: string, usageMetadata?: object): FetchImpl {
	const parts = [{ inlineData: { mimeType: "image/png", data: IMAGE } }];
	return captureFetch(captured, [
		JSON.stringify({ candidates: [{ content: { parts }, finishReason }], usageMetadata }),
	]);
}

function generate(
	model: string,
	input: { prompt: string; inputImages?: ImageInput[]; count?: number },
	fetch: FetchImpl,
) {
	return generateImage(factoryModel(model), input, { apiKey: WORKOS_TOKEN, fetch });
}

describe("Factory Droid image generation", () => {
	it("generates GPT images through the proxy's Images route with chat's identity", async () => {
		const captured: CapturedRequest[] = [];
		const result = await generateImage(
			factoryModel(GPT),
			{ prompt: "a red circle", count: 1 },
			{ apiKey: WORKOS_TOKEN, fetch: jsonFetch(captured), sessionId: "session-1" },
		);
		expect(captured).toHaveLength(1);
		const [request] = captured;
		expect(request.url).toBe("https://api.factory.ai/api/llm/o/v1/images/generations");
		expect(Object.keys(request.body).sort()).toEqual(["instructions", "model", "n", "prompt"]);
		expect(request.body).toMatchObject({ model: GPT, prompt: "a red circle", n: 1 });
		expect(String(request.body.instructions)).toContain("Droid");
		expect(request.headers).toMatchObject({
			authorization: `Bearer ${WORKOS_TOKEN}`,
			"x-api-provider": "openai",
			"x-factory-client": "cli",
			"x-factory-request-surface": "cli_tui",
			"x-factory-org-id": "org-1",
		});
		expect(request.headers["user-agent"]).toStartWith("factory-cli/");
		// Chat's route identity: the OpenAI platform org.
		expect(request.headers["openai-platform"]).toStartWith("org-");
		expect(result.images).toEqual([png()]);
		expect(result.usage).toMatchObject({ input: 18, output: 229 });
	});

	it("edits with inline, case-normalized reference images on the JSON edits route", async () => {
		const captured: CapturedRequest[] = [];
		const inputImages = [png(), { data: IMAGE, mimeType: "image/jpeg" }, { data: IMAGE, mimeType: "image/PNG" }];
		await generate("gpt-image-2.5-sunburst", { prompt: "make it blue", inputImages }, jsonFetch(captured));
		expect(captured[0].url).toBe("https://api.factory.ai/api/llm/o/v1/images/edits");
		expect(captured[0].body.input_images).toEqual([
			{ media_type: "image/png", data: IMAGE },
			{ media_type: "image/jpeg", data: IMAGE },
			{ media_type: "image/png", data: IMAGE },
		]);
	});

	const oversized = png(Buffer.alloc(5 * 1024 * 1024 + 1).toString("base64"));
	it.each<{ label: string; model: string; inputImages: ImageInput[] }>([
		{ label: "more than 16 references", model: GPT, inputImages: Array.from({ length: 17 }, () => png()) },
		{
			label: "a reference type the edits contract rejects",
			model: GPT,
			inputImages: [{ data: IMAGE, mimeType: "image/gif" }],
		},
		{ label: `a reference over 5 MiB on ${GPT}`, model: GPT, inputImages: [oversized] },
		{ label: `a reference over 5 MiB on ${GEMINI}`, model: GEMINI, inputImages: [oversized] },
		// Factory chat models cannot generate images.
		{ label: "a chat model", model: "kimi-k3", inputImages: [] },
	])("rejects $label before sending", async ({ model, inputImages }) => {
		const captured: CapturedRequest[] = [];
		await expect(generate(model, { prompt: "edit", inputImages }, jsonFetch(captured))).rejects.toBeInstanceOf(
			AIError.ValidationError,
		);
		expect(captured).toHaveLength(0);
	});

	it("generates Gemini images on the native route with TEXT and IMAGE output and an edit directive", async () => {
		const captured: CapturedRequest[] = [];
		const usage = { promptTokenCount: 23, candidatesTokenCount: 1120 };
		const result = await generate(
			GEMINI,
			{ prompt: "a lighthouse", inputImages: [png()] },
			geminiFetch(captured, "STOP", usage),
		);
		const [request] = captured;
		expect(request.url).toBe("https://api.factory.ai/api/llm/g/v1/generate");
		expect(request.headers["x-api-provider"]).toBe("google");
		// Chat's route identity: Gemini's session lock.
		expect(request.headers["x-provider-routing-source"]).toBe("session_lock");
		const config = request.body.generationConfig as Record<string, unknown>;
		expect(config.responseModalities).toEqual(["TEXT", "IMAGE"]);
		// Gemini image models reject thinking configuration.
		expect(config).not.toHaveProperty("thinkingConfig");
		// Edit mode: identity first, then the directive that keeps the references as the subject.
		expect(request.body.systemInstruction).toEqual({
			parts: [{ text: expect.stringMatching(/^You are Droid.* Treat those images as the subject to change/) }],
		});
		// The edit instruction says the references follow the description, so the prompt leads.
		expect(request.body.contents).toEqual([
			{ role: "user", parts: [{ text: "a lighthouse" }, { inlineData: { data: IMAGE, mimeType: "image/png" } }] },
		]);
		expect(result.images).toEqual([png()]);
		expect(result.usage).toMatchObject({ input: 23, output: 1120 });
	});

	it("sends the generate directive when there are no references", async () => {
		const captured: CapturedRequest[] = [];
		await generate(GEMINI, { prompt: "a lighthouse" }, geminiFetch(captured, "STOP"));
		expect(captured[0].body.systemInstruction).toEqual({
			parts: [{ text: expect.stringMatching(/^You are Droid.* faithfully matches the description/) }],
		});
		expect(JSON.stringify(captured[0].body.systemInstruction)).not.toContain("Treat those images");
	});

	it("fails with the block reason when Gemini blocks the prompt", async () => {
		const blocked = captureFetch([], [JSON.stringify({ promptFeedback: { blockReason: "OTHER" } })]);
		const error = await generate(GEMINI, { prompt: "a circle" }, blocked).catch((caught: unknown) => caught);
		// A response error, not an HTTP error: the tool reports it instead of trying the next model.
		expect(error).toBeInstanceOf(AIError.ProviderResponseError);
		expect(error).not.toBeInstanceOf(AIError.ProviderHttpError);
		expect((error as Error).message).toContain("blocked (OTHER)");
	});

	it.each<{ label: string; model: string; fetch: FetchImpl }>([
		{
			label: "the Gemini stream ends before a finish reason, even after an image",
			model: GEMINI,
			fetch: geminiFetch([]),
		},
		{
			label: "the Gemini stream stops for a non-terminal reason, even after an image",
			model: GEMINI,
			fetch: geminiFetch([], "MAX_TOKENS"),
		},
		{ label: "the Images route answers 200 with no image", model: GPT, fetch: jsonFetch([], { data: [] }) },
	])("fails when $label", async ({ model, fetch }) => {
		await expect(generate(model, { prompt: "a lighthouse" }, fetch)).rejects.toBeInstanceOf(
			AIError.ProviderResponseError,
		);
	});

	it("sends the model's configured headers beside Factory's identity", async () => {
		const captured: CapturedRequest[] = [];
		const model = { ...factoryModel(GPT), headers: { "x-gateway-key": "gw" } };
		await generateImage(model, { prompt: "a cat" }, { apiKey: WORKOS_TOKEN, fetch: jsonFetch(captured) });
		expect(captured[0].headers["x-gateway-key"]).toBe("gw");
		expect(captured[0].headers["x-api-provider"]).toBe("openai");
	});

	it("sends a rotated sibling's request to that account's region host", async () => {
		const urls: string[] = [];
		const euToken = workosJwt({ external_org_id: "org-eu" });
		let calls = 0;
		const result = await generateImage(
			factoryModel(GPT),
			{ prompt: "a cat" },
			{
				apiKey: () =>
					calls++ === 0
						? { apiKey: WORKOS_TOKEN, oauthIdentity: { region: "global", inferenceRegion: "global" } }
						: { apiKey: euToken, oauthIdentity: { region: "eu", inferenceRegion: "eu", orgId: "org-eu" } },
				fetch: async url => {
					urls.push(String(url));
					return String(url).startsWith("https://api.factory.ai")
						? Response.json({ detail: "usage limit reached" }, { status: 429 })
						: Response.json(imagesResponse);
				},
			},
		);
		expect(urls).toEqual([
			"https://api.factory.ai/api/llm/o/v1/images/generations",
			"https://api.eu.factory.ai/api/llm/o/v1/images/generations",
		]);
		expect(result.images).toHaveLength(1);
	});

	it("maps a proxy rejection to a provider HTTP error carrying Factory's reason", async () => {
		const rejected = jsonFetch([], { detail: "Image generation is disabled" }, 403);
		const error = await generate(GPT, { prompt: "a cat" }, rejected).catch((caught: unknown) => caught);
		// The tool's fallback chain moves to the next image model on provider HTTP errors.
		expect(error).toBeInstanceOf(AIError.ProviderHttpError);
		expect((error as AIError.ProviderHttpError).status).toBe(403);
		expect((error as Error).message).toContain("Image generation is disabled");
	});
});
