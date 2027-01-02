import { classifyJsonPrefix, parseJsonWithRepair } from "@oh-my-pi/pi-utils";
import type { ToolCall } from "../types";

/** Final arguments must not reuse the streaming parser's auto-closed preview. */
export function parseToolCallArguments(json: string | undefined): ToolCall["arguments"] {
	// Some providers omit arguments entirely for zero-argument tools.
	if (!json?.trim()) return {};
	try {
		return parseJsonWithRepair<ToolCall["arguments"]>(json);
	} catch (error) {
		return invalidToolCallArguments(json, error);
	}
}

/**
 * Native Responses `function_call.arguments` to persist for replay.
 *
 * {@link parseToolCallArguments} repairs some invalid JSON (e.g. `"name": ,`) and the tool runs with the
 * repaired value; replay must carry what was executed (#14155), not the {@link invalidToolCallArguments}
 * diagnostic it substitutes for stored arguments that do not parse (#15568).
 * Returns `raw` when it already parses or the arguments were unrepairable, else the executed arguments.
 */
export function replayableToolCallArguments(raw: string, executed: ToolCall["arguments"]): string {
	try {
		JSON.parse(raw);
		return raw;
	} catch {
		return executed && typeof executed === "object" && "__parseError" in executed ? raw : JSON.stringify(executed);
	}
}

/** Longest raw argument text kept in the parse-error diagnostic. */
export const INVALID_ARGUMENTS_RAW_LIMIT = 512;
const TRUNCATED_SUFFIX = /… \[truncated \d+ chars\]$/;
const truncatedArgumentDiagnostics = new WeakMap<object, boolean>();

/** Bound raw argument text for a diagnostic. Text this function already bounded is returned unchanged. */
export function boundRawToolArguments(raw: string): string {
	if (raw.length <= INVALID_ARGUMENTS_RAW_LIMIT) return raw;
	if (TRUNCATED_SUFFIX.exec(raw)?.index === INVALID_ARGUMENTS_RAW_LIMIT) return raw;
	return `${raw.slice(0, INVALID_ARGUMENTS_RAW_LIMIT)}… [truncated ${raw.length - INVALID_ARGUMENTS_RAW_LIMIT} chars]`;
}

/** Copy the truncated-argument marker onto a cloned or shallow-copied arguments object. */
export function copyTruncatedToolCallArguments(target: unknown, source: unknown): void {
	if (target === null || typeof target !== "object" || source === null || typeof source !== "object") return;
	const classified = truncatedArgumentDiagnostics.get(source);
	if (classified !== undefined) {
		truncatedArgumentDiagnostics.set(target, classified);
	}
}

/** True when a parse-error diagnostic came from incomplete (prefix-state) JSON rather than malformed syntax. */
export function isTruncatedToolCallArguments(args: ToolCall["arguments"]): boolean {
	if (args === null || typeof args !== "object") return false;
	const classified = truncatedArgumentDiagnostics.get(args);
	if (classified !== undefined) return classified;
	const rawJson = String(args.__rawJson ?? "");
	if (rawJson.trim().length === 0) return false;
	if (TRUNCATED_SUFFIX.test(rawJson)) return false;
	return classifyJsonPrefix(rawJson) === "prefix";
}

/** Preserve a bounded diagnostic, never any partially recovered executable keys. */
export function invalidToolCallArguments(raw: string, error: unknown): ToolCall["arguments"] {
	const diagnostic: ToolCall["arguments"] = {
		__parseError: error instanceof Error ? error.message : String(error),
		__rawJson: boundRawToolArguments(raw),
	};
	truncatedArgumentDiagnostics.set(diagnostic, raw.trim().length > 0 && classifyJsonPrefix(raw) === "prefix");
	return diagnostic;
}
