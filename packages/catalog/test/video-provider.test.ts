import { expect, test } from "bun:test";
import { compiledSeed } from "./helpers/ucatalog2";

test("OpenRouter's bundled video fallbacks resolve onto the video runner", async () => {
	const { kindApis, models } = await compiledSeed("openrouter", "openrouter-video");
	expect(kindApis?.video).toBe("openrouter-video");
	expect(models.map(model => model.id)).toEqual(["google/veo-3.1", "minimax/hailuo-3", "alibaba/wan-2.7"]);
	for (const model of models) {
		expect(model).toMatchObject({
			kind: "video",
			api: "openrouter-video",
			baseUrl: "https://openrouter.ai/api/v1",
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		});
	}
});
