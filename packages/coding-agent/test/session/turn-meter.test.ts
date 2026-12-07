import { describe, expect, it } from "bun:test";
import type {
	CompactionEntry,
	CustomMessageEntry,
	ResetBoundaryEntry,
	SessionEntry,
	SessionMessageEntry,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	buildTurnMeterMessage,
	formatTurnMeter,
	restoreTurnMeterState,
	TURN_METER_MESSAGE_TYPE,
	type TurnMeterSnapshot,
} from "@oh-my-pi/pi-coding-agent/session/turn-meter";

const snapshot: TurnMeterSnapshot = {
	turn: 12,
	contextTokens: 48_200,
	contextWindow: 200_000,
	inputTokens: 210_400,
	cachedTokens: 185_000,
	outputTokens: 9_100,
	costUsd: 0.42,
	elapsedMs: 204_000,
};

describe("formatTurnMeter", () => {
	it("renders every field on one line", () => {
		expect(formatTurnMeter(snapshot)).toBe(
			"[meter] turn 12 | context 48K/200K (24%) | in 210K (cached 185K, 88%) out 9.1K | $0.42 | 3.4m",
		);
	});

	it.each([undefined, 0, -1])("omits the window and fullness when the window is %p", contextWindow => {
		expect(formatTurnMeter({ ...snapshot, contextWindow })).toContain("| context 48K | in");
	});

	it.each([undefined, 0, Number.NaN, Number.POSITIVE_INFINITY])("omits the cost when it is %p", costUsd => {
		expect(formatTurnMeter({ ...snapshot, costUsd })).toEndWith("out 9.1K | 3.4m");
	});

	it("keeps sub-cent costs visible", () => {
		expect(formatTurnMeter({ ...snapshot, costUsd: 0.0042 })).toContain("| $0.0042 |");
	});

	it.each([
		[0, "0s"],
		[45_000, "45s"],
		[59_400, "59s"],
		// Rounds to a full minute rather than printing "60s".
		[59_600, "1.0m"],
		[204_000, "3.4m"],
		// Rounds to a full hour rather than printing "60.0m".
		[3_598_000, "1.0h"],
		[9_000_000, "2.5h"],
	])("formats %pms elapsed as %s", (elapsedMs, expected) => {
		expect(formatTurnMeter({ ...snapshot, elapsedMs })).toEndWith(`| ${expected}`);
	});

	it("scales token counts to plain, K, and M units", () => {
		const line = formatTurnMeter({
			...snapshot,
			contextTokens: 850,
			inputTokens: 1_200_000,
			cachedTokens: 4_200,
			outputTokens: 999,
		});

		expect(line).toContain("context 850/200K (0%)");
		expect(line).toContain("in 1.2M (cached 4.2K, 0%) out 999");
	});

	it("shows cached tokens without a ratio when no input was sent", () => {
		expect(formatTurnMeter({ ...snapshot, inputTokens: 0, cachedTokens: 0 })).toContain(
			"| in 0 (cached 0) out 9.1K |",
		);
	});
});

describe("buildTurnMeterMessage", () => {
	it("builds a hidden custom message carrying the meter line and its snapshot", () => {
		expect(buildTurnMeterMessage(snapshot, 1_700_000_000_000)).toEqual({
			role: "custom",
			customType: TURN_METER_MESSAGE_TYPE,
			content: formatTurnMeter(snapshot),
			display: false,
			details: snapshot,
			timestamp: 1_700_000_000_000,
		});
	});
});

describe("restoreTurnMeterState", () => {
	const BASE_MS = 1_700_000_000_000;
	const iso = (ms: number) => new Date(ms).toISOString();

	function userEntry(id: string, ms: number): SessionMessageEntry {
		return {
			type: "message",
			id,
			parentId: null,
			timestamp: iso(ms),
			message: { role: "user", content: [{ type: "text", text: "go" }], timestamp: ms },
		};
	}

	function assistantEntry(
		id: string,
		ms: number,
		stopReason: "toolUse" | "stop" | "error" | "aborted" = "toolUse",
		options: { retryRecovery?: boolean; toolCallIds?: string[] } = {},
	): SessionMessageEntry {
		const toolCalls = (options.toolCallIds ?? []).map(callId => ({
			type: "toolCall" as const,
			id: callId,
			name: "bash",
			arguments: {},
		}));
		return {
			type: "message",
			id,
			parentId: null,
			timestamp: iso(ms),
			message: {
				role: "assistant",
				content: toolCalls.length > 0 ? toolCalls : [{ type: "text", text: "ok" }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "mock",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason,
				...(options.retryRecovery
					? {
							retryRecovery: {
								kind: "auto-retry" as const,
								status: "superseded" as const,
								attempt: 1,
								recovery: "plain" as const,
								note: "retry",
							},
						}
					: {}),
				timestamp: ms,
			},
		};
	}

	function toolResultEntry(id: string, ms: number, toolCallId: string): SessionMessageEntry {
		return {
			type: "message",
			id,
			parentId: null,
			timestamp: iso(ms),
			message: {
				role: "toolResult",
				toolCallId,
				toolName: "bash",
				content: [{ type: "text", text: "done" }],
				isError: false,
				timestamp: ms,
			},
		};
	}

	function meterEntry(id: string, ms: number, turn: number, elapsedMs: number): CustomMessageEntry {
		const details: TurnMeterSnapshot = { ...snapshot, turn, elapsedMs };
		return {
			type: "custom_message",
			id,
			parentId: null,
			timestamp: iso(ms),
			customType: TURN_METER_MESSAGE_TYPE,
			content: formatTurnMeter(details),
			display: false,
			details,
		};
	}

	function resetEntry(id: string, ms: number): ResetBoundaryEntry {
		return { type: "reset_boundary", id, parentId: null, timestamp: iso(ms) };
	}

	function compactionEntry(id: string, ms: number, firstKeptEntryId: string): CompactionEntry {
		return {
			type: "compaction",
			id,
			parentId: null,
			timestamp: iso(ms),
			summary: "summary",
			firstKeptEntryId,
			tokensBefore: 10_000,
		};
	}

	it("returns zero turns and zero elapsed time for empty or config-only branches", () => {
		expect(restoreTurnMeterState([])).toEqual({ turn: 0, elapsedMs: 0 });
		const configOnly: SessionEntry[] = [
			{ type: "model_change", id: "m1", parentId: null, timestamp: iso(BASE_MS), model: "anthropic/claude" },
			{ type: "thinking_level_change", id: "t1", parentId: "m1", timestamp: iso(BASE_MS), thinkingLevel: "high" },
		];
		expect(restoreTurnMeterState(configOnly)).toEqual({ turn: 0, elapsedMs: 0 });
	});

	it("recovers latest persisted meter turn and active elapsed time across final stop turns and compaction", () => {
		const entries: SessionEntry[] = [
			userEntry("u1", BASE_MS + 2_000),
			assistantEntry("a1", BASE_MS + 5_000, "toolUse"),
			meterEntry("m1", BASE_MS + 6_000, 1, 6_000),
			assistantEntry("a2", BASE_MS + 12_000, "toolUse"),
			meterEntry("m2", BASE_MS + 15_000, 2, 15_000),
			compactionEntry("c1", BASE_MS + 16_000, "a2"),
			assistantEntry("a3", BASE_MS + 20_000, "stop"),
		];

		// Final text answer does not advance the tool-turn meter; compaction keeps prior work state.
		expect(restoreTurnMeterState(entries)).toEqual({
			turn: 2,
			elapsedMs: 15_000,
		});

		// Rewinding to turn 1 restores turn 1 and its elapsed time.
		expect(restoreTurnMeterState(entries.slice(0, 3))).toEqual({
			turn: 1,
			elapsedMs: 6_000,
		});
	});

	it("resets counter and clock at reset_boundary and recovers post-reset turns", () => {
		const preReset: SessionEntry[] = [
			userEntry("u1", BASE_MS),
			assistantEntry("a1", BASE_MS + 1_000, "toolUse"),
			meterEntry("m1", BASE_MS + 2_000, 4, 20_000),
			resetEntry("r1", BASE_MS + 50_000),
		];
		expect(restoreTurnMeterState(preReset)).toEqual({ turn: 0, elapsedMs: 0 });

		const postReset: SessionEntry[] = [
			...preReset,
			userEntry("u2", BASE_MS + 60_000),
			assistantEntry("a2", BASE_MS + 62_000, "toolUse"),
			meterEntry("m2", BASE_MS + 65_000, 1, 5_000),
		];
		expect(restoreTurnMeterState(postReset)).toEqual({
			turn: 1,
			elapsedMs: 5_000,
		});
	});

	it("counts completed paired tool-call turns regardless of stopReason and ignores unpaired or retryRecovery turns", () => {
		const noMeters: SessionEntry[] = [
			userEntry("u1", BASE_MS + 1_000),
			// Superseded retryRecovery turn with a paired tool call is ignored.
			assistantEntry("a-retry", BASE_MS + 2_000, "toolUse", { retryRecovery: true, toolCallIds: ["c-retry"] }),
			toolResultEntry("r-retry", BASE_MS + 2_100, "c-retry"),
			// Standard toolUse turn with paired result -> counted.
			assistantEntry("a1", BASE_MS + 3_000, "toolUse", { toolCallIds: ["c1"] }),
			toolResultEntry("r1", BASE_MS + 3_100, "c1"),
			// Adaptive Anthropic response with stopReason === "stop" carrying a paired tool call -> counted!
			assistantEntry("a2", BASE_MS + 4_000, "stop", { toolCallIds: ["c2"] }),
			toolResultEntry("r2", BASE_MS + 4_100, "c2"),
			// Errored or aborted turns with synthetic paired toolResults did not execute tools -> not counted.
			assistantEntry("a-err", BASE_MS + 4_200, "error", { toolCallIds: ["c-err"] }),
			toolResultEntry("r-err", BASE_MS + 4_250, "c-err"),
			assistantEntry("a-abort", BASE_MS + 4_300, "aborted", { toolCallIds: ["c-abort"] }),
			toolResultEntry("r-abort", BASE_MS + 4_350, "c-abort"),
			// Unpaired toolCall (no matching toolResult) -> not counted.
			assistantEntry("a-unpaired", BASE_MS + 4_500, "toolUse", { toolCallIds: ["c-missing"] }),
			// Plain text answer -> not counted.
			assistantEntry("a3", BASE_MS + 5_000, "stop"),
		];
		expect(restoreTurnMeterState(noMeters)).toEqual({
			turn: 2,
			elapsedMs: 0,
		});

		// Trailing un-metered paired tool turn (even with stopReason: "stop") advances persisted meter turn.
		const withTrailing: SessionEntry[] = [
			userEntry("u1", BASE_MS),
			meterEntry("m1", BASE_MS + 10_000, 3, 10_000),
			assistantEntry("a2", BASE_MS + 12_000, "stop", { toolCallIds: ["c-tail"] }),
			toolResultEntry("r2", BASE_MS + 12_100, "c-tail"),
		];
		expect(restoreTurnMeterState(withTrailing)).toEqual({
			turn: 4,
			elapsedMs: 10_000,
		});
	});

	it("restores the persisted active time however long the session sat idle", () => {
		const hourMs = 3_600_000;
		const entries: SessionEntry[] = [
			userEntry("u1", BASE_MS),
			meterEntry("m1", BASE_MS + 120_000, 3, 120_000),
			// Resumed the next morning.
			userEntry("u2", BASE_MS + 16 * hourMs),
		];
		expect(restoreTurnMeterState(entries)).toEqual({ turn: 3, elapsedMs: 120_000 });
	});
});
