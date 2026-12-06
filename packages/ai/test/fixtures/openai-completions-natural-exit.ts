import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

// A one-shot SDK script: it awaits one response from the host at argv[2],
// prints its stop reason, and ends without `process.exit`, so whatever still
// holds the transport open decides when the process exits.
const baseUrl = process.argv[2];
if (!baseUrl) throw new Error("usage: openai-completions-natural-exit.ts <base-url>");

const model: Model<"openai-completions"> = buildModel({
	id: "natural-exit-fixture",
	name: "Natural exit fixture",
	api: "openai-completions",
	provider: "custom",
	baseUrl,
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
});
const result = await streamOpenAICompletions(
	model,
	{ messages: [{ role: "user", content: "hello", timestamp: 0 }] },
	{ apiKey: "test-key" },
).result();
process.stdout.write(`${result.stopReason}\n`);
