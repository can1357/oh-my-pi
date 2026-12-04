import { describe, expect, it } from "bun:test";
import { type AnthropicOptions, streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import {
	type AnthropicSlowModeFailure,
	type AnthropicSlowModeRetry,
	type AnthropicSlowModeSignal,
	parseAnthropicSlowModeHeaders,
} from "@oh-my-pi/pi-ai/providers/anthropic-slow-mode";
import { withOfficialAnthropicEndpoint } from "./helpers";
import { type AnthropicEvent, messageStart, textEvents } from "./helpers/tai10-anthropic";
import { testModel } from "./helpers/uai2";

withOfficialAnthropicEndpoint();

const MODEL = testModel("anthropic-messages", "anthropic", "claude-sonnet-4-5", {
	baseUrl: "https://api.anthropic.com",
	reasoning: false,
});

/** `anthropic-ratelimit-unified-*` headers from their suffixes. */
function unified(headers: Record<string, string>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const suffix in headers) out[`anthropic-ratelimit-unified-${suffix}`] = headers[suffix]!;
	return out;
}

function successResponse(headers: Record<string, string> = {}): Response {
	const body = textEvents("Hello")
		.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
		.join("");
	return new Response(body, { headers: { "content-type": "text/event-stream", ...headers } });
}

function rateLimited(headers: Record<string, string>): Response {
	return Response.json(
		{ type: "error", error: { type: "rate_limit_error", message: "rate_limit_error test" } },
		{ status: 429, headers: unified(headers) },
	);
}

/** A 200 stream: the `preamble` events, then an in-band `error` refusal of `type`; `extra` adds unprefixed headers. */
function streamedErrorResponse(
	type: string,
	headers: Record<string, string>,
	preamble: AnthropicEvent[] = [],
	extra: Record<string, string> = {},
): Response {
	const frame = { type: "error", error: { type, message: `${type} test` } };
	const body = [...preamble, frame].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { headers: { "content-type": "text/event-stream", ...unified(headers), ...extra } });
}

/**
 * Streams one turn whose fetch serves `responses` in order (the last repeats) under slow-mode hooks.
 * Returns the result, the `anthropic-usage-limit` header of each attempt, and what the hooks saw.
 */
async function runSlowMode(
	responses: Array<() => Response>,
	active: () => boolean,
	decide: (failure: AnthropicSlowModeFailure) => AnthropicSlowModeRetry | undefined = () => undefined,
	options: AnthropicOptions = {},
) {
	const usageLimitHeaders: (string | null)[] = [];
	const observed: AnthropicSlowModeSignal[] = [];
	const failures: AnthropicSlowModeFailure[] = [];
	const result = await streamAnthropic(
		MODEL,
		{ messages: [{ role: "user", content: "hello", timestamp: 0 }] },
		{
			apiKey: "sk-ant-oat-test",
			fetch: async (_input, init) => {
				usageLimitHeaders.push(new Headers(init?.headers).get("anthropic-usage-limit"));
				return responses[Math.min(usageLimitHeaders.length, responses.length) - 1]!();
			},
			anthropicSlowMode: {
				isActive: active,
				observe: signal => void observed.push(signal),
				onFailure: failure => {
					failures.push(failure);
					return decide(failure);
				},
			},
			...options,
		},
	).result();
	return { result, usageLimitHeaders, observed, failures };
}

describe("parseAnthropicSlowModeHeaders", () => {
	it("converts server seconds to milliseconds and keeps known statuses", () => {
		const signal = parseAnthropicSlowModeHeaders(
			unified({
				"slow-offer": "treatment",
				"slow-status": "slot_busy",
				"slow-retry-after": "15",
				"slow-max-wait": "600",
				"slow-budget-utilization": "0.25",
				reset: "1780405800",
				"representative-claim": "five_hour",
			}),
		);
		expect(signal).toEqual({
			offer: "treatment",
			status: "slot_busy",
			retryAfterMs: 15_000,
			maxWaitMs: 600_000,
			budgetUtilization: 0.25,
			unifiedResetAtSec: 1780405800,
			unifiedLimitClaim: true,
			overageInUse: false,
		});
	});

	it("maps an unknown status to `unrecognized` and ignores a non-experiment offer value", () => {
		const signal = parseAnthropicSlowModeHeaders(
			new Headers(unified({ "slow-offer": "holdout", "slow-status": "paused_for_maintenance" })),
		);
		expect(signal?.offer).toBeUndefined();
		expect(signal?.status).toBe("unrecognized");
	});

	it("reads wrap-up utilization only from unified-status responses, keeping zero readings", () => {
		const inWindow = parseAnthropicSlowModeHeaders(
			unified({
				status: "allowed",
				"grace-5h-utilization": "0.4",
				"grace-7d-utilization": "garbage",
				"overage-status": "allowed_warning",
			}),
		);
		expect(inWindow).toMatchObject({ graceUtilization: { fiveHour: 0.4, sevenDay: 0 }, overageAllowed: true });
		// The closing response carries no other slow facts but must still reach the controller.
		expect(parseAnthropicSlowModeHeaders(unified({ status: "allowed" }))?.graceUtilization).toEqual({
			fiveHour: 0,
			sevenDay: 0,
		});
		const noStatus = unified({ "grace-5h-utilization": "0.4", "5h-reset": "1780405800" });
		expect(parseAnthropicSlowModeHeaders(noStatus)?.graceUtilization).toBeUndefined();
	});

	it("returns undefined when a response carries no slow-lane or unified-limit facts", () => {
		expect(parseAnthropicSlowModeHeaders({ "content-type": "text/event-stream" })).toBeUndefined();
		expect(parseAnthropicSlowModeHeaders(undefined)).toBeUndefined();
	});
});

describe("Anthropic provider slow mode", () => {
	// API-key requests are outside the subscription lane even when the caller is active.
	it.each([
		["sk-ant-oat-test", true, "slow"],
		["sk-ant-oat-test", false, null],
		["sk-ant-api03-test", true, null],
	])("stamps `anthropic-usage-limit: slow` for %s with active=%p: %p", async (apiKey, active, header) => {
		const run = await runSlowMode([() => successResponse()], () => active, undefined, { apiKey });
		expect(run.usageLimitHeaders).toEqual([header]);
	});

	it("waits the hook-chosen delay on a slot_busy 429 and reports the served response", async () => {
		const waits: number[] = [];
		const run = await runSlowMode(
			[
				() => rateLimited({ "slow-status": "slot_busy", "slow-retry-after": "20" }),
				() => successResponse(unified({ "slow-status": "active" })),
			],
			() => true,
			failure => (failure.signal?.status === "slot_busy" ? { delayMs: 12_345, capacityWait: true } : undefined),
			{ credentialId: 7, providerRetryWait: async delayMs => void waits.push(delayMs) },
		);
		expect(run.result.stopReason).toBe("stop");
		expect(run.usageLimitHeaders).toEqual(["slow", "slow"]);
		expect(waits).toEqual([12_345]);
		expect(run.failures).toMatchObject([
			{ lane: "cred:7", httpStatus: 429, sentSlow: true, attempts: 0, waitedMs: 0 },
		]);
		expect(run.observed.map(signal => signal.status)).toEqual(["active"]);
	});

	it("waits the hook-chosen delay on a slot_busy rate limit streamed inside a 200 response", async () => {
		// The slow-lane headers ride on the 200 response, and only the failure hook
		// acts on `slot_busy`: without them on the streamed 429 the request falls
		// back to generic backoff instead of the server-paced capacity wait.
		const waits: number[] = [];
		const run = await runSlowMode(
			[
				() => streamedErrorResponse("rate_limit_error", { "slow-status": "slot_busy", "slow-retry-after": "20" }),
				() => successResponse(unified({ "slow-status": "active" })),
			],
			() => true,
			failure => (failure.signal?.status === "slot_busy" ? { delayMs: 12_345, capacityWait: true } : undefined),
			{ providerRetryWait: async delayMs => void waits.push(delayMs) },
		);
		expect(run.result.stopReason).toBe("stop");
		expect(waits).toEqual([12_345]);
		expect(run.failures).toHaveLength(1);
		expect(run.failures[0]).toMatchObject({
			httpStatus: 429,
			signal: { status: "slot_busy", retryAfterMs: 20_000 },
		});
	});

	it("hands the hook the 529 and slow-lane headers of an overload streamed inside the opened message", async () => {
		// An overload frame after `message_start` but before any content block ends
		// nothing the caller saw, so it is the same refusal as an HTTP 529. Without
		// its status and the 200 response's slow-lane headers, the hook cannot see a
		// capacity overload and the request falls back to generic backoff.
		const slowActive = { "slow-status": "active", "slow-retry-after": "20" };
		const waits: number[] = [];
		const run = await runSlowMode(
			[
				() => streamedErrorResponse("overloaded_error", slowActive, [messageStart()]),
				() => successResponse(unified({ "slow-status": "active" })),
			],
			() => true,
			failure =>
				failure.httpStatus === 529 && failure.signal?.status === "active"
					? { delayMs: 12_345, capacityWait: true }
					: undefined,
			{ providerRetryWait: async delayMs => void waits.push(delayMs) },
		);
		expect(run.result.stopReason).toBe("stop");
		expect(waits).toEqual([12_345]);
		expect(run.failures).toHaveLength(1);
		expect(run.failures[0]).toMatchObject({
			httpStatus: 529,
			overloaded: true,
			signal: { status: "active", retryAfterMs: 20_000 },
		});
	});

	it("hands the hook a slot_busy rate limit streamed after a block that showed nothing", async () => {
		// A block the turn leaves out marks the first token but shows the caller
		// nothing, so the request may be resent after it. The resend must still wait
		// the server-paced slow-lane interval: generic backoff resends while the lane
		// is busy and spends the provider retry budget.
		const ignoredBlock = { type: "content_block_start", index: 0, content_block: { type: "future_block" } };
		const slotBusy = { "slow-status": "slot_busy", "slow-retry-after": "20" };
		const waits: number[] = [];
		const run = await runSlowMode(
			[
				() => streamedErrorResponse("rate_limit_error", slotBusy, [messageStart(), ignoredBlock]),
				() => successResponse(unified({ "slow-status": "active" })),
			],
			() => true,
			failure => (failure.signal?.status === "slot_busy" ? { delayMs: 12_345, capacityWait: true } : undefined),
			{ providerRetryWait: async delayMs => void waits.push(delayMs) },
		);
		expect(run.result.stopReason).toBe("stop");
		expect(waits).toEqual([12_345]);
		expect(run.failures).toHaveLength(1);
		expect(run.failures[0]).toMatchObject({
			httpStatus: 429,
			signal: { status: "slot_busy", retryAfterMs: 20_000 },
		});
	});

	it("surfaces a vetoed rate limit after a block that showed nothing without asking the hook", async () => {
		// The hook reads only the slow-lane signal, not `x-should-retry`: handed a
		// `slot_busy` refusal the server marked final, it returns a capacity wait and
		// the request is sent again despite the veto.
		const ignoredBlock = { type: "content_block_start", index: 0, content_block: { type: "future_block" } };
		const slotBusy = { "slow-status": "slot_busy", "slow-retry-after": "20" };
		const run = await runSlowMode(
			[
				() =>
					streamedErrorResponse("rate_limit_error", slotBusy, [messageStart(), ignoredBlock], {
						"x-should-retry": "false",
					}),
				() => successResponse(unified({ "slow-status": "active" })),
			],
			() => true,
			failure => (failure.signal?.status === "slot_busy" ? { delayMs: 12_345, capacityWait: true } : undefined),
			{ providerRetryWait: async () => {} },
		);
		expect(run.usageLimitHeaders).toHaveLength(1);
		expect(run.failures).toEqual([]);
		expect(run.result.stopReason).toBe("error");
	});

	it("ends a turn aborted while the hook decides on a refused attempt, keeping the attempt's usage", async () => {
		// The hook can answer with an undelayed retry after the caller aborted, and
		// no wait follows to notice the abort. Treated as a resend, the refused
		// attempt is reported as discarded and cleared from the aborted turn.
		const ignoredBlock = { type: "content_block_start", index: 0, content_block: { type: "future_block" } };
		const slotBusy = { "slow-status": "slot_busy", "slow-retry-after": "20" };
		const controller = new AbortController();
		const reported: string[] = [];
		const run = await runSlowMode(
			[
				() => streamedErrorResponse("rate_limit_error", slotBusy, [messageStart(), ignoredBlock]),
				() => successResponse(unified({ "slow-status": "active" })),
			],
			() => true,
			() => {
				controller.abort();
				return { delayMs: 0, capacityWait: false };
			},
			{ signal: controller.signal, onDiscardedAttempt: (_message, reason) => void reported.push(reason) },
		);
		expect(run.usageLimitHeaders).toHaveLength(1);
		expect(reported).toEqual([]);
		expect(run.result.stopReason).toBe("aborted");
		expect(run.result.usage).toMatchObject({ input: 12, totalTokens: 12 });
	});

	it("resends immediately with the slow header when the hook accepts a session-limit offer", async () => {
		let accepted = false;
		const offer = {
			"slow-offer": "treatment",
			reset: String(Math.floor(Date.now() / 1000) + 3_600),
			"representative-claim": "five_hour",
		};
		const run = await runSlowMode(
			[() => rateLimited(offer), () => successResponse(unified({ "slow-status": "active" }))],
			() => accepted,
			failure => {
				if (failure.sentSlow || failure.signal?.offer !== "treatment") return undefined;
				accepted = true;
				return { delayMs: 0, capacityWait: false };
			},
		);
		expect(run.result.stopReason).toBe("stop");
		expect(run.usageLimitHeaders).toEqual([null, "slow"]);
	});

	it("surfaces the provider error when the hook declines", async () => {
		const run = await runSlowMode(
			[() => rateLimited({ "slow-status": "weekly_limit", "representative-claim": "seven_day" })],
			() => true,
			undefined,
			{ maxRetryDelayMs: 1, providerRetryWait: async () => {} },
		);
		expect(run.result.stopReason).toBe("error");
		expect(run.failures[0]?.signal?.status).toBe("weekly_limit");
	});
});
