import { describe, expect, test } from "bun:test";
import { DEFAULT_COMPACTION_SETTINGS, prepareCompaction, type SessionEntry } from "@oh-my-pi/pi-agent-core/compaction";
import { createAssistantMessage, createUserMessage } from "./helpers";

let seq = 0;
const base = () => ({ id: `e${seq++}`, parentId: null, timestamp: new Date().toISOString() });
const user = (text: string): SessionEntry => ({ ...base(), type: "message", message: createUserMessage(text) });
const assistant = (text: string): SessionEntry => ({
	...base(),
	type: "message",
	message: createAssistantMessage([{ type: "text", text }]),
});
const turn = (text: string) => [user(text), assistant(`${text} answer`)];
const resetBoundary = (): SessionEntry => ({ ...base(), type: "reset_boundary" });
const compaction = (summary: string, firstKeptEntryId: string): SessionEntry => ({
	...base(),
	type: "compaction",
	summary,
	firstKeptEntryId,
	tokensBefore: 0,
});

function prepare(entries: SessionEntry[]) {
	const prep = prepareCompaction(entries, { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 });
	if (!prep) throw new Error("expected a compaction preparation");
	return {
		previousSummary: prep.previousSummary,
		summarized: JSON.stringify(prep.messagesToSummarize),
		kept: JSON.stringify([...(prep.turnPrefixMessages ?? []), ...(prep.recentMessages ?? [])]),
	};
}

/** A native Anthropic compaction that kept no entry and summarized the history through `snapshotId`. */
const nativeCompaction = (summary: string, snapshotId: string): SessionEntry => ({
	...base(),
	type: "compaction",
	summary,
	firstKeptEntryId: "",
	providerReplayThroughEntryId: snapshotId,
	tokensBefore: 0,
	preserveData: { anthropicCompaction: { provider: "anthropic", content: summary, signature: "sig" } },
});

describe("prepareCompaction reset boundary", () => {
	test("does not resurrect pre-clear turns into the summary", () => {
		const prep = prepare([
			...turn("PRECLEAR"),
			resetBoundary(),
			...turn("POSTCLEAR first"),
			...turn("POSTCLEAR second"),
		]);
		expect(prep.summarized).not.toContain("PRECLEAR");
		expect(prep.kept).not.toContain("PRECLEAR");
		expect(prep.summarized).toContain("POSTCLEAR first");
	});

	test("a reset boundary after the last compaction drops that compaction's summary reuse", () => {
		const prep = prepare([
			...turn("OLD"),
			compaction("OLD SUMMARY", "kept-old"),
			...turn("MIDCLEAR"),
			resetBoundary(),
			...turn("POST first"),
			...turn("POST second"),
		]);
		expect(prep.previousSummary).toBeUndefined();
		expect(prep.summarized).not.toContain("MIDCLEAR");
		expect(prep.summarized).not.toContain("OLD");
		expect(prep.summarized).toContain("POST first");
	});

	test("a reset boundary before the last compaction is superseded by it", () => {
		const [midUser, midAssistant] = turn("MID user");
		const prep = prepare([
			user("PRE user"),
			resetBoundary(),
			midUser,
			midAssistant,
			compaction("KEEP SUMMARY", midUser.id),
			...turn("TAIL one"),
			...turn("TAIL two"),
		]);
		expect(prep.previousSummary).toBe("KEEP SUMMARY");
		expect(prep.summarized).toContain("TAIL one");
		expect(prep.summarized).toContain("MID user answer");
		expect(prep.summarized).not.toContain("PRE user");
	});

	// The context sends a compaction's retained tail from where that tail starts, before an older reset
	// too, so the next compaction must cover the tail and the turns between the reset and the compaction.
	test("a compaction whose kept tail starts before the reset still covers that tail", () => {
		const keptBeforeReset = assistant("PRE kept answer");
		const entries: SessionEntry[] = [
			user("PRE request"),
			keptBeforeReset,
			resetBoundary(),
			user("LIVE request"),
			assistant("LIVE answer"),
			compaction("KEEP SUMMARY", keptBeforeReset.id),
			user("TAIL one"),
			assistant("TAIL one answer"),
			user("TAIL two"),
			assistant("TAIL two answer"),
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

	// The prompt sends every turn after the snapshot of a compaction that kept nothing, those before
	// the reset included, so the next compaction must cover them.
	test("a compaction that kept nothing and ran across the reset still covers the turns after its snapshot", () => {
		const snapshot = user("PRE snapshot request");
		const prep = prepare([
			snapshot,
			assistant("PRE answer after the snapshot"),
			resetBoundary(),
			user("LIVE request"),
			assistant("LIVE answer"),
			nativeCompaction("NATIVE SUMMARY", snapshot.id),
			...turn("TAIL one"),
			...turn("TAIL two"),
		]);
		expect(prep.previousSummary).toBe("NATIVE SUMMARY");
		const covered = prep.summarized + prep.kept;
		expect(covered).toContain("LIVE request");
		expect(covered).toContain("LIVE answer");
		expect(covered).toContain("PRE answer after the snapshot");
	});
});
