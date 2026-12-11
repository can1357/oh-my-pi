import { expect, it } from "bun:test";
import { streamOllama } from "@oh-my-pi/pi-ai/providers/ollama";
import { captureFetch, modelFixture, ndjson, userContext } from "./helpers/uai9";

const model = modelFixture({
	id: "qwen3:8b",
	api: "ollama-chat",
	provider: "ollama",
	baseUrl: "http://127.0.0.1:11434",
});
const context = userContext("List the files in the current directory.");
const error = "an error was encountered while running the model";

it.each([
	["before output", undefined],
	["after a text delta", { content: "The files are" }],
	["after a tool call", { tool_calls: [{ function: { name: "bash", arguments: { command: "ls" } } }] }],
] as const)("reports an Ollama in-band failure %s", async (_phase, message) => {
	const { fetch, requests } = captureFetch(() =>
		message ? ndjson({ message, done: false }, { error }) : ndjson({ error }),
	);
	const stream = streamOllama(model, context, { apiKey: "ollama", fetch });
	const events = await Array.fromAsync(stream);
	const result = await stream.result();
	expect(result).toMatchObject({ stopReason: "error", errorMessage: expect.stringContaining(error) });
	expect(result.errorStatus).toBeUndefined();
	expect(events.at(-1)?.type).toBe("error");
	expect(events.some(event => event.type === "done")).toBe(false);
	expect(requests).toHaveLength(1);
	if (message && "content" in message)
		expect(events).toContainEqual(expect.objectContaining({ type: "text_delta", delta: "The files are" }));
	if (message && "tool_calls" in message)
		expect(result.content).toContainEqual(
			expect.objectContaining({ type: "toolCall", name: "bash", arguments: { command: "ls" } }),
		);
});
