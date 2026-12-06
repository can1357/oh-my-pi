import { describe, expect, test } from "bun:test";
import { type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	pruneSupersededToolResults,
	readToolSupersedeKey,
	SUPERSEDED_NOTICE,
	type SessionEntry,
	type SessionMessageEntry,
	type SupersedeCompleteFn,
	type SupersedePruneConfig,
	USELESS_NOTICE,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { ProtectedToolContext } from "@oh-my-pi/pi-agent-core/compaction/tool-protection";
import type { AssistantMessage, TextContent, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createAssistantMessage } from "./helpers";

const tokenizer = new Tokenizer();
const T0 = Date.UTC(2026, 5, 10, 12, 0, 0);
const MIN = 60_000;
const FILE_CONTENT = "export function alpha() { return 1; }\n".repeat(50);
// Large enough to clear the size guard (blanking must save tokens over the notice).
const NO_MATCH_TEXT = "No matches found in any of the scanned files.\n".repeat(10);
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
/** An assistant reply: the request that produced it sent everything before it. */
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

/** Normal-turn supersede pass keyed by read path, a minute after T0 (no idle gap). */
const stalePass = (entries: SessionEntry[], over: Partial<SupersedePruneConfig> = {}) =>
	pruneSupersededToolResults(entries, tokenizer, {
		supersedeKey: readToolSupersedeKey,
		protectedTools: [],
		now: T0 + MIN,
		...over,
	});
/** The same pass at a compaction that keeps the whole branch, so nothing of it is cached any more. */
const boundaryPass = (entries: SessionEntry[], over: Partial<SupersedePruneConfig> = {}) =>
	stalePass(entries, { cacheColdFromId: entries[0]!.id, ...over });
/** Boundary pass with {@link testComplete}. */
const completenessPass = (entries: SessionEntry[]) => boundaryPass(entries, { supersedeComplete: testComplete });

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

describe("pruneSupersededToolResults — prompt cache", () => {
	test("a normal turn leaves every result a request already sent byte-identical; a compaction reclaims them", () => {
		const [oldCall, oldRead] = readPair("src/foo.ts", T0);
		const [searchCall, search] = uselessPair(NO_MATCH_TEXT, T0 + 1_000);
		const [newCall, newRead] = readPair("src/foo.ts", T0 + 2_000);
		const entries = [oldCall, oldRead, searchCall, search, newCall, newRead, textEntry("Updated foo.", T0 + 3_000)];
		const sent = JSON.stringify(entries);

		expect(stalePass(entries, { pruneUseless: true })).toMatchObject({ prunedCount: 0, tokensSaved: 0 });
		expect(JSON.stringify(entries)).toBe(sent);

		const reclaimed = boundaryPass(entries, { pruneUseless: true });
		expect(reclaimed.prunedCount).toBe(2);
		expect(reclaimed.tokensSaved).toBeGreaterThan(0);
		// Itemized by entry so callers can tell savings in an already-billed prompt from the rest.
		expect(reclaimed.pruned.map(({ index }) => index).sort((a, b) => a - b)).toEqual([1, 3]);
		expect(reclaimed.pruned.reduce((sum, { tokensSaved }) => sum + tokensSaved, 0)).toBe(reclaimed.tokensSaved);
		expect(texts([oldRead, search, newRead])).toEqual([S, USELESS_NOTICE, F]);
		expect(resultMessage(newRead).prunedAt).toBeUndefined();
	});

	test("a normal turn blanks results no request has sent yet, never the sent read they supersede", () => {
		const [firstCall, firstRead] = readPair("src/foo.ts", T0);
		const rangeId = `call-range-${idCounter++}`;
		const wholeId = `call-whole-${idCounter++}`;
		const searchId = `call-search-${idCounter++}`;
		// The run ended on this batch, so its results reach the provider with the next request.
		const batch = assistantEntry(
			[
				{ type: "toolCall", id: rangeId, name: "read", arguments: { path: "src/foo.ts:10-20" } },
				{ type: "toolCall", id: wholeId, name: "read", arguments: { path: "src/foo.ts" } },
				{ type: "toolCall", id: searchId, name: "search", arguments: { pattern: "zzz" } },
			],
			T0 + 1_000,
		);
		const range = messageEntry(toolResult("read", rangeId, F, T0 + 1_000), T0 + 1_000);
		const whole = messageEntry(toolResult("read", wholeId, F, T0 + 1_000), T0 + 1_000);
		const search = messageEntry(
			{ ...toolResult("search", searchId, NO_MATCH_TEXT, T0 + 1_000), useless: true },
			T0 + 1_000,
		);
		const sentRead = JSON.stringify(firstRead);

		const result = stalePass([firstCall, firstRead, batch, range, whole, search], { pruneUseless: true });
		expect(result.prunedCount).toBe(2);
		expect(texts([range, whole, search])).toEqual([S, F, USELESS_NOTICE]);
		expect(JSON.stringify(firstRead)).toBe(sentRead);
	});

	test("a batch counts as sent when the request that carried it has no recorded reply", () => {
		const rangeId = `call-range-${idCounter++}`;
		const wholeId = `call-whole-${idCounter++}`;
		// The request carrying these results ended in an empty error or a refusal kept out of `entries`.
		const batch = assistantEntry(
			[
				{ type: "toolCall", id: rangeId, name: "read", arguments: { path: "src/foo.ts:10-20" } },
				{ type: "toolCall", id: wholeId, name: "read", arguments: { path: "src/foo.ts" } },
			],
			T0,
		);
		const range = messageEntry(toolResult("read", rangeId, F, T0), T0);
		const whole = messageEntry(toolResult("read", wholeId, F, T0), T0);
		const entries = [batch, range, whole];
		const sent = JSON.stringify(entries);

		expect(stalePass(entries, { allEntriesSent: true })).toMatchObject({ prunedCount: 0, tokensSaved: 0 });
		expect(JSON.stringify(entries)).toBe(sent);
		// The cache still expires.
		expect(stalePass(entries, { allEntriesSent: true, now: T0 + 30 * MIN }).prunedCount).toBe(1);
		expect(texts([range, whole])).toEqual([S, F]);
	});

	test.each<{ name: string; idleFlushMs?: number; idle: number; expected: string[] }>([
		{ name: "keeps sent results while the cache may still be warm", idle: 29 * MIN, expected: [F, F] },
		{ name: "flushes sent results once the cache has expired", idle: 30 * MIN, expected: [S, F] },
		{
			name: "never flushes a cache that does not expire",
			idleFlushMs: Number.POSITIVE_INFINITY,
			idle: 24 * 60 * MIN,
			expected: [F, F],
		},
	])("idle flush $name", ({ idleFlushMs = 30 * MIN, idle, expected }) => {
		const { entries, results } = reads("src/foo.ts", "src/foo.ts");
		entries.push(textEntry("Done.", T0 + 2_000));
		const result = stalePass(entries, { idleFlushMs, now: T0 + 2_000 + idle });
		expect(texts(results)).toEqual(expected);
		expect(result.prunedCount).toBe(expected.filter(text => text === S).length);
	});

	test("cacheColdFromId reclaims only from the rewritten entry on", () => {
		const { entries, results } = reads("src/foo.ts", "src/foo.ts", "src/foo.ts");
		entries.push(textEntry("Done.", T0 + 3_000));
		// A shake rewrote the history from the second read's turn; the first read stays cached.
		expect(stalePass(entries, { cacheColdFromId: entries[2]!.id }).prunedCount).toBe(1);
		expect(texts(results)).toEqual([F, S, F]);
	});

	test("a cold-from id missing from the branch reclaims nothing a request already sent", () => {
		const { entries, results } = reads("src/foo.ts", "src/foo.ts");
		entries.push(textEntry("Done.", T0 + 2_000));
		expect(stalePass(entries, { cacheColdFromId: "" }).prunedCount).toBe(0);
		expect(texts(results)).toEqual([F, F]);
	});

	test("resolves a candidate's tool call that sits before the compaction boundary", () => {
		const { entries, results } = reads("src/foo.ts", "src/foo.ts");
		// Boundary between call1 and result1: call1 is only reachable via the prefix lookup.
		expect(boundaryPass(entries, { keepBoundaryId: results[0]!.id }).prunedCount).toBe(1);
		expect(texts(results)).toEqual([S, F]);
	});
});

describe("pruneSupersededToolResults — selectors", () => {
	test("(d) different range selectors do not supersede each other; a later selector-free read supersedes them", () => {
		const { entries, results } = reads("src/foo.ts:50-200", "src/foo.ts:10-20");
		expect(boundaryPass(entries).prunedCount).toBe(0);
		expect(texts(results)).toEqual([F, F]);

		// Identical selector strings DO supersede.
		const [callA2, resultA2] = readPair("src/foo.ts:50-200", T0 + 2_000);
		entries.push(callA2, resultA2);
		results.push(resultA2);
		expect(boundaryPass(entries).prunedCount).toBe(1);
		expect(texts(results)).toEqual([S, F, F]);

		// A later selector-free read supersedes every selector-carrying read of the base path.
		const [callFull, resultFull] = readPair("src/foo.ts", T0 + 3_000);
		entries.push(callFull, resultFull);
		results.push(resultFull);
		expect(boundaryPass(entries).prunedCount).toBe(2);
		expect(texts(results)).toEqual([S, S, S, F]);
	});

	test("a selector-carrying read does NOT supersede an earlier selector-free read", () => {
		const { entries, results } = reads("src/foo.ts", "src/foo.ts:50-200");
		expect(boundaryPass(entries).prunedCount).toBe(0);
		expect(texts(results)).toEqual([F, F]);
	});
});

describe("boundary pruning — completeness", () => {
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
		expect(completenessPass([call1, result1, call2, result2]).prunedCount).toBe(pruned);
		expect(texts([result1, result2])).toEqual([pruned ? S : F, F]);
	});

	test("a complete bare read replaced by a newer summary cannot erase an earlier range", () => {
		const pairs = [
			readPair("src/foo.ts:1-20", T0),
			readPair("src/foo.ts", T0 + 1_000),
			partialPair("src/foo.ts", T0 + 2_000),
		];
		expect(completenessPass(pairs.flat()).prunedCount).toBe(1);
		expect(texts(pairs.map(([, result]) => result))).toEqual([F, S, F]);
	});

	test("a newer error keeps an earlier success but replaces an earlier error", () => {
		const pairs = [
			readPair("src/foo.ts", T0),
			readPair("src/foo.ts", T0 + 1_000, "Error: EACCES", { isError: true }),
			readPair("src/foo.ts", T0 + 2_000, "Error: EACCES", { isError: true }),
		];
		expect(completenessPass(pairs.flat()).prunedCount).toBe(1);
		expect(texts(pairs.map(([, result]) => result)).slice(0, 2)).toEqual([F, S]);
	});

	test("an earlier failed range read is replaced by a later incomplete bare read", () => {
		const [call1, result1] = readPair("src/foo.ts:50-200", T0, "Error: ENOENT", { isError: true });
		const entries = [call1, result1, ...partialPair("src/foo.ts", T0 + 1_000)];
		expect(completenessPass(entries).prunedCount).toBe(1);
		expect(resultText(result1)).toBe(S);
	});
});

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
		expect(boundaryPass(entries, { protectedTools: [protectPlan] }).prunedCount).toBe(1);
		expect(texts(results)).toEqual([F, S, F, F]);
	});

	test("already-pruned results are ignored as candidates and as superseders", () => {
		const { entries, results } = reads("src/foo.ts", "src/foo.ts");
		resultMessage(results[1]!).prunedAt = T0 + 1_500;
		// The only newer same-key read is itself pruned -> result1 has no live superseder.
		expect(boundaryPass(entries).prunedCount).toBe(0);
		expect(resultText(results[0]!)).toBe(F);
	});
});

describe("useless results", () => {
	test.each<{
		name: string;
		text?: string;
		extra?: Partial<ToolResultMessage>;
		replied?: boolean;
		over: Partial<SupersedePruneConfig>;
		now: number;
		pruned?: boolean;
	}>([
		{
			name: "(a) blanked on idle flush once a request sent it",
			replied: true,
			over: {},
			now: T0 + 1_000 + 31 * MIN,
			pruned: true,
		},
		{ name: "(b) blanked before any request sends it", over: {}, now: T0 + 1_000, pruned: true },
		{ name: "(c) kept once a request sent it while the cache is warm", replied: true, over: {}, now: T0 + 2_000 },
		{
			name: "(d) tiny result never blanked (notice would cost more than it saves)",
			text: "No matches found",
			over: {},
			now: T0 + 31 * MIN,
		},
		{ name: "(e) protected matcher exempts it", over: { protectedTools: ["search"] }, now: T0 + 31 * MIN },
		{ name: "(f) blanked without a supersedeKey", over: { supersedeKey: undefined }, now: T0 + 1_000, pruned: true },
		{ name: "never blanks an error result", extra: { isError: true }, over: {}, now: T0 + 31 * MIN },
	])("stale pass: $name", ({ text = NO_MATCH_TEXT, extra, replied, over, now, pruned = false }) => {
		const pair = uselessPair(text, T0, extra);
		const entries = replied ? [...pair, textEntry("Nothing there.", T0 + 1_000)] : pair;
		const result = stalePass(entries, { pruneUseless: true, ...over, now });

		expect(result.prunedCount).toBe(pruned ? 1 : 0);
		expect(resultText(pair[1])).toBe(pruned ? USELESS_NOTICE : text);
		expect(resultMessage(pair[1]).prunedAt !== undefined).toBe(pruned);
		if (pruned) expect(result.tokensSaved).toBeGreaterThan(0);
	});

	test("(g) a result both superseded and useless gets the supersede notice", () => {
		const { entries, results } = reads("src/foo.ts", "src/foo.ts");
		resultMessage(results[0]!).useless = true;
		expect(boundaryPass(entries, { pruneUseless: true }).prunedCount).toBe(1);
		expect(texts(results)).toEqual([S, F]);
	});
});

describe("compaction boundary — summarized-away entries", () => {
	// Entries before firstKeptEntryId are summarized away (never sent), so no pass may
	// mutate them: not the idle flush, not a compaction's own reclaim.
	test.each<[string, (keepBoundaryId: string) => Partial<SupersedePruneConfig>]>([
		["idle flush", () => ({ idleFlushMs: 30 * MIN, now: T0 + 3_000 + 31 * MIN })],
		["compaction reclaim", keepBoundaryId => ({ cacheColdFromId: keepBoundaryId })],
	])("%s never mutates entries before keepBoundaryId", (_name, over) => {
		const { entries, results } = reads("src/foo.ts", "src/foo.ts", "src/foo.ts");
		const keepBoundaryId = entries[2]!.id;
		const result = stalePass([...entries, textEntry("Done.", T0 + 3_000)], {
			keepBoundaryId,
			...over(keepBoundaryId),
		});
		expect(result.prunedCount).toBe(1);
		expect(texts(results)).toEqual([F, S, F]);
		expect(resultMessage(results[0]!).prunedAt).toBeUndefined();
	});
});
