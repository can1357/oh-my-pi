import { expect, it } from "bun:test";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { githubCopilotModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { withTempDir } from "./helpers/ucatalog1";

const opus = "claude-opus-5";
const longOpus = `${opus}-1m`;
const price = { input_price: 500, output_price: 2500, cache_price: 50 };

function row(id: string, window: number, output: number, prompt?: number, tokenPrices?: object) {
	return {
		id,
		name: id,
		capabilities: {
			type: "chat",
			supports: { vision: true },
			limits: { max_context_window_tokens: window, max_prompt_tokens: prompt, max_output_tokens: output },
		},
		...(tokenPrices && { billing: { token_prices: tokenPrices } }),
	};
}

function contextTier(base: number, long: number) {
	return { default: { ...price, context_max: base }, long_context: { ...price, context_max: long } };
}

function promptTier(base: number, long: number) {
	return { default: { ...price, max_prompt_tokens: base }, long_context: { ...price, max_prompt_tokens: long } };
}

function host(...data: object[]) {
	return githubCopilotModelManagerOptions({ apiKey: "copilot-test-key", fetch: async () => Response.json({ data }) });
}

// Unreviewed IDs avoid a model-scoped limits patch masking the response mapper.
it("bounds default and long context independently using each billed tier's prompt or context ceiling", async () => {
	const options = host(
		row("gpt-9-overlap", 1_050_000, 56_000, 272_000, contextTier(950_000, 994_000)),
		row("gpt-9-current-tiers", 1_050_000, 128_000, 922_000, promptTier(272_000, 922_000)),
		row("claude-fable-9", 1_000_000, 64_000, 900_000, contextTier(200_000, 936_000)),
		row("gpt-9-untiered", 400_000, 128_000, 272_000),
	);
	const specs = await options.fetchDynamicModels?.();
	const windows = new Map(specs?.map(spec => [spec.id, spec.contextWindow]));
	for (const [id, base, long] of [
		["gpt-9-overlap", 328_000, 1_050_000],
		["gpt-9-current-tiers", 400_000, 1_050_000],
		["claude-fable-9", 264_000, 1_000_000],
		["gpt-9-untiered", 400_000, undefined],
	] as const) {
		expect(windows.get(id)).toBe(base);
		expect(windows.get(`${id}-1m`)).toBe(long);
	}
});

it("keeps live default-tier limits over bundled limits on cached reads", async () => {
	await withTempDir(async dir => {
		const options = {
			...host(row(opus, 1_000_000, 64_000, 936_000, promptTier(136_000, 936_000))),
			cacheDbPath: path.join(dir, "models.db"),
			modelsDev: { additiveOnly: true, fetch: async () => [], map: () => [] },
		};
		for (const strategy of ["online", "online-if-uncached", "offline"] as const) {
			const { models } = await resolveProviderModels(options, strategy);
			expect(models.find(model => model.id === opus)?.contextWindow).toBe(200_000);
			expect(models.find(model => model.id === longOpus)?.contextWindow).toBe(1_000_000);
		}
	});
});

it("derives adaptive efforts for unreferenced modern Claude models but not legacy ones", async () => {
	const old = "claude-sonnet-3.5";
	const billing = contextTier(200_000, 936_000);
	const specs = await host(
		row(opus, 1_000_000, 64_000, undefined, billing),
		row(old, 1_000_000, 64_000, undefined, billing),
	).fetchDynamicModels?.();
	const modern = specs?.find(model => model.id === opus);
	const legacy = specs?.find(model => model.id === old);
	if (!modern || !legacy) throw new Error("Copilot did not discover both Claude rows");
	expect(modern).toMatchObject({ api: "anthropic-messages", reasoning: true });
	expect(buildModel(modern).thinking).toMatchObject({
		mode: "anthropic-adaptive",
		efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
	});
	expect(legacy).toMatchObject({ api: "anthropic-messages", reasoning: false });
	expect(buildModel(legacy).thinking).toBeUndefined();
});

it("restores the generated 1M sibling's wire id and trusted API headers offline", async () => {
	await withTempDir(async dir => {
		const options = {
			...host(row(opus, 1_000_000, 64_000, undefined, contextTier(200_000, 936_000))),
			cacheDbPath: path.join(dir, "models.db"),
		};
		await resolveProviderModels(options, "online");
		const { models } = await resolveProviderModels(options, "offline");
		const base = models.find(model => model.id === opus);
		const variant = models.find(model => model.id === longOpus);
		expect(base?.reasoning).toBe(true);
		expect(variant).toMatchObject({ requestModelId: opus, contextWindow: 1_000_000 });
		for (const model of [base, variant]) expect(model?.headers?.["X-GitHub-Api-Version"]).toBe("2026-08-01");
	});
});
