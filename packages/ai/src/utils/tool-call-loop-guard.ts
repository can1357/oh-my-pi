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

interface CycleTurn {
	readonly hash: bigint;
	readonly index: number;
	readonly previous: CycleTurn | undefined;
	readonly previousVisit: CycleTurn | undefined;
	next: CycleTurn | undefined;
}

interface ActiveCycle {
	readonly first: CycleTurn;
	readonly last: CycleTurn;
	next: CycleTurn;
	count: number;
}

/**
 * Details needed to steer the model away from a consecutive tool-call loop.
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

/** @internal A confirmed multi-turn cycle. */
export interface ToolCallCycleDetection {
	readonly kind: "tool_call_cycle";
	readonly period: number;
	/** Ordered hex fingerprints for one rotation. Kept in memory for escalation. */
	readonly fingerprints: string;
}

/** @internal Detection result for the coding agent's cycle-aware entry point. */
export type ToolCallLoopDetection = RepeatedToolCallDetection | ToolCallCycleDetection;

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

/**
 * Detects consecutive identical calls, periodic cycles, and streaks of unresolved calls.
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
	#pausedAssistantText = "";
	#cycleTail: CycleTurn | undefined;
	#visitBeforeSameHashRun: CycleTurn | undefined;
	#activeCycle: ActiveCycle | undefined;
	readonly #cycleVisits = new Map<bigint, CycleTurn>();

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

	/** Records one completed turn and reports consecutive repetitions at or beyond the threshold. */
	recordTurn(turn: ToolCallLoopTurn): RepeatedToolCallDetection | null {
		return this.#recordTurn(turn, false);
	}

	/** @internal Records consecutive repeats and multi-turn cycles for the coding agent. */
	recordTurnWithCycles(turn: ToolCallLoopTurn): ToolCallLoopDetection | null {
		return this.#recordTurn(turn, true);
	}

	/** @internal Clears multi-turn history while preserving consecutive streaks. */
	resetCycles(): void {
		this.#pausedAssistantText = "";
		this.#cycleTail = undefined;
		this.#visitBeforeSameHashRun = undefined;
		this.#activeCycle = undefined;
		this.#cycleVisits.clear();
	}

	#resetStreaks(): void {
		this.#lastHash = undefined;
		this.#count = 0;
		this.#lastNormalizedHash = undefined;
		this.#lastAssistantText = undefined;
		this.#unresolvedCount = 0;
	}

	#recordTurn(turn: ToolCallLoopTurn, trackCycles: false): RepeatedToolCallDetection | null;
	#recordTurn(turn: ToolCallLoopTurn, trackCycles: true): ToolCallLoopDetection | null;
	#recordTurn(turn: ToolCallLoopTurn, trackCycles: boolean): ToolCallLoopDetection | null {
		const toolCalls = turn.message.content.filter((part): part is ToolCall => part.type === "toolCall");
		if (toolCalls.length === 0) {
			this.#resetStreaks();
			if (!trackCycles) return null;
			// A provider can send commentary separately before the next tool batch.
			if (
				turn.message.stopReason === "stop" &&
				turn.message.stopDetails?.type === "pause_turn" &&
				!turn.injectedContext
			) {
				const text = normalizeAssistantText(turn.message);
				if (text) {
					this.#pausedAssistantText = this.#pausedAssistantText ? `${this.#pausedAssistantText} ${text}` : text;
				}
				return null;
			}
			this.resetCycles();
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
			if (trackCycles) this.#pausedAssistantText = "";
			if (!idle) {
				this.#resetStreaks();
				if (trackCycles) this.resetCycles();
			}
			return null;
		} else {
			this.#unresolvedCount = 0;
		}

		const canonicalCalls = toolCalls
			.map(tc => JSON.stringify([tc.name, canonicalizeToolCallValue(tc.arguments)]))
			.sort();
		const turnHash = JSON.stringify(canonicalCalls);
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

		const cycle = trackCycles ? this.#recordCycle(turn, assistantText, turnHash) : undefined;
		// The unresolved streak wins a tie: "that tool does not exist" is the
		// corrective an identical miss needs, not "change the arguments".
		if (this.#unresolvedCount >= this.#threshold) {
			return this.#detection("unresolved_tool_call", toolCalls[toolCalls.length - 1]!, this.#unresolvedCount, turn);
		}
		// A confirmed multi-turn cycle can end with an identical-call streak.
		if (cycle) return cycle;
		if (this.#count >= this.#threshold) {
			const reportCall = toolCalls.find(tc => !this.#isExemptCall(tc, turn.toolResults)) ?? toolCalls[0]!;
			return this.#detection("repeated_tool_call", reportCall, this.#count, turn);
		}
		return null;
	}

	/**
	 * Records an XXH64 fingerprint of the assistant text and canonical tool
	 * calls. Adjacent paused commentary is part of that text. The list preserves
	 * output order and links visits to the same hash.
	 * The map only indexes the latest node for each hash.
	 *
	 * A past visit suggests a period. Two adjacent copies must match
	 * fingerprint by fingerprint before they count as two completed rotations.
	 * While the cycle holds, advance through its second copy in order and count
	 * only complete rotations. A mismatch clears the active count. The search
	 * can then verify a longer overlapping cycle in the retained history.
	 *
	 * Searching n recorded outputs costs O(n^2) time per call in the worst
	 * case, excluding hashing. Tracking a confirmed cycle takes O(1) time
	 * per matching output. Reporting a detection serializes one rotation.
	 * The history uses O(n) space.
	 */
	#recordCycle(
		turn: ToolCallLoopTurn,
		assistantText: string,
		canonicalCalls: string,
	): ToolCallCycleDetection | undefined {
		if (turn.injectedContext || turn.unresolvedToolCallIds?.length) {
			this.resetCycles();
			return undefined;
		}
		const pausedText = this.#pausedAssistantText;
		this.#pausedAssistantText = "";
		const cycleText = pausedText ? `${pausedText} ${assistantText}`.trimEnd() : assistantText;
		// Hash only model output. Sorted calls omit provider IDs and intent metadata.
		const hash = Bun.hash.xxHash64(JSON.stringify([cycleText, canonicalCalls]));
		const previous = this.#cycleTail;
		const current: CycleTurn = {
			hash,
			index: (previous?.index ?? -1) + 1,
			previous,
			previousVisit: this.#cycleVisits.get(hash),
			next: undefined,
		};
		if (previous) previous.next = current;
		this.#cycleTail = current;
		this.#cycleVisits.set(hash, current);
		if (previous?.hash !== hash) this.#visitBeforeSameHashRun = current.previousVisit;

		const active = this.#activeCycle;
		if (active && active.next.hash === hash) {
			if (active.next !== active.last) {
				active.next = active.next.next!;
				return undefined;
			}
			active.next = active.first;
			return ++active.count >= this.#threshold ? this.#cycleDetection(active) : undefined;
		}
		this.#activeCycle = undefined;

		// A visit inside the trailing same-hash run can only yield a period-one
		// repeat. Search older visits nearest to farthest for multi-turn cycles.
		const threshold = Math.max(2, this.#threshold);
		for (let prior = this.#visitBeforeSameHashRun; prior; prior = prior.previousVisit) {
			const period = current.index - prior.index;
			// Once a cycle is ready to track, only longer cycles that could
			// already have reached the threshold can supersede it.
			if (period * (this.#activeCycle ? threshold : 2) > current.index + 1) break;

			// The current block supplies the first rotation. Each full block of
			// matching pairs proves another contiguous rotation of this period.
			let recent: CycleTurn | undefined = current;
			let older: CycleTurn | undefined = prior;
			let count = 1;
			let remaining = period;
			while (count < threshold && recent && older && recent.hash === older.hash) {
				if (--remaining === 0) {
					count++;
					remaining = period;
				}
				recent = recent.previous;
				older = older.previous;
			}
			if (count < 2) continue;
			if (count >= threshold || !this.#activeCycle) {
				const first = prior.next!;
				const confirmed = { first, last: current, next: first, count };
				this.#activeCycle = confirmed;
				if (count >= threshold) return this.#cycleDetection(confirmed);
			}
		}
		return undefined;
	}

	#cycleDetection(cycle: ActiveCycle): ToolCallCycleDetection {
		const fingerprints: string[] = [];
		for (let node = cycle.first; ; node = node.next!) {
			fingerprints.push(node.hash.toString(16));
			if (node === cycle.last) break;
		}
		return { kind: "tool_call_cycle", period: fingerprints.length, fingerprints: fingerprints.join(",") };
	}

	#detection(
		kind: RepeatedToolCallDetection["kind"],
		reportCall: ToolCall,
		count: number,
		turn: ToolCallLoopTurn,
	): RepeatedToolCallDetection {
		return {
			kind,
			toolName: reportCall.name,
			count,
			resultSummary: summarizeToolResult(turn.toolResults, reportCall.id),
			argumentsSummary: summarizeText(
				JSON.stringify(canonicalizeToolCallValue(reportCall.arguments)),
				ARGUMENT_SUMMARY_LIMIT,
			),
		};
	}
}
