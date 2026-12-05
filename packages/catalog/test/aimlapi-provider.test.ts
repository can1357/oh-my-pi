import { describe, expect, test } from "bun:test";
import {
	aimlApiModelManagerOptions,
	isLikelyAimlApiChatModelId,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { listFetch } from "./helpers/ucatalog2";

describe("AIML API built-in provider", () => {
	test("discovers chat models over the OpenAI-compatible completions transport", async () => {
		const { fetch, calls } = listFetch([
			{ id: "alibaba/qwen-image" },
			{ id: "claude-sonnet-4-5" },
			{ id: "gpt-4o", name: "GPT-4o" },
			{ id: "text-embedding-3-large" },
		]);
		const options = aimlApiModelManagerOptions({ apiKey: "aiml-test-key", fetch });
		const models = await options.fetchDynamicModels?.();

		expect(options.providerId).toBe("aimlapi");
		expect(calls).toMatchObject([
			{ url: "https://api.aimlapi.com/v1/models", authorization: "Bearer aiml-test-key" },
		]);
		expect(models?.map(model => model.id)).toEqual(["claude-sonnet-4-5", "gpt-4o"]);
		expect(models?.[1]).toMatchObject({
			name: "GPT-4o",
			api: "openai-completions",
			provider: "aimlapi",
			baseUrl: "https://api.aimlapi.com/v1",
		});
	});

	test("routes a listing under its own prefix to effort variants under that prefix", async () => {
		// The bundled row routes thinking to the `-thinking` variant by bare id; a gateway
		// listing the model as `aimlapi/...` names that variant the same way.
		const listed = "aimlapi/baidu/ernie-4-5-21b-a3b";
		const { fetch } = listFetch([{ id: listed }]);
		const options = aimlApiModelManagerOptions({ apiKey: "aiml-test-key", baseUrl: "https://gw.example/v1", fetch });
		const models = await options.fetchDynamicModels?.();
		const model = models?.find(row => (row.requestModelId ?? row.id) === listed);

		expect(model?.thinking?.effortRouting?.off).toBe(listed);
		expect(model?.thinking?.effortRouting?.high).toBe(`${listed}-thinking`);
	});

	test.each([
		["alibaba/qwen-image", false],
		["gpt-4o-mini-tts", false],
		["google/veo-3.1-first-last-image-to-video", false],
		["text-embedding-3-large", false],
		["bytedance/seedance-1-0-lite-i2v", false],
		["dall-e-3", false],
		["flux-2", false],
		["imagen-3.0-generate-002", false],
		["sora-2-i2v", false],
		["whisper-large", false],
		["gpt-4o", true],
		["deepseek-v3.2", true],
	] as const)("classifies %s as chat=%p", (id, chat) => {
		expect(isLikelyAimlApiChatModelId(id)).toBe(chat);
	});
});
