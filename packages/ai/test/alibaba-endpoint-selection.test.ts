import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as apiKeyValidation from "../src/registry/api-key-validation";
import { getOAuthApiKey } from "../src/registry/oauth/index";
import type { OAuthController } from "../src/registry/oauth/types";
import { getProviderDefinition } from "../src/registry/registry";

const provider = "alibaba-coding-plan";
const key = "sk-test-key";
const intlUrl = "https://coding-intl.dashscope.aliyuncs.com/v1";
const cnUrl = "https://coding.dashscope.aliyuncs.com/v1";
const intlConsole = "https://modelstudio.console.alibabacloud.com/";
const cnConsole = "https://bailian.console.aliyun.com/?tab=model#/api-key";

function setup({
	selection = "1",
	customUrl = "",
	apiKey = key,
	abort,
}: {
	selection?: string;
	customUrl?: string;
	apiKey?: string;
	abort?: AbortController;
} = {}) {
	const validate = spyOn(apiKeyValidation, "validateOpenAICompatibleApiKey").mockResolvedValue(undefined);
	const validateModels = spyOn(apiKeyValidation, "validateApiKeyAgainstModelsEndpoint").mockResolvedValue(undefined);
	const onAuth = vi.fn<NonNullable<OAuthController["onAuth"]>>();
	const login = async () => {
		const run = getProviderDefinition(provider)?.login;
		if (!run) throw new Error("Alibaba Coding Plan login is not registered");
		const result = await run({
			onAuth,
			onProgress: () => {},
			onPrompt: async ({ message }) => {
				if (message.includes("Select Alibaba")) {
					abort?.abort();
					return selection;
				}
				if (message.includes("custom base URL")) return customUrl;
				if (message.includes("Paste your")) return apiKey;
				throw new Error(`Unexpected login prompt: ${message}`);
			},
			signal: abort?.signal,
		});
		if (typeof result === "string") throw new Error("Expected Alibaba Coding Plan OAuth credentials");
		return result;
	};
	return { login, onAuth, validate, validateModels };
}

afterEach(() => vi.restoreAllMocks());

describe("alibaba-coding-plan endpoint selection", () => {
	it.each([
		["1", intlUrl, intlConsole],
		["2", cnUrl, cnConsole],
		["", intlUrl, intlConsole],
	])("routes option %j to its regional endpoint and console", async (selection, baseUrl, url) => {
		const { login, onAuth, validate } = setup({ selection });
		expect(await login()).toMatchObject({ access: key, refresh: key, enterpriseUrl: baseUrl });
		expect(onAuth).toHaveBeenCalledWith(expect.objectContaining({ url }));
		expect(validate).toHaveBeenCalledWith({
			provider: "Alibaba Coding Plan",
			apiKey: key,
			baseUrl,
			model: "qwen3.5-plus",
			signal: undefined,
		});
	});

	it("normalizes a custom URL and falls back to its models endpoint", async () => {
		const baseUrl = "https://my-proxy.com/v1";
		const { login, onAuth, validate, validateModels } = setup({ selection: "3", customUrl: `${baseUrl}///` });
		validate.mockRejectedValue(new Error("404 model_not_found"));
		expect(await login()).toMatchObject({ access: key, refresh: key, enterpriseUrl: baseUrl });
		expect(onAuth).toHaveBeenCalledWith(expect.objectContaining({ url: intlConsole }));
		expect(validateModels).toHaveBeenCalledWith({
			provider: "Alibaba Coding Plan",
			apiKey: key,
			modelsUrl: `${baseUrl}/models`,
			signal: undefined,
		});
	});

	it.each([
		["Custom URL is required for option 3", { selection: "3" }],
		["API key is required", { apiKey: "" }],
		["Login cancelled", { abort: new AbortController() }],
	] as const)("rejects with %s", async (message, input) => {
		await expect(setup(input).login()).rejects.toThrow(message);
	});
});

it("encodes the credential and endpoint in the Alibaba OAuth API key", async () => {
	const result = await getOAuthApiKey(provider, {
		[provider]: { access: key, refresh: "refresh-token", expires: Date.now() + 3600000, enterpriseUrl: cnUrl },
	});
	expect(JSON.parse(result!.apiKey)).toMatchObject({ token: key, enterpriseUrl: cnUrl });
});
