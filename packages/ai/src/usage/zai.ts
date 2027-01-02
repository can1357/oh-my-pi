import { toNumber } from "@oh-my-pi/pi-catalog/utils";
import { USER_AGENT } from "@oh-my-pi/pi-utils";
import type {
	CredentialRankingStrategy,
	UsageFetchContext,
	UsageFetchParams,
	UsageLimit,
	UsageProvider,
	UsageReport,
	UsageWindow,
} from "../usage";
import { isRecord } from "../utils";
import { buildUsageAmount, DAY_MS, HOUR_MS, usageStatus, WEEK_MS } from "./shared";

const ZAI_DEFAULT_ENDPOINT = "https://api.z.ai";
const ZHIPU_DEFAULT_ENDPOINT = "https://open.bigmodel.cn";
const QUOTA_PATH = "/api/monitor/usage/quota/limit";
const MODEL_USAGE_PATH = "/api/monitor/usage/model-usage";
const MONTH_MS = 30 * DAY_MS;

interface GlmCodingPlanUsageConfig {
	readonly provider: "zai" | "zhipu-coding-plan";
	readonly defaultEndpoint: string;
	readonly labelPrefix: string;
	readonly idPrefix: string;
}

const ZAI_USAGE_CONFIG: GlmCodingPlanUsageConfig = {
	provider: "zai",
	defaultEndpoint: ZAI_DEFAULT_ENDPOINT,
	labelPrefix: "ZAI",
	idPrefix: "zai",
};

const ZHIPU_CODING_PLAN_USAGE_CONFIG: GlmCodingPlanUsageConfig = {
	provider: "zhipu-coding-plan",
	defaultEndpoint: ZHIPU_DEFAULT_ENDPOINT,
	labelPrefix: "Zhipu",
	idPrefix: "zhipu-coding-plan",
};

interface ZaiUsageDetail {
	modelCode?: string;
	usage?: number;
}

function normalizeBaseUrl(baseUrl: string | undefined, defaultEndpoint: string): string {
	if (!baseUrl?.trim()) return defaultEndpoint;
	try {
		return new URL(baseUrl.trim()).origin;
	} catch {
		return defaultEndpoint;
	}
}

interface ZaiUsageLimitItem {
	type?: string;
	usage?: number;
	currentValue?: number;
	percentage?: number;
	remaining?: number;
	nextResetTime?: number;
	unit?: number;
	number?: number;
	usageDetails?: ZaiUsageDetail[];
}

interface ZaiQuotaPayload {
	success?: boolean;
	code?: number;
	msg?: string;
	data?: {
		limits?: ZaiUsageLimitItem[];
		/** Coding-plan tier (e.g. "lite", "pro", "max") surfaced as the plan label. */
		level?: string;
	};
}

function parseMillis(value: unknown): number | undefined {
	const parsed = toNumber(value);
	if (parsed === undefined) return undefined;
	return parsed > 1_000_000_000_000 ? parsed : parsed * 1000;
}

function parseUsageDetails(value: unknown): ZaiUsageDetail[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const details: ZaiUsageDetail[] = [];
	for (const item of value) {
		if (!isRecord(item)) continue;
		const modelCode = typeof item.modelCode === "string" && item.modelCode ? item.modelCode : undefined;
		const usage = toNumber(item.usage);
		details.push({
			...(modelCode !== undefined ? { modelCode } : {}),
			...(usage !== undefined ? { usage } : {}),
		});
	}
	return details.length > 0 ? details : undefined;
}

function parseLimitItem(value: unknown): ZaiUsageLimitItem | null {
	if (!isRecord(value)) return null;
	const type = typeof value.type === "string" ? value.type : undefined;
	if (!type) return null;
	return {
		type,
		usage: toNumber(value.usage),
		currentValue: toNumber(value.currentValue),
		percentage: toNumber(value.percentage),
		remaining: toNumber(value.remaining),
		nextResetTime: parseMillis(value.nextResetTime),
		unit: toNumber(value.unit),
		number: toNumber(value.number),
		usageDetails: parseUsageDetails(value.usageDetails),
	};
}

/** Z.AI `percentage` is 0-100 and may overshoot; clamp it to a used fraction. */
function percentageFraction(percentage: number | undefined): number | undefined {
	return percentage === undefined ? undefined : Math.min(Math.max(percentage / 100, 0), 1);
}

function formatDate(value: Date): string {
	const pad = (input: number) => String(input).padStart(2, "0");
	return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}+${pad(value.getHours())}:${pad(
		value.getMinutes(),
	)}:${pad(value.getSeconds())}`;
}

function formatCountedUnit(count: number, singular: string): string {
	const suffix = count === 1 ? "" : "s";
	return `${count} ${singular}${suffix}`;
}

function buildZaiWindow(parsed: ZaiUsageLimitItem): UsageWindow {
	const count = parsed.number !== undefined && parsed.number > 0 ? parsed.number : 1;
	let id: string;
	let label: string;
	let durationMs: number | undefined;
	switch (parsed.unit) {
		case 3:
			id = `${count}h`;
			label = formatCountedUnit(count, "Hour");
			durationMs = count * HOUR_MS;
			break;
		case 4:
			id = `${count}d`;
			label = formatCountedUnit(count, "Day");
			durationMs = count * DAY_MS;
			break;
		case 5:
			id = `${count}mo`;
			label = count === 1 ? "Monthly" : formatCountedUnit(count, "Month");
			durationMs = count * MONTH_MS;
			break;
		case 6:
			id = "1w";
			label = "Weekly";
			durationMs = WEEK_MS;
			break;
		default:
			id = parsed.unit !== undefined ? `${count}u${parsed.unit}` : "quota";
			label = "Quota";
			break;
	}
	return {
		id,
		label,
		...(durationMs !== undefined ? { durationMs } : {}),
		...(parsed.nextResetTime !== undefined ? { resetsAt: parsed.nextResetTime } : {}),
	};
}

function isZaiFeatureRequestLimit(parsed: ZaiUsageLimitItem): boolean {
	const detailCodes =
		parsed.usageDetails?.map(detail => detail.modelCode).filter((code): code is string => !!code) ?? [];
	return detailCodes.includes("search-prime") && detailCodes.includes("web-reader") && detailCodes.includes("zread");
}

function requestQuotaLabel(parsed: ZaiUsageLimitItem, labelPrefix: string): string {
	if (isZaiFeatureRequestLimit(parsed)) return `${labelPrefix} Zread Quota`;
	return `${labelPrefix} Request Quota`;
}

function buildModelUsageUrl(baseUrl: string, now: Date): string {
	const start = new Date(now.getTime() - WEEK_MS);
	const startTime = formatDate(start);
	const endTime = formatDate(now);
	return `${baseUrl}${MODEL_USAGE_PATH}?startTime=${encodeURIComponent(startTime)}&endTime=${encodeURIComponent(endTime)}`;
}

function getCredentialLimits(report: UsageReport, idPrefix: string): UsageLimit[] {
	return report.limits.filter(
		limit =>
			limit.id.startsWith(`${idPrefix}:requests:`) ||
			limit.id.startsWith(`${idPrefix}:tokens:`) ||
			limit.id.startsWith(`${idPrefix}:credits:`),
	);
}

function zaiLimitPressure(limit: UsageLimit): number {
	const fraction = limit.amount.usedFraction;
	return typeof fraction === "number" && Number.isFinite(fraction) ? fraction : -1;
}

function rankRequestLimits(report: UsageReport, idPrefix: string): UsageLimit[] {
	const requestLimits = report.limits.filter(limit => limit.id.startsWith(`${idPrefix}:requests:`));
	const credentialLimits = getCredentialLimits(report, idPrefix);
	const limits = requestLimits.length > 0 ? requestLimits : credentialLimits;
	// Mixed-meter payloads (tokens + credits on the same plan) can repeat a
	// window; keep the most-binding limit per window so a second 5h row never
	// displaces the weekly window when primary/secondary are picked positionally.
	const byWindow = new Map<string, UsageLimit>();
	for (const limit of limits) {
		const windowKey = limit.window?.id ?? limit.scope.windowId ?? limit.id;
		const current = byWindow.get(windowKey);
		if (!current || zaiLimitPressure(limit) > zaiLimitPressure(current)) byWindow.set(windowKey, limit);
	}
	const ranked = [...byWindow.values()];
	ranked.sort((left, right) => {
		const leftDuration = left.window?.durationMs ?? Number.POSITIVE_INFINITY;
		const rightDuration = right.window?.durationMs ?? Number.POSITIVE_INFINITY;
		if (leftDuration !== rightDuration) return leftDuration - rightDuration;
		const leftReset = left.window?.resetsAt ?? Number.POSITIVE_INFINITY;
		const rightReset = right.window?.resetsAt ?? Number.POSITIVE_INFINITY;
		return leftReset - rightReset;
	});
	return ranked;
}

async function fetchGlmCodingPlanUsage(
	config: GlmCodingPlanUsageConfig,
	params: UsageFetchParams,
	ctx: UsageFetchContext,
): Promise<UsageReport | null> {
	if (params.provider !== config.provider) return null;
	const credential = params.credential;
	// Sign-in (oauth) stores a project access token in accessToken; the paste
	// path stores the raw key in apiKey. Endpoints that took the key accept the
	// token in its place (ZCode's project-token migration), so both go verbatim
	// as the Authorization header (no Bearer prefix).
	const token = credential.type === "oauth" ? credential.accessToken : credential.apiKey;
	if (!token) return null;

	const baseUrl = normalizeBaseUrl(params.baseUrl, config.defaultEndpoint);
	const url = `${baseUrl}${QUOTA_PATH}`;
	const headers: Record<string, string> = {
		Authorization: token,
		"Content-Type": "application/json",
		"User-Agent": USER_AGENT,
	};

	let payload: ZaiQuotaPayload | null = null;
	try {
		const response = await ctx.fetch(url, {
			headers,
			signal: params.signal,
		});
		if (!response.ok) {
			ctx.logger?.warn(`${config.labelPrefix} usage fetch failed`, {
				status: response.status,
				statusText: response.statusText,
			});
			return null;
		}
		payload = (await response.json()) as ZaiQuotaPayload;
	} catch (error) {
		ctx.logger?.warn(`${config.labelPrefix} usage fetch error`, { error: String(error) });
		return null;
	}

	if (!payload) return null;
	if (payload.success !== true) {
		// An account without a GLM Coding Plan (pay-as-you-go models only) answers
		// `{code: 500, msg: "当前用户不存在coding plan"}`: nothing to meter, not a failure.
		if (typeof payload.msg === "string" && /不存在\s*coding\s*plan|no\s+coding\s+plan/i.test(payload.msg)) {
			ctx.logger?.debug(`${config.labelPrefix} account has no Coding Plan to meter`, { code: payload.code });
			return null;
		}
		ctx.logger?.warn(`${config.labelPrefix} usage response invalid`, { code: payload.code, message: payload.msg });
		return null;
	}

	const limitsPayload = Array.isArray(payload.data?.limits) ? payload.data?.limits : [];
	const limits: UsageLimit[] = [];

	for (const rawLimit of limitsPayload) {
		const parsed = parseLimitItem(rawLimit);
		if (!parsed) continue;
		if (parsed.type === "TOKENS_LIMIT") {
			const amount = buildUsageAmount({
				used: parsed.currentValue,
				limit: parsed.usage,
				remaining: parsed.remaining,
				usedFraction: percentageFraction(parsed.percentage),
				unit: "tokens",
			});
			const window = buildZaiWindow(parsed);
			limits.push({
				id: `${config.idPrefix}:tokens:${window.id}`,
				label: `${config.labelPrefix} ${window.label} Token Quota`,
				scope: {
					provider: params.provider,
					windowId: window.id,
					shared: true,
				},
				window,
				amount,
				status: amount.usedFraction === undefined ? undefined : usageStatus(amount.usedFraction),
			});
		}
		if (parsed.type === "TIME_LIMIT") {
			const window = buildZaiWindow(parsed);
			const amount = buildUsageAmount({
				used: parsed.currentValue,
				limit: parsed.usage,
				remaining: parsed.remaining,
				usedFraction: percentageFraction(parsed.percentage),
				unit: "requests",
			});
			const featureLimit = isZaiFeatureRequestLimit(parsed);
			limits.push({
				id: featureLimit
					? `${config.idPrefix}:features:zread:${window.id}`
					: `${config.idPrefix}:requests:${window.id}`,
				label: requestQuotaLabel(parsed, config.labelPrefix),
				scope: {
					provider: params.provider,
					windowId: window.id,
					shared: !featureLimit,
					...(featureLimit ? { tier: "zread" } : {}),
				},
				window,
				amount,
				status: amount.usedFraction === undefined ? undefined : usageStatus(amount.usedFraction),
			});
		}
		if (parsed.type === "CREDIT_LIMIT") {
			// GLM Coding Plan windows (e.g. 12k credits / 5h + 60k credits / week):
			// `usage` is the plan's credit allotment, `currentValue` the spend.
			// `percentage` is a server-rounded integer (11 for 1438/12000 ≈ 11.98%),
			// so prefer the exact ratio and fall back to `percentage` whenever none
			// exists, including rows that carry only `remaining`. The unit is `percent`
			// only when the row has no absolute fields at all.
			const window = buildZaiWindow(parsed);
			const hasExactRatio = parsed.currentValue !== undefined && parsed.usage !== undefined && parsed.usage > 0;
			const percentOnly =
				parsed.currentValue === undefined && parsed.usage === undefined && parsed.remaining === undefined;
			const amount = buildUsageAmount({
				used: parsed.currentValue,
				limit: parsed.usage,
				remaining: parsed.remaining,
				usedFraction: hasExactRatio ? undefined : percentageFraction(parsed.percentage),
				unit: percentOnly && parsed.percentage !== undefined ? "percent" : "credits",
			});
			limits.push({
				id: `${config.idPrefix}:credits:${window.id}`,
				label: `${config.labelPrefix} ${window.label} Credit Quota`,
				scope: {
					provider: params.provider,
					windowId: window.id,
					shared: true,
				},
				window,
				amount,
				status: amount.usedFraction === undefined ? undefined : usageStatus(amount.usedFraction),
			});
		}
	}

	if (limits.length === 0) return null;

	const report: UsageReport = {
		provider: params.provider,
		fetchedAt: Date.now(),
		limits,
		metadata: {
			endpoint: url,
			accountId: credential.accountId,
			email: credential.email,
			...(typeof payload.data?.level === "string" && payload.data.level ? { planType: payload.data.level } : {}),
		},
		raw: payload,
	};

	const modelUsageUrl = buildModelUsageUrl(baseUrl, new Date());
	try {
		const response = await ctx.fetch(modelUsageUrl, {
			headers,
			signal: params.signal,
		});
		if (response.ok) {
			const modelUsagePayload = (await response.json()) as unknown;
			if (isRecord(modelUsagePayload)) {
				report.metadata = {
					...report.metadata,
					modelUsage: modelUsagePayload,
				};
			}
		}
	} catch (error) {
		ctx.logger?.debug(`${config.labelPrefix} model usage fetch failed`, { error: String(error) });
	}

	return report;
}

function createGlmCodingPlanUsageProvider(config: GlmCodingPlanUsageConfig): UsageProvider {
	return {
		id: config.provider,
		cacheVersion: 2,
		fetchUsage: (params, ctx) => fetchGlmCodingPlanUsage(config, params, ctx),
		supports: params =>
			params.provider === config.provider &&
			(params.credential.type === "oauth"
				? Boolean(params.credential.accessToken)
				: Boolean(params.credential.apiKey)),
	};
}

function createGlmCodingPlanRankingStrategy(idPrefix: string): CredentialRankingStrategy {
	return {
		// Pre-scoping GLM Coding Plan quota blocks are unscoped; let the usage preflight probe them.
		healsGlobalBlocks: true,
		findWindowLimits(report) {
			const ranked = rankRequestLimits(report, idPrefix);
			return { primary: ranked[0], secondary: ranked[1] };
		},
		scopeLimits(report) {
			return getCredentialLimits(report, idPrefix);
		},
		// All GLM requests share the account's quota pool; keep reactive blocks
		// separate from provider-wide failures that a usage report cannot heal.
		blockScope() {
			return "credits";
		},
		healableBlockScopes(report) {
			const limits = getCredentialLimits(report, idPrefix);
			const poolLimits = limits.filter(
				limit => limit.id.startsWith(`${idPrefix}:credits:`) || limit.id.startsWith(`${idPrefix}:tokens:`),
			);
			// A feature-only report cannot prove the shared credit/token pool recovered.
			if (poolLimits.length === 0) return [];
			// Some plans report only the 5-hour window; it says nothing about a
			// block that outlasts it, such as one from a weekly cap.
			const longestMs = Math.max(...poolLimits.map(limit => limit.window?.durationMs ?? Number.POSITIVE_INFINITY));
			const maxBlockMs = Number.isFinite(longestMs) ? longestMs : undefined;
			return [
				{ blockScope: "credits", limits, maxBlockMs },
				{ blockScope: "", limits, maxBlockMs },
			];
		},
		windowDefaults: {
			primaryMs: 5 * HOUR_MS,
			secondaryMs: WEEK_MS,
		},
	};
}

/** Fetches the account-wide quota windows for ZAI credentials. */
export const zaiUsageProvider: UsageProvider = createGlmCodingPlanUsageProvider(ZAI_USAGE_CONFIG);

/** Fetches the account-wide quota windows for domestic Zhipu Coding Plan credentials. */
export const zhipuCodingPlanUsageProvider: UsageProvider =
	createGlmCodingPlanUsageProvider(ZHIPU_CODING_PLAN_USAGE_CONFIG);

/** Ranks ZAI credentials and identifies quota blocks a live report can heal. */
export const zaiRankingStrategy: CredentialRankingStrategy = createGlmCodingPlanRankingStrategy(
	ZAI_USAGE_CONFIG.idPrefix,
);

/** Ranks Zhipu Coding Plan credentials and identifies quota blocks a live report can heal. */
export const zhipuCodingPlanRankingStrategy: CredentialRankingStrategy = createGlmCodingPlanRankingStrategy(
	ZHIPU_CODING_PLAN_USAGE_CONFIG.idPrefix,
);
