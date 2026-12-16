/**
 * Linear usage pace for windowed limits (idea from steipete/CodexBar).
 *
 * Assumes usage should spread evenly over the window: halfway to the reset,
 * half the allowance is the "expected" spend. The current burn rate projects
 * when the allowance runs out.
 */
import type { UsageLimit } from "../usage";
import { resolveUsedFraction } from "../usage";

export type UsagePaceStage = "on_track" | "ahead" | "behind";

export interface UsagePace {
	/** `ahead` burns faster than linear, `behind` slower. */
	stage: UsagePaceStage;
	/** `actualUsedPercent - expectedUsedPercent`; positive is ahead of pace. */
	deltaPercent: number;
	/** Linear share of the window elapsed so far (0..100). */
	expectedUsedPercent: number;
	/** Used share of the allowance, clamped to 0..100. */
	actualUsedPercent: number;
	/** Time until the allowance runs out at the current rate; 0 when exhausted, absent when it lasts to the reset. */
	etaMs?: number;
	willLastToReset: boolean;
}

/** Percentage points either side of linear still counted as on track. */
const ON_TRACK_TOLERANCE = 5;

/**
 * Linear pace for a limit, or undefined unless it has a known used fraction and a
 * window with both `durationMs` and a future `resetsAt` inside that duration.
 */
export function computeUsagePace(limit: UsageLimit, nowMs: number): UsagePace | undefined {
	const durationMs = limit.window?.durationMs;
	const resetsAt = limit.window?.resetsAt;
	if (durationMs === undefined || resetsAt === undefined || !(durationMs > 0)) return undefined;
	const untilResetMs = resetsAt - nowMs;
	if (!(untilResetMs > 0) || untilResetMs > durationMs) return undefined;
	const fraction = resolveUsedFraction(limit);
	if (fraction === undefined) return undefined;

	const elapsedMs = durationMs - untilResetMs;
	const actual = Math.min(Math.max(fraction * 100, 0), 100);
	// Spend at the very start of a window has no measurable rate.
	if (elapsedMs === 0 && actual > 0) return undefined;
	const expected = (elapsedMs / durationMs) * 100;
	const delta = actual - expected;
	const stage = Math.abs(delta) <= ON_TRACK_TOLERANCE ? "on_track" : delta > 0 ? "ahead" : "behind";

	let etaMs: number | undefined;
	if (actual >= 100) {
		etaMs = 0;
	} else if (actual > 0) {
		const projectedMs = ((100 - actual) * elapsedMs) / actual;
		if (projectedMs < untilResetMs) etaMs = projectedMs;
	}
	return {
		stage,
		deltaPercent: delta,
		expectedUsedPercent: expected,
		actualUsedPercent: actual,
		etaMs,
		willLastToReset: etaMs === undefined,
	};
}

/** Bar fill fractions (0..1): what is used and, when pace is known, the linear expectation. */
export function dualBarFractions(limit: UsageLimit, nowMs: number): { used?: number; expected?: number } {
	const used = resolveUsedFraction(limit);
	const pace = limit.pace ?? computeUsagePace(limit, nowMs);
	return {
		used: used === undefined ? undefined : Math.min(Math.max(used, 0), 1),
		expected: pace && pace.expectedUsedPercent / 100,
	};
}

/** Copy of `report` with `pace` attached to every limit that has one; the input is not mutated. */
export function enrichReportWithPace<T extends { limits: UsageLimit[] }>(report: T, nowMs: number): T {
	return {
		...report,
		limits: report.limits.map(limit => {
			const pace = computeUsagePace(limit, nowMs);
			return pace ? { ...limit, pace } : limit;
		}),
	};
}
