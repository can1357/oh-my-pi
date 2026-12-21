import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModel, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { helmcodeModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { type FetchCall, listFetch, withTempDir } from "./helpers/ucatalog2";

/** helmcode.com/docs/models "Controlling reasoning"; host class ladders would send `xhigh`. */
const DEEPSEEK_LADDER = [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.Max];
/** Qwen3.6/Gemma 4 treat `minimal` like `none`, and GLM documents low..max. */
const LOW_TO_MAX = [Effort.Low, Effort.Medium, Effort.High, Effort.Max];
/** No documented effort values for resold models; vendor ladders would send minimal/xhigh/max. */
const FRONTIER_LADDER = [Effort.Low, Effort.Medium, Effort.High];

async function resolveRoster(ids: readonly string[], calls?: FetchCall[]) {
	const stub = listFetch(ids.map(id => ({ id, owned_by: "helmcode" })));
	return withTempDir(async dir => {
		const result = await resolveProviderModels(
			{
				...helmcodeModelManagerOptions({ apiKey: "sk-helmcode", fetch: stub.fetch }),
				staticModels: getBundledModels("helmcode"),
				cacheDbPath: path.join(dir, "models.db"),
			},
			"online",
		);
		calls?.push(...stub.calls);
		return new Map(result.models.map(model => [model.id, model as Model<"openai-completions">]));
	});
}

describe("Helmcode provider support", () => {
	test("live roster drops non-chat SKUs, prunes absent seed rows, and keeps Helmcode's effort ladders", async () => {
		// gemma4 is absent, so its seed row is pruned; glm5.3-flash has no bundled row.
		const calls: FetchCall[] = [];
		const roster = [
			"deepseek-v4-flash",
			"qwen3.6",
			"glm5.3",
			"glm5.3-flash",
			"qwen3-embedding",
			"rerank",
			"kokoro",
			"whisper",
		];
		const byId = await resolveRoster(roster, calls);

		expect([...byId.keys()].sort()).toEqual(["deepseek-v4-flash", "glm5.3", "glm5.3-flash", "qwen3.6"]);
		expect(calls[0]).toMatchObject({
			url: "https://api.helmcode.com/v1/models",
			authorization: "Bearer sk-helmcode",
		});
		expect(byId.get("deepseek-v4-flash")?.thinking?.efforts).toEqual(DEEPSEEK_LADDER);
		for (const id of ["qwen3.6", "glm5.3", "glm5.3-flash"])
			expect(byId.get(id)?.thinking?.efforts).toEqual(LOW_TO_MAX);
	});

	test("thinking-off sends `none` where Helmcode documents it as the only way to skip reasoning", async () => {
		const byId = await resolveRoster(["deepseek-v4-flash", "qwen3.6", "gemma4", "glm5.3"]);
		// GLM documents no `none`; the lowest tier stays the off fallback.
		expect(
			Object.fromEntries([...byId.values()].map(model => [model.id, model.compat.reasoningDisableMode])),
		).toEqual({
			"deepseek-v4-flash": "none-effort",
			"qwen3.6": "none-effort",
			gemma4: "none-effort",
			"glm5.3": "lowest-effort",
		});
	});

	test("resold frontier ids inherit first-party vendor capabilities but keep Helmcode's wire shape", async () => {
		const vendors = {
			"claude-sonnet-5": "anthropic",
			// A gateway (aimlapi) ties Anthropic on limits and carries a zero price for this id.
			"claude-opus-4-7": "anthropic",
			"gpt-5.6-luna": "openai",
			"gemini-3.6-flash": "google",
		} as const;
		const byId = await resolveRoster(Object.keys(vendors));

		for (const id in vendors) {
			const vendor = getBundledModel(vendors[id as keyof typeof vendors], id);
			const model = byId.get(id);
			expect(model).toMatchObject({
				api: "openai-completions",
				baseUrl: "https://api.helmcode.com/v1",
				reasoning: true,
				input: vendor.input,
				contextWindow: vendor.contextWindow,
				maxTokens: vendor.maxTokens,
				cost: { input: vendor.cost.input, output: vendor.cost.output, cacheRead: vendor.cost.cacheRead },
				thinking: { mode: "effort", efforts: FRONTIER_LADDER },
			});
			expect(model?.webSearch).toBeUndefined();
		}
		expect(byId.get("claude-opus-4-7")?.cost.input).toBeGreaterThan(0);
		// Helmcode bills cache writes only for Anthropic models.
		expect(byId.get("claude-sonnet-5")?.cost.cacheWrite).toBe(
			getBundledModel("anthropic", "claude-sonnet-5").cost.cacheWrite,
		);
		expect(getBundledModel("openai", "gpt-5.6-luna").cost.cacheWrite).toBeGreaterThan(0);
		expect(byId.get("gpt-5.6-luna")?.cost.cacheWrite).toBe(0);
	});

	test("unknown open-weight ids inherit no other gateway's price, limits, or ladder", async () => {
		// Bundled on fireworks, deepseek, and others with per-token prices and non-Helmcode ladders.
		const model = (await resolveRoster(["deepseek-v4-pro"])).get("deepseek-v4-pro");
		expect(model?.cost).toMatchObject({ input: 0, output: 0 });
		expect(model?.contextWindow ?? null).toBeNull();
		// No reviewed ladder applies: the only dial is the provisional one a probe verifies.
		expect(model?.thinking?.unverified).toBe(true);
	});
});
