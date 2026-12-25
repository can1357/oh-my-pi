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
import { makePreparation, sonnet, spyComplete, textReply, userMessage } from "./helpers/tagent2";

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

/** Join only the input spans, excluding the carried summaries and instructions. */
function conversationOf(windows: string[]): string {
	return windows.map(text => text.split("<conversation>\n")[1].split("\n</conversation>")[0]).join("");
}

/** Limit by prompt characters or, with a reader, prompt plus reserved output tokens. */
function spyProviderCap(
	cap: number | ((accepted: number) => number),
	answer: (window: number) => string,
	reader?: Model,
) {
	const tokenizer = reader && new Tokenizer(reader);
	const accepted: string[] = [];
	const rejected: number[] = [];
	vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context, options) => {
		const prompt = promptOf(context);
		const limit = typeof cap === "number" ? cap : cap(accepted.length);
		const size = tokenizer
			? tokenizer.countTokens([...(context.systemPrompt ?? []), prompt], "strict") + (options?.maxTokens ?? 0)
			: prompt.length;
		if (size > limit) {
			rejected.push(size);
			throw new Error(`400 prompt is too long: ${size} tokens > ${limit} maximum`);
		}
		accepted.push(prompt);
		return textReply(answer(accepted.length));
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

	test.each([6_092, 7_000])("updates a %i-token summary in a single request on a 24k model", async size => {
		// With the default output reservation the old planner had one token
		// left for new text in the first case and a negative budget in the second.
		const contextWindow = 24_000;
		const reader = model(contextWindow);
		const tokenizer = new Tokenizer(reader);
		const previous = " y".repeat(size);
		const update = `${" x".repeat(64)} END`;
		const spy = spyComplete(textReply(previous));
		await generateSummary([userMessage(update)], reader, 16_384, "key", undefined, undefined, previous);
		expect(spy).toHaveBeenCalledTimes(1);
		const [, context, options] = spy.mock.calls[0];
		const prompt = promptOf(context);
		expect(prompt).toContain(previous);
		expect(conversationOf([prompt])).toContain(update);
		const input = tokenizer.countTokens([...(context.systemPrompt ?? []), prompt], "strict");
		expect(input + (options?.maxTokens ?? 0)).toBeLessThanOrEqual(contextWindow);
	});

	test.each([8_192, 400_000])("folds a previous summary above the server's 8k limit (catalog %i)", async window => {
		const previous = `ORIGINAL${" item".repeat(10_000)} KEEP THIS`;
		const update = "Now edit the file.";
		const reader = model(window);
		const { accepted } = spyProviderCap(8_192, () => "still needed", reader);
		await compact(
			makePreparation({ previousSummary: previous, messagesToSummarize: [userMessage(update)] }),
			reader,
			"key",
		);
		const windows = accepted.slice(0, -1);
		const replayed = conversationOf(windows);
		expect(replayed).toContain(previous);
		expect(replayed.indexOf(update)).toBeGreaterThan(replayed.indexOf("KEEP THIS"));
		expect(windows.at(-1)).toContain("<previous-summary>\nstill needed\n</previous-summary>");
	});

	test("carries an accepted summary larger than the input span learned from an overflow", async () => {
		const reader = model(400_000);
		const request = `BEGIN${" step".repeat(10_000)} END`;
		const carried = " result".repeat(6_000);
		const { accepted } = spyProviderCap(16_500, index => (index === 1 ? carried : "updated"), reader);
		const summary = await generateSummary(
			[userMessage(request)],
			reader,
			16_384,
			"key",
			undefined,
			undefined,
			undefined,
			{ summaryMaxTokens: 8192 },
		);
		expect(accepted[1]).toContain(carried);
		expect(conversationOf(accepted)).toContain(request);
		expect(summary).toBe("updated");
	});

	test("a smaller replica can read a large intermediate summary and resume the unfinished message", async () => {
		const reader = model(40_000);
		const request = `BEGIN${" work".repeat(26_000)} END`;
		const carried = " result".repeat(7_000);
		const { accepted, rejected } = spyProviderCap(
			count => (count === 0 ? 40_000 : 8_192),
			index => (index === 1 ? carried : "updated"),
			reader,
		);
		const summary = await generateSummary(
			[userMessage(request)],
			reader,
			16_384,
			"key",
			undefined,
			undefined,
			undefined,
			{
				summaryMaxTokens: 8_192,
			},
		);
		expect(rejected.length).toBeGreaterThan(0);
		const spans = accepted.map(prompt => conversationOf([prompt]));
		expect(spans.join("")).toContain(carried);
		expect(spans.filter(span => !span.includes(" result")).join("")).toContain(request);
		expect(summary).toBe("updated");
	});

	test("preserves blank lines at fragment boundaries and the end of a pasted file", async () => {
		const request = `BEGIN\n${" line\n\n".repeat(18_000)}END\n`;
		const spy = spyComplete();
		await generateSummary([userMessage(request)], model(40_000), 16_384, "key");
		const windows = promptsOf(spy);
		expect(windows.length).toBeGreaterThan(1);
		expect(conversationOf(windows).endsWith(request)).toBe(true);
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

	test("a split-turn overflow reaches the fallback after one complete prefix request", async () => {
		const first = "BEGIN PREFIX";
		const last = "END PREFIX";
		const prefix = [userMessage(first + " work".repeat(45_000) + last)];
		const spy = vi
			.spyOn(ai, "completeSimple")
			.mockRejectedValue(new Error("400 prompt is too long: 45000 tokens > 40000 maximum"));
		const run = compact(
			makePreparation({ isSplitTurn: true, messagesToSummarize: [], turnPrefixMessages: prefix }),
			model(40_000),
			"test-key",
		);
		await expect(run).rejects.toThrow("prompt is too long");
		const prompts = promptsOf(spy);
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain(first);
		expect(prompts[0]).toContain(last);
	});

	test("keeps the end of an oversized user request when the next turn is retained", async () => {
		const request = `BEGIN${" work".repeat(26_000)}\nDo not publish the changes.`;
		const entries: SessionEntry[] = [userMessage(request), textReply("Done"), userMessage(" next".repeat(700))].map(
			(message, i) => ({
				type: "message",
				id: `m${i}`,
				parentId: i === 0 ? null : `m${i - 1}`,
				timestamp: new Date(i).toISOString(),
				message,
			}),
		);
		const reader = model(40_000);
		const preparation = prepareCompaction(
			entries,
			{ ...DEFAULT_COMPACTION_SETTINGS, remoteEnabled: false, keepRecentTokens: 512 },
			reader,
		);
		if (!preparation || preparation.isSplitTurn) throw new Error("Expected a cut between turns");
		const spy = spyComplete();
		await compact(preparation, reader, "test-key");
		const windows = promptsOf(spy).slice(0, -1);
		expect(conversationOf(windows)).toContain(request);
	});

	test("replans a rejected history window without losing or repeating any part of a message", async () => {
		const request = `BEGIN${"🌲".repeat(9_000)}\n保留目录\n${"🐝".repeat(9_000)} END`;
		const reader = model(400_000);
		const tokenizer = new Tokenizer(reader);
		const accepted: string[] = [];
		const rejected: number[] = [];
		const result = await compact(
			makePreparation(
				{ messagesToSummarize: [userMessage(request)] },
				{
					remoteEnabled: true,
					remoteEndpoint: "https://compact.example.test/v1/chat/completions",
					summaryMaxTokens: 8192,
				},
			),
			reader,
			"key",
			"Keep the decision",
			undefined,
			{
				fetch: async (_url, init) => {
					const body: { messages: { content: string }[]; max_tokens: number } = JSON.parse(String(init?.body));
					const text = body.messages[1].content;
					// The remote endpoint serves smaller contexts than the catalog,
					// and routes the continuation to an even smaller replica.
					const tokens = tokenizer.countTokens(
						body.messages.map(message => message.content),
						"strict",
					);
					if (tokens + body.max_tokens > (accepted.length ? 8_192 : 16_384)) {
						rejected.push(accepted.length);
						return Response.json({ error: { code: "context_length_exceeded" } }, { status: 400 });
					}
					if (body.max_tokens > 512) accepted.push(text);
					return Response.json({ choices: [{ message: { content: `window ${accepted.length}` } }] });
				},
			},
		);
		expect(rejected).toContain(0);
		expect(rejected).toContain(1);
		expect(conversationOf(accepted)).toContain(request);
		for (const [i, window] of accepted.entries()) {
			expect(window.isWellFormed()).toBe(true);
			expect(window).toContain("Keep the decision");
			if (i > 0) expect(window).toContain(`<previous-summary>\nwindow ${i}\n</previous-summary>`);
		}
		expect(result.summary).toContain(`window ${accepted.length}`);
	});

	test("stops retrying a context overflow when no feasible request remains", async () => {
		const outputs: number[] = [];
		const run = generateSummary(
			[userMessage("a short question")],
			model(400_000),
			16_384,
			"key",
			undefined,
			undefined,
			undefined,
			{
				completeImpl: async (_model, _context, options) => {
					const budget = options?.maxTokens ?? 0;
					if (budget >= (outputs.at(-1) ?? Infinity)) throw new Error("retried without reducing the request");
					outputs.push(budget);
					throw new Error("400 prompt is too long: 2000 tokens > 1000 maximum");
				},
			},
		);
		await expect(run).rejects.toThrow("prompt is too long");
		expect(outputs.at(-1)).toBeLessThan(outputs[0]);
	});

	test("leaves input room when the default reserve is larger than the summarizer's window", async () => {
		const contextWindow = 8192;
		const reader = model(contextWindow);
		const tokenizer = new Tokenizer(reader);
		const spy = spyComplete();
		const input = " step".repeat(8_000);
		await compact(makePreparation({ messagesToSummarize: [userMessage(input)] }), reader, "key");
		const windows = promptsOf(spy).slice(0, -1);
		expect(conversationOf(windows)).toContain(input);
		for (const [, context, options] of spy.mock.calls) {
			const tokens = tokenizer.countTokens([...(context.systemPrompt ?? []), promptOf(context)], "strict");
			expect(tokens + (options?.maxTokens ?? 0)).toBeLessThanOrEqual(contextWindow);
		}
	});

	test("keeps the window floor inside a small model's context", async () => {
		// A 16k input floor would keep every retry above this endpoint's limit.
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
