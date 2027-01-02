import { describe, expect, it } from "bun:test";
import { hasKnownNativeToolCalls } from "@oh-my-pi/pi-catalog/compat/native-tool-calls";
import { getBundledModels, getBundledProviders } from "@oh-my-pi/pi-catalog/models";
import type { Model } from "@oh-my-pi/pi-catalog/types";

const models = (provider: string) =>
	getBundledModels(provider as Parameters<typeof getBundledModels>[0]) as readonly Model[];

describe("hasKnownNativeToolCalls", () => {
	it.each([
		"openai",
		"openai-codex",
		"anthropic",
		"google",
		"deepseek",
		"moonshot",
		"kimi-code",
		"kimi-code-global",
		"xai",
		"xai-oauth",
	])("holds for every bundled model on %s's own endpoint, and for none behind a custom base URL", provider => {
		const bundled = models(provider);
		expect(bundled.length).toBeGreaterThan(0);
		expect(bundled.filter(model => !hasKnownNativeToolCalls(model)).map(model => model.id)).toEqual([]);
		const rerouted = bundled.map(model => ({ ...model, baseUrl: "http://127.0.0.1:8000/v1" }));
		expect(rerouted.filter(hasKnownNativeToolCalls)).toEqual([]);
	});

	it("leaves the same model lines unknown on third-party hosts", () => {
		expect(getBundledProviders()).toContain("openrouter");
		expect(models("openrouter").filter(hasKnownNativeToolCalls)).toEqual([]);
	});
});
