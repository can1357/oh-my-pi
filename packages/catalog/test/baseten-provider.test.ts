import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { basetenModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { fixtureModel, withTempDir } from "./helpers/ucatalog1";

const baseUrl = "https://inference.baseten.co/v1";
const apiKey = "baseten-test-key";
const glmIds = ["zai-org/GLM-5.3", "zai-org/GLM-5.3-Flash"];
const fullLadder = [Effort.Low, Effort.High, Effort.Max];

function row(id: string, overrides: Record<string, unknown> = {}) {
	return { id, object: "model", supported_features: ["tools", "reasoning"], ...overrides };
}

async function discover(...data: { id: string }[]) {
	const calls: [string, string | null][] = [];
	const fetch: FetchImpl = async (input, init) => {
		calls.push([String(input), new Headers(init?.headers).get("authorization")]);
		return Response.json({ data });
	};
	const models = await basetenModelManagerOptions({ apiKey, fetch }).fetchDynamicModels?.();
	return { calls, models };
}

describe("Baseten provider discovery", () => {
	test("authenticates model discovery and converts provider limits, image inputs and per-token prices", async () => {
		const { calls, models } = await discover(
			row("zai-org/GLM-5.3-Flash", {
				context_length: 1_048_576,
				max_completion_tokens: 131_072,
				input_modalities: ["text", "image"],
				pricing: { prompt: "0.00000015", completion: "0.0000005", input_cache_read: "0.00000003" },
			}),
		);
		expect(calls).toEqual([[`${baseUrl}/models`, `Bearer ${apiKey}`]]);
		expect(models?.[0]).toMatchObject({
			provider: "baseten",
			api: "openai-completions",
			input: ["text", "image"],
			contextWindow: 1_048_576,
			maxTokens: 131_072,
			cost: { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 },
		});
	});

	test.each(["moonshotai/Kimi-K2.7-Code", "zai-org/GLM-4.7"])(
		"does not expose the reasoning flag from %s",
		async id => {
			const { models } = await discover(row(id));
			expect(models?.[0]?.reasoning).toBe(false);
		},
	);

	const cases: { id: string; feature?: string; efforts: readonly Effort[]; defaultLevel?: Effort }[] = [
		{ id: "moonshotai/Kimi-K3", feature: "reasoning_effort", efforts: fullLadder, defaultLevel: Effort.Max },
		{ id: "deepseek-ai/DeepSeek-V4-Flash-0731", efforts: fullLadder },
		{ id: "deepseek-ai/DeepSeek-V4.1-Flash", efforts: fullLadder },
		{ id: "zai-org/GLM-5.2-Fast", efforts: [Effort.High, Effort.Max] },
		...glmIds.map(id => ({ id, efforts: fullLadder, defaultLevel: Effort.Max })),
	];
	test.each(cases)(
		"uses the model-specific reasoning ladder for $id (including V4 Flash, #11907)",
		async ({ id, feature, efforts, defaultLevel }) => {
			const { models } = await discover(row(id, { supported_features: ["tools", feature ?? "reasoning"] }));
			const model = models?.[0];
			if (!model) throw new Error(`Baseten ${id} was not discovered`);
			expect(model.reasoning).toBe(true);
			expect(buildModel(model).thinking).toMatchObject({
				mode: "effort",
				efforts,
				...(defaultLevel && { defaultLevel }),
			});
		},
	);

	test("invalidates cached GLM-5.3 reasoning metadata on upgrade", async () => {
		await withTempDir(async dir => {
			const options = { ...basetenModelManagerOptions({ apiKey }), cacheDbPath: path.join(dir, "models.db") };
			const models = glmIds.map(id => fixtureModel(id, "openai-completions", "baseten", { baseUrl }));
			await resolveProviderModels(
				{
					...options,
					dropCachedModelIdsOnStaticMismatch: undefined,
					fetchDynamicModels: async () => models.map(model => ({ ...model, reasoning: false })),
				},
				"online",
			);
			let fetches = 0;
			const upgraded = await resolveProviderModels(
				{
					...options,
					fetchDynamicModels: async () => {
						fetches++;
						return models;
					},
				},
				"online-if-uncached",
			);
			expect(fetches).toBe(1);
			for (const id of glmIds) {
				const model = upgraded.models.find(candidate => candidate.id === id);
				expect(model?.reasoning).toBe(true);
				expect(model?.thinking).toEqual({
					mode: "effort",
					efforts: fullLadder,
					defaultLevel: Effort.Max,
					requiresEffort: true,
				});
			}
		});
	});

	test("preserves reported audio and video input modalities", async () => {
		const { models } = await discover(
			row("Qwen/Qwen3-Omni-30B-A3B", { input_modalities: ["text", "image", "audio", "video"] }),
			row("Qwen/Qwen2.5-VL-72B-Instruct", { input_modalities: ["text", "image"] }),
			row("audio-only-model", { input_modalities: ["text", "audio"] }),
		);
		expect(models?.find(m => m.id === "Qwen/Qwen3-Omni-30B-A3B")?.input).toEqual(["text", "image", "audio", "video"]);
		expect(models?.find(m => m.id === "Qwen/Qwen2.5-VL-72B-Instruct")?.input).toEqual(["text", "image"]);
		expect(models?.find(m => m.id === "audio-only-model")?.input).toEqual(["text", "audio"]);
	});

	test("lets a live input_modalities list narrow a bundled row of the same id", async () => {
		await withTempDir(async dir => {
			const fetch: FetchImpl = async () =>
				Response.json({ data: [row("moonshotai/Kimi-K3", { input_modalities: ["text"] })] });
			const resolved = await resolveProviderModels(
				{ ...basetenModelManagerOptions({ apiKey, fetch }), cacheDbPath: path.join(dir, "models.db") },
				"online",
			);
			expect(resolved.models.find(model => model.id === "moonshotai/Kimi-K3")?.input).toEqual(["text"]);
		});
	});
});
