import { quotaTierFor } from "@oh-my-pi/pi-catalog/compat/behavior";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { toNumber } from "@oh-my-pi/pi-catalog/utils";
import { factoryDroidApiBaseUrl, factoryDroidClientHeaders } from "@oh-my-pi/pi-catalog/wire/factory-droid";
import { ProviderHttpError } from "../error";
import type {
	CredentialRankingContext,
	CredentialRankingStrategy,
	UsageAmount,
	UsageFetchContext,
	UsageFetchParams,
	UsageLimit,
	UsageProvider,
	UsageReport,
	UsageWindow,
} from "../usage";
import { isRecord } from "../utils";
import {
	buildUsageAmount,
	DAY_MS,
	HOUR_MS,
	parseIsoTimestamp,
	parsePositiveTimestamp,
	throwOnUsageAuthFailure,
	usageStatus,
	WEEK_MS,
} from "./shared";

const WINDOW_DEFS = [
	{ key: "fiveHour", id: "5h", label: "5 Hour", durationMs: 5 * HOUR_MS },
	{ key: "weekly", id: "weekly", label: "Weekly", durationMs: WEEK_MS },
	{ key: "monthly", id: "monthly", label: "Monthly", durationMs: 30 * DAY_MS },
] as const;

const POOL_DEFS = [
	{ key: "standard", label: "Standard credits" },
	{ key: "core", label: "Droid Core" },
] as const;

const SUBSCRIPTION_POOL_DEFS = [
	{ key: "standard", label: "Standard credits" },
	{ key: "premium", label: "Premium credits" },
] as const;

/** Factory encodes unlimited org/pool allowances with `Number.MAX_SAFE_INTEGER` (or >= 1e12). */
const UNLIMITED_ALLOWANCE = 1e12;

function parseExtraBalanceLimit(payload: Record<string, unknown>): UsageLimit | undefined {
	const balanceCents = toNumber(payload.extraUsageBalanceCents);
	if (balanceCents === undefined || balanceCents <= 0) return undefined;
	const balanceUsd = balanceCents / 100;
	return {
		id: "factory-droid:extra-balance",
		label: "Extra usage balance",
		scope: { provider: "factory-droid" },
		amount: {
			used: 0,
			limit: balanceUsd,
			remaining: balanceUsd,
			usedFraction: 0,
			remainingFraction: 1,
			unit: "usd",
		},
		status: "ok",
	};
}

/**
 * Parses `GET /api/billing/limits` into a usage report: per-pool
 * (Standard credits / Droid Core)
 * × per-window (5h / weekly / monthly) percent-used limits, plus the extra
 * usage balance when present.
 */
export function parseFactoryDroidUsage(payload: unknown, fetchedAt = Date.now()): UsageReport | null {
	if (!isRecord(payload)) return null;
	if (payload.usesTokenRateLimitsBilling === false) {
		return {
			provider: "factory-droid",
			fetchedAt,
			limits: [],
			notes: ["This Factory account does not use token-rate-limit billing; no quota windows are exposed."],
			raw: payload,
		};
	}
	if (!isRecord(payload.limits)) return null;
	const limits: UsageLimit[] = [];

	for (const pool of POOL_DEFS) {
		const poolValue = payload.limits[pool.key];
		if (!isRecord(poolValue)) continue;
		for (const windowDef of WINDOW_DEFS) {
			const windowValue = poolValue[windowDef.key];
			if (!isRecord(windowValue)) continue;
			const usedPercent = toNumber(windowValue.usedPercent);
			if (usedPercent === undefined) continue;

			// Factory freezes a window at its last-used state when it lapses
			// instead of rolling it forward: an idle pool keeps reporting its
			// final usedPercent (e.g. 100) with a past windowEnd indefinitely,
			// and the next window starts lazily on the next request. The droid
			// CLI treats windowEnd >= now as "active" and filters everything
			// else out of the display ("Use Droid to start"); mirror that —
			// an inactive window reads as 0% used with no reset countdown.
			const windowEnd = parseIsoTimestamp(windowValue.windowEnd);
			const active = windowEnd !== undefined && windowEnd >= fetchedAt;
			const window: UsageWindow = {
				id: `${pool.key}-${windowDef.id}`,
				label: `${pool.label} ${windowDef.label}`,
				durationMs: windowDef.durationMs,
				...(active ? { resetsAt: windowEnd } : {}),
			};

			const effectiveUsedPercent = active ? usedPercent : 0;
			const usedFraction = Math.min(1, Math.max(0, effectiveUsedPercent / 100));
			const amount: UsageAmount = {
				used: effectiveUsedPercent,
				limit: 100,
				remaining: Math.max(0, 100 - effectiveUsedPercent),
				usedFraction,
				remainingFraction: Math.max(0, 1 - usedFraction),
				unit: "percent",
			};
			limits.push({
				id: `factory-droid:${pool.key}:${windowDef.id}`,
				label: `${pool.label} ${windowDef.label} window`,
				scope: { provider: "factory-droid", windowId: window.id },
				window,
				amount,
				status: usageStatus(usedFraction),
			});
		}
	}

	const extraBalance = parseExtraBalanceLimit(payload);
	if (extraBalance) limits.push(extraBalance);

	if (limits.length === 0) return null;
	return { provider: "factory-droid", fetchedAt, limits, raw: payload };
}

/**
 * Parses `GET /api/organization/subscription/usage` for accounts not on
 * token-rate-limit billing (e.g. enterprise credit-billed subscriptions).
 * Prefers finite per-user monthly caps (`userLimit` vs `userTokens`) over
 * organization allowances (`totalAllowance`), which enterprise plans often set
 * to `Number.MAX_SAFE_INTEGER`.
 */
export function parseFactoryDroidSubscriptionUsage(payload: unknown, fetchedAt = Date.now()): UsageReport | null {
	if (!isRecord(payload) || !isRecord(payload.usage)) return null;
	const usage = payload.usage;
	const startDate = parsePositiveTimestamp(usage.startDate);
	const endDate = parsePositiveTimestamp(usage.endDate);
	const durationMs =
		startDate !== undefined && endDate !== undefined && endDate > startDate ? endDate - startDate : undefined;

	const limits: UsageLimit[] = [];
	for (const pool of SUBSCRIPTION_POOL_DEFS) {
		const bucket = usage[pool.key];
		if (!isRecord(bucket)) continue;
		const userLimit = toNumber(bucket.userLimit);
		const totalAllowance = toNumber(bucket.totalAllowance);
		const userTokens = toNumber(bucket.userTokens);
		const orgTokens = toNumber(bucket.orgTotalTokensUsed);
		const usedRatio = toNumber(bucket.usedRatio);

		let amount: UsageAmount | undefined;
		if (userLimit !== undefined && userLimit >= 0 && userLimit < UNLIMITED_ALLOWANCE) {
			// Factory uses null/omitted for "no per-user cap"; 0 explicitly blocks usage
			// (see docs.factory.com/enterprise/shared-usage-limits and /api-reference/organization).
			const used = userTokens !== undefined ? Math.max(0, userTokens) : 0;
			const remaining = Math.max(0, userLimit - used);
			amount = buildUsageAmount({
				used,
				limit: userLimit,
				remaining,
				...(userLimit === 0 ? { usedFraction: 1 } : {}),
				unit: "credits",
			});
		} else if (totalAllowance !== undefined && totalAllowance > 0 && totalAllowance < UNLIMITED_ALLOWANCE) {
			const rawUsed = orgTokens ?? userTokens;
			const used = rawUsed !== undefined ? Math.max(0, rawUsed) : undefined;
			const remaining = used !== undefined ? Math.max(0, totalAllowance - used) : undefined;
			const ratioValid = usedRatio !== undefined && usedRatio >= 0 && usedRatio <= 1;
			if (used === undefined && !ratioValid) continue;
			amount = buildUsageAmount({
				used,
				limit: totalAllowance,
				remaining,
				...(used === undefined && ratioValid ? { usedFraction: usedRatio } : {}),
				unit: "credits",
			});
		}
		if (!amount) continue;

		const window: UsageWindow = {
			id: `${pool.key}-monthly`,
			label: "Monthly",
			...(durationMs !== undefined ? { durationMs } : {}),
			...(endDate !== undefined ? { resetsAt: endDate } : {}),
		};
		limits.push({
			id: `factory-droid:${pool.key}:monthly`,
			label: pool.label,
			scope: { provider: "factory-droid", windowId: window.id },
			window,
			amount,
			status: usageStatus(amount.usedFraction),
		});
	}

	if (limits.length === 0) return null;
	return { provider: "factory-droid", fetchedAt, limits, raw: payload };
}

/**
 * Fetches scoped billing usage for account display and ranking. A 401/403
 * means the credential lost access and throws so cached quota is dropped;
 * any other failure means quota unknown. Inference failures never trigger a
 * billing probe.
 */
async function fetchFactoryDroidUsageReport(
	accessToken: string,
	fetchImpl: FetchImpl,
	signal?: AbortSignal,
	scope: { region?: string; orgId?: string } = {},
): Promise<UsageReport | null> {
	const baseUrl = factoryDroidApiBaseUrl(scope.region);
	const headers = {
		Accept: "application/json",
		Authorization: `Bearer ${accessToken}`,
		...factoryDroidClientHeaders(scope.orgId),
	};
	try {
		const response = await fetchImpl(`${baseUrl}/api/billing/limits`, { headers, signal });
		if (!response.ok) {
			throwOnUsageAuthFailure(response, "Factory Droid");
			return null;
		}
		const payload: unknown = await response.json();
		const report = parseFactoryDroidUsage(payload);
		if (
			isRecord(payload) &&
			payload.usesTokenRateLimitsBilling === false &&
			payload.hasActiveSubscription !== false
		) {
			try {
				const subResponse = await fetchImpl(`${baseUrl}/api/organization/subscription/usage?useCache=true`, {
					headers,
					signal,
				});
				if (subResponse.ok) {
					const subReport = parseFactoryDroidSubscriptionUsage(await subResponse.json());
					if (subReport) {
						const extraBalance = parseExtraBalanceLimit(payload);
						if (extraBalance) subReport.limits.push(extraBalance);
						return subReport;
					}
				}
			} catch {
				// Best-effort fallback: keep the valid non-rate-limit report from /api/billing/limits.
			}
		}
		return report;
	} catch (error) {
		if (error instanceof ProviderHttpError) throw error;
		return null;
	}
}

export const factoryDroidUsageProvider: UsageProvider = {
	// v5: fall back to /api/organization/subscription/usage for non-rate-limit subscriptions.
	cacheVersion: 5,
	id: "factory-droid",
	supports(params: UsageFetchParams): boolean {
		if (params.provider !== "factory-droid") return false;
		const { credential } = params;
		return credential.type === "oauth" ? Boolean(credential.accessToken) : false;
	},
	async fetchUsage(params: UsageFetchParams, ctx: UsageFetchContext): Promise<UsageReport | null> {
		if (params.provider !== "factory-droid") return null;
		const { credential } = params;
		if (credential.type !== "oauth" || !credential.accessToken) return null;

		const report = await fetchFactoryDroidUsageReport(credential.accessToken, ctx.fetch, params.signal, credential);
		if (!report) {
			ctx.logger?.warn("Factory Droid usage request failed", { provider: params.provider });
			return null;
		}
		const metadata = {
			...(credential.email ? { email: credential.email } : {}),
			...(credential.orgId ? { orgId: credential.orgId } : {}),
		};
		if (Object.keys(metadata).length > 0) report.metadata = metadata;
		return report;
	},
};

/** Limits a model's pool draws from; unknown models see every quota window. */
function scopeFactoryDroidLimits(report: UsageReport, context?: CredentialRankingContext): UsageLimit[] {
	// The billing pool is the `quota-tiers provider="factory-droid"` KDL rule.
	const pool = context?.modelId ? quotaTierFor("factory-droid", context.modelId) : undefined;
	if (!pool) return report.limits.filter(limit => limit.id !== "factory-droid:extra-balance");
	return report.limits.filter(limit => limit.id.startsWith(`factory-droid:${pool}:`));
}

/** Factory's Core and Standard credits have independent subscription windows. */
export const factoryDroidRankingStrategy: CredentialRankingStrategy = {
	findWindowLimits(report, context) {
		const limits = scopeFactoryDroidLimits(report, context);
		return {
			primary: limits.find(limit => limit.window?.id.endsWith("-5h")),
			secondary:
				limits.find(limit => limit.window?.id.endsWith("-weekly")) ??
				limits.find(limit => limit.window?.id.endsWith("-monthly")),
		};
	},
	scopeLimits: scopeFactoryDroidLimits,
	blockScope(context) {
		const pool = context?.modelId ? quotaTierFor("factory-droid", context.modelId) : undefined;
		return pool ? `pool:${pool}` : "pool:unknown";
	},
	blockScopes(context) {
		if (!context) return ["pool:core", "pool:standard", "pool:unknown"];
		const pool = context.modelId ? quotaTierFor("factory-droid", context.modelId) : undefined;
		return pool ? [`pool:${pool}`] : ["pool:unknown"];
	},
	healableBlockScopes(report) {
		// A funded balance alone does not establish permission or preference to use it.
		return [
			...(["core", "standard"] as const).map(pool => ({
				blockScope: `pool:${pool}`,
				limits: report.limits.filter(limit => limit.id.startsWith(`factory-droid:${pool}:`)),
			})),
			{
				blockScope: "pool:unknown",
				limits: report.limits.filter(limit => limit.id !== "factory-droid:extra-balance"),
			},
		];
	},
	windowDefaults: { primaryMs: 5 * HOUR_MS, secondaryMs: WEEK_MS },
};
