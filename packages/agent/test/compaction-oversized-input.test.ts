import { afterEach, describe, expect, test, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	canReplayRemoteCompactionFrom,
	compact,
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
import { createAssistantMessage } from "./helpers";
import { makePreparation, sonnet, spyComplete, textReply, userMessage } from "./helpers/tagent2";
import { toolResult } from "./helpers/uagent2";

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

	test("propagates a non-overflow failure instead of shrinking", async () => {
		const spy = vi.spyOn(ai, "completeSimple").mockRejectedValue(new Error("provider exploded"));
		await expect(generateSummary(turns(12), model(40_000), 16_384, "test-key")).rejects.toThrow("provider exploded");
		expect(spy).toHaveBeenCalledTimes(1);
	});
});

describe("split-turn prefix windows", () => {
	const progress = Array.from({ length: 20 }, (_, i) => `module-${i}`);
	const prefix = makePreparation({
		isSplitTurn: true,
		messagesToSummarize: [],
		turnPrefixMessages: [
			userMessage("Review these modules"),
			...progress.map(id => textReply(id + " work".repeat(2_400))),
		],
	});

	test.each([
		{ window: 40_000, capChars: 170_000, rejectedFirst: false },
		// The service accepts less than the usual history retry floor.
		{ window: 400_000, capChars: 45_000, rejectedFirst: true },
	])(
		"preserves each result once when a $window-token reader compacts a long turn",
		async ({ window, capChars, rejectedFirst }) => {
			let call = 0;
			const { accepted, rejected } = spyProviderCap(capChars, () => `progress ${++call}`);
			const result = await compact(prefix, model(window), "key");
			expect(rejected.length > 0).toBe(rejectedFirst);
			// The final call produces only the short display summary.
			const windows = accepted.slice(0, -1);
			expect(windows.length).toBeGreaterThan(1);
			expect(windows[0]).toContain("Review these modules");
			expect(windows.flatMap(text => text.match(/module-\d+/g) ?? [])).toEqual(progress);
			for (const [index, text] of windows.entries()) {
				if (index > 0) expect(text).toContain(`<previous-summary>\nprogress ${index}\n</previous-summary>`);
			}
			expect(result.summary).toContain(`progress ${windows.length}`);
		},
	);

	test("keeps the original request and an early decision in the saved prefix after later windows", async () => {
		const request = "Review the import path";
		const decision = "Keep the CSV delimiter";
		const latest = "Parser tests passed";
		const windows: string[][] = [];
		const turnPrefixMessages = [
			userMessage(request),
			textReply(decision + " work".repeat(13_000)),
			textReply(latest + " work".repeat(13_000)),
		];
		const result = await compact({ ...prefix, turnPrefixMessages }, model(40_000), "key", undefined, undefined, {
			completeImpl: async (_model, context) => {
				// This reader uses prior facts only when the instructions reference the carried block.
				const [input, instructions] = promptOf(context).split("\n</previous-summary>\n");
				const [conversation, prior] = input.split("<previous-summary>\n");
				const facts = [request, decision, latest].filter(fact => conversation.includes(fact));
				if (facts.length) windows.push([...facts]);
				if (prior && instructions?.includes("<previous-summary>")) facts.unshift(prior);
				return textReply(facts.join("\n") || "Display summary");
			},
		});
		expect(windows).toEqual([[request, decision], [latest]]);
		expect(result.summary).toContain(request);
		expect(result.summary).toContain(decision);
		expect(result.summary).toContain(latest);
	});

	test("omits a discarded tool call even when its result would fall in a later window", async () => {
		const turnPrefixMessages = [
			userMessage("Start review" + " work".repeat(13_000)),
			createAssistantMessage([
				{
					type: "toolCall",
					id: "drop",
					name: "search",
					arguments: { query: "discard-me" + " work".repeat(24_000) },
				},
				{ type: "toolCall", id: "keep", name: "search", arguments: { query: "keep-me" } },
			]),
			toolResult("search", "discarded output", { toolCallId: "drop", useless: true }),
			toolResult("search", "search failed", { toolCallId: "keep", useless: true, isError: true }),
			textReply("Completed review" + " work".repeat(13_000)),
		];
		const spy = spyComplete();
		await compact({ ...prefix, turnPrefixMessages }, model(40_000), "key");
		const sent = promptsOf(spy).slice(0, -1).join("\n");
		expect(sent).not.toContain("discard-me");
		expect(sent).not.toContain("discarded output");
		expect(sent).toContain("keep-me");
		expect(sent).toContain("search failed");
	});

	test("leaves room for input when the default reserve exceeds the prefix reader's context", async () => {
		const contextWindow = 8_192;
		const reader = model(contextWindow);
		const tokenizer = new Tokenizer(reader);
		const result = await compact(prefix, reader, "key", undefined, undefined, {
			completeImpl: async (_model, context, options) => {
				const input = tokenizer.countTokens(promptOf(context), "strict");
				if (input + (options.maxTokens ?? 0) > contextWindow) {
					throw new Error("Input and reserved output exceed the context window");
				}
				return textReply("Progress saved");
			},
		});
		expect(result.summary).toContain("Progress saved");
	});

	test("keeps a single oversized assistant message intact for fallback if no smaller window is possible", async () => {
		const big = "BEGIN RESULT" + " work".repeat(45_000) + " END RESULT";
		const spy = spyComplete()
			.mockResolvedValueOnce(textReply("first part"))
			.mockRejectedValueOnce(new Error("400 prompt is too long: 45000 tokens > 40000 maximum"));
		await expect(
			compact({ ...prefix, turnPrefixMessages: [userMessage("start"), textReply(big)] }, model(40_000), "key"),
		).rejects.toThrow("prompt is too long");
		const prompts = promptsOf(spy);
		expect(prompts).toHaveLength(2);
		expect(prompts[1]).toContain(big);
	});

	test("a blank intermediate prefix cannot erase earlier progress", async () => {
		const spy = spyComplete(textReply("  \n")).mockResolvedValueOnce(textReply("first part"));
		await expect(compact(prefix, model(40_000), "key")).rejects.toThrow(/empty summary/i);
		expect(spy).toHaveBeenCalledTimes(2);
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
