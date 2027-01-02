/**
 * Process-global pause gate for agent loops.
 *
 * Every agent in a process — main session, in-process subagents, advisor —
 * funnels through {@link ../agent-loop!agentLoop}, which polls this gate at its
 * two action boundaries: before each model call and before each tool call
 * starts. Engaging the gate therefore freezes all of them at the next safe
 * point without aborting anything: in-flight provider streams and
 * already-started tool executions run to completion, then every loop parks
 * until {@link AgentPauseGate.resume}. Queued steering/follow-up messages stay
 * queued and deliver normally after resume.
 *
 * A run's own `AbortSignal` still unwinds a parked loop immediately: the park
 * releases on abort (without releasing the gate), so cancelling one run never
 * requires resuming the whole process.
 *
 * Hosts drive the singleton {@link agentPauseGate} (e.g. the TUI `/pause`
 * command); library code only ever reads it.
 */

/** Listener invoked with the new state on every pause/resume transition. */
export type AgentPauseListener = (paused: boolean) => void;

/** Freeze switch shared by every agent loop in the process. See module docs. */
export class AgentPauseGate {
	/** Pending while paused; resolved and cleared on resume. */
	#gate: PromiseWithResolvers<void> | undefined;
	#pausedAt = 0;
	#userPaused = false;
	#holds = 0;
	#listeners = new Set<AgentPauseListener>();
	#userListeners = new Set<AgentPauseListener>();

	/** True while the user pause is on, whatever host holds do. */
	get userPaused(): boolean {
		return this.#userPaused;
	}

	/** True while the gate is engaged, by the user pause or a host hold. */
	get paused(): boolean {
		return this.#gate !== undefined;
	}

	/** Epoch ms when the current pause began; undefined when running. */
	get pausedAt(): number | undefined {
		return this.#gate ? this.#pausedAt : undefined;
	}

	/** Engage the user pause. Returns false when that pause (independent of host holds) already exists. */
	pause(): boolean {
		if (this.#userPaused) return false;
		this.#userPaused = true;
		this.#engage();
		this.#notify(this.#userListeners, true);
		return true;
	}

	/** Independently hold the gate (e.g. while relocating journals), without taking ownership of /pause. */
	hold(): () => void {
		this.#holds++;
		this.#engage();
		let held = true;
		return () => {
			if (!held) return;
			held = false;
			this.#holds--;
			this.#releaseIfUnheld();
		};
	}

	#engage(): void {
		if (this.#gate) return;
		this.#gate = Promise.withResolvers<void>();
		this.#pausedAt = Date.now();
		this.#notify(this.#listeners, true);
	}

	/**
	 * Release the gate, waking every parked loop. Returns the pause duration in
	 * ms, or undefined when the gate was not engaged.
	 */
	resume(): number | undefined {
		if (!this.#userPaused) return undefined;
		this.#userPaused = false;
		const duration = Date.now() - this.#pausedAt;
		this.#releaseIfUnheld();
		this.#notify(this.#userListeners, false);
		return duration;
	}

	#releaseIfUnheld(): void {
		if (!this.#gate || this.#holds || this.#userPaused) return;
		const gate = this.#gate;
		this.#gate = undefined;
		gate.resolve();
		this.#notify(this.#listeners, false);
	}

	/** Subscribe to the gate engaging and releasing. Returns an unsubscribe function. */
	onChange(listener: AgentPauseListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Subscribe to the user pause alone; host holds do not notify. Returns an unsubscribe function. */
	onUserPauseChange(listener: AgentPauseListener): () => void {
		this.#userListeners.add(listener);
		return () => this.#userListeners.delete(listener);
	}

	/**
	 * Park until the gate is released. Resolves immediately when not paused.
	 * An abort on `signal` releases only this wait — the gate stays engaged —
	 * so a cancelled run unwinds while the rest of the process stays frozen.
	 */
	async waitUntilResumed(signal?: AbortSignal): Promise<void> {
		// Loop: resume() swaps the gate promise, so a pause re-engaged while a
		// waiter is between awaits must re-park instead of slipping through.
		while (this.#gate) {
			if (signal?.aborted) return;
			const gate = this.#gate.promise;
			if (!signal) {
				await gate;
				continue;
			}
			const abort = Promise.withResolvers<void>();
			const onAbort = () => abort.resolve();
			signal.addEventListener("abort", onAbort, { once: true });
			try {
				await Promise.race([gate, abort.promise]);
			} finally {
				signal.removeEventListener("abort", onAbort);
			}
		}
	}

	#notify(listeners: ReadonlySet<AgentPauseListener>, paused: boolean): void {
		for (const listener of listeners) {
			try {
				listener(paused);
			} catch {
				// Host UI listeners must never break the gate.
			}
		}
	}
}

/** The process-wide gate polled by the agent loop. */
export const agentPauseGate = new AgentPauseGate();
