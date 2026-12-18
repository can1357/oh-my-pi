import { quotaTierFor } from "@oh-my-pi/pi-catalog/compat/behavior";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { CredentialRankingContext, CredentialRankingStrategy, UsageProvider } from "../usage";
import { buildUsageAmount, DAY_MS, throwOnUsageAuthFailure, usageStatus } from "./shared";

const ORIGIN = "https://openrouter.ai";
const FREE_LIMIT = "free-model-daily";

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export const openRouterUsageProvider: UsageProvider = {
	id: "openrouter",
	validatesCredentials: true,
	supports: ({ provider, credential }) => provider === "openrouter" && credential.type === "api_key",
	async fetchUsage({ provider, credential, baseUrl, signal }, ctx) {
		if (!credential.apiKey || (baseUrl && URL.parse(baseUrl)?.origin !== ORIGIN)) return null;
		const fetchedAt = Date.now();
		const headers = { Authorization: `Bearer ${credential.apiKey}` };
		const response = await ctx.fetch(`${ORIGIN}/api/v1/key`, {
			headers,
			redirect: "error",
			signal,
		});
		throwOnUsageAuthFailure(response, "OpenRouter");
		if (response.status === 429) ctx.onRateLimit?.(response.headers.get("retry-after"));
		if (!response.ok) return null;

		// Top-level limits and daily usage are dollars, not requests.
		const body: unknown = await response.json();
		const quota = isRecord(body) && isRecord(body.data) && body.data.free_model_daily_requests;
		if (!isRecord(quota) || !isCount(quota.limit) || !quota.limit) return null;
		const { limit, remaining } = quota;
		const used = quota.used === undefined && isCount(remaining) ? limit - remaining : quota.used;
		if (!isCount(used)) return null;
		const left = Math.max(0, limit - used);
		if (remaining !== undefined && remaining !== left) return null;
		const amount = buildUsageAmount({ used, limit, remaining: left, unit: "requests" });
		let balanceUsd: number | undefined;
		try {
			signal?.throwIfAborted();
			const creditsResponse = await ctx.fetch(`${ORIGIN}/api/v1/credits`, {
				headers,
				redirect: "error",
				signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(2_500)]) : AbortSignal.timeout(2_500),
			});
			signal?.throwIfAborted();
			if (creditsResponse.ok) {
				const credits: unknown = await creditsResponse.json();
				signal?.throwIfAborted();
				if (isRecord(credits) && isRecord(credits.data)) {
					const { total_credits, total_usage } = credits.data;
					if (
						typeof total_credits === "number" &&
						Number.isFinite(total_credits) &&
						typeof total_usage === "number" &&
						Number.isFinite(total_usage)
					) {
						const balance = total_credits - total_usage;
						if (Number.isFinite(balance)) balanceUsd = balance;
					}
				}
			}
		} catch {
			signal?.throwIfAborted();
		}
		const resetsAt = (Math.floor(fetchedAt / DAY_MS) + 1) * DAY_MS;
		return {
			provider,
			fetchedAt,
			...(balanceUsd === undefined ? {} : { metadata: { balanceUsd } }),
			limits: [
				{
					id: FREE_LIMIT,
					label: "Daily free requests",
					scope: { provider, tier: "free", windowId: "1d" },
					window: { id: "1d", label: "Daily", durationMs: DAY_MS, resetsAt },
					amount,
					status: usageStatus(amount.usedFraction),
				},
			],
		};
	},
};

function isFreeModel(context?: CredentialRankingContext): boolean {
	return context?.modelId !== undefined && quotaTierFor("openrouter", context.modelId) === "free";
}

export const openRouterRankingStrategy: CredentialRankingStrategy = {
	findWindowLimits: (report, context) => (isFreeModel(context) ? { primary: report.limits[0] } : {}),
	scopeLimits: (report, context) => (isFreeModel(context) ? report.limits : []),
	blockScope: context => (isFreeModel(context) ? FREE_LIMIT : undefined),
	blockScopes: context => (!context || isFreeModel(context) ? [FREE_LIMIT] : []),
	windowDefaults: { primaryMs: DAY_MS, secondaryMs: DAY_MS },
};
