import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import {
	coreWeaveModelManagerOptions,
	MODELS_DEV_PROVIDER_DESCRIPTORS,
	mapModelsDevToModels,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, listFetch, restoreEnvAfterEach } from "./helpers/ucatalog2";

restoreEnvAfterEach("COREWEAVE_PROJECT", "WANDB_INFERENCE_PROJECT", "WANDB_ENTITY", "WANDB_PROJECT");

const COREWEAVE_ROW = {
	name: "GPT OSS 120B",
	api: "openai-completions",
	provider: "coreweave",
	baseUrl: "https://api.inference.wandb.ai/v1",
};

describe("CoreWeave Serverless Inference provider support", () => {
	test("discovers dynamic models with the CoreWeave project header", async () => {
		Bun.env.COREWEAVE_PROJECT = "team/project";
		for (const key of ["WANDB_INFERENCE_PROJECT", "WANDB_ENTITY", "WANDB_PROJECT"]) delete Bun.env[key];
		const { fetch, calls } = listFetch([{ id: "openai/gpt-oss-120b", name: "GPT OSS 120B" }, { id: "meta-llama/x" }]);
		const options = coreWeaveModelManagerOptions({ apiKey: "coreweave-test-key", fetch });
		const models = await discoverById(options);

		expect(options.providerId).toBe("coreweave");
		expect(calls).toMatchObject([
			{ url: "https://api.inference.wandb.ai/v1/models", authorization: "Bearer coreweave-test-key" },
		]);
		expect(new Headers(calls[0]?.init?.headers).get("openai-project")).toBe("team/project");
		expect(models.get("openai/gpt-oss-120b")).toMatchObject(COREWEAVE_ROW);
	});

	test("maps stencil.so wandb metadata; the effort ladder comes from the gpt-oss class rules", () => {
		const model = {
			name: "GPT OSS 120B",
			tool_call: true,
			reasoning: false,
			limit: { context: 131072, output: 32768 },
			cost: { input: 0.15, output: 0.6 },
		};
		const mapped = mapModelsDevToModels(
			{ wandb: { models: { "openai/gpt-oss-120b": model } } },
			MODELS_DEV_PROVIDER_DESCRIPTORS,
		);
		const spec = mapped.find(row => row.provider === "coreweave")!;
		expect(spec).toMatchObject({
			...COREWEAVE_ROW,
			id: "openai/gpt-oss-120b",
			reasoning: true,
			contextWindow: 131072,
			maxTokens: 32768,
			cost: { input: 0.15, output: 0.6, cacheRead: 0, cacheWrite: 0 },
		});
		expect(buildModel(spec).thinking).toEqual({ mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] });
	});
});
