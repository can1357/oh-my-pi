import { afterEach, expect, test, vi } from "bun:test";
import { fixtureModel } from "./helpers/ucatalog1";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { isCatalogDescriptor, resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models/descriptors";
import { singularityApiTechModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { SINGULARITYAPI_TECH_API_BASE_URL } from "@oh-my-pi/pi-catalog/wire/singularityapi";

const key = "sk-test";
const provider = "singularityapi-tech";
const baseUrl = SINGULARITYAPI_TECH_API_BASE_URL;
const flash = "deepseek-ai/DeepSeek-V4.1-Flash";
const legacy = "deepseek-ai/DeepSeek-V4-Flash-0731";
const originalKey = Bun.env.SINGULARITYAPI_TECH_API_KEY;
afterEach(() => {
	if (originalKey === undefined) delete Bun.env.SINGULARITYAPI_TECH_API_KEY;
	else Bun.env.SINGULARITYAPI_TECH_API_KEY = originalKey;
});

function host(status = 200) {
	const calls: [string, string | null][] = [];
	const fetch: FetchImpl = async (input, init) => {
		calls.push([String(input), new Headers(init?.headers).get("authorization")]);
		return status === 200
			? Response.json({ data: [flash, legacy].map(id => ({ id, object: "model" })) })
			: Response.json({ error: { message: "token_not_found_in_db" } }, { status });
	};
	return { calls, fetch };
}

test("authenticates reserved-lane discovery, but never bundles a key's private roster", async () => {
	const descriptor = PROVIDER_DESCRIPTORS.find(item => item.providerId === provider);
	expect(descriptor && isCatalogDescriptor(descriptor)).toBe(false);
	expect(singularityApiTechModelManagerOptions({}).fetchDynamicModels).toBeUndefined();
	delete Bun.env.SINGULARITYAPI_TECH_API_KEY;
	expect(getEnvApiKey(provider)).toBeUndefined();
	Bun.env.SINGULARITYAPI_TECH_API_KEY = key;
	const { calls, fetch } = host();
	const options = singularityApiTechModelManagerOptions({ apiKey: getEnvApiKey(provider), fetch });
	expect(options.dynamicModelsAuthoritative).toBe(true);
	const models = await options.fetchDynamicModels?.();
	expect(calls).toEqual([[`${baseUrl}/models`, `Bearer ${key}`]]);
	expect(models?.find(model => model.id === flash)).toMatchObject({ api: "openai-completions", baseUrl });
});

test.each([flash, legacy, "deepseek-ai/DeepSeek-V3.2"])("applies the reserved lane dialect to %s", id => {
	const model = buildModel(
		fixtureModel(id, "openai-completions", provider, {
			baseUrl,
			reasoning: false,
			contextWindow: null,
			maxTokens: null,
		}),
	);
	const reviewed = id === flash || id === legacy;
	expect(model.compat).toMatchObject({
		maxTokensField: "max_tokens",
		reasoningContentField: "reasoning_content",
		clampOutputToModelMax: reviewed,
	});
	expect(model.reasoning).toBe(reviewed);
	if (reviewed) {
		expect(model).toMatchObject({
			contextWindow: 262144,
			input: ["text", "image"],
			thinking: { mode: "effort", efforts: ["low", "high", "xhigh", "max"] },
		});
		expect(model.compat.reasoningDisableMode).toBe("none-effort");
	} else expect(model.thinking).toBeUndefined();
});

test.each([200, 401])("validates a pasted reserved lane key at /models (%d)", async status => {
	const { calls, fetch } = host(status);
	const login = getProviderDefinition(provider)?.login;
	if (!login) throw new Error("Missing reserved lane login");
	const onAuth = vi.fn();
	const result = login({ onAuth, onPrompt: async () => `  Bearer ${key}  `, fetch });
	if (status === 200) await expect(result).resolves.toBe(key);
	else await expect(result).rejects.toThrow();
	expect(onAuth).toHaveBeenCalledWith(
		expect.objectContaining({ url: "https://app.singularityapi.tech/compute/billing" }),
	);
	expect(calls).toEqual([[`${baseUrl}/models`, `Bearer ${key}`]]);
});

test("keys both cache paths by provider, credential and the normalized endpoint", () => {
	const apiKey = key;
	const proxy = "https://proxy.example/v1";
	const cacheId = (baseUrl: string, token = apiKey) =>
		resolveModelCacheProviderId(provider, { apiKey: token, baseUrl });
	const canonical = cacheId(baseUrl);
	const viaProxy = cacheId(proxy);
	expect(singularityApiTechModelManagerOptions({ apiKey, baseUrl: `  ${baseUrl}/  ` }).cacheProviderId).toBe(
		canonical,
	);
	expect(singularityApiTechModelManagerOptions({ apiKey, baseUrl: "https://proxy.example" }).cacheProviderId).toBe(
		viaProxy,
	);
	expect(cacheId(baseUrl, "other-key")).not.toBe(canonical);
	expect(viaProxy).not.toBe(canonical);
	expect(resolveModelCacheProviderId("singularityapi-dev", { apiKey, baseUrl: proxy })).not.toBe(viaProxy);
});
