import { resolveUsedFraction, type UsageAmount, type UsageLimit } from "@oh-my-pi/pi-ai/usage";

/**
 * Formatting for usage limits that carry an absolute amount but no fraction,
 * shared by the `/usage` TUI report and the fullscreen dashboard so both
 * surfaces agree on what a bucket is worth.
 *
 * Providers report one of two one-sided shapes: spend-to-date with no
 * allowance (`used` only), or a prepaid balance with no total (`remaining`
 * only). Neither can fill a quota bar, so each renders as text instead.
 */

/** ISO 4217 code carried by an amount; legacy `unit: "usd"` implies USD. */
export function currencyCode(amount: UsageAmount): string | undefined {
	const currency = amount.currency?.trim().toUpperCase();
	if (currency) return currency;
	return amount.unit === "usd" ? "USD" : undefined;
}

/** `"$9.20"` / `"¥9.20"` / `"7.00 EUR"` for an absolute monetary value. */
export function formatCurrencyValue(value: number, currency: string): string {
	const code = currency.trim().toUpperCase();
	if (code === "USD") return `$${value.toFixed(2)}`;
	if (code === "CNY") return `¥${value.toFixed(2)}`;
	return `${value.toFixed(2)} ${code}`;
}

function isAbsoluteUnit(limit: UsageLimit): boolean {
	return (
		limit.amount.unit !== "percent" && (limit.amount.unit !== "unknown" || currencyCode(limit.amount) !== undefined)
	);
}

export function isUsedOnlyAbsoluteAmount(limit: UsageLimit): boolean {
	const amount = limit.amount;
	return (
		isAbsoluteUnit(limit) &&
		amount.used !== undefined &&
		Number.isFinite(amount.used) &&
		amount.limit === undefined &&
		amount.remaining === undefined &&
		resolveUsedFraction(limit) === undefined
	);
}

export function isRemainingOnlyAbsoluteAmount(limit: UsageLimit): boolean {
	const amount = limit.amount;
	return (
		isAbsoluteUnit(limit) &&
		amount.remaining !== undefined &&
		Number.isFinite(amount.remaining) &&
		amount.limit === undefined &&
		amount.used === undefined &&
		resolveUsedFraction(limit) === undefined
	);
}

const compactAmount = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const fractionalAmount = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 2 });

/** `"$9.20 left"` / `"¥9.20 left"` / `"7.00 EUR left"`, or `"$1.50 debt"` for an overdrawn balance. */
export function formatRemaining(value: number, unit: UsageLimit["amount"]["unit"], currency?: string): string {
	const code = currency?.trim().toUpperCase() || (unit === "usd" ? "USD" : undefined);
	if (code) {
		const formatted = formatCurrencyValue(Math.abs(value), code);
		return value < 0 ? `${formatted} debt` : `${formatted} left`;
	}
	if (unit === "kwh") return `${formatKwh(value)} left`;
	const formatted = (Math.abs(value) < 1 ? fractionalAmount : compactAmount).format(value);
	return `${formatted} ${unit} left`;
}

/** Four decimals: a single request uses a tiny fraction of a kWh. */
export function formatKwh(value: number): string {
	return `${Number(value.toFixed(4))} kWh`;
}

/**
 * Total the prepaid headroom a set of limits actually represents.
 *
 * A `scope.shared` limit is one account-wide pool observed once per stored
 * credential, so N keys on the same account yield N identical rows that must
 * collapse to a single value — summing them would claim several times the
 * credits a single request can draw on. Limits without the flag are genuinely
 * per-account and do add up. Returns `undefined` unless every limit is
 * remaining-only and agrees on a unit and currency, so mixed buckets fall
 * through to the caller's own handling.
 */
export function totalRemainingOnly(
	limits: readonly UsageLimit[],
): { value: number; unit: UsageLimit["amount"]["unit"]; currency?: string } | undefined {
	const first = limits[0];
	if (first === undefined || !limits.every(isRemainingOnlyAbsoluteAmount)) return undefined;
	const unit = first.amount.unit;
	const currency = currencyCode(first.amount);
	if (!limits.every(limit => limit.amount.unit === unit && currencyCode(limit.amount) === currency)) return undefined;

	let total = 0;
	let sharedMax: number | undefined;
	for (const limit of limits) {
		const remaining = limit.amount.remaining ?? 0;
		if (limit.scope.shared === true) {
			sharedMax = sharedMax === undefined ? remaining : Math.max(sharedMax, remaining);
			continue;
		}
		total += remaining;
	}
	return { value: total + (sharedMax ?? 0), unit, ...(currency ? { currency } : {}) };
}

/** `"100 credits left"` for a bucket of remaining-only limits, else `undefined`. */
export function formatRemainingOnlyTotal(limits: readonly UsageLimit[]): string | undefined {
	const total = totalRemainingOnly(limits);
	return total === undefined ? undefined : formatRemaining(total.value, total.unit, total.currency);
}
