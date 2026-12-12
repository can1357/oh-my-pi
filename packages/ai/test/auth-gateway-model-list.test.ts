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

test("model listing keeps /v1/models at text, image, and audio while /v1/pi/models preserves video", async () => {
	const omni: Model<Api> = {
		...createMockModel({ provider: "google", id: "gemini-4-neon" }),
		input: ["text", "image", "audio", "video"],
	};
	await using gw = await startGateway({ bearerTokens: [], listModels: () => [omni] });
	const openaiList = (await (await fetch(`${gw.url}/v1/models`)).json()) as {
		data: Array<{ input_modalities: string[] }>;
	};
	expect(openaiList.data[0].input_modalities).toEqual(["text", "image", "audio"]);

	const piList = (await (await fetch(`${gw.url}/v1/pi/models`)).json()) as {
		models: Array<{ input: string[] }>;
	};
	expect(piList.models[0].input).toEqual(["text", "image", "audio", "video"]);
});
