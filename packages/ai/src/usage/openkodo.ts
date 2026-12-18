import { ProviderHttpError } from "../error";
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

const OPENKODO_PROVIDER = "openkodo";
const DEFAULT_USAGE_URL = "https://api.openkodo.ai/api/plugin/usage";
const FIRST_PARTY_HOST = "api.openkodo.ai";
const USAGE_PATH = "/api/plugin/usage";

const MICROS_PER_USD = 1_000_000;

function resolveUsageUrl(baseUrl?: string): string {
	const trimmed = baseUrl?.trim().replace(/\/+$/, "");
	if (!trimmed) return DEFAULT_USAGE_URL;
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return DEFAULT_USAGE_URL;
	}
	// The inference base is `https://api.openkodo.ai/v1`; the usage account
	// route lives on the first-party host at `/api/plugin/usage`.
	if (parsed.hostname === FIRST_PARTY_HOST) return DEFAULT_USAGE_URL;
	return `${parsed.origin}${USAGE_PATH}`;
}

function finiteNonNegative(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
	return value;
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Parses `undefined`/`null` as absent, a finite number as a clamped 0..1 fraction, and anything else as malformed. */
function parsePercentFraction(value: unknown): { ok: true; fraction?: number } | { ok: false } {
	if (value === undefined || value === null) return { ok: true };
	if (typeof value !== "number" || !Number.isFinite(value)) return { ok: false };
	const fraction = Math.min(Math.max(value / 100, 0), 1);
	return { ok: true, fraction };
}

function parseResetTimestamp(value: unknown): number | undefined {
	if (typeof value === "string") {
		const iso = parseIsoTimestamp(value);
		if (iso !== undefined) return iso;
		return parsePositiveTimestamp(value);
	}
	return parsePositiveTimestamp(value);
}

interface WindowSpec {
	limitId: "rolling-5h" | "weekly";
	windowId: "5h" | "7d";
	limitLabel: string;
	windowLabel: string;
	durationMs: number;
	costKey: string;
	limitKey: string;
	percentKey: string;
	resetKey: string;
}

const WINDOWS: readonly WindowSpec[] = [
	{
		limitId: "rolling-5h",
		windowId: "5h",
		limitLabel: "5 Hour limit",
		windowLabel: "5 Hour",
		durationMs: 5 * HOUR_MS,
		costKey: "cost_5h_micros",
		limitKey: "credits_per_5h_micros",
		percentKey: "window_5h_used_pct",
		resetKey: "resets_5h_at",
	},
	{
		limitId: "weekly",
		windowId: "7d",
		limitLabel: "Weekly limit",
		windowLabel: "Weekly",
		durationMs: WEEK_MS,
		costKey: "cost_7d_micros",
		limitKey: "credits_per_week_micros",
		percentKey: "window_7d_used_pct",
		resetKey: "resets_7d_at",
	},
];

function buildWindowLimit(spec: WindowSpec, payload: Record<string, unknown>): UsageLimit | undefined {
	const costMicros = finiteNonNegative(payload[spec.costKey]);
	const limitMicros = finiteNonNegative(payload[spec.limitKey]);
	if (costMicros === undefined || limitMicros === undefined) return undefined;
	const percent = parsePercentFraction(payload[spec.percentKey]);
	if (!percent.ok) return undefined;
	const resetsAt = parseResetTimestamp(payload[spec.resetKey]);
	if (resetsAt === undefined) return undefined;

	const used = costMicros / MICROS_PER_USD;
	const limit = limitMicros / MICROS_PER_USD;
	const amount = buildUsageAmount({
		used,
		limit,
		remaining: Math.max(0, limit - used),
		...(percent.fraction !== undefined ? { usedFraction: percent.fraction } : {}),
		unit: "usd",
	});
	const window: UsageWindow = {
		id: spec.windowId,
		label: spec.windowLabel,
		durationMs: spec.durationMs,
		resetsAt,
	};
	return {
		id: spec.limitId,
		label: spec.limitLabel,
		scope: {
			provider: OPENKODO_PROVIDER,
			windowId: spec.windowId,
			shared: true,
		},
		window,
		amount,
		status: usageStatus(amount.usedFraction),
	};
}

function buildMonthlyLimit(
	payload: Record<string, unknown>,
	includedMicros: number,
	remainingMicros: number,
): UsageLimit | undefined {
	const percent = parsePercentFraction(payload.plan_used_pct);
	if (!percent.ok) return undefined;
	const resetsAt = parseResetTimestamp(payload.period_end);
	if (resetsAt === undefined) return undefined;

	const usedMicros = Math.max(0, includedMicros - remainingMicros);
	const amount = buildUsageAmount({
		used: usedMicros / MICROS_PER_USD,
		limit: includedMicros / MICROS_PER_USD,
		remaining: remainingMicros / MICROS_PER_USD,
		...(percent.fraction !== undefined ? { usedFraction: percent.fraction } : {}),
		unit: "usd",
	});
	return {
		id: "monthly",
		label: "Monthly allowance",
		scope: {
			provider: OPENKODO_PROVIDER,
			windowId: "monthly",
			shared: true,
		},
		window: {
			id: "monthly",
			label: "Monthly",
			resetsAt,
		},
		amount,
		status: usageStatus(amount.usedFraction),
	};
}

async function fetchOpenKodoUsage(params: UsageFetchParams, ctx: UsageFetchContext): Promise<UsageReport | null> {
	if (params.provider !== OPENKODO_PROVIDER) return null;
	const credential = params.credential;
	if (credential.type !== "api_key" || !credential.apiKey) return null;

	const url = resolveUsageUrl(params.baseUrl);
	let payload: unknown;
	try {
		const response = await ctx.fetch(url, {
			headers: {
				Authorization: `Bearer ${credential.apiKey}`,
				Accept: "application/json",
			},
			signal: params.signal,
		});
		if (!response.ok) {
			// 401 (missing/invalid key) and 403 (forbidden plan) must throw so
			// credential checks flag the key as bad; other statuses are
			// transient and return null so the last-good report keeps serving.
			throwOnUsageAuthFailure(response, "OpenKodo");
			ctx.logger?.warn("OpenKodo usage fetch failed", {
				status: response.status,
				statusText: response.statusText,
			});
			return null;
		}
		payload = (await response.json()) as unknown;
	} catch (error) {
		if (error instanceof ProviderHttpError) throw error;
		ctx.logger?.warn("OpenKodo usage fetch error", { error: String(error) });
		return null;
	}

	if (!isRecord(payload)) {
		ctx.logger?.warn("OpenKodo usage response was not an object");
		return null;
	}
	const includedMicros = finiteNonNegative(payload.credits_included_micros);
	if (includedMicros === undefined) {
		ctx.logger?.warn("OpenKodo usage response missing credits_included_micros");
		return null;
	}
	const remainingMicros = finiteNonNegative(payload.credits_remaining_micros) ?? includedMicros;

	const limits: UsageLimit[] = [];
	for (const spec of WINDOWS) {
		const limit = buildWindowLimit(spec, payload);
		if (limit) limits.push(limit);
	}
	// All-or-nothing for the required windows: a partial report would overwrite
	// the complete last-good report in the usage cache, dropping the windows
	// used for ranking and display. The monthly window is only reported when
	// the account carries an included credit allowance.
	if (limits.length !== WINDOWS.length) {
		ctx.logger?.warn("OpenKodo usage response missing or malformed windows", {
			decoded: limits.map(limit => limit.id),
		});
		return null;
	}
	if (includedMicros > 0) {
		const monthly = buildMonthlyLimit(payload, includedMicros, remainingMicros);
		if (!monthly) {
			ctx.logger?.warn("OpenKodo usage response had a malformed monthly window");
			return null;
		}
		limits.push(monthly);
	}

	const plan = nonEmptyString(payload.plan);
	const planCode = nonEmptyString(payload.plan_code);
	const email = nonEmptyString(payload.email);
	return {
		provider: OPENKODO_PROVIDER,
		fetchedAt: Date.now(),
		limits,
		metadata: {
			...(plan !== undefined ? { plan } : {}),
			...(planCode !== undefined ? { planCode } : {}),
			...(email !== undefined ? { email } : {}),
			creditsRemainingUsd: remainingMicros / MICROS_PER_USD,
			creditsIncludedUsd: includedMicros / MICROS_PER_USD,
			endpoint: url,
		},
		raw: payload,
	};
}

export const openkodoUsageProvider: UsageProvider = {
	id: OPENKODO_PROVIDER,
	fetchUsage: fetchOpenKodoUsage,
	supports: params => params.provider === OPENKODO_PROVIDER && params.credential.type === "api_key",
	validatesCredentials: true,
};

/**
 * Multi-key pools rank by real headroom on the 5h and weekly windows.
 *
 * The monthly window is deliberately display-only, mirroring OpenCode Go: an
 * exhausted monthly allowance can still serve requests when the account's
 * balance fallback is usable, and the usage endpoint does not report that
 * flag — blocking on it would bench a working key until the billing period
 * ends. Hard monthly failures still rotate credentials via usage-limit error
 * classification.
 */
export const openkodoRankingStrategy: CredentialRankingStrategy = {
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
