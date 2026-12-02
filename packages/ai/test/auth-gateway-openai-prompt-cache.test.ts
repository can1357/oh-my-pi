import { describe, expect, it } from "bun:test";
import { startMockGateway } from "./helpers/tai7";

const unsupported = (wire: string) => ({
	type: "invalid_request_error",
	message: `${wire}: prompt_cache_options and prompt_cache_breakpoint are unsupported by this auth-gateway route; use /v1/pi/stream with options.promptCache instead`,
});
const breakpoint = { prompt_cache_breakpoint: { mode: "explicit" } };

describe("auth-gateway explicit OpenAI prompt cache controls", () => {
	it("rejects raw controls clearly and forwards the pi-native policy", async () => {
		await using gw = await startMockGateway({ id: "gateway-prompt-cache", handler: () => ({ content: ["ok"] }) });
		const rejected: Array<[route: string, body: object, wire: string]> = [
			[
				"/v1/chat/completions",
				{ messages: [{ role: "user", content: "hi" }], prompt_cache_options: { mode: "explicit", ttl: "30m" } },
				"openai-chat",
			],
			[
				"/v1/responses",
				{ input: [{ role: "user", content: [{ type: "input_text", text: "hi", ...breakpoint }] }] },
				"openai-responses",
			],
			[
				"/v1/responses",
				{
					input: [
						{ type: "function_call", call_id: "call_1", name: "lookup", arguments: "{}" },
						{
							type: "function_call_output",
							call_id: "call_1",
							output: [{ type: "input_text", text: "done", ...breakpoint }],
						},
					],
				},
				"openai-responses",
			],
		];
		for (const [route, body, wire] of rejected) {
			const response = await gw.post(route, { model: "gateway-prompt-cache", ...body });
			expect(response.status).toBe(400);
			expect(await response.json()).toEqual({ error: unsupported(wire) });
		}

		const promptCache = { mode: "explicit", ttl: "30m", breakpoint: "none" } as const;
		const piResponse = await gw.post("/v1/pi/stream", {
			modelId: "gateway-prompt-cache",
			context: { messages: [{ role: "user", content: "hi", timestamp: 0 }] },
			options: { promptCache },
			stream: false,
		});
		expect(piResponse.status).toBe(200);
		expect(gw.mock.calls).toHaveLength(1);
		expect(gw.mock.calls[0]?.options?.promptCache).toEqual(promptCache);
	});
});
