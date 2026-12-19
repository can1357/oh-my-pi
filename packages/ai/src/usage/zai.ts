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
import { listZaiResetStatus, zaiResetStatusToInventory, type ZaiResetStatus } from "./zai-reset";

const DEFAULT_ENDPOINT = "https://api.z.ai";
const QUOTA_PATH = "/api/monitor/usage/quota/limit";
const MODEL_USAGE_PATH = "/api/monitor/usage/model-usage";
const MONTH_MS = 30 * DAY_MS;

interface ZaiUsageDetail {
	modelCode?: string;
	usage?: number;
}

function normalizeZaiBaseUrl(baseUrl?: string): string {
	if (!baseUrl?.trim()) return DEFAULT_ENDPOINT;
	try {
		return new URL(baseUrl.trim()).origin;
	} catch {
		return DEFAULT_ENDPOINT;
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

function requestQuotaLabel(parsed: ZaiUsageLimitItem): string {
	if (isZaiFeatureRequestLimit(parsed)) return "ZAI Zread Quota";
	return "ZAI Request Quota";
}

function buildModelUsageUrl(baseUrl: string, now: Date): string {
	const start = new Date(now.getTime() - WEEK_MS);
	const startTime = formatDate(start);
	const endTime = formatDate(now);
	return `${baseUrl}${MODEL_USAGE_PATH}?startTime=${encodeURIComponent(startTime)}&endTime=${encodeURIComponent(endTime)}`;
}

function getZaiCredentialLimits(report: UsageReport): UsageLimit[] {
	return report.limits.filter(
		limit =>
			limit.id.startsWith("zai:requests:") ||
			limit.id.startsWith("zai:tokens:") ||
			limit.id.startsWith("zai:credits:"),
	);
}

function zaiLimitPressure(limit: UsageLimit): number {
	const fraction = limit.amount.usedFraction;
	return typeof fraction === "number" && Number.isFinite(fraction) ? fraction : -1;
}

function rankZaiRequestLimits(report: UsageReport): UsageLimit[] {
	const requestLimits = report.limits.filter(limit => limit.id.startsWith("zai:requests:"));
	const credentialLimits = getZaiCredentialLimits(report);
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

/**
 * Live coding-plan reset offers for the credential, when it carries the login
 * JWTs. Never rejects and never throws for missing tokens: a credential signed
 * in before this feature (or via API key) simply reports no reset inventory.
 */
async function fetchZaiResetStatus(params: UsageFetchParams, ctx: UsageFetchContext): Promise<ZaiResetStatus | null> {
	const credential = params.credential;
	if (!credential.zcodeJwt || !credential.zaiOauthJwt) return null;
	const outcome = await listZaiResetStatus(
		{ zcodeJwt: credential.zcodeJwt, zaiOauthJwt: credential.zaiOauthJwt },
		{ fetchImpl: ctx.fetch, signal: params.signal },
	);
	// Any listing failure — unauthorized included — reports no inventory; the
	// usage report itself never fails (reauth surfaces via the reset listing).
	return outcome.ok ? outcome.status : null;
}

async function fetchZaiUsage(params: UsageFetchParams, ctx: UsageFetchContext): Promise<UsageReport | null> {
	if (params.provider !== "zai") return null;
	const credential = params.credential;
	// Sign-in (oauth) stores a project access token in accessToken; the paste
	// path stores the raw key in apiKey. Endpoints that took the key accept the
	// token in its place (ZCode's project-token migration), so both go verbatim
	// as the Authorization header (no Bearer prefix).
	const token = credential.type === "oauth" ? credential.accessToken : credential.apiKey;
	if (!token) return null;

	const baseUrl = normalizeZaiBaseUrl(params.baseUrl);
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
			ctx.logger?.warn("ZAI usage fetch failed", { status: response.status, statusText: response.statusText });
			return null;
		}
		payload = (await response.json()) as ZaiQuotaPayload;
	} catch (error) {
		ctx.logger?.warn("ZAI usage fetch error", { error: String(error) });
		return null;
	}

	if (!payload) return null;
	if (payload.success !== true) {
		// An account without a GLM Coding Plan (pay-as-you-go models only) answers
		// `{code: 500, msg: "当前用户不存在coding plan"}`: nothing to meter, not a failure.
		if (typeof payload.msg === "string" && /不存在\s*coding\s*plan|no\s+coding\s+plan/i.test(payload.msg)) {
			ctx.logger?.debug("ZAI account has no Coding Plan to meter", { code: payload.code });
			return null;
		}
		ctx.logger?.warn("ZAI usage response invalid", { code: payload.code, message: payload.msg });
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
				id: `zai:tokens:${window.id}`,
				label: `ZAI ${window.label} Token Quota`,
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
				id: featureLimit ? `zai:features:zread:${window.id}` : `zai:requests:${window.id}`,
				label: requestQuotaLabel(parsed),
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
				id: `zai:credits:${window.id}`,
				label: `ZAI ${window.label} Credit Quota`,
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

	// Coding-plan reset offers come from the zcode control plane, not the MaaS
	// quota endpoint, and need the login JWTs (a minted API key gets 401).
	// Asked for only while the host's reset feature is on, so a session that never
	// claims or spends makes no zcode call. Started here so it overlaps the
	// model-usage fetch; it must never fail the report itself.
	const resetStatus = ctx.resetInventory ? fetchZaiResetStatus(params, ctx) : null;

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
		ctx.logger?.debug("ZAI model usage fetch failed", { error: String(error) });
	}

	const resetStatusResolved = await resetStatus;
	if (resetStatusResolved) {
		report.resetCredits = zaiResetStatusToInventory(resetStatusResolved, Date.now());
	}

	return report;
}

/** Fetches the account-wide quota windows for ZAI credentials. */
export const zaiUsageProvider: UsageProvider = {
	id: "zai",
	cacheVersion: 2,
	fetchUsage: fetchZaiUsage,
	supports: params =>
		params.provider === "zai" &&
		(params.credential.type === "oauth" ? Boolean(params.credential.accessToken) : Boolean(params.credential.apiKey)),
};

/** Ranks ZAI credentials and identifies quota blocks a live report can heal. */
export const zaiRankingStrategy: CredentialRankingStrategy = {
	// Pre-scoping ZAI quota blocks are unscoped; let the usage preflight probe them.
	healsGlobalBlocks: true,
	findWindowLimits(report) {
		const ranked = rankZaiRequestLimits(report);
		return { primary: ranked[0], secondary: ranked[1] };
	},
	scopeLimits(report) {
		const limits = getZaiCredentialLimits(report);
		return limits;
	},
	// All GLM requests share the account's quota pool; keep reactive blocks
	// separate from provider-wide failures that a usage report cannot heal.
	blockScope() {
		return "credits";
	},
	healableBlockScopes(report) {
		const limits = getZaiCredentialLimits(report);
		// A feature-only report cannot prove the shared credit/token pool recovered.
		if (!limits.some(limit => limit.id.startsWith("zai:credits:") || limit.id.startsWith("zai:tokens:"))) {
			return [];
		}
		return [
			{ blockScope: "credits", limits },
			{ blockScope: "", limits },
		];
	},
	windowDefaults: {
		primaryMs: 5 * HOUR_MS,
		secondaryMs: WEEK_MS,
	},
};
