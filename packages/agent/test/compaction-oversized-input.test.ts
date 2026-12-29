import { afterEach, describe, expect, test, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	canReplayRemoteCompactionFrom,
	DEFAULT_COMPACTION_SETTINGS,
	findReadableCompactionIndex,
	generateSummary,
	prepareCompaction,
	type SessionEntry,
} from "@oh-my-pi/pi-agent-core/compaction";
import { Tokenizer } from "@oh-my-pi/pi-agent-core/tokenizer";
import type { Context, Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { sonnet, spyComplete, textReply } from "./helpers/tagent2";

const model = (contextWindow: number): Model => ({ ...sonnet(), contextWindow });

/** ~4 chars per cl100k token, so each turn is roughly `tokens` tokens of input. */
function turn(index: number, tokens: number): AgentMessage[] {
	return [
		{ role: "user", content: `turn ${index} ${"work ".repeat(tokens / 2)}`, timestamp: index },
		textReply(`did ${index}`),
	];
}

const turns = (count: number) => Array.from({ length: count }, (_, i) => turn(i, 4_000)).flat();

function promptOf(context: Context): string {
	const content = context.messages[0].content;
	if (typeof content === "string" || content[0].type !== "text") throw new Error("Expected a text prompt");
	return content[0].text;
}

const promptsOf = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map(call => promptOf(call[1] as Context));

/** Rejects prompts longer than `capChars` as a provider overflow; accepted prompts get `answer()`. */
function spyProviderCap(capChars: number, answer: () => string) {
	const accepted: string[] = [];
	const rejected: number[] = [];
	vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
		const prompt = promptOf(context);
		if (prompt.length > capChars) {
			rejected.push(prompt.length);
			throw new Error(`400 prompt is too long: ${prompt.length} tokens > ${capChars} maximum`);
		}
		accepted.push(prompt);
		return textReply(answer());
	});
	return { accepted, rejected };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("summarization input budget", () => {
	test("summarizes a fitting conversation in one call, carrying a caller-supplied previous summary", async () => {
		const spy = spyComplete();
		const summary = await generateSummary(turn(1, 200), model(200_000), 16_384, "k", undefined, undefined, "earlier");
		expect(summary).toBe("summary");
		const prompts = promptsOf(spy);
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("<previous-summary>\nearlier\n</previous-summary>");
	});

	test("preserves a whole message that fits beside a large output allowance", async () => {
		const spy = spyComplete();
		const text = `BEGIN HISTORY${" work".repeat(30_000)} END OF HISTORY`;
		await generateSummary(
			[{ role: "user", content: text, timestamp: 1 }],
			{ ...model(128_000), maxTokens: 64_000 },
			16_384,
			"test-key",
			undefined,
			undefined,
			undefined,
			{ summaryMaxTokens: 50_000 },
		);
		const prompts = promptsOf(spy);
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain(text);
	});

	test("packs each window for the actual summary returned by the previous request", async () => {
		const text = " work".repeat(2_000);
		const size = new Tokenizer(model(40_000)).countTokens(text, "strict");
		const output = size * 2;
		const messages: AgentMessage[] = Array.from({ length: 5 }, (_, i) => ({
			role: "user",
			content: `segment-${i}${text}`,
			timestamp: i,
		}));
		const spy = spyComplete(textReply("short")).mockResolvedValueOnce(textReply(text));
		await generateSummary(
			messages,
			model(Math.ceil((output + size * 2.5) / 0.8)),
			16_384,
			"key",
			undefined,
			undefined,
			undefined,
			{
				summaryMaxTokens: output,
			},
		);
		expect(promptsOf(spy).map(prompt => prompt.match(/segment-\d/g))).toEqual([
			["segment-0", "segment-1"],
			["segment-2"],
			["segment-3", "segment-4"],
		]);
	});

	test("folds a conversation larger than the summarizer window across calls", async () => {
		let call = 0;
		const spy = vi.spyOn(ai, "completeSimple").mockImplementation(async () => textReply(`summary ${++call}`));
		// The conversation plus the requested output exceeds the discounted 40k window.
		const summary = await generateSummary(turns(12), model(40_000), 16_384, "test-key");

		const prompts = promptsOf(spy);
		expect(prompts.length).toBeGreaterThan(1);
		expect(summary).toBe(`summary ${prompts.length}`);
		// Every window fits, and each after the first carries the summary of the ones before it.
		for (const prompt of prompts) expect(prompt.length).toBeLessThan(40_000 * 4);
		expect(prompts[0]).not.toContain("<previous-summary>");
		expect(prompts[1]).toContain("<previous-summary>\nsummary 1\n</previous-summary>");
		// The fold covers the whole span.
		expect(prompts[0]).toContain("turn 0");
		expect(prompts.at(-1)).toContain("turn 11");
	});

	test("stops at a blank history window instead of continuing without the earlier summary", async () => {
		const spy = spyComplete(textReply("Later summary."))
			.mockResolvedValueOnce(textReply("First summary."))
			.mockResolvedValueOnce(textReply(" \n"));
		await expect(generateSummary(turns(30), model(40_000), 16_384, "key")).rejects.toThrow(/empty summary/i);
		expect(spy).toHaveBeenCalledTimes(2);
	});

	test("shrinks windows when the provider rejects a prompt the catalog said would fit", async () => {
		// The catalog's window can exceed what the credential gets (beta-gated 1M windows):
		// the rejection is the only authority, so the fold halves the window instead of failing.
		let call = 0;
		const { accepted, rejected } = spyProviderCap(160_000, () => `summary ${++call}`);
		const summary = await generateSummary(turns(60), model(400_000), 16_384, "test-key");

		expect(rejected.length).toBeGreaterThan(0);
		expect(rejected.length).toBeLessThan(4);
		expect(summary).toBe(`summary ${call}`);
		expect(accepted[0]).toContain("turn 0");
		expect(accepted.at(-1)).toContain("turn 59");
	});

	test("retries a rejected pair without dropping a message larger than the halved budget", async () => {
		// Each " work" is one token here. The 170k pair exceeds the provider's
		// 160k limit, but both messages fit alone, including the 110k second one.
		const first = `FIRST${" work".repeat(60_000)} END FIRST`;
		const second = `SECOND${" work".repeat(110_000)} END SECOND`;
		const messages: AgentMessage[] = [
			{ role: "user", content: first, timestamp: 1 },
			{ role: "user", content: second, timestamp: 2 },
		];
		let call = 0;
		const { accepted, rejected } = spyProviderCap(160_000 * 5, () => `summary ${++call}`);

		const summary = await generateSummary(messages, model(1_000_000), 16_384, "test-key");

		expect(rejected).toHaveLength(1);
		expect(accepted).toHaveLength(2);
		expect(accepted[0].includes(first)).toBe(true);
		expect(accepted[1].includes(second)).toBe(true);
		expect(accepted[1]).toContain("<previous-summary>\nsummary 1\n</previous-summary>");
		expect(summary).toBe("summary 2");
	});

	test("keeps the window floor inside a small model's context", async () => {
		// An absolute 16,384-token floor plus reserves would exceed a 40k window outright; the floor
		// scales with the window, so a small-context model still folds.
		const { accepted } = spyProviderCap(26_000, () => "summary");
		expect(await generateSummary(turns(12), model(40_000), 16_384, "test-key")).toBe("summary");
		expect(accepted.length).toBeGreaterThan(1);
		expect(accepted[0]).toContain("turn 0");
		expect(accepted.at(-1)).toContain("turn 11");
	});

	test("shrinks windows when the provider flags overflow in a resolved error message", async () => {
		const rejected: number[] = [];
		let call = 0;
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
			const prompt = promptOf(context);
			if (prompt.length > 160_000) {
				rejected.push(prompt.length);
				return {
					...textReply("", "error"),
					errorMessage: `Antigravity CLI conversation replay is ${prompt.length} bytes, above the 150000-byte limit. Compact the conversation or start a new session; the prompt was not sent.`,
					errorId: AIError.create(AIError.Flag.ContextOverflow),
				};
			}
			return textReply(`summary ${++call}`);
		});

		const summary = await generateSummary(turns(60), model(400_000), 16_384, "test-key");

		expect(rejected.length).toBeGreaterThan(0);
		expect(summary).toBe(`summary ${call}`);
	});

	test.each([
		["the catalog window rules out", 40_000, 0],
		["the provider rejects", 400_000, 1],
	])("fails rather than cutting a message %s", async (_, contextWindow, requests) => {
		const { accepted, rejected } = spyProviderCap(160_000, () => "summary");
		const paste: AgentMessage = { role: "user", content: `${"work ".repeat(60_000)}END OF PASTE`, timestamp: 1 };
		const error = await generateSummary([paste], model(contextWindow), 16_384, "test-key").catch(error => error);

		// Auto-compaction reads this flag to move on to a larger model or the next method instead of retrying.
		expect(AIError.is(AIError.classify(error), AIError.Flag.ContextOverflow)).toBe(true);
		expect(rejected).toHaveLength(requests);
		expect(accepted).toEqual([]);
	});

	test.each([
		["only the planning margin would exclude it", model(200_000), 150_000],
		["the output allowance leaves the window no room", model(16_000), 1_500],
		// Gemini 4 budgets are checked in bytes, several times the token count.
		[
			"only its byte count exceeds the budget",
			{ ...getBundledModel("google", "gemini-4-neon"), contextWindow: 40_000 },
			10_000,
		],
	])("sends a message whole when %s", async (_, summarizer, words) => {
		const spy = spyComplete();
		const text = `${"work ".repeat(words)}END OF MESSAGE`;
		await generateSummary([{ role: "user", content: text, timestamp: 1 }], summarizer, 16_384, "test-key");
		expect(promptsOf(spy)[0].includes(text)).toBe(true);
	});

	test("propagates a non-overflow failure instead of shrinking", async () => {
		const spy = vi.spyOn(ai, "completeSimple").mockRejectedValue(new Error("provider exploded"));
		await expect(generateSummary(turns(12), model(40_000), 16_384, "test-key")).rejects.toThrow("provider exploded");
		expect(spy).toHaveBeenCalledTimes(1);
	});
});

function compactionEntry(id: string, preserveData?: Record<string, unknown>): SessionEntry {
	return {
		type: "compaction",
		id,
		parentId: null,
		timestamp: new Date().toISOString(),
		summary: "summary",
		firstKeptEntryId: `${id}-kept`,
		tokensBefore: 1,
		preserveData,
	};
}

const codex = getBundledModel("openai-codex", "gpt-5.6-sol");
const openai = getBundledModel("openai", "gpt-5.4");
const claude = sonnet();

describe("readable compaction boundary", () => {
	const local = compactionEntry("local");
	const remote = compactionEntry("remote", {
		openaiRemoteCompaction: { provider: "openai-codex", replacementHistory: [] },
	});
	const entries = [local, remote];

	test("skips a provider-native compaction only another provider cannot replay", () => {
		expect(findReadableCompactionIndex(entries, DEFAULT_COMPACTION_SETTINGS, claude)).toBe(0);
		expect(findReadableCompactionIndex(entries, DEFAULT_COMPACTION_SETTINGS, codex)).toBe(1);
		// Without an active model the newest entry is the boundary.
		expect(findReadableCompactionIndex(entries, DEFAULT_COMPACTION_SETTINGS)).toBe(1);
	});

	test("re-expands a trailing compaction the active model cannot replay", () => {
		const messages: SessionEntry[] = turns(30).map((message, i) => ({
			type: "message",
			id: `m${i}`,
			parentId: i === 0 ? null : `m${i - 1}`,
			timestamp: new Date(i).toISOString(),
			message,
		}));
		const trailing = [...messages, { ...remote, firstKeptEntryId: "m58", parentId: "m59" }];
		// The provider that wrote it reads it: nothing is left to compact.
		expect(prepareCompaction(trailing, DEFAULT_COMPACTION_SETTINGS, codex)).toBeUndefined();
		// Any other provider reads only its placeholder, so the history behind it is still live.
		const preparation = prepareCompaction(trailing, DEFAULT_COMPACTION_SETTINGS, claude);
		expect(preparation?.previousSummary).toBeUndefined();
		expect(preparation?.messagesToSummarize.length).toBeGreaterThan(0);
	});
});

test("canReplayRemoteCompactionFrom", () => {
	// An OpenAI lane's payload replays only on the same provider.
	expect(canReplayRemoteCompactionFrom(codex, codex)).toBe(true);
	expect(canReplayRemoteCompactionFrom(codex, openai)).toBe(false);
	expect(canReplayRemoteCompactionFrom(codex, claude)).toBe(false);
	// The Anthropic lane leaves a summary any model reads.
	expect(canReplayRemoteCompactionFrom(claude, codex)).toBe(true);
	// A Chat Completions model compacting through a Responses override writes a provider-bound
	// payload its own Completions encoder cannot replay either.
	const completions: Model = { ...openai, api: "openai-completions", remoteCompaction: { api: "openai-responses" } };
	expect(canReplayRemoteCompactionFrom(completions, claude)).toBe(false);
	expect(canReplayRemoteCompactionFrom(completions, completions)).toBe(false);
});
