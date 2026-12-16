import { describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

const REFUSAL =
	"Invalid prompt: your prompt was flagged as potentially violating our usage policy. Please try again with a different prompt.";

describe("usage-policy refusal classification", () => {
	it("is content-blocked and never retried, whatever 5xx carried it", () => {
		const error = new AIError.ProviderHttpError(`502 ${REFUSAL}`, 502);
		expect(AIError.is(AIError.classify(error), AIError.Flag.ContentBlocked)).toBe(true);
		expect(AIError.retriable(AIError.classify(error))).toBe(false);
		expect(AIError.isProviderRetryableError(error)).toBe(false);
		expect(AIError.isProviderRetryableError(new AIError.ProviderHttpError("502 Bad Gateway", 502))).toBe(true);
	});

	it("is answered by the gateway as a 400, not the 502 that carried it", () => {
		expect(AIError.classifyGatewayError(new AIError.ProviderHttpError(REFUSAL, 502))).toMatchObject({
			status: 400,
			type: "invalid_request_error",
		});
		expect(AIError.classifyGatewayError(new Error("upstream exploded")).status).toBe(502);
	});
});

describe("OpenAI Responses behind a relaying gateway", () => {
	const model = getBundledModel("openai", "gpt-5-mini") as Model<"openai-responses">;
	const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 1 }] };

	function events(...frames: unknown[]): Response {
		return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
			headers: { "content-type": "text/event-stream" },
		});
	}
	const completed = () =>
		events(
			{ type: "response.created", response: { id: "resp_ok" } },
			{
				type: "response.output_item.done",
				item: { type: "message", id: "msg_ok", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
			},
			{
				type: "response.completed",
				response: {
					id: "resp_ok",
					status: "completed",
					usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
				},
			},
		);

	async function run(first: () => Response) {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		let calls = 0;
		const fetch: FetchImpl = async () => (++calls === 1 ? first() : completed());
		const result = await streamOpenAIResponses(model, context, {
			apiKey: "gateway-key",
			fetch,
			providerRetryWait: async () => {},
		}).result();
		return { calls, result };
	}

	it.each([
		[
			"an HTTP 502 refusal body",
			() => new Response(JSON.stringify({ error: { message: REFUSAL } }), { status: 502 }),
		],
		[
			"a streamed response.failed refusal under a 502",
			() =>
				events(
					{ type: "response.created", response: { id: "resp_failed" } },
					{
						type: "response.failed",
						response: {
							id: "resp_failed",
							status: "failed",
							output: [],
							error: { status: 502, message: REFUSAL },
						},
					},
				),
		],
	])("does not resend %s", async (_name, first) => {
		const { calls, result } = await run(first);
		expect(calls).toBe(1);
		expect(result.stopReason).toBe("error");
		expect(AIError.is(result.errorId, AIError.Flag.ContentBlocked)).toBe(true);
	});

	it("still retries an ordinary HTTP 502", async () => {
		const { calls, result } = await run(
			() => new Response(JSON.stringify({ error: { message: "Bad gateway" } }), { status: 502 }),
		);
		expect(calls).toBe(2);
		expect(result.stopReason).toBe("stop");
	});
});
