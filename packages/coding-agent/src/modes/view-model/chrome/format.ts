/** Format a millisecond duration as a coarse-grained human label. */
export function formatCoarseDuration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.round(minutes / 60);
	if (hours < 48) return `${hours}h`;
	const days = Math.round(hours / 24);
	return `${days}d`;
}

/**
 * A plain-text progress bar with an optional percent label (`[██████░░░░] 60%`).
 * The bar is full from `1` on while the label keeps counting (`120%`); `undefined` draws a dotted
 * placeholder without a label.
 */
export function renderAsciiBar(
	fraction: number | undefined,
	options?: { width?: number; showPercent?: boolean },
): string {
	const cells = Math.max(0, Math.trunc(options?.width ?? 24));
	if (fraction === undefined || !Number.isFinite(fraction)) return `[${"·".repeat(cells)}]`;
	const value = Math.max(0, fraction);
	const filled = Math.round(Math.min(1, value) * cells);
	const bar = `[${"█".repeat(filled)}${"░".repeat(cells - filled)}]`;
	return options?.showPercent === false ? bar : `${bar} ${Math.round(value * 100)}%`;
}
