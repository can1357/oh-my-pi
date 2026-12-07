import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "../types";

const LEGACY_INTENT_FIELD = "__intent";
const RESULT_SUMMARY_LIMIT = 200;
const ARGUMENT_SUMMARY_LIMIT = 400;
/**
 * Longest rotation of turns the cycle check recognizes. Loops seen in practice
 * rotate through two to four turns: `ABAB`, `ABCABC`, `ABAC`, `ABCD`.
 */
const MAX_CYCLE_PERIOD = 4;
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

/** One call a loop detection reports: what was called and what it returned. */
export interface ToolCallLoopCall {
	readonly toolName: string;
	readonly argumentsSummary: string;
	readonly resultSummary: string;
}

/**
 * Details needed to steer the model away from a tool-call loop. The reported
 * call (`toolName` and the summaries) is the latest turn's.
 *
 * `repeated_tool_call`: the same calls repeated across consecutive turns.
 * `unresolved_tool_call`: consecutive turns called only tools that do not
 * exist, whatever their names or arguments.
 * `tool_call_cycle`: consecutive turns rotated through the same two to four
 * turns of calls, each returning what it returned one rotation earlier.
 *
 * `count` is the number of consecutive turns in the repetition.
 */
export interface RepeatedToolCallDetection extends ToolCallLoopCall {
	readonly kind: "repeated_tool_call" | "unresolved_tool_call" | "tool_call_cycle";
	readonly count: number;
	/**
	 * The repetition's results repeat as well, so it observes nothing new; a
	 * repeated poll whose output keeps changing is not stalled.
	 * {@link ToolCallLoopGuard} always sets it; it is optional so detections
	 * built elsewhere keep their shape.
	 */
	readonly stalled?: boolean;
	/** `tool_call_cycle`: one rotation of calls, oldest first. */
	readonly cycle?: readonly ToolCallLoopCall[];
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

function summarizeToolResult(toolResults: readonly ToolResultMessage[], toolCallId: string): string {
	const result = toolResults.find(candidate => candidate.toolCallId === toolCallId);
	if (!result) return "";

	const textParts: string[] = [];
	for (const block of result.content) {
		if (block.type === "text") {
			textParts.push(block.text);
		}
	}
	return summarizeText(textParts.join("\n"), RESULT_SUMMARY_LIMIT);
}

function summarizeCall(call: ToolCall, toolResults: readonly ToolResultMessage[]): ToolCallLoopCall {
	return {
		toolName: call.name,
		argumentsSummary: summarizeText(
			JSON.stringify(canonicalizeToolCallValue(call.arguments)),
			ARGUMENT_SUMMARY_LIMIT,
		),
		resultSummary: summarizeToolResult(toolResults, call.id),
	};
}

/** A counted turn as the cycle check remembers it. */
interface TurnOutcome {
	/** Hash of the turn's calls and their results; `undefined` matches no other turn. */
	readonly key: number | bigint | undefined;
	/** The call a detection reports for this turn. */
	readonly call: ToolCall;
	readonly toolResults: readonly ToolResultMessage[];
}

/**
 * Hashes a turn's calls together with what each returned, so two turns match
 * only when the same calls produced the same results. Like the call
 * fingerprint, it ignores the order of parallel calls.
 */
function outcomeKey(
	toolCalls: readonly ToolCall[],
	callKeys: readonly string[],
	toolResults: readonly ToolResultMessage[],
): number | bigint {
	const entries = toolCalls.map((call, index) => {
		const result = toolResults.find(candidate => candidate.toolCallId === call.id);
		return JSON.stringify([callKeys[index], result?.isError ?? null, result?.content ?? null]);
	});
	return Bun.hash(entries.sort().join("\n"));
}

/**
 * Detects tool-call loops across model turns: consecutive identical calls,
 * consecutive turns whose every call failed to resolve to a tool, and short
 * cycles of turns that keep returning the same results.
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
	/** The latest counted turns, oldest first; at most {@link MAX_CYCLE_PERIOD}. */
	#outcomes: TurnOutcome[] = [];
	/** Index `p - 1`: consecutive turns whose outcome matched the turn `p` turns before them. */
	#periodRuns: number[] = Array.from({ length: MAX_CYCLE_PERIOD }, () => 0);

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

	/** A poll flagged `noop` is an ordinary call even when its tool is exempt, so an empty poll loop still trips the guard. */
	#isExemptCall(call: ToolCall, toolResults: readonly ToolResultMessage[]): boolean {
		return this.#isExempt(call) && toolResults.find(result => result.toolCallId === call.id)?.noop !== true;
	}

	#resetRepeats(): void {
		this.#lastHash = undefined;
		this.#count = 0;
		this.#lastNormalizedHash = undefined;
		this.#lastAssistantText = undefined;
		this.#unresolvedCount = 0;
		this.#outcomes.length = 0;
		this.#periodRuns.fill(0);
	}

	/** Records one completed turn and reports repetitions at or beyond the threshold. */
	recordTurn(turn: ToolCallLoopTurn): RepeatedToolCallDetection | null {
		const toolCalls = turn.message.content.filter((part): part is ToolCall => part.type === "toolCall");
		if (toolCalls.length === 0) {
			this.#resetRepeats();
			return null;
		}
		const unresolvedIds = turn.unresolvedToolCallIds;
		if (unresolvedIds !== undefined && toolCalls.every(tc => unresolvedIds.includes(tc.id))) {
			// Nothing ran, so no state changed: varying the missing name or its
			// arguments is still no progress. Exemptions cover real polling
			// tools; a call that resolved to nothing polls nothing.
			this.#unresolvedCount++;
		} else if (toolCalls.every(tc => this.#isExemptCall(tc, turn.toolResults))) {
			// An exempt poll its tool flagged useless (a wait that elapsed or found
			// nothing to wait for) is skipped, so alternating it with a repeated call
			// cannot hide the loop. Any other exempt turn, failures included, may have
			// changed state (finished jobs, a message, injected context), so it ends
			// the repetition.
			const idle =
				!turn.injectedContext &&
				toolCalls.every(tc => turn.toolResults.find(result => result.toolCallId === tc.id)?.useless === true);
			if (!idle) this.#resetRepeats();
			return null;
		} else {
			this.#unresolvedCount = 0;
		}

		const callKeys = toolCalls.map(tc => JSON.stringify([tc.name, canonicalizeToolCallValue(tc.arguments)]));
		const turnHash = JSON.stringify(callKeys.toSorted());
		const normalizedCalls = toolCalls
			.map(tc => JSON.stringify([tc.name, normalizeToolCallValue(tc.arguments)]))
			.sort();
		const normalizedHash = JSON.stringify(normalizedCalls);
		const assistantText = normalizeAssistantText(turn.message);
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

		const reportCall = toolCalls.find(tc => !this.#isExemptCall(tc, turn.toolResults)) ?? toolCalls[0]!;
		const stalledPeriod = this.#recordOutcome(turn, toolCalls, callKeys, reportCall);
		const stalled = stalledPeriod !== undefined;
		// The unresolved streak wins a tie: "that tool does not exist" is the
		// corrective an identical miss needs, not "change the arguments".
		if (this.#unresolvedCount >= this.#threshold) {
			const latest = toolCalls[toolCalls.length - 1]!;
			return {
				kind: "unresolved_tool_call",
				...summarizeCall(latest, turn.toolResults),
				count: this.#unresolvedCount,
				stalled,
			};
		}
		if (this.#count >= this.#threshold) {
			return {
				kind: "repeated_tool_call",
				...summarizeCall(reportCall, turn.toolResults),
				count: this.#count,
				stalled,
			};
		}
		// A turn matching the previous one has identical calls, so a stalled
		// period of 1 always reaches the repeat above: this is a rotation through
		// two or more distinct turns.
		if (stalledPeriod === undefined) return null;
		return {
			kind: "tool_call_cycle",
			...summarizeCall(reportCall, turn.toolResults),
			count: this.#periodRuns[stalledPeriod - 1]! + stalledPeriod,
			stalled,
			cycle: this.#outcomes.slice(-stalledPeriod).map(outcome => summarizeCall(outcome.call, outcome.toolResults)),
		};
	}

	/**
	 * Appends the turn to the cycle history and returns the shortest period `p`
	 * whose rotation has now repeated `threshold` times: the latest
	 * `threshold * p` turns made the same `p` turns of calls and got the same
	 * results each time.
	 */
	#recordOutcome(
		turn: ToolCallLoopTurn,
		toolCalls: readonly ToolCall[],
		callKeys: readonly string[],
		reportCall: ToolCall,
	): number | undefined {
		// Context delivered beside the results is new input, so that turn repeats nothing.
		const key = turn.injectedContext ? undefined : outcomeKey(toolCalls, callKeys, turn.toolResults);
		let stalledPeriod: number | undefined;
		for (let period = 1; period <= MAX_CYCLE_PERIOD; period++) {
			const earlier = this.#outcomes[this.#outcomes.length - period];
			const run = key !== undefined && earlier?.key === key ? this.#periodRuns[period - 1]! + 1 : 0;
			this.#periodRuns[period - 1] = run;
			// The matching turns plus the first rotation they repeat span `run + period` turns.
			if (stalledPeriod === undefined && run >= Math.max(1, (this.#threshold - 1) * period)) stalledPeriod = period;
		}
		this.#outcomes.push({ key, call: reportCall, toolResults: turn.toolResults });
		if (this.#outcomes.length > MAX_CYCLE_PERIOD) this.#outcomes.shift();
		return stalledPeriod;
	}
}
