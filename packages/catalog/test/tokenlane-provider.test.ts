import * as path from "node:path";
import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { tokenlaneModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { clampThinkingLevelForModel } from "@oh-my-pi/pi-catalog/model-thinking";
import { seedModels } from "../src/compat/providers";
import { listFetch, withTempDir } from "./helpers/ucatalog2";

test("Tokenlane keeps workspace catalogs apart and only offers tool-capable chat models", async () => {
	const { fetch } = listFetch([
		{
			id: "org/chat",
			endpoints: ["/v1/chat/completions"],
			supported_parameters: ["tools"],
			context_length: 65536,
			reasoning: { supported_efforts: ["max", "low"], default_effort: "low", mandatory: true },
		},
		{ id: "org/plain", endpoints: ["/v1/chat/completions"], supported_parameters: [] },
		{ id: "org/other", endpoints: ["/v1/responses"], supported_parameters: ["tools"] },
	]);
	const first = tokenlaneModelManagerOptions({ apiKey: "test-one", fetch });
	expect(first.cacheProviderId).not.toBe(tokenlaneModelManagerOptions({ apiKey: "test-two", fetch }).cacheProviderId);
	const models = await first.fetchDynamicModels?.();
	expect(models?.map(model => model.id)).toEqual(["org/chat"]);
	expect(models?.[0]).toMatchObject({
		contextWindow: 65536,
		thinking: { efforts: ["low", "max"], defaultLevel: "low", requiresEffort: true },
	});
});

test("Tokenlane fallback models can switch off thinking without quoting a guessed USD price", () => {
	const seeds = seedModels<"openai-completions">("tokenlane");
	expect(seeds.length).toBeGreaterThan(0);
	for (const seed of seeds) {
		const model = buildModel(seed);
		expect(model.compat.reasoningDisableMode).toBe("none-effort");
		expect(model.thinking?.requiresEffort).not.toBe(true);
		expect(model.thinking?.defaultLevel).toBe(Effort.Low);
		expect(model.pricingStatus).toBe("unknown");
	}
});

test("Tokenlane keeps missing capabilities but respects explicit restrictions", async () => {
	const chat = { endpoints: ["/v1/chat/completions"], supported_parameters: ["tools", "reasoning"] };
	const { fetch } = listFetch([
		{ ...chat, id: "deepseek/deepseek-v4.1-flash-1017" },
		{
			...chat,
			id: "moonshotai/kimi-k3.1-pro",
			architecture: { input_modalities: ["text"] },
			reasoning: { mandatory: true, supported_efforts: ["high"] },
		},
		{
			...chat,
			id: "org/chat",
			architecture: { input_modalities: ["text", "audio"] },
			reasoning: { mandatory: false, default_effort: "none", supported_efforts: ["low", "high"] },
		},
	]);
	await withTempDir(async dir => {
		const options = tokenlaneModelManagerOptions({ apiKey: "test", fetch });
		for (const mode of ["online", "offline"] as const) {
			const { models } = await resolveProviderModels({ ...options, cacheDbPath: path.join(dir, "models.db") }, mode);
			const byId = new Map(models.map(model => [model.id, model]));
			const deepseek = byId.get("deepseek/deepseek-v4.1-flash-1017");
			expect(deepseek?.input).toContain("image");
			expect(deepseek?.thinking?.efforts).toContain(Effort.Low);
			const kimi = byId.get("moonshotai/kimi-k3.1-pro");
			expect(kimi?.input).toEqual(["text"]);
			expect(kimi?.thinking).toMatchObject({ requiresEffort: true, efforts: ["high"], defaultLevel: "high" });
			// Without audio in the resolved catalog, Chat Completions substitutes a placeholder for the clip.
			expect(byId.get("org/chat")?.input).toEqual(["text", "audio"]);
			expect(byId.get("org/chat")?.compat.reasoningDisableMode).toBe("none-effort");
			expect(byId.get("org/chat")?.pricingStatus).toBe("unknown");
			expect(byId.get("org/chat")?.thinking?.defaultLevel).toBeUndefined();
		}
	});
});

test("Tokenlane preserves inherited tiers for missing or pass-through efforts but clears an empty ladder", async () => {
	const chat = { endpoints: ["/v1/chat/completions"], supported_parameters: ["tools", "reasoning"] };
	const { fetch } = listFetch([
		{ ...chat, id: "deepseek/deepseek-v4.1-flash-1017", reasoning: { mandatory: true } },
		{ ...chat, id: "moonshotai/kimi-k3.1-pro", reasoning: { supported_efforts: [] } },
		{ ...chat, id: "moonshotai/kimi-k3", reasoning: { mandatory: true } },
		{ ...chat, id: "openai/gpt-oss-120b", reasoning: { supported_efforts: null, default_effort: "low" } },
		{ ...chat, id: "openai/gpt-oss-20b", reasoning: { supported_efforts: null } },
		{ ...chat, id: "org/optional", reasoning: { supported_efforts: ["low", "high"], default_enabled: false } },
	]);
	await withTempDir(async dir => {
		const options = tokenlaneModelManagerOptions({ apiKey: "test", fetch });
		for (const mode of ["online", "offline"] as const) {
			const { models } = await resolveProviderModels({ ...options, cacheDbPath: path.join(dir, "models.db") }, mode);
			const byId = new Map(models.map(model => [model.id, model]));
			expect(byId.get("deepseek/deepseek-v4.1-flash-1017")?.thinking?.requiresEffort).toBe(true);
			expect(byId.get("deepseek/deepseek-v4.1-flash-1017")?.compat.reasoningDisableMode).toBe("lowest-effort");
			expect(byId.get("moonshotai/kimi-k3.1-pro")?.reasoning).toBe(false);
			expect(byId.get("moonshotai/kimi-k3.1-pro")?.thinking).toBeUndefined();
			expect(byId.get("moonshotai/kimi-k3")?.thinking?.requiresEffort).toBe(true);
			expect(byId.get("openai/gpt-oss-120b")?.thinking).toMatchObject({
				efforts: [Effort.Low, Effort.Medium, Effort.High],
				defaultLevel: Effort.Low,
			});
			// A synthetic Low default would override the user's High or Off setting on session start.
			const inherited = byId.get("openai/gpt-oss-20b")?.thinking;
			expect(inherited?.efforts).toEqual([Effort.Low, Effort.Medium, Effort.High]);
			expect(inherited?.defaultLevel).toBeUndefined();
			expect(byId.get("org/optional")?.thinking?.defaultOff).toBe(true);
		}
	});
});

test("Tokenlane keeps live effort names and disabled defaults without losing mandatory reasoning", async () => {
	const chat = { endpoints: ["/v1/chat/completions"], supported_parameters: ["tools", "reasoning"] };
	const { fetch } = listFetch([
		{ ...chat, id: "z-ai/glm-5.3-flash", reasoning: { supported_efforts: ["high", "low"], default_effort: "none" } },
		{
			...chat,
			id: "moonshotai/kimi-k3",
			reasoning: { supported_efforts: ["medium"], mandatory: false, default_effort: "none" },
		},
		{
			...chat,
			id: "deepseek/deepseek-v4.1-flash-1017",
			reasoning: { supported_efforts: ["low", "high"], default_effort: "none" },
		},
	]);
	await withTempDir(async dir => {
		const options = tokenlaneModelManagerOptions({ apiKey: "test", fetch });
		for (const mode of ["online", "offline"] as const) {
			const { models } = await resolveProviderModels({ ...options, cacheDbPath: path.join(dir, "models.db") }, mode);
			const get = (id: string) => models.find(model => model.id === id);
			const glm = get("z-ai/glm-5.3-flash");
			expect(glm?.thinking?.requiresEffort).toBe(true);
			expect(glm?.thinking?.defaultLevel).toBeDefined();
			expect(glm?.compat.reasoningDisableMode).toBe("lowest-effort");
			const kimi = get("moonshotai/kimi-k3");
			expect(kimi?.compat.reasoningEffortMap?.medium).toBe("medium");
			expect(kimi?.thinking?.requiresEffort).toBe(false);
			const deepseek = get("deepseek/deepseek-v4.1-flash-1017");
			// A saved Medium setting must follow the model's alias instead of dropping to Low.
			expect(clampThinkingLevelForModel(deepseek, Effort.Medium)).toBe(Effort.High);
			for (const model of [kimi, deepseek]) {
				expect(model?.reasoning).toBe(true);
				expect(model?.thinking?.defaultLevel).toBeUndefined();
			}
		}
	});
});

test("Tokenlane treats parameter evidence and explicit wire levels independently of family defaults", async () => {
	const chat = { endpoints: ["/v1/chat/completions"], supported_parameters: ["tools", "reasoning"] };
	const { fetch } = listFetch([
		{ ...chat, id: "moonshotai/kimi-k3" },
		{ ...chat, id: "x-ai/grok-4", reasoning: { supported_efforts: ["low", "high"] } },
		{ ...chat, id: "org/plain", supported_parameters: ["tools"] },
	]);
	await withTempDir(async dir => {
		const opts = {
			...tokenlaneModelManagerOptions({ apiKey: "test", fetch }),
			cacheDbPath: path.join(dir, "models.db"),
		};
		for (const mode of ["online", "offline"] as const) {
			const { models } = await resolveProviderModels(opts, mode);
			const kimi = models.find(m => m.id === "moonshotai/kimi-k3");
			expect(kimi?.thinking?.requiresEffort).toBe(true);
			expect(kimi?.thinking?.defaultLevel).toBe(Effort.Max);
			expect(kimi?.thinking?.efforts).toContain(Effort.High);
			const grok = models.find(m => m.id === "x-ai/grok-4");
			expect(grok?.thinking?.efforts).toEqual([Effort.Low, Effort.High]);
			expect(grok?.compat.supportsReasoningEffort).toBe(true);
			expect(grok?.compat.omitReasoningEffort).toBe(false);
			expect(models.find(m => m.id === "org/plain")?.reasoning).toBe(false);
		}
	});
});
