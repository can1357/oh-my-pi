import { parseJsonWithRepair } from "@oh-my-pi/pi-utils";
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

/** Max `function_call.arguments` length OpenAI accepts on replay; larger valid JSON is compacted on replay. */
export const REPLAYABLE_TOOL_CALL_ARGUMENTS_MAX_LENGTH = 1_048_576;

/**
 * Native Responses `function_call.arguments` to persist for replay.
 *
 * {@link parseToolCallArguments} repairs some invalid JSON (e.g. `"name": ,`) and the tool runs with the
 * repaired value; replay must carry what was executed (#14155), not the {@link invalidToolCallArguments}
 * diagnostic it substitutes for stored arguments that do not parse (#15568).
 * Returns `raw` when it already parses within the replay cap or the arguments were unrepairable, the
 * compacted executed arguments when valid `raw` exceeds the cap, else the executed arguments.
 */

export function replayableToolCallArguments(raw: string, executed: ToolCall["arguments"]): string {
	try {
		JSON.parse(raw);
		// Replaying >1MiB of insignificant whitespace trips `string_above_max_length` (#22900);
		// stringifying the executed arguments strips it while preserving string values verbatim.
		return raw.length > REPLAYABLE_TOOL_CALL_ARGUMENTS_MAX_LENGTH ? JSON.stringify(executed) : raw;
	} catch {
		return executed && typeof executed === "object" && "__parseError" in executed ? raw : JSON.stringify(executed);
	}
}

/** Longest raw argument text kept in the parse-error diagnostic. */
export const INVALID_ARGUMENTS_RAW_LIMIT = 512;
const TRUNCATED_SUFFIX = /… \[truncated \d+ chars\]$/;

/** Bound raw argument text for a diagnostic. Text this function already bounded is returned unchanged. */
export function boundRawToolArguments(raw: string): string {
	if (raw.length <= INVALID_ARGUMENTS_RAW_LIMIT) return raw;
	if (TRUNCATED_SUFFIX.exec(raw)?.index === INVALID_ARGUMENTS_RAW_LIMIT) return raw;
	return `${raw.slice(0, INVALID_ARGUMENTS_RAW_LIMIT)}… [truncated ${raw.length - INVALID_ARGUMENTS_RAW_LIMIT} chars]`;
}

/** Preserve a bounded diagnostic, never any partially recovered executable keys. */
export function invalidToolCallArguments(raw: string, error: unknown): ToolCall["arguments"] {
	return {
		__parseError: error instanceof Error ? error.message : String(error),
		__rawJson: boundRawToolArguments(raw),
	};
}
