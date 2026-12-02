/**
 * Session-scoped spawn permits: one global {@link Semaphore} (`task.maxConcurrency`)
 * plus one per agent type (`task.maxConcurrencyPerAgent`, `task.agentConcurrencyOverrides`).
 *
 * A spawn takes its agent's slot first and the global slot second, and releases in
 * reverse. Spawns queued behind their own agent's cap therefore hold no global slot,
 * so other agent types keep starting while global room remains. A spawn aborted after
 * its agent slot but before the global one gives the agent slot back.
 *
 * Limits are read live: every acquire and release resizes all semaphores in place, so a
 * settings change reaches new spawns and spawns already queued, and in-flight runs stay
 * counted (a cap introduced mid-session still sees the runs started while unlimited).
 */
import { Semaphore } from "./parallel";
import type { SpawnPermit } from "./spawn-run";

/** Live limit readers; `0` (or any non-positive value) means unlimited. */
export interface SpawnLimits {
	global(): number;
	perAgent(agent: string): number;
}

export class SpawnPermits {
	readonly #limits: SpawnLimits;
	/** Sized from `limits` on every acquire/release; nothing reads the limits before the first spawn. */
	readonly #global = new Semaphore(0);
	/** Created on an agent's first acquire, even while unlimited, so its in-flight runs count against a later cap. */
	readonly #agents = new Map<string, Semaphore>();

	constructor(limits: SpawnLimits) {
		this.#limits = limits;
	}

	/** The permit a spawn of `agent` acquires before its body runs. */
	for(agent: string): SpawnPermit {
		return {
			acquire: signal => this.#acquire(agent, signal),
			release: () => this.#release(agent),
		};
	}

	async #acquire(agent: string, signal: AbortSignal): Promise<void> {
		let agentSlots = this.#agents.get(agent);
		if (!agentSlots) {
			agentSlots = new Semaphore(0);
			this.#agents.set(agent, agentSlots);
		}
		this.#resize();
		await agentSlots.acquire(signal);
		try {
			this.#global.resize(this.#limits.global());
			await this.#global.acquire(signal);
		} catch (error) {
			this.#resize();
			agentSlots.release();
			throw error;
		}
	}

	#release(agent: string): void {
		this.#resize();
		this.#global.release();
		this.#agents.get(agent)?.release();
	}

	#resize(): void {
		this.#global.resize(this.#limits.global());
		for (const [agent, slots] of this.#agents) slots.resize(this.#limits.perAgent(agent));
	}
}
