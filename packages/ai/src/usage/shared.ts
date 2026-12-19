import { toNumber } from "@oh-my-pi/pi-catalog/utils";
import { ProviderHttpError } from "../error/classes";
import type { CredentialRankingStrategy, UsageAmount, UsageStatus } from "../usage";

/** Milliseconds in one hour. */
export const HOUR_MS = 60 * 60 * 1000;

/** Milliseconds in one day. */
export const DAY_MS = 24 * HOUR_MS;

/** Milliseconds in one seven-day week. */
export const WEEK_MS = 7 * DAY_MS;

/** Parses a finite positive epoch timestamp, tolerating seconds or milliseconds. */
export function parsePositiveTimestamp(value: unknown): number | undefined {
	const parsed = toNumber(value);
	if (parsed === undefined || parsed <= 0) return undefined;
	return parsed < 1_000_000_000_000 ? parsed * 1000 : parsed;
}

/** Parses an ISO timestamp into epoch milliseconds. */
export function parseIsoTimestamp(value: unknown): number | undefined {
	if (typeof value !== "string" || !value) return undefined;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/** Maps a used fraction to the quota status, allowing for provider-specific warning thresholds. */
export function usageStatus(usedFraction: number | undefined, warningAt = 0.9): UsageStatus {
	if (usedFraction === undefined) return "unknown";
	if (usedFraction >= 1) return "exhausted";
	if (usedFraction >= warningAt) return "warning";
	return "ok";
}

/** Builds a percent-unit amount from a used percentage, clamped to 0–100; shared by percent-reporting quota endpoints. */
export function percentUsageAmount(usedPercent: number): UsageAmount {
	const clamped = Math.min(Math.max(usedPercent, 0), 100);
	const usedFraction = clamped / 100;
	return {
		used: clamped,
		limit: 100,
		remaining: Math.max(0, 100 - clamped),
		usedFraction,
		remainingFraction: Math.max(0, 1 - usedFraction),
		unit: "percent",
	};
}

/**
 * Throws `ProviderHttpError` for a 401/403 usage response so credential checks flag the key as bad
 * and cached quota is purged; other non-ok statuses stay on the caller's transient (`null`) path.
 */
export function throwOnUsageAuthFailure(response: Response, endpointName: string): void {
	if (response.status === 401 || response.status === 403) {
		throw new ProviderHttpError(
			`${endpointName} usage endpoint returned ${response.status} ${response.statusText}`.trim(),
			response.status,
		);
	}
}

/**
 * Shared multi-key ranking for providers that expose rolling 5h, weekly, and
 * monthly quota windows (OpenCode Go and OpenKodo). Ranks by real headroom on
 * the rolling 5h primary and weekly secondary windows; the monthly window is
 * display-only and excluded from credential-wide exhaustion scope.
 */
export const fiveHourWeeklyRankingStrategy: CredentialRankingStrategy = {
	findWindowLimits: report => ({
		primary: report.limits.find(limit => limit.id === "rolling-5h"),
		secondary: report.limits.find(limit => limit.id === "weekly"),
	}),
	scopeLimits: report => report.limits.filter(limit => limit.id !== "monthly"),
	windowDefaults: {
		primaryMs: 5 * HOUR_MS,
		secondaryMs: 7 * DAY_MS,
	},
};

/**
 * Builds an amount from absolute counters. Without an authoritative
 * `usedFraction`, it derives one from `used / limit` (capped at 1).
 * Undefined fields are omitted rather than emitted as `undefined` keys.
 */
export function buildUsageAmount(args: {
	used: number | undefined;
	limit: number | undefined;
	remaining: number | undefined;
	usedFraction?: number;
	unit: UsageAmount["unit"];
}): UsageAmount {
	let usedFraction = args.usedFraction;
	if (usedFraction === undefined && args.used !== undefined && args.limit !== undefined && args.limit > 0) {
		usedFraction = Math.min(args.used / args.limit, 1);
	}
	const remainingFraction = usedFraction !== undefined ? Math.max(1 - usedFraction, 0) : undefined;
	return {
		...(args.used !== undefined ? { used: args.used } : {}),
		...(args.limit !== undefined ? { limit: args.limit } : {}),
		...(args.remaining !== undefined ? { remaining: args.remaining } : {}),
		...(usedFraction !== undefined ? { usedFraction } : {}),
		...(remainingFraction !== undefined ? { remainingFraction } : {}),
		unit: args.unit,
	};
}
