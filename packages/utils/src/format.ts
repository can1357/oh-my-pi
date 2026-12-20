const SEC = 1_000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/**
 * Format a duration in milliseconds to a short human-readable string.
 * Examples: "123ms", "1.5s", "30m15s", "2h30m", "3d2h"
 */
export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return "0ms";
	if (ms < SEC) return `${Math.floor(ms)}ms`;
	if (ms < MIN) {
		// Round to tenths first: `toFixed(1)` alone turns 59.95s+ into an impossible `60.0s`.
		const tenths = Math.round(ms / 100);
		return tenths < 600 ? `${(tenths / 10).toFixed(1)}s` : "1m";
	}
	if (ms < HOUR) {
		const mins = Math.floor(ms / MIN);
		const secs = Math.floor((ms % MIN) / SEC);
		return secs > 0 ? `${mins}m${secs}s` : `${mins}m`;
	}
	if (ms < DAY) {
		const hours = Math.floor(ms / HOUR);
		const mins = Math.floor((ms % HOUR) / MIN);
		return mins > 0 ? `${hours}h${mins}m` : `${hours}h`;
	}
	const days = Math.floor(ms / DAY);
	const hours = Math.floor((ms % DAY) / HOUR);
	return hours > 0 ? `${days}d${hours}h` : `${days}d`;
}

/**
 * Format a duration the way Tern's `elapsed` kind reads it (its `short` format): the one format
 * pi-tui's `elapsed` painter, work folds and tool lines share. Examples: "0.9s", "12.3s", "4m 05s", "1h 02m"
 */
export function formatElapsed(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return "0.0s";
	// Tenths rounded down, as Tern's timer never runs ahead of the clock.
	if (ms < MIN) return `${(Math.floor(ms / 100) / 10).toFixed(1)}s`;
	if (ms < HOUR) return `${Math.floor(ms / MIN)}m ${String(Math.floor((ms % MIN) / SEC)).padStart(2, "0")}s`;
	return `${Math.floor(ms / HOUR)}h ${String(Math.floor((ms % HOUR) / MIN)).padStart(2, "0")}m`;
}

/**
 * Format a number with K/M/B suffix for compact display.
 * Uses 1 decimal for small leading digits when non-zero, rounded otherwise.
 * Values below 1,000 print as-is unless `maxFractionDigits` caps their decimals.
 * Examples: "999", "1K", "1.5K", "25K", "1M", "1.5M", "25M", "1.5B"
 */
export function formatNumber(n: number, maxFractionDigits?: number): string {
	if (n < 1_000) {
		if (maxFractionDigits === undefined || Number.isInteger(n)) return n.toString();
		return Number(n.toFixed(maxFractionDigits)).toString();
	}
	if (n < 10_000) return `${trim1(n / 1_000)}K`;
	// Switch units where the rounded value would reach 1000, not at 1000 exactly:
	// 999,600 rounds to 1000K, which should read 1M.
	if (n < 999_500) return `${Math.round(n / 1_000)}K`;
	if (n < 10_000_000) return `${trim1(n / 1_000_000)}M`;
	if (n < 999_500_000) return `${Math.round(n / 1_000_000)}M`;
	if (n < 10_000_000_000) return `${trim1(n / 1_000_000_000)}B`;
	return `${Math.round(n / 1_000_000_000)}B`;
}

/** Format with up to 1 decimal place, dropping trailing `.0`. */
function trim1(n: number): string {
	const s = n.toFixed(1);
	return s.endsWith(".0") ? s.slice(0, -2) : s;
}

const BYTE_UNITS = ["KB", "MB", "GB"] as const;

/**
 * Format a byte count to a human-readable string.
 * Examples: "512B", "1.5KB", "2.3MB", "1.2GB"
 */
export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	let value = bytes / 1024;
	let unit = 0;
	// Move up a unit when the one-decimal value would print as 1024.0 (e.g. 1 MiB - 1 byte).
	while (unit < BYTE_UNITS.length - 1 && Number(value.toFixed(1)) >= 1024) {
		value /= 1024;
		unit++;
	}
	return `${value.toFixed(1)}${BYTE_UNITS[unit]}`;
}

/**
 * Count `\n` code units via native `indexOf` — no split array, roughly an
 * order of magnitude cheaper than a per-code-unit loop on multi-MiB text.
 * Line-count semantics are the caller's (empty text is 0 or 1 lines
 * depending on the contract).
 */
export function countNewlines(text: string): number {
	let count = 0;
	let pos = text.indexOf("\n");
	while (pos !== -1) {
		count++;
		pos = text.indexOf("\n", pos + 1);
	}
	return count;
}

/** Every whitespace run (line breaks and tabs included) collapsed to one space, trimmed. */
export function flattenLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/**
 * Truncate a string to maxLen characters, appending an ellipsis if truncated.
 * For display-width-aware truncation (terminals), use `truncate` from @oh-my-pi/pi-tui/text/width.
 */
export function truncate(str: string, maxLen: number, ellipsis = "…"): string {
	if (str.length <= maxLen) return str;
	let sliceLen = Math.max(0, maxLen - ellipsis.length);
	// Don't cut between the two halves of a surrogate pair (emoji, many CJK
	// extension characters): a lone high surrogate renders as U+FFFD.
	const last = str.charCodeAt(sliceLen - 1);
	if (last >= 0xd800 && last <= 0xdbff) sliceLen--;
	return `${str.slice(0, sliceLen)}${ellipsis}`;
}

/**
 * Format count with pluralized label (e.g., "3 files", "1 error").
 */
export function formatCount(label: string, count: number): string {
	const safeCount = Number.isFinite(count) ? count : 0;
	return `${safeCount} ${pluralize(label, safeCount)}`;
}

/**
 * Format age from seconds to human-readable string.
 */
export function formatAge(ageSeconds: number | null | undefined): string {
	if (!ageSeconds) return "";
	const mins = Math.floor(ageSeconds / 60);
	const hours = Math.floor(mins / 60);
	const days = Math.floor(hours / 24);
	const weeks = Math.floor(days / 7);
	const months = Math.floor(days / 30);
	const years = Math.floor(days / 365);

	if (years > 0) return `${years}y ago`;
	if (months > 0) return `${months}mo ago`;
	if (weeks > 0) return `${weeks}w ago`;
	if (days > 0) return `${days}d ago`;
	if (hours > 0) return `${hours}h ago`;
	if (mins > 0) return `${mins}m ago`;
	return "just now";
}

/**
 * Compact suffix-free age of a span of at least a minute (`5m`, `3h`, `2d`, `1w`, `4mo`, `1y`),
 * shared by dense UI columns that print ages without "ago".
 */
export function formatCompactAge(seconds: number): string {
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h`;
	const days = Math.floor(hours / 24);
	if (days < 7) return `${days}d`;
	if (days < 30) return `${Math.floor(days / 7)}w`;
	if (days < 365) return `${Math.floor(days / 30)}mo`;
	return `${Math.floor(days / 365)}y`;
}

/**
 * Pluralize a label based on the count.
 */
export function pluralize(label: string, count: number): string {
	if (count === 1) return label;
	if (/(?:ch|sh|s|x|z)$/i.test(label)) return `${label}es`;
	if (/[^aeiou]y$/i.test(label)) return `${label.slice(0, -1)}ies`;
	return `${label}s`;
}

const ROMAN_NUMERALS: readonly (readonly [number, string])[] = [
	[1000, "M"],
	[900, "CM"],
	[500, "D"],
	[400, "CD"],
	[100, "C"],
	[90, "XC"],
	[50, "L"],
	[40, "XL"],
	[10, "X"],
	[9, "IX"],
	[5, "V"],
	[4, "IV"],
	[1, "I"],
];

/** One-based ASCII roman numeral (I, II, IV, …; "" below 1); shared by every todo phase header renderer. */
export function romanNumeral(oneBasedIndex: number): string {
	let out = "";
	let rest = oneBasedIndex;
	for (const [value, symbol] of ROMAN_NUMERALS) {
		while (rest >= value) {
			out += symbol;
			rest -= value;
		}
	}
	return out;
}

/**
 * Format a ratio as a percentage.
 */
export function formatPercent(ratio: number): string {
	return `${(ratio * 100).toFixed(1)}%`;
}

/** Round premium-request counters without losing legitimate fractional requests. */
export function normalizePremiumRequests(value: number): number {
	return Math.round((value + Number.EPSILON) * 100) / 100;
}
