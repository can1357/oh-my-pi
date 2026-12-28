import { describe, expect, it } from "bun:test";
import { chunk, gpt4oMini, runStream, userContext } from "./helpers/tai8";

// Aggregators (OpenRouter, …) report the serving upstream via a top-level `provider`
// field on every chunk; it is surfaced on the assistant message for attribution.
describe("openai-completions upstream provider capture", () => {
	it.each([["Anthropic"], [undefined]])("records upstream provider %p", async provider => {
		const { result } = await runStream(gpt4oMini, userContext(), [
			[
				chunk({ provider, choices: [{ index: 0, delta: { content: "Hi" } }] }),
				chunk({ provider, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
			],
		]);

		expect(result.upstreamProvider).toBe(provider);
		expect(result.content).toEqual([{ type: "text", text: "Hi" }]);
	});
});
