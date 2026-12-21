import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { markOpenAIPriorityDowngrade } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { bodyFetch, responsesSse } from "./helpers/tai12";

function message(): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "openai-responses",
		provider: "openai",
		model: "gpt-5.2",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function responsesModel<TApi extends "openai-responses" | "openai-codex-responses">(
	api: TApi,
	provider: string,
	baseUrl: string,
) {
	return buildModel({
		id: "gpt-5.2",
		name: "GPT-5.2",
		api,
		provider,
		baseUrl,
		input: ["text"],
		reasoning: true,
		contextWindow: 128_000,
		maxTokens: 16_000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	});
}

const openai = responsesModel("openai-responses", "openai", "https://api.openai.com/v1");

it.each([
	["priority", undefined, false],
	["priority", "flex", false],
	["default", "priority", true],
] as const)(
	"checks the default echo against the body after a hook replaces %s with %s",
	async (requested, sent, denied) => {
		const { fetch, bodies } = bodyFetch(() => responsesSse("ok", "default"));
		const result = await streamOpenAIResponses(
			openai,
			{ messages: [{ role: "user", content: "Hi", timestamp: 0 }] },
			{
				apiKey: "test-key",
				preferWebsockets: false,
				fetch,
				serviceTier: requested,
				onPayload: payload => ({ ...(payload as object), service_tier: sent }),
			},
		).result();
		expect(result.stopReason).toBe("stop");
		expect(bodies.map(body => body.service_tier)).toEqual([sent]);
		expect(result.disabledFeatures?.includes("priority") ?? false).toBe(denied);
	},
);

describe("markOpenAIPriorityDowngrade", () => {
	it("marks a priority request served at a lower tier", () => {
		const output = message();
		markOpenAIPriorityDowngrade(openai, output, "default", "priority");
		expect(output.disabledFeatures).toEqual(["priority"]);
	});

	it("leaves a priority request served as priority unmarked", () => {
		const output = message();
		markOpenAIPriorityDowngrade(openai, output, "priority", "priority");
		expect(output.disabledFeatures).toBeUndefined();
	});

	it("ignores turns that never asked for priority", () => {
		const output = message();
		markOpenAIPriorityDowngrade(openai, output, "default", "flex");
		expect(output.disabledFeatures).toBeUndefined();
	});

	it("stays silent when the response omits the tier echo", () => {
		const output = message();
		markOpenAIPriorityDowngrade(openai, output, undefined, "priority");
		expect(output.disabledFeatures).toBeUndefined();
	});

	it("ignores a default-tier echo from a base URL override on the OpenAI provider", () => {
		const output = message();
		const relay = responsesModel("openai-responses", "openai", "https://relay.example/v1");
		markOpenAIPriorityDowngrade(relay, output, "default", "priority");
		expect(output.disabledFeatures).toBeUndefined();
	});

	it("ignores a relay even when a compat override marks it official", () => {
		const output = message();
		const relay = responsesModel("openai-responses", "openai", "https://relay.example/v1");
		const overridden = { ...relay, compat: { ...relay.compat, officialEndpoint: true } };
		markOpenAIPriorityDowngrade(overridden, output, "default", "priority");
		expect(output.disabledFeatures).toBeUndefined();
	});

	it("ignores the Codex endpoint, whose tier echo is not authoritative", () => {
		const output = message();
		const codex = responsesModel("openai-codex-responses", "openai-codex", "https://chatgpt.com/backend-api");
		markOpenAIPriorityDowngrade(codex, output, "default", "priority");
		expect(output.disabledFeatures).toBeUndefined();
	});

	it("does not duplicate an existing marker", () => {
		const output = message();
		output.disabledFeatures = ["priority"];
		markOpenAIPriorityDowngrade(openai, output, "default", "priority");
		expect(output.disabledFeatures).toEqual(["priority"]);
	});
});
