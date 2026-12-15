import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { seedModels } from "../src/compat/providers";
import { tokenlaneModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { listFetch } from "./helpers/ucatalog2";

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
		{ ...chat, id: "org/chat", reasoning: { mandatory: false, supported_efforts: ["low", "high"] } },
	]);
	const options = tokenlaneModelManagerOptions({ apiKey: "test", fetch });
	const rows = await options.fetchDynamicModels?.();
	const models = rows?.map(row => buildModel(row));
	expect(models?.[0]?.input).toContain("image");
	expect(models?.[0]?.thinking?.efforts).toContain(Effort.Low);
	expect(models?.[1]?.input).toEqual(["text"]);
	expect(models?.[1]?.thinking).toMatchObject({ requiresEffort: true, efforts: ["high"], defaultLevel: "high" });
	expect(models?.[2]?.compat.reasoningDisableMode).toBe("none-effort");
	expect(models?.[2]?.pricingStatus).toBe("unknown");
});

test("Tokenlane treats a missing ladder differently from an empty one", async () => {
	const chat = { endpoints: ["/v1/chat/completions"], supported_parameters: ["tools", "reasoning"] };
	const { fetch } = listFetch([
		{ ...chat, id: "deepseek/deepseek-v4.1-flash-1017", reasoning: { mandatory: true } },
		{ ...chat, id: "moonshotai/kimi-k3.1-pro", reasoning: { supported_efforts: [] } },
	]);
	const rows = await tokenlaneModelManagerOptions({ apiKey: "test", fetch }).fetchDynamicModels?.();
	const models = rows?.map(row => buildModel(row));
	expect(models?.[0]?.thinking?.requiresEffort).toBe(true);
	expect(models?.[0]?.compat.reasoningDisableMode).toBe("lowest-effort");
	expect(models?.[1]?.thinking).toBeUndefined();
});
