import { expect, it } from "bun:test";
import { streamOllama } from "@oh-my-pi/pi-ai/providers/ollama";
import { modelFixture, ndjson, userContext } from "./helpers/uai9";

const model = modelFixture({
	id: "deepseek-v4-pro",
	api: "ollama-chat",
	provider: "ollama-cloud",
	baseUrl: "https://ollama.com",
	reasoning: true,
	cost: { input: 0.66, output: 1.98, cacheRead: 0.022, cacheWrite: 0 },
});

it.each([
	[800, 200],
	[undefined, 1000],
])("prices Ollama usage with %s reported cached tokens", async (cached, input) => {
	const { usage } = await streamOllama(model, userContext("What is 17*23?"), {
		apiKey: "test-key",
		fetch: async () =>
			ndjson({
				message: { content: "391" },
				done: true,
				done_reason: "stop",
				prompt_eval_count: 1000,
				prompt_eval_cached_count: cached,
				eval_count: 50,
			}),
	}).result();
	expect(usage).toMatchObject({ cacheRead: cached ?? 0, input, output: 50, totalTokens: 1050 });
	if (cached !== undefined) {
		expect(usage.cost.input).toBeCloseTo(0.000132, 12);
		expect(usage.cost.output).toBeCloseTo(0.000099, 12);
		expect(usage.cost.cacheRead).toBeCloseTo(0.0000176, 12);
		expect(usage.cost.total).toBeCloseTo(0.0002486, 12);
	}
});
