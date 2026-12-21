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

it("takes image support from /v1/models for a Claude model no catalog lists yet", async () => {
	const capabilities = (supported: boolean) => ({ image_input: { supported } });
	const fetch: FetchImpl = async input =>
		String(input).endsWith("/v1/models")
			? Response.json({
					data: [
						{ type: "model", id: "claude-test-sees", capabilities: capabilities(true) },
						{ type: "model", id: "claude-test-blind", capabilities: capabilities(false) },
						{ type: "model", id: "claude-test-unknown", capabilities: null },
					],
				})
			: new Response(null, { status: 404 });
	const models = await anthropicModelManagerOptions({ apiKey: "sk-ant-test", fetch }).fetchDynamicModels?.();
	expect(Object.fromEntries(models?.map(model => [model.id, model.input]) ?? [])).toEqual({
		"claude-test-sees": ["text", "image"],
		"claude-test-blind": ["text"],
		"claude-test-unknown": ["text"],
	});
});
