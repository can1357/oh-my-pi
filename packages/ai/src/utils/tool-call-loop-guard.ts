import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "../types";

const LEGACY_INTENT_FIELD = "__intent";
const RESULT_SUMMARY_LIMIT = 200;
const RESULT_FINGERPRINT_LIMIT = 500;
const RESULT_FINGERPRINT_HALF = RESULT_FINGERPRINT_LIMIT / 2;
const RESULT_FINGERPRINT_OVERSAMPLE = RESULT_FINGERPRINT_HALF + 64;
const ARGUMENT_SUMMARY_LIMIT = 400;
/** Longest multi-turn cycle (`[A, B, ..., F]`) tracked by the history window. */
const MAX_CYCLE_PERIOD = 6;
/** Minimum full consecutive repetitions before a multi-turn cycle (`period >= 2`) triggers. */
const MIN_CYCLE_REPEATS = 3;
/** Result token that keeps digits verbatim: path separator or letter-leading stem + letter-leading extension (not `0.41s`). */
const RESULT_PATH_TOKEN = /[/\\]|[A-Za-z_][A-Za-z0-9_-]*\.[A-Za-z][A-Za-z0-9_-]{0,7}$/;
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
	/**
	 * Turn length of a repeating multi-turn cycle (`>= 2`), e.g. `4` for an
	 * `[A, B, C, D]` read cycle. Omitted for consecutive identical-turn repeats
	 * and unresolved-tool streaks.
	 */
	readonly cycleLength?: number;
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

function normalizeResultDigits(value: string): string {
	return value
		.split(/(\s+)/)
		.map(part => (RESULT_PATH_TOKEN.test(part) ? part : part.replace(/\d+(?:\.\d+)*/g, "<n>")))
		.join("");
}

function fingerprintResultText(text: string): string {
	const collapsed = text.replace(/\s+/g, " ").trim();
	if (collapsed.length <= RESULT_FINGERPRINT_LIMIT + 128) {
		const normalized = normalizeResultDigits(collapsed);
		return normalized.length > RESULT_FINGERPRINT_LIMIT
			? `${normalized.slice(0, RESULT_FINGERPRINT_HALF)}\0${normalized.slice(-RESULT_FINGERPRINT_HALF)}`
			: normalized;
	}
	// Oversample before normalizing so a digit-width change (`9.8s` -> `10.2s`)
	// inside the head or tail window does not shift the final slice boundary.
	const head = normalizeResultDigits(collapsed.slice(0, RESULT_FINGERPRINT_OVERSAMPLE)).slice(
		0,
		RESULT_FINGERPRINT_HALF,
	);
	const tail = normalizeResultDigits(collapsed.slice(-RESULT_FINGERPRINT_OVERSAMPLE)).slice(-RESULT_FINGERPRINT_HALF);
	return `${head}\0${tail}`;
}

/**
 * Builds an order-independent fingerprint of a turn's tool outputs. Numbers in
 * prose collapse to `<n>` so volatile timings (`[took 1.2s]`) still match, while
 * distinct text (such as build progress lines) and distinct media blocks stay
 * distinguishable so legitimate progress polling does not trigger cycle detection.
 */
function fingerprintToolResults(toolCalls: readonly ToolCall[], toolResults: readonly ToolResultMessage[]): string {
	const entries: string[] = [];
	for (const call of toolCalls) {
		const result = toolResults.find(candidate => candidate.toolCallId === call.id);
		if (!result) {
			entries.push(`${call.name}:missing`);
			continue;
		}
		const textParts: string[] = [];
		const mediaParts: string[] = [];
		for (const block of result.content) {
			switch (block.type) {
				case "text":
					textParts.push(block.text);
					break;
				case "image":
					mediaParts.push(
						`image:${block.mimeType}:${block.data.length}:${block.data.slice(0, 64)}:${block.data.slice(-64)}`,
					);
					break;
				case "audio":
					mediaParts.push(
						`audio:${block.mimeType}:${block.data.length}:${block.data.slice(0, 64)}:${block.data.slice(-64)}`,
					);
					break;
				case "video":
					mediaParts.push(`video:${block.videoId}:${block.sourcePath}:${block.mimeType}`);
					break;
			}
		}
		entries.push(
			`${call.name}:${result.isError ? "1" : "0"}:${fingerprintResultText(textParts.join("\n"))}:${mediaParts.join("|")}`,
		);
	}
	entries.sort();
	return JSON.stringify(entries);
}

interface TurnFingerprint {
	readonly exactHash: number | bigint;
	readonly normalizedHash: number | bigint;
	readonly assistantTextHash: number | bigint | undefined;
	readonly resultHash: number | bigint;
}

/**
 * Detects tool-call loops across model turns: consecutive identical calls,
 * repeating multi-turn cycles with unchanged tool outputs, and consecutive
 * turns whose every call failed to resolve to a tool.
 */
export class ToolCallLoopGuard {
	#threshold: number;
	#exemptTools: ReadonlySet<string>;
	#exemptionAlias: ((call: ToolCall) => string | undefined) | undefined;
	#lastHash: number | bigint | undefined;
	#count = 0;
	#lastNormalizedHash: number | bigint | undefined;
	#lastAssistantTextHash: number | bigint | undefined;
	#unresolvedCount = 0;
	#noopPollCount = 0;
	#history: TurnFingerprint[] = [];
	#lastTurnTransparent = false;

	/** Keeps transport-specific exemption policy outside the shared repetition detector. */
	constructor(options: ToolCallLoopGuardOptions) {
		this.#threshold = Math.max(1, Math.trunc(options.threshold));
		this.#exemptTools = new Set(options.exemptTools);
		this.#exemptionAlias = options.exemptionAlias;
	}

	/** True when the last recorded turn was a transparent exempt poll that left loop streaks intact. */
	get lastTurnTransparent(): boolean {
		return this.#lastTurnTransparent;
	}

	/** Applies the same exemption policy when counting turns and choosing the reported call. */
	#isExempt(call: ToolCall): boolean {
		if (this.#exemptTools.has(call.name)) return true;
		const alias = this.#exemptionAlias?.(call);
		return alias !== undefined && this.#exemptTools.has(alias);
	}

	/** A poll flagged `noop` is an ordinary call even when its tool is exempt; a turn made only of them is counted by the empty-poll streak instead. */
	#isExemptCall(call: ToolCall, toolResults: readonly ToolResultMessage[]): boolean {
		return this.#isExempt(call) && toolResults.find(result => result.toolCallId === call.id)?.noop !== true;
	}

	/** Records one completed turn and reports repetitions at or beyond the threshold. */
	recordTurn(turn: ToolCallLoopTurn): RepeatedToolCallDetection | null {
		this.#lastTurnTransparent = false;
		const toolCalls = turn.message.content.filter((part): part is ToolCall => part.type === "toolCall");
		if (toolCalls.length === 0) {
			this.#resetStreaks();
			this.#noopPollCount = 0;
			return null;
		}
		// An exempt poll its tool flagged `noop` (a wait with nothing to wait
		// for) is transparent to the repetition streaks below — alternating one
		// with a repeated call hides neither loop — but a run of them is its own
		// loop, reported once the streak reaches the threshold.
		const emptyPoll = toolCalls.every(
			tc => this.#isExempt(tc) && turn.toolResults.find(result => result.toolCallId === tc.id)?.noop === true,
		);
		if (emptyPoll) {
			this.#noopPollCount++;
			if (this.#noopPollCount >= this.#threshold) {
				return this.#detection("repeated_tool_call", toolCalls[0]!, this.#noopPollCount, turn);
			}
			this.#lastTurnTransparent = true;
			return null;
		}
		this.#noopPollCount = 0;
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
			if (!idle) {
				this.#resetStreaks();
			} else {
				this.#lastTurnTransparent = true;
			}
			return null;
		} else {
			this.#unresolvedCount = 0;
		}

		const canonicalCalls = toolCalls
			.map(tc => JSON.stringify([tc.name, canonicalizeToolCallValue(tc.arguments)]))
			.sort();
		const exactHash = Bun.hash(JSON.stringify(canonicalCalls));
		const normalizedCalls = toolCalls
			.map(tc => JSON.stringify([tc.name, normalizeToolCallValue(tc.arguments)]))
			.sort();
		const normalizedHash = Bun.hash(JSON.stringify(normalizedCalls));
		const assistantText = normalizeAssistantText(turn.message);
		const assistantTextHash = assistantText.length > 0 ? Bun.hash(assistantText) : undefined;
		// The normalized fingerprint only continues the run when the assistant's
		// own text repeats too, which keeps narration-varying iteration out of
		// the detector. Argument keys that name paths, files or URLs, and keys
		// that advance through a result set (skip, offset, cursor), keep their
		// values verbatim. Digits inside path-like tokens of free-form strings
		// (shell commands) stay too. Legitimate pagination and sweeps over
		// distinct files read as distinct turns.
		const normalizedRepeat =
			assistantTextHash !== undefined &&
			normalizedHash === this.#lastNormalizedHash &&
			assistantTextHash === this.#lastAssistantTextHash;
		if (exactHash === this.#lastHash || normalizedRepeat) {
			this.#count++;
		} else {
			this.#count = 1;
		}
		this.#lastHash = exactHash;
		this.#lastNormalizedHash = assistantTextHash !== undefined ? normalizedHash : undefined;
		this.#lastAssistantTextHash = assistantTextHash;

		const fingerprint: TurnFingerprint = {
			exactHash,
			normalizedHash,
			assistantTextHash,
			resultHash: Bun.hash(fingerprintToolResults(toolCalls, turn.toolResults)),
		};
		this.#pushHistory(fingerprint);

		// The unresolved streak wins a tie: "that tool does not exist" is the
		// corrective an identical miss needs, not "change the arguments".
		if (this.#unresolvedCount >= this.#threshold) {
			return this.#detection("unresolved_tool_call", toolCalls[toolCalls.length - 1]!, this.#unresolvedCount, turn);
		}
		const reportCall = toolCalls.find(tc => !this.#isExemptCall(tc, turn.toolResults)) ?? toolCalls[0]!;
		if (this.#count >= this.#threshold) {
			return this.#detection("repeated_tool_call", reportCall, this.#count, turn);
		}
		const cycle = this.#detectCycle();
		if (cycle) {
			return this.#detection("repeated_tool_call", reportCall, cycle.repeats, turn, cycle.period);
		}
		return null;
	}

	#resetStreaks(): void {
		this.#lastHash = undefined;
		this.#count = 0;
		this.#lastNormalizedHash = undefined;
		this.#lastAssistantTextHash = undefined;
		this.#unresolvedCount = 0;
		this.#history = [];
	}

	#pushHistory(fingerprint: TurnFingerprint): void {
		this.#history.push(fingerprint);
		const required = Math.max(MIN_CYCLE_REPEATS, this.#threshold);
		const maxLen = MAX_CYCLE_PERIOD * Math.max(required + 4, 12);
		if (this.#history.length > maxLen) {
			this.#history.splice(0, this.#history.length - maxLen);
		}
	}

	/**
	 * Finds the shortest repeating multi-turn cycle (`2..MAX_CYCLE_PERIOD`) at
	 * the tail of `#history` whose tool calls AND normalized tool outputs match
	 * across at least `max(MIN_CYCLE_REPEATS, threshold)` consecutive cycles.
	 */
	#detectCycle(): { period: number; repeats: number } | null {
		const required = Math.max(MIN_CYCLE_REPEATS, this.#threshold);
		const len = this.#history.length;
		for (let period = 2; period <= MAX_CYCLE_PERIOD; period++) {
			if (len < period * required) continue;
			let matched = 0;
			for (let i = len - 1; i >= period; i--) {
				const current = this.#history[i]!;
				const prior = this.#history[i - period]!;
				const sameCall =
					current.exactHash === prior.exactHash ||
					(current.assistantTextHash !== undefined &&
						current.assistantTextHash === prior.assistantTextHash &&
						current.normalizedHash === prior.normalizedHash);
				if (current.resultHash === prior.resultHash && sameCall) {
					matched++;
				} else {
					break;
				}
			}
			const repeats = 1 + Math.floor(matched / period);
			if (repeats >= required) {
				return { period, repeats };
			}
		}
		return null;
	}

	#detection(
		kind: RepeatedToolCallDetection["kind"],
		reportCall: ToolCall,
		count: number,
		turn: ToolCallLoopTurn,
		cycleLength?: number,
	): RepeatedToolCallDetection {
		return {
			kind,
			toolName: reportCall.name,
			count,
			...(cycleLength !== undefined ? { cycleLength } : {}),
			resultSummary: summarizeToolResult(turn.toolResults, reportCall.id),
			argumentsSummary: summarizeText(
				JSON.stringify(canonicalizeToolCallValue(reportCall.arguments)),
				ARGUMENT_SUMMARY_LIMIT,
			),
		};
	}
}
