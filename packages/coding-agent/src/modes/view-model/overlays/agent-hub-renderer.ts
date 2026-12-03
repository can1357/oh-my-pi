import type { RequestBillingMode } from "@oh-my-pi/pi-ai";

/** Legacy progress snapshots may omit counters; snapshot absence remains distinct. */
function metricNumber(value: number | undefined): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** `$0.0421`, `$0.389`, `$12.30`. */
export function formatCost(cost: number): string {
	const amount = metricNumber(cost);
	if (amount < 0.01) return `$${amount.toFixed(4)}`;
	if (amount < 1) return `$${amount.toFixed(3)}`;
	return `$${amount.toFixed(2)}`;
}

/** Format a positive request cost estimate when its billing mode is known; omit zero or unknown billing. */
export function formatRequestCost(
	cost: number | undefined,
	billingMode: RequestBillingMode | undefined,
): string | undefined {
	if (billingMode === undefined || cost === undefined || !Number.isFinite(cost) || cost <= 0) return undefined;
	if (cost < 0.0001) return billingMode === "subscription" ? "S<0.0001" : "<$0.0001";
	const formatted = formatCost(cost);
	return billingMode === "subscription" ? `S${formatted.slice(1)}` : formatted;
}

