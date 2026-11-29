import { describe, expect, test } from "bun:test";
import {
	type CompactionEntry,
	DEFAULT_COMPACTION_SETTINGS,
	prepareCompaction,
	type SessionEntry,
} from "@oh-my-pi/pi-agent-core/compaction";
import { createAssistantMessage, createUserMessage } from "./helpers";

let seq = 0;
function base(type: string) {
	const id = `e${seq++}`;
	return { id, parentId: null, timestamp: new Date().toISOString(), type };
}
function userEntry(text: string): SessionEntry {
	return { ...base("message"), type: "message", message: createUserMessage(text) };
}
function assistantEntry(text: string): SessionEntry {
	return {
		...base("message"),
		type: "message",
		message: createAssistantMessage([{ type: "text", text }]),
	};
}
function resetBoundary(): SessionEntry {
	return { ...base("reset_boundary"), type: "reset_boundary" };
}
function compaction(summary: string, firstKeptEntryId: string): SessionEntry {
	const entry: CompactionEntry = {
		...base("compaction"),
		type: "compaction",
		summary,
		firstKeptEntryId,
		tokensBefore: 0,
	};
	return entry;
}

describe("prepareCompaction reset boundary", () => {
	test("does not resurrect pre-clear turns into the summary", () => {
		const entries: SessionEntry[] = [
			userEntry("PRECLEAR user request"),
			assistantEntry("PRECLEAR assistant answer"),
			resetBoundary(),
			userEntry("POSTCLEAR first request"),
			assistantEntry("POSTCLEAR first answer"),
			userEntry("POSTCLEAR second request"),
			assistantEntry("POSTCLEAR second answer"),
		];
		const prep = prepareCompaction(entries, { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 });
		expect(prep).toBeDefined();
		const summarized = JSON.stringify(prep?.messagesToSummarize ?? []);
		const kept = JSON.stringify([...(prep?.turnPrefixMessages ?? []), ...(prep?.recentMessages ?? [])]);
		expect(summarized).not.toContain("PRECLEAR");
		expect(kept).not.toContain("PRECLEAR");
		expect(summarized).toContain("POSTCLEAR first");
	});

	test("a reset boundary after the last compaction drops that compaction's summary reuse", () => {
		const entries: SessionEntry[] = [
			userEntry("OLD user"),
			assistantEntry("OLD assistant"),
			compaction("OLD SUMMARY", "kept-old"),
			userEntry("MIDCLEAR user"),
			assistantEntry("MIDCLEAR assistant"),
			resetBoundary(),
			userEntry("POST first"),
			assistantEntry("POST first answer"),
			userEntry("POST second"),
			assistantEntry("POST second answer"),
		];
		const prep = prepareCompaction(entries, { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 });
		expect(prep).toBeDefined();
		// The cleared compaction is not reused as previous context.
		expect(prep?.previousSummary).toBeUndefined();
		const summarized = JSON.stringify(prep?.messagesToSummarize ?? []);
		expect(summarized).not.toContain("MIDCLEAR");
		expect(summarized).not.toContain("OLD");
		expect(summarized).toContain("POST first");
	});

	test("a reset boundary before the last compaction is superseded by it", () => {
		const keptUser = userEntry("MID user");
		const keptAssistant = assistantEntry("MID assistant");
		const entries: SessionEntry[] = [
			userEntry("PRE user"),
			resetBoundary(),
			keptUser,
			keptAssistant,
			compaction("KEEP SUMMARY", keptUser.id),
			userEntry("TAIL one"),
			assistantEntry("TAIL one answer"),
			userEntry("TAIL two"),
			assistantEntry("TAIL two answer"),
		];
		const prep = prepareCompaction(entries, { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 });
		expect(prep).toBeDefined();
		// Compaction after the boundary wins: its summary is still reused.
		expect(prep?.previousSummary).toBe("KEEP SUMMARY");
		const summarized = JSON.stringify(prep?.messagesToSummarize ?? []);
		expect(summarized).toContain("TAIL one");
		expect(summarized).toContain("MID user");
		expect(summarized).toContain("MID assistant");
		expect(summarized).not.toContain("PRE user");
	});

	// The context sends a compaction's retained tail from where that tail starts, before an older reset
	// too, so the next compaction must cover the tail and the turns between the reset and the compaction.
	test("a compaction whose kept tail starts before the reset still covers that tail", () => {
		const keptBeforeReset = assistantEntry("PRE kept answer");
		const entries: SessionEntry[] = [
			userEntry("PRE request"),
			keptBeforeReset,
			resetBoundary(),
			userEntry("LIVE request"),
			assistantEntry("LIVE answer"),
			compaction("KEEP SUMMARY", keptBeforeReset.id),
			userEntry("TAIL one"),
			assistantEntry("TAIL one answer"),
			userEntry("TAIL two"),
			assistantEntry("TAIL two answer"),
		];
		const prep = prepareCompaction(entries, { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 });
		expect(prep?.previousSummary).toBe("KEEP SUMMARY");
		const covered = JSON.stringify([
			...(prep?.messagesToSummarize ?? []),
			...(prep?.turnPrefixMessages ?? []),
			...(prep?.recentMessages ?? []),
		]);
		expect(covered).toContain("LIVE request");
		expect(covered).toContain("LIVE answer");
		expect(covered).toContain("PRE kept answer");
		// The previous summary already covers what came before the kept tail.
		expect(covered).not.toContain("PRE request");
	});
});
