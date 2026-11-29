import { describe, expect, test } from "bun:test";
import { type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	type BranchSummaryEntry,
	type CacheLookbackConfig,
	type CompactionEntry,
	type ConvertToLlm,
	type CustomMessageEntry,
	DEFAULT_PRUNE_CONFIG,
	defaultConvertToLlm,
	type PruneResult,
	type PruneConfig,
	pruneSupersededToolResults,
	pruneToolOutputs,
	readToolSupersedeKey,
	SUPERSEDED_NOTICE,
	type SessionEntry,
	type SessionMessageEntry,
	type SupersedeCompleteFn,
	type SupersedePruneConfig,
	USELESS_NOTICE,
} from "@oh-my-pi/pi-agent-core/compaction";
import { PrefixToolCallCache, type ProtectedToolContext } from "@oh-my-pi/pi-agent-core/compaction/tool-protection";
import type { AssistantMessage, ImageContent, Message, TextContent, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { convertAnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { createAssistantMessage } from "./helpers";

const tokenizer = new Tokenizer();
const T0 = Date.UTC(2026, 5, 10, 12, 0, 0);
const MIN = 60_000;
const FILE_CONTENT = "export function alpha() { return 1; }\n".repeat(50);
// Comfortably above any small suffixTokenLimit used below.
const BIG_TEXT = "const value = computeSomething(12345);\n".repeat(500);
// Large enough to clear the size guard (blanking must save tokens over the notice).
const NO_MATCH_TEXT = "No matches found in any of the scanned files.\n".repeat(10);
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6ZQAAAABJRU5ErkJggg==";
const TRUNCATED = /^\[Output truncated - \d+ tokens\]$/;
const S = SUPERSEDED_NOTICE;
const F = FILE_CONTENT;

let idCounter = 0;
const nextId = () => `entry-${idCounter++}`;

const messageEntry = (message: AgentMessage, timestamp: number): SessionMessageEntry => ({
	type: "message",
	id: nextId(),
	parentId: null,
	timestamp: new Date(timestamp).toISOString(),
	message,
});

const assistantEntry = (content: AssistantMessage["content"], timestamp: number) =>
	messageEntry({ ...createAssistantMessage(content), timestamp }, timestamp);

const toolResult = (toolName: string, toolCallId: string, text: string, timestamp: number): ToolResultMessage => ({
	role: "toolResult",
	toolCallId,
	toolName,
	content: [{ type: "text", text }],
	isError: false,
	timestamp,
});

/** Assistant toolCall entry + paired toolResult entry. */
function callPair(
	toolName: string,
	args: Record<string, unknown>,
	text: string,
	timestamp: number,
	extra: Partial<ToolResultMessage> = {},
): [SessionMessageEntry, SessionMessageEntry] {
	const callId = `call-${idCounter++}`;
	return [
		assistantEntry([{ type: "toolCall", id: callId, name: toolName, arguments: args }], timestamp),
		messageEntry({ ...toolResult(toolName, callId, text, timestamp), ...extra }, timestamp),
	];
}

const readPair = (path: string, timestamp: number, text = FILE_CONTENT, extra: Partial<ToolResultMessage> = {}) =>
	callPair("read", { path }, text, timestamp, extra);
/** Read pair whose result {@link testComplete} reports as incomplete (a summary, page, or notice). */
const partialPair = (path: string, timestamp: number) =>
	readPair(path, timestamp, FILE_CONTENT, { details: { complete: false } });
/** Search pair flagged contextually useless. */
const uselessPair = (text: string, timestamp: number, extra: Partial<ToolResultMessage> = {}) =>
	callPair("search", { pattern: "zzz" }, text, timestamp, { useless: true, ...extra });
const textEntry = (text: string, timestamp: number) => assistantEntry([{ type: "text", text }], timestamp);

/** Read pairs of `paths`, one second apart from T0. */
function reads(...paths: string[]): { entries: SessionEntry[]; results: SessionMessageEntry[] } {
	const pairs = paths.map((path, i) => readPair(path, T0 + i * 1_000));
	return { entries: pairs.flat(), results: pairs.map(([, result]) => result) };
}

const resultMessage = (entry: SessionEntry) => (entry as SessionMessageEntry).message as ToolResultMessage;
const resultText = (entry: SessionEntry) => (resultMessage(entry).content[0] as TextContent).text;
const texts = (results: SessionEntry[]) => results.map(resultText);

/** Test completeness: incomplete only when marked by {@link partialPair}. */
const testComplete: SupersedeCompleteFn = message =>
	(message.details as { complete?: boolean } | undefined)?.complete !== false;

/** Per-turn supersede pass keyed by read path. */
const stalePass = (entries: SessionEntry[], over: Partial<SupersedePruneConfig> = {}) =>
	pruneSupersededToolResults(entries, tokenizer, {
		supersedeKey: readToolSupersedeKey,
		protectedTools: [],
		...over,
	});
/** Overflow prune pass; by default everything sits inside the age protect window. */
const overflowPass = (entries: SessionEntry[], over: Partial<PruneConfig> = {}) =>
	pruneToolOutputs(entries, tokenizer, { protectTokens: 1_000_000, minimumSavings: 0, protectedTools: [], ...over });

/** Supersede-only run with {@link testComplete}: the per-turn stale pass, or overflow pruning with age/size pruning disabled. */
const pruneWith = (mode: "stale" | "overflow", entries: SessionEntry[], now: number): PruneResult =>
	mode === "stale"
		? stalePass(entries, { supersedeComplete: testComplete, now })
		: overflowPass(entries, { supersedeKey: readToolSupersedeKey, supersedeComplete: testComplete });

describe("readToolSupersedeKey", () => {
	test.each<[string, string, Record<string, unknown>, string | undefined]>([
		["bare path", "read", { path: "src/foo.ts" }, "src/foo.ts"],
		["non-read tool", "bash", { path: "src/foo.ts" }, undefined],
		["non-string path", "read", { path: 42 }, undefined],
		["missing path", "read", {}, undefined],
		["internal scheme", "read", { path: "skill://react" }, undefined],
		["URL", "read", { path: "https://example.com/page" }, undefined],
		["line range", "read", { path: "src/foo.ts:50-200" }, "src/foo.ts\u000050-200"],
		["multi range", "read", { path: "src/foo.ts:5-16,960-973" }, "src/foo.ts\u00005-16,960-973"],
		["counted range", "read", { path: "src/foo.ts:50+150" }, "src/foo.ts\u000050+150"],
		["raw form", "read", { path: "src/foo.ts:raw" }, "src/foo.ts\u0001raw"],
		["conflicts form", "read", { path: "src/foo.ts:conflicts" }, "src/foo.ts\u0001conflicts"],
		["range + raw form", "read", { path: "src/foo.ts:2-4:raw" }, "src/foo.ts\u00012-4:raw"],
		["non-selector colon segment", "read", { path: "db.sqlite:users" }, "db.sqlite:users"],
		["selector after a non-selector segment", "read", { path: "db.sqlite:users:42" }, "db.sqlite:users\u000042"],
	])("%s", (_name, tool, args, expected) => {
		expect(readToolSupersedeKey(tool, args)).toBe(expected);
	});
});

describe("pruneSupersededToolResults — tail case", () => {
	test("(a) older identical-path read pruned with exact placeholder when suffix small", () => {
		const { entries, results } = reads("src/foo.ts", "src/foo.ts");
		const result = stalePass(entries, { now: T0 + 1_000 });

		expect(result.prunedCount).toBe(1);
		expect(result.tokensSaved).toBeGreaterThan(0);
		expect(SUPERSEDED_NOTICE).toBe("[Superseded by a newer read of this file]");
		expect(texts(results)).toEqual([S, F]);
		expect(resultMessage(results[0]!).prunedAt).toBeDefined();
		expect(resultMessage(results[1]!).prunedAt).toBeUndefined();
	});

	test.each<{ name: string; paths: number; over: Partial<SupersedePruneConfig>; idle: number; expected: string[] }>([
		{
			name: "suffix over the limit, no idle gap",
			paths: 2,
			over: { suffixTokenLimit: 200 },
			idle: 0,
			expected: [F, F],
		},
		{
			name: "idle gap below the flush threshold",
			paths: 2,
			over: { suffixTokenLimit: 0, idleFlushMs: 30 * MIN },
			idle: 29 * MIN,
			expected: [F, F],
		},
		// Suffix limit 0 would block every candidate; only the idle gap fires.
		{
			name: "(c) idle gap prunes all candidates regardless of suffix",
			paths: 4,
			over: { suffixTokenLimit: 0, idleFlushMs: 30 * MIN },
			idle: 30 * MIN,
			expected: [S, S, F, F],
		},
	])("$name", ({ paths, over, idle, expected }) => {
		const { entries, results } = reads(...["src/foo.ts", "src/bar.ts", "src/foo.ts", "src/bar.ts"].slice(0, paths));
		const bigAt = T0 + paths * 1_000;
		const result = stalePass([...entries, textEntry(BIG_TEXT, bigAt)], { ...over, now: bigAt + idle });
		expect(texts(results)).toEqual(expected);
		expect(result.prunedCount).toBe(expected.filter(text => text === S).length);
	});

	test("resolves a sent result's tool call that sits before the compaction boundary", () => {
		const { entries, results } = reads("src/foo.ts", "src/foo.ts");
		// Boundary between call1 and result1: call1 is only reachable via the prefix lookup.
		expect(stalePass(entries, { keepBoundaryId: results[0]!.id, now: T0 + 1_000 }).prunedCount).toBe(1);
		expect(texts(results)).toEqual([S, F]);
	});
});

describe("pruneSupersededToolResults — selectors", () => {
	test("(d) different range selectors do not supersede each other; a later selector-free read supersedes them", () => {
		const { entries, results } = reads("src/foo.ts:50-200", "src/foo.ts:10-20");
		expect(stalePass(entries, { now: T0 + 1_000 }).prunedCount).toBe(0);
		expect(texts(results)).toEqual([F, F]);

		// Identical selector strings DO supersede.
		const [callA2, resultA2] = readPair("src/foo.ts:50-200", T0 + 2_000);
		entries.push(callA2, resultA2);
		results.push(resultA2);
		expect(stalePass(entries, { now: T0 + 2_000 }).prunedCount).toBe(1);
		expect(texts(results)).toEqual([S, F, F]);

		// A later selector-free read supersedes every selector-carrying read of the base path.
		const [callFull, resultFull] = readPair("src/foo.ts", T0 + 3_000);
		entries.push(callFull, resultFull);
		results.push(resultFull);
		expect(stalePass(entries, { now: T0 + 3_000 }).prunedCount).toBe(2);
		expect(texts(results)).toEqual([S, S, S, F]);
	});

	test("a selector-carrying read does NOT supersede an earlier selector-free read", () => {
		const { entries, results } = reads("src/foo.ts", "src/foo.ts:50-200");
		expect(stalePass(entries, { now: T0 + 1_000 }).prunedCount).toBe(0);
		expect(texts(results)).toEqual([F, F]);
	});
});

for (const mode of ["stale", "overflow"] as const) {
	describe(`${mode} pruning — completeness`, () => {
		test.each([
			{
				name: "an incomplete bare read keeps an earlier range",
				older: "src/foo.ts:50-200",
				partial: true,
				pruned: 0,
			},
			{
				name: "a complete bare read replaces an earlier range",
				older: "src/foo.ts:50-200",
				partial: false,
				pruned: 1,
			},
			{ name: "a complete bare read keeps an earlier raw read", older: "src/foo.ts:raw", partial: false, pruned: 0 },
			{
				name: "an incomplete same-selector re-read replaces the older copy",
				older: "src/foo.ts:50-200",
				newer: "src/foo.ts:50-200",
				partial: true,
				pruned: 1,
			},
		])("$name", ({ older, newer = "src/foo.ts", partial, pruned }) => {
			const [call1, result1] = readPair(older, T0);
			const [call2, result2] = partial ? partialPair(newer, T0 + 1_000) : readPair(newer, T0 + 1_000);
			expect(pruneWith(mode, [call1, result1, call2, result2], T0 + 1_000).prunedCount).toBe(pruned);
			expect(texts([result1, result2])).toEqual([pruned ? S : F, F]);
		});

		test("a complete bare read replaced by a newer summary cannot erase an earlier range", () => {
			const pairs = [
				readPair("src/foo.ts:1-20", T0),
				readPair("src/foo.ts", T0 + 1_000),
				partialPair("src/foo.ts", T0 + 2_000),
			];
			expect(pruneWith(mode, pairs.flat(), T0 + 2_000).prunedCount).toBe(1);
			expect(texts(pairs.map(([, result]) => result))).toEqual([F, S, F]);
		});

		test("a newer error keeps an earlier success but replaces an earlier error", () => {
			const pairs = [
				readPair("src/foo.ts", T0),
				readPair("src/foo.ts", T0 + 1_000, "Error: EACCES", { isError: true }),
				readPair("src/foo.ts", T0 + 2_000, "Error: EACCES", { isError: true }),
			];
			expect(pruneWith(mode, pairs.flat(), T0 + 2_000).prunedCount).toBe(1);
			expect(texts(pairs.map(([, result]) => result)).slice(0, 2)).toEqual([F, S]);
		});

		test("an earlier failed range read is replaced by a later incomplete bare read", () => {
			const [call1, result1] = readPair("src/foo.ts:50-200", T0, "Error: ENOENT", { isError: true });
			const entries = [call1, result1, ...partialPair("src/foo.ts", T0 + 1_000)];
			expect(pruneWith(mode, entries, T0 + 1_000).prunedCount).toBe(1);
			expect(resultText(result1)).toBe(S);
		});
	});
}

describe("pruneSupersededToolResults — protection & latest", () => {
	test("(e) latest read never pruned, even with idle flush", () => {
		const { entries, results } = reads("src/foo.ts", "src/foo.ts", "src/foo.ts");
		expect(stalePass(entries, { now: T0 + 2_000 + 60 * MIN }).prunedCount).toBe(2);
		expect(texts(results)).toEqual([S, S, F]);
		expect(resultMessage(results[2]!).prunedAt).toBeUndefined();
	});

	test("(f) protected tool results never pruned", () => {
		const protectPlan = ({ toolCall }: ProtectedToolContext): boolean =>
			(toolCall?.arguments as Record<string, unknown> | undefined)?.path === "plan.md";
		const { entries, results } = reads("plan.md", "src/foo.ts", "plan.md", "src/foo.ts");
		expect(stalePass(entries, { protectedTools: [protectPlan], now: T0 + 3_000 }).prunedCount).toBe(1);
		expect(texts(results)).toEqual([F, S, F, F]);
	});

	test("already-pruned results are ignored as candidates and as superseders", () => {
		const { entries, results } = reads("src/foo.ts", "src/foo.ts");
		resultMessage(results[1]!).prunedAt = T0 + 1_500;
		// The only newer same-key read is itself pruned -> result1 has no live superseder.
		expect(stalePass(entries, { now: T0 + 2_000 }).prunedCount).toBe(0);
		expect(resultText(results[0]!)).toBe(F);
	});
});

describe("pruneToolOutputs — supersede priority fold", () => {
	test("with supersedeKey, superseded results bypass the protect window and get the supersede placeholder", () => {
		const { entries, results } = reads("src/foo.ts", "src/foo.ts");
		expect(overflowPass(entries, { supersedeKey: readToolSupersedeKey }).prunedCount).toBe(1);
		expect(texts(results)).toEqual([S, F]);
	});

	test("(g) without supersedeKey, behavior is unchanged (regression guard)", () => {
		// Protect window covers everything: nothing pruned, superseded reads included.
		const covered = reads("src/foo.ts", "src/foo.ts");
		expect(overflowPass(covered.entries)).toMatchObject({ prunedCount: 0, tokensSaved: 0 });
		expect(texts(covered.results)).toEqual([F, F]);

		// Protect window empty: every result pruned with the legacy truncation placeholder.
		const uncovered = reads("src/foo.ts", "src/foo.ts");
		expect(overflowPass(uncovered.entries, { protectTokens: 0 }).prunedCount).toBe(2);
		for (const text of texts(uncovered.results)) expect(text).toMatch(TRUNCATED);

		expect(DEFAULT_PRUNE_CONFIG).toMatchObject({ protectTokens: 40_000, minimumSavings: 20_000 });
		expect(DEFAULT_PRUNE_CONFIG.supersedeKey).toBeUndefined();
	});

	test("sub-floor results are left intact while a large neighbor is pruned", () => {
		// "ok" is ~1 token: blanking it would grow the context, so the floor keeps it.
		const [tinyCall, tinyResult] = readPair("src/tiny.ts", T0, "ok");
		const [bigCall, bigResult] = readPair("src/big.ts", T0 + 1_000);
		expect(overflowPass([tinyCall, tinyResult, bigCall, bigResult], { protectTokens: 0 }).prunedCount).toBe(1);
		expect(resultText(tinyResult)).toBe("ok");
		expect(resultMessage(tinyResult).prunedAt).toBeUndefined();
		expect(resultText(bigResult)).toMatch(TRUNCATED);
		expect(resultMessage(bigResult).prunedAt).toBeDefined();
	});
});

describe("useless results", () => {
	test.each<{
		name: string;
		text?: string;
		extra?: Partial<ToolResultMessage>;
		big?: boolean;
		over: Partial<SupersedePruneConfig>;
		now: number;
		pruned?: boolean;
	}>([
		// Suffix limit 0 blocks the tail rule; only the idle gap fires.
		{
			name: "(a) blanked on idle flush",
			big: true,
			over: { suffixTokenLimit: 0 },
			now: T0 + 1_000 + 31 * MIN,
			pruned: true,
		},
		{ name: "(b) blanked under the suffix rule near the tail", over: {}, now: T0 + 1_000, pruned: true },
		{ name: "(c) kept when suffix large and not idle", big: true, over: { suffixTokenLimit: 200 }, now: T0 + 2_000 },
		{
			name: "(d) tiny result never blanked (notice would cost more than it saves)",
			text: "No matches found",
			over: {},
			now: T0 + 31 * MIN,
		},
		{ name: "(e) protected matcher exempts it", over: { protectedTools: ["search"] }, now: T0 + 31 * MIN },
		{ name: "(f) blanked without a supersedeKey", over: { supersedeKey: undefined }, now: T0 + 1_000, pruned: true },
		{ name: "never blanks an error result", extra: { isError: true }, over: {}, now: T0 + 31 * MIN },
	])("stale pass: $name", ({ text = NO_MATCH_TEXT, extra, big, over, now, pruned = false }) => {
		const pair = uselessPair(text, T0, extra);
		const entries = big ? [...pair, textEntry(BIG_TEXT, T0 + 1_000)] : pair;
		const result = stalePass(entries, { pruneUseless: true, ...over, now });

		expect(result.prunedCount).toBe(pruned ? 1 : 0);
		expect(resultText(pair[1])).toBe(pruned ? USELESS_NOTICE : text);
		expect(resultMessage(pair[1]).prunedAt !== undefined).toBe(pruned);
		if (pruned) expect(result.tokensSaved).toBeGreaterThan(0);
	});

	test("(g) a result both superseded and useless gets the supersede notice", () => {
		const { entries, results } = reads("src/foo.ts", "src/foo.ts");
		resultMessage(results[0]!).useless = true;
		expect(stalePass(entries, { pruneUseless: true, now: T0 + 1_000 }).prunedCount).toBe(1);
		expect(texts(results)).toEqual([S, F]);
	});

	test.each([true, false])("overflow pass with pruneUseless=%p inside the protect window", pruneUseless => {
		const [call1, result1] = uselessPair(NO_MATCH_TEXT, T0);
		const [call2, result2] = readPair("src/foo.ts", T0 + 1_000);
		expect(overflowPass([call1, result1, call2, result2], { pruneUseless }).prunedCount).toBe(pruneUseless ? 1 : 0);
		expect(texts([result1, result2])).toEqual([pruneUseless ? USELESS_NOTICE : NO_MATCH_TEXT, F]);
	});
});

describe("cache-stable boundary — warm prefix protection", () => {
	/** A superseded (or useless) result pushed deep into the suffix by a big text entry. */
	function deepStale(first: [SessionMessageEntry, SessionMessageEntry] = readPair("src/foo.ts", T0)) {
		const [call2, result2] = readPair("src/foo.ts", T0 + 1_000);
		return { entries: [...first, textEntry(BIG_TEXT, T0 + 500), call2, result2], deep: first[1], latest: result2 };
	}

	// The primary bug: in pruneToolOutputs a superseded result bypasses the protect window
	// and is rewritten at any depth; with the cache guard armed it must be left alone in
	// the warm, already-sent cached prefix.
	test("(a) deep superseded result is rewritten WITHOUT the guard but kept WITH it", () => {
		const legacy = deepStale();
		expect(overflowPass(legacy.entries, { supersedeKey: readToolSupersedeKey }).prunedCount).toBe(1);
		expect(resultText(legacy.deep)).toBe(S);

		// The deep result's suffix (BIG_TEXT + call2 + result2) far exceeds the window.
		const guarded = deepStale();
		const run = overflowPass(guarded.entries, { supersedeKey: readToolSupersedeKey, cacheWarmSuffixTokens: 200 });
		expect(run.prunedCount).toBe(0);
		expect(resultText(guarded.deep)).toBe(F);
		expect(resultMessage(guarded.deep).prunedAt).toBeUndefined();
	});

	test("(a) deep useless result is kept when the cache guard is armed", () => {
		const { entries, deep, latest } = deepStale(uselessPair(NO_MATCH_TEXT, T0));
		expect(overflowPass(entries, { pruneUseless: true, cacheWarmSuffixTokens: 200 }).prunedCount).toBe(0);
		expect(texts([deep, latest])).toEqual([NO_MATCH_TEXT, F]);
		expect(resultMessage(deep).prunedAt).toBeUndefined();
	});

	// The legit case must still fire: a superseded copy in the cheap-to-recache tail.
	test("(b) tail-case superseded result still prunes with the guard armed or keepBoundaryId set", () => {
		const guarded = reads("src/foo.ts", "src/foo.ts");
		const run = overflowPass(guarded.entries, { supersedeKey: readToolSupersedeKey, cacheWarmSuffixTokens: 100_000 });
		expect(run.prunedCount).toBe(1);
		expect(texts(guarded.results)).toEqual([S, F]);

		const bounded = reads("src/foo.ts", "src/foo.ts");
		expect(stalePass(bounded.entries, { keepBoundaryId: bounded.entries[0]!.id, now: T0 + 1_000 }).prunedCount).toBe(
			1,
		);
		expect(texts(bounded.results)).toEqual([S, F]);
	});

	// Entries before firstKeptEntryId are summarized away (never sent), so no pass may
	// mutate them, not even the idle full-flush.
	test("(c) idle flush never mutates entries before keepBoundaryId", () => {
		const { entries, results } = reads("src/foo.ts", "src/foo.ts", "src/foo.ts");
		// Cold cache with suffixTokenLimit 0: only the idle path can fire.
		const result = stalePass([...entries, textEntry(BIG_TEXT, T0 + 3_000)], {
			keepBoundaryId: entries[2]!.id,
			suffixTokenLimit: 0,
			idleFlushMs: 30 * MIN,
			now: T0 + 3_000 + 31 * MIN,
		});
		expect(result.prunedCount).toBe(1);
		expect(texts(results)).toEqual([F, S, F]);
		expect(resultMessage(results[0]!).prunedAt).toBeUndefined();
	});

	test("(c) pruneToolOutputs never mutates entries before keepBoundaryId", () => {
		const { entries, results } = reads("src/old.ts", "src/new.ts");
		// protectTokens 0 -> the age path would prune both; the wide window does not guard
		// either; only keepBoundaryId shields the first.
		overflowPass(entries, { protectTokens: 0, keepBoundaryId: entries[2]!.id, cacheWarmSuffixTokens: 1_000_000 });
		expect(resultText(results[0]!)).toBe(F);
		expect(resultMessage(results[0]!).prunedAt).toBeUndefined();
		expect(resultMessage(results[1]!).prunedAt).toBeDefined();
	});
});

/** Count reads of `entry`'s message content, as a body read back from disk would be counted. */
function countContentReads(entry: SessionMessageEntry): { reads: number } {
	const counter = { reads: 0 };
	const message = entry.message;
	if (message.role !== "assistant" && message.role !== "toolResult") {
		throw new Error(`a ${message.role} message has no content blocks to count`);
	}
	let content = message.content;
	Object.defineProperty(message, "content", {
		get: () => {
			counter.reads++;
			return content;
		},
		set: (value: typeof content) => {
			content = value;
		},
		enumerable: true,
		configurable: true,
	});
	return counter;
}

/** A session's prefix cache, and the in-place rewrite that bumps the history revision it reads. */
function sessionPrefixCache(): { cache: PrefixToolCallCache; rewrite(): void } {
	let revision = 0;
	return {
		cache: new PrefixToolCallCache(() => revision),
		rewrite: () => {
			revision++;
		},
	};
}

describe("tool calls before the compaction boundary", () => {
	test("pair a sent result with its call before the boundary, and walk that prefix again only after the session rewrites history", () => {
		const session = sessionPrefixCache();
		const [call1, result1] = readPair("src/foo.ts", T0);
		const boundary = textEntry("kept from here", T0 + 500);
		const [call2, result2] = readPair("src/foo.ts", T0 + 1_000);
		const orphan = messageEntry(toolResult("read", "call-missing", FILE_CONTENT, T0 + 1_500), T0 + 1_500);
		const entries: SessionEntry[] = [call1, boundary, result1, call2, result2, orphan];
		const prefixReads = countContentReads(call1);
		const config = { keepBoundaryId: boundary.id, now: T0 + 2_000, prefixToolCalls: session.cache };

		// result1's call sits before the boundary: found there, it keys result1, which result2 supersedes.
		expect(stalePass(entries, config).prunedCount).toBe(1);
		expect(resultText(result1)).toBe(SUPERSEDED_NOTICE);
		// The session persists that prune in place, though it edited only an entry after the boundary.
		session.rewrite();
		const readsBeforeRewrittenPass = prefixReads.reads;

		// The orphan misses on the next pass, which walks the prefix again for the moved revision.
		expect(stalePass(entries, config).prunedCount).toBe(0);
		expect(prefixReads.reads).toBeGreaterThan(readsBeforeRewrittenPass);
		const readsAfterReindex = prefixReads.reads;

		// That pass rewrote nothing, so the orphan misses again on the next one without a walk.
		expect(stalePass(entries, config).prunedCount).toBe(0);
		expect(prefixReads.reads).toBe(readsAfterReindex);
	});

	test("a session's cache lets go of the prefix it holds on clear, and the next lookup indexes it again", () => {
		const { cache } = sessionPrefixCache();
		const [call1, result1] = readPair("src/a.ts", T0);
		const boundary = textEntry("kept from here", T0 + 500);
		const entries: SessionEntry[] = [call1, boundary, result1];
		const prefixReads = countContentReads(call1);
		const config = { keepBoundaryId: boundary.id, now: T0 + 2_000, prefixToolCalls: cache };

		// The pass looks result1's call up before the boundary, so the cache indexes that prefix.
		expect(stalePass(entries, config).prunedCount).toBe(0);

		cache.clear();
		const readsAfterClear = prefixReads.reads;

		// Nothing of the dropped index is left to answer from: the next pass walks the prefix again.
		expect(stalePass(entries, config).prunedCount).toBe(0);
		expect(prefixReads.reads).toBeGreaterThan(readsAfterClear);
	});

	test("a pass without a session cache pairs a kept result with its call as rewritten before an unchanged boundary", () => {
		const [call1, result1] = readPair("src/a.ts", T0);
		const boundary = textEntry("kept from here", T0 + 500);
		const entries: SessionEntry[] = [call1, boundary, result1];
		const config = { keepBoundaryId: boundary.id, now: T0 + 2_000 };

		// Nothing reads src/a.ts again yet: result1 stays, paired with its call before the boundary.
		expect(stalePass(entries, config).prunedCount).toBe(0);

		// The session rewrites that call in place to read src/b.ts; then src/a.ts is read again.
		const { toolCallId } = resultMessage(result1);
		call1.message = {
			...createAssistantMessage([
				{ type: "toolCall", id: toolCallId, name: "read", arguments: { path: "src/b.ts" } },
			]),
			timestamp: T0,
		};
		entries.push(...readPair("src/a.ts", T0 + 1_000));

		// result1 shows src/b.ts now, so the newer read of src/a.ts leaves it in context.
		expect(stalePass(entries, config).prunedCount).toBe(0);
		expect(resultText(result1)).toBe(FILE_CONTENT);
	});

	test("a session's cache holds one prefix: a compaction on another root replaces it, and the first is indexed again on return", () => {
		const { cache } = sessionPrefixCache();
		const pass = (entries: SessionEntry[], boundary: SessionEntry): number =>
			stalePass(entries, { keepBoundaryId: boundary.id, now: T0 + 3_000, prefixToolCalls: cache }).prunedCount;
		// Each branch's compaction kept a read and summarized away its call. B starts at another root,
		// as the next append after `resetLeaf()` does.
		const [callA, resultA] = readPair("src/a.ts", T0);
		const boundaryA = textEntry("kept from here on A", T0 + 100);
		const branchA: SessionEntry[] = [callA, boundaryA, resultA];
		const [callB, resultB] = readPair("src/b.ts", T0 + 1_000);
		const boundaryB = textEntry("kept from here on B", T0 + 1_100);
		const aPrefixReads = countContentReads(callA);

		expect(pass(branchA, boundaryA)).toBe(0);
		const readsWhileIndexed = aPrefixReads.reads;
		expect(pass([callB, boundaryB, resultB], boundaryB)).toBe(0);

		// Back on A's branch, src/a.ts is read again: A's prefix is read again, and its kept result still pairs.
		branchA.push(...readPair("src/a.ts", T0 + 2_000));
		expect(pass(branchA, boundaryA)).toBe(1);
		expect(aPrefixReads.reads).toBeGreaterThan(readsWhileIndexed);
		expect(resultText(resultA)).toBe(SUPERSEDED_NOTICE);
	});
});

/** A compaction that kept no entry (`firstKeptEntryId: ""`), as an Anthropic native compaction that summarizes everything leaves. */
function keptNothingCompaction(timestamp: number, providerReplayThroughEntryId?: string): CompactionEntry {
	return {
		type: "compaction",
		id: nextId(),
		parentId: null,
		timestamp: new Date(timestamp).toISOString(),
		summary: "summary of the turns before",
		firstKeptEntryId: "",
		tokensBefore: 10_000,
		...(providerReplayThroughEntryId === undefined ? {} : { providerReplayThroughEntryId }),
	};
}

describe("a compaction that kept no entry (keepBoundaryId is empty)", () => {
	test("the supersede pass starts at the compaction and reads no entry before it", () => {
		const summarized = [...readPair("src/foo.ts", T0), ...readPair("src/foo.ts", T0 + 1_000)];
		const [call3, result3] = readPair("src/foo.ts", T0 + 3_000);
		const [call4, result4] = readPair("src/foo.ts", T0 + 4_000);
		const entries: SessionEntry[] = [
			...summarized,
			keptNothingCompaction(T0 + 2_000),
			call3,
			result3,
			call4,
			result4,
		];
		const reads = summarized.map(countContentReads);

		const result = stalePass(entries, { keepBoundaryId: "", now: T0 + 4_000 });

		// The newest read supersedes every older read of the file, but only result3 is sent.
		expect(result.prunedCount).toBe(1);
		expect(reads.map(({ reads }) => reads)).toEqual([0, 0, 0, 0]);
		expect(resultText(result3)).toBe(SUPERSEDED_NOTICE);
		expect(resultText(summarized[1])).toBe(FILE_CONTENT);
		expect(resultText(summarized[3])).toBe(FILE_CONTENT);
	});

	test("age pruning leaves what the compaction summarized away alone", () => {
		const [call1, result1] = readPair("src/old.ts", T0);
		const [call2, result2] = readPair("src/new.ts", T0 + 2_000);
		const entries: SessionEntry[] = [call1, result1, keptNothingCompaction(T0 + 1_000), call2, result2];

		// protectTokens 0 -> the age path would prune both; only the compaction shields result1.
		overflowPass(entries, { protectTokens: 0, keepBoundaryId: "", cacheWarmSuffixTokens: 1_000_000 });

		expect(resultText(result1)).toBe(FILE_CONTENT);
		expect(resultMessage(result1).prunedAt).toBeUndefined();
		expect(resultMessage(result2).prunedAt).toBeDefined();
	});

	test("turns appended while a native compaction ran stay in the pruned region", () => {
		const [call1, result1] = readPair("src/foo.ts", T0); // the native replay covers up to result1
		const [call2, result2] = readPair("src/foo.ts", T0 + 1_000); // appended while it ran
		const [call3, result3] = readPair("src/foo.ts", T0 + 3_000);
		const entries: SessionEntry[] = [
			call1,
			result1,
			call2,
			result2,
			keptNothingCompaction(T0 + 2_000, result1.id),
			call3,
			result3,
		];

		const result = stalePass(entries, { keepBoundaryId: "", now: T0 + 3_000 });

		// result2 is sent and result3 supersedes it; result1 is summarized away and stays.
		expect(result.prunedCount).toBe(1);
		expect(resultText(result2)).toBe(SUPERSEDED_NOTICE);
		expect(resultText(result1)).toBe(FILE_CONTENT);
		expect(resultText(result3)).toBe(FILE_CONTENT);
	});
});

/** `count` small, unkeyed bash call/result pairs: many content blocks, few tokens. */
const smallTurns = (count: number, timestamp = T0 + 1_000): SessionMessageEntry[] =>
	Array.from({ length: count }, () => callPair("bash", { command: "true" }, "ok", timestamp)).flat();

describe("warm-cache guard — prompt-cache lookback window", () => {
	/** Anthropic's lookback, as `prompt-cache-lookback` resolves it for Claude. */
	const ANTHROPIC_LOOKBACK: CacheLookbackConfig = { cacheLookbackPositions: 20 };
	const anthropicModel = buildModel({
		id: "claude-sonnet-4-5",
		name: "Claude Sonnet 4.5",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8_192,
	});
	const TEXT = { type: "text" as const, text: "Reading it." };

	/** Per-turn supersede pass and cache-guarded prune pass. */
	const passes = (lookback: CacheLookbackConfig): Array<(entries: SessionEntry[]) => PruneResult> => [
		entries => stalePass(entries, { now: T0 + 3_000, ...lookback }),
		entries =>
			overflowPass(entries, { supersedeKey: readToolSupersedeKey, cacheWarmSuffixTokens: 8_000, ...lookback }),
	];
	const guardedPasses = passes(ANTHROPIC_LOOKBACK);

	/** Stale read issued by an assistant turn of `before` blocks, followed by `after` entries and a newer read. */
	function staleReadAround(before: AssistantMessage["content"], after: SessionEntry[]) {
		const callId = `call-${idCounter++}`;
		const call1 = assistantEntry(
			[...before, { type: "toolCall", id: callId, name: "read", arguments: { path: "src/foo.ts" } }],
			T0,
		);
		const stale = messageEntry(toolResult("read", callId, FILE_CONTENT, T0), T0);
		return { stale, entries: [call1, stale, ...after, ...readPair("src/foo.ts", T0 + 2_000)] };
	}

	const userEntry = () => messageEntry({ role: "user", content: "Keep going.", timestamp: T0 + 1_000 }, T0 + 1_000);

	/** Lookback positions the Anthropic request converter emits for `entries`. */
	function wirePositions(entries: SessionEntry[], nextInput?: Message): number {
		const messages = entries.map(entry => (entry as SessionMessageEntry).message as Message);
		if (nextInput) messages.push(nextInput);
		let positions = 0;
		let later: string | undefined;
		for (const param of convertAnthropicMessages(messages, anthropicModel, false)) {
			for (const block of typeof param.content === "string" ? [{ type: "text" }] : param.content) {
				if ((block.type !== "tool_use" && block.type !== "tool_result") || block.type !== later) positions++;
				later = block.type;
			}
		}
		return positions;
	}

	test("idle flush still prunes beyond the lookback window once the cache is cold", () => {
		// 12 small turns put 28 stored positions behind the stale read's issuing turn.
		const { stale, entries } = staleReadAround([], smallTurns(12));
		expect(stalePass(entries, { now: T0 + 2_000 + 31 * MIN, ...ANTHROPIC_LOOKBACK }).prunedCount).toBe(1);
		expect(resultText(stale)).toBe(S);
	});

	test("a model without a known lookback bound prunes past the Anthropic window", () => {
		for (const pass of passes({})) {
			const { stale, entries } = staleReadAround([], smallTurns(12));
			expect(pass(entries).prunedCount).toBe(1);
			expect(resultText(stale)).toBe(S);
		}
	});

	const nextInput: Message = {
		role: "user",
		content: [
			{ type: "text", text: "Current date: 2026-10-08" },
			{ type: "text", text: "Next step." },
		],
		timestamp: T0 + 3_000,
	};
	const failedImageRead = () => {
		const pair = readPair("src/shot.png", T0 + 1_000, "render failed", { isError: true });
		resultMessage(pair[1]).content.push({ type: "image", data: PNG_1X1, mimeType: "image/png" });
		return pair;
	};
	const parallelBatch = () => {
		const callIds = Array.from({ length: 8 }, () => `call-${idCounter++}`);
		return [
			assistantEntry(
				[
					{ type: "text", text: "Checking everything at once." },
					...callIds.map(id => ({ type: "toolCall" as const, id, name: "bash", arguments: { command: "true" } })),
				],
				T0 + 1_000,
			),
			...callIds.map(id => messageEntry(toolResult("bash", id, "ok", T0 + 1_000), T0 + 1_000)),
		];
	};
	const branchSummaries = () =>
		Array.from({ length: 18 }, (_, index): BranchSummaryEntry => ({
			type: "branch_summary",
			id: nextId(),
			parentId: null,
			timestamp: new Date(T0 + 1_000 + index).toISOString(),
			fromId: `branch-${index}`,
			summary: "Tried another approach; abandoned.",
		}));

	test.each<{
		name: string;
		before?: AssistantMessage["content"];
		after: () => SessionEntry[];
		next?: Message;
		positions?: number;
		pruned: boolean;
	}>([
		// The newest cache entry surviving the rewrite ends the message before the issuing
		// turn, so its two blocks count too: 2 + 1 + 16 + 1 = 20 positions.
		{
			name: "counts the issuing assistant turn: [text, tool_use] + result + 16 positions + prompt is out of reach",
			before: [TEXT],
			after: () => smallTurns(7),
			positions: 19,
			pruned: false,
		},
		// 18 stored positions plus a prepended date/cwd reminder put the entry 21 back.
		{
			name: "reserves room for a multi-block next input",
			before: [TEXT],
			after: () => [...smallTurns(6), userEntry()],
			next: nextInput,
			positions: 20,
			pruned: false,
		},
		{ name: "13 stored positions prune", before: [TEXT], after: () => smallTurns(4), positions: 13, pruned: true },
		// Leaves room for input and unmodelled projections.
		{
			name: "14 stored positions do not prune",
			before: [TEXT],
			after: () => [...smallTurns(4), userEntry()],
			positions: 14,
			pruned: false,
		},
		// Anthropic takes images out of error results and appends a text block plus each
		// image after the result run: one stored result, three positions.
		{
			name: "counts images an error result hoists out of its tool_result block",
			after: () => [...smallTurns(3), ...failedImageRead()],
			positions: 14,
			pruned: false,
		},
		{
			name: "counts the user turn the converter inserts between consecutive assistant turns",
			after: () => [...smallTurns(4), textEntry("Done.", T0 + 1_000)],
			positions: 14,
			pruned: false,
		},
		{
			name: "assistant images and blank text, which the converter drops, do not count",
			before: [
				{ type: "image", data: PNG_1X1, mimeType: "image/png" },
				{ type: "text", text: "  " },
			],
			after: () => smallTurns(4),
			positions: 12,
			pruned: true,
		},
		// [text, 8 tool_use] + 8 tool_result is 3 positions: the rewrite needs 7, not 21.
		{
			name: "a parallel batch counts as runs, not one position per tool block",
			after: parallelBatch,
			positions: 7,
			pruned: true,
		},
		// Each branch summary replays as one user block: 18 of them plus the newer read put
		// the stale result 20 blocks back with almost no tokens after it.
		{ name: "branch summaries count toward the lookback window", after: branchSummaries, pruned: false },
	])("$name", ({ before = [], after, next, positions, pruned }) => {
		for (const pass of guardedPasses) {
			const { stale, entries } = staleReadAround(before, after());
			if (positions !== undefined) expect(wirePositions(entries, next)).toBe(positions);
			expect(pass(entries).prunedCount).toBe(pruned ? 1 : 0);
			expect(resultText(stale)).toBe(pruned ? S : F);
		}
	});

	test("counts app messages as convertToLlm projects them", () => {
		// The stale read sits 12 positions back before the attachment. The core projection
		// sends it as one developer block (13: prunes); an app projection that splits off
		// its images, as the coding agent does for file mentions, sends developer [text] +
		// user [text, image, image] (16).
		const attachment = (): CustomMessageEntry => ({
			type: "custom_message",
			id: nextId(),
			parentId: null,
			timestamp: new Date(T0 + 1_500).toISOString(),
			customType: "attachment",
			content: [{ type: "text", text: "shot.png" }],
			display: true,
		});
		const image: ImageContent = { type: "image", data: PNG_1X1, mimeType: "image/png" };
		const splitImages: ConvertToLlm = messages =>
			messages.flatMap((message): Message[] =>
				message.role === "custom"
					? [
							{ role: "developer", content: [{ type: "text", text: "shot.png" }], timestamp: message.timestamp },
							{
								role: "user",
								content: [{ type: "text", text: "Images attached." }, image, image],
								timestamp: message.timestamp,
							},
						]
					: defaultConvertToLlm([message]),
			);
		for (const pass of guardedPasses) {
			expect(pass(staleReadAround([], [...smallTurns(4), attachment()]).entries).prunedCount).toBe(1);
		}
		for (const pass of passes({ ...ANTHROPIC_LOOKBACK, convertToLlm: splitImages })) {
			const { stale, entries } = staleReadAround([], [...smallTurns(4), attachment()]);
			expect(pass(entries).prunedCount).toBe(0);
			expect(resultText(stale)).toBe(F);
		}
	});
});
