import { expect, it } from "bun:test";
import { streamOllama } from "@oh-my-pi/pi-ai/providers/ollama";
import { captureFetch, modelFixture, ndjson, userContext } from "./helpers/uai9";

const model = modelFixture({
	id: "deepseek-v4-flash",
	api: "ollama-chat",
	provider: "ollama-cloud",
	baseUrl: "https://ollama.com",
	reasoning: true,
});

it("demotes the trailing agent developer turn when no user turn survives", async () => {
	const { fetch, requests } = captureFetch(() =>
		ndjson({ message: { content: "ok" }, done: true, done_reason: "stop" }),
	);
	await streamOllama(
		model,
		{
			systemPrompt: ["static system"],
			messages: [
				{
					role: "developer",
					content: [{ type: "text", text: "Plan approved." }],
					attribution: "agent",
					timestamp: 0,
				},
			],
		},
		{ apiKey: "test-key", fetch },
	).result();
	const { messages } = requests[0].body as { messages: Array<{ role: string; content: string }> };
	expect(messages[0].role).toBe("system");
	expect(messages.at(-1)).toMatchObject({ role: "user", content: expect.stringContaining("Plan approved.") });
});

it('surfaces done_reason:"load" as an error rather than an empty stop', async () => {
	const result = await streamOllama(model, userContext("hi"), {
		apiKey: "test-key",
		fetch: async () => ndjson({ message: { content: "" }, done: true, done_reason: "load" }),
		providerRetryWait: async () => {},
	}).result();
	expect(result).toMatchObject({ stopReason: "error", errorMessage: expect.stringContaining("load") });
});
