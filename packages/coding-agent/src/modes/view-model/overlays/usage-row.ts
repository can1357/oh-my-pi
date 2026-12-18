import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Usage } from "@oh-my-pi/pi-ai";
import { isUserTurnInitiator } from "../../../session/transcript/messages";

/** Usage facts a reply can show: `turn.*` on the footer under a turn's last answer, `request.*` on each request's row. */
export const USAGE_ITEMS = [
	"turn.time",
	"turn.tokens",
	"turn.cost",
	"request.stamp",
	"request.delta",
	"request.duration",
	"request.input",
	"request.output",
	"request.cache",
	"request.ttft",
	"request.rate",
	"request.cost",
] as const;

export type UsageItem = (typeof USAGE_ITEMS)[number];

export const DEFAULT_USAGE_ITEMS: readonly UsageItem[] = ["turn.time", "turn.tokens", "turn.cost"];

/** Whether `items` holds any of `scope`'s facts. */
export function showsUsage(items: ReadonlySet<UsageItem>, scope: "turn" | "request"): boolean {
	for (const item of items) if (item.startsWith(`${scope}.`)) return true;
	return false;
}

/** The token buckets usage lines count. */
export type UsageCounts = Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite" | "orchestration"> &
	Partial<Pick<Usage, "cost">>;

/** Billed prompt tokens: input, cache writes and provider orchestration input (cache reads stay apart). */
export function billedInput(usage: UsageCounts): number {
	return usage.input + usage.cacheWrite + (usage.orchestration?.input ?? 0);
}

/** Billed output tokens, orchestration output included. */
export function billedOutput(usage: UsageCounts): number {
	return usage.output + (usage.orchestration?.output ?? 0);
}

/** Cache-read tokens, orchestration cache reads included. */
export function billedCacheRead(usage: UsageCounts): number {
	return usage.cacheRead + (usage.orchestration?.cacheRead ?? 0);
}

/** One request's usage row: its facts and which of them to draw. */
export interface RequestUsage {
	readonly usage: UsageCounts;
	/** Whole-request duration (throughput). */
	readonly durationMs?: number;
	/** Time to first token. */
	readonly ttftMs?: number;
	/** When the request ended (ms). */
	readonly timestamp?: number;
	/** Prompt→this request wall time. */
	readonly turnElapsedMs?: number;
	readonly items: ReadonlySet<UsageItem>;
}

/**
 * Prompt→yield wall time for a turn, from pure local timestamps: the user
 * prompt's timestamp to the response's completion time (`completedAt`, stamped
 * by the session at `message_end`). No provider-reported duration is involved —
 * messages persisted before the stamp existed simply have no span.
 * Undefined when either end is unknown (mid-attach or unstamped message).
 */
export function turnElapsedMs(
	turnStartedAt: number | undefined,
	message: { completedAt?: number },
): number | undefined {
	if (turnStartedAt === undefined || message.completedAt === undefined) return undefined;
	const elapsed = message.completedAt - turnStartedAt;
	return elapsed > 0 ? Math.round(elapsed) : undefined;
}

/** `message`'s usage row; undefined when `items` holds no request fact. */
export function requestUsage(
	message: AssistantMessage,
	turnStartedAt: number | undefined,
	items: ReadonlySet<UsageItem>,
): RequestUsage | undefined {
	if (!showsUsage(items, "request")) return undefined;
	return {
		usage: message.usage,
		durationMs: message.duration,
		ttftMs: message.ttft,
		timestamp: message.timestamp,
		turnElapsedMs: turnElapsedMs(turnStartedAt, message),
		items,
	};
}

/** A finished turn's totals, the native `omp.turn.usage` line under its last answer. */
export interface TurnUsageSummary {
	/** Prompt→yield wall time; undefined when either end is unknown. */
	readonly elapsedMs: number | undefined;
	/**
	 * Prompt tokens: input, cache writes and orchestration input. Cache reads
	 * re-read the context each request, so they stay out (as in the status
	 * line's total).
	 */
	readonly input: number;
	/** Output tokens, orchestration output included. */
	readonly output: number;
	/** Billed cost in dollars. */
	readonly cost: number;
}

/** Running totals immediately before a replayed row. No message content is retained. */
export interface TurnUsageState {
	readonly startedAt: number | undefined;
	readonly incomplete: boolean;
	readonly input: number;
	readonly output: number;
	readonly cost: number;
}

/**
 * A turn's clock and totals. {@link observe} starts a turn at its prompt; {@link add} sums its
 * requests and returns the turn's summary on the message that ends the run (any stop but
 * `toolUse`), then starts the sums over.
 */
export class TurnUsageTally {
	#startedAt: number | undefined;
	#incomplete = false;
	#input = 0;
	#output = 0;
	#cost = 0;

	/** When the current turn's prompt was sent; undefined when no prompt anchors it. */
	get startedAt(): number | undefined {
		return this.#startedAt;
	}

	snapshot(): TurnUsageState {
		return {
			startedAt: this.#startedAt,
			incomplete: this.#incomplete,
			input: this.#input,
			output: this.#output,
			cost: this.#cost,
		};
	}

	restore(state: TurnUsageState): void {
		this.#startedAt = state.startedAt;
		this.#incomplete = state.incomplete;
		this.#input = state.input;
		this.#output = state.output;
		this.#cost = state.cost;
	}

	/** Forget the turn: its clock and partial sums (a new session view). */
	reset(): void {
		this.#startedAt = undefined;
		this.#clearSums();
	}

	/**
	 * Start a turn at `message` when it is one's prompt: a user message the user wrote (not an
	 * agent's assignment or advisor redirect), a custom message that initiated the run for the user,
	 * or a synthetic developer message (a fresh run: auto-continue, an approved plan), timed only
	 * when the user set it off. Same-turn reminders (developer messages without `synthetic`) start
	 * nothing. Returns whether a turn started.
	 */
	observe(message: AgentMessage): boolean {
		if (message.role === "user") {
			if (message.attribution === "agent") return false;
			this.#startedAt = message.timestamp;
		} else if (message.role === "developer") {
			if (!message.synthetic) return false;
			this.#startedAt = message.userInitiated ? message.timestamp : undefined;
		} else if (message.role === "custom") {
			if (!isUserTurnInitiator(message)) return false;
			this.#startedAt = message.timestamp;
		} else {
			return false;
		}
		this.#clearSums();
		return true;
	}

	/** Drop a clock older than `endedAt` (the last run's end): a run that started with no prompt of its own. */
	dropStaleStart(endedAt: number | undefined): void {
		if (this.#startedAt !== undefined && endedAt !== undefined && this.#startedAt < endedAt) {
			this.#startedAt = undefined;
		}
	}

	add(message: AssistantMessage): TurnUsageSummary | undefined {
		const { usage } = message;
		// Older journals may omit usage on a hidden step. Never label a partial sum as a full turn.
		if (!usage?.cost || this.#incomplete) {
			this.#incomplete = true;
			if (message.stopReason !== "toolUse") this.#clearSums();
			return undefined;
		}
		this.#input += billedInput(usage);
		this.#output += billedOutput(usage);
		this.#cost += usage.cost.total;
		if (message.stopReason === "toolUse") return undefined;
		const summary =
			this.#input + this.#output > 0 || this.#cost > 0
				? {
						elapsedMs: turnElapsedMs(this.#startedAt, message),
						input: this.#input,
						output: this.#output,
						cost: this.#cost,
					}
				: undefined;
		this.#clearSums();
		return summary;
	}

	#clearSums(): void {
		this.#incomplete = false;
		this.#input = 0;
		this.#output = 0;
		this.#cost = 0;
	}
}
