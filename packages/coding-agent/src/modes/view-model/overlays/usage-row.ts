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

/** Where a turn's summary shows: the view of the reply that ends it. */
export interface TurnUsageTarget {
	readonly turnUsage: { set(summary: TurnUsageSummary | undefined): void };
}

/**
 * A turn's clock and totals. {@link observe} starts a turn at its prompt; {@link add} sums its
 * requests and returns the turn's summary on the message that ends the run (any stop but
 * `toolUse`, and not a TTSR-rewound reply, whose rerun goes on with the run), then starts the sums over.
 */
export class TurnUsageTally {
	#startedAt: number | undefined;
	#input = 0;
	#output = 0;
	#cost = 0;
	/** The TTSR-rewound reply whose rerun has not come yet; the turn closes on it when none comes. */
	#rewound: { readonly message: AssistantMessage; readonly target: TurnUsageTarget | undefined } | undefined;

	/** When the current turn's prompt was sent; undefined when no prompt anchors it. */
	get startedAt(): number | undefined {
		return this.#startedAt;
	}

	/** Forget the turn: its clock and partial sums (a new session view). */
	reset(): void {
		this.#startedAt = undefined;
		this.#rewound = undefined;
		this.#clearSums();
	}

	/**
	 * Start a turn at `message` when it is one's prompt: a user message the user wrote (not an
	 * agent's assignment or advisor redirect), a custom message that initiated the run for the user,
	 * or a synthetic developer message (a fresh run: auto-continue, an approved plan), timed only
	 * when the user set it off. Same-turn reminders (developer messages without `synthetic`) start
	 * nothing. Returns whether a turn started; a rewound reply whose rerun never came closes the
	 * previous turn first.
	 */
	observe(message: AgentMessage): boolean {
		let startedAt: number | undefined;
		if (message.role === "user") {
			if (message.attribution === "agent") return false;
			startedAt = message.timestamp;
		} else if (message.role === "developer") {
			if (!message.synthetic) return false;
			startedAt = message.userInitiated ? message.timestamp : undefined;
		} else if (message.role === "custom") {
			if (!isUserTurnInitiator(message)) return false;
			startedAt = message.timestamp;
		} else {
			return false;
		}
		this.settleRewound();
		this.#startedAt = startedAt;
		this.#clearSums();
		return true;
	}

	/** Drop a clock older than `endedAt` (the last run's end): a run that started with no prompt of its own. */
	dropStaleStart(endedAt: number | undefined): void {
		if (this.#startedAt !== undefined && endedAt !== undefined && this.#startedAt < endedAt) {
			this.#startedAt = undefined;
		}
	}

	/**
	 * Count `message`. A `rewound` reply (a TTSR rule stopped it and re-runs the request) keeps the
	 * run open: its rerun's summary includes it, or {@link settleRewound} closes the turn on it, showing
	 * the summary on `rewound.target` when given.
	 */
	add(
		message: AssistantMessage,
		rewound?: { readonly target: TurnUsageTarget | undefined },
	): TurnUsageSummary | undefined {
		const { usage } = message;
		this.#input += billedInput(usage);
		this.#output += billedOutput(usage);
		this.#cost += usage.cost.total;
		this.#rewound = rewound ? { message, target: rewound.target } : undefined;
		if (rewound || message.stopReason === "toolUse") return undefined;
		return this.#close(message);
	}

	/** Close the turn on the pending TTSR-rewound reply: its rerun was cancelled, skipped or will not come. */
	settleRewound(): void {
		const rewound = this.#rewound;
		if (!rewound) return;
		this.#rewound = undefined;
		const summary = this.#close(rewound.message);
		if (summary) rewound.target?.turnUsage.set(summary);
	}

	/**
	 * Go on with the turn that closed with `summary`, before anything else is counted: its last reply turned
	 * out to be TTSR-rewound, for a reader that learns of the rewind only from records saved after the reply.
	 */
	reopen(summary: TurnUsageSummary): void {
		this.#input = summary.input;
		this.#output = summary.output;
		this.#cost = summary.cost;
	}

	#close(message: AssistantMessage): TurnUsageSummary | undefined {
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
		this.#input = 0;
		this.#output = 0;
		this.#cost = 0;
	}
}
