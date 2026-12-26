import { isRecord } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { cfgTaskMaxToolCalls } from "../task/settings";
import type { SessionEntry } from "./session-entries";
import { inheritedPrefixEnd } from "./session-manager";
import { cfgSessionMaxToolCalls } from "./settings";

/** `notice` source of tool-call budget refusals. */
export const TOOL_CALL_BUDGET_NOTICE_SOURCE = "tool-call-budget";

/** Persisted display-only `custom_message` type written when a turn stops at the tool-call budget. */
export const TOOL_CALL_BUDGET_MESSAGE_TYPE = "tool-call-budget-exhausted";

/** Prefix shared by all tool-call budget refusal messages. */
export const TOOL_CALL_BUDGET_REFUSAL_PREFIX = "Tool-call budget reached:";

/** Which setting enforced a tool-call budget stop. */
export type ToolCallBudgetSource = "session" | "task";

/** A tool call or model request the session tool-call budget refused. */
export interface ToolCallBudgetRefusal {
	/** Cumulative tool calls counted in this session when the cap was reached. */
	readonly used: number;
	/** The active per-session tool-call cap. */
	readonly cap: number;
	/** Whether `session.maxToolCalls` (`--max-tool-calls`) or `task.maxToolCalls` enforced the cap. */
	readonly source: ToolCallBudgetSource;
	readonly message: string;
}

/** Rejects a bridged tool call or subagent prompt dispatch after the tool-call budget is exhausted. */
export class ToolCallBudgetError extends Error {
	constructor(readonly refusal: ToolCallBudgetRefusal) {
		super(refusal.message);
		this.name = "ToolCallBudgetError";
	}
}

/** Per-session cumulative tool-call budget surface shared with tools and bridges. */
export interface ToolCallBudgetApi {
	/** Cumulative tool calls counted in this session (including recorded history on resume). */
	readonly used: number;
	/** Active per-session tool-call cap, or `undefined` when uncapped. */
	readonly cap: number | undefined;
	/** Whether a tool-call cap is currently configured for this session. */
	readonly capped: boolean;
	/** Calls `onChange` after the effective cap setting changes; returns the unsubscribe. */
	onCapChange(onChange: () => void): () => void;
	/** Refusal when this session has reached or exceeded its cap, or `undefined` to proceed. */
	check(): ToolCallBudgetRefusal | undefined;
	/**
	 * Atomically reserves one tool-call slot.
	 *
	 * Increments `used` whenever admitted — even while uncapped — so enabling
	 * or lowering `session.maxToolCalls` mid-session accounts for prior calls.
	 * Returns a refusal without incrementing `used` once the cap is reached.
	 * When `parentToolCallId` is supplied (eval/MCP bridge calls), also tracks
	 * bridged calls per parent cell so resume counting stays exact.
	 */
	admit(parentToolCallId?: string): ToolCallBudgetRefusal | undefined;
	/** Adds completed tool calls that bypassed pre-execution admission (e.g. schema validation errors). */
	record(count: number): void;
	/** Returns and clears the count of bridged tool calls admitted under `parentToolCallId`. */
	takeBridgedCalls(parentToolCallId: string): number;
}

interface EffectiveCap {
	readonly cap: number;
	readonly source: ToolCallBudgetSource;
}

function resolveEffectiveCap(settings: Settings, isSubagent: boolean): EffectiveCap | undefined {
	const sessionCap = cfgSessionMaxToolCalls.get(settings);
	if (!isSubagent) {
		return sessionCap !== undefined ? { cap: sessionCap, source: "session" } : undefined;
	}
	const rawTaskCap = cfgTaskMaxToolCalls.get(settings);
	const taskCap = rawTaskCap !== undefined && rawTaskCap > 0 ? rawTaskCap : undefined;
	if (sessionCap !== undefined && taskCap !== undefined) {
		return taskCap < sessionCap ? { cap: taskCap, source: "task" } : { cap: sessionCap, source: "session" };
	}
	if (taskCap !== undefined) return { cap: taskCap, source: "task" };
	if (sessionCap !== undefined) return { cap: sessionCap, source: "session" };
	return undefined;
}

function formatBudgetRefusalMessage(used: number, cap: number, source: ToolCallBudgetSource): string {
	if (source === "task") {
		return `${TOOL_CALL_BUDGET_REFUSAL_PREFIX} this subagent used ${used} of its ${cap} tool-call cap (task.maxToolCalls), so the turn stopped and control returned to the coordinator.`;
	}
	return `${TOOL_CALL_BUDGET_REFUSAL_PREFIX} this session used ${used} of its ${cap} tool-call cap (--max-tool-calls / session.maxToolCalls), so the turn stopped.`;
}

/**
 * Cumulative per-session tool-call budget.
 *
 * Counts direct loop tool calls (including batched calls), eval-bridged calls
 * (session tools, MCP namespace methods, preludes, shell/write/agent helpers),
 * and additional chained tool commands executed inside `bash`. Starts from the
 * session file's recorded call count so resumed sessions keep their history.
 * Reads settings on every check so raising, lowering, or clearing the cap
 * applies immediately.
 */
export class ToolCallBudget implements ToolCallBudgetApi {
	readonly #settings: Settings;
	readonly #isSubagent: boolean;
	readonly #bridgedByParent = new Map<string, number>();
	#used: number;

	constructor(settings: Settings, recordedCalls: number, options?: { isSubagent?: boolean }) {
		this.#settings = settings;
		this.#isSubagent = options?.isSubagent === true;
		this.#used = Number.isSafeInteger(recordedCalls) && recordedCalls > 0 ? recordedCalls : 0;
	}

	get used(): number {
		return this.#used;
	}

	get cap(): number | undefined {
		return resolveEffectiveCap(this.#settings, this.#isSubagent)?.cap;
	}

	get capped(): boolean {
		return this.cap !== undefined;
	}

	onCapChange(onChange: () => void): () => void {
		const unsubSession = cfgSessionMaxToolCalls.listen(this.#settings, () => onChange());
		if (!this.#isSubagent) return unsubSession;
		const unsubTask = cfgTaskMaxToolCalls.listen(this.#settings, () => onChange());
		return () => {
			unsubSession();
			unsubTask();
		};
	}

	check(): ToolCallBudgetRefusal | undefined {
		const effective = resolveEffectiveCap(this.#settings, this.#isSubagent);
		if (!effective || this.#used < effective.cap) return undefined;
		return {
			used: this.#used,
			cap: effective.cap,
			source: effective.source,
			message: formatBudgetRefusalMessage(this.#used, effective.cap, effective.source),
		};
	}

	admit(parentToolCallId?: string): ToolCallBudgetRefusal | undefined {
		const refusal = this.check();
		if (refusal) return refusal;
		this.#used += 1;
		if (parentToolCallId !== undefined) {
			this.#bridgedByParent.set(parentToolCallId, (this.#bridgedByParent.get(parentToolCallId) ?? 0) + 1);
		}
		return undefined;
	}

	record(count: number): void {
		if (!Number.isSafeInteger(count) || count <= 0) return;
		this.#used += count;
	}

	takeBridgedCalls(parentToolCallId: string): number {
		const count = this.#bridgedByParent.get(parentToolCallId) ?? 0;
		this.#bridgedByParent.delete(parentToolCallId);
		return count;
	}
}

/** True when a persisted error toolResult was blocked by the tool-call budget itself. */
export function isToolCallBudgetRefusalMessage(message: { isError?: boolean; content?: unknown }): boolean {
	if (message.isError !== true || !Array.isArray(message.content)) return false;
	for (const block of message.content) {
		if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
			return block.text.startsWith(TOOL_CALL_BUDGET_REFUSAL_PREFIX);
		}
	}
	return false;
}

/**
 * Returns the entries belonging to this session itself, excluding any inherited
 * parent prefix copied by a cost-reset fork (e.g. a `/tan` clone).
 */
export function ownSessionEntries(
	entries: readonly SessionEntry[],
	inheritedThroughEntryId?: string,
): readonly SessionEntry[] {
	const endId = inheritedPrefixEnd(inheritedThroughEntryId, entries);
	if (endId === undefined) return entries;
	const endIndex = entries.findIndex(entry => entry.id === endId);
	return endIndex >= 0 ? entries.slice(endIndex + 1) : entries;
}

/**
 * Counts cumulative tool calls recorded in a session's persisted entries so a
 * resumed or switched session seeds its {@link ToolCallBudget} accurately.
 * When `inheritedThroughEntryId` is supplied (or a legacy `/tan` fork boundary
 * is present), entries inherited from the parent transcript are excluded.
 */
export function countRecordedToolCalls(entries: readonly SessionEntry[], inheritedThroughEntryId?: string): number {
	let total = 0;
	for (const entry of ownSessionEntries(entries, inheritedThroughEntryId)) {
		if (entry.type === "custom_message" && entry.customType === TOOL_CALL_BUDGET_MESSAGE_TYPE) {
			const details = entry.details;
			if (
				isRecord(details) &&
				typeof details.used === "number" &&
				Number.isSafeInteger(details.used) &&
				details.used > total
			) {
				total = details.used;
			}
			continue;
		}
		if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
		const message = entry.message;
		const details = isRecord(message.details) ? message.details : undefined;
		if (details?.__synthetic === true) continue;
		if (isToolCallBudgetRefusalMessage(message)) continue;
		total += 1;
		if (message.toolName === "bash" && Array.isArray(details?.toolCommands)) {
			let executed = 0;
			for (const dispatch of details.toolCommands) {
				if (isRecord(dispatch) && dispatch.mode === "execute" && dispatch.budgetBlocked !== true) {
					executed++;
				}
			}
			if (executed > 1) total += executed - 1;
		} else if (message.toolName === "eval" && Array.isArray(details?.cells)) {
			for (const cell of details.cells) {
				if (
					isRecord(cell) &&
					typeof cell.bridgedToolCalls === "number" &&
					Number.isSafeInteger(cell.bridgedToolCalls) &&
					cell.bridgedToolCalls > 0
				) {
					total += cell.bridgedToolCalls;
				}
			}
		}
	}
	return total;
}
