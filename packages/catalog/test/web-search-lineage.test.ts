import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import type { Api, ModelSpec, WebSearchGrounding } from "@oh-my-pi/pi-catalog/types";
import { spec } from "./helpers/ucatalog2";

const proxy = (id: string, api: Api, overrides: Partial<ModelSpec<Api>> = {}) =>
	buildModel(spec(api, "my-proxy", id, { baseUrl: "https://proxy.example/v1", ...overrides }));

describe("hosted web search follows model lineage and transport", () => {
	it.each<[string, Api, WebSearchGrounding | undefined]>([
		["gpt-5.6-sol", "openai-responses", "openai"],
		["claude-sonnet-4-5", "anthropic-messages", "anthropic"],
		["gemini-2.5-flash", "google-generative-ai", "gemini"],
		["gpt-5.6-sol", "openai-completions", undefined],
		["gpt-4o", "openai-responses", undefined],
		["claude-3-5-haiku", "anthropic-messages", undefined],
	])("%s on a custom %s proxy grants %p", (id, api, grounding) => {
		expect(proxy(id, api).webSearch).toBe(grounding);
	});

	it.each(["openai-responses", "openai-codex-responses"] as const)(
		"replaces stale proxy tool targets with the current lineage policy on %s",
		api => {
			const stale = { webSearchModel: "gpt-5.6-luna", hostedImage: false, imageModel: "gpt-image-1" };
			expect(proxy("gpt-5.6-sol", api, stale)).toMatchObject({
				webSearchModel: "gpt-6-luna",
				hostedImage: true,
				imageModel: "gpt-image-2",
			});
		},
	);

	it("replaces a retired Anthropic proxy search target with the lineage target", () => {
		const model = proxy("claude-opus-4-5", "anthropic-messages", { webSearchModel: "claude-3-5-haiku" });
		expect(model.webSearchModel).toBe("claude-haiku-4-5");
	});

	it.each<[string, string, Api, WebSearchGrounding | undefined]>([
		["minimax-code", "MiniMax-M4", "anthropic-messages", "minimax"],
	])("a %s model %s on %s grants %p", (provider, id, api, grounding) => {
		expect(buildModel(spec(api, provider, id)).webSearch).toBe(grounding);
	});
});

describe("bundled MiniMax Token Plan grounding", () => {
	it.each([
		["minimax-code", "minimax"],
		["minimax-code-cn", "minimax-cn"],
	] as const)("grounds every %s row and keeps %s's scores for shared ids", (plan, payg) => {
		const rows = getBundledModels(plan);
		expect(rows.filter(model => model.webSearch !== "minimax").map(model => model.id)).toEqual([]);
		const peers = new Map(getBundledModels(payg).map(model => [model.id, model]));
		const shared = rows.filter(model => peers.has(model.id));
		expect(shared.map(model => [model.id, model.int, model.tps])).toEqual(
			shared.map(model => [model.id, peers.get(model.id)?.int, peers.get(model.id)?.tps]),
		);
	});
});
