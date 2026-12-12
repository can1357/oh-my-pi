/** Google AI Ultra's monthly allowance is shared across every model on an account. */
import { isRecord, ptree, USER_AGENT } from "@oh-my-pi/pi-utils";
import type {
	CredentialRankingStrategy,
	UsageFetchContext,
	UsageFetchParams,
	UsageModelShare,
	UsageProvider,
	UsageReport,
} from "../usage";
import { DAY_MS, parseIsoTimestamp, percentUsageAmount, usageStatus } from "./shared";

const PROVIDER = "google-ai-ultra";
const DEFAULT_ORIGIN = "https://generativelanguage.googleapis.com";
// The endpoint states a calendar reset, not a duration. Approximate only for drain ranking.
const MONTH_MS = 30 * DAY_MS;

/** Work in tenths of a percentage point so subtracting from 100 preserves the last 0.1%. */
function percentTenths(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	return Math.min(1000, Math.max(0, Math.round(value * 10)));
}

function modelShares(items: unknown): UsageModelShare[] | undefined {
	if (!Array.isArray(items)) return undefined;
	const shares: UsageModelShare[] = [];
	for (const item of items) {
		if (!isRecord(item) || typeof item.modelId !== "string") continue;
		const modelId = item.modelId.trim();
		const tenths = percentTenths(item.usedPercentage);
		if (modelId && tenths !== undefined) shares.push({ modelId, usedPercentage: tenths / 10 });
	}
	return shares.length ? shares : undefined;
}

async function fetchGoogleAiUltraUsage(params: UsageFetchParams, ctx: UsageFetchContext): Promise<UsageReport | null> {
	const { accessToken, accountId, email } = params.credential;
	if (params.provider !== PROVIDER || params.credential.type !== "oauth" || !accessToken) {
		ctx.onUnavailable?.({
			code: "unsupported",
			reason: "Google AI Ultra usage requires an OAuth access token",
		});
		return null;
	}
	try {
		const origin = params.baseUrl ? new URL(params.baseUrl).origin : DEFAULT_ORIGIN;
		const response = await ctx.fetch(`${origin}/v1alpha:getUsagePerUserQuota`, {
			headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}`, "User-Agent": USER_AGENT },
			signal: ptree.combineSignals(params.signal, 5_000),
		});
		if (!response.ok) {
			ctx.logger?.warn("Google AI Ultra usage fetch failed", { status: response.status });
			ctx.onUnavailable?.({
				code: response.status === 401 || response.status === 403 ? "auth-rejected" : "http-error",
				httpStatus: response.status,
				reason: `HTTP ${response.status}`,
			});
			return null;
		}
		let body: unknown;
		try {
			body = await response.json();
		} catch (error) {
			ctx.onUnavailable?.({
				code: "parse-error",
				httpStatus: response.status,
				reason: error instanceof Error ? error.message : String(error),
			});
			return null;
		}
		if (!isRecord(body)) {
			ctx.onUnavailable?.({
				code: "empty-payload",
				httpStatus: response.status,
				reason: "Empty quota payload (HTTP 200 {}): account has no active AI Ultra quota data",
			});
			return null;
		}
		// Missing is unavailable, not an exhausted account. Only an explicit zero gates every model.
		const remaining = percentTenths(body.remainingPercentage);
		if (remaining === undefined) {
			ctx.onUnavailable?.({
				code: "empty-payload",
				httpStatus: response.status,
				reason: "Empty quota payload (HTTP 200 {}): account has no active AI Ultra quota data",
			});
			return null;
		}
		const amount = percentUsageAmount((1000 - remaining) / 10);
		const resetsAt = parseIsoTimestamp(body.resetTime);
		const modelUsages = remaining < 1000 ? modelShares(body.modelUsages) : undefined;
		return {
			provider: PROVIDER,
			fetchedAt: Date.now(),
			limits: [
				{
					id: "monthly",
					label: "Monthly allowance",
					scope: { provider: PROVIDER, ...(accountId ? { accountId } : {}), windowId: "monthly" },
					window: { id: "monthly", label: "Monthly", ...(resetsAt === undefined ? {} : { resetsAt }) },
					amount,
					status: usageStatus(amount.usedFraction, 0.8),
					...(modelUsages ? { modelUsages } : {}),
				},
			],
			metadata: { ...(accountId ? { accountId } : {}), ...(email ? { email } : {}) },
		};
	} catch (error) {
		ctx.logger?.warn("Google AI Ultra usage request failed", {
			error: error instanceof Error ? error.name : "unknown",
		});
		ctx.onUnavailable?.({
			code: "network-error",
			reason: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
}

/** One per-user quota query per account, shared by commands and the persistent status bar. */
export const googleAiUltraUsageProvider: UsageProvider = {
	id: PROVIDER,
	cacheVersion: 1,
	minRefreshIntervalMs: 120_000,
	onDemandOnly: true,
	retainLastGoodOnFailure: false,
	fetchUsage: fetchGoogleAiUltraUsage,
	supports: params =>
		params.provider === PROVIDER && params.credential.type === "oauth" && Boolean(params.credential.accessToken),
};

/** Rank every model on the account's single monthly window, never its share of usage. */
export const googleAiUltraRankingStrategy: CredentialRankingStrategy = {
	findWindowLimits: report => ({ secondary: report.limits[0] }),
	windowDefaults: { primaryMs: MONTH_MS, secondaryMs: MONTH_MS },
};
