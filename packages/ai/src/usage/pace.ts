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
	/**
	 * Time until the allowance runs out at the current rate, counted from when the row was measured
	 * (`limit.sampledAt`, else the report's `fetchedAt`), not from now. 0 when exhausted (by amount or
	 * by provider status), absent when it lasts to the reset.
	 */
	etaMs?: number;
	willLastToReset: boolean;
}

/** Percentage points either side of linear still counted as on track. */
const ON_TRACK_TOLERANCE = 5;
/** Float slack so `0.55 * 100` against an expected 50 still counts as on the boundary. */
const TOLERANCE_EPSILON = 1e-9;
/** Float slack (ms) so an exactly linear burn projects to the reset, not just before it. */
const RESET_EPSILON_MS = 1e-3;
const NOMINAL_MONTH_MS = 30 * 86_400_000;
/** Share of the window (percent) that must elapse before spend, often a rounded whole percent, measures a rate. */
const MIN_EXPECTED_PERCENT = 3;

/**
 * Linear pace for a limit at `atMs`, or undefined unless it has a known used fraction and
 * a full-reset window: a `durationMs` plus a future `resetsAt` inside that duration.
 * A length in whole multiples of 30 days is usually a nominal month whose real start is unknown,
 * and windows whose `resetLabel` names an incremental step (regen ticks, rolling expiry) never
 * reset the whole allowance at `resetsAt`, so neither gets a pace. Nor does the start of a window,
 * unless the allowance is already exhausted.
 */
export function computeUsagePace(limit: UsageLimit, atMs: number): UsagePace | undefined {
	const window = limit.window;
	if (!window || (window.resetLabel !== undefined && window.resetLabel !== "resets")) return undefined;
	const { durationMs, resetsAt } = window;
	if (durationMs === undefined || resetsAt === undefined || !(durationMs > 0)) return undefined;
	if (durationMs % NOMINAL_MONTH_MS === 0) return undefined;
	const untilResetMs = resetsAt - atMs;
	if (!(untilResetMs > 0) || untilResetMs > durationMs) return undefined;
	const fraction = resolveUsedFraction(limit);
	if (fraction === undefined) return undefined;

	const elapsedMs = durationMs - untilResetMs;
	const actual = Math.min(Math.max(fraction * 100, 0), 100);
	const exhausted = isUsageLimitExhausted(limit);
	// A full counter the provider still accepts requests on (a rounded 100%) supports no ETA.
	if (actual >= 100 && !exhausted) return undefined;
	const expected = (elapsedMs / durationMs) * 100;
	if (expected < MIN_EXPECTED_PERCENT && !exhausted) return undefined;
	const delta = actual - expected;
	const stage =
		Math.abs(delta) <= ON_TRACK_TOLERANCE + TOLERANCE_EPSILON ? "on_track" : delta > 0 ? "ahead" : "behind";

	let etaMs: number | undefined;
	if (exhausted) {
		etaMs = 0;
	} else if (actual > 0) {
		const projectedMs = ((100 - actual) * elapsedMs) / actual;
		if (projectedMs < untilResetMs - RESET_EPSILON_MS) etaMs = projectedMs;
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

/**
 * Pace of a limit from a report fetched at `fetchedAt`, projected at the limit's own sample
 * time (`limit.sampledAt`, else `fetchedAt`); undefined once its window has reset by `nowMs`.
 */
export function resolveSampledPace(limit: UsageLimit, fetchedAt: number, nowMs: number): UsagePace | undefined {
	const resetsAt = limit.window?.resetsAt;
	if (resetsAt === undefined || resetsAt <= nowMs) return undefined;
	return computeUsagePace(limit, limit.sampledAt ?? fetchedAt);
}

/**
 * Copy of `report` with each limit's {@link resolveSampledPace} attached as `pace`; limits
 * without one lose a previously attached `pace`. The input is not mutated.
 */
export function enrichReportWithPace<T extends { fetchedAt: number; limits: UsageLimit[] }>(
	report: T,
	nowMs: number,
): T {
	return {
		...report,
		limits: report.limits.map(limit => {
			const pace = resolveSampledPace(limit, report.fetchedAt, nowMs);
			if (pace) return { ...limit, pace };
			if (limit.pace === undefined) return limit;
			const { pace: _expired, ...rest } = limit;
			return rest;
		}),
	};
}
