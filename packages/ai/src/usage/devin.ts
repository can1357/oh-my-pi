/**
 * Devin (Codeium Cascade) account plan + credit usage provider.
 *
 * Devin ships no REST usage endpoint: plan tier, credit balances, the
 * daily/weekly quota windows and the account identity all come back from the
 * single `SeatManagementService/GetUserStatus` unary Connect RPC the native CLI
 * issues at startup. The request body is raw (unframed) protobuf carrying the
 * CLI identity metadata plus the session token; the backend gates the CLI
 * surface on that identity tuple.
 */

import { quotaTierFor } from "@oh-my-pi/pi-catalog/compat/behavior";
import {
	BillingStrategy,
	GetUserStatusRequestSchema,
	type GetUserStatusResponse,
	GetUserStatusResponseSchema,
	MetadataSchema,
	type PlanInfo,
	type PlanStatus,
	TeamsTier,
	type Timestamp,
} from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { create, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { DEVIN_DEFAULT_BASE_URL, devinCliMetadata } from "@oh-my-pi/pi-catalog/wire/devin";
import { decodeDevinUnaryMessage } from "@oh-my-pi/pi-catalog/wire/devin-proto";
import type {
	CredentialRankingContext,
	CredentialRankingStrategy,
	UsageAmount,
	UsageCredential,
	UsageFetchContext,
	UsageFetchParams,
	UsageLimit,
	UsageProvider,
	UsageReport,
	UsageScope,
	UsageWindow,
} from "../usage";
import { buildUsageAmount, DAY_MS, parsePositiveTimestamp, usageStatus, WEEK_MS } from "./shared";

const PROVIDER = "devin";
// Seat management lives on the Cascade backend, never on the `api.devin.ai`
// host stored as the credential's `apiEndpoint` (that one only mints the CLI
// session token), so the credential endpoint is deliberately not consulted.
const GET_USER_STATUS_PATH = "/exa.seat_management_pb.SeatManagementService/GetUserStatus";

const MICROS_PER_USD = 1_000_000;

function timestampMs(timestamp: Timestamp): number {
	return Number(timestamp.seconds) * 1_000 + timestamp.nanos / 1_000_000;
}

/** Stored credential of either storage kind, trimmed. */
function devinCredential(credential: UsageCredential): string | undefined {
	const raw = credential.type === "oauth" ? credential.accessToken : credential.apiKey;
	const token = raw?.trim();
	return token || undefined;
}

/** `TEAMS_TIER_DEVIN_PRO` → `Devin Pro`, for plans that ship no `plan_name`. */
function devinTierLabel(tier: TeamsTier): string | undefined {
	if (tier === TeamsTier.UNSPECIFIED) return undefined;
	const name = TeamsTier[tier];
	if (!name) return undefined;
	return name
		.toLowerCase()
		.split("_")
		.map(word => word.charAt(0).toUpperCase() + word.slice(1))
		.join(" ");
}

/** Billing-cycle window shared by every credit bucket; `plan_end` is the reset. */
function devinPlanWindow(planStatus: PlanStatus): UsageWindow {
	const start = planStatus.planStart ? timestampMs(planStatus.planStart) : undefined;
	const end = planStatus.planEnd ? timestampMs(planStatus.planEnd) : undefined;
	const durationMs = start !== undefined && end !== undefined && end > start ? end - start : undefined;
	return {
		id: "monthly",
		label: "Plan Period",
		...(durationMs !== undefined ? { durationMs } : {}),
		...(end !== undefined && end > 0 ? { resetsAt: end } : {}),
	};
}

interface DevinCreditBucket {
	id: string;
	label: string;
	/** Monthly grant for the bucket; 0 when the plan grants none. */
	limit: number;
	used: number;
	/** Server-reported balance — top-ups make this diverge from `limit - used`. */
	available: number;
}

/** Credits carry no catalog unit; xAI's quota-point precedent uses `unknown`. */
function devinCreditLimit(bucket: DevinCreditBucket, window: UsageWindow, scope: UsageScope): UsageLimit | undefined {
	const limit = bucket.limit > 0 ? bucket.limit : undefined;
	const used = Math.max(0, bucket.used);
	const remaining = Math.max(0, bucket.available);
	if (limit === undefined && used === 0 && remaining === 0) return undefined;
	const usedFraction = limit !== undefined ? used / limit : undefined;
	const amount: UsageAmount = {
		used,
		remaining,
		...(limit !== undefined ? { limit } : {}),
		...(usedFraction !== undefined ? { usedFraction, remainingFraction: Math.max(0, 1 - usedFraction) } : {}),
		unit: "unknown",
	};
	return {
		id: `devin:credits:${bucket.id}`,
		label: bucket.label,
		scope: { ...scope, windowId: window.id },
		window,
		amount,
		status: usageStatus(usedFraction),
	};
}

interface DevinPlanSpendSpec {
	id: string;
	label: string;
	unit: "credits" | "usd";
	consumed: number;
	limit: number;
	primaryLimit: number;
}

/** ACU or dollar spend against the plan-period cap for enterprise plans. */
function devinPlanSpendLimit(
	spec: DevinPlanSpendSpec,
	window: UsageWindow,
	scope: UsageScope,
	overageFunded: boolean,
): UsageLimit | undefined {
	const used = Number.isFinite(spec.consumed) ? Math.max(0, spec.consumed) : 0;
	const limit =
		Number.isFinite(spec.limit) && spec.limit > 0
			? spec.limit
			: Number.isFinite(spec.primaryLimit) && spec.primaryLimit > 0
				? spec.primaryLimit
				: undefined;
	if (limit === undefined && used === 0) return undefined;
	const remaining = limit !== undefined ? Math.max(0, limit - used) : undefined;
	// Both `credits` (ACU) and `usd` (dollars) are absolute units (unlike
	// `devinCreditLimit`'s `unknown`), so the CLI renders `used / limit` and
	// uncapped `used` totals instead of hiding them.
	const amount = buildUsageAmount({ used, limit, remaining, unit: spec.unit });
	const status = usageStatus(amount.usedFraction);
	return {
		id: spec.id,
		label: spec.label,
		scope: { ...scope, windowId: window.id },
		window,
		amount,
		status: status === "exhausted" && overageFunded ? "warning" : status,
	};
}

interface DevinQuotaWindow {
	id: "daily" | "weekly";
	label: string;
	windowId: string;
	durationMs: number;
	/** `*_quota_remaining_percent`, 0..100. */
	remainingPercent: number;
	/** `*_quota_reset_at_unix`, epoch seconds; 0 when the plan has no such window. */
	resetAtUnix: bigint;
	hidden: boolean;
}

/**
 * Credit-billed plans leave the quota percents at their proto defaults, which
 * would read as a fully consumed window. Only surface a percent window when the
 * server dated it, or when the plan is explicitly quota-billed.
 */
function devinQuotaApplies(quota: DevinQuotaWindow, plan: PlanInfo | undefined): boolean {
	if (quota.hidden) return false;
	if (quota.resetAtUnix > 0n) return true;
	return plan?.billingStrategy === BillingStrategy.QUOTA;
}

/**
 * `overageFunded`: the account's on-demand balance is positive, so Devin keeps
 * serving past a spent quota window.
 */
function devinQuotaLimit(quota: DevinQuotaWindow, scope: UsageScope, overageFunded: boolean): UsageLimit {
	const remaining = Math.max(0, Math.min(100, quota.remainingPercent));
	const used = 100 - remaining;
	const usedFraction = used / 100;
	const resetsAt = parsePositiveTimestamp(Number(quota.resetAtUnix));
	const status = usageStatus(usedFraction);
	return {
		id: `devin:quota:${quota.id}`,
		label: quota.label,
		scope: { ...scope, windowId: quota.windowId },
		window: {
			id: quota.windowId,
			label: quota.label,
			durationMs: quota.durationMs,
			...(resetsAt !== undefined ? { resetsAt } : {}),
		},
		amount: {
			used,
			limit: 100,
			remaining,
			usedFraction,
			remainingFraction: remaining / 100,
			unit: "percent",
		},
		// Preserve 100% as a warning while the on-demand balance funds requests;
		// a live quota error from Devin remains authoritative for blocking.
		status: status === "exhausted" && overageFunded ? "warning" : status,
	};
}

/**
 * Plans whose Desktop and CLI seats run the `swe-free` quota tier (behavior.kdl)
 * outside the daily and weekly quota: Pro, Max and Teams. Trial, free and
 * enterprise tiers stay metered (https://docs.devin.ai/desktop/models, 2026-12-08).
 */
const SWE_FREE_TIERS: ReadonlySet<TeamsTier> = new Set([
	TeamsTier.PRO,
	TeamsTier.DEVIN_PRO,
	TeamsTier.PRO_ULTIMATE,
	TeamsTier.MAX,
	TeamsTier.DEVIN_MAX,
	TeamsTier.TEAMS,
	TeamsTier.DEVIN_TEAMS,
	TeamsTier.DEVIN_TEAMS_V2,
	TeamsTier.TEAMS_ULTIMATE,
]);
const SWE_FREE_TIER = "swe-free";
/** Report metadata flag: the plan leaves the {@link SWE_FREE_TIER} models unmetered. */
const SWE_FREE_METADATA = "sweFree";

function buildDevinReport(response: GetUserStatusResponse): UsageReport | null {
	const userStatus = response.userStatus;
	if (!userStatus) return null;
	const planStatus = userStatus.planStatus;
	// `GetUserStatusResponse.plan_info` is the authoritative top-level copy, while
	// `user_status.plan_status.plan_info` fills in on older servers and also carries
	// `devin_info` on current enterprise responses whose top-level `plan_info` omits
	// it. Only `orgName` falls back to the nested `devin_info` so `orgId` stays
	// aligned with existing OAuth credentials saved under `user_status.team_id`.
	const plan = response.planInfo ?? planStatus?.planInfo;
	const devinInfo = plan?.devinInfo;
	const nestedDevinInfo = planStatus?.planInfo?.devinInfo;
	const email = userStatus.email.trim() || undefined;
	const accountId = userStatus.userId.trim() || undefined;
	const orgId = devinInfo?.orgId.trim() || userStatus.teamId.trim() || undefined;
	const orgName = devinInfo?.accountDisplayName.trim() || nestedDevinInfo?.accountDisplayName.trim() || undefined;
	const planName = plan?.planName.trim() || devinTierLabel(plan?.teamsTier ?? userStatus.teamsTier);
	const teamsTier = plan?.teamsTier || userStatus.teamsTier;
	const trialEnd = userStatus.windsurfProTrialEndTime ? timestampMs(userStatus.windsurfProTrialEndTime) : 0;

	const scope: UsageScope = {
		provider: PROVIDER,
		...(accountId !== undefined ? { accountId } : {}),
		...(orgId !== undefined ? { orgId } : {}),
		...(planName !== undefined ? { tier: planName } : {}),
	};

	const limits: UsageLimit[] = [];
	if (planStatus) {
		const planWindow = devinPlanWindow(planStatus);
		const overageFunded = planStatus.overageBalanceMicros > 0n;
		const buckets: DevinCreditBucket[] = [
			{
				id: "prompt",
				label: "Prompt Credits",
				limit: plan?.monthlyPromptCredits ?? 0,
				used: planStatus.usedPromptCredits,
				available: planStatus.availablePromptCredits,
			},
			{
				id: "flow",
				label: "Flow Credits",
				limit: plan?.monthlyFlowCredits ?? 0,
				used: planStatus.usedFlowCredits,
				available: planStatus.availableFlowCredits,
			},
			{
				id: "flex",
				label: "Flex Credits",
				limit: plan?.monthlyFlexCreditPurchaseAmount ?? 0,
				used: planStatus.usedFlexCredits,
				available: planStatus.availableFlexCredits,
			},
		];
		for (const bucket of buckets) {
			const limit = devinCreditLimit(bucket, planWindow, scope);
			if (limit) limits.push(limit);
		}
		const acuLimit = devinPlanSpendLimit(
			{
				id: "devin:acu",
				label: "ACU",
				unit: "credits",
				consumed: planStatus.acuConsumed,
				limit: planStatus.acuLimit,
				primaryLimit: planStatus.primaryAcuLimit,
			},
			planWindow,
			scope,
			overageFunded,
		);
		if (acuLimit) limits.push(acuLimit);
		const dollarsLimit = devinPlanSpendLimit(
			{
				id: "devin:dollars",
				label: "Spend",
				unit: "usd",
				consumed: planStatus.dollarsConsumed,
				limit: planStatus.dollarsLimit,
				primaryLimit: planStatus.primaryDollarsLimit,
			},
			planWindow,
			scope,
			overageFunded,
		);
		if (dollarsLimit) limits.push(dollarsLimit);
		const quotas: DevinQuotaWindow[] = [
			{
				id: "daily",
				label: "Daily Quota",
				windowId: "1d",
				durationMs: DAY_MS,
				remainingPercent: planStatus.dailyQuotaRemainingPercent,
				resetAtUnix: planStatus.dailyQuotaResetAtUnix,
				hidden: plan?.hideDailyQuota === true,
			},
			{
				id: "weekly",
				label: "Weekly Quota",
				windowId: "7d",
				durationMs: WEEK_MS,
				remainingPercent: planStatus.weeklyQuotaRemainingPercent,
				resetAtUnix: planStatus.weeklyQuotaResetAtUnix,
				hidden: plan?.hideWeeklyQuota === true,
			},
		];
		for (const quota of quotas) {
			if (devinQuotaApplies(quota, plan)) limits.push(devinQuotaLimit(quota, scope, overageFunded));
		}
	}

	const planEnd = planStatus?.planEnd ? timestampMs(planStatus.planEnd) : undefined;
	const overageUsd = Number(planStatus?.overageBalanceMicros ?? 0n) / MICROS_PER_USD;
	const metadata: Record<string, unknown> = { source: "seat-management" };
	if (email !== undefined) metadata.email = email;
	if (accountId !== undefined) metadata.accountId = accountId;
	if (orgId !== undefined) metadata.orgId = orgId;
	if (orgName !== undefined) metadata.orgName = orgName;
	if (planName !== undefined) metadata.planType = planName;
	if (planEnd !== undefined && planEnd > 0) metadata.planEnd = planEnd;
	if (overageUsd !== 0) metadata.overageBalanceUsd = overageUsd;
	const now = Date.now();
	// An unknown tier or a running trial leaves the free models metered.
	if (SWE_FREE_TIERS.has(teamsTier) && trialEnd <= now) metadata[SWE_FREE_METADATA] = true;

	return {
		provider: PROVIDER,
		fetchedAt: now,
		limits,
		...(overageUsd !== 0 ? { notes: [`Overage balance: $${overageUsd.toFixed(2)}`] } : {}),
		metadata,
	};
}

async function fetchDevinUsage(params: UsageFetchParams, ctx: UsageFetchContext): Promise<UsageReport | null> {
	if (params.provider !== PROVIDER) return null;
	const token = devinCredential(params.credential);
	if (!token) return null;
	const baseUrl = (params.baseUrl ?? DEVIN_DEFAULT_BASE_URL).replace(/\/+$/, "");

	const metadata = devinCliMetadata(token);
	try {
		const request = create(GetUserStatusRequestSchema, {
			metadata: create(MetadataSchema, metadata),
		});
		const response = await ctx.fetch(`${baseUrl}${GET_USER_STATUS_PATH}`, {
			method: "POST",
			headers: {
				"content-type": "application/proto",
				"connect-protocol-version": "1",
				accept: "*/*",
			},
			body: toBinary(GetUserStatusRequestSchema, request),
			signal: params.signal,
		});
		if (!response.ok) {
			ctx.logger?.warn("Devin user status fetch failed", { provider: PROVIDER, status: response.status });
			return null;
		}
		const decoded = decodeDevinUnaryMessage(
			GetUserStatusResponseSchema,
			new Uint8Array(await response.arrayBuffer()),
		);
		const report = decoded ? buildDevinReport(decoded) : null;
		if (!report) {
			ctx.logger?.warn("Devin user status response invalid", { provider: PROVIDER });
			return null;
		}
		return report;
	} catch (error) {
		ctx.logger?.warn("Devin user status request failed", {
			provider: PROVIDER,
			error: error instanceof Error ? error.name : "unknown",
		});
		return null;
	}
}

export const devinUsageProvider: UsageProvider = {
	id: PROVIDER,
	// v4: plan-period dollar-billed enterprise accounts report devin:dollars.
	cacheVersion: 4,
	fetchUsage: fetchDevinUsage,
	supports: params => params.provider === PROVIDER && devinCredential(params.credential) !== undefined,
	validatesCredentials: true,
};

const DAILY_QUOTA_LIMIT_ID = "devin:quota:daily";
const WEEKLY_QUOTA_LIMIT_ID = "devin:quota:weekly";

/** Whether the account's quota windows leave `context.modelId` unmetered (see {@link SWE_FREE_TIERS}). */
function devinQuotaExempt(report: UsageReport, context: CredentialRankingContext | undefined): boolean {
	return (
		report.metadata?.[SWE_FREE_METADATA] === true &&
		context?.modelId !== undefined &&
		quotaTierFor(PROVIDER, context.modelId) === SWE_FREE_TIER
	);
}

/** The renewable daily and weekly quota windows; credit buckets are plan-period balances. */
function devinQuotaLimits(report: UsageReport, context?: CredentialRankingContext): UsageLimit[] {
	if (devinQuotaExempt(report, context)) return [];
	return report.limits.filter(limit => limit.id === DAILY_QUOTA_LIMIT_ID || limit.id === WEEKLY_QUOTA_LIMIT_ID);
}

/**
 * Backoff scope of a spent quota on a plan that leaves the free SWE models
 * unmetered: only the models the quota meters honour it. Any other refusal
 * keeps the default account-wide scope.
 */
const METERED_BLOCK_SCOPE = "pool:metered";

/** Ranks Devin logins by their daily and weekly quota windows; only those can block a login. */
export const devinRankingStrategy: CredentialRankingStrategy = {
	findWindowLimits(report, context) {
		if (devinQuotaExempt(report, context)) return {};
		return {
			primary: report.limits.find(limit => limit.id === DAILY_QUOTA_LIMIT_ID),
			secondary: report.limits.find(limit => limit.id === WEEKLY_QUOTA_LIMIT_ID),
		};
	},
	scopeLimits: devinQuotaLimits,
	// The quota windows are the renewable allowance; a plan without them keeps
	// its credit buckets in the reserve check. A model they leave unmetered
	// draws on neither.
	scopeLimitsForReserve(report, context) {
		if (devinQuotaExempt(report, context)) return [];
		const quotaLimits = devinQuotaLimits(report);
		return quotaLimits.length > 0 ? quotaLimits : report.limits;
	},
	// Free models check only the account-wide scope; everything else also
	// honours a spent quota confined to the metered models.
	blockScopes(context) {
		return context?.modelId !== undefined && quotaTierFor(PROVIDER, context.modelId) === SWE_FREE_TIER
			? []
			: [METERED_BLOCK_SCOPE];
	},
	usageLimitBlockScope(report) {
		return report.metadata?.[SWE_FREE_METADATA] === true ? METERED_BLOCK_SCOPE : undefined;
	},
	// A login that serves the model for free outranks one that would spend quota on it.
	hasPriorityBoost(_primary, _primaryUncapped, context, report) {
		return report ? devinQuotaExempt(report, context) : false;
	},
	windowDefaults: { primaryMs: DAY_MS, secondaryMs: WEEK_MS },
};
