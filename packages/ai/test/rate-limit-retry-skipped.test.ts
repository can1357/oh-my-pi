/**
 * `onRateLimitRetrySkipped` fires exactly when `retryRateLimits: false` ends a
 * call at a 429 the provider would otherwise have sent again, with the delay
 * the provider would have waited first. Each row runs a refusal twice: once
 * with the option unset, to see whether the provider resends it and after how
 * long, and once with `retryRateLimits: false`, where the callback must fire if
 * and only if that first run resent, with that run's first wait.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import type { ApiKeyResolveContext } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { streamGoogle } from "@oh-my-pi/pi-ai/providers/google";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, Context, FetchImpl, Model, ProviderRetry, ProviderSessionState } from "@oh-my-pi/pi-ai/types";
import { postOpenAIStream } from "@oh-my-pi/pi-ai/utils/openai-http";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { anthropicSonnet } from "./helpers/tai10-anthropic";
import { geminiModel } from "./helpers/uai7";

/** The key every fixture request sends; the fake fetch does not check it. */
const FIXTURE_KEY = "fixture-key";

const context: Context = {
	messages: [{ role: "user", content: "Say hi", timestamp: 0 }],
};

afterEach(() => {
	vi.restoreAllMocks();
});

function countingFetch(respond: () => Response): { calls: () => number; fetch: FetchImpl } {
	let count = 0;
	const fetch: FetchImpl = async () => {
		count += 1;
		return respond();
	};
	return { calls: () => count, fetch };
}

interface PairOptions {
	retryRateLimits?: false;
	onRateLimitRetrySkipped?: (delayMs: number) => void;
	onProviderRetry?: (retry: ProviderRetry) => void;
}

/**
 * Whether the provider resends `refusal` unasked and after what first wait, and
 * the delays the callback reports when asked not to resend.
 */
async function pair(
	refusal: () => Response,
	run: (fetch: FetchImpl, options: PairOptions) => Promise<unknown>,
): Promise<{ resent: boolean; firstWaitMs: number | undefined; requests: number; skippedDelays: unknown[] }> {
	const unasked = countingFetch(refusal);
	const waits: number[] = [];
	await run(unasked.fetch, { onProviderRetry: retry => waits.push(retry.delayMs) });
	const asked = countingFetch(refusal);
	const skippedDelays: unknown[] = [];
	await run(asked.fetch, {
		retryRateLimits: false,
		onRateLimitRetrySkipped: (...args: unknown[]) => {
			skippedDelays.push(args[0]);
		},
	});
	return { resent: unasked.calls() > 1, firstWaitMs: waits[0], requests: asked.calls(), skippedDelays };
}

describe("anthropic-messages", () => {
	const body = (type: string, message: string) => JSON.stringify({ type: "error", error: { type, message } });
	const perMinute = body(
		"rate_limit_error",
		"This request would exceed your organization's rate limit. Try again later.",
	);

	it.each<[string, () => Response, boolean]>([
		[
			"a 429 with a retry hint",
			() => new Response(perMinute, { status: 429, headers: { "retry-after": "2" } }),
			true,
		],
		[
			"a rate_limit_error frame before message_start",
			() =>
				new Response(`event: error\ndata: ${perMinute}\n\n`, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				}),
			true,
		],
		// Anthropic Messages never resends a usage limit.
		[
			"a usage-limit 429",
			() =>
				new Response(body("rate_limit_error", "You have reached your usage limit."), {
					status: 429,
					headers: { "retry-after": "2" },
				}),
			false,
		],
		// A hint past the default 60 s cap surfaces the error at once.
		[
			"a 429 whose retry hint is past maxRetryDelayMs",
			() => new Response(perMinute, { status: 429, headers: { "retry-after": "120" } }),
			false,
		],
	])("reports a skipped resend of %s only when it would resend it", async (_case, refusal, resends) => {
		vi.spyOn(Math, "random").mockReturnValue(0);
		const { resent, firstWaitMs, requests, skippedDelays } = await pair(refusal, (fetch, options) =>
			streamAnthropic(anthropicSonnet, context, {
				fetch,
				providerRetryWait: async () => {},
				...options,
			}).result(),
		);

		expect(resent).toBe(resends);
		expect(requests).toBe(1);
		expect(skippedDelays).toEqual(resends ? [firstWaitMs] : []);
	});
});

const RATE_LIMIT_ERROR = {
	type: "rate_limit_error",
	code: "rate_limit_exceeded",
	message: "Rate limit reached for requests per minute. Please try again in 2s.",
};

const httpRefusal = (headers: Record<string, string>) => () =>
	new Response(JSON.stringify({ error: RATE_LIMIT_ERROR }), {
		status: 429,
		headers: { "content-type": "application/json", ...headers },
	});

describe.each<{ api: Api; provider: string; baseUrl: string }>([
	{ api: "openai-completions", provider: "openai", baseUrl: "https://api.openai.com/v1" },
	{ api: "openai-responses", provider: "openai", baseUrl: "https://api.openai.com/v1" },
	{ api: "azure-openai-responses", provider: "azure", baseUrl: "https://example.openai.azure.com/openai/v1" },
	{ api: "openrouter", provider: "openrouter", baseUrl: "https://openrouter.ai/api/v1" },
])("$api", ({ api, provider, baseUrl }) => {
	const model: Model<Api> = buildModel({
		id: "gpt-fixture",
		name: "GPT fixture",
		api,
		provider,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4_096,
	});

	it.each<[string, () => Response]>([
		["an HTTP 429 with a retry hint", httpRefusal({ "retry-after": "2" })],
		[
			"a rate-limit error inside a 200 stream",
			() =>
				new Response(`data: ${JSON.stringify({ type: "error", error: RATE_LIMIT_ERROR })}\n\n`, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				}),
		],
		["an HTTP 429 whose retry hint is past the transport's cap", httpRefusal({ "retry-after": "120" })],
		["an HTTP 429 the server marks not to retry", httpRefusal({ "x-should-retry": "false" })],
	])("reports a skipped resend of %s only when it would resend it", async (_case, refusal) => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		vi.spyOn(Math, "random").mockReturnValue(0);
		const { resent, firstWaitMs, requests, skippedDelays } = await pair(refusal, (fetch, options) =>
			streamSimple(model, context, { apiKey: FIXTURE_KEY, fetch, ...options }).result(),
		);

		expect(requests).toBe(1);
		expect(skippedDelays).toEqual(resent ? [firstWaitMs] : []);
	});

	// A request cancelled as its 429 arrives is not resent either way, so no
	// resend was skipped.
	it.each<[string, () => Response]>([
		["an HTTP 429 with a retry hint", httpRefusal({ "retry-after": "2" })],
		[
			"a rate-limit error inside a 200 stream",
			() =>
				new Response(`data: ${JSON.stringify({ type: "error", error: RATE_LIMIT_ERROR })}\n\n`, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				}),
		],
	])("reports no skipped resend of %s when the request is cancelled as it arrives", async (_case, refusal) => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const cancelled = (options: PairOptions) => {
			const controller = new AbortController();
			const counted = countingFetch(() => {
				controller.abort();
				return refusal();
			});
			const result = streamSimple(model, context, {
				apiKey: FIXTURE_KEY,
				fetch: counted.fetch,
				signal: controller.signal,
				...options,
			}).result();
			return result.then(() => counted.calls());
		};
		let skipped = 0;

		const unaskedRequests = await cancelled({});
		const askedRequests = await cancelled({
			retryRateLimits: false,
			onRateLimitRetrySkipped: () => {
				skipped += 1;
			},
		});

		expect(unaskedRequests).toBe(1);
		expect(askedRequests).toBe(1);
		expect(skipped).toBe(0);
	});

	// Control: the rows above can tell the two apart.
	it("resends an HTTP 429 with a retry hint when asked to, and not one marked not to retry", async () => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const run = (fetch: FetchImpl) => streamSimple(model, context, { apiKey: FIXTURE_KEY, fetch }).result();
		const hinted = countingFetch(httpRefusal({ "retry-after": "2" }));
		await run(hinted.fetch);
		const marked = countingFetch(httpRefusal({ "x-should-retry": "false" }));
		await run(marked.fetch);

		expect(hinted.calls()).toBeGreaterThan(1);
		expect(marked.calls()).toBe(1);
	});
});

// Google GenAI's stream retry sends a request again once after a 429 inside
// its stream. An HTTP 429 ends the call after one request with or without the
// option, so nothing is skipped there.
describe("google-generative-ai", () => {
	const model = geminiModel("google-generative-ai");
	const tooManyRequests = { code: 429, message: "Too many requests, please slow down." };

	it.each<[string, () => Response, boolean]>([
		[
			"a 429 inside the stream",
			() =>
				new Response(`data: ${JSON.stringify({ error: tooManyRequests })}\n\n`, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				}),
			true,
		],
		[
			"an HTTP 429",
			() =>
				new Response(JSON.stringify({ error: tooManyRequests }), {
					status: 429,
					headers: { "content-type": "application/json" },
				}),
			false,
		],
	])("reports a skipped resend of %s only when it would resend it", async (_case, refusal, resends) => {
		const { resent, firstWaitMs, requests, skippedDelays } = await pair(refusal, (fetch, options) =>
			streamGoogle(model, context, {
				apiKey: FIXTURE_KEY,
				fetch,
				providerRetryWait: async () => {},
				...options,
			}).result(),
		);

		expect(resent).toBe(resends);
		expect(requests).toBe(1);
		expect(skippedDelays).toEqual(resends ? [firstWaitMs] : []);
	});
});

// A caller that asks for no resend and passes no callback gets the 429 at once,
// as before the callback existed: its own retry predicate is not consulted.
describe("postOpenAIStream", () => {
	it("returns a 429 under retryRateLimits: false without consulting the caller's predicate", async () => {
		let predicateCalls = 0;
		const { calls, fetch } = countingFetch(httpRefusal({ "retry-after": "2" }));

		const error = await postOpenAIStream({
			url: "https://api.openai.com/v1/chat/completions",
			headers: {},
			body: {},
			signal: new AbortController().signal,
			fetch,
			retryRateLimits: false,
			shouldRetryResponse: () => {
				predicateCalls += 1;
				throw new Error("predicate ran");
			},
		}).then(
			() => undefined,
			(err: unknown) => err,
		);

		expect(calls()).toBe(1);
		expect(predicateCalls).toBe(0);
		expect(AIError.status(error)).toBe(429);
	});
});

// Responses resends a chained request whose previous_response_id the server
// rejected, with the full transcript. A skipped resend of that rejected attempt
// is not the call's: only the attempt whose refusal ends the call reports.
describe("openai-responses previous_response_id recovery", () => {
	const responsesModel: Model<"openai-responses"> = buildModel({
		id: "gpt-fixture",
		name: "GPT fixture",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4_096,
	});
	const served = (responseId: string) => {
		const item = { type: "message", id: `msg_${responseId}`, role: "assistant" };
		const events = [
			{ type: "response.created", response: { id: responseId, status: "in_progress" } },
			{ type: "response.output_item.added", item: { ...item, status: "in_progress", content: [] } },
			{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
			{ type: "response.output_text.delta", delta: "Hello" },
			{
				type: "response.output_item.done",
				item: { ...item, status: "completed", content: [{ type: "output_text", text: "Hello" }] },
			},
			{
				type: "response.completed",
				response: {
					id: responseId,
					status: "completed",
					usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
				},
			},
		];
		return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
			headers: { "content-type": "text/event-stream" },
		});
	};
	const staleChain = () =>
		new Response(
			JSON.stringify({
				error: {
					message: "Previous response with id 'resp_first' not found.",
					code: "previous_response_not_found",
					type: "invalid_request_error",
				},
			}),
			{ status: 429, headers: { "content-type": "application/json", "retry-after": "2" } },
		);

	it.each<[string, () => Response, number[]]>([
		["serves", () => served("resp_retry"), []],
		["is refused with a 429 marked not to retry", httpRefusal({ "x-should-retry": "false" }), []],
		["is refused with a 429 it would resend after 3 s", httpRefusal({ "retry-after": "3" }), [3_000]],
	])(
		"reports only the full-transcript attempt's skipped resend when it %s",
		async (_case, fullTranscript, reported) => {
			vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
			let request = 0;
			const fetch: FetchImpl = async () => {
				request += 1;
				if (request === 1) return served("resp_first");
				return request === 2 ? staleChain() : fullTranscript();
			};
			const sessionState = new Map<string, ProviderSessionState>();
			const options = {
				apiKey: FIXTURE_KEY,
				fetch,
				providerSessionState: sessionState,
				sessionId: "stale-chain-session",
				statefulResponses: true,
			};
			const firstUser = { role: "user" as const, content: "first", timestamp: 0 };
			const first = await streamOpenAIResponses(responsesModel, { messages: [firstUser] }, options).result();
			const delays: number[] = [];

			await streamOpenAIResponses(
				responsesModel,
				{ messages: [firstUser, first, { role: "user" as const, content: "second", timestamp: 0 }] },
				{ ...options, retryRateLimits: false, onRateLimitRetrySkipped: delayMs => delays.push(delayMs) },
			).result();

			expect(request).toBe(3);
			expect(delays).toEqual(reported);
		},
	);

	// The full-transcript resend is chosen, then preparing it fails in the
	// caller's payload hook: no recovery request goes out, and the call ends
	// with the hook's error, not the rejected attempt's 429.
	it("reports nothing when preparing the full-transcript attempt fails", async () => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		let request = 0;
		const fetch: FetchImpl = async () => {
			request += 1;
			return request === 1 ? served("resp_first") : staleChain();
		};
		const options = {
			apiKey: FIXTURE_KEY,
			fetch,
			providerSessionState: new Map<string, ProviderSessionState>(),
			sessionId: "stale-chain-hook-session",
			statefulResponses: true,
		};
		const firstUser = { role: "user" as const, content: "first", timestamp: 0 };
		const first = await streamOpenAIResponses(responsesModel, { messages: [firstUser] }, options).result();
		const delays: number[] = [];
		let payloads = 0;

		const result = await streamOpenAIResponses(
			responsesModel,
			{ messages: [firstUser, first, { role: "user" as const, content: "second", timestamp: 0 }] },
			{
				...options,
				retryRateLimits: false,
				onRateLimitRetrySkipped: delayMs => delays.push(delayMs),
				onPayload: () => {
					payloads += 1;
					if (payloads > 1) throw new Error("payload hook failed");
					return undefined;
				},
			},
		).result();

		expect(request).toBe(2);
		expect(result.errorMessage).toContain("payload hook failed");
		expect(delays).toEqual([]);
	});
});

// A rotatable 429 on one credential moves the call to the next credential. A
// skipped resend of the discarded attempt is not the call's: only the attempt
// whose failure the call ends with reports.
describe("credential rotation", () => {
	const usageLimit = () =>
		new Response(
			JSON.stringify({ error: { type: "rate_limit_error", message: "You have reached your usage limit." } }),
			{
				status: 429,
				headers: { "content-type": "application/json", "retry-after": "2" },
			},
		);
	const servedCompletion = () =>
		new Response(
			[
				`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "Hello" } }] })}`,
				`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}`,
				"data: [DONE]",
				"",
			].join("\n\n"),
			{ status: 200, headers: { "content-type": "text/event-stream" } },
		);
	const completionsModel: Model<"openai-completions"> = buildModel({
		id: "gpt-fixture",
		name: "GPT fixture",
		api: "openai-completions",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4_096,
	});

	it.each<[string, () => Response, number[]]>([
		["serves", servedCompletion, []],
		["is refused with a 429 marked not to retry", httpRefusal({ "x-should-retry": "false" }), []],
		["is refused with a 429 it would resend after 3 s", httpRefusal({ "retry-after": "3" }), [3_000]],
	])("reports only the second credential's skipped resend when it %s", async (_case, second, reported) => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const keys: string[] = [];
		const fetch: FetchImpl = async (_input, init) => {
			const authorization = new Headers(init?.headers).get("authorization") ?? "";
			keys.push(authorization);
			return authorization.endsWith("key-a") ? usageLimit() : second();
		};
		const delays: number[] = [];

		await streamSimple(completionsModel, context, {
			apiKey: (ctx: ApiKeyResolveContext) => (ctx.error === undefined ? "key-a" : "key-b"),
			fetch,
			retryRateLimits: false,
			onRateLimitRetrySkipped: delayMs => delays.push(delayMs),
		}).result();

		expect(keys.map(key => key.slice(-5))).toEqual(["key-a", "key-b"]);
		expect(delays).toEqual(reported);
	});
});
