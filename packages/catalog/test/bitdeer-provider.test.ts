import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { bitdeerModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { listFetch, spec, withTempDir } from "./helpers/ucatalog2";

/** A row as `/v1/models` reports it with no bundled reference: an id and nothing else. */
const bare = (id: string) =>
	buildModel(spec("openai-completions", "bitdeer", id, { baseUrl: "https://api-inference.bitdeer.ai/v1" }));

describe("Bitdeer provider support", () => {
	// A wrong ladder sends an effort the model does not serve; a wrong off switch keeps billing reasoning tokens.
	test.each<[string, Effort[], boolean]>([
		["zai-org/GLM-5.4", [Effort.Low, Effort.High, Effort.Max], true],
		["deepseek-ai/DeepSeek-V4.1-Flash-1214", [Effort.Low, Effort.High, Effort.Max], false],
		["Qwen/Qwen3.8-27B", [Effort.Low, Effort.Medium, Effort.XHigh], false],
		["Qwen/Qwen4-35B-A3B", [Effort.Low, Effort.High, Effort.XHigh], false],
	])("%s offers %p, always reasoning: %p", (id, efforts, alwaysReasons) => {
		const model = bare(id);
		expect(model).toMatchObject({
			reasoning: true,
			thinking: { mode: "effort", efforts },
			compat: { reasoningDisableMode: "none-effort", thinkingFormat: "openai", supportsDeveloperRole: false },
		});
		expect(model.thinking?.requiresEffort ?? false).toBe(alwaysReasons);
	});

	test("live discovery is the whole roster: retired models drop and non-chat models stay out", async () => {
		const { fetch, calls } = listFetch(
			[
				"zai-org/GLM-5.3",
				"nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B",
				"BAAI/bge-m3",
				"BAAI/bge-reranker-v2-m3",
				"seedream-5.0-lite",
				"nvidia/NVIDIA-Nemotron-3.5-Decision-8B",
			].map(id => ({ id, object: "model", created: 0, owned_by: "bitdeer" })),
		);
		const models = await withTempDir(async dir => {
			const options = {
				...bitdeerModelManagerOptions({ apiKey: "bitdeer-key", fetch }),
				cacheDbPath: path.join(dir, "models.db"),
			};
			return (await resolveProviderModels(options, "online")).models;
		});

		expect(calls).toMatchObject([
			{ url: "https://api-inference.bitdeer.ai/v1/models", authorization: "Bearer bitdeer-key" },
		]);
		const byId = new Map(models.map(model => [model.id, model]));
		expect([...byId.keys()].sort()).toEqual(["nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B", "zai-org/GLM-5.3"]);
		// The id-only live row keeps the documented price and limits.
		const { name, cost, contextWindow, maxTokens } = getBundledModel("bitdeer", "zai-org/GLM-5.3");
		expect(byId.get("zai-org/GLM-5.3")).toMatchObject({ name, cost, contextWindow, maxTokens });
		// Nemotron has no effort levels, so it is offered as on or off.
		expect(byId.get("nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B")?.thinking?.efforts).toEqual([Effort.High]);
	});
});
