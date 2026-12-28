import { describe, expect, it } from "bun:test";
import { parseTurnBudget } from "@oh-my-pi/pi-coding-agent/modes/turn-budget";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

describe("parseTurnBudget", () => {
	it.each([
		// k/m multipliers, plain counts, decimals
		["+500k", 500_000, false],
		["+2m", 2_000_000, false],
		["+1500", 1_500, false],
		["+1.5k", 1_500, false],
		// hard only with a trailing !, directive embedded in a sentence
		["+500k!", 500_000, true],
		["audit this thoroughly +250k!", 250_000, true],
		["be exhaustive +500k please", 500_000, false],
	])("parses %p", (input, total, hard) => {
		expect(parseTurnBudget(input)).toEqual({ total, hard });
	});

	// `+` glued to a non-numeric or trailing garbage must not match.
	it.each(["nothing here", "version 1.2.3", "+0", "c++ stuff", "+500kfoo"])("ignores %p", input => {
		expect(parseTurnBudget(input)).toBeNull();
	});
});

describe("SessionManager turn budget accounting", () => {
	it("snapshots a window, accrues eval-subagent output, ignores bad deltas, and resets on a directive-less window", () => {
		const sm = SessionManager.inMemory();
		sm.beginTurnBudget(100_000, true);
		expect(sm.getTurnBudget()).toEqual({ total: 100_000, spent: 0, hard: true });
		sm.recordEvalSubagentOutput(3_000);
		sm.recordEvalSubagentOutput(1_500);
		sm.recordEvalSubagentOutput(0);
		sm.recordEvalSubagentOutput(Number.NaN);
		expect(sm.getTurnBudget()).toEqual({ total: 100_000, spent: 4_500, hard: true });

		sm.beginTurnBudget(null, false);
		expect(sm.getTurnBudget()).toEqual({ total: null, spent: 0, hard: false });
	});
});
