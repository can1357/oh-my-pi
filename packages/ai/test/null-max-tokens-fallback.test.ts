import { expect, it } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { bodyFetch } from "./helpers/tai12";
import { testModel, userMessage } from "./helpers/uai7";

const context = { messages: [userMessage("ping")] };
const limits = { maxTokens: null, contextWindow: 100_000 };

it("uses a finite default on Anthropic Messages when the catalog ceiling is null", async () => {
	const model = testModel({
		...limits,
		id: "claude-custom",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
	});
	const { fetch, bodies } = bodyFetch(() => new Response("{}", { status: 400 }));
	await streamAnthropic(model, context, { apiKey: "k", fetch }).result();
	expect(bodies[0]?.max_tokens).toBe(64_000);
});

const openai = { ...limits, provider: "openai", baseUrl: "https://api.openai.com/v1" };
it.each([
	["gpt-custom", 100_000],
	["moonshotai/kimi-k2", undefined],
] as const)("sends a finite Completions ceiling for %s", async (id, maxTokens) => {
	const model = testModel({ ...openai, id, api: "openai-completions" });
	const { fetch, bodies } = bodyFetch(() => new Response("{}", { status: 400 }));
	await streamOpenAICompletions(model, context, { apiKey: "k", maxTokens, fetch }).result();
	expect(bodies[0]?.max_completion_tokens).toBe(64_000);
});

it("clamps explicit Responses max tokens when the catalog ceiling is null", async () => {
	const model = testModel({ ...openai, id: "gpt-responses-custom", api: "openai-responses" });
	const { fetch, bodies } = bodyFetch(() => new Response("{}", { status: 400 }));
	await streamOpenAIResponses(model, context, { apiKey: "k", maxTokens: 100_000, fetch }).result();
	expect(bodies[0]?.max_output_tokens).toBe(64_000);
});
