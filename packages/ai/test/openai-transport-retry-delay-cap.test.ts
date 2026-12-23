import { describe, expect, it } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { AssistantMessage, Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { gpt4oMini } from "./helpers/tai8";

const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 1_000 }] };
const responsesModel = getBundledModel("openai", "gpt-5-mini") as Model<"openai-responses">;

type Run = (fetch: FetchImpl, maxRetryDelayMs: number) => Promise<AssistantMessage>;

const runs: [string, Run][] = [
	[
		"openai-completions",
		(fetch, maxRetryDelayMs) =>
			streamOpenAICompletions(gpt4oMini, context, {
				apiKey: "test-key",
				fetch,
				maxRetryDelayMs,
				providerRetryWait: async () => {},
			}).result(),
	],
	[
		"openai-responses",
		(fetch, maxRetryDelayMs) =>
			streamOpenAIResponses(responsesModel, context, {
				apiKey: "test-key",
				fetch,
				maxRetryDelayMs,
				providerRetryWait: async () => {},
			}).result(),
	],
];

// #23550: `retry.maxDelayMs` reaches the provider as `maxRetryDelayMs`; a
// Retry-After past it must surface at once so session retry/fallback runs.
describe("OpenAI-wire transport honors maxRetryDelayMs", () => {
	it.each(runs)("%s surfaces an over-cap Retry-After 429 without retrying", async (_api, run) => {
		let posts = 0;
		const fetch: FetchImpl = async () => {
			posts += 1;
			return Response.json(
				{ error: { message: "rate limited", type: "rate_limit_error" } },
				{ status: 429, headers: { "retry-after": "59" } },
			);
		};

		const result = await run(fetch, 20_000);

		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(429);
		expect(posts).toBe(1);
	});
});
