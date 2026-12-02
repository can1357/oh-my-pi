import { expect, test } from "bun:test";
import { compiledSeed } from "./helpers/ucatalog2";

test.each([
	["openai", ["text-embedding-3-small", "text-embedding-3-large", "text-embedding-ada-002"], [0.02, 0.13, 0.1]],
	["openrouter", ["openai/text-embedding-3-small", "qwen/qwen3-embedding-8b"], [0.02, 0.01]],
] as const)("%s embedding seeds resolve onto the embeddings runner", async (provider, ids, inputCosts) => {
	const { models } = await compiledSeed(provider, "openai-embeddings");
	expect(models.map(model => [model.id, model.cost.input])).toEqual(ids.map((id, i) => [id, inputCosts[i]]));
	for (const model of models) {
		expect(model).toMatchObject({ kind: "embedding", api: "openai-embeddings", cost: { output: 0 } });
	}
});
