import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { parseCopilotUsageFrame } from "@oh-my-pi/pi-ai/providers/github-copilot-billing";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { resolveOpenAIRequestSetup } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai/types";
import {
	rememberCopilotTokenBilling,
	resetCopilotTokenBillingForTesting,
} from "@oh-my-pi/pi-catalog/wire/github-copilot";
import { captureFetch, copilotModel, jsonResponse, sse } from "./helpers/tai10-copilot";

// The billing-mode map is process-wide and other files write to it. Forget only the tokens this file uses,
// so each test starts and ends without their learned modes and other files' entries stay put.
const COPILOT_TOKENS_USED_HERE = ["ghu_credits_test_token", "ghu_bare_env_token"];
beforeEach(() => resetCopilotTokenBillingForTesting(...COPILOT_TOKENS_USED_HERE));
afterEach(() => resetCopilotTokenBillingForTesting(...COPILOT_TOKENS_USED_HERE));

const row = (token_type: string, token_count: number, cost_per_batch: number) => ({
	batch_size: 1_000_000,
	cost_per_batch,
	model: "claude-sonnet-5.5",
	token_count,
	token_type,
});
// Frame shape captured from api.business.githubcopilot.com (issue #20667).
const COPILOT_USAGE = {
	token_details: [
		row("input", 2, 200_000_000_000),
		row("cache_read", 27_694, 10_000_000_000),
		row("cache_write", 225, 250_000_000_000),
		row("output", 103, 1_000_000_000_000),
	],
	total_nano_aiu: 436_590_000,
};

const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };
const responsesModel = (provider = "github-copilot") => copilotModel({ api: "openai-responses", provider });
const completionsModel = () => copilotModel({ api: "openai-completions" });
const respond = (response: () => Response) => captureFetch(response).fetch;

describe("parseCopilotUsageFrame", () => {
	it("returns the server total and a per-type split that sums to it", () => {
		const aiu = parseCopilotUsageFrame(COPILOT_USAGE);
		expect(aiu?.nano).toBe(436_590_000);
		const split = aiu?.nanoByType;
		expect(split).toEqual({ input: 400_000, cacheRead: 276_940_000, cacheWrite: 56_250_000, output: 103_000_000 });
		expect((split?.input ?? 0) + (split?.cacheRead ?? 0) + (split?.cacheWrite ?? 0) + (split?.output ?? 0)).toBe(
			436_590_000,
		);
	});

	it("treats a frame without a valid total as unknown, never zero", () => {
		for (const frame of [undefined, { token_details: [] }, { total_nano_aiu: "436590000" }, { total_nano_aiu: -1 }]) {
			expect(parseCopilotUsageFrame(frame)).toBeUndefined();
		}
	});

	it("keeps the total and skips malformed token rows", () => {
		const token_details = [
			{ token_type: "output", token_count: 1, cost_per_batch: 5, batch_size: 0 },
			{ token_type: "audio" },
		];
		expect(parseCopilotUsageFrame({ total_nano_aiu: 5, token_details })).toEqual({ nano: 5 });
	});
});

describe("Responses: copilot_usage on response.completed", () => {
	const completed = (provider: string, terminal: Record<string, unknown>) =>
		streamOpenAIResponses(responsesModel(provider), context, {
			apiKey: "ghu_credits_test_token",
			fetch: respond(() =>
				sse([
					{
						type: "response.completed",
						response: {
							id: "resp_1",
							status: "completed",
							output: [],
							usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
						},
						...terminal,
					},
				]),
			),
		}).result();

	it.each([
		[
			"records the frame for github-copilot",
			"github-copilot",
			{ copilot_usage: COPILOT_USAGE },
			436_590_000,
			undefined,
		],
		["marks a frameless finished reply as missing one", "github-copilot", {}, undefined, true],
		["ignores the field on other providers", "openai", { copilot_usage: COPILOT_USAGE }, undefined, undefined],
	] as const)("%s", async (_name, provider, terminal, nano, missing) => {
		const { usage } = await completed(provider, terminal);
		expect(usage.aiu?.nano).toBe(nano);
		expect(usage.aiuMissing).toBe(missing);
		// Token accounting from `response.usage` is untouched by the frame.
		expect([usage.input, usage.output]).toEqual([4, 2]);
	});

	it("marks a reply that streamed text and then dropped before its terminal event", async () => {
		// Responses reports tokens only on the terminal event, so the dropped reply carries none.
		const ids = { item_id: "msg_1", output_index: 0, content_index: 0 };
		const result = await streamOpenAIResponses(responsesModel(), context, {
			apiKey: "ghu_credits_test_token",
			fetch: respond(() =>
				sse([
					{
						type: "response.output_item.added",
						output_index: 0,
						item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
					},
					{
						type: "response.content_part.added",
						...ids,
						part: { type: "output_text", text: "", annotations: [] },
					},
					{ type: "response.output_text.delta", ...ids, delta: "partial answer" },
				]),
			),
		}).result();

		expect(result.stopReason).toBe("error");
		expect(result.usage.totalTokens).toBe(0);
		expect(result.content.length).toBeGreaterThan(0);
		expect(result.usage.aiuMissing).toBe(true);
	});
});

function messagesStream(messageDelta: Record<string, unknown>): Response {
	const usage = {
		input_tokens: 2,
		output_tokens: 1,
		cache_read_input_tokens: 27_694,
		cache_creation_input_tokens: 225,
	};
	return sse([
		{
			type: "message_start",
			message: { id: "msg_1", type: "message", role: "assistant", content: [], stop_reason: null, usage },
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
		{ type: "content_block_stop", index: 0 },
		messageDelta,
		{ type: "message_stop" },
	]);
}

const endTurn = { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 103 } };
const claudeReply = (response: () => Response, apiKey = "ghu_credits_test_token") =>
	streamAnthropic(copilotModel({ api: "anthropic-messages", id: "claude-sonnet-5.5" }), context, {
		apiKey,
		fetch: respond(response),
	}).result();

describe("Messages: copilot_usage on message_delta", () => {
	it("records the billing frame without disturbing token usage", async () => {
		const result = await claudeReply(() => messagesStream({ ...endTurn, copilot_usage: COPILOT_USAGE }));
		expect(result.stopReason).toBe("stop");
		expect(result.usage.aiu?.nano).toBe(436_590_000);
		expect(result.usage.output).toBe(103);
		expect(result.usage.cacheRead).toBe(27_694);
		expect(result.usage.aiuMissing).toBeUndefined();
	});

	it("marks a reply without a billing frame as missing one", async () => {
		const result = await claudeReply(() => messagesStream(endTurn));
		expect(result.stopReason).toBe("stop");
		expect(result.usage.aiu).toBeUndefined();
		// Recorded as a missed frame, unlike a transcript from before the frame was read.
		expect(result.usage.aiuMissing).toBe(true);
	});

	it("does not mark a request that failed before any token", async () => {
		const result = await claudeReply(() => jsonResponse(400, { error: { message: "bad request" } }));
		expect(result.stopReason).toBe("error");
		expect(result.usage.totalTokens).toBe(0);
		expect(result.usage.aiuMissing).toBeUndefined();
	});

	it("marks a discarded post-block refusal as missing a billing frame before retrying", async () => {
		const { fetch, requests } = captureFetch((_request, call) =>
			call === 1
				? sse([
						{
							type: "message_start",
							message: {
								id: "msg_refused",
								type: "message",
								role: "assistant",
								content: [],
								stop_reason: null,
								usage: { input_tokens: 30, output_tokens: 0 },
							},
						},
						{ type: "content_block_start", index: 0, content_block: { type: "future_block" } },
						{
							type: "error",
							error: {
								type: "rate_limit_error",
								message: "Number of request tokens has exceeded your per-minute rate limit",
							},
						},
					])
				: messagesStream({ ...endTurn, copilot_usage: COPILOT_USAGE }),
		);
		const discarded: Array<{ reason: string; message: AssistantMessage }> = [];

		const model = copilotModel({ api: "anthropic-messages", id: "claude-sonnet-5.5" });
		const result = await streamAnthropic(model, context, {
			apiKey: "ghu_credits_test_token",
			fetch,
			providerRetryWait: async () => {},
			onDiscardedAttempt: (message, reason) => void discarded.push({ reason, message }),
		}).result();

		expect(requests).toHaveLength(2);
		expect(result.stopReason).toBe("stop");
		expect(result.usage.aiu?.nano).toBe(436_590_000);
		expect(result.usage.aiuMissing).toBeUndefined();
		expect(discarded).toHaveLength(1);
		expect(discarded[0]?.reason).toBe("provider-error");
		expect(discarded[0]?.message.usage.input).toBe(30);
		expect(discarded[0]?.message.usage.aiuMissing).toBe(true);
	});
});

describe("premium-request estimate follows the account's billing mode", () => {
	it.each([
		["drops it on a token-billed account even when the frame is missing", true, false, undefined],
		["keeps it on a request-billed account even when the reply carries a frame", false, true, 1],
		["keeps it while the billing mode is unknown", undefined, true, 1],
	] as const)("%s", async (_name, tokenBasedBilling, framed, premium) => {
		const apiKey = JSON.stringify({ token: "ghu_credits_test_token", tokenBasedBilling });
		const result = await claudeReply(
			() => messagesStream(framed ? { ...endTurn, copilot_usage: COPILOT_USAGE } : endTurn),
			apiKey,
		);
		expect(result.usage.premiumRequests).toBe(premium);
		expect(result.usage.aiu?.nano).toBe(framed ? 436_590_000 : undefined);
		expect(result.usage.aiuMissing).toBe(framed ? undefined : true);
	});

	it("applies the same rule to Responses and Chat Completions requests", () => {
		for (const model of [responsesModel(), completionsModel()]) {
			const estimate = (tokenBasedBilling: boolean) =>
				resolveOpenAIRequestSetup(model, {
					apiKey: JSON.stringify({ token: "ghu_credits_test_token", tokenBasedBilling }),
					messages: context.messages,
				}).copilotPremiumRequests;
			expect(estimate(true)).toBeUndefined();
			expect(estimate(false)).toBe(1);
		}
	});

	it("drops the estimate for a bare token whose account was learned as token-billed", () => {
		const estimate = () =>
			resolveOpenAIRequestSetup(completionsModel(), { apiKey: "ghu_bare_env_token", messages: context.messages })
				.copilotPremiumRequests;
		expect(estimate()).toBe(1);
		rememberCopilotTokenBilling("ghu_bare_env_token", true);
		expect(estimate()).toBeUndefined();
	});
});

describe("Chat Completions on Copilot (endpoint never captured, not marked reports-aiu)", () => {
	it("finishes on the token-usage chunk and records no credits, so no frame is awaited or reported", async () => {
		const id = "chatcmpl_1";
		const usage = {
			prompt_tokens: 4,
			completion_tokens: 2,
			total_tokens: 6,
			prompt_tokens_details: { cached_tokens: 1 },
		};
		const chunks = [
			{ id, choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] },
			{ id, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage },
			{ id, choices: [], copilot_usage: COPILOT_USAGE },
		];
		const output = await streamOpenAICompletions(completionsModel(), context, {
			apiKey: "ghu_credits_test_token",
			fetch: respond(() => sse(chunks, true)),
		}).result();

		expect(output.stopReason).toBe("stop");
		expect(output.usage.input).toBe(3);
		expect(output.usage.output).toBe(2);
		expect(output.usage.aiu).toBeUndefined();
	});
});
