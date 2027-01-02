import { expect, test, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import * as AIError from "../src/error";
import { OpenAIHttpError, postOpenAIStream } from "../src/utils/openai-http";
import { mockFetch } from "./helpers/fetch-mock";

async function post(respond: (attempt: number) => Response) {
	let attempts = 0;
	const outcome = await postOpenAIStream({
		url: "http://gateway.local/v1/chat/completions",
		headers: {},
		body: {},
		signal: new AbortController().signal,
		fetch: mockFetch(() => respond(++attempts)),
	}).then(
		handle => ({ handle, error: undefined }),
		(error: unknown) => ({ handle: undefined, error }),
	);
	return { attempts, ...outcome };
}

// #17920: a gateway which has already retried must be able to veto local retries.
test("x-should-retry overrides the transport and provider status verdict", async () => {
	const { attempts, error } = await post(() =>
		Response.json(
			{ error: { message: "upstream unavailable" } },
			{
				status: 503,
				headers: { "x-should-retry": "false", "retry-after-ms": "1" },
			},
		),
	);
	expect(attempts).toBe(1);
	expect(error).toBeInstanceOf(OpenAIHttpError);
	expect(error).toHaveProperty("status", 503);
	expect(AIError.isProviderRetryableError(error)).toBe(false);
	expect(
		AIError.isProviderRetryableError(
			new OpenAIHttpError("400 try again", {
				status: 400,
				headers: new Headers({ "x-should-retry": "true" }),
			}),
		),
	).toBe(true);
});

// Admission failures must reach turn recovery without sleeping for Retry-After.
test.each(["header", "body"] as const)("surfaces a %s-marked concurrency 429 immediately", async marker => {
	const type = "max_parallel_requests";
	const { attempts, error } = await post(() =>
		Response.json(
			{
				error: {
					message: "Max parallel request limit reached",
					type: "rate_limit_error",
					rate_limit_type: marker === "body" ? type : undefined,
				},
			},
			{
				status: 429,
				headers: {
					"retry-after-ms": "5",
					...(marker === "header" ? { rate_limit_type: type } : {}),
				},
			},
		),
	);
	expect(attempts).toBe(1);
	expect(error).toBeInstanceOf(OpenAIHttpError);
	expect(error).toHaveProperty("status", 429);
});

test("retries a generic 429 with a sub-60s first-party hint in the transport", async () => {
	const waitSpy = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
	const delays: number[] = [];
	let attempts = 0;
	try {
		const handle = await postOpenAIStream({
			url: "http://gateway.local/v1/chat/completions",
			headers: {},
			body: {},
			signal: new AbortController().signal,
			fetch: mockFetch(() =>
				++attempts === 1
					? Response.json(
							{ error: { message: "Rate limit exceeded, too many requests" } },
							{ status: 429, headers: { "retry-after-ms": "45000" } },
						)
					: new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } }),
			),
			onRetry: retry => delays.push(retry.delayMs),
		});
		expect(attempts).toBe(2);
		expect(delays).toEqual([45_000]);
		expect(handle.response.status).toBe(200);
	} finally {
		waitSpy.mockRestore();
	}
});

test("retries a generic 429 without the admission marker", async () => {
	const { attempts, handle } = await post(attempt =>
		attempt === 1
			? Response.json(
					{ error: { message: "Rate limit reached" } },
					{ status: 429, headers: { "retry-after-ms": "5" } },
				)
			: new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } }),
	);
	expect(attempts).toBe(2);
	expect(handle?.response.status).toBe(200);
});

const allowance = "x-ratelimit-limit-req-minute";
test.each([0, 60])("treats only zero rate allowance (%d) as a non-waitable usage limit", async limit => {
	const { attempts, error } = await post(() =>
		Response.json(
			{ object: "error", message: "Rate limit exceeded", type: "rate_limited", code: "1300", raw_status_code: 429 },
			{
				status: 429,
				headers: {
					[allowance]: String(limit),
					"x-ratelimit-remaining-req-minute": "0",
					...(limit ? { "retry-after-ms": "5" } : {}),
				},
			},
		),
	);
	expect(error).toBeInstanceOf(OpenAIHttpError);
	expect(AIError.isUsageLimit(error)).toBe(limit === 0);
	expect(AIError.isProviderRetryableError(error)).toBe(limit !== 0);
	if (limit) {
		expect(attempts).toBeGreaterThan(1);
	} else {
		const { message } = error as OpenAIHttpError;
		expect(attempts).toBe(1);
		expect(message).toContain(`${allowance}: 0`);
		expect(AIError.isBillingCapUsageLimit(429, message)).toBe(true);
	}
});
