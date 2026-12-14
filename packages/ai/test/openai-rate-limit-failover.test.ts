import { afterEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { clearGitLabDuoDirectAccessCache, getGitLabDuoModels } from "@oh-my-pi/pi-ai/providers/gitlab-duo";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { extractProviderRetryHint } from "@oh-my-pi/pi-ai/utils/retry-after";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

const context: Context = {
	messages: [{ role: "user", content: "Say hi", timestamp: 0 }],
};

const RATE_LIMIT_ERROR = {
	type: "rate_limit_error",
	code: "rate_limit_exceeded",
	message: "Rate limit reached for requests per minute. Please try again in 2s.",
};

/** The two ways an OpenAI-wire endpoint refuses with a rate limit. */
const REFUSALS: Array<[string, () => Response]> = [
	[
		"an HTTP 429",
		() =>
			new Response(JSON.stringify({ error: RATE_LIMIT_ERROR }), {
				status: 429,
				headers: { "content-type": "application/json", "retry-after": "2" },
			}),
	],
	[
		"a rate-limit error inside a 200 stream",
		() =>
			new Response(`data: ${JSON.stringify({ type: "error", error: RATE_LIMIT_ERROR })}\n\n`, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			}),
	],
];

function countingFetch(respond: () => Response): { calls: () => number; fetch: FetchImpl } {
	let count = 0;
	const fetch: FetchImpl = async () => {
		count += 1;
		return respond();
	};
	return { calls: () => count, fetch };
}

afterEach(() => {
	vi.restoreAllMocks();
});

// Each row is a provider over the shared OpenAI HTTP transport; the chat
// completions and Azure providers also replay a failed attempt above it.
describe.each<{ api: Api; provider: string; baseUrl: string }>([
	{ api: "openai-completions", provider: "openai", baseUrl: "https://api.openai.com/v1" },
	{ api: "openai-responses", provider: "openai", baseUrl: "https://api.openai.com/v1" },
	{ api: "azure-openai-responses", provider: "azure", baseUrl: "https://example.openai.azure.com/openai/v1" },
])("$api rate limit when the caller can send the request elsewhere", ({ api, provider, baseUrl }) => {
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

	it.each(REFUSALS)("returns %s after one request when retryRateLimits is false", async (_case, refusal) => {
		const waits = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const { calls, fetch } = countingFetch(refusal);

		const result = await streamSimple(model, context, { apiKey: "sk-test", fetch, retryRateLimits: false }).result();

		expect(calls()).toBe(1);
		expect(waits).not.toHaveBeenCalled();
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(429);
		expect(extractProviderRetryHint(provider, result.errorMessage)).toBe(2_000);
	});

	it.each(REFUSALS)("resends %s when retryRateLimits is unset", async (_case, refusal) => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const { calls, fetch } = countingFetch(refusal);

		const result = await streamSimple(model, context, { apiKey: "sk-test", fetch }).result();

		expect(calls()).toBeGreaterThan(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(429);
	});
});

// Responses also reports a rate limit as a failed response inside a 200 stream.
describe("openai-responses rate limit in response.failed", () => {
	const model: Model<"openai-responses"> = buildModel({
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
	const failedResponse = () => {
		const events = [
			{
				type: "response.created",
				response: { id: "resp_1", status: "in_progress", output: [] },
				sequence_number: 0,
			},
			{
				type: "response.failed",
				response: { id: "resp_1", status: "failed", output: [], error: RATE_LIMIT_ERROR },
				sequence_number: 1,
			},
		];
		return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
	};

	it("ends after one request when retryRateLimits is false", async () => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const { calls, fetch } = countingFetch(failedResponse);

		const result = await streamSimple(model, context, { apiKey: "sk-test", fetch, retryRateLimits: false }).result();

		expect(calls()).toBe(1);
		expect(result.errorStatus).toBe(429);
	});

	it("is resent when retryRateLimits is unset", async () => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const { calls, fetch } = countingFetch(failedResponse);

		const result = await streamSimple(model, context, { apiKey: "sk-test", fetch }).result();

		expect(calls()).toBeGreaterThan(1);
		expect(result.errorStatus).toBe(429);
	});
});

// Kimi Code reaches chat completions or Anthropic Messages through a shim that
// rebuilds the inner call's options.
describe.each(["openai", "anthropic"] as const)("kimi-code %s-format rate limit", format => {
	const model: Model<"openai-completions"> = buildModel({
		id: "kimi-fixture",
		name: "Kimi fixture",
		api: "openai-completions",
		provider: "kimi-code",
		baseUrl: "https://api.kimi.com/coding/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4_096,
	});

	it("returns an HTTP 429 after one request when retryRateLimits is false", async () => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const { calls, fetch } = countingFetch(REFUSALS[0][1]);

		const result = await streamSimple(model, context, {
			apiKey: "sk-test",
			fetch,
			kimiApiFormat: format,
			retryRateLimits: false,
		}).result();

		expect(calls()).toBe(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(429);
	});
});

// GitLab Duo routes each model to Anthropic Messages, OpenAI Responses or chat
// completions behind its own proxy, rebuilding the inner call's options.
describe("gitlab-duo rate limit", () => {
	afterEach(() => {
		clearGitLabDuoDirectAccessCache();
	});

	it.each(["duo-chat-sonnet-4-5", "duo-chat-gpt-5-1", "duo-chat-gpt-5-codex"])(
		"%s returns an HTTP 429 after one request when retryRateLimits is false",
		async id => {
			vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
			const model = getGitLabDuoModels().find(candidate => candidate.id === id);
			if (!model) throw new Error(`the GitLab Duo catalog does not list ${id}`);
			let sends = 0;
			const fetch: FetchImpl = async input => {
				if (String(input).includes("/direct_access")) return Response.json({ token: "direct-test", headers: {} });
				sends += 1;
				return REFUSALS[0][1]();
			};

			const result = await streamSimple(model, context, {
				apiKey: "gitlab-test",
				fetch,
				retryRateLimits: false,
			}).result();

			expect(sends).toBe(1);
			expect(result.errorStatus).toBe(429);
		},
	);
});
