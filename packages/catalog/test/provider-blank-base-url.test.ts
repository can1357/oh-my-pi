import { expect, spyOn, test } from "bun:test";
import {
	PROVIDER_DESCRIPTORS,
	type ProviderDescriptor,
	resolveModelCacheProviderId,
} from "@oh-my-pi/pi-catalog/provider-models";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

// The stubbed fetch reads no key; a manager needs one to list its models.
const placeholderKey = "sk-fixture-key";

async function observe(descriptor: ProviderDescriptor, baseUrl: string | undefined) {
	const urls: string[] = [];
	const fetch: FetchImpl = async input => {
		const url = input instanceof Request ? input.url : String(input);
		// The shared catalog has its own memoized request; only the provider's requests depend on its base URL.
		if (url.startsWith("https://catalog.stencil.so/")) return Response.json({});
		urls.push(url);
		if (url.includes("/api/graphql"))
			return Response.json({
				data: { aiChatAvailableModels: { selectableModels: [{ name: "Fixture", ref: "fixture" }] } },
			});
		if (url.includes("recommended-models")) return Response.json({ clinePass: [{ id: "cline-pass/kimi-k3" }] });
		return Response.json({
			data: [{ id: "glm-5" }, { id: "gpt-4o" }],
			models: [{ name: "glm-5", id: "glm-5", model: "glm-5" }],
		});
	};
	// Cursor's Connect client uses global fetch rather than the descriptor fetch.
	using _globalFetch = spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(fetch, { preconnect: globalThis.fetch.preconnect }),
	);
	const config = { baseUrl, apiKey: placeholderKey, authenticated: true, namespaceId: "1234", fetch };
	const options = descriptor.createModelManagerOptions(config);
	const models = await options.fetchDynamicModels?.();
	return {
		urls: urls.sort(),
		writeKey: options.cacheProviderId ?? descriptor.providerId,
		readKey: resolveModelCacheProviderId(descriptor.providerId, config),
		listedOnly: [...(options.listedOnlyModelIds ?? [])],
		rows: models?.map(model => [model.id, model.baseUrl, model.requestModelId]),
	};
}

// Each row below differed from its omitted-URL control before blank overrides were normalized.
// AIAND and Sakana differed only with environment overrides; their cases follow separately.
test.each([
	"aimlapi",
	"alibaba-coding-plan",
	"alibaba-token-plan",
	"baseten",
	"bedrock-mantle",
	"cerebras",
	"commandcode",
	"coralbricks",
	"coreweave",
	"cursor",
	"deepinfra",
	"deepseek",
	"devin",
	"fireworks",
	"github-copilot",
	"gitlab-duo-agent",
	"gmi-cloud",
	"groq",
	"helmcode",
	"huggingface",
	"inception",
	"kilo",
	"kimi-code",
	"litellm",
	"lm-studio",
	"meta",
	"mistral",
	"moonshot",
	"muse-code",
	"nanogpt",
	"novita",
	"nvidia",
	"openai",
	"opencode-go",
	"opencode-zen",
	"openrouter",
	"otari",
	"qianfan",
	"qwen-portal",
	"sambanova",
	"scaleway",
	"siliconflow",
	"siliconflow-cn",
	"stepfun",
	"synthetic",
	"together",
	"typesafe",
	"venice",
	"vercel-ai-gateway",
	"vllm",
	"wafer-serverless",
	"xai",
	"xai-oauth",
	"xiaomi",
	"yolo-auto",
	"zhipu-coding-plan",
])("%s uses its default listing, rows and cache for blank URLs", async provider => {
	const descriptor = PROVIDER_DESCRIPTORS.find(d => d.providerId === provider)!;
	const omitted = await observe(descriptor, undefined);
	expect(omitted.urls.length).toBeGreaterThan(0);
	for (const url of omitted.urls) expect(URL.canParse(url)).toBe(true);
	for (const blank of ["", "   "]) {
		expect(await observe(descriptor, blank)).toEqual(omitted);
	}
});

test.each([
	{ provider: "aiand", env: "AIAND_BASE_URL" },
	{ provider: "sakana", env: "SAKANA_BASE_URL" },
])("a blank $provider URL keeps the environment endpoint", async ({ provider, env }) => {
	const descriptor = PROVIDER_DESCRIPTORS.find(d => d.providerId === provider)!;
	const previous = Bun.env[env];
	Bun.env[env] = "https://fixture.example/v1";
	try {
		const omitted = await observe(descriptor, undefined);
		expect(omitted.urls).toContain("https://fixture.example/v1/models");
		for (const blank of ["", "   "]) expect(await observe(descriptor, blank)).toEqual(omitted);
	} finally {
		if (previous === undefined) delete Bun.env[env];
		else Bun.env[env] = previous;
	}
});
