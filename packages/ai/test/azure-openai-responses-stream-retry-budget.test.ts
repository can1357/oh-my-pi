import { describe, expect, it } from "bun:test";
import { streamAzureOpenAIResponses } from "@oh-my-pi/pi-ai/providers/azure-openai-responses";
import type { Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { sseResponse, userContext } from "./helpers/tai8";

describe("issue #19729 - Azure stream replay vs transport retries", () => {
	it.each([
		// retry-after 0 keeps backoff sleeps out; the transport's own budget only, not doubled by replay.
		[
			"does not replay an HTTP 500 the transport already retried",
			() =>
				Response.json(
					{ error: { code: 500, message: "boom", type: "server_error" } },
					{ status: 500, headers: { "retry-after": "0" } },
				),
			6,
		],
		// The transport declines a wait past its cap and returns the 429 at once.
		[
			"does not replay an HTTP 429 whose Retry-After is past the transport's cap",
			() =>
				Response.json(
					{ error: { code: 429, message: "slow down", type: "rate_limit_error" } },
					{ status: 429, headers: { "retry-after": "3600" } },
				),
			1,
		],
		// HTTP 200 means only the outer replay can retry the in-stream error event.
		[
			"still replays an error event inside an HTTP 200 stream once",
			() =>
				sseResponse([{ type: "error", code: "rate_limit_exceeded", message: "rate limited", sequence_number: 0 }]),
			2,
		],
	])("%s", async (_name, respond, expectedPosts) => {
		let posts = 0;
		using server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch(request) {
				if (request.method !== "POST" || !new URL(request.url).pathname.endsWith("/responses")) {
					return new Response("not found", { status: 404 });
				}
				posts += 1;
				return respond();
			},
		});
		const baseUrl = `http://127.0.0.1:${server.port}/openai/v1`;
		const model: Model<"azure-openai-responses"> = buildModel({
			id: "gpt-5-mini",
			name: "GPT-5 Mini",
			api: "azure-openai-responses",
			provider: "azure",
			baseUrl,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		});
		const result = await streamAzureOpenAIResponses(model, userContext(), {
			apiKey: "dummy",
			azureBaseUrl: baseUrl,
			azureApiVersion: "v1",
			providerRetryWait: async () => {},
		}).result();

		expect(result.stopReason).toBe("error");
		expect(posts).toBe(expectedPosts);
	});
});
