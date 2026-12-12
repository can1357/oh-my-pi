import { describe, expect, test } from "bun:test";
import { providerEntry } from "@oh-my-pi/pi-catalog/compat/providers";
import { getBundledModelReferenceIndex } from "@oh-my-pi/pi-catalog/identity/bundled";
import { resolveModelReference } from "@oh-my-pi/pi-catalog/identity/reference";
import {
	MODELS_DEV_PROVIDER_DESCRIPTORS,
	siliconflowCnModelManagerOptions,
	siliconflowModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, jsonFetch } from "./helpers/ucatalog2";

const glm = (name: string, input: number, output: number) => ({
	name,
	tool_call: true,
	reasoning: true,
	limit: { context: 205000, output: 32768 },
	cost: { input, output },
});
const STENCIL_PAYLOAD = {
	siliconflow: { models: { "zai-org/GLM-5.1": glm("GLM-5.1", 1.4, 4.4) } },
	"siliconflow-cn": { models: { "Pro/zai-org/GLM-5.1": glm("GLM-5.1 Pro", 2.8, 8.8) } },
};
const STENCIL = "https://catalog.stencil.so/";

/** Serves the stencil.so catalog (or `stencil()`) and lists `ids` from the provider's `/models`. */
const siliconflowFetch = (ids: string[], stencil: () => unknown = () => STENCIL_PAYLOAD) =>
	jsonFetch(url => (url.startsWith(STENCIL) ? stencil() : { object: "list", data: ids.map(id => ({ id })) }));

describe("siliconflow built-in providers", () => {
	test("ships no bundled catalog: the model list is discovered live", () => {
		for (const providerId of ["siliconflow", "siliconflow-cn"] as const) {
			expect(providerEntry(providerId)?.dynamicModelsAuthoritative).toBe(true);
			expect(providerEntry(providerId)?.discovery).toBeUndefined();
			// No stencil.so mapping may feed the generator either.
			expect(MODELS_DEV_PROVIDER_DESCRIPTORS.some(d => d.providerId === providerId)).toBe(false);
		}
	});

	test("dynamic discovery filters non-chat ids and hydrates metadata from stencil.so and bundled references", async () => {
		const ids = [
			"zai-org/GLM-5.1",
			"deepseek-ai/DeepSeek-V4-Pro",
			"BAAI/bge-m3",
			"Qwen/Qwen-Image",
			"Wan-AI/Wan2.2-T2V-A14B",
			"TeleAI/TeleSpeechASR",
			"IndexTeam/IndexTTS-2",
		];
		const { fetch, calls } = siliconflowFetch(ids);
		const options = siliconflowModelManagerOptions({ apiKey: "sk-test", fetch });
		expect(options.dynamicModelsAuthoritative).toBe(true);
		const models = await discoverById(options);

		expect([...models.keys()]).toEqual(["deepseek-ai/DeepSeek-V4-Pro", "zai-org/GLM-5.1"]);
		expect(calls.find(call => call.url === "https://api.siliconflow.com/v1/models")?.authorization).toBe(
			"Bearer sk-test",
		);
		expect(calls.some(call => call.url.startsWith(STENCIL))).toBe(true);
		// Tier 1: stencil.so carries the id — pricing, limits, and reasoning hydrate.
		expect(models.get("zai-org/GLM-5.1")).toMatchObject({
			reasoning: true,
			contextWindow: 205000,
			maxTokens: 32768,
			cost: { input: 1.4, output: 4.4, cacheRead: 0, cacheWrite: 0 },
			provider: "siliconflow",
			api: "openai-completions",
			baseUrl: "https://api.siliconflow.com/v1",
		});
		// Tier 2: absent from stencil.so — reasoning and canonical limits recover from the bundled
		// reference, but pricing stays unknown instead of inheriting another host's values.
		const canonical = resolveModelReference("deepseek-ai/DeepSeek-V4-Pro", getBundledModelReferenceIndex())!;
		const { maxTokens, contextWindow } = canonical;
		expect(models.get("deepseek-ai/DeepSeek-V4-Pro")).toMatchObject({
			reasoning: true,
			cost: { input: 0 },
			contextWindow: contextWindow ?? null,
			maxTokens:
				maxTokens != null && contextWindow != null ? Math.min(maxTokens, contextWindow) : (maxTokens ?? null),
		});
	});

	test("cn variant discovers against the China endpoint with cn stencil.so pricing", async () => {
		const { fetch, calls } = siliconflowFetch(["Pro/zai-org/GLM-5.1"]);
		const models = await siliconflowCnModelManagerOptions({ apiKey: "sk-test", fetch }).fetchDynamicModels?.();
		expect(models).toMatchObject([
			{
				id: "Pro/zai-org/GLM-5.1",
				reasoning: true,
				cost: { input: 2.8, output: 8.8, cacheRead: 0, cacheWrite: 0 },
				baseUrl: "https://api.siliconflow.cn/v1",
			},
		]);
		expect(calls.map(call => call.url)).toContain("https://api.siliconflow.cn/v1/models");
	});

	test("stencil.so lookup failure still yields endpoint-discovered models with canonical reasoning", async () => {
		const { fetch } = siliconflowFetch(["deepseek-ai/DeepSeek-V4-Pro"], () => {
			throw new Error("stencil.so stalled");
		});
		const models = await siliconflowCnModelManagerOptions({ apiKey: "sk-test", fetch }).fetchDynamicModels?.();
		expect(models).toMatchObject([{ id: "deepseek-ai/DeepSeek-V4-Pro", reasoning: true }]);
	});
});
