import * as AIError from "../error";
import type { UsageLimit, UsageReport } from "../usage";
import { resolveUsedFraction } from "../usage";

/** Float slack so a fraction derived as `used / limit` still reaches a cap it sits exactly on. */
const CAP_BOUNDARY_EPSILON = 1e-9;

function isCapPct(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 100;
}

/**
 * Validate `maxUsedPct` at `path` (e.g. `auth.accountPolicies[0].maxUsedPct`): an object of
 * non-empty usage window ids to percentages in (0, 100]. Returns a copy of the map, or
 * `undefined` when the field is unset. Shared by config loading and live policy updates.
 */
export function parseMaxUsedPct(value: unknown, path: string): Readonly<Record<string, number>> | undefined {
	if (value === undefined) return undefined;
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new AIError.ConfigurationError(`${path} must be an object mapping usage windows to percentages`);
	}
	const caps: Record<string, number> = {};
	for (const [window, pct] of Object.entries(value)) {
		if (window.length === 0) {
			throw new AIError.ConfigurationError(`${path} keys must be non-empty usage window ids`);
		}
		if (!isCapPct(pct)) {
			throw new AIError.ConfigurationError(`${path}.${window} must be a finite number above 0 and at most 100`);
		}
		caps[window] = pct;
	}
	return caps;
}

/** One cap of {@link AuthAccountPolicy.maxUsedPct} that the account's latest usage report has reached. */
export interface UsageCapBreach {
	/** Cap key as configured ("7d"). */
	window: string;
	limitId: string;
	usedFraction: number;
	capPct: number;
	/** Full-window reset (epoch ms) when the provider reports one; omitted for incremental regen ticks. */
	resetsAt?: number;
}

/**
 * The cap that applies to one usage limit: the entry of `caps` keyed by the
 * limit's id with the `${provider}:` prefix stripped (`"7d"` for `anthropic:7d`),
 * or by the full id. When both keys are configured the lower percentage wins.
 * Keys that name no limit, and entries outside (0, 100], match nothing.
 */
export function findUsageCap(
	provider: string,
	caps: Readonly<Record<string, number>> | undefined,
	limit: UsageLimit,
): { window: string; capPct: number } | undefined {
	if (!caps) return undefined;
	const prefix = `${provider}:`;
	const shortId = limit.id.startsWith(prefix) ? limit.id.slice(prefix.length) : undefined;
	let found: { window: string; capPct: number } | undefined;
	for (const [window, capPct] of Object.entries(caps)) {
		if (window !== limit.id && window !== shortId) continue;
		if (!isCapPct(capPct)) continue;
		if (found === undefined || capPct < found.capPct) found = { window, capPct };
	}
	return found;
}

/**
 * Breached caps: limits whose key matches a cap, used fraction at or above
 * `capPct / 100`, and whose window has not reset (`resetsAt` undefined or after
 * `nowMs`). A limit without a measurable used fraction never breaches, nor does
 * a report-less account: unknown usage is not capped.
 */
export function evaluateUsageCaps(
	provider: string,
	caps: Readonly<Record<string, number>> | undefined,
	report: UsageReport | undefined,
	nowMs: number,
): UsageCapBreach[] {
	if (!caps || !report) return [];
	const breaches: UsageCapBreach[] = [];
	for (const limit of report.limits) {
		const cap = findUsageCap(provider, caps, limit);
		if (!cap) continue;
		const usedFraction = resolveUsedFraction(limit);
		if (usedFraction === undefined || !Number.isFinite(usedFraction)) continue;
		// Incremental quota windows (`resetLabel` "regen"/"tick") report their next tick in `resetsAt`:
		// it neither lifts the cap nor bounds the breach, which lasts until usage drops below the cap.
		const resetLabel = limit.window?.resetLabel;
		const incremental = resetLabel === "regen" || resetLabel === "tick";
		const reported = incremental ? undefined : limit.window?.resetsAt;
		const resetsAt = typeof reported === "number" && Number.isFinite(reported) ? reported : undefined;
		if (resetsAt !== undefined && resetsAt <= nowMs) continue;
		if (usedFraction < cap.capPct / 100 - CAP_BOUNDARY_EPSILON) continue;
		breaches.push({
			window: cap.window,
			limitId: limit.id,
			usedFraction,
			capPct: cap.capPct,
			...(resetsAt === undefined ? {} : { resetsAt }),
		});
	}
	return breaches;
}

/**
 * When the account stops being capped: the latest reset among `breaches`, once
 * every one reports its window reset; `undefined` when any does not (or there are none).
 */
export function usageCapLiftsAt(breaches: readonly UsageCapBreach[]): number | undefined {
	if (breaches.length === 0) return undefined;
	let liftsAt = Number.NEGATIVE_INFINITY;
	for (const breach of breaches) {
		if (breach.resetsAt === undefined) return undefined;
		liftsAt = Math.max(liftsAt, breach.resetsAt);
	}
	return liftsAt;
}
