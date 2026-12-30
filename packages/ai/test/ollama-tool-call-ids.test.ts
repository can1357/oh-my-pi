import { expect, it } from "bun:test";
import { streamOllama } from "@oh-my-pi/pi-ai/providers/ollama";
import { modelFixture, ndjson, userContext } from "./helpers/uai9";

const model = modelFixture({
	id: "glm-5.4",
	api: "ollama-chat",
	provider: "ollama-cloud",
	baseUrl: "https://ollama.com",
	reasoning: true,
});

async function structuredCall() {
	const result = await streamOllama(model, userContext("Read the file"), {
		apiKey: "test-key",
		fetch: async () =>
			ndjson(
				{
					message: {
						content: "",
						tool_calls: [{ type: "function", function: { name: "read", arguments: { path: "AGENTS.md" } } }],
					},
					done: false,
				},
				{ done: true, done_reason: "tool_calls" },
			),
	}).result();
	return result.content.find(block => block.type === "toolCall");
}

it("generates unique IDs for structured tool calls in independent turns", async () => {
	const [first, second] = await Promise.all([structuredCall(), structuredCall()]);
	expect(first?.type).toBe("toolCall");
	expect(second?.type).toBe("toolCall");
	if (first?.type !== "toolCall" || second?.type !== "toolCall") throw new Error("Structured calls missing");
	expect(first.id).not.toBe(second.id);
});
