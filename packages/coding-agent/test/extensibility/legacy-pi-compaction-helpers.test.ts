import { describe, expect, it } from "bun:test";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	calculateContextTokens,
	estimateTokens,
	findCutPoint,
	type SessionEntry,
	sessionEntryToContextMessages,
	serializeConversation,
} from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-coding-agent-shim";

// Legacy package-root compaction exports pi extensions import: estimateTokens (#6583),
// serializeConversation (#7403), calculateContextTokens (#10278), findCutPoint and
// sessionEntryToContextMessages (#11796, SoL-Pi).
describe("legacy shim compaction helpers", () => {
	it("estimateTokens counts with and without a tokenizer argument (legacy call shape)", () => {
		const message = { role: "user" as const, content: "hello world", timestamp: 0 };
		expect(estimateTokens(message, new Tokenizer())).toBeGreaterThan(0);
		expect(estimateTokens(message)).toBeGreaterThan(0);
	});

	it("serializeConversation and calculateContextTokens keep legacy behavior", () => {
		expect(serializeConversation([{ role: "user", content: "summarize this", timestamp: 0 }])).toBe(
			"[User]: summarize this",
		);
		expect(calculateContextTokens({ input: 10, output: 5, cacheRead: 100, cacheWrite: 0, totalTokens: 115 })).toBe(
			115,
		);
	});

	// omp's findCutPoint takes a Tokenizer; a raw re-export would misread `startIndex` as it and throw.
	it("findCutPoint accepts the upstream tokenizer-less 4-arg call shape", () => {
		const entries: SessionEntry[] = ["alpha", "beta"].map((content, i) => ({
			type: "message",
			id: content,
			parentId: i ? "alpha" : null,
			timestamp: new Date(i * 1000).toISOString(),
			message: { role: "user", content, timestamp: i * 1000 },
		}));
		expect(findCutPoint(entries, 0, entries.length, 50_000)).toMatchObject({
			firstKeptEntryIndex: 0,
			isSplitTurn: false,
		});
		entries.push({
			type: "custom_message",
			id: "receipt",
			parentId: "beta",
			timestamp: new Date(2000).toISOString(),
			customType: "async-result",
			attribution: "agent",
			display: true,
			content: "Job finished",
		});
		expect(findCutPoint(entries, 0, entries.length, 1)).toEqual({
			firstKeptEntryIndex: 2,
			isSplitTurn: true,
			turnStartIndex: 1,
		});
	});
});

describe("legacy shim sessionEntryToContextMessages", () => {
	const base = { id: "e", parentId: null, timestamp: new Date(0).toISOString() };

	it("projects a message entry to its underlying message", () => {
		const message = { role: "user" as const, content: "hi", timestamp: 0 };
		expect(sessionEntryToContextMessages({ ...base, type: "message", message })).toEqual([message]);
	});

	it("normalizes null message content from old or hand-edited sessions", () => {
		const messages = sessionEntryToContextMessages({
			...base,
			type: "message",
			message: { role: "assistant", content: null, timestamp: 0 },
		} as unknown as SessionEntry);
		expect(messages).toEqual([expect.objectContaining({ role: "assistant", content: [] })]);
	});

	it.each<[string, SessionEntry, Record<string, unknown>[]]>([
		[
			"custom message attribution",
			{ ...base, type: "custom_message", customType: "note", content: "hello", display: true, attribution: "user" },
			[{ role: "custom", attribution: "user" }],
		],
		[
			"a compaction summary",
			{ ...base, type: "compaction", summary: "did stuff", firstKeptEntryId: "a", tokensBefore: 1234 },
			[{ role: "compactionSummary" }],
		],
		["nothing for state-only entries", { ...base, type: "model_change", model: "anthropic/x" }, []],
	])("projects %s", (_label, entry, expected) => {
		expect(sessionEntryToContextMessages(entry)).toMatchObject(expected);
	});
});
