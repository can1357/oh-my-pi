import { expect, test, vi } from "bun:test";
import { fixtureModel } from "./helpers/ucatalog1";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { singularityApiDevModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import {
	SINGULARITYAPI_DEV_API_BASE_URL,
	normalizeSingularityApiBaseUrl,
} from "@oh-my-pi/pi-catalog/wire/singularityapi";

const provider = "singularityapi-dev";
const baseUrl = SINGULARITYAPI_DEV_API_BASE_URL;
const key = "sk-sapi-test";
const flash = "deepseek-v4-flash";
const image = "gpt-image-2";
const url = `${baseUrl}/models`;

function host(status = 200) {
	const calls: [string, string | null][] = [];
	const fetch: FetchImpl = async (input, init) => {
		calls.push([String(input), new Headers(init?.headers).get("authorization")]);
		if (status !== 200) return Response.json({ error: { message: "Invalid API key." } }, { status });
		return Response.json({
			data: [
				{
					id: flash,
					capabilities: [
						{
							endpoint: "/v1/chat/completions",
							context_window_tokens: 1_000_000,
							maximum_output_tokens: 384_000,
							pricing: { input_per_million_usd: "0.081000000000", output_per_million_usd: "0.162000000000" },
						},
					],
				},
				{ id: image, capabilities: [{ endpoint: "/v1/images/generations", pricing: {} }] },
			],
		});
	};
	return { calls, fetch };
}

function built(id: string) {
	return buildModel(
		fixtureModel(id, "openai-completions", provider, {
			baseUrl,
			reasoning: false,
			contextWindow: null,
			maxTokens: null,
		}),
	);
}

test("authenticates discovery and derives chat limits and tariffs or image transport from capabilities", async () => {
	const { calls, fetch } = host();
	const models = await singularityApiDevModelManagerOptions({ apiKey: key, fetch }).fetchDynamicModels?.();
	expect(calls).toEqual([[url, `Bearer ${key}`]]);
	expect(models?.find(model => model.id === flash)).toMatchObject({
		api: "openai-completions",
		contextWindow: 1_000_000,
		maxTokens: 384_000,
		cost: { input: 0.081, output: 0.162, cacheRead: 0, cacheWrite: 0 },
	});
	expect(models?.find(model => model.id === image)).toMatchObject({
		api: "openai-images",
		kind: "image",
		supportsTools: false,
	});
	expect(singularityApiDevModelManagerOptions({}).fetchDynamicModels).toBeUndefined();
});

const vendorLadder = ["low", "medium", "high"];
const gptLadder = [...vendorLadder, "xhigh", "max"];
test.each([
	[flash, vendorLadder],
	["deepseek-v4-flash-0731", vendorLadder],
	["deepseek-v4-pro", vendorLadder],
	["gpt-5.6-sol", gptLadder],
])("builds %s with its accepted effort ladder rather than the reserved lane ladder", (id, efforts) => {
	const model = built(id);
	expect(model).toMatchObject({
		reasoning: true,
		thinking: { mode: "effort", efforts },
		compat: { maxTokensField: "max_tokens", reasoningDisableMode: "none-effort" },
	});
	if (id.startsWith("deepseek"))
		expect(model.compat).toMatchObject({ reasoningContentField: "reasoning_content", supportsToolChoice: false });
});

test("does not invent efforts for unreviewed specs, and marks known bare image ids", () => {
	const unknown = built("kimi-k2.7-code");
	expect(unknown.compat.maxTokensField).toBe("max_tokens");
	expect(unknown.reasoning).toBe(false);
	expect(unknown.thinking).toBeUndefined();
	for (const id of ["flux-1-schnell", image]) expect(built(id).kind).toBe("image");
});

test.each([200, 401])("validates a pasted dashboard key at /models (%d)", async status => {
	const { calls, fetch } = host(status);
	const login = getProviderDefinition(provider)?.login;
	if (!login) throw new Error("Missing gateway login");
	const onAuth = vi.fn();
	const result = login({ onAuth, onPrompt: async () => `  Bearer ${key}  `, fetch });
	if (status === 200) await expect(result).resolves.toBe(key);
	else await expect(result).rejects.toThrow();
	expect(onAuth).toHaveBeenCalledWith(expect.objectContaining({ url: "https://app.singularityapi.dev" }));
	expect(calls).toEqual([[url, `Bearer ${key}`]]);
});

test("keys both cache paths by credential and the normalized default endpoint", () => {
	const apiKey = key;
	const canonical = resolveModelCacheProviderId(provider, { apiKey, baseUrl });
	for (const override of [undefined, "   ", "https://api.singularityapi.dev"]) {
		expect(singularityApiDevModelManagerOptions({ apiKey, baseUrl: override }).cacheProviderId).toBe(canonical);
	}
	expect(normalizeSingularityApiBaseUrl("https://api.singularityapi.dev", baseUrl)).toBe(baseUrl);
	expect(resolveModelCacheProviderId(provider, { apiKey: "other", baseUrl })).not.toBe(canonical);
});
