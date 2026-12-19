import { describe, expect, it } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { AssistantMessageEvent, Context, FetchImpl, Model, ProviderRetry } from "@oh-my-pi/pi-ai/types";
import {
	MIN_FITTED_OUTPUT_TOKENS,
	OUTPUT_FIT_HEADWAY_TOKENS,
	outputFitHeadway,
} from "@oh-my-pi/pi-catalog/compat/output-limits";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { sse, textEvents } from "./fixtures/openai-responses-server";
import { scriptedFetch } from "./helpers/tai4";
import { deltaChunk, deltaStream, sseResponse, userContext } from "./helpers/tai8";

// Verbatim Meta Model API rejection (muse-code/muse-ember-1.1, Strata server).
const META_INPUT = 598_135;
const META_REQUESTED = 524_288;
const META_WINDOW = 1_048_576;
const META_MESSAGE =
	"The input (598135 tokens) plus the requested output (524288 tokens) exceeds the model's context window of 1048576 tokens. Reduce the input or the maximum output tokens.";
const metaOverflow = () =>
	Response.json(
		{
			error: {
				message: META_MESSAGE,
				type: "invalid_request_error",
				param: "max_output_tokens",
				code: "context_length_exceeded",
			},
		},
		{ status: 400 },
	);

const STRATA_INPUT = 105_522;
const STRATA_REQUESTED = 25_571;
const STRATA_WINDOW = 131_072;
const STRATA_MESSAGE = "prompt (105522 tokens) + max tokens (25571) exceeds the context (131072)";
const strataOverflow = () =>
	Response.json({ error: { message: `400 ${STRATA_MESSAGE}`, type: "invalid_request_error" } }, { status: 400 });

const noWait = async () => {};

const responsesModel = getBundledModel("muse-code", "muse-ember-1.1") as Model<"openai-responses">;
const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 1 }] };

function fittedFor(model: Model, inputTokens: number, window: number): number {
	return window - inputTokens - (outputFitHeadway(model) ?? OUTPUT_FIT_HEADWAY_TOKENS);
}

async function collect(stream: AsyncIterable<AssistantMessageEvent>): Promise<AssistantMessageEvent[]> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

describe("output reservation overflow retry (OpenAI Responses)", () => {
	it("retries once with the cap fitted from the provider's exact counts", async () => {
		const { fetch, bodies } = scriptedFetch(metaOverflow, () => sse(textEvents("recovered", "resp_ok")));
		const retries: ProviderRetry[] = [];
		const stream = streamOpenAIResponses(responsesModel, context, {
			apiKey: "test-key",
			fetch,
			providerRetryWait: noWait,
			maxTokens: META_REQUESTED,
			onProviderRetry: retry => retries.push(retry),
		});
		const events = await collect(stream);
		const result = await stream.result();

		expect(bodies).toHaveLength(2);
		expect(bodies[0]?.max_output_tokens).toBe(META_REQUESTED);
		expect(bodies[1]?.max_output_tokens).toBe(fittedFor(responsesModel, META_INPUT, META_WINDOW));
		expect(events.filter(event => event.type === "start")).toHaveLength(1);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toMatchObject([{ type: "text", text: "recovered" }]);
		expect(retries).toHaveLength(1);
		expect(retries[0]).toMatchObject({ attempt: 1, maxAttempts: 2, status: 400, delayMs: 0 });
		expect(retries[0]?.reason).toContain("598135");
	});

	it.each(["high", "max"] as const)("keeps reasoning effort %s and the fitted cap on the retry", async effort => {
		const { fetch, bodies } = scriptedFetch(metaOverflow, () => sse(textEvents("recovered", "resp_effort")));
		const stream = streamOpenAIResponses(responsesModel, context, {
			apiKey: "test-key",
			fetch,
			providerRetryWait: noWait,
			maxTokens: META_REQUESTED,
			reasoning: effort,
		});
		await collect(stream);

		expect(bodies).toHaveLength(2);
		expect(bodies[1]?.max_output_tokens).toBe(fittedFor(responsesModel, META_INPUT, META_WINDOW));
		expect(bodies[1]?.reasoning).toMatchObject({ effort });
	});

	it("still carries the fitted cap for an OpenRouter-hosted model with no caller cap", async () => {
		const model: Model<"openai-responses"> = {
			...responsesModel,
			compat: { ...responsesModel.compat, isOpenRouterHost: true },
		};
		const { fetch, bodies } = scriptedFetch(metaOverflow, () => sse(textEvents("recovered", "resp_or")));
		const stream = streamOpenAIResponses(model, context, {
			apiKey: "test-key",
			fetch,
			providerRetryWait: noWait,
		});
		const result = await stream.result();

		expect(bodies).toHaveLength(2);
		// No caller cap: the OpenRouter host omits the default on the first request...
		expect(bodies[0]?.max_output_tokens).toBeUndefined();
		// ...but the fitted retry cap is explicit, so it must reach the wire.
		expect(bodies[1]?.max_output_tokens).toBe(fittedFor(model, META_INPUT, META_WINDOW));
		expect(result.stopReason).toBe("stop");
	});

	it("surfaces a second reservation rejection after exactly two calls", async () => {
		const { fetch, bodies } = scriptedFetch(metaOverflow);
		const retries: ProviderRetry[] = [];
		const stream = streamOpenAIResponses(responsesModel, context, {
			apiKey: "test-key",
			fetch,
			providerRetryWait: noWait,
			maxTokens: META_REQUESTED,
			onProviderRetry: retry => retries.push(retry),
		});
		const result = await stream.result();

		expect(bodies).toHaveLength(2);
		expect(retries).toHaveLength(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("598135");
	});

	it.each([
		[
			"the fitted cap leaves no room",
			"The input (1048000 tokens) plus the requested output (524288 tokens) exceeds the model's context window of 1048576 tokens.",
		],
		["the rejection is unrelated", "400 Tool schema is invalid for this request."],
	])("does not retry when %s", async (_label, message) => {
		const { fetch, bodies } = scriptedFetch(() =>
			Response.json({ error: { message, type: "invalid_request_error" } }, { status: 400 }),
		);
		const stream = streamOpenAIResponses(responsesModel, context, {
			apiKey: "test-key",
			fetch,
			providerRetryWait: noWait,
			maxTokens: META_REQUESTED,
		});
		const result = await stream.result();

		expect(bodies).toHaveLength(1);
		expect(result.stopReason).toBe("error");
	});

	it("does not retry when the fitted cap is below the minimum", async () => {
		// Window - input - headway = 512 tokens, below MIN_FITTED_OUTPUT_TOKENS.
		expect(fittedFor(responsesModel, 1_048_000, META_WINDOW)).toBeLessThan(MIN_FITTED_OUTPUT_TOKENS);
		const { fetch, bodies } = scriptedFetch(() =>
			Response.json(
				{
					error: {
						message:
							"The input (1048000 tokens) plus the requested output (524288 tokens) exceeds the model's context window of 1048576 tokens.",
						type: "invalid_request_error",
					},
				},
				{ status: 400 },
			),
		);
		const stream = streamOpenAIResponses(responsesModel, context, {
			apiKey: "test-key",
			fetch,
			providerRetryWait: noWait,
			maxTokens: META_REQUESTED,
		});
		const result = await stream.result();

		expect(bodies).toHaveLength(1);
		expect(result.stopReason).toBe("error");
	});

	it("does not retry once the signal is aborted", async () => {
		const controller = new AbortController();
		const bodies: unknown[] = [];
		const fetch: FetchImpl = async (_input, init) => {
			bodies.push(init?.body ? JSON.parse(String(init.body)) : {});
			controller.abort();
			return metaOverflow();
		};
		const stream = streamOpenAIResponses(responsesModel, context, {
			apiKey: "test-key",
			fetch,
			providerRetryWait: noWait,
			maxTokens: META_REQUESTED,
			signal: controller.signal,
		});
		await stream.result();

		expect(bodies).toHaveLength(1);
	});
});

describe("output reservation overflow retry (Chat Completions)", () => {
	const base = getBundledModel("deepseek", "deepseek-v4-flash") as Model<"openai-completions">;
	const model: Model<"openai-completions"> = {
		...base,
		contextWindow: STRATA_WINDOW,
		maxTokens: STRATA_REQUESTED,
		compat: { ...base.compat, clampOutputToModelMax: true },
	};

	it("retries once with max_tokens fitted from the Strata counts", async () => {
		const { fetch, bodies } = scriptedFetch(strataOverflow, () => deltaStream([{ content: "recovered" }]));
		const retries: ProviderRetry[] = [];
		const stream = streamOpenAICompletions(model, userContext(), {
			apiKey: "test-key",
			fetch,
			providerRetryWait: noWait,
			maxTokens: STRATA_REQUESTED,
			onProviderRetry: retry => retries.push(retry),
		});
		const events = await collect(stream);
		const result = await stream.result();

		expect(bodies).toHaveLength(2);
		expect(bodies[0]?.max_tokens).toBe(STRATA_REQUESTED);
		expect(bodies[1]?.max_tokens).toBe(fittedFor(model, STRATA_INPUT, STRATA_WINDOW));
		expect(events.filter(event => event.type === "start")).toHaveLength(1);
		expect(result.stopReason).toBe("stop");
		expect(retries).toHaveLength(1);
		expect(retries[0]).toMatchObject({ attempt: 1, maxAttempts: 2, status: 400, delayMs: 0 });
	});

	it("does not retry a reservation rejection that arrives after content was committed", async () => {
		const { fetch, bodies } = scriptedFetch(() =>
			sseResponse([
				deltaChunk({ content: "partial" }),
				{ error: { message: `400 ${STRATA_MESSAGE}`, type: "invalid_request_error", code: 400 } },
			]),
		);
		const stream = streamOpenAICompletions(model, userContext(), {
			apiKey: "test-key",
			fetch,
			providerRetryWait: noWait,
			maxTokens: STRATA_REQUESTED,
		});
		const events = await collect(stream);
		const result = await stream.result();

		expect(bodies).toHaveLength(1);
		expect(events.map(event => event.type)).toContain("text_delta");
		expect(result.stopReason).toBe("error");
	});
});
