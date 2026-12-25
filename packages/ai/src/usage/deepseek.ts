import { toNumber } from "@oh-my-pi/pi-catalog/utils";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { ProviderHttpError } from "../error";
import type {
	UsageFetchContext,
	UsageFetchParams,
	UsageLimit,
	UsageProvider,
	UsageReport,
	UsageStatus,
} from "../usage";
import { throwOnUsageAuthFailure } from "./shared";

const PROVIDER = "deepseek";
const DEFAULT_BASE_URL = "https://api.deepseek.com";

/** DeepSeek serves `/user/balance` at the API root, even when inference uses `/v1`, `/beta`, or `/anthropic`. */
function balanceEndpoint(baseUrl: string | undefined): string {
	const root = (baseUrl?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "").replace(/(?:\/(?:v1|beta|anthropic))+$/i, "");
	return `${root}/user/balance`;
}

interface BalanceInfo {
	currency: string;
	unit: "unknown" | "usd";
	remaining: number;
	granted?: number;
	toppedUp?: number;
}

const ISO_4217_CURRENCY = /^[A-Z]{3}$/;

function parseBalance(entry: unknown): BalanceInfo | undefined {
	if (!isRecord(entry)) return undefined;
	if (typeof entry.currency !== "string") return undefined;
	const currency = entry.currency.trim().toUpperCase();
	if (!ISO_4217_CURRENCY.test(currency)) return undefined;
	// Keep `usd` for backward compatibility; other currencies use the optional
	// ISO 4217 `currency` field instead of widening the UsageUnit enum.
	const unit = currency === "USD" ? "usd" : "unknown";
	const remaining = toNumber(entry.total_balance);
	if (remaining === undefined) return undefined;
	return {
		currency,
		unit,
		remaining,
		granted: toNumber(entry.granted_balance),
		toppedUp: toNumber(entry.topped_up_balance),
	};
}

function balanceNotes(balance: BalanceInfo): string[] | undefined {
	const { granted, toppedUp, currency } = balance;
	if (granted === undefined || granted <= 0) return undefined;
	const note = `Granted ${granted.toFixed(2)} ${currency}`;
	return [toppedUp === undefined ? note : `${note} · topped up ${toppedUp.toFixed(2)} ${currency}`];
}

async function fetchDeepSeekUsage(params: UsageFetchParams, ctx: UsageFetchContext): Promise<UsageReport | null> {
	if (params.provider !== PROVIDER) return null;
	const credential = params.credential;
	if (credential.type !== "api_key" || !credential.apiKey) return null;

	const url = balanceEndpoint(params.baseUrl);
	let payload: unknown;
	try {
		const response = await ctx.fetch(url, {
			headers: { Authorization: `Bearer ${credential.apiKey}`, Accept: "application/json" },
			redirect: "error",
			signal: params.signal,
		});
		throwOnUsageAuthFailure(response, "DeepSeek");
		if (response.status === 429) ctx.onRateLimit?.(response.headers.get("retry-after"));
		if (!response.ok) return null;
		payload = await response.json();
	} catch (error) {
		if (error instanceof ProviderHttpError) throw error;
		ctx.logger?.warn("DeepSeek usage fetch error", { url, error: String(error) });
		return null;
	}

	if (!isRecord(payload) || typeof payload.is_available !== "boolean" || !Array.isArray(payload.balance_infos)) {
		return null;
	}
	// `is_available` is account-wide, so every currency carries the same status:
	// a zeroed currency must not mark an account exhausted while another currency still has funds.
	const status: UsageStatus = payload.is_available ? "ok" : "exhausted";

	const limits: UsageLimit[] = [];
	const seen = new Set<string>();
	for (const entry of payload.balance_infos) {
		const balance = parseBalance(entry);
		if (!balance || seen.has(balance.currency)) continue;
		seen.add(balance.currency);
		const notes = balanceNotes(balance);
		const amount: UsageLimit["amount"] =
			balance.unit === "usd"
				? { remaining: balance.remaining, unit: "usd" }
				: { remaining: balance.remaining, unit: "unknown", currency: balance.currency };
		limits.push({
			id: `${PROVIDER}:${balance.currency.toLowerCase()}`,
			label: `${balance.currency} balance`,
			// The balance is an account-level prepaid pool: keys issued by the
			// same account see the same amount, so consumers collapse rather than sum it.
			scope: { provider: PROVIDER, windowId: "balance", shared: true },
			amount,
			status,
			...(notes ? { notes } : {}),
		});
	}
	if (limits.length === 0) return null;

	return {
		provider: PROVIDER,
		fetchedAt: Date.now(),
		limits,
		metadata: { endpoint: url },
		raw: payload,
	};
}

export const deepseekUsageProvider: UsageProvider = {
	id: PROVIDER,
	fetchUsage: fetchDeepSeekUsage,
	supports: params => params.provider === PROVIDER && params.credential.type === "api_key",
	validatesCredentials: true,
};
