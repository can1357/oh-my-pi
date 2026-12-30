import { expect, it } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { GW_TOKEN, startMockGateway } from "./helpers/tai7";
import { testModel, userMessage } from "./helpers/uai7";

const apis: ("openai-responses" | "openai-completions")[] = ["openai-responses", "openai-completions"];

it.each(apis)("preserves the cache-write count through the auth gateway on %s", async api => {
	const usage = { input: 10, output: 5, cacheRead: 100, cacheWrite: 2_000, totalTokens: 2_115 };
	await using gateway = await startMockGateway({ provider: "anthropic", responses: [{ content: ["ok"], usage }] });
	const spec = {
		id: gateway.mock.id,
		provider: "openai",
		baseUrl: `${gateway.url}/v1`,
		cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 },
	};
	const context = { messages: [userMessage("hi")] };
	const options = { apiKey: GW_TOKEN };
	const stream =
		api === "openai-responses"
			? streamOpenAIResponses(testModel({ ...spec, api }), context, options)
			: streamOpenAICompletions(testModel({ ...spec, api }), context, options);
	const result = await stream.result();
	if (result.stopReason === "error") throw new Error(result.errorMessage);
	expect(result.usage).toMatchObject(usage);
	expect(result.usage.cost.cacheWrite).toBeCloseTo(0.0025, 8);
});
