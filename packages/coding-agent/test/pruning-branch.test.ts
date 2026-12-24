import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { expect, test } from "bun:test";
import { getPruningBranch } from "../src/session/pruning-branch";
import type { SessionEntry, SessionMessageEntry } from "../src/session/session-entries";

function fixture(entries: SessionEntry[]) {
	const byId = new Map(entries.map(entry => [entry.id, entry]));
	const reads: string[] = [];
	return {
		reads,
		getLeafId: () => entries.at(-1)?.id ?? null,
		getEntry(id: string) {
			reads.push(id);
			return byId.get(id);
		},
	};
}

const timestamp = new Date(0).toISOString();
function note(id: string, parentId: string | null): SessionEntry {
	return { id, parentId, timestamp, type: "custom", customType: "test", data: {} };
}
function message(id: string, parentId: string | null, body: SessionMessageEntry["message"]): SessionMessageEntry {
	return { id, parentId, timestamp, type: "message", message: body };
}
function compact(
	id: string,
	parentId: string,
	firstKeptEntryId: string,
	preserveData?: Record<string, unknown>,
): SessionEntry {
	return {
		id,
		parentId,
		timestamp,
		type: "compaction",
		summary: "summary",
		firstKeptEntryId,
		tokensBefore: 100,
		...(preserveData ? { preserveData } : {}),
	};
}

test("does not read summarized entries before a valid boundary", () => {
	const source = fixture([
		note("old", null),
		note("kept", "old"),
		compact("compact", "kept", "kept"),
		note("tail", "compact"),
	]);
	expect(getPruningBranch(source).entries.map(entry => entry.id)).toEqual(["kept", "compact", "tail"]);
	expect(source.reads).toEqual(["tail", "compact", "kept"]);
});

test("resolves a pre-boundary call lazily only when asked", () => {
	const call = message("call", "old", {
		role: "assistant",
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		stopReason: "toolUse",
		timestamp: 0,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		content: [{ type: "toolCall", id: "read-call", name: "read", arguments: { path: "SKILL.md" } }],
	});
	const result = message("result", "call", {
		role: "toolResult",
		toolCallId: "read-call",
		toolName: "read",
		content: [{ type: "text", text: "protected instructions" }],
		isError: false,
		timestamp: 0,
	});
	const source = fixture([note("old", null), call, result, compact("compact", "result", "result")]);
	const branch = getPruningBranch(source);
	expect(branch.entries.map(entry => entry.id)).toEqual(["result", "compact"]);
	expect(source.reads).toEqual(["compact", "result"]);
	expect(branch.resolvePrefixToolCall("read-call")?.id).toBe("read-call");
	expect(source.reads).toEqual(["compact", "result", "call"]);
	expect(branch.resolvePrefixToolCall("read-call")?.id).toBe("read-call");
	expect(source.reads).toEqual(["compact", "result", "call"]);
});

test("walks past a compaction the reading model cannot replay", () => {
	const claude = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!claude) throw new Error("Expected bundled Anthropic model");
	const entries = [
		note("oldest", null),
		note("kept-older", "oldest"),
		compact("older-compact", "kept-older", "kept-older"),
		note("between", "older-compact"),
		compact("remote-compact", "between", "between", {
			openaiRemoteCompaction: { provider: "openai", replacementHistory: [{ type: "compaction" }] },
		}),
		note("tail", "remote-compact"),
	];
	const source = fixture(entries);
	expect(getPruningBranch(source, claude).entries.map(entry => entry.id)).toEqual([
		"kept-older",
		"older-compact",
		"between",
		"remote-compact",
		"tail",
	]);
	expect(source.reads).not.toContain("oldest");
});

test("preserves the whole branch without a compaction or with a missing boundary", () => {
	const entries = [note("old", null), note("tail", "old")];
	const whole = getPruningBranch(fixture(entries));
	expect(whole.entries).toEqual(entries);
	expect(whole.resolvePrefixToolCall("missing")).toBeUndefined();
	const invalidBoundary = [...entries, compact("compact", "tail", "missing")];
	expect(getPruningBranch(fixture(invalidBoundary)).entries).toEqual(invalidBoundary);
});
