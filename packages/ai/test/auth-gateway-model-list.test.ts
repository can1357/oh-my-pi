import { expect, test } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { startGateway } from "./helpers/tai7";

test("model listing exposes one provider-qualified route per upstream model", async () => {
	const anthropic = createMockModel({ provider: "anthropic", id: "shared-model" });
	const devin = createMockModel({ provider: "devin", id: "shared-model" });
	await using gw = await startGateway({ bearerTokens: [], listModels: () => [anthropic, anthropic, devin, devin] });
	const response = await fetch(`${gw.url}/v1/models`);
	expect(response.status).toBe(200);
	const row = (provider: string) => ({
		id: `${provider}/shared-model`,
		object: "model",
		owned_by: provider,
		api: "mock",
		display_name: "shared-model",
		context_length: 200_000,
		max_output_tokens: 32_768,
		input_modalities: ["text"],
	});
	expect(await response.json()).toEqual({ object: "list", data: [row("anthropic"), row("devin")] });
});

test("model listings advertise audio and video only where the upstream transport sends them", async () => {
	const all = ["text", "image", "audio", "video"] as Model<Api>["input"];
	const gemini: Model<Api> = {
		...createMockModel({ provider: "google", id: "gemini-4-neon" }),
		api: "google-generative-ai",
		input: all,
	};
	// Anthropic Messages flattens audio and video to placeholders, so listing them would lose the media.
	const claude: Model<Api> = {
		...createMockModel({ provider: "anthropic", id: "claude-media" }),
		api: "anthropic-messages",
		input: all,
	};
	await using gw = await startGateway({ bearerTokens: [], listModels: () => [gemini, claude] });
	const openaiList = (await (await fetch(`${gw.url}/v1/models`)).json()) as {
		data: Array<{ id: string; input_modalities: string[] }>;
	};
	// `/v1/models` also stays below video: the chat parsers take no video parts.
	expect(openaiList.data.map(row => [row.id, row.input_modalities])).toEqual([
		["google/gemini-4-neon", ["text", "image", "audio"]],
		["anthropic/claude-media", ["text", "image"]],
	]);

	const piList = (await (await fetch(`${gw.url}/v1/pi/models`)).json()) as {
		models: Array<{ id: string; input: string[] }>;
	};
	expect(piList.models.map(model => [model.id, model.input])).toEqual([
		["gemini-4-neon", ["text", "image", "audio", "video"]],
		["claude-media", ["text", "image"]],
	]);
});
