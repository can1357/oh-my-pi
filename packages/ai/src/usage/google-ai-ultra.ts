/**
 * Google AI Ultra plan usage (`google-ai-ultra`).
 *
 * `GET <host>/v1alpha/models/{model}:getUsagePerUserQuota` answers, on the
 * per-user quota scope, how much of the plan's allowance the account has left
 * for one model:
 *
 * ```json
 * { "quotaItems": [{ "type": "TOKENS", "resetTime": "2026-12-09T08:00:00Z", "remainingPercentage": 99.9 }] }
 * ```
 *
 * Google moved the plan from per-model daily pools to one monthly allowance
 * every model draws from, so each model's report converges on the same pool.
 * omp asks once per bundled plan model and keeps each answer scoped to it.
 */
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { isRecord, USER_AGENT } from "@oh-my-pi/pi-utils";
import type {
	CredentialRankingContext,
	CredentialRankingStrategy,
	UsageFetchContext,
	UsageFetchParams,
	UsageLimit,
	UsageProvider,
	UsageReport,
} from "../usage";
import { DAY_MS, parseIsoTimestamp, percentUsageAmount, usageStatus } from "./shared";

const PROVIDER = "google-ai-ultra";
const DEFAULT_ORIGIN = "https://generativelanguage.googleapis.com";
const WINDOW_ID = "allowance";
/** The allowance rolls monthly per user; the endpoint states only its reset. */
const MONTH_MS = 30 * DAY_MS;

/** One `quotaItems[]` entry. */
interface QuotaItem {
	type?: string;
	resetsAt?: number;
	remainingPercentage: number;
}

function parseQuotaItems(body: unknown): QuotaItem[] {
	if (!isRecord(body) || !Array.isArray(body.quotaItems)) return [];
	return body.quotaItems.filter(isRecord).map(item => ({
		type: typeof item.type === "string" && item.type ? item.type : undefined,
		resetsAt: parseIsoTimestamp(item.resetTime),
		// Proto3 JSON omits zero values: a spent allowance arrives without the field.
		remainingPercentage:
			typeof item.remainingPercentage === "number" && Number.isFinite(item.remainingPercentage)
				? item.remainingPercentage
				: 0,
	}));
}

function quotaLimit(model: { id: string; name: string }, item: QuotaItem, accountId: string | undefined): UsageLimit {
	const amount = percentUsageAmount(100 - item.remainingPercentage);
	const type = item.type?.toLowerCase();
	// Every plan model is a Gemini: its name past the version tells them apart (`Gemini 3.5 Flash-Lite`: `Flash Lite`).
	const name = model.name.replace(/^Gemini [\d.]+ /, "").replaceAll("-", " ");
	return {
		id: type ? `${model.id}:${type}` : model.id,
		label: type && type !== "tokens" ? `${name} (${type})` : name,
		scope: { provider: PROVIDER, ...(accountId ? { accountId } : {}), modelId: model.id, windowId: WINDOW_ID },
		window: {
			id: WINDOW_ID,
			label: "Allowance",
			...(item.resetsAt === undefined ? {} : { resetsAt: item.resetsAt }),
		},
		amount,
		status: usageStatus(amount.usedFraction),
	};
}

async function fetchGoogleAiUltraUsage(params: UsageFetchParams, ctx: UsageFetchContext): Promise<UsageReport | null> {
	const token = params.credential.accessToken;
	if (params.provider !== PROVIDER || params.credential.type !== "oauth" || !token) return null;
	const origin = params.baseUrl ? new URL(params.baseUrl).origin : DEFAULT_ORIGIN;
	const { accountId, email } = params.credential;
	try {
		const answers = await Promise.all(
			getBundledModels(PROVIDER).map(async model => {
				const id = model.requestModelId ?? model.id;
				const response = await ctx.fetch(`${origin}/v1alpha/models/${id}:getUsagePerUserQuota`, {
					headers: { Accept: "application/json", Authorization: `Bearer ${token}`, "User-Agent": USER_AGENT },
					signal: params.signal,
				});
				if (!response.ok) {
					ctx.logger?.warn("Google AI Ultra usage fetch failed", { model: id, status: response.status });
					return [];
				}
				const items = parseQuotaItems(await response.json());
				return items.map(item => quotaLimit({ id, name: model.name }, item, accountId));
			}),
		);
		const limits = answers.flat();
		if (limits.length === 0) return null;
		return {
			provider: PROVIDER,
			fetchedAt: Date.now(),
			limits,
			metadata: { ...(accountId ? { accountId } : {}), ...(email ? { email } : {}) },
		};
	} catch (error) {
		ctx.logger?.warn("Google AI Ultra usage request failed", {
			error: error instanceof Error ? error.name : "unknown",
		});
		return null;
	}
}

/** Usage of the Google AI Ultra plan's allowance per Gemini model. */
export const googleAiUltraUsageProvider: UsageProvider = {
	id: PROVIDER,
	fetchUsage: fetchGoogleAiUltraUsage,
	supports: params =>
		params.provider === PROVIDER && params.credential.type === "oauth" && Boolean(params.credential.accessToken),
};

/** The limits that gate a request: the requested model's, or every model's without one. */
function requestLimits(report: UsageReport, context: CredentialRankingContext | undefined): UsageLimit[] {
	const modelId = context?.modelId;
	if (!modelId) return report.limits;
	return report.limits.filter(limit => limit.scope.modelId === undefined || limit.scope.modelId === modelId);
}

/**
 * One monthly allowance per account, shared by every plan model: a spent
 * allowance blocks the whole account (Google asks for one account-level
 * cooldown, not one per model) until the reset the usage report states.
 */
export const googleAiUltraRankingStrategy: CredentialRankingStrategy = {
	scopeLimits: requestLimits,
	findWindowLimits(report, context) {
		// The allowance is the only window; the most-spent applicable answer drives drain ranking.
		let secondary: UsageLimit | undefined;
		for (const limit of requestLimits(report, context)) {
			if (!secondary || (limit.amount.usedFraction ?? 0) > (secondary.amount.usedFraction ?? 0)) secondary = limit;
		}
		return { secondary };
	},
	windowDefaults: { primaryMs: MONTH_MS, secondaryMs: MONTH_MS },
};
