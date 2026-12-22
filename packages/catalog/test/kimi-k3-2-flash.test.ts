import { expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { carriesReasoning } from "@oh-my-pi/pi-catalog/compat/reasoning-carry";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import {
	kimiCodeModelManagerOptions,
	modelsDevCatalogFallback,
	moonshotModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

const flash = "k3.2-flash";
const cost = { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.3 };

it.each(["kimi-code", "kimi-code-global", "moonshot"] as const)(
	"uses K3.2 Flash pricing, output cap, and K3 wire contract for sparse %s discovery",
	async provider => {
		const prefix = provider === "moonshot" ? "kimi-" : "";
		const fetch: FetchImpl = async () =>
			Response.json({
				data: [
					{
						id: `${prefix}${flash}`,
						display_name: "K3.2 Flash",
						context_length: 1_048_576,
						supports_reasoning: true,
						supports_image_in: true,
						supports_video_in: true,
						supports_thinking_type: "only",
						think_efforts: { support: true, valid_efforts: ["low", "high", "max"], default_effort: "high" },
					},
				],
			});
		const setup = { apiKey: "test-key", fetch };
		const options =
			provider === "moonshot" ? moonshotModelManagerOptions(setup) : kimiCodeModelManagerOptions(setup, provider);
		const specs = await options.fetchDynamicModels?.();
		const spec = specs?.find(model => model.id === `${prefix}${flash}`);
		if (!spec) throw new Error(`Missing ${provider}/${prefix}${flash}`);
		const model = buildModel(spec);
		expect(model).toMatchObject({
			maxTokens: 131_072,
			cost,
			identity: { class: "kimi", family: "k3", revision: "3.2.0" },
			thinking: { defaultLevel: Effort.High },
			compat: {
				nativeKimiK3Reasoning: true,
				clampOutputToModelMax: true,
				streamIdleTimeoutMs: 300_000,
				streamRevision: "possible",
			},
		});
		if (provider !== "moonshot") {
			expect(model.identity).toMatchObject({ logicalId: "kimi-k3.2-flash" });
		}
	},
);

it("caps shared-catalog Moonshot K3.2 Flash output at the 131K output budget rather than the full 1M window", () => {
	const fallback = modelsDevCatalogFallback("moonshot");
	if (!fallback) throw new Error("Moonshot did not configure a shared catalog fallback");
	const row = { reasoning: true, tool_call: true, limit: { context: 1_048_576, output: 1_048_576 } };
	const specs = fallback.map({ moonshotai: { models: { [`kimi-${flash}`]: row } } }, "moonshot");
	expect(specs.map(spec => buildModel(spec).maxTokens)).toEqual([131_072]);
});

it("replays reasoning between K3.2 Flash hosts but never from K3 or K3.1 Pro into K3.2 Flash", () => {
	const target = { provider: "kimi-code", api: "openai-completions", id: flash } as const;
	for (const [model, replay] of [
		["kimi-k3.2-flash", true],
		["kimi-k3.1-pro", false],
		["kimi-k3", false],
	] as const) {
		expect(carriesReasoning({ provider: "moonshot", api: "openai-completions", model }, target)).toBe(replay);
	}
});
