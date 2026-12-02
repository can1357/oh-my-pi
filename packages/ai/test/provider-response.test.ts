import { describe, expect, it } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Model, ProviderResponseMetadata } from "@oh-my-pi/pi-ai/types";
import { normalizeProviderResponse, notifyProviderResponse } from "@oh-my-pi/pi-ai/utils/provider-response";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { sseResponse, userContext } from "./helpers/uai9";

describe("provider response metadata", () => {
	it("normalizes response status, headers, and request id", () => {
		const response = new Response(null, {
			status: 202,
			headers: {
				"X-Request-ID": "req_123",
				"X-RateLimit-Remaining": "42",
			},
		});

		expect(normalizeProviderResponse(response, "req_123")).toEqual({
			status: 202,
			headers: {
				"x-request-id": "req_123",
				"x-ratelimit-remaining": "42",
			},
			requestId: "req_123",
		});
	});

	it("invokes the response callback with normalized metadata", async () => {
		const seen: Array<{ response: ProviderResponseMetadata; model: Model | undefined }> = [];
		const model = { provider: "openai", api: "openai-responses", id: "gpt-test" } as Model;

		await notifyProviderResponse(
			{
				onResponse: (response, responseModel) => {
					seen.push({ response, model: responseModel });
				},
			},
			new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } }),
			model,
			null,
			{ attempt: 1 },
		);

		expect(seen).toEqual([
			{
				response: {
					status: 204,
					headers: { "cache-control": "no-store" },
					requestId: null,
					metadata: { attempt: 1 },
				},
				model,
			},
		]);
	});
});

it("invokes onResponse for the default openai-completions path through streamSimple", async () => {
	const model: Model<"openai-completions"> = {
		...(getBundledModel("openai", "gpt-4o-mini") as Model<"openai-completions">),
		api: "openai-completions",
	};

	const fetchMock = async () =>
		sseResponse(
			[
				{ id: "chatcmpl-onresponse", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
				"[DONE]",
			],
			{ "x-request-id": "req_stream_simple" },
		);

	const seen: ProviderResponseMetadata[] = [];
	const result = await streamSimple(model, userContext("hello"), {
		apiKey: "test-key",
		fetch: fetchMock,
		onResponse: response => {
			seen.push(response);
		},
	}).result();

	expect(result.stopReason).toBe("stop");
	expect(seen).toHaveLength(1);
	expect(seen[0]?.status).toBe(200);
	expect(seen[0]?.headers["x-request-id"]).toBe("req_stream_simple");
});
