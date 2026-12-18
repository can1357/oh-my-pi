import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModels, getBundledProviders } from "@oh-my-pi/pi-catalog/models";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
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

	it.each<[string, WebSearchGrounding | undefined]>([
		["mistral-medium-latest", "mistral"],
		["devstral-medium-latest", "mistral"],
		["zai-glm-5-3", undefined],
		["open-mistral-7b", undefined],
		["voxtral-small-latest", undefined],
	])("the mistral provider grants %s %p", (id, grounding) => {
		expect(buildModel(spec("openai-completions", "mistral", id)).webSearch).toBe(grounding);
	});

	it("bundled rows carry the grounding their rules grant, since runtime never rebuilds them", () => {
		const unbaked: string[] = [];
		for (const provider of getBundledProviders()) {
			for (const model of getBundledModels(provider)) {
				const grounding = buildModel(toModelSpec(model)).webSearch;
				if (grounding !== model.webSearch) unbaked.push(`${provider}/${model.id}: ${grounding}`);
			}
		}
		expect(unbaked).toEqual([]);
	});
});
