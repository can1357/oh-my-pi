import { describe, expect, test } from "bun:test";
import type { AssistantMessage, Context, Message, Model } from "@oh-my-pi/pi-ai";
import { transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	countContextOverrun,
	fitOutputTokensToContextWindow,
	MESSAGE_FRAMING_TOKENS,
	MIN_FITTED_OUTPUT_TOKENS,
	outputFitReserveTokens,
	refitOutputTokensAfterOverflow,
	REQUEST_FRAMING_TOKENS,
} from "../src/output-budget";
import { Tokenizer } from "../src/tokenizer";
import { createAssistantMessage } from "./helpers";

// Contract: prompt plus requested output never exceeds the model's context
// window, which Chat Completions-style providers enforce with a 400. Test-env
// token counts are bytes/4, so `tokens * 4` ASCII bytes is exactly `tokens`.
const userOf = (tokens: number, timestamp: number): Message => ({
	role: "user",
	content: "x".repeat(tokens * 4),
	timestamp,
});
const promptOf = (tokens: number): Context => ({ messages: [userOf(tokens, 0)] });

/** Settled assistant turn whose provider-reported prompt was `promptTokens`. */
function reported(promptTokens: number, timestamp: number): AssistantMessage {
	const message = createAssistantMessage([{ type: "text", text: "ok" }]);
	return { ...message, usage: { ...message.usage, input: promptTokens, totalTokens: promptTokens }, timestamp };
}

const deepseek: Model = {
	...getBundledModel("deepseek", "deepseek-v4-pro"),
	contextWindow: 1_000_000,
	maxTokens: 384_000,
};
const SLACK = MESSAGE_FRAMING_TOKENS + outputFitReserveTokens(deepseek.contextWindow ?? 0);

describe("fitOutputTokensToContextWindow", () => {
	const tokenizer = new Tokenizer();

	test.each<[string, Model, Context, number | undefined, number | undefined]>([
		["leaves an unset cap alone while it fits", deepseek, promptOf(100_000), undefined, undefined],
		["leaves an explicit cap alone while it fits", deepseek, promptOf(100_000), 2_048, 2_048],
		[
			"leaves models without a window alone",
			{ ...deepseek, contextWindow: 0 },
			promptOf(900_000),
			undefined,
			undefined,
		],
		// The reported /btw request: 666,387 prompt tokens + 384,000 output > the window.
		[
			"lowers the model default cap to the room the prompt leaves",
			deepseek,
			promptOf(666_387),
			undefined,
			1_000_000 - (666_387 + Math.ceil(666_387 / 10)) - SLACK,
		],
		["lowers an explicit caller cap that no longer fits", deepseek, promptOf(800_000), 200_000, 120_000 - SLACK],
		[
			"never requests less than the floor, leaving a full window to compaction",
			deepseek,
			promptOf(990_000),
			undefined,
			MIN_FITTED_OUTPUT_TOKENS,
		],
		// The anchor is exact at 900,000, yet the cap still leaves the reserve unused: hosts
		// count framing no report or local count sees (the measured +11..+42 token overshoots).
		[
			"leaves the reserve below the window behind an exactly reported prompt",
			deepseek,
			{ messages: [reported(900_000, 1), userOf(1_000, 2)] },
			384_000,
			1_000_000 - 901_100 - SLACK,
		],
		// room = 210,000 >= requested 200,000, but room - reserve = 190,000 < 200,000, and a
		// host counting more than the estimate would 400.
		[
			"clamps when room lands between requested and requested + reserve",
			deepseek,
			{ messages: [reported(790_000, 1)] },
			200_000,
			190_000,
		],
	])("%s", (_name, model, context, requested, expected) => {
		expect(fitOutputTokensToContextWindow(model, context, requested, tokenizer)).toBe(expected);
	});

	// Self-hosted servers counted up to 1,527 tokens more than the local estimate, so the cap
	// leaves max(4,096, ⌈2% of the window⌉) unused instead of fitting to the last token.
	test.each([
		[32_768, 4_096],
		[262_144, 5_243],
		[1_000_000, 20_000],
	])("leaves a %d-token window's %d-token reserve unused", (contextWindow, reserve) => {
		const prompt = contextWindow / 2;
		const estimate = prompt + Math.ceil(prompt / 10) + MESSAGE_FRAMING_TOKENS;
		const model = { ...deepseek, contextWindow, maxTokens: contextWindow };
		expect(fitOutputTokensToContextWindow(model, promptOf(prompt), undefined, tokenizer)).toBe(
			contextWindow - estimate - reserve,
		);
	});

	test("gives a small window the floor once its reserve leaves less, never above the caller's cap", () => {
		// 8,192 - (3,500 + 350 + 16) - 4,096 reserve = 230 tokens of room.
		const small = { ...deepseek, contextWindow: 8_192, maxTokens: 4_096 };
		expect(fitOutputTokensToContextWindow(small, promptOf(3_500), undefined, tokenizer)).toBe(
			MIN_FITTED_OUTPUT_TOKENS,
		);
		expect(fitOutputTokensToContextWindow(small, promptOf(3_500), 512, tokenizer)).toBe(512);
	});

	test("counts system prompt, active and retired tool definitions, not just messages", () => {
		const tool = (description: string) => ({ name: "t", description, parameters: {} as never });
		const context: Context = {
			systemPrompt: ["s".repeat(200_000 * 4)],
			tools: [tool("d".repeat(100_000 * 4))],
			// Anthropic replays retired definitions on the wire.
			inactiveTools: [tool("r".repeat(100_000 * 4))],
			messages: promptOf(300_000).messages,
		};
		const cap = fitOutputTokensToContextWindow(deepseek, context, undefined, tokenizer) ?? 0;
		expect(cap).toBeLessThanOrEqual(1_000_000 - 700_000);
	});

	test("keeps an OpenRouter default cap omitted, but still fits an explicit one", () => {
		// The transport omits OpenRouter catalog defaults so upstreams self-cap;
		// a fitted default would become an explicit, upstream-filtering cap.
		const openrouter = { ...deepseek, compat: { isOpenRouterHost: true, alwaysSendMaxTokens: false } } as never;
		expect(fitOutputTokensToContextWindow(openrouter, promptOf(800_000), undefined, tokenizer)).toBeUndefined();
		expect(fitOutputTokensToContextWindow(openrouter, promptOf(800_000), 200_000, tokenizer)).toBe(120_000 - SLACK);
		const alwaysSends = { ...deepseek, compat: { isOpenRouterHost: true, alwaysSendMaxTokens: true } } as never;
		expect(fitOutputTokensToContextWindow(alwaysSends, promptOf(800_000), undefined, tokenizer)).toBe(
			120_000 - SLACK,
		);
	});

	test("sizes the prompt from the provider's last report plus only the unreported tail", () => {
		// Local counting of the reported prefix would read 900k and floor the cap
		// (the Opus 1024-token `length` loop); the provider measured it at 500k.
		const context: Context = { messages: [userOf(900_000, 1), reported(500_000, 2), userOf(200_000, 3)] };
		expect(fitOutputTokensToContextWindow(deepseek, context, undefined, tokenizer)).toBe(
			1_000_000 - (500_000 + 220_000) - SLACK,
		);
	});

	test("ignores reports made before a history rewrite", () => {
		// Compaction committed at 10 replaced the 950k prefix the kept turn (5)
		// measured. A natively replayed summary predates its thinking marker
		// before that tail; the tail's usage is stale either way.
		for (const historyRewriteAt of [10, 4]) {
			const summary: Message = { role: "user", content: "summary", historyRewriteAt, timestamp: 10 };
			const stale: Context = { messages: [summary, reported(950_000, 5), userOf(1_000, 11)] };
			expect(fitOutputTokensToContextWindow(deepseek, stale, undefined, tokenizer)).toBeUndefined();
		}

		const summary: Message = { role: "user", content: "summary", historyRewriteAt: 4, timestamp: 10 };
		const fresh: Context = {
			messages: [summary, reported(950_000, 5), userOf(1_000, 11), reported(700_000, 12), userOf(1_000, 13)],
		};
		expect(fitOutputTokensToContextWindow(deepseek, fresh, undefined, tokenizer)).toBe(
			1_000_000 - (700_000 + 1_100) - SLACK,
		);
	});

	test("leaves the cap alone on hosts that stop generation at the window", () => {
		// Claude 4.5+ on the Claude API ends at the window with
		// `model_context_window_exceeded` instead of a 400, so fitting only
		// takes output room away; older Claude still 400s and is fitted.
		const opus = getBundledModel("anthropic", "claude-opus-5-5");
		expect(fitOutputTokensToContextWindow(opus, promptOf(990_000), undefined, tokenizer)).toBeUndefined();
		// Same model on an unverified host keeps the fit.
		const bedrockOpus = getBundledModel("amazon-bedrock", "global.anthropic.claude-opus-5-5");
		expect(fitOutputTokensToContextWindow(bedrockOpus, promptOf(990_000), undefined, tokenizer)).toBe(
			MIN_FITTED_OUTPUT_TOKENS,
		);
		// Anthropic no longer serves Opus 4.1, so the catalog omits it; keep the
		// pre-4.5 contrast with a first-party spec. 199k of its 200k window leaves
		// less than its 32k default cap.
		const opus41 = buildModel({
			id: "claude-opus-4-1-20250805",
			name: "Claude Opus 4.1",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
			contextWindow: 200_000,
			maxTokens: 32_000,
		});
		expect(fitOutputTokensToContextWindow(opus41, promptOf(199_000), undefined, tokenizer)).toBe(
			MIN_FITTED_OUTPUT_TOKENS,
		);
	});

	test.each([
		// Summarized display shows one line of the reasoning.
		["summarized", "Checked the call sites."],
		// Omitted display shows none of it.
		["omitted", ""],
	] as const)("charges a kept Claude turn's %s reasoning at the size it billed as output", (_display, thinking) => {
		// Compaction at 10 kept a turn from 5, so its usage report is stale and the
		// whole context is counted locally. The turn billed 12,000 reasoning tokens
		// as output and the replay bills all of them, whatever the display showed:
		// counting the visible text, or the signature's 2,000 byte-tokens, leaves
		// the 32k cap in place and overflows the window.
		const model: Model = {
			...getBundledModel("amazon-bedrock", "global.anthropic.claude-opus-5"),
			contextWindow: 40_000,
		};
		const signature = "s".repeat(8_000);
		const kept: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking, thinkingSignature: signature },
				{ type: "text", text: "Done." },
			],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: { ...reported(100, 5).usage, output: 12_000, totalTokens: 12_100 },
			stopReason: "stop",
			timestamp: 5,
		};
		const summary: Message = { role: "user", content: "summary", historyRewriteAt: 10, timestamp: 10 };
		const messages = transformMessages([summary, kept, userOf(4_000, 11)], model);
		// The provider still receives the signed reasoning it rebuilds and bills.
		expect(messages[1]).toMatchObject({
			content: [{ type: "thinking", thinkingSignature: signature }, { type: "text" }],
		});
		// The summary, the kept turn at its output size, and the tail.
		const prompt = 2 + 12_000 + 4_000;
		expect(fitOutputTokensToContextWindow(model, { messages }, 32_000, new Tokenizer(model))).toBe(
			40_000 - (prompt + Math.ceil(prompt / 10) + 3 * MESSAGE_FRAMING_TOKENS) - outputFitReserveTokens(40_000),
		);
	});

	test("charges template framing for every message in a long unreported tail", () => {
		// A turn's 40 parallel tool results, 10 tokens each, after an exact 132k anchor
		// on a 262,144 window (#15699). Content plus its 10% margin is 440 tokens, but a
		// Qwen3 host also renders ~5 framing tokens per result; with only the flat
		// headway the cap overflowed the window by 96 tokens.
		const results: Message[] = Array.from({ length: 40 }, (_, i) => userOf(10, 2 + i));
		const context: Context = { messages: [reported(132_000, 1), ...results] };
		const hostPrompt = 132_000 + 40 * (10 + 5);
		const cap = fitOutputTokensToContextWindow(
			{ ...deepseek, contextWindow: 262_144 },
			context,
			undefined,
			tokenizer,
		);
		expect(hostPrompt + (cap ?? 0)).toBeLessThanOrEqual(262_144);
	});

	test("does not recount results a Cursor turn's usage already holds", () => {
		// Cursor ran the turn's tools server-side and reported 150k with their
		// results inside; the host appends those results after the turn (#20510).
		const call = { type: "toolCall" as const, id: "t0", name: "bash", arguments: {} };
		const turn: AssistantMessage = {
			...reported(150_000, 1),
			api: "cursor-agent",
			provider: "cursor",
			completedAt: 10,
			content: [call, { type: "text", text: "ok" }],
		};
		const toolResult: Message = {
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: "x".repeat(200_000 * 4) }],
			isError: false,
			timestamp: 5,
		};
		const context: Context = { messages: [turn, toolResult] };
		expect(fitOutputTokensToContextWindow({ ...deepseek, contextWindow: 300_000 }, context, 32_000, tokenizer)).toBe(
			32_000,
		);
	});
});

describe("countContextOverrun", () => {
	const tokenizer = new Tokenizer();
	const minimumRequest = REQUEST_FRAMING_TOKENS + MIN_FITTED_OUTPUT_TOKENS;

	test("refuses only a prompt that leaves no room for the minimum fitted output", () => {
		// No tokenizer margin: a request the provider may still accept is not refused locally.
		const context: Context = { messages: [userOf(100_000, 1)] };
		const exact = { ...deepseek, contextWindow: 100_000 + minimumRequest };
		expect(countContextOverrun(context, exact, tokenizer)).toBeUndefined();
		expect(countContextOverrun(context, { ...exact, contextWindow: exact.contextWindow - 1 }, tokenizer)).toBe(
			100_000,
		);
	});

	test("counts history a stale usage report understates (#20099)", () => {
		// History re-expanded behind an unreadable native compaction: the newest report
		// still describes the 10k-token compacted prefix the provider was sent.
		const context: Context = { messages: [userOf(1_200_000, 1), reported(10_000, 2)] };
		expect(countContextOverrun(context, deepseek, tokenizer)).toBe(1_200_000);
	});

	test("does not refuse a prompt that only overruns when the thinking view replays its summary", () => {
		const model = buildModel({
			id: "optional-opaque-summary-test",
			name: "Optional opaque summary",
			api: "openai-completions",
			provider: "my-host",
			baseUrl: "https://my-server.example/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 16_384,
			compat: {
				replayReasoningContent: false,
				reasoningOpaqueReplay: false,
				whenThinking: { reasoningOpaqueReplay: true },
			},
		});
		const text = { type: "text", text: "Done." } as const;
		const baseTurn: AssistantMessage = {
			...createAssistantMessage([text]),
			api: model.api,
			provider: model.provider,
			model: model.id,
		};
		const summary = "Check the repository layout carefully. ".repeat(400);
		const turn: AssistantMessage = {
			...baseTurn,
			content: [
				{
					type: "thinking",
					thinking: summary,
					thinkingSignature: JSON.stringify({ field: "reasoning_text", reasoningOpaque: "opaque-state" }),
				},
				text,
			],
		};
		const modelTokenizer = new Tokenizer(model);
		const baseTokens = modelTokenizer.countMessage(baseTurn);
		const context: Context = { messages: [turn] };
		const exact = { ...model, contextWindow: baseTokens + minimumRequest };
		expect(modelTokenizer.countMessage(turn)).toBe(baseTokens + modelTokenizer.countTokens(summary));
		expect(countContextOverrun(context, exact, modelTokenizer)).toBeUndefined();
		expect(countContextOverrun(context, { ...exact, contextWindow: exact.contextWindow - 1 }, modelTokenizer)).toBe(
			baseTokens,
		);
	});
});

describe("refitOutputTokensAfterOverflow", () => {
	// A self-hosted vLLM/SGLang deployment: 32,768-token window, 12,500-token default cap.
	const host: Model = { ...deepseek, contextWindow: 32_768, maxTokens: 12_500 };
	const rejected = (errorMessage: string): AssistantMessage => ({
		...createAssistantMessage([], "error"),
		errorMessage,
		errorStatus: 400,
	});
	// The host's own 20,500-token prompt count, less the reserve.
	const refit = 32_768 - 20_500 - outputFitReserveTokens(32_768);
	const unparseable = "Input plus max_tokens exceeds the context window of this model.";

	test.each<[string, Model, string, number | undefined, number | undefined]>([
		[
			"vLLM",
			host,
			"This model's maximum context length is 32768 tokens. However, you requested 33000 tokens (20500 in the messages, 12500 in the completion). Please reduce the length of the messages or completion.",
			undefined,
			refit,
		],
		[
			"vLLM, naming the cap parameter",
			host,
			"'max_tokens' or 'max_completion_tokens' is too large: 12500. This model's maximum context length is 32768 tokens and your request has 20500 input tokens (12500 > 32768 - 20500).",
			undefined,
			refit,
		],
		[
			"SGLang",
			host,
			"Requested token count exceeds the model's maximum context length of 32768 tokens. You requested a total of 33000 tokens: 20500 tokens from the input messages and 12500 tokens for the completion. Please reduce the number of tokens in the input messages or the completion to fit within the limit.",
			undefined,
			refit,
		],
		[
			"OpenRouter, with tool input in the prompt",
			host,
			"This endpoint's maximum context length is 32768 tokens. However, you requested about 33000 tokens (20000 of text input, 500 of tool input, 12500 in the output).",
			undefined,
			refit,
		],
		[
			"a host serving a smaller window than the model declares",
			{ ...host, contextWindow: 131_072 },
			"This model's maximum context length is 32768 tokens. However, you requested 36884 tokens (20500 in the messages, 16384 in the completion).",
			16_384,
			refit,
		],
		["an output-cap overflow without the host's prompt count, halved", host, unparseable, undefined, 6_250],
		["a halved cap that would fall to the floor it already requested", host, unparseable, 1_024, undefined],
		[
			"a prompt-only overflow",
			host,
			"This model's maximum context length is 32768 tokens. However, your request has 40000 input tokens. Please reduce the length of the input messages.",
			undefined,
			undefined,
		],
		// The host's count is exact, and the 1,024-token floor is omp's fitting rule, not the
		// endpoint's minimum: 868 tokens of room still fit a reply.
		[
			"a prompt that leaves the host less room than the floor, at all of that room",
			host,
			"This model's maximum context length is 32768 tokens. However, you requested 33000 tokens (31900 in the messages, 1100 in the completion).",
			1_100,
			868,
		],
		[
			"a prompt that leaves the host no output room at all",
			host,
			"This model's maximum context length is 32768 tokens. However, you requested 33868 tokens (32768 in the messages, 1100 in the completion).",
			1_100,
			undefined,
		],
		[
			"an output limit that is no overflow",
			host,
			"max_tokens must be less than or equal to 8192",
			undefined,
			undefined,
		],
		["a transport that never sends a cap", { ...host, omitMaxOutputTokens: true }, unparseable, undefined, undefined],
	])("%s", (_name, model, errorMessage, maxTokens, expected) => {
		expect(refitOutputTokensAfterOverflow(model, maxTokens, rejected(errorMessage))).toBe(expected);
	});

	// Transports clamp the cap they are handed to the model's own and, OpenAI-compatible ones, a
	// 64k ceiling unless the endpoint takes the model's full cap: halving the larger option would
	// resend the clamped cap unchanged. A body the caller never saw, such as one an auth gateway
	// built, may carry as little as that 64k ceiling.
	const messagesWire = buildModel({
		id: "large-output",
		name: "Large output",
		api: "anthropic-messages",
		provider: "example-messages",
		baseUrl: "https://messages.example.com",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 128_000,
	});
	test.each<[string, Model, number | undefined, number | undefined, number]>([
		["the model's cap, not a larger caller cap", { ...host, maxTokens: 4_096 }, 16_384, undefined, 2_048],
		["the cap the request body carried, not the model default", deepseek, undefined, 64_000, 32_000],
		[
			"a carried cap above the default ceiling, from an endpoint taking the full cap",
			deepseek,
			undefined,
			384_000,
			192_000,
		],
		[
			"the default ceiling for an OpenAI-compatible body the caller never saw",
			deepseek,
			undefined,
			undefined,
			32_000,
		],
		["the model's cap for an unseen body on a wire without that ceiling", messagesWire, undefined, undefined, 64_000],
	])("halves %s", (_name, model, maxTokens, sentCap, expected) => {
		expect(refitOutputTokensAfterOverflow(model, maxTokens, rejected(unparseable), sentCap)).toBe(expected);
	});
});
