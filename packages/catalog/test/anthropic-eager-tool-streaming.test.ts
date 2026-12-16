import { expect, it } from "bun:test";
import { buildAnthropicClientOptions, streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { Context } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { fixtureModel } from "./helpers/ucatalog1";

const official = "https://api.anthropic.com";
const custom = "https://llm.example.com/v1/messages";
const context: Context = {
	messages: [{ role: "user", content: "Hi", timestamp: 0 }],
	tools: [{ name: "ping", description: "ping", parameters: { type: "object", properties: {} } }],
};

interface Endpoint {
	provider: string;
	baseUrl: string;
	apiKey?: string;
	reroute?: boolean;
	compat?: ModelSpec<"anthropic-messages">["compat"];
}
const optIn = { supportsEagerToolInputStreaming: true };
const endpoints: [string, Endpoint, boolean][] = [
	[
		"Copilot",
		{
			provider: "github-copilot",
			baseUrl: "https://api.githubcopilot.com",
			apiKey: JSON.stringify({ token: "ghc_test" }),
		},
		false,
	],
	["custom", { provider: "internal-anthropic", baseUrl: custom }, false],
	["official rerouted by the registry", { provider: "anthropic", baseUrl: official, reroute: true }, false],
	[
		"resolved official compat rerouted by the registry",
		{ provider: "anthropic", baseUrl: official, compat: optIn, reroute: true },
		false,
	],
	["custom explicit opt-in", { provider: "internal-anthropic", baseUrl: custom, compat: optIn }, true],
];

it.each(endpoints)("gates eager tool-input streaming for %s", async (_, endpoint, eager) => {
	const { provider, baseUrl, apiKey = "sk-ant-test", reroute, compat } = endpoint;
	const model = buildModel(fixtureModel("claude-haiku-4.5", "anthropic-messages", provider, { baseUrl, compat }));
	if (reroute) {
		expect(model.compat.supportsEagerToolInputStreaming).toBe(true);
		model.baseUrl = custom;
	}
	const { promise, resolve } = Promise.withResolvers<unknown>();
	streamAnthropic(model, context, { apiKey, signal: AbortSignal.abort(), onPayload: resolve });
	const payload = (await promise) as { tools?: Record<string, unknown>[] };
	expect(payload.tools).toHaveLength(1);
	if (eager) expect(payload.tools?.[0]).toHaveProperty("eager_input_streaming", true);
	else expect(payload.tools?.[0]).not.toHaveProperty("eager_input_streaming");

	if (provider === "github-copilot" || (!reroute && !eager)) {
		const options = buildAnthropicClientOptions({
			model,
			apiKey,
			extraBetas: [],
			stream: true,
			interleavedThinking: false,
			hasTools: true,
		});
		expect(options.defaultHeaders["anthropic-beta"] ?? "").not.toContain("fine-grained-tool-streaming-2025-05-14");
	}
});
