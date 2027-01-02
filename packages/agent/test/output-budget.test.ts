import { describe, expect, test } from "bun:test";
import type { AssistantMessage, Context, Message, Model } from "@oh-my-pi/pi-ai";
import { transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { outputFitHeadway } from "@oh-my-pi/pi-catalog/compat/output-limits";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	countContextOverrun,
	fitOutputTokensToContextWindow,
	MESSAGE_FRAMING_TOKENS,
	MIN_FITTED_OUTPUT_TOKENS,
	OUTPUT_FIT_HEADWAY_TOKENS,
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
const HEADWAY = outputFitHeadway(deepseek) ?? OUTPUT_FIT_HEADWAY_TOKENS;
const SLACK = MESSAGE_FRAMING_TOKENS + HEADWAY;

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
		// The anchor is exact at 990,000 and the 1,000-token tail gets only a 100-token
		// proportional margin; a host counting ~64 tokens of template framing would 400 on
		// the old cap of 8,900 (the measured +11..+42 token overshoots).
		[
			"keeps anchored small tails inside the window via the absolute headway",
			deepseek,
			{ messages: [reported(990_000, 1), userOf(1_000, 2)] },
			384_000,
			1_000_000 - 991_100 - SLACK,
		],
		// room = 200,050 >= requested 200,000, but room - headway = 199,026 < 200,000, and a
		// host counting the headway's worth of framing would 400.
		[
			"clamps when room lands between requested and requested + headway",
			deepseek,
			{ messages: [reported(799_950, 1)] },
			200_000,
			200_050 - HEADWAY,
		],
	])("%s", (_name, model, context, requested, expected) => {
		expect(fitOutputTokensToContextWindow(model, context, requested, tokenizer).maxTokens).toBe(expected);
	});

	// Live 400 from api.meta.ai: omp estimated 536,717 input tokens and requested 511,795
	// output tokens, but the host counted 536,849 input tokens, 68 past the window.
	test.each(["meta", "muse-code"] as const)(
		"fits Muse Ember output to the host's higher input count on %s",
		provider => {
			const ember = buildModel({
				id: "muse-ember-1.1",
				name: "Muse Ember 1.1",
				api: "openai-responses",
				provider,
				baseUrl: "https://api.meta.ai/v1",
				reasoning: true,
				input: ["text", "image"],
				cost: { input: 0.07, output: 0.35, cacheRead: 0.002, cacheWrite: 0 },
				contextWindow: 1_048_576,
				maxTokens: 524_288,
			});
			const context: Context = { messages: [reported(536_717, 1)] };
			const requested = fitOutputTokensToContextWindow(ember, context, undefined, tokenizer).maxTokens ?? 524_288;
			expect(536_849 + requested).toBeLessThanOrEqual(1_048_576);
		},
	);

	test("counts system prompt, active and retired tool definitions, not just messages", () => {
		const tool = (description: string) => ({ name: "t", description, parameters: {} as never });
		const context: Context = {
			systemPrompt: ["s".repeat(200_000 * 4)],
			tools: [tool("d".repeat(100_000 * 4))],
			// Anthropic replays retired definitions on the wire.
			inactiveTools: [tool("r".repeat(100_000 * 4))],
			messages: promptOf(300_000).messages,
		};
		const cap = fitOutputTokensToContextWindow(deepseek, context, undefined, tokenizer).maxTokens ?? 0;
		expect(cap).toBeLessThanOrEqual(1_000_000 - 700_000);
	});

	test("keeps an OpenRouter default cap omitted, but still fits an explicit one", () => {
		// The transport omits OpenRouter catalog defaults so upstreams self-cap;
		// a fitted default would become an explicit, upstream-filtering cap.
		const openrouter = { ...deepseek, compat: { isOpenRouterHost: true, alwaysSendMaxTokens: false } } as never;
		expect(
			fitOutputTokensToContextWindow(openrouter, promptOf(800_000), undefined, tokenizer).maxTokens,
		).toBeUndefined();
		expect(fitOutputTokensToContextWindow(openrouter, promptOf(800_000), 200_000, tokenizer).maxTokens).toBe(
			120_000 - SLACK,
		);
		const alwaysSends = { ...deepseek, compat: { isOpenRouterHost: true, alwaysSendMaxTokens: true } } as never;
		expect(fitOutputTokensToContextWindow(alwaysSends, promptOf(800_000), undefined, tokenizer).maxTokens).toBe(
			120_000 - SLACK,
		);
	});

	test("sizes the prompt from the provider's last report plus only the unreported tail", () => {
		// Local counting of the reported prefix would read 900k and floor the cap
		// (the Opus 1024-token `length` loop); the provider measured it at 500k.
		const context: Context = { messages: [userOf(900_000, 1), reported(500_000, 2), userOf(200_000, 3)] };
		expect(fitOutputTokensToContextWindow(deepseek, context, undefined, tokenizer).maxTokens).toBe(
			1_000_000 - (500_000 + 220_000) - SLACK,
		);
	});

	test("counts the whole prompt when the last report bills tokens but measured no context", () => {
		// An Antigravity CLI step parked before agy reported context occupancy still carries a
		// cancelled prompt's billed totals; its explicit zero occupancy must not anchor the 950k prefix.
		const billed = reported(4_349, 2);
		const parked: AssistantMessage = {
			...billed,
			stopReason: "toolUse",
			usage: { ...billed.usage, contextTokens: 0 },
		};
		const result: Message = {
			role: "toolResult",
			toolCallId: "t1",
			toolName: "read",
			content: [{ type: "text", text: "A" }],
			isError: false,
			timestamp: 3,
		};
		const context: Context = { messages: [userOf(950_000, 1), parked, result] };
		expect(fitOutputTokensToContextWindow(deepseek, context, undefined, tokenizer).maxTokens).toBe(
			MIN_FITTED_OUTPUT_TOKENS,
		);
	});

	test("ignores reports made before a history rewrite", () => {
		// Compaction committed at 10 replaced the 950k prefix the kept turn (5)
		// measured. A natively replayed summary predates its thinking marker
		// before that tail; the tail's usage is stale either way.
		for (const historyRewriteAt of [10, 4]) {
			const summary: Message = { role: "user", content: "summary", historyRewriteAt, timestamp: 10 };
			const stale: Context = { messages: [summary, reported(950_000, 5), userOf(1_000, 11)] };
			expect(fitOutputTokensToContextWindow(deepseek, stale, undefined, tokenizer).maxTokens).toBeUndefined();
		}

		const summary: Message = { role: "user", content: "summary", historyRewriteAt: 4, timestamp: 10 };
		const fresh: Context = {
			messages: [summary, reported(950_000, 5), userOf(1_000, 11), reported(700_000, 12), userOf(1_000, 13)],
		};
		expect(fitOutputTokensToContextWindow(deepseek, fresh, undefined, tokenizer).maxTokens).toBe(
			1_000_000 - (700_000 + 1_100) - SLACK,
		);
	});

	test("leaves the cap alone on hosts that stop generation at the window", () => {
		// Claude 4.5+ on the Claude API ends at the window with
		// `model_context_window_exceeded` instead of a 400, so fitting only
		// takes output room away; older Claude still 400s and is fitted.
		const opus = getBundledModel("anthropic", "claude-opus-5-5");
		expect(fitOutputTokensToContextWindow(opus, promptOf(990_000), undefined, tokenizer).maxTokens).toBeUndefined();
		// Same model on an unverified host keeps the fit.
		const bedrockOpus = getBundledModel("amazon-bedrock", "global.anthropic.claude-opus-5-5");
		expect(fitOutputTokensToContextWindow(bedrockOpus, promptOf(990_000), undefined, tokenizer).maxTokens).toBe(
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
		expect(fitOutputTokensToContextWindow(opus41, promptOf(199_000), undefined, tokenizer).maxTokens).toBe(
			MIN_FITTED_OUTPUT_TOKENS,
		);
	});

	test("leaves DeepSeek room for the 400 tokens its context check adds to completion", () => {
		// Logged deepseek-flash 400s on 2026-12-29: 387731 sent, 388131 counted in the
		// completion, 660774 prompt tokens — 329 past the 1,048,576-token window.
		const model: Model = { ...deepseek, contextWindow: 1_048_576, maxTokens: 393_216 };
		const context: Context = { messages: [reported(660_774, 1)] };
		const { maxTokens } = fitOutputTokensToContextWindow(model, context, undefined, tokenizer);
		expect(maxTokens).toBeLessThanOrEqual(1_048_576 - 660_774 - 400);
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
		expect(fitOutputTokensToContextWindow(model, { messages }, 32_000, new Tokenizer(model)).maxTokens).toBe(
			40_000 - (prompt + Math.ceil(prompt / 10) + 3 * MESSAGE_FRAMING_TOKENS) - OUTPUT_FIT_HEADWAY_TOKENS,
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
		const { maxTokens: cap } = fitOutputTokensToContextWindow(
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
		expect(
			fitOutputTokensToContextWindow({ ...deepseek, contextWindow: 300_000 }, context, 32_000, tokenizer).maxTokens,
		).toBe(32_000);
	});
});

describe("countContextOverrun", () => {
	const tokenizer = new Tokenizer();
	const minimumRequest = OUTPUT_FIT_HEADWAY_TOKENS + MIN_FITTED_OUTPUT_TOKENS;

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
