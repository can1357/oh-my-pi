import { formatNumber } from "@oh-my-pi/pi-utils";
import { isCompactionMethod } from "../compaction/registry";
import type { CompactionMethod } from "../compaction/types";

/** Custom transcript message for a completed idle compaction. */
export const IDLE_COMPACTION_MARKER_MESSAGE_TYPE = "idle-compaction-marker";

/** When idle maintenance compacted the session. */
export type IdleCompactionTrigger = "idle-timer" | "cold-resume" | "model-switch";

/** Token accounting and method selected for the marker. */
export interface IdleCompactionMarkerInfo {
	readonly method: CompactionMethod;
	readonly trigger: IdleCompactionTrigger;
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
		(value.trigger === "idle-timer" || value.trigger === "cold-resume") &&
		"tokensBefore" in value &&
		isTokenCount(value.tokensBefore) &&
		(!("tokensAfter" in value) || value.tokensAfter === undefined || isTokenCount(value.tokensAfter)) &&
		(!("tokensFreed" in value) || value.tokensFreed === undefined || isTokenCount(value.tokensFreed)) &&
		(!("fallbackFrom" in value) || value.fallbackFrom === undefined || isCompactionMethod(value.fallbackFrom))
	);
}

/** A one-line summary shared by the terminal and native marker. */
export function formatIdleCompactionLabel(info: IdleCompactionMarkerInfo): string {
	const { trigger, method, fallbackFrom, tokensBefore, tokensAfter, tokensFreed } = info;
	const methods = fallbackFrom && fallbackFrom !== method ? `${method}, fallback from ${fallbackFrom}` : method;
	let delta: string;
	if (tokensAfter !== undefined && tokensBefore > 0)
		delta = `${formatNumber(tokensBefore)} → ${formatNumber(tokensAfter)}`;
	else if (tokensFreed !== undefined && tokensFreed > 0) delta = `freed ${formatNumber(tokensFreed)}`;
	else delta = formatNumber(tokensBefore);
	return `${trigger === "cold-resume" ? "cold-resume" : "idle"} compact (${methods}) · ${delta} tokens`;
}
