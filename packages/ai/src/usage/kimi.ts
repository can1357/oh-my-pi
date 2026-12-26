import { providerBaseUrl, providerBaseUrlEnv } from "@oh-my-pi/pi-catalog/compat/providers";
import { toNumber } from "@oh-my-pi/pi-catalog/utils";
import { $env } from "@oh-my-pi/pi-utils";
import { getKimiCommonHeaders } from "../registry/oauth/kimi";
import {
	type CredentialRankingStrategy,
	type UsageAmount,
	type UsageFetchContext,
	type UsageFetchParams,
	type UsageLimit,
	type UsageProvider,
	type UsageReport,
	type UsageWindow,
	type UsageUnit,
	resolveUsedFraction,
} from "../usage";
import { isRecord } from "../utils";
import { parseIsoTimestamp, usageStatus } from "./shared";

// (Refresh is the sole responsibility of AuthStorage; no provider-direct refresh here.)

const USAGE_PATH = "usages";

interface KimiUsagePayload {
	usage?: unknown;
	usages?: unknown;
	limits?: unknown;
	totalQuota?: unknown;
}

type KimiUsageRow = {
	label: string;
	unit: UsageUnit;
	used?: number;
	limit?: number;
	remaining?: number;
	resetsAt?: number;
	window?: UsageWindow;
};

function buildUsageUrl(baseUrl: string): string {
	const normalized = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
	return `${normalized}${USAGE_PATH}`;
}

function parseResetTime(data: Record<string, unknown>, nowMs: number): number | undefined {
	const timeKeys = ["reset_at", "resetAt", "reset_time", "resetTime"] as const;
	for (const key of timeKeys) {
		const value = data[key];
		if (typeof value === "string" && value.trim()) {
			const parsed = parseIsoTimestamp(value);
			if (parsed !== undefined) return parsed;
		}
		if (typeof value === "number" && Number.isFinite(value)) {
			return value > 1_000_000_000_000 ? value : value * 1000;
		}
	}

	const secondsKeys = ["reset_in", "resetIn", "ttl", "window"] as const;
	for (const key of secondsKeys) {
		const seconds = toNumber(data[key]);
		if (seconds !== undefined) return nowMs + seconds * 1000;
	}

	return undefined;
}

function formatDurationLabel(duration: number, timeUnit: string): string | undefined {
	const upper = timeUnit.toUpperCase();
	if (upper.includes("MINUTE")) {
		if (duration >= 60 && duration % 60 === 0) return `${duration / 60}h limit`;
		return `${duration}m limit`;
	}
	if (upper.includes("HOUR")) return `${duration}h limit`;
	if (upper.includes("DAY")) return `${duration}d limit`;
	if (upper.includes("SECOND")) return `${duration}s limit`;
	return undefined;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/**
 * Status-line and ranking consumers match on canonical window ids ("5h",
 * "7d"), so derive the id from the reported span: the 300-minute burst window
 * surfaces as "5h" instead of "300time_unit_minute". Mirrors the
 * intervalWindowId convention in minimax-code.ts.
 */
function canonicalWindowId(durationMs: number): string {
	if (durationMs > 0 && durationMs % DAY_MS === 0) return `${durationMs / DAY_MS}d`;
	if (durationMs > 0 && durationMs % HOUR_MS === 0) return `${durationMs / HOUR_MS}h`;
	const minutes = Math.round(durationMs / MINUTE_MS);
	return minutes > 0 ? `${minutes}m` : "default";
}

function buildWindow(windowData: Record<string, unknown>, nowMs: number): UsageWindow | undefined {
	const duration = toNumber(windowData.duration);
	const timeUnit = typeof windowData.timeUnit === "string" ? windowData.timeUnit : "";
	const label = duration !== undefined && timeUnit ? formatDurationLabel(duration, timeUnit) : undefined;
	const resetsAt = parseResetTime(windowData, nowMs);

	if (duration === undefined && !label && !resetsAt) return undefined;
	let durationMs: number | undefined;
	if (duration !== undefined) {
		if (timeUnit.toUpperCase().includes("MINUTE")) durationMs = duration * MINUTE_MS;
		else if (timeUnit.toUpperCase().includes("HOUR")) durationMs = duration * HOUR_MS;
		else if (timeUnit.toUpperCase().includes("DAY")) durationMs = duration * DAY_MS;
		else if (timeUnit.toUpperCase().includes("WEEK")) durationMs = duration * 7 * DAY_MS;
		else if (timeUnit.toUpperCase().includes("SECOND")) durationMs = duration * 1000;
	}

	return {
		id: durationMs !== undefined ? canonicalWindowId(durationMs) : "default",
		label: label ?? "Usage window",
		durationMs,
		resetsAt,
	};
}

function buildUsageRow(data: Record<string, unknown>, defaultLabel: string, nowMs: number): KimiUsageRow | null {
	const limit = toNumber(data.limit);
	let used = toNumber(data.used);
	const remaining = toNumber(data.remaining);
	if (used === undefined && remaining !== undefined && limit !== undefined) {
		used = limit - remaining;
	}

	if (used === undefined && limit === undefined) return null;
	const resetsAt = parseResetTime(data, nowMs);
	return {
		label:
			typeof data.name === "string" && data.name
				? data.name
				: typeof data.title === "string" && data.title
					? data.title
					: defaultLabel,
		unit: "unknown",
		used,
		limit,
		remaining,
		resetsAt,
	};
}

function buildAggregateUsageRow(key: string, data: Record<string, unknown>, nowMs: number): KimiUsageRow | null {
	const usedRatio = toNumber(data.used_ratio);
	if (usedRatio === undefined) return null;

	const usedFraction = Math.min(Math.max(usedRatio, 0), 1);
	const label = key === "limit_month_total" ? "Monthly total" : key === "limit_month_code" ? "Monthly code" : key;
	const resetsAt = parseResetTime(data, nowMs);
	return {
		label,
		unit: "percent",
		used: usedFraction * 100,
		limit: 100,
		remaining: (1 - usedFraction) * 100,
		resetsAt,
		window: { id: key, label, resetsAt },
	};
}

function buildUsageAmount(row: KimiUsageRow): UsageAmount {
	const amount: UsageAmount = { unit: row.unit };
	if (row.limit !== undefined) amount.limit = row.limit;
	if (row.used !== undefined) amount.used = row.used;
	if (row.remaining !== undefined) amount.remaining = row.remaining;
	if (row.limit !== undefined && row.used !== undefined && row.limit > 0) {
		amount.usedFraction = Math.min(Math.max(row.used / row.limit, 0), 1);
		amount.remainingFraction = Math.min(Math.max((row.limit - row.used) / row.limit, 0), 1);
		amount.remaining = amount.remaining ?? row.limit - row.used;
	}
	return amount;
}

function toUsageLimit(row: KimiUsageRow, provider: string, index: number, accountId?: string): UsageLimit {
	// Kimi puts `resetTime` on the limit `detail`, not on `window`, so a
	// window built from `duration`/`timeUnit` alone carries no resetsAt.
	// Fall back to the row-level reset so `omp usage` can render
	// "resets in …" for the 5h window too.
	const window: UsageWindow | undefined = row.window
		? row.window.resetsAt !== undefined || row.resetsAt === undefined
			? row.window
			: { ...row.window, resetsAt: row.resetsAt }
		: row.resetsAt
			? {
					id: "default",
					label: "Usage window",
					resetsAt: row.resetsAt,
				}
			: undefined;

	const amount = buildUsageAmount(row);
	return {
		id: `${provider}:${index}`,
		label: row.label,
		scope: {
			provider,
			accountId,
			windowId: window?.id,
			shared: true,
		},
		window,
		amount,
		status: usageStatus(amount.usedFraction),
	};
}

function parseUsagePayload(payload: unknown, nowMs: number): { rows: KimiUsageRow[]; raw: KimiUsagePayload } | null {
	if (!isRecord(payload)) return null;
	const data = payload as KimiUsagePayload;
	const rows: KimiUsageRow[] = [];

	if (isRecord(data.usage)) {
		const summary = buildUsageRow(data.usage, "Weekly limit", nowMs);
		if (summary) {
			// Kimi Code's aggregate quota resets weekly, but the payload carries
			// only `resetTime` and no duration. Attach the canonical weekly
			// window explicitly so status-line/ranking consumers recognize it.
			summary.window = { id: "7d", label: "7 Day", resetsAt: summary.resetsAt };
			rows.push(summary);
		}
	}

	if (isRecord(data.totalQuota)) {
		const windowData = isRecord(data.totalQuota.window) ? data.totalQuota.window : {};
		const total = buildUsageRow(data.totalQuota, "Total quota", nowMs);
		if (total) {
			total.window = buildWindow(windowData, nowMs);
			rows.push(total);
		}
	}

	if (Array.isArray(data.limits)) {
		data.limits.forEach((item, idx) => {
			if (!isRecord(item)) return;
			const detail = isRecord(item.detail) ? item.detail : item;
			const windowData = isRecord(item.window) ? item.window : {};
			const label =
				(typeof item.name === "string" && item.name) ||
				(typeof item.title === "string" && item.title) ||
				(typeof item.scope === "string" && item.scope) ||
				(typeof detail.name === "string" && detail.name) ||
				(typeof detail.title === "string" && detail.title) ||
				formatDurationLabel(toNumber(windowData.duration) ?? 0, String(windowData.timeUnit || "")) ||
				`Limit #${idx + 1}`;
			const row = buildUsageRow(detail, label, nowMs);
			if (row) {
				row.window = buildWindow(windowData, nowMs);
				rows.push(row);
			}
		});
	}

	if (isRecord(data.usages)) {
		for (const key in data.usages) {
			const aggregate = data.usages[key];
			if (key === "limit_5h" || !isRecord(aggregate)) continue;
			const row = buildAggregateUsageRow(key, aggregate, nowMs);
			if (row) rows.push(row);
		}
	}

	return { rows, raw: data };
}

function createKimiUsageProvider(id: string): UsageProvider {
	return {
		id,
		supports(params: UsageFetchParams): boolean {
			if (params.provider !== id) return false;
			// `/coding/v1/usages` also accepts a subscription API key
			// (KIMI_API_KEY / KIMI_CODE_GLOBAL_API_KEY) as the bearer, so key-only
			// setups (no /login OAuth) can report quota.
			return params.credential.type === "oauth"
				? Boolean(params.credential.accessToken)
				: Boolean(params.credential.apiKey);
		},
		async fetchUsage(params: UsageFetchParams, ctx: UsageFetchContext): Promise<UsageReport | null> {
			if (params.provider !== id) return null;
			const { credential } = params;
			// OAuth sessions carry the bearer in accessToken; pasted/env keys in apiKey.
			const accessToken = credential.type === "oauth" ? credential.accessToken : credential.apiKey;
			if (!accessToken) return null;

			const nowMs = Date.now();
			// AuthStorage refreshes OAuth credentials pre-emptively (60s skew). If the
			// usage probe lands with an expired token, short-circuit rather than POST
			// the broker sentinel back to Kimi — the next cycle will carry a freshly
			// refreshed credential. API keys have no expiry, so only OAuth is gated.
			if (credential.type === "oauth" && credential.expiresAt !== undefined && credential.expiresAt <= nowMs) {
				ctx.logger?.debug("Kimi usage token expired; skipping probe", { provider: params.provider });
				return null;
			}

			// Base URL and its override env come from the compiled provider entry
			// (`base-url` node in `providers/kimi-code*.kdl`; the env child is
			// declared on the mainland entry only — the official client's override
			// does not fork the global deployment).
			const overrideEnv = providerBaseUrlEnv(id);
			const envBase = overrideEnv ? $env[overrideEnv]?.trim() : undefined;
			const managedBase = providerBaseUrl(id);
			if (!managedBase) {
				ctx.logger?.warn("Kimi usage provider has no managed base URL", { provider: params.provider });
				return null;
			}
			const baseUrl = (params.baseUrl?.trim() || envBase || managedBase).replace(/\/+$/, "");
			const url = buildUsageUrl(baseUrl);
			let payload: unknown;
			try {
				const response = await ctx.fetch(url, {
					headers: {
						...getKimiCommonHeaders(),
						Authorization: `Bearer ${accessToken}`,
					},
					signal: params.signal,
				});
				if (!response.ok) {
					ctx.logger?.warn("Kimi usage request failed", { status: response.status, provider: params.provider });
					return null;
				}
				payload = await response.json();
			} catch (error) {
				ctx.logger?.warn("Kimi usage request error", { provider: params.provider, error: String(error) });
				return null;
			}

			const parsed = parseUsagePayload(payload, nowMs);
			if (!parsed || parsed.rows.length === 0) {
				// `{}` is Kimi's answer for an account without a Kimi Code plan: nothing to meter.
				if (isRecord(payload) && Object.keys(payload).length === 0) {
					ctx.logger?.debug("Kimi account has no Kimi Code plan to meter", { provider: params.provider });
					return null;
				}
				ctx.logger?.warn("Kimi usage response invalid", { provider: params.provider });
				return null;
			}

			const limits = parsed.rows.map((row, index) =>
				toUsageLimit(row, params.provider, index, credential.accountId),
			);

			const report: UsageReport = {
				provider: params.provider,
				fetchedAt: nowMs,
				limits,
				metadata: {
					accountId: credential.accountId,
					endpoint: url,
				},
				raw: parsed.raw,
			};

			return report;
		},
	};
}

export const kimiUsageProvider = createKimiUsageProvider("kimi-code");
export const kimiGlobalUsageProvider = createKimiUsageProvider("kimi-code-global");

/** Monthly aggregate meters; they share one billing-period reset. */
const MONTHLY_WINDOW_IDS = new Set(["limit_month_total", "limit_month_code"]);
/** Subscription windows a live report can vouch for, whatever the model. */
const HEALING_WINDOW_IDS = new Set(["5h", "7d", ...MONTHLY_WINDOW_IDS]);

/** Ranks Kimi OAuth accounts by the canonical 5-hour and 7-day quota windows. */
export const kimiRankingStrategy: CredentialRankingStrategy = {
	// Kimi quota blocks predate scoping and sit on the bare provider key.
	healsGlobalBlocks: true,
	findWindowLimits: report => ({
		primary: report.limits.find(limit => limit.window?.id === "5h"),
		secondary: report.limits.find(limit => limit.window?.id === "7d"),
	}),
	scopeLimits: report => report.limits.filter(limit => limit.window?.id === "5h" || limit.window?.id === "7d"),
	// All meters above write the same unscoped block, and a monthly 403 leaves
	// that block while /usages can still answer a healthy week, so a report
	// vouches for recovery only when every window is quantitative AND complete:
	// the weekly window plus both monthly meters, with the burst window either
	// reported or provably unspent (a 0% week cannot hide a spent burst).
	// Anything less must match the stored deadline to lift the block, and a
	// lone monthly meter cannot match on its own — it shares the monthly
	// billing reset with whichever sibling meter the report omitted.
	healableBlockScopes(report) {
		const gatingLimits = report.limits.filter(limit => HEALING_WINDOW_IDS.has(limit.window?.id ?? ""));
		if (gatingLimits.length === 0) return [];
		if (gatingLimits.some(limit => limit.status === "unknown" || resolveUsedFraction(limit) === undefined)) {
			return [];
		}
		const hasWindow = (windowId: string) => gatingLimits.some(limit => limit.window?.id === windowId);
		const weekly = gatingLimits.find(limit => limit.window?.id === "7d");
		const hasBothMonthly = hasWindow("limit_month_total") && hasWindow("limit_month_code");
		if (weekly !== undefined && hasBothMonthly && (hasWindow("5h") || resolveUsedFraction(weekly) === 0)) {
			return [{ blockScope: "", limits: gatingLimits }];
		}
		const limits = hasBothMonthly
			? gatingLimits
			: gatingLimits.map(limit =>
					MONTHLY_WINDOW_IDS.has(limit.window?.id ?? "")
						? { ...limit, scope: { ...limit.scope, shared: false } }
						: limit,
				);
		return [{ blockScope: "", limits, resetMatchRequired: true }];
	},
	windowDefaults: {
		primaryMs: 5 * HOUR_MS,
		secondaryMs: 7 * DAY_MS,
	},
};
