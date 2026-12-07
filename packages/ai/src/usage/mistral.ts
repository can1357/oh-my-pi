/**
 * Mistral Pro / Individual billing budget usage provider.
 *
 * `GET https://api.mistral.ai/v1/billing/budget` accepts a regular Mistral API
 * key (including keys minted via `mistral-vibe-sign-in`) and returns the
 * account's monthly `vibe_budget` (Included Vibe & Studio allowance) and
 * `api_budget` (Included API allowance) with exact `usage_percentage`,
 * `initial_budget`, `currency`, `reset_at`, and `payg_enabled`.
 */
import {
	isMistralVibeAttributionEnabled,
	isOfficialMistralApiUrl,
	MISTRAL_API_BASE_URL,
	MISTRAL_BILLING_BUDGET_PATH,
	mistralVibeClientHeaders,
} from "@oh-my-pi/pi-catalog/wire/mistral";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { ProviderHttpError } from "../error";
import type {
	UsageAmount,
	UsageFetchContext,
	UsageFetchParams,
	UsageLimit,
	UsageProvider,
	UsageReport,
	UsageStatus,
} from "../usage";
import { DAY_MS, parseIsoTimestamp, usageStatus } from "./shared";

const PROVIDER = "mistral";
const ISO_CURRENCY_RE = /^[A-Z]{3}$/;
/** Computes the exact UTC duration of the calendar month ending at `resetsAt`. */
function calendarMonthDurationMs(resetsAt: number): number {
	const resetDate = new Date(resetsAt);
	const year = resetDate.getUTCFullYear();
	const month = resetDate.getUTCMonth();
	const day = resetDate.getUTCDate();
	// Clamp day to the last day of the preceding month (e.g. Mar 31 -> Feb 28/29).
	const daysInPrevMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
	const prevMonthStart = Date.UTC(
		year,
		month - 1,
		Math.min(day, daysInPrevMonth),
		resetDate.getUTCHours(),
		resetDate.getUTCMinutes(),
		resetDate.getUTCSeconds(),
		resetDate.getUTCMilliseconds(),
	);
	const delta = resetsAt - prevMonthStart;
	return delta > 0 ? delta : 30 * DAY_MS;
}

function parseMistralBudgetLimit(
	raw: unknown,
	opts: { id: string; label: string; tier: "vibe" | "api"; accountId?: string },
): UsageLimit | null {
	if (!isRecord(raw)) return null;
	const pct =
		typeof raw.usage_percentage === "number" && Number.isFinite(raw.usage_percentage)
			? raw.usage_percentage
			: undefined;
	if (pct === undefined) return null;

	const initialBudget =
		typeof raw.initial_budget === "number" && Number.isFinite(raw.initial_budget) && raw.initial_budget > 0
			? raw.initial_budget
			: undefined;
	const rawCurrency = typeof raw.currency === "string" ? raw.currency.trim().toUpperCase() : "";
	const validCurrency = rawCurrency === "" ? "USD" : ISO_CURRENCY_RE.test(rawCurrency) ? rawCurrency : undefined;
	const paygEnabled = raw.payg_enabled === true;

	const nonNegativePct = Math.max(0, pct);
	const usedFraction = nonNegativePct / 100;
	const remainingFraction = Math.max(0, 1 - usedFraction);

	const notes: string[] = [];
	let amount: UsageAmount;
	if (initialBudget !== undefined && validCurrency === "USD") {
		const rawUsed = (nonNegativePct / 100) * initialBudget;
		const used = Math.round(rawUsed * 100) / 100;
		const remaining = Math.max(0, Math.round((initialBudget - rawUsed) * 100) / 100);
		amount = {
			used,
			limit: initialBudget,
			remaining,
			usedFraction,
			remainingFraction,
			unit: "usd",
		};
	} else {
		amount = {
			used: nonNegativePct,
			limit: 100,
			remaining: Math.max(0, 100 - nonNegativePct),
			usedFraction,
			remainingFraction,
			unit: "percent",
		};
		if (initialBudget !== undefined && validCurrency !== undefined) {
			const rawUsed = (nonNegativePct / 100) * initialBudget;
			notes.push(`${rawUsed.toFixed(2)} / ${initialBudget.toFixed(2)} ${validCurrency}`);
		}
	}

	const resetsAt = typeof raw.reset_at === "string" ? parseIsoTimestamp(raw.reset_at) : undefined;
	const durationMs = resetsAt !== undefined ? calendarMonthDurationMs(resetsAt) : 30 * DAY_MS;

	const baseStatus = usageStatus(usedFraction);
	// When pay-as-you-go overage is enabled, Mistral continues serving past 100%
	// of the included monthly allowance instead of hard-blocking requests.
	const status: UsageStatus = baseStatus === "exhausted" && paygEnabled ? "warning" : baseStatus;
	if (paygEnabled) {
		notes.push("Pay-as-you-go overage enabled");
	}

	return {
		id: opts.id,
		label: opts.label,
		scope: {
			provider: PROVIDER,
			tier: opts.tier,
			windowId: "monthly",
			...(opts.accountId ? { accountId: opts.accountId } : {}),
		},
		window: {
			id: "monthly",
			label: "Monthly",
			durationMs,
			...(resetsAt !== undefined ? { resetsAt } : {}),
		},
		amount,
		status,
		...(notes.length > 0 ? { notes } : {}),
	};
}

async function fetchMistralUsage(params: UsageFetchParams, ctx: UsageFetchContext): Promise<UsageReport | null> {
	if (params.provider !== PROVIDER) return null;
	const credential = params.credential;
	if (credential.type !== "api_key") return null;
	const apiKey = credential.apiKey?.trim();
	if (!apiKey) return null;

	const rawBaseUrl = params.baseUrl?.trim() || MISTRAL_API_BASE_URL;
	let baseUrl = rawBaseUrl.replace(/\/+$/, "");
	if (isOfficialMistralApiUrl(baseUrl)) {
		const parsed = new URL(baseUrl);
		if (parsed.pathname === "/" || parsed.pathname === "") {
			baseUrl = `${baseUrl}/v1`;
		}
	}
	const url = `${baseUrl}${MISTRAL_BILLING_BUDGET_PATH}`;
	let payload: unknown;
	try {
		const response = await ctx.fetch(url, {
			headers: {
				...(isMistralVibeAttributionEnabled({ provider: PROVIDER, baseUrl }) ? mistralVibeClientHeaders() : {}),
				Authorization: `Bearer ${apiKey}`,
				Accept: "application/json",
			},
			signal: params.signal,
		});
		if (response.status === 401) {
			throw new ProviderHttpError(
				`Mistral usage endpoint returned ${response.status} ${response.statusText}`.trim(),
				response.status,
			);
		}
		// Org/enterprise keys without billing-read scope or PAYG-only accounts
		// without monthly allowances can answer 403/404 while inference still
		// succeeds — treat as unmeterable rather than invalidating the key.
		if (response.status === 403 || response.status === 404) {
			ctx.logger?.debug("Mistral usage endpoint unavailable for this credential", {
				url,
				status: response.status,
			});
			return null;
		}
		if (!response.ok) {
			ctx.logger?.warn("Mistral usage fetch failed", {
				url,
				status: response.status,
				statusText: response.statusText,
			});
			return null;
		}
		payload = await response.json();
	} catch (error) {
		if (error instanceof ProviderHttpError) throw error;
		ctx.logger?.warn("Mistral usage fetch error", { url, error: String(error) });
		return null;
	}
	if (!isRecord(payload)) return null;

	const accountId = credential.email ?? credential.accountId;
	const limits: UsageLimit[] = [];
	const vibe = parseMistralBudgetLimit(payload.vibe_budget, {
		id: "mistral:vibe:monthly",
		label: "Vibe & Studio",
		tier: "vibe",
		accountId,
	});
	if (vibe) limits.push(vibe);

	const hasSplitBuckets = "vibe_budget" in payload || "api_budget" in payload;
	const apiRaw = "api_budget" in payload ? payload.api_budget : hasSplitBuckets ? undefined : payload;
	const api = parseMistralBudgetLimit(apiRaw, {
		id: "mistral:api:monthly",
		label: "API Allowance",
		tier: "api",
		accountId,
	});
	if (api) limits.push(api);

	if (limits.length === 0) return null;

	const metadata: UsageReport["metadata"] = { endpoint: url };
	if (credential.email) metadata.email = credential.email;
	if (credential.accountId) metadata.accountId = credential.accountId;

	return {
		provider: PROVIDER,
		fetchedAt: Date.now(),
		limits,
		metadata,
		raw: payload,
	};
}

export const mistralUsageProvider: UsageProvider = {
	id: PROVIDER,
	fetchUsage: fetchMistralUsage,
	supports: params =>
		params.provider === PROVIDER && params.credential.type === "api_key" && Boolean(params.credential.apiKey?.trim()),
	validatesCredentials: true,
};
