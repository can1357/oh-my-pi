import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import { kimiCodeModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { TempDir } from "@oh-my-pi/pi-utils";
import { applyGeneratedModelPolicies } from "../scripts/generated-policies";

const LIVE_K3 = {
	id: "k3",
	display_name: "K3",
	context_length: 1_048_576,
	supports_reasoning: true,
	supports_thinking_type: "only",
	think_efforts: {
		support: true,
		valid_efforts: ["low", "high", "max"],
		default_effort: "max",
	},
	protocol: null,
};

const ladder = {
	mode: "effort",
	efforts: [Effort.Low, Effort.High, Effort.Max],
	defaultLevel: Effort.Max,
	requiresEffort: true,
};
const apiKey = "test-key";

function host(models: readonly Record<string, unknown>[], key = apiKey, provider?: "kimi-code" | "kimi-code-global") {
	const requests: string[] = [];
	const fetch: FetchImpl = async input => {
		requests.push(String(input));
		return Response.json({ data: models });
	};
	return { options: kimiCodeModelManagerOptions({ apiKey: key, fetch }, provider), requests };
}

async function discover(models: readonly Record<string, unknown>[]) {
	return (await host(models).options.fetchDynamicModels?.())?.map(buildModel) ?? [];
}

describe("Kimi Code provider catalog", () => {
	it("keeps the live roster authoritative offline and scopes the cache to the credential", async () => {
		await using temp = await TempDir.create("kimi-code-credential-cache-");
		const cacheDbPath = temp.join("models.db");
		const a = host([{ ...LIVE_K3, id: "k3.1-pro" }], "plan-a");
		const b = host([{ ...LIVE_K3, id: "kimi-for-coding" }], "plan-b");
		for (const [mode, key, expected] of [
			["online-if-uncached", a, "k3.1-pro"],
			["online-if-uncached", b, "kimi-for-coding"],
			["offline", a, "k3.1-pro"],
			["offline", b, "kimi-for-coding"],
		] as const) {
			const result = await resolveProviderModels({ ...key.options, cacheDbPath }, mode);
			expect(result.models.map(model => model.id)).toEqual([expected]);
		}
		expect(a.requests).toEqual(["https://api.kimi.com/coding/v1/models"]);
		expect(b.requests).toEqual(a.requests);
	});

	it("keeps mainland and global endpoints and caches separate for the same key", async () => {
		await using temp = await TempDir.create("kimi-code-regional-cache-");
		const cacheDbPath = temp.join("models.db");
		for (const [provider, id, baseUrl] of [
			["kimi-code", "mainland-probe", "https://api.kimi.com/coding/v1"],
			["kimi-code-global", "global-probe", "https://api.kimi.ai/coding/v1"],
		] as const) {
			const { options, requests } = host([{ ...LIVE_K3, id }], apiKey, provider);
			const online = await resolveProviderModels({ ...options, cacheDbPath }, "online-if-uncached");
			expect(online.models[0]).toMatchObject({ id, provider, baseUrl });
			expect(requests).toEqual([`${baseUrl}/models`]);
			const offline = await resolveProviderModels({ ...options, cacheDbPath }, "offline");
			expect(offline.models.map(model => model.id)).toEqual([id]);
		}
	});

	it("preserves live Kimi thinking ladders during catalog regeneration", async () => {
		const { options } = host([
			LIVE_K3,
			...["k3.1-pro", "k3.1-pro-highspeed", "kimi-for-coding"].map(id => ({ ...LIVE_K3, id })),
		]);
		const models = await options.fetchDynamicModels?.();
		if (!models) throw new Error("Kimi Code dynamic discovery did not return models");
		applyGeneratedModelPolicies([...models]);
		for (const spec of models) {
			expect(spec.thinking).toMatchObject(ladder);
			expect(buildModel(spec).thinking).toMatchObject(spec.thinking!);
		}
	});

	it("does not invent an effort ladder for mandatory-thinking Highspeed without live controls", async () => {
		const models = await discover([{ ...LIVE_K3, id: "kimi-for-coding-highspeed", think_efforts: undefined }]);
		expect(models[0]?.reasoning).toBe(true);
		expect(models[0]?.thinking?.efforts ?? []).toEqual([]);
	});

	it("uses live K3 effort, mandatory-thinking, and native-protocol metadata", async () => {
		const models = await discover([LIVE_K3]);
		const model = models.find(candidate => candidate.id === "k3");

		expect(model).toMatchObject({
			id: "k3",
			name: "K3",
			reasoning: true,
			contextWindow: 1_048_576,
			maxTokens: 131_072,
			thinking: ladder,
			compat: {
				thinkingFormat: "kimi",
				kimiApiFormat: "openai",
			},
		});
	});

	it("uses server protocol while preserving legacy K2 discovery defaults", async () => {
		const models = await discover([
			{ ...LIVE_K3, id: "k3-anthropic", protocol: "anthropic" },
			{
				id: "kimi-for-coding",
				display_name: "K2.7 Code",
				context_length: 262_144,
				supports_reasoning: true,
			},
		]);
		const anthropic = models.find(candidate => candidate.id === "k3-anthropic");
		const legacy = models.find(candidate => candidate.id === "kimi-for-coding");

		expect(anthropic?.compat.kimiApiFormat).toBe("anthropic");
		expect(legacy?.compat).toMatchObject({ thinkingFormat: "zai" });
		// Unreported protocol resolves the provider-root KDL default (kimi-api-format "anthropic").
		expect(legacy?.compat.kimiApiFormat).toBe("anthropic");
		expect(legacy?.thinking?.efforts).toEqual([Effort.Minimal, Effort.Low, Effort.Medium, Effort.High]);
	});

	it("derives per-family output caps instead of a blanket constant (#6711)", async () => {
		const cases = [
			["k3.1-pro", 1_048_576, 131_072],
			["k3.1-pro-highspeed", 1_048_576, 131_072],
			["k3.2-flash", 1_048_576, 131_072],
			["k3-256k", 262_144, 131_072],
			["kimi-for-coding", 262_144, 32_768],
			["kimi-for-coding-highspeed", 262_144, 32_768],
			["kimi-k2", 262_144, 32_000],
		] as const;
		const models = await discover(
			cases.map(([id, context_length]) => ({ id, context_length, supports_reasoning: true })),
		);
		for (const [id, , maxTokens] of cases) expect(models.find(model => model.id === id)?.maxTokens).toBe(maxTokens);
	});

	it("lets supports_thinking_type override the legacy reasoning flag", async () => {
		const models = await discover([
			{ ...LIVE_K3, id: "non-thinking", supports_thinking_type: "no", think_efforts: undefined },
		]);

		expect(models[0]?.reasoning).toBe(false);
		expect(models[0]?.thinking).toBeUndefined();
	});

	it("uses public fallback prices when discovery omits them", async () => {
		const prices = [
			["k3.1-pro", 2, 10, 0.2, 2],
			["k3.1-pro-highspeed", 4, 20, 0.2, 4],
			["k3.2-flash", 0.3, 1.2, 0.006, 0.3],
			["k3", 3, 15, 0.3, 3],
			["kimi-for-coding", 0.95, 4, 0.19, 0],
			["kimi-k2", 0.6, 2.5, 0.15, 0],
		] as const;
		const models = await discover(prices.map(([id]) => ({ ...LIVE_K3, id })));
		for (const [id, input, output, cacheRead, cacheWrite] of prices) {
			expect(models.find(model => model.id === id)?.cost).toMatchObject({ input, output, cacheRead, cacheWrite });
		}
	});

	it("bills K3 and K3.1 Pro cache writes from the cold offline and failed-discovery catalogs", async () => {
		await using temp = await TempDir.create("kimi-code-cache-write-");
		for (const strategy of ["offline", "online"] as const) {
			const { models } = await resolveProviderModels(
				{
					...kimiCodeModelManagerOptions({
						apiKey: "test-key",
						fetch: async () => new Response(null, { status: 503 }),
					}),
					cacheDbPath: temp.join(`${strategy}.db`),
				},
				strategy,
			);
			for (const [id, expectedCost] of [
				["k3", 3],
				["k3-256k", 3],
				["k3.1-pro", 2],
				["k3.1-pro-highspeed", 4],
				["kimi-for-coding", 0],
			] as const) {
				const model = models.find(candidate => candidate.id === id);
				if (!model) throw new Error(`Missing ${id} in ${strategy} catalog`);
				const cost = calculateCost(model, {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 1_000_000,
					totalTokens: 1_000_000,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				});
				expect(cost.cacheWrite).toBe(expectedCost);
				expect(cost.total).toBe(expectedCost);
			}
		}
	});
});
