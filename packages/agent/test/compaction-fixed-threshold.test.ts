import { describe, expect, it } from "bun:test";
import {
	type CompactionSettings,
	resolveBudgetReserveTokens,
	resolveThresholdTokens,
	shouldCompact,
} from "@oh-my-pi/pi-agent-core/compaction/compaction";

const fixed = (thresholdTokens: number, extra: Partial<CompactionSettings> = {}): CompactionSettings => ({
	enabled: true,
	thresholdPercent: -1,
	thresholdTokens,
	keepRecentTokens: 20000,
	...extra,
});

describe("fixed compaction trigger near the window", () => {
	// A provider capping the model below the configured trigger (Factory serves Kimi K3 with 196,608).
	const window = 196_608;
	// max(floor(196608 * 0.15), 16384) = 29,491 reserved for the next prompt and response.
	const budget = window - 29_491;

	it.each([
		// At or past the window: the window less its reserve, the budget the reserve-based default (-1) uses.
		[window, fixed(300_000), budget],
		[window, fixed(window), budget],
		[window, fixed(-1), budget],
		// Below the window: exact.
		[window, fixed(window - 1), window - 1],
		[window, fixed(budget + 1), budget + 1],
		[window, fixed(100_000), 100_000],
		[1_000_000, fixed(300_000), 300_000],
		// An explicit reserve is the budget.
		[200_000, fixed(250_000, { reserveTokens: 50_000 }), 150_000],
		[200_000, fixed(180_000, { reserveTokens: 50_000 }), 180_000],
		// Small windows fall back to the 15% reserve: floor(16385 * 0.15) = 2,457, not the default 16,384.
		[16_385, fixed(20_000), 13_928],
		[16_385, fixed(10_000), 10_000],
		// Degenerate windows stay strictly below the window and never go negative.
		[2, fixed(5), 1],
		[1, fixed(5), 0],
	])("window %d resolves %o to %d", (contextWindow, settings, expected) => {
		expect(resolveThresholdTokens(contextWindow, settings)).toBe(expected);
	});

	it("reserves 15% of the window and compacts past the budget", () => {
		expect(resolveBudgetReserveTokens(window, fixed(300_000))).toBe(29_491);
		expect(resolveBudgetReserveTokens(16_385, fixed(20_000))).toBe(2_457);
		expect(shouldCompact(budget, window, fixed(300_000))).toBe(false);
		expect(shouldCompact(budget + 1, window, fixed(300_000))).toBe(true);
	});
});
