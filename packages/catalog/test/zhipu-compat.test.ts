import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	MODELS_DEV_PROVIDER_DESCRIPTORS,
	mapModelsDevToModels,
	zaiModelManagerOptions,
	zhipuCodingPlanModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { fixtureModel } from "./helpers/ucatalog1";

const zhipu = "zhipu-coding-plan";
const zhipuUrl = "https://open.bigmodel.cn/api/coding/paas/v4";
const zaiUrl = "https://api.z.ai/api/coding/paas/v4";
const messages = { api: "anthropic-messages", baseUrl: "https://api.z.ai/api/anthropic" };
const native = { api: "openai-completions", baseUrl: zaiUrl };
const apiKey = "zai-key";

function host(...ids: string[]) {
	const requests: [string, string | null][] = [];
	const fetch: FetchImpl = async (input, init) => {
		requests.push([String(input), new Headers(init?.headers).get("authorization")]);
		return Response.json({ data: ids.map(id => ({ id })) });
	};
	return { requests, setup: { apiKey, fetch } };
}

describe("GLM completions compatibility", () => {
	it.each([
		["glm-4.7", zhipu, zhipuUrl, false],
		["glm-4.7", "custom", `${zhipuUrl}/chat/completions`, false],
		["glm-5.2", zhipu, zhipuUrl, true],
		["glm-5.2", "custom", "https://open.bigmodel.cn/api/paas/v4", true],
	])(
		"uses the Z.AI dialect for %s on %s and only enables effort from GLM-5.2",
		(id, provider, baseUrl, supportsReasoningEffort) => {
			const spec = fixtureModel(id, "openai-completions", provider, { baseUrl });
			expect(resolveModelPolicy(spec).compat).toMatchObject({
				thinkingFormat: "zai",
				supportsReasoningEffort,
				reasoningContentField: "reasoning_content",
				maxTokensField: "max_tokens",
				supportsDeveloperRole: false,
				supportsMultipleSystemMessages: true,
				supportsStore: false,
			});
		},
	);

	it("uses explicit compat overrides without dropping untouched Zhipu policy", () => {
		const compat = { supportsDeveloperRole: true, supportsReasoningEffort: true, thinkingFormat: "openai" } as const;
		const spec = fixtureModel("glm-4.7", "openai-completions", zhipu, { baseUrl: zhipuUrl, compat });
		expect(resolveModelPolicy(spec).compat).toMatchObject({ ...compat, reasoningContentField: "reasoning_content" });
	});

	it.each([
		["glm-5.2", "zai", zaiUrl, 600_000],
		["glm-5.2", zhipu, zhipuUrl, 600_000],
		["glm-5.2", "opencode-go", "https://opencode.ai/zen/go/v1", 600_000],
		["glm-5.2", "opencode-zen", "https://opencode.ai/zen/v1", 600_000],
		["kimi-k2.5", "opencode-go", "https://opencode.ai/zen/go/v1", undefined],
	])("selects the stream idle floor for %s on %s (#4758)", (id, provider, baseUrl, timeout) => {
		const spec = fixtureModel(id, "openai-completions", provider, { baseUrl });
		expect(resolveModelPolicy(spec).compat.streamIdleTimeoutMs).toBe(timeout);
	});
});

it("discovers the authoritative BigModel Coding Plan roster with per-generation capabilities", async () => {
	const { setup, requests } = host("glm-4.7-flashx", "glm-5.3-flash", "glm-5.3-flashx", "glm-5.4");
	const options = zhipuCodingPlanModelManagerOptions(setup);
	const models = await options.fetchDynamicModels?.();
	expect(options.dynamicModelsAuthoritative).toBe(true);
	expect(requests).toEqual([[`${zhipuUrl}/models`, `Bearer ${apiKey}`]]);
	const get = (id: string) => {
		const spec = models?.find(model => model.id === id);
		if (!spec) throw new Error(`Missing ${id} from the Coding Plan roster`);
		return spec;
	};
	const thinking = { mode: "effort", efforts: ["low", "high", "max"], defaultLevel: "max", requiresEffort: true };
	const current = {
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_000_000,
		maxTokens: 131_072,
		thinking,
	};
	for (const id of ["glm-5.3-flashx", "glm-5.4"]) {
		expect(get(id).baseUrl).toBe(zhipuUrl);
		expect(buildModel(get(id))).toMatchObject(current);
		expect(getBundledModel(zhipu, id)).toMatchObject(current);
	}
	expect(getBundledModel("zai", "glm-5.4")).toMatchObject({
		...current,
		thinking: { ...thinking, mode: "anthropic-budget-effort" },
	});
	expect(buildModel(get("glm-5.3-flash"))).toMatchObject({ reasoning: true, input: ["text", "image"] });
	const legacy = get("glm-4.7-flashx");
	expect(legacy.reasoning).toBeUndefined();
	expect(buildModel(legacy).input).toEqual(["text"]);
});

it("uses the PAYG prices and chooses each GLM's native or Anthropic wire during mapping", () => {
	const source = { tool_call: true, reasoning: true, limit: { context: 1_000_000, output: 131_072 } };
	const payload = {
		zai: {
			models: {
				"glm-5.2": { ...source, cost: { input: 1.4, output: 4.4, cache_read: 0.26 } },
				"glm-5.3-flash": source,
			},
		},
		"zai-coding-plan": { models: { "glm-5.2": { ...source, cost: { input: 0, output: 0 } } } },
	};
	const models = mapModelsDevToModels(payload, MODELS_DEV_PROVIDER_DESCRIPTORS).filter(
		model => model.provider === "zai",
	);
	expect(models.find(model => model.id === "glm-5.2")).toMatchObject({
		...messages,
		cost: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
	});
	expect(models.find(model => model.id === "glm-5.3-flash")).toMatchObject(native);
});

it("routes Z.AI discoveries without losing limits, PAYG prices, or bundled-only SKUs", async () => {
	const { setup, requests } = host("glm-5.3", "glm-5.3-flash", "glm-5.4");
	const options = zaiModelManagerOptions(setup);
	const { models } = await resolveProviderModels({ ...options, cacheDbPath: ":memory:" }, "online");
	const model = (id: string) => models.find(model => model.id === id);
	expect(requests).toEqual([[`${zaiUrl}/models`, `Bearer ${apiKey}`]]);
	expect(model("glm-5.4")).toMatchObject({ ...messages, reasoning: true });
	expect(model("glm-5.3-flash")).toMatchObject(native);
	const { contextWindow, cost } = getBundledModel("zai", "glm-5.3");
	expect(model("glm-5.3")).toMatchObject({ contextWindow, cost });
	expect(model("glm-5v-turbo")?.id).toBe("glm-5v-turbo");
});
