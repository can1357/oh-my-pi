/** Legacy progress snapshots may omit counters; snapshot absence remains distinct. */
function metricNumber(value: number | undefined): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** `$0.0421`, `$0.389`, `$12.30`; accepts an alternate unit such as `S` for subscription estimates. */
export function formatCost(cost: number, unit: "$" | "S" = "$"): string {
	const amount = metricNumber(cost);
	if (amount > 0 && amount < 0.0001) return unit === "$" ? "<$0.0001" : `${unit}<0.0001`;
	if (amount < 0.01) return `${unit}${amount.toFixed(4)}`;
	if (amount < 1) return `${unit}${amount.toFixed(3)}`;
	return `${unit}${amount.toFixed(2)}`;
}

/** Format a positive request cost estimate; subscription models use the status-line `S` unit. */
export function formatRequestCost(cost: number | undefined, usingSubscription = false): string | undefined {
	if (cost === undefined || !Number.isFinite(cost) || cost <= 0) return undefined;
	return formatCost(cost, usingSubscription ? "S" : "$");
}

