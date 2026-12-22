import { expect, it } from "bun:test";
import { anthropicModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

it("discovers /v1/models from a bare host and merges vision for bundled and unbundled Claude", async () => {
	const baseUrl = "https://api.anthropic.com";
	const catalog = "https://catalog.stencil.so/models.json.zstd";
	const bundled = "claude-opus-5";
	const fresh = "claude-test-vision-1";
	const requests: string[] = [];
	const fetch: FetchImpl = async input => {
		const url = String(input);
		requests.push(url);
		if (url === `${baseUrl}/v1/models`)
			return Response.json({ data: [bundled, fresh].map(id => ({ type: "model", id, display_name: id })) });
		if (url === catalog)
			return Response.json({
				anthropic: {
					models: {
						[fresh]: { tool_call: true, reasoning: true, modalities: { input: ["text", "image"] } },
					},
				},
			});
		return new Response(null, { status: 404 });
	};
	const models = await anthropicModelManagerOptions({ apiKey: "sk-ant-test", baseUrl, fetch }).fetchDynamicModels?.();
	expect(requests.sort()).toEqual([`${baseUrl}/v1/models`, catalog]);
	for (const id of [bundled, fresh]) {
		expect(models?.find(model => model.id === id)).toMatchObject({ baseUrl, input: ["text", "image"] });
	}
});

it("gives a Claude model no catalog knows yet the limits and image input /v1/models reports", async () => {
	const baseUrl = "https://api.anthropic.com";
	const bundled = "claude-opus-5";
	const unlisted = "claude-test-unlisted-1";
	const fetch: FetchImpl = async input => {
		if (String(input) !== `${baseUrl}/v1/models`) return new Response(null, { status: 404 });
		return Response.json({
			data: [bundled, unlisted].map(id => ({
				type: "model",
				id,
				display_name: id,
				max_input_tokens: 700_000,
				max_tokens: 90_000,
				capabilities: { image_input: { supported: true } },
			})),
		});
	};
	const models = await anthropicModelManagerOptions({ apiKey: "sk-ant-test", baseUrl, fetch }).fetchDynamicModels?.();
	expect(models?.find(model => model.id === unlisted)).toMatchObject({
		contextWindow: 700_000,
		maxTokens: 90_000,
		input: ["text", "image"],
	});
	// Bundled limits outrank the endpoint's.
	expect(models?.find(model => model.id === bundled)).toMatchObject({ contextWindow: 1_000_000, maxTokens: 128_000 });
});
