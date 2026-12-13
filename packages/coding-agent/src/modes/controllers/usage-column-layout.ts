import { resolveUsedFraction, type UsageLimit } from "@oh-my-pi/pi-ai";
import { isCriticalAllowance } from "../../session/usage-display";
import { isRemainingOnlyAbsoluteAmount, isUsedOnlyAbsoluteAmount } from "../../slash-commands/helpers/usage-amounts";

export const READABLE_COLUMN_WIDTH_MIN = 14;
export const COLUMN_WIDTH_MIN = 4;
export const COLUMN_GAP = 2;

export interface UsageColumnChunk<T> {
	readonly items: readonly T[];
	readonly columnWidth: number;
}

/** Clamped integer remaining percentage (`0..100`) from a used fraction (`0..1`). */
export function remainingPercentFromUsed(usedFraction: number): number {
	return Math.max(0, Math.min(100, Math.round((1 - usedFraction) * 100)));
}

/** Clamped integer remaining percentage (`0..100`) for a usage limit, or `undefined` when unresolved. */
export function remainingPercent(limit: UsageLimit): number | undefined {
	const used = resolveUsedFraction(limit);
	if (used === undefined || !Number.isFinite(used)) return undefined;
	return remainingPercentFromUsed(used);
}

/**
 * Format an inline remaining-percentage tag for a single usage column (`"82% left"`
 * or compact `"82%"` when narrow). Returns `undefined` for limits without a
 * resolved fraction, absolute-only amounts, or columns too narrow to keep a
 * minimum-width bar alongside the tag.
 */
export function formatRemainingPercentTag(limit: UsageLimit, columnWidth: number): string | undefined {
	if (isUsedOnlyAbsoluteAmount(limit) || isRemainingOnlyAbsoluteAmount(limit)) return undefined;
	const remainingPct = remainingPercent(limit);
	if (remainingPct === undefined) return undefined;
	if (columnWidth < 9) return undefined;
	return columnWidth < READABLE_COLUMN_WIDTH_MIN ? `${remainingPct}%` : `${remainingPct}% left`;
}

/** Semantic theme color for an account's remaining percentage tag (`<=10%` error, `<=30%` warning, else success). */
export function remainingPercentColor(limit: UsageLimit): "error" | "warning" | "success" {
	const remainingPct = remainingPercent(limit);
	if (remainingPct === undefined) return "success";
	if (isCriticalAllowance(limit) || remainingPct <= 10) return "error";
	if (remainingPct <= 30) return "warning";
	return "success";
}

/**
 * Partition account columns into readable row chunks.
 *
 * Preserves side-by-side layout for `<= 2` accounts whenever both columns fit
 * at or above {@link COLUMN_WIDTH_MIN}, and wraps `3+` accounts (or overflowing
 * layouts) once per-column width would drop below `minReadableWidth`.
 */
export function chunkUsageColumns<T>(
	items: readonly T[],
	availableWidth: number,
	minReadableWidth = READABLE_COLUMN_WIDTH_MIN,
	columnGap = COLUMN_GAP,
): readonly UsageColumnChunk<T>[] {
	if (items.length === 0) return [];
	const safeAvailable = Math.max(COLUMN_WIDTH_MIN, Math.floor(availableWidth));
	const safeGap = Math.max(1, Math.floor(columnGap));

	if (items.length === 1) {
		return [{ items, columnWidth: safeAvailable }];
	}

	if (items.length <= 2) {
		const twoColumnWidth = Math.floor((safeAvailable - safeGap) / 2);
		if (twoColumnWidth >= COLUMN_WIDTH_MIN) {
			return [{ items, columnWidth: twoColumnWidth }];
		}
		return items.map(item => ({ items: [item], columnWidth: safeAvailable }));
	}

	const effectiveMin = Math.max(COLUMN_WIDTH_MIN, Math.floor(minReadableWidth));
	const allFitWidth = Math.floor((safeAvailable - (items.length - 1) * safeGap) / items.length);
	if (allFitWidth >= effectiveMin) {
		return [{ items, columnWidth: allFitWidth }];
	}

	const colsPerRow = Math.max(1, Math.floor((safeAvailable + safeGap) / (effectiveMin + safeGap)));
	const chunkColumnWidth = Math.max(
		COLUMN_WIDTH_MIN,
		Math.floor((safeAvailable - (colsPerRow - 1) * safeGap) / colsPerRow),
	);
	const chunks: UsageColumnChunk<T>[] = [];
	for (let start = 0; start < items.length; start += colsPerRow) {
		chunks.push({
			items: items.slice(start, start + colsPerRow),
			columnWidth: chunkColumnWidth,
		});
	}
	return chunks;
}
