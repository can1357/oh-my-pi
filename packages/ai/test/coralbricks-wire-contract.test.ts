// The Coral Chat Completions contract uses reasoning_effort, reasoning_content and free cache reads.
import { expect, it } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { coralbricksModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { scriptedChat } from "./helpers/uai7";

const baseUrl = "https://inference.coralbricks.ai/v1";
const apiKey = "cb-test-key";
const glmId = "glm-5.3-fast";
const deepSeekId = "deepseek-v4.1-flash-fast";
const models = getBundledModels("coralbricks") as readonly Model<"openai-completions">[];

function model(id: string): Model<"openai-completions"> {
	const found = models.find(candidate => candidate.id === id);
	if (!found) throw new Error(`Missing bundled CoralBricks model ${id}`);
	return found;
}

it.each([
	[glmId, { reasoning: "high" }, "high"],
	[glmId, { disableReasoning: true }, "low"],
	[deepSeekId, {}, undefined],
	[deepSeekId, { disableReasoning: true }, "none"],
] as const)("uses Coral's chat endpoint and maps %s %j to effort %j", async (id, options, effort) => {
	const { url, headers, payload, result } = await scriptedChat(model(id), { apiKey, maxTokens: 1024, ...options });
	expect(result.stopReason).toBe("stop");
	expect(url).toBe(`${baseUrl}/chat/completions`);
	expect(headers.get("authorization")).toBe("Bearer cb-test-key");
	expect(payload).toMatchObject({ model: id, max_tokens: 1024 });
	expect(payload.reasoning_effort).toBe(effort);
	for (const field of ["max_completion_tokens", "store", "thinking", "reasoning", "enable_thinking"]) {
		expect(payload).not.toHaveProperty(field);
	}
});

it("uses discovery metadata to encode thinking effort and off for models without KDL entries", async () => {
	const options = coralbricksModelManagerOptions({
		apiKey,
		fetch: async () =>
			Response.json({
				data: [false, true].map(mandatory => ({
					id: mandatory ? "coral-future-mandatory" : "coral-future-optional",
					supports_reasoning: true,
					context_length: 32768,
					reasoning: {
						supported_efforts: ["low", "high", "max"],
						default_effort: mandatory ? "max" : "none",
						mandatory,
						disable: mandatory ? null : { reasoning_effort: "none" },
					},
				})),
			}),
	});
	const discovered = (await options.fetchDynamicModels?.())?.map(spec => buildModel(spec));
	const optional = discovered?.find(entry => entry.id === "coral-future-optional");
	const mandatory = discovered?.find(entry => entry.id === "coral-future-mandatory");
	if (!optional || !mandatory) throw new Error("Expected both discovered CoralBricks models");
	for (const [target, options, effort] of [
		[optional, { reasoning: "high" }, "high"],
		[optional, { disableReasoning: true }, "none"],
		[optional, {}, undefined],
		[mandatory, { disableReasoning: true }, "low"],
	] as const) {
		const { payload, result } = await scriptedChat(target, { apiKey, ...options });
		expect(result.stopReason).toBe("stop");
		expect(payload.reasoning_effort).toBe(effort);
	}
});

it("parses streamed reasoning_content before the final text", async () => {
	const { result } = await scriptedChat(model(glmId), { apiKey, reasoning: "high" }, [
		{ reasoning_content: '1. The user asks "What is 2+2?"' },
		{ content: "4" },
	]);
	expect(result.stopReason).toBe("stop");
	expect(result.content).toEqual([
		{
			type: "thinking",
			thinking: '1. The user asks "What is 2+2?"',
			thinkingSignature: "reasoning_content",
			summary: false,
			duration: expect.any(Number),
		},
		{ type: "text", text: "4" },
	]);
});

it("counts free cached reads and bills writes at the model's cache-write rate", async () => {
	const { result } = await scriptedChat(model(deepSeekId), { apiKey }, undefined, {
		prompt_tokens: 1000,
		prompt_tokens_details: { cached_tokens: 900, cache_write_tokens: 90 },
		completion_tokens: 10,
	});
	expect(result.usage).toMatchObject({ cacheRead: 900, cacheWrite: 90, cost: { cacheRead: 0 } });
	expect(result.usage.cost.cacheWrite).toBeCloseTo(0.0000081, 9); // 90 tokens at $0.09/M.
});
