/**
 * Tool-batch ordering for Cursor exec frames.
 *
 * Cursor dispatches every exec frame of a step without waiting for earlier
 * results, and the provider answers them concurrently. omp's agent loop runs a
 * file mutation alone: it waits for the calls issued before it, and the calls
 * issued after it wait for it. {@link CursorExecOrder} applies that rule to
 * exec frames in arrival order. A native StrReplace or Write spans two frames
 * under one call id — a read, then a write once the server applied the edit —
 * so it holds its place from the read until its write lands or the server
 * completes it; otherwise a call issued after it runs against the old file.
 *
 * @example
 * ```ts ignore
 * if (!(await order.enter(callId, effect))) return; // the run ended while waiting
 * try {
 * 	await runFrame();
 * } finally {
 * 	order.leave(callId);
 * }
 * ```
 */

import { effectWaitsFor, type ToolEffect } from "../../tool-effects";

interface OrderedCall {
	readonly effect: ToolEffect | undefined;
	readonly series: string | undefined;
	readonly done: Promise<void>;
	readonly release: () => void;
}

/** Orders one Cursor run's exec frames like a local tool batch. */
export class CursorExecOrder {
	readonly #calls = new Map<string, OrderedCall>();
	readonly #closed = Promise.withResolvers<false>();

	/**
	 * Takes the call's place behind every unfinished earlier call it waits for,
	 * and resolves once they are done. Must be called in frame arrival order. A
	 * call that already holds a place (a StrReplace's write frame) proceeds at
	 * once. A call of a `series` also waits for the earlier calls of that series.
	 * Resolves `false` when the run closes first.
	 */
	enter(callId: string, effect: ToolEffect | undefined, series?: string): Promise<boolean> {
		if (this.#calls.has(callId)) return Promise.resolve(true);
		const blockers: Promise<void>[] = [];
		if (effect !== undefined) {
			for (const call of this.#calls.values()) {
				if (call.effect === undefined) continue;
				if (effectWaitsFor(effect, call.effect) || (series !== undefined && call.series === series)) {
					blockers.push(call.done);
				}
			}
		}
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#calls.set(callId, { effect, series, done: promise, release: resolve });
		if (blockers.length === 0) return Promise.resolve(true);
		return Promise.race([Promise.all(blockers).then(() => true), this.#closed.promise]);
	}

	/**
	 * A wait for the calls issued before `callId`, those it may run beside included, for a check of it that must see
	 * everything the model did before it. `callId` must hold its place now; the wait stays usable once it gave that
	 * up (a job it left running) and never covers later calls.
	 *
	 * Each use settles once those still unfinished are done; `undefined` when none is. It rejects when the run
	 * closes first: whatever waited must then not run.
	 */
	earlierCalls(callId: string): () => Promise<void> | undefined {
		const earlier: [string, OrderedCall][] = [];
		for (const entry of this.#calls) {
			if (entry[0] === callId) break;
			if (entry[1].effect !== undefined) earlier.push(entry);
		}
		return () => {
			const unfinished = earlier.filter(([id, call]) => this.#calls.get(id) === call);
			if (unfinished.length === 0) return undefined;
			const closed = this.#closed.promise.then(() => {
				throw new Error("The Cursor run ended while this call waited for the calls before it; it did not run.");
			});
			return Promise.race([Promise.all(unfinished.map(([, call]) => call.done)).then(() => undefined), closed]);
		};
	}

	/** Gives up the call's place; calls waiting on it proceed. */
	leave(callId: string): void {
		const call = this.#calls.get(callId);
		if (!call) return;
		this.#calls.delete(callId);
		call.release();
	}

	/** Ends the run: every call still waiting resolves `false`. Call once no frame can arrive. */
	close(): void {
		this.#closed.resolve(false);
	}
}
