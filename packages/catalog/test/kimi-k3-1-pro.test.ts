import { expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { carriesReasoning } from "@oh-my-pi/pi-catalog/compat/reasoning-carry";
import {
	kimiCodeModelManagerOptions,
	modelsDevCatalogFallback,
	moonshotModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

const pro = "k3.1-pro";
const highspeed = "k3.1-pro-highspeed";
const cases = [
	[pro, { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 }],
	[highspeed, { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 4 }],
] as const;

it.each(["kimi-code", "moonshot"] as const)(
	"uses K3.1 pricing for sparse %s discovery, not the K3 tariff",
	async provider => {
		const prefix = provider === "moonshot" ? "kimi-" : "";
		const fetch: FetchImpl = async () =>
			Response.json({
				data: cases.map(([id]) => ({
					id: `${prefix}${id}`,
					context_length: 1_048_576,
					supports_reasoning: true,
					supports_thinking_type: "only",
					think_efforts: { support: true, valid_efforts: ["low", "high", "max"], default_effort: "max" },
				})),
			});
		const setup = { apiKey: "test-key", fetch };
		const options = provider === "moonshot" ? moonshotModelManagerOptions(setup) : kimiCodeModelManagerOptions(setup);
		const specs = await options.fetchDynamicModels?.();
		for (const [id, cost] of cases) {
			const spec = specs?.find(model => model.id === `${prefix}${id}`);
			if (!spec) throw new Error(`Missing ${provider}/${prefix}${id}`);
			const model = buildModel(spec);
			expect(model.cost).toMatchObject(cost);
			if (provider === "kimi-code")
				expect(model).toMatchObject({
					maxTokens: 131_072,
					compat: { nativeKimiK3Reasoning: true, clampOutputToModelMax: true },
				});
		}
	},
);

it("caps shared-catalog Moonshot K3.1 output at the output budget rather than the full 1M window", () => {
	const fallback = modelsDevCatalogFallback("moonshot");
	if (!fallback) throw new Error("Moonshot did not configure a shared catalog fallback");
	const row = { reasoning: true, tool_call: true, limit: { context: 1_048_576, output: 1_048_576 } };
	const models = Object.fromEntries(cases.map(([id]) => [`kimi-${id}`, row]));
	const specs = fallback.map({ moonshotai: { models } }, "moonshot");
	expect(specs.map(spec => buildModel(spec).maxTokens)).toEqual([131_072, 131_072]);
});

it("replays reasoning between K3.1 Pro hosts but never from K3 into K3.1 Pro", () => {
	const target = { provider: "kimi-code", api: "openai-completions", id: pro } as const;
	for (const [model, replay] of [
		["kimi-k3.1-pro", true],
		["kimi-k3", false],
	] as const) {
		expect(carriesReasoning({ provider: "moonshot", api: "openai-completions", model }, target)).toBe(replay);
	}
	// Serving lanes share the weights; fine-tunes named after one do not.
	for (const [provider, model, replay] of [
		["fireworks-nexus", "kimi-k3.1-pro-ultrafast", true],
		["fireworks-nexus", "kimi-k3p1-pro", true],
		["wafer-serverless", "Kimi-K3.1-Pro-US", true],
		["opencode-zen", "kimi-k3.1-pro-fast", true],
		["custom", "kimi-k3.1-pro-abliterated", false],
		["custom", "ft-kimi-k3.1-pro-fast", false],
	] as const) {
		expect(carriesReasoning({ provider, api: "openai-completions", model }, target)).toBe(replay);
	}
});
