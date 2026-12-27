import { logger } from "@oh-my-pi/pi-utils";

/** How long the open run's last prompt has waited for the user's answers; replaced on every change. */
export interface UserWaits {
	/** Milliseconds of the waits that ended. */
	readonly ms: number;
	/** Epoch ms the open wait began; absent while no question is open. */
	readonly since?: number;
}

/** Times the questions open during a run. Questions open together are one wait. */
export class UserWaitClock {
	readonly #open = new Set<symbol>();
	readonly #listeners = new Set<() => void>();
	#waits: UserWaits | undefined;
	#generation = 0;

	get waits(): UserWaits | undefined {
		return this.#waits;
	}

	/** Names the questions opened until the next {@link drop} or {@link reset}; {@link begin} times no older one. */
	get generation(): number {
		return this.#generation;
	}

	/** Observe waits that begin or end; {@link restart} and {@link reset} are not reported. */
	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/**
	 * A question opened in `generation` came on screen; the returned function takes it off. Undefined once its run was
	 * interrupted or ended: it waits no more, however often it shows again.
	 */
	begin(generation: number): (() => void) | undefined {
		if (generation !== this.#generation) return undefined;
		const question = Symbol();
		this.#open.add(question);
		if (this.#open.size === 1) this.#change({ ms: this.#waits?.ms ?? 0, since: Date.now() });
		return () => {
			if (this.#open.delete(question) && this.#open.size === 0) this.#settle();
		};
	}

	/** The run was interrupted: a question still open waits no more, also one that is off screen now. */
	drop(): void {
		this.#generation++;
		if (this.#open.size === 0) return;
		this.#open.clear();
		this.#settle();
	}

	/** A prompt was taken: nothing waited yet. A question still open waits from now on. */
	restart(): void {
		this.#waits = this.#open.size === 0 ? undefined : { ms: 0, since: Date.now() };
	}

	/** The run ended. */
	reset(): void {
		this.#generation++;
		this.#open.clear();
		this.#waits = undefined;
	}

	dispose(): void {
		this.reset();
		this.#listeners.clear();
	}

	#settle(): void {
		const { ms, since } = this.#waits!;
		this.#change({ ms: ms + Math.max(0, Date.now() - since!) });
	}

	#change(waits: UserWaits): void {
		this.#waits = waits;
		for (const listener of this.#listeners) {
			try {
				listener();
			} catch (error) {
				// A wait ends as a run is interrupted: a broken listener must not stop that.
				logger.warn("User wait listener threw", { error: error instanceof Error ? error.message : String(error) });
			}
		}
	}
}
