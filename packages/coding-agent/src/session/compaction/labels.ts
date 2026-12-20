import type { IdleCompactionInfo } from "@oh-my-pi/pi-agent-core/compaction/idle";
import type { SymbolSet } from "@oh-my-pi/pi-tui/theme/contract";
import { formatNumber } from "@oh-my-pi/pi-utils/format";
import type { CompactionMethod } from "./types";

/** Method names for the picker and action tenses for the composer, working row and transcript. */
export const COMPACTION_LABELS = {
	remote: { pending: "Server compaction", running: "Server compacting", done: "Server compacted" },
	snapcompact: { pending: "Snapcompact", running: "Snapcompacting", done: "Snapcompacted" },
	handoff: { pending: "Handoff", running: "Handing off", done: "Handed off" },
	soft: { pending: "Soft compaction", running: "Soft compacting", done: "Soft compacted" },
	spotlight: { pending: "Spotlight", running: "Spotlighting", done: "Spotlit" },
	shake: { pending: "Shake", running: "Shaking", done: "Shaken" },
	smolscan: { pending: "Smolscan", running: "Smolscanning", done: "Smolscanned" },
} satisfies Record<CompactionMethod, { pending: string; running: string; done: string }>;

const GENERIC = { pending: "Compaction", running: "Compacting", done: "Compacted" };

/** Whether a stored or configured method is supported by this version. */
export function isCompactionMethod(value: unknown): value is CompactionMethod {
	return typeof value === "string" && Object.hasOwn(COMPACTION_LABELS, value);
}

/** Custom transcript message for a completed idle compaction. */
export const IDLE_COMPACTION_MARKER_MESSAGE_TYPE = "idle-compaction-marker";

/** When idle maintenance compacted the session. */
export type IdleCompactionTrigger = IdleCompactionInfo["trigger"];

/** Token accounting and method selected for the marker. */
export interface IdleCompactionMarkerInfo {
	readonly method: CompactionMethod;
	readonly trigger: IdleCompactionTrigger | "shake";
	readonly tokensBefore: number;
	readonly tokensAfter?: number;
	readonly tokensFreed?: number;
	readonly fallbackFrom?: CompactionMethod;
}

function isTokenCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Validate details read from a custom transcript entry. */
export function isIdleCompactionMarkerInfo(value: unknown): value is IdleCompactionMarkerInfo {
	if (typeof value !== "object" || !value) return false;
	return (
		"method" in value &&
		isCompactionMethod(value.method) &&
		"trigger" in value &&
		(value.trigger === "idle-timer" ||
			value.trigger === "cold-resume" ||
			value.trigger === "model-switch" ||
			value.trigger === "account-switch" ||
			value.trigger === "shake") &&
		"tokensBefore" in value &&
		isTokenCount(value.tokensBefore) &&
		(!("tokensAfter" in value) || value.tokensAfter === undefined || isTokenCount(value.tokensAfter)) &&
		(!("tokensFreed" in value) || value.tokensFreed === undefined || isTokenCount(value.tokensFreed)) &&
		(!("fallbackFrom" in value) || value.fallbackFrom === undefined || isCompactionMethod(value.fallbackFrom))
	);
}

/** A compaction heading for live UI and history. Omit symbols for portable, unadorned text. */
export function compactionLabel(
	method: unknown,
	phase: keyof typeof GENERIC,
	symbols?: Pick<SymbolSet, "symbol">,
	trigger?: IdleCompactionMarkerInfo["trigger"],
): string {
	const known = isCompactionMethod(method);
	const name = (known ? COMPACTION_LABELS[method] : GENERIC)[phase];
	const glyph = symbols?.symbol(`icon.compact.${known ? method : "generic"}`);
	const label = glyph ? `${glyph} ${name}` : name;
	switch (trigger) {
		case "cold-resume":
			return `${label} ${symbols?.symbol("icon.compact.cold") || "[cold]"}`;
		case "idle-timer":
			return `${label} · while idle`;
		case "model-switch":
			return `${label} · on model switch`;
		case "account-switch":
			return `${label} · on account switch`;
		default:
			return label;
	}
}

function fallbackLabel(method: unknown, fallbackFrom: unknown): string {
	return isCompactionMethod(fallbackFrom) && fallbackFrom !== method
		? ` · fallback from ${COMPACTION_LABELS[fallbackFrom].pending}`
		: "";
}

/** The expandable divider carries the reason and fallback for idle passes that produced a summary. */
export function compactionSummaryLabel(
	summary: { method?: unknown; idle?: IdleCompactionInfo },
	symbols?: Pick<SymbolSet, "symbol">,
): string {
	const { method, idle } = summary;
	return compactionLabel(method, "done", symbols, idle?.trigger) + fallbackLabel(method, idle?.fallbackFrom);
}

/** Completed divider with the best available token count and any distinct method that fell back. */
export function formatIdleCompactionLabel(info: IdleCompactionMarkerInfo, symbols?: Pick<SymbolSet, "symbol">): string {
	const { trigger, method, fallbackFrom, tokensBefore, tokensAfter, tokensFreed } = info;
	const action = compactionLabel(method, "done", symbols, trigger);
	let delta: string;
	if (tokensAfter !== undefined && tokensBefore > 0)
		delta = `${formatNumber(tokensBefore)} → ${formatNumber(tokensAfter)} tokens`;
	else if (tokensFreed !== undefined && tokensFreed > 0) delta = `${formatNumber(tokensFreed)} tokens freed`;
	else delta = `${formatNumber(tokensBefore)} tokens`;
	return `${action} · ${delta}${fallbackLabel(method, fallbackFrom)}`;
}
