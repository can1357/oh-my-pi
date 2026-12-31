import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { promptCacheRefresh } from "@oh-my-pi/pi-catalog/compat/prompt-cache-refresh";
import type { Api } from "@oh-my-pi/pi-catalog/types";
import { spec } from "./helpers/ucatalog2";

test("prompt-cache refresh method per endpoint", () => {
	const anthropic = buildModel(
		spec("anthropic-messages", "anthropic", "claude-sonnet-5", {
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
		}),
	);
	const bedrock = buildModel(
		spec("bedrock-converse-stream", "amazon-bedrock", "eu.anthropic.claude-opus-5-5", {
			baseUrl: "https://bedrock-runtime.eu-west-1.amazonaws.com",
			reasoning: true,
		}),
	);
	const openrouter = buildModel(
		spec("openai-completions", "openrouter", "anthropic/claude-sonnet-5", {
			baseUrl: "https://openrouter.ai/api/v1",
			reasoning: true,
		}),
	);
	expect(promptCacheRefresh(anthropic)).toBe("prewarm");
	expect(promptCacheRefresh({ ...anthropic, baseUrl: "https://claude-proxy.example" })).toBeUndefined();
	expect(promptCacheRefresh(bedrock)).toBe("replay");
	expect(promptCacheRefresh(openrouter)).toBeUndefined();

	// Only Messages has a request that refreshes without generating.
	const stencil = (api: Api, wireApi?: Api) =>
		promptCacheRefresh(
			buildModel(
				spec(api, "stencil", "anthropic/claude-opus-5-6", {
					baseUrl: "https://cloud.stencil.so",
					reasoning: true,
					wireApi,
				}),
			),
		);
	expect(stencil("anthropic-messages")).toBe("prewarm");
	expect(stencil("openai-completions")).toBeUndefined();
	// A relay under a custom api refreshes as the wire it names.
	expect(stencil("acme-relay-api", "anthropic-messages")).toBe("prewarm");
	expect(stencil("acme-relay-api")).toBeUndefined();
});
