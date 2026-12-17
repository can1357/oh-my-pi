import { expect, it } from "bun:test";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { chunk, deltaStream, recordingFetch, runStream, userContext } from "./helpers/tai8";

const routerSpec = {
	id: "auto-router",
	name: "Auto Router",
	provider: "litellm",
	baseUrl: "http://127.0.0.1:4000/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
} satisfies Omit<ModelSpec<"openai-completions">, "api">;
const router = buildModel({ ...routerSpec, api: "openai-completions" });
const pricedRouter = { ...router, cost: { input: 2, output: 4, cacheRead: 0, cacheWrite: 0 } };
const tokens = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
const reply = [{ role: "assistant", content: "ok" }];

it("records LiteLLM's final usage charge for an unpriced routing alias", async () => {
	const cost = 0.0000035;
	const response = deltaStream(reply, "stop", [chunk({ choices: [], usage: { ...tokens, cost } })]);
	const { result } = await runStream(router, userContext(), [response]);

	expect(result.usage).toMatchObject({ input: 10, output: 5, totalTokens: 15, cost: { input: cost, total: cost } });
});

it("keeps a zero LiteLLM charge even with nonzero catalog pricing and BYOK fields", async () => {
	const usage = { ...tokens, cost: 0, is_byok: true, cost_details: { upstream_inference_cost: 0.5 } };
	const response = deltaStream(reply, "stop", [chunk({ choices: [], usage })]);
	const { result } = await runStream(pricedRouter, userContext(), [response]);

	expect(result.usage.cost).toMatchObject({ input: 0, output: 0, total: 0 });
});

it.each([
	["missing", ""],
	["negative", ',"cost":-1'],
	["non-numeric", ',"cost":"0.5"'],
	["non-finite", ',"cost":1e309'],
])("keeps the catalog estimate for a %s LiteLLM cost", async (_scenario, costField) => {
	const usage = `{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15${costField}}`;
	const response = deltaStream(reply, "stop", [`{"choices":[],"usage":${usage}}`]);
	const { result } = await runStream(pricedRouter, userContext(), [response]);

	expect(result.usage.cost.total).toBeCloseTo(0.00004, 12);
});

it("records the charge from LiteLLM's completed Responses event", async () => {
	const model = buildModel({ ...routerSpec, api: "openai-responses" });
	const cost = 0.12345;
	const fetch = recordingFetch([
		{ type: "response.output_text.delta", delta: "ok" },
		{
			type: "response.completed",
			response: { status: "completed", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, cost } },
		},
	]);
	const result = await streamOpenAIResponses(model, userContext(), { apiKey: "test-key", fetch }).result();

	expect(result.usage).toMatchObject({ input: 10, output: 5, totalTokens: 15, cost: { total: cost } });
});
