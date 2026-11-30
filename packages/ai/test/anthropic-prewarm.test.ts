import { describe, expect, it } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { Context, Model } from "@oh-my-pi/pi-ai/types";
import { withOfficialAnthropicEndpoint } from "./helpers";
import { captureFetch, modelFixture } from "./helpers/uai9";

function makeModel(id: string): Model<"anthropic-messages"> {
	return modelFixture({
		id,
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	});
}

const CONTEXT: Context = {
	systemPrompt: ["Keep this system prefix."],
	messages: [{ role: "user", content: "Keep this user prefix.", timestamp: 1 }],
};

function prewarmProbe() {
	return captureFetch(() =>
		Response.json({
			id: "msg_prewarm",
			type: "message",
			role: "assistant",
			content: [],
			stop_reason: "max_tokens",
			usage: { input_tokens: 3, output_tokens: 0, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 0 },
		}),
	);
}

withOfficialAnthropicEndpoint();

describe("Anthropic prompt-cache pre-warm", () => {
	it("sends the hooked request body non-streaming with max_tokens 0 and reports its usage", async () => {
		const { fetch, requests } = prewarmProbe();
		const hooked: unknown[] = [];
		const stream = streamAnthropic(makeModel("claude-sonnet-5"), CONTEXT, {
			apiKey: "sk-ant-test",
			maxTokens: 4_096,
			prewarm: true,
			fetch,
			onPayload: payload => {
				hooked.push(structuredClone(payload));
			},
		});
		const events = (await Array.fromAsync(stream)).map(event => event.type);
		const message = await stream.result();

		expect(events).toEqual(["start", "done"]);
		expect(hooked).toHaveLength(1);
		expect(requests).toHaveLength(1);
		expect(hooked[0]).toHaveProperty("max_tokens", 4_096);
		expect(requests[0].body).toEqual({ ...(hooked[0] as object), max_tokens: 0, stream: false });
		expect(message.content).toEqual([]);
		expect(message.stopReason).toBe("length");
		expect(message.usage).toMatchObject({ input: 3, output: 0, cacheRead: 90_000, cacheWrite: 0 });
		expect(message.usage.cost.total).toBeGreaterThan(0);
	});

	it("refuses budget thinking and forced tool choice before sending", async () => {
		const context: Context = {
			...CONTEXT,
			tools: [{ name: "lookup", description: "Look something up", parameters: { type: "object", properties: {} } }],
		};
		for (const options of [{ thinkingEnabled: true, thinkingBudgetTokens: 2_048 }, { toolChoice: "any" as const }]) {
			const { fetch, requests } = prewarmProbe();
			const message = await streamAnthropic(makeModel("claude-3-7-sonnet-20250219"), context, {
				apiKey: "sk-ant-test",
				prewarm: true,
				fetch,
				...options,
			}).result();
			expect(requests).toHaveLength(0);
			expect(message.stopReason).toBe("error");
			expect(message.errorMessage).toContain("max_tokens: 0");
		}
	});
});
