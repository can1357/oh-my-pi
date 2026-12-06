import type { AssistantMessage } from "@oh-my-pi/pi-ai";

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

/**
 * Sums the requests of a turn. {@link add} returns the turn's summary on the
 * message that ends the run (any stop but `toolUse`, unless `ended` says the run
 * goes on, as after a TTSR rewind) and starts over.
 */
export class TurnUsageTally {
	#input = 0;
	#output = 0;
	#cost = 0;
	/** Whether this tally followed the running turn itself (counted, reset or closed it since {@link forget}). */
	#tracking = false;

	/** Drop a partial turn (a new prompt, a fresh run). */
	reset(): void {
		this.#input = 0;
		this.#output = 0;
		this.#cost = 0;
		this.#tracking = true;
	}

	/** Lose track of the running turn (focus attach): the next transcript rebuild hands its count over. */
	forget(): void {
		this.reset();
		this.#tracking = false;
	}

	/**
	 * Take `other`'s count of the running turn (a rebuild's replayed part) when this tally has not followed
	 * the turn since it lost track of it; one that did already counted those requests. Returns whether it took it.
	 */
	adopt(other: TurnUsageTally): boolean {
		if (this.#tracking) return false;
		this.#input = other.#input;
		this.#output = other.#output;
		this.#cost = other.#cost;
		this.#tracking = true;
		return true;
	}

	add(
		message: AssistantMessage,
		turnStartedAt: number | undefined,
		options?: { readonly ended?: boolean },
	): TurnUsageSummary | undefined {
		const { usage } = message;
		this.#input += usage.input + usage.cacheWrite + (usage.orchestration?.input ?? 0);
		this.#output += usage.output + (usage.orchestration?.output ?? 0);
		this.#cost += usage.cost.total;
		this.#tracking = true;
		if (message.stopReason === "toolUse" || options?.ended === false) return undefined;
		return this.close(message, turnStartedAt);
	}

	/** Ends the run at `message`, its last counted request: returns the run's summary and starts over. */
	close(message: AssistantMessage, turnStartedAt: number | undefined): TurnUsageSummary | undefined {
		const summary =
			this.#input + this.#output > 0 || this.#cost > 0
				? {
						elapsedMs: turnElapsedMs(turnStartedAt, message),
						input: this.#input,
						output: this.#output,
						cost: this.#cost,
					}
				: undefined;
		this.reset();
		return summary;
	}
}
