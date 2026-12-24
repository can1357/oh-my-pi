import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "../types";

const LEGACY_INTENT_FIELD = "__intent";
const RESULT_SUMMARY_LIMIT = 200;
const ARGUMENT_SUMMARY_LIMIT = 400;
const PATH_ARGUMENT_KEY =
	/(?:^|[_-])(?:paths?|files?|filepaths?|filenames?|dirs?|directories?|cwd|urls?|uris?)(?:[_-]|$)/i;
/** Argument keys whose changing value advances through a result set instead of repeating it. */
const PROGRESS_ARGUMENT_KEY =
	/(?:^|[_-])(?:skip|offset|limit|page(?:num|index|size)?|cursor|since|before|after|start|from|first|take)(?:[_-]|$)/i;
/** A whitespace-delimited token that names a distinct filesystem target. Digits inside it stay. */
const PATH_LIKE_TOKEN = /[/\\]|\.[A-Za-z0-9_-]{1,8}$/;

/** Runtime settings for cross-turn tool-call repetition detection. */
export interface ToolCallLoopGuardOptions {
	readonly threshold: number;
	readonly exemptTools: readonly string[];
	/** Lets transport calls inherit an exemption from their dispatched tool without exempting the transport itself. */
	readonly exemptionAlias?: (call: ToolCall) => string | undefined;
}

/** A completed assistant turn plus the tool results it produced. */
export interface ToolCallLoopTurn {
	readonly message: AssistantMessage;
	readonly toolResults: readonly ToolResultMessage[];
	/** The turn also delivered context outside its tool results (extension `additionalContext`). */
	readonly injectedContext?: boolean;
	/** Calls that named no tool the harness could resolve, so nothing ran. */
	readonly unresolvedToolCallIds?: readonly string[];
}

/** The part of a tool result the loop guard reads: its id, its text, and whether its tool flagged it useless. */
export type ToolCallResult = Pick<ToolResultMessage, "toolCallId" | "content" | "useless" | "noop" | "isError">;

/**
 * Details needed to steer the model away from a tool-call loop.
 *
 * `repeated_tool_call`: the same calls repeated across consecutive turns.
 * `unresolved_tool_call`: consecutive turns called only tools that do not
 * exist, whatever their names or arguments; the reported call is the latest.
 */
export interface RepeatedToolCallDetection {
	readonly kind: "repeated_tool_call" | "unresolved_tool_call";
	readonly toolName: string;
	readonly count: number;
	readonly resultSummary: string;
	readonly argumentsSummary: string;
}

function canonicalizeToolCallValue(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(item => canonicalizeToolCallValue(item));
	}
	if (!value || typeof value !== "object") {
		return value;
	}

	const input = value as Record<string, unknown>;
	const output: Record<string, unknown> = {};
	for (const key of Object.keys(input).sort()) {
		if (key === INTENT_FIELD || key === LEGACY_INTENT_FIELD) continue;
		output[key] = canonicalizeToolCallValue(input[key]);
	}
	return output;
}

/** Erases digits in prose-like strings while keeping path-like tokens verbatim. */
function normalizeStringDigits(value: string): string {
	return value
		.split(/(\s+)/)
		.map(part => (PATH_LIKE_TOKEN.test(part) ? part : part.replace(/\d+/g, "<n>")))
		.join("");
}

function normalizeToolCallValue(value: unknown, key?: string): unknown {
	if (Array.isArray(value)) {
		return value.map(item => normalizeToolCallValue(item, key));
	}
	const snakeKey = key?.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
	const verbatimValue =
		snakeKey !== undefined && (PATH_ARGUMENT_KEY.test(snakeKey) || PROGRESS_ARGUMENT_KEY.test(snakeKey));
	if (typeof value === "string") {
		return ["string", verbatimValue ? value : normalizeStringDigits(value)];
	}
	if (typeof value === "number") return verbatimValue ? value : ["number"];
	if (!value || typeof value !== "object") {
		return value;
	}

	const input = value as Record<string, unknown>;
	const output: Record<string, unknown> = {};
	for (const key of Object.keys(input).sort()) {
		if (key === INTENT_FIELD || key === LEGACY_INTENT_FIELD) continue;
		output[key] = normalizeToolCallValue(input[key], key);
	}
	return output;
}

function normalizeAssistantText(message: AssistantMessage): string {
	const textParts: string[] = [];
	for (const part of message.content) {
		if (part.type === "text") textParts.push(part.text);
	}
	return textParts.join(" ").replace(/\s+/g, " ").trim();
}

function summarizeText(text: string, limit: number): string {
	let summary = text.replace(/\s+/g, " ").trim();
	if (summary.length > limit) {
		summary = `${summary.slice(0, limit)}…`;
	}
	return summary;
}

function toolResultText(result: ToolCallResult): string {
	const textParts: string[] = [];
	for (const block of result.content) {
		if (block.type === "text") {
			textParts.push(block.text);
		}
	}
	return textParts.join("\n");
}

function summarizeToolResult(toolResults: readonly ToolCallResult[], toolCallId: string): string {
	const result = toolResults.find(candidate => candidate.toolCallId === toolCallId);
	if (!result) return "";
	return summarizeText(toolResultText(result), RESULT_SUMMARY_LIMIT);
}

/**
 * Detects tool-call loops across model turns: consecutive identical calls, and
 * consecutive turns whose every call failed to resolve to a tool.
 */
export class ToolCallLoopGuard {
	#threshold: number;
	#exemptTools: ReadonlySet<string>;
	#exemptionAlias: ((call: ToolCall) => string | undefined) | undefined;
	#lastHash: string | undefined;
	#count = 0;
	#lastNormalizedHash: string | undefined;
	#lastAssistantText: string | undefined;
	#unresolvedCount = 0;
	#noopPollCount = 0;

	/** Keeps transport-specific exemption policy outside the shared repetition detector. */
	constructor(options: ToolCallLoopGuardOptions) {
		this.#threshold = Math.max(1, Math.trunc(options.threshold));
		this.#exemptTools = new Set(options.exemptTools);
		this.#exemptionAlias = options.exemptionAlias;
	}

	/** Applies the same exemption policy when counting turns and choosing the reported call. */
	#isExempt(call: ToolCall): boolean {
		if (this.#exemptTools.has(call.name)) return true;
		const alias = this.#exemptionAlias?.(call);
		return alias !== undefined && this.#exemptTools.has(alias);
	}

	/** A poll flagged `noop` is an ordinary call even when its tool is exempt; a turn made only of them is counted by the empty-poll streak instead. */
	#isExemptCall(call: ToolCall, toolResults: readonly ToolCallResult[]): boolean {
		return this.#isExempt(call) && toolResults.find(result => result.toolCallId === call.id)?.noop !== true;
	}

	/** Records one completed turn and reports repetitions at or beyond the threshold. */
	recordTurn(turn: ToolCallLoopTurn): RepeatedToolCallDetection | null {
		const toolCalls = turn.message.content.filter((part): part is ToolCall => part.type === "toolCall");
		return this.#recordCalls(
			toolCalls,
			turn.toolResults,
			turn.injectedContext === true,
			turn.unresolvedToolCallIds,
			normalizeAssistantText(turn.message),
		);
	}

	/**
	 * Records one call a script made inside a turn, counted as a turn of its own. `unresolved`: the call named no tool,
	 * so nothing ran; it counts toward the unresolved streak as a model call that resolved to nothing does.
	 * A failed call also repeats when the same tool fails with the same text, whatever its arguments.
	 */
	recordCall(
		call: ToolCall,
		toolResult: ToolCallResult | undefined,
		unresolved: boolean,
	): RepeatedToolCallDetection | null {
		// The failure text stands in for the assistant text a script call does not have.
		const failure = toolResult?.isError ? normalizeStringDigits(toolResultText(toolResult)).trim() : "";
		return this.#recordCalls(
			[call],
			toolResult ? [toolResult] : [],
			false,
			unresolved ? [call.id] : undefined,
			failure,
			failure ? call.name : undefined,
		);
	}

	#recordCalls(
		toolCalls: readonly ToolCall[],
		toolResults: readonly ToolCallResult[],
		injectedContext: boolean,
		unresolvedToolCallIds: readonly string[] | undefined,
		assistantText: string,
		/** Replaces the argument-based normalized fingerprint. */
		normalizedFingerprint?: string,
	): RepeatedToolCallDetection | null {
		if (toolCalls.length === 0) {
			this.#lastHash = undefined;
			this.#count = 0;
			this.#lastNormalizedHash = undefined;
			this.#lastAssistantText = undefined;
			this.#unresolvedCount = 0;
			this.#noopPollCount = 0;
			return null;
		}
		// An exempt poll its tool flagged `noop` (a wait with nothing to wait
		// for) is transparent to the repetition streaks below — alternating one
		// with a repeated call hides neither loop — but a run of them is its own
		// loop, reported once the streak reaches the threshold.
		const emptyPoll = toolCalls.every(
			tc => this.#isExempt(tc) && toolResults.find(result => result.toolCallId === tc.id)?.noop === true,
		);
		if (emptyPoll) {
			this.#noopPollCount++;
			if (this.#noopPollCount >= this.#threshold) {
				return this.#detection("repeated_tool_call", toolCalls[0]!, this.#noopPollCount, toolResults);
			}
			return null;
		}
		this.#noopPollCount = 0;
		const unresolvedIds = unresolvedToolCallIds;
		if (unresolvedIds !== undefined && toolCalls.every(tc => unresolvedIds.includes(tc.id))) {
			// Nothing ran, so no state changed: varying the missing name or its
			// arguments is still no progress. Exemptions cover real polling
			// tools; a call that resolved to nothing polls nothing.
			this.#unresolvedCount++;
		} else if (toolCalls.every(tc => this.#isExemptCall(tc, toolResults))) {
			// An exempt poll its tool flagged useless (a wait that elapsed or found
			// nothing to wait for) is skipped, so alternating it with a repeated call
			// cannot hide the loop. Any other exempt turn, failures included, may have
			// changed state (finished jobs, a message, injected context), so it ends
			// the repetition.
			const idle =
				!injectedContext &&
				toolCalls.every(tc => toolResults.find(result => result.toolCallId === tc.id)?.useless === true);
			if (!idle) {
				this.#lastHash = undefined;
				this.#count = 0;
				this.#lastNormalizedHash = undefined;
				this.#lastAssistantText = undefined;
				this.#unresolvedCount = 0;
			}
			return null;
		} else {
			this.#unresolvedCount = 0;
		}

		const canonicalCalls = toolCalls
			.map(tc => JSON.stringify([tc.name, canonicalizeToolCallValue(tc.arguments)]))
			.sort();
		const turnHash = JSON.stringify(canonicalCalls);
		const normalizedHash =
			normalizedFingerprint ??
			JSON.stringify(
				toolCalls.map(tc => JSON.stringify([tc.name, normalizeToolCallValue(tc.arguments)])).sort(),
			);
		// The normalized fingerprint only continues the run when the assistant's
		// own text repeats too, which keeps narration-varying iteration out of
		// the detector. Argument keys that name paths, files or URLs, and keys
		// that advance through a result set (skip, offset, cursor), keep their
		// values verbatim. Digits inside path-like tokens of free-form strings
		// (shell commands) stay too. Legitimate pagination and sweeps over
		// distinct files read as distinct turns.
		const normalizedRepeat =
			assistantText.length > 0 &&
			normalizedHash === this.#lastNormalizedHash &&
			assistantText === this.#lastAssistantText;
		if (turnHash === this.#lastHash || normalizedRepeat) {
			this.#count++;
		} else {
			this.#count = 1;
		}
		this.#lastHash = turnHash;
		this.#lastNormalizedHash = assistantText.length > 0 ? normalizedHash : undefined;
		this.#lastAssistantText = assistantText.length > 0 ? assistantText : undefined;

		// The unresolved streak wins a tie: "that tool does not exist" is the
		// corrective an identical miss needs, not "change the arguments".
		if (this.#unresolvedCount >= this.#threshold) {
			return this.#detection(
				"unresolved_tool_call",
				toolCalls[toolCalls.length - 1]!,
				this.#unresolvedCount,
				toolResults,
			);
		}
		if (this.#count < this.#threshold) return null;
		const reportCall = toolCalls.find(tc => !this.#isExemptCall(tc, toolResults)) ?? toolCalls[0]!;
		return this.#detection("repeated_tool_call", reportCall, this.#count, toolResults);
	}

	#detection(
		kind: RepeatedToolCallDetection["kind"],
		reportCall: ToolCall,
		count: number,
		toolResults: readonly ToolCallResult[],
	): RepeatedToolCallDetection {
		return {
			kind,
			toolName: reportCall.name,
			count,
			resultSummary: summarizeToolResult(toolResults, reportCall.id),
			argumentsSummary: summarizeText(
				JSON.stringify(canonicalizeToolCallValue(reportCall.arguments)),
				ARGUMENT_SUMMARY_LIMIT,
			),
		};
	}
}
