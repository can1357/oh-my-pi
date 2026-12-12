import { describe, expect, it } from "bun:test";
import {
	type CompactionSettings,
	prepareCompaction,
	resolveThresholdTokens,
} from "@oh-my-pi/pi-agent-core/compaction/compaction";
import type { SessionEntry } from "@oh-my-pi/pi-agent-core/compaction/entries";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { textReply } from "./helpers/tagent2";

const base: CompactionSettings = { enabled: true, thresholdPercent: -1, thresholdTokens: -1, keepRecentTokens: 20000 };
const lowTrigger: CompactionSettings = { ...base, thresholdPercent: 40, reserveTokens: 16_384 };
const window = 1_000_000;
const haiku = (contextWindow: number) => ({ ...getBundledModel("anthropic", "claude-haiku-4-5"), contextWindow });

function userEntry(id: string, parentId: string | null, words: number, index: number): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: new Date(Date.UTC(2026, 9, 1, 0, 0, index)).toISOString(),
		message: { role: "user", content: `${id} ${"word ".repeat(words)}`, timestamp: index },
	};
}

describe("baseWindowTokens", () => {
	it("rescales the reserve and percentage policies from the base", () => {
		// 400K base minus max(15%, 16384) = 340K, instead of the real window's default.
		expect(resolveThresholdTokens(window, { ...base, baseWindowTokens: 400_000 })).toBe(340_000);
		expect(resolveThresholdTokens(window, { ...base, thresholdPercent: 80, baseWindowTokens: 400_000 })).toBe(
			320_000,
		);
	});

	it("caps the bare default on wide windows, but not a configured trigger or base", () => {
		// 1M less its 15% reserve would be 850K; the default stops at 690K.
		expect(resolveThresholdTokens(window, base)).toBe(690_000);
		expect(resolveThresholdTokens(window, { ...base, baseWindowTokens: window })).toBe(850_000);
		expect(resolveThresholdTokens(window, { ...base, thresholdPercent: 90 })).toBe(900_000);
		// A window whose reserve-based trigger sits below the ceiling keeps it.
		expect(resolveThresholdTokens(800_000, base)).toBe(680_000);
	});

	it("leaves a fixed threshold clamped to the real window, not the base", () => {
		expect(resolveThresholdTokens(window, { ...base, thresholdTokens: 500_000, baseWindowTokens: 400_000 })).toBe(
			500_000,
		);
	});

	it("keeps a low percentage trigger and shrinks the kept tail to land in its recovery band", () => {
		// The configured trigger is honored, not raised.
		expect(resolveThresholdTokens(100_000, lowTrigger)).toBe(40_000);

		const entries = Array.from({ length: 12 }, (_, i) => userEntry(`u${i}`, i === 0 ? null : `u${i - 1}`, 2_000, i));
		// 20K of ~2K-token turns would leave the compacted context above 0.8 × 40K once the 16K reserve
		// is counted, compacting again at once; the tail is capped at 32_000 − 16_384 tokens instead.
		const capped = prepareCompaction(entries, lowTrigger, haiku(100_000));
		const uncapped = prepareCompaction(entries, { ...lowTrigger, thresholdPercent: -1 }, haiku(100_000));
		expect(capped!.recentMessages.length).toBeLessThan(uncapped!.recentMessages.length);
		expect(capped!.recentMessages.length).toBeGreaterThan(0);
	});

	it("scopes prepareCompaction usage ratio to post-compaction entries and caps keepRecentTokens on small windows", () => {
		const reply = textReply(`old-assistant ${"word ".repeat(800)}`);
		const stale = {
			...reply,
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-haiku-4-5",
			usage: { ...reply.usage, input: 180_000, output: 1_000, totalTokens: 181_000 },
		};
		const entries: SessionEntry[] = [
			userEntry("pre-u1", null, 800, 0),
			{ type: "message", id: "pre-a1", parentId: "pre-u1", timestamp: "2026-10-01T00:00:01Z", message: stale },
			{
				type: "compaction",
				id: "comp-1",
				parentId: "pre-a1",
				timestamp: "2026-10-01T00:00:02Z",
				summary: "prior summary",
				firstKeptEntryId: "post-u1",
				tokensBefore: 181_000,
			},
			userEntry("post-u1", "comp-1", 5_000, 3),
			userEntry("post-u2", "post-u1", 5_000, 4),
			userEntry("post-u3", "post-u2", 5_000, 5),
		];
		const prep = prepareCompaction(entries, lowTrigger, { ...haiku(32_000), maxTokens: 4_096 });
		// Stale pre-compaction usage (181K) must not leak into tokensBefore after comp-1.
		expect(prep!.tokensBefore).toBe(0);
		// The kept tail lands in the recovery band under the 40% trigger of the 32K window,
		// so only the final ~6K-token message is kept instead of two (~12K).
		expect(prep!.messagesToSummarize).toHaveLength(2);
		expect(prep!.recentMessages).toHaveLength(1);
	});
});
