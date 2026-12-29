import { getDefaultModelDiscoveryBaseUrl } from "@oh-my-pi/pi-catalog/provider-models/cache-provider-id";
import { toNumber } from "@oh-my-pi/pi-catalog/utils";
import type { UsageAmount, UsageFetchContext, UsageLimit, UsageProvider, UsageWindow } from "../usage";
import { isRecord } from "../utils";
import { buildUsageAmount, DAY_MS, parseIsoTimestamp, throwOnUsageAuthFailure, usageStatus } from "./shared";

const provider = "neuralwatt";

const ALLOWANCE_PERIODS: readonly unknown[] = ["daily", "weekly", "monthly"];

function quotaLimit(
	id: string,
	label: string,
	unit: UsageAmount["unit"],
	counters: { used: unknown; limit: unknown; remaining: unknown },
	window?: UsageWindow,
): UsageLimit | undefined {
	const limit = toNumber(counters.limit);
	let used = toNumber(counters.used);
	let remaining = toNumber(counters.remaining);
	// Rows may report only one side of the total.
	if (limit !== undefined) {
		if (used === undefined && remaining !== undefined) used = Math.max(0, limit - remaining);
		else if (remaining === undefined && used !== undefined) remaining = Math.max(0, limit - used);
	}
	if (used === undefined && remaining === undefined) return undefined;
	const amount = buildUsageAmount({ used, limit, remaining, unit });
	return {
		id: `${provider}:${id}`,
		label,
		scope: { provider, pool: id },
		amount,
		status: remaining !== undefined && remaining <= 0 ? "exhausted" : usageStatus(amount.usedFraction),
		...(window && { window }),
	};
}

const STRIP_DAYS = 14;

/** Last-seen use of each daily window, today last; undefined before a second day is recorded. */
function dailyStrip(daily: UsageLimit, history: UsageFetchContext["history"]): string | undefined {
	const resetsAt = daily.window?.resetsAt;
	const today = daily.amount.usedFraction;
	if (!history || resetsAt === undefined || today === undefined) return undefined;
	const bar = (fraction: number) => (fraction <= 0 ? "○" : "▁▂▃▄▅▆▇█"[Math.min(7, Math.floor(fraction * 8))]!);
	const days = Array<string>(STRIP_DAYS - 1).fill("·");
	let recorded = false;
	for (const entry of history(resetsAt - STRIP_DAYS * DAY_MS)) {
		if (entry.limitId !== daily.id || entry.resetsAt === undefined || entry.usedFraction === undefined) continue;
		const day = days.length - Math.round((resetsAt - entry.resetsAt) / DAY_MS);
		if (day < 0 || day >= days.length) continue;
		days[day] = bar(entry.usedFraction);
		recorded = true;
	}
	return recorded
		? `Last ${STRIP_DAYS} days (last seen): ${days.join("")}${bar(today)} (○ zero, · no data)`
		: undefined;
}

/** Metered cost and energy this month; free and subscription energy is included, so it is not the bill. */
function monthlyMeter(usage: unknown): string | undefined {
	const month = isRecord(usage) && isRecord(usage.current_month) ? usage.current_month : {};
	const cost = toNumber(month.cost_usd);
	const energy = toNumber(month.energy_kwh);
	const parts: string[] = [];
	if (cost !== undefined) parts.push(`$${cost.toFixed(2)}`);
	if (energy !== undefined) parts.push(`${Number(energy.toFixed(4))} kWh`);
	return parts.length > 0 ? `Metered this month: ${parts.join(" · ")}` : undefined;
}

/** Daily free energy, subscription energy, API credits and the key's spending cap from its `/quota` endpoint. */
export const neuralwattUsageProvider: UsageProvider = {
	id: provider,
	cacheVersion: 1,
	validatesCredentials: true,
	supports: params => params.provider === provider && params.credential.type === "api_key",
	async fetchUsage(params, ctx) {
		const { apiKey } = params.credential;
		if (params.provider !== provider || !apiKey) return null;
		const baseUrl = (params.baseUrl ?? getDefaultModelDiscoveryBaseUrl(provider)!).replace(/\/+$/, "");
		const response = await ctx.fetch(`${baseUrl}/quota`, {
			headers: { Authorization: `Bearer ${apiKey}` },
			signal: params.signal,
		});
		throwOnUsageAuthFailure(response, "Neuralwatt");
		if (response.status === 429) ctx.onRateLimit?.(response.headers.get("retry-after"));
		if (!response.ok) return null;
		const data: unknown = await response.json();
		if (!isRecord(data)) return null;

		const limits: UsageLimit[] = [];
		const { daily_free_energy: daily, subscription, balance, key } = data;
		if (isRecord(daily)) {
			const row = quotaLimit(
				"daily-free",
				"Daily free",
				"kwh",
				{ used: daily.kwh_used, limit: daily.kwh_included, remaining: daily.kwh_remaining },
				{ id: "1d", label: "Daily free", durationMs: DAY_MS, resetsAt: parseIsoTimestamp(daily.reset_at) },
			);
			if (row) {
				const strip = dailyStrip(row, ctx.history);
				if (strip) row.notes = [strip];
				limits.push(row);
			}
		}
		if (isRecord(subscription)) {
			const row = quotaLimit(
				"subscription",
				"Subscription",
				"kwh",
				{ used: subscription.kwh_used, limit: subscription.kwh_included, remaining: subscription.kwh_remaining },
				{ id: "plan", label: "Subscription", resetsAt: parseIsoTimestamp(subscription.kwh_reset_date) },
			);
			if (row) {
				// Requests keep working past the included energy, billed as overage.
				if (subscription.in_overage === true) row.status = "warning";
				limits.push(row);
			}
		}
		if (isRecord(balance)) {
			const row = quotaLimit("credits", "API credits", "usd", {
				used: balance.credits_used_usd,
				limit: balance.total_credits_usd,
				remaining: balance.credits_remaining_usd,
			});
			if (row) limits.push(row);
		}
		if (isRecord(key) && isRecord(key.allowance)) {
			const { limit_usd, period, spent_usd, remaining_usd, blocked, reset_at } = key.allowance;
			const label = ALLOWANCE_PERIODS.includes(period) ? `Key allowance (${period})` : "Key allowance";
			const row = quotaLimit(
				"key-allowance",
				label,
				"usd",
				{ used: spent_usd, limit: limit_usd, remaining: remaining_usd },
				// No duration: it would pool a daily cap with the daily free window.
				{ id: "key", label, resetsAt: parseIsoTimestamp(reset_at) },
			);
			if (row) {
				// No pool: a spent cap stops every request on the key.
				row.scope = { provider };
				if (blocked === true) {
					row.status = "exhausted";
					// A blocked key can have dollars left on its counters, but none it can spend.
					row.amount = { ...row.amount, usedFraction: 1, remainingFraction: 0 };
					row.notes = ["Blocked: Neuralwatt refuses requests on this key"];
				}
				limits.push(row);
			}
		}
		const meter = monthlyMeter(data.usage);
		if (limits.length === 0 && !meter) return null;
		return { provider, fetchedAt: Date.now(), limits, ...(meter && { notes: [meter] }) };
	},
};
