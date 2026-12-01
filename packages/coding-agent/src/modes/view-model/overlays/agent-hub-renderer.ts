/** Legacy progress snapshots may omit counters; snapshot absence remains distinct. */
function metricNumber(value: number | undefined): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** `$0.0421`, `$0.389`, `$12.30`; request prices below precision use `<$0.0001`. */
export function formatCost(cost: number): string {
	const amount = metricNumber(cost);
	if (amount > 0 && amount < 0.0001) return "<$0.0001";
	if (amount < 0.01) return `$${amount.toFixed(4)}`;
	if (amount < 1) return `$${amount.toFixed(3)}`;
	return `$${amount.toFixed(2)}`;
}

/** A positive request's list-price estimate; zero and unknown costs are omitted. */
export function formatRequestCost(cost: number | undefined): string | undefined {
	if (cost === undefined || !Number.isFinite(cost) || cost <= 0) return undefined;
	return `list ${formatCost(cost)}`;
}
