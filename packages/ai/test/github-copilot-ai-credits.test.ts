import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { parseCopilotUsageFrame } from "@oh-my-pi/pi-ai/providers/github-copilot-billing";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { resolveOpenAIRequestSetup } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { AssistantMessage, Context, Model } from "@oh-my-pi/pi-ai/types";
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
});

describe("Messages: copilot_usage on a prompt-cache pre-warm response", () => {
	it.each([
		[
			"records the charge for github-copilot",
			"github-copilot",
			{ copilot_usage: COPILOT_USAGE },
			436_590_000,
			undefined,
		],
		["marks a frameless reply as missing one", "github-copilot", {}, undefined, true],
		["ignores the field on other providers", "openai", { copilot_usage: COPILOT_USAGE }, undefined, undefined],
	] as const)("%s", async (_name, provider, billing, nano, missing) => {
		const result = await streamAnthropic(
			copilotModel({ api: "anthropic-messages", id: "claude-sonnet-5.5", provider }),
			context,
			{
				apiKey: "ghu_credits_test_token",
				prewarm: true,
				fetch: respond(() =>
					jsonResponse(200, {
						id: "msg_prewarm",
						type: "message",
						role: "assistant",
						content: [],
						stop_reason: "max_tokens",
						usage: { input_tokens: 2, output_tokens: 0, cache_read_input_tokens: 27_694 },
						...billing,
					}),
				),
			},
		).result();
		expect(result.stopReason).toBe("length");
		expect(result.usage.cacheRead).toBe(27_694);
		expect(result.usage.aiu?.nano).toBe(nano);
		expect(result.usage.aiuMissing).toBe(missing);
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

describe("Chat Completions on Copilot: a model not expected to report credits", () => {
	// The enterprise host answers the legacy `gpt-4*` / `gpt-3.5*` rows with a measured zero; the
	// business host sends them no frame (#20719), which is why these rows are not marked `reports-aiu`.
	it("records the zero frame a legacy model sends on the enterprise host", async () => {
		const id = "gpt-4.1";
		const output = await chatReply(copilotModel({ api: "openai-completions", id }), [
			chatChunk(null, {}),
			chatChunk("stop", {
				usage: {
					prompt_tokens: 4,
					completion_tokens: 2,
					total_tokens: 6,
					prompt_tokens_details: { cached_tokens: 1 },
				},
				copilot_usage: {
					token_details: [
						{ ...chatRow("input", 3, 0), model: id },
						{ ...chatRow("output", 2, 0), model: id },
					],
					total_nano_aiu: 0,
				},
			}),
		]);

		expect(output.stopReason).toBe("stop");
		expect([output.usage.input, output.usage.output]).toEqual([3, 2]);
		expect(output.usage.aiu?.nano).toBe(0);
		expect(output.usage.aiuMissing).toBeUndefined();
	});

	it("keeps token accounting without marking an absent frame as unknown spend", async () => {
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
		];
		const output = await streamOpenAICompletions(completionsModel(), context, {
			apiKey: "ghu_credits_test_token",
			fetch: respond(() => sse(chunks, true)),
		}).result();

		expect(output.stopReason).toBe("stop");
		expect(output.usage.input).toBe(3);
		expect(output.usage.output).toBe(2);
		expect(output.usage.aiu).toBeUndefined();
		expect(output.usage.aiuMissing).toBeUndefined();
	});
});

// Frame shapes captured from api.enterprise.githubcopilot.com `/chat/completions` (issue #21875). Gemini repeats
// an all-zero placeholder `usage` and `copilot_usage` on every pre-finish chunk; the real frame rides the chunk
// that carries `finish_reason` and the final `usage`.
const chatRow = (token_type: string, token_count: number, cost_per_batch: number) => ({
	batch_size: 1_000_000,
	cost_per_batch,
	model: "gemini-4-carbon",
	token_count,
	token_type,
});
const GEMINI_PLACEHOLDER = {
	token_details: [
		chatRow("input", 0, 400_000_000_000),
		chatRow("cache_read", 0, 20_000_000_000),
		chatRow("cache_write", 0, 0),
		chatRow("output", 0, 2_000_000_000_000),
	],
	total_nano_aiu: 0,
};
const GEMINI_TERMINAL = {
	token_details: [
		chatRow("input", 9_992, 400_000_000_000),
		chatRow("cache_read", 10_936, 20_000_000_000),
		chatRow("cache_write", 0, 0),
		chatRow("output", 35, 2_000_000_000_000),
	],
	total_nano_aiu: 4_285_520_000,
};
const zeroUsage = {
	prompt_tokens: 0,
	completion_tokens: 0,
	total_tokens: 0,
	prompt_tokens_details: { cached_tokens: 0 },
};
const geminiUsage = {
	prompt_tokens: 20_928,
	completion_tokens: 35,
	total_tokens: 20_963,
	prompt_tokens_details: { cached_tokens: 10_936 },
};
/** One chat-completions chunk; `extra` rides the chunk's top level, a `finish_reason` empties the delta. */
const chatChunk = (
	finish_reason: string | null,
	extra: Record<string, unknown> = {},
	delta: Record<string, unknown> = { content: "ok" },
) => ({
	id: "chatcmpl_1",
	choices: [{ index: 0, delta: finish_reason === null ? delta : {}, finish_reason }],
	...extra,
});
const chatReply = (
	model: Model<"openai-completions">,
	chunks: readonly Record<string, unknown>[],
	done = true,
): Promise<AssistantMessage> =>
	streamOpenAICompletions(model, context, {
		apiKey: "ghu_credits_test_token",
		fetch: respond(() => sse(chunks, done)),
	}).result();
const geminiModel = () => copilotModel({ api: "openai-completions", id: "gemini-4-carbon" });

describe("Chat Completions on Copilot: copilot_usage on the finish chunk", () => {
	it("records the frame beside the final usage and ignores the pre-finish placeholders", async () => {
		const output = await chatReply(geminiModel(), [
			chatChunk(null, { usage: zeroUsage, copilot_usage: GEMINI_PLACEHOLDER }),
			chatChunk(null, { usage: zeroUsage, copilot_usage: GEMINI_PLACEHOLDER }),
			chatChunk("stop", { usage: geminiUsage, copilot_usage: GEMINI_TERMINAL }),
		]);

		expect(output.stopReason).toBe("stop");
		// Token accounting still comes from the final `usage`; the credits from the frame beside it.
		expect([output.usage.input, output.usage.cacheRead, output.usage.output]).toEqual([9_992, 10_936, 35]);
		expect(output.usage.aiu).toEqual({
			nano: 4_285_520_000,
			nanoByType: { input: 3_996_800_000, cacheRead: 218_720_000, cacheWrite: 0, output: 70_000_000 },
		});
		expect(output.usage.aiuMissing).toBeUndefined();
	});

	it("keeps a finish-chunk frame and reads one from a trailing usage-only chunk", async () => {
		const output = await chatReply(geminiModel(), [
			chatChunk("stop", { copilot_usage: GEMINI_TERMINAL }),
			{ id: "chatcmpl_1", choices: [], usage: geminiUsage },
		]);

		expect(output.usage.input).toBe(9_992);
		expect(output.usage.aiu?.nano).toBe(4_285_520_000);
		expect(output.usage.aiuMissing).toBeUndefined();

		const trailingFrame = await chatReply(geminiModel(), [
			chatChunk(null, { usage: zeroUsage, copilot_usage: GEMINI_PLACEHOLDER }),
			chatChunk("stop", { usage: geminiUsage }),
			{ id: "chatcmpl_1", choices: [] },
			{ id: "chatcmpl_1", choices: [], usage: geminiUsage, copilot_usage: GEMINI_TERMINAL },
		]);
		expect(trailingFrame.stopReason).toBe("stop");
		expect(trailingFrame.usage.aiu?.nano).toBe(4_285_520_000);
		expect(trailingFrame.usage.aiuMissing).toBeUndefined();
	});

	it("records a terminal zero-credit frame as zero credits, not as a missing frame", async () => {
		const output = await chatReply(geminiModel(), [
			chatChunk("stop", { usage: geminiUsage, copilot_usage: GEMINI_PLACEHOLDER }),
		]);

		// Same all-zero shape as the placeholders, but it finishes the reply: a measured 0.
		expect(output.usage.aiu).toEqual({ nano: 0, nanoByType: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } });
		expect(output.usage.aiuMissing).toBeUndefined();
	});

	it("marks a finished reply without a valid billing frame", async () => {
		for (const extra of [{}, { copilot_usage: { total_nano_aiu: "4285520000" } }]) {
			const output = await chatReply(geminiModel(), [
				chatChunk(null, { usage: zeroUsage, copilot_usage: GEMINI_PLACEHOLDER }),
				chatChunk("stop", { usage: geminiUsage, ...extra }),
			]);

			expect(output.stopReason).toBe("stop");
			expect(output.usage.aiu).toBeUndefined();
			expect(output.usage.aiuMissing).toBe(true);
		}
	});

	it("ends the wait for a missing frame on a late error chunk without failing the finished reply", async () => {
		const output = await chatReply(geminiModel(), [
			chatChunk("stop", { usage: geminiUsage }),
			{ id: "chatcmpl_1", choices: [], error: "upstream closed the stream" },
		]);

		// The reply had already finished; only its billing frame was outstanding.
		expect(output.stopReason).toBe("stop");
		expect(output.usage.aiu).toBeUndefined();
		expect(output.usage.aiuMissing).toBe(true);

		// The same chunk before any finish reason is still an error.
		const early = await chatReply(geminiModel(), [
			chatChunk(null, { usage: zeroUsage, copilot_usage: GEMINI_PLACEHOLDER }),
			{ id: "chatcmpl_1", choices: [], error: "upstream closed the stream" },
		]);
		expect(early.stopReason).toBe("error");
	});

	/** SSE frames already parsed, then the response body itself fails before `[DONE]`. */
	const bodyFailsAfter = (frames: readonly Record<string, unknown>[], failure: () => void): Response => {
		const encoder = new TextEncoder();
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const frame of frames) controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
				setTimeout(() => {
					try {
						controller.error(new Error("response body reset"));
					} catch {}
					failure();
				}, 20);
			},
		});
		return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
	};

	it("keeps a finished reply when the response body fails while only the billing frame is outstanding", async () => {
		const output = await streamOpenAICompletions(geminiModel(), context, {
			apiKey: "ghu_c...en",
			fetch: respond(() =>
				bodyFailsAfter(
					[
						chatChunk(null, { usage: zeroUsage, copilot_usage: GEMINI_PLACEHOLDER }),
						chatChunk("stop", { usage: geminiUsage }),
					],
					() => {},
				),
			),
		}).result();

		// The reply was complete; only its billing frame never arrived.
		expect(output.stopReason).toBe("stop");
		expect(output.errorMessage).toBeUndefined();
		expect(output.content.map(block => (block.type === "text" ? block.text : block.type))).toEqual(["ok"]);
		expect(output.usage.aiu).toBeUndefined();
		expect(output.usage.aiuMissing).toBe(true);

		// The same failure before the finish chunk is still an error.
		const early = await streamOpenAICompletions(geminiModel(), context, {
			apiKey: "ghu_c...en",
			fetch: respond(() =>
				bodyFailsAfter([chatChunk(null, { usage: zeroUsage, copilot_usage: GEMINI_PLACEHOLDER })], () => {}),
			),
		}).result();
		expect(early.stopReason).toBe("error");
	});

	it("still aborts a finished reply the caller cancelled while its billing frame was outstanding", async () => {
		const controller = new AbortController();
		const output = await streamOpenAICompletions(geminiModel(), context, {
			apiKey: "ghu_c...en",
			signal: controller.signal,
			fetch: respond(() => bodyFailsAfter([chatChunk("stop", { usage: geminiUsage })], () => controller.abort())),
		}).result();

		expect(output.stopReason).toBe("aborted");
	});

	it("keeps the status of a structured rate limit that follows a failed finish", async () => {
		const throttled = { id: "chatcmpl_1", choices: [], error: { message: "rate limit exceeded", code: 429 } };

		const output = await chatReply(geminiModel(), [chatChunk("error", { usage: zeroUsage }), throttled]);
		// The reply did not finish: the late error is the turn's failure, status included.
		expect(output.stopReason).toBe("error");
		expect(output.errorStatus).toBe(429);

		// The same chunk after a successful finish leaves the finished reply alone.
		const finished = await chatReply(geminiModel(), [chatChunk("stop", { usage: geminiUsage }), throttled]);
		expect(finished.stopReason).toBe("stop");
		expect(finished.usage.aiuMissing).toBe(true);
	});

	it("marks a reply that streamed placeholders and then dropped before its finish chunk", async () => {
		// No `[DONE]`: the transport ends without a `finish_reason` chunk.
		const output = await chatReply(
			geminiModel(),
			[chatChunk(null, { usage: zeroUsage, copilot_usage: GEMINI_PLACEHOLDER }, { content: "partial answer" })],
			false,
		);

		expect(output.stopReason).toBe("error");
		// A placeholder is not a charge: the interrupted reply owes an unknown amount, not zero.
		expect(output.usage.aiu).toBeUndefined();
		expect(output.usage.aiuMissing).toBe(true);

		// A no-choice usage chunk before the finish chunk is not the trailing usage chunk either.
		const usageOnlyPlaceholder = await chatReply(
			geminiModel(),
			[
				chatChunk(null, { usage: zeroUsage }, { content: "partial answer" }),
				{ id: "chatcmpl_1", choices: [], usage: zeroUsage, copilot_usage: GEMINI_PLACEHOLDER },
			],
			false,
		);
		expect(usageOnlyPlaceholder.stopReason).toBe("error");
		expect(usageOnlyPlaceholder.usage.aiu).toBeUndefined();
		expect(usageOnlyPlaceholder.usage.aiuMissing).toBe(true);
	});

	it("does not mark a request that failed before any token", async () => {
		const output = await streamOpenAICompletions(geminiModel(), context, {
			apiKey: "ghu_credits_test_token",
			fetch: respond(() => jsonResponse(400, { error: { message: "bad request" } })),
		}).result();

		expect(output.stopReason).toBe("error");
		expect(output.usage.totalTokens).toBe(0);
		expect(output.usage.aiuMissing).toBeUndefined();
	});

	it("reads the field on any provider whose host sends it and leaves a frameless unmarked reply unmarked", async () => {
		const model = copilotModel({ api: "openai-completions", provider: "openai", id: "gemini-4-carbon" });
		const framed = await chatReply(model, [
			chatChunk("stop", { usage: geminiUsage, copilot_usage: GEMINI_TERMINAL }),
		]);
		expect(framed.usage.aiu?.nano).toBe(4_285_520_000);

		// No cached-token field on the finish chunk leaves the existing token-usage drain open.
		// The unmarked row adds no billing wait, but reads a trailer that drain reaches.
		const trailed = await chatReply(model, [
			chatChunk("stop", { usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } }),
			{ id: "chatcmpl_1", choices: [], usage: geminiUsage, copilot_usage: GEMINI_TERMINAL },
		]);
		expect(trailed.stopReason).toBe("stop");
		expect(trailed.usage.aiu?.nano).toBe(4_285_520_000);

		const frameless = await chatReply(model, [chatChunk("stop", { usage: geminiUsage })]);
		expect(frameless.usage.aiuMissing).toBeUndefined();
	});
});
