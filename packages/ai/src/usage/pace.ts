/**
 * Linear usage pace for windowed limits (idea from steipete/CodexBar).
 *
 * Assumes usage should spread evenly over the window: halfway to the reset,
 * half the allowance is the "expected" spend. The current burn rate projects
 * when the allowance runs out.
 */
import { isUsageLimitExhausted } from "../auth/usage-report";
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
	/** Time until the allowance runs out at the current rate; 0 when exhausted (by amount or by provider status), absent when it lasts to the reset. */
	etaMs?: number;
	willLastToReset: boolean;
}

/** Percentage points either side of linear still counted as on track. */
const ON_TRACK_TOLERANCE = 5;
/** Float slack so `0.55 * 100` against an expected 50 still counts as on the boundary. */
const TOLERANCE_EPSILON = 1e-9;

/**
 * Linear pace for a limit at `atMs`, or undefined unless it has a known used fraction and
 * a full-reset window: `durationMs` plus a future `resetsAt` inside that duration. Windows
 * whose `resetLabel` names an incremental step (regen ticks, rolling expiry) never reset
 * the whole allowance at `resetsAt`, so they get no pace.
 */
export function computeUsagePace(limit: UsageLimit, atMs: number): UsagePace | undefined {
	const window = limit.window;
	if (!window || (window.resetLabel !== undefined && window.resetLabel !== "resets")) return undefined;
	const { durationMs, resetsAt } = window;
	if (durationMs === undefined || resetsAt === undefined || !(durationMs > 0)) return undefined;
	const untilResetMs = resetsAt - atMs;
	if (!(untilResetMs > 0) || untilResetMs > durationMs) return undefined;
	const fraction = resolveUsedFraction(limit);
	if (fraction === undefined) return undefined;

	const elapsedMs = durationMs - untilResetMs;
	const actual = Math.min(Math.max(fraction * 100, 0), 100);
	// Spend at the very start of a window has no measurable rate.
	if (elapsedMs === 0 && actual > 0) return undefined;
	const exhausted = isUsageLimitExhausted(limit);
	// A full counter the provider still accepts requests on (a rounded 100%) supports no ETA.
	if (actual >= 100 && !exhausted) return undefined;
	const expected = (elapsedMs / durationMs) * 100;
	const delta = actual - expected;
	const stage =
		Math.abs(delta) <= ON_TRACK_TOLERANCE + TOLERANCE_EPSILON ? "on_track" : delta > 0 ? "ahead" : "behind";

	let etaMs: number | undefined;
	if (exhausted) {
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

/** Bar fill fractions (0..1): what is used and, when pace is known at `atMs`, the linear expectation. */
export function dualBarFractions(limit: UsageLimit, atMs: number): { used?: number; expected?: number } {
	const used = resolveUsedFraction(limit);
	const pace = computeUsagePace(limit, atMs);
	return {
		used: used === undefined ? undefined : Math.min(Math.max(used, 0), 1),
		expected: pace && pace.expectedUsedPercent / 100,
	};
}

/**
 * Copy of `report` with each limit's `pace` computed as of when that limit was sampled
 * (`limit.sampledAt`, else `report.fetchedAt`). Limits that are not eligible, or whose window
 * has reset by `nowMs`, lose a previously attached `pace`. The input is not mutated.
 */
export function enrichReportWithPace<T extends { fetchedAt: number; limits: UsageLimit[] }>(
	report: T,
	nowMs: number,
): T {
	return {
		...report,
		limits: report.limits.map(limit => {
			const resetsAt = limit.window?.resetsAt;
			const current = resetsAt !== undefined && resetsAt > nowMs;
			const pace = current ? computeUsagePace(limit, limit.sampledAt ?? report.fetchedAt) : undefined;
			if (pace) return { ...limit, pace };
			if (limit.pace === undefined) return limit;
			const { pace: _expired, ...rest } = limit;
			return rest;
		}),
	};
}
