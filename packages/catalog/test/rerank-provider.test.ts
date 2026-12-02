import { expect, test } from "bun:test";
import { compiledSeed } from "./helpers/ucatalog2";

test("OpenRouter's documented rerank seed resolves onto the rerank runner", async () => {
	const { kindApis, models } = await compiledSeed("openrouter", "openrouter-rerank");
	expect(kindApis?.rerank).toBe("openrouter-rerank");
	expect(models).toMatchObject([
		{
			id: "cohere/rerank-v3.5",
			kind: "rerank",
			api: "openrouter-rerank",
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
	]);
	expect(models).toHaveLength(1);
});
