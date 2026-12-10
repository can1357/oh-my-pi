import type { Agent } from "@oh-my-pi/pi-agent-core";

export interface RefusalGates {
	/** Runs before the refusal is recorded. */
	before?: () => Promise<void> | void;
	/** Runs between the refusal's record and its throw. */
	after?: () => Promise<void> | void;
}

/**
 * Refuses the first queued preparation, recorded before it is thrown; later preparations admit unchanged.
 * Supplying `gates`, even empty, yields before recording and throwing. Without gates the refusal is synchronous.
 */
export function refuseFirstPreparation(agent: Agent, refusal: unknown, gates?: RefusalGates): void {
	let preparations = 0;
	agent.prepareQueuedMessages = async (_messages, _signal, _queue, onRefusal) => {
		if (++preparations > 1) return undefined;
		if (gates) await gates.before?.();
		onRefusal?.(refusal);
		if (gates) await gates.after?.();
		throw refusal;
	};
}

/** A gate: `entered` resolves once `wait()` runs, which then blocks until `release()`. */
export function gate() {
	const entered = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	return {
		entered: entered.promise,
		wait: () => {
			entered.resolve();
			return released.promise;
		},
		release: () => released.resolve(),
	};
}
