/**
 * Fake session state for RPC settlement tests whose settle waits keep AgentSession's contract:
 * `waitForAdmittedSubmissions()` resolves once `hasAdmittedSubmission` is false, `waitForStreamEnd()`
 * once `isStreaming` is false or the session is disposed, `waitForRunEnd()` once `isRunActive` is
 * false or the session is disposed, `waitForSessionTransition()` once `isSessionTransitioning` is false
 * (the transition scope ended; a dispose that starts meanwhile does not end it), and `waitForQueueDrain()`
 * once `queuedMessageCount` is 0 or the session is disposed — at once when already satisfied and never
 * while held.
 */

/** A session flag that one of AgentSession's settle waits watches. */
export type SettleFlag = "hasAdmittedSubmission" | "isStreaming" | "isRunActive" | "isSessionTransitioning";

/**
 * Flags whose waits also end on dispose. Not `isSessionTransitioning`: its wait resolves when the
 * transition scope ends, not because dispose starts.
 */
const RELEASED_ON_DISPOSE: readonly SettleFlag[] = ["isStreaming", "isRunActive"];

/**
 * The settle inputs and their waiters: clearing a flag or draining the queue resolves every pending
 * wait for it, and marking the session disposed releases stream, run-end and queue-drain waits.
 */
export function settleFlags() {
	const flags: Record<SettleFlag, boolean> = {
		hasAdmittedSubmission: false,
		isStreaming: false,
		isRunActive: false,
		isSessionTransitioning: false,
	};
	const cleared: Partial<Record<SettleFlag, PromiseWithResolvers<void>>> = {};
	let queuedMessageCount = 0;
	let queueDrained: PromiseWithResolvers<void> | undefined;
	let disposed = false;

	const release = (flag: SettleFlag): void => {
		cleared[flag]?.resolve();
		delete cleared[flag];
	};
	const releaseQueue = (): void => {
		queueDrained?.resolve();
		queueDrained = undefined;
	};

	return {
		get(flag: SettleFlag): boolean {
			return flags[flag];
		},
		set(flag: SettleFlag, value: boolean): void {
			flags[flag] = value;
			if (!value) release(flag);
		},
		get queuedMessageCount(): number {
			return queuedMessageCount;
		},
		set queuedMessageCount(value: number) {
			queuedMessageCount = value;
			if (value === 0) releaseQueue();
		},
		get isDisposed(): boolean {
			return disposed;
		},
		set isDisposed(value: boolean) {
			disposed = value;
			if (!value) return;
			for (const flag of RELEASED_ON_DISPOSE) release(flag);
			releaseQueue();
		},
		/** Resolves once `flag` is false (or on dispose for the flags AgentSession releases then): at once when already satisfied. */
		whenCleared(flag: SettleFlag): Promise<void> {
			if (!flags[flag] || (disposed && RELEASED_ON_DISPOSE.includes(flag))) return Promise.resolve();
			const waiter = (cleared[flag] ??= Promise.withResolvers<void>());
			return waiter.promise;
		},
		/** Resolves once `queuedMessageCount` is 0 or the session is disposed: at once when already satisfied. */
		whenQueueDrained(): Promise<void> {
			if (queuedMessageCount === 0 || disposed) return Promise.resolve();
			queueDrained ??= Promise.withResolvers<void>();
			return queueDrained.promise;
		},
	};
}

/** A fake session the settle predicate reads, with AgentSession's settle waits; the test drives its state. */
export function fakeSettleSession() {
	const flags = settleFlags();
	return {
		get isRunActive(): boolean {
			return flags.get("isRunActive");
		},
		set isRunActive(value: boolean) {
			flags.set("isRunActive", value);
		},
		get isDisposed(): boolean {
			return flags.isDisposed;
		},
		set isDisposed(value: boolean) {
			flags.isDisposed = value;
		},
		get queuedMessageCount(): number {
			return flags.queuedMessageCount;
		},
		set queuedMessageCount(value: number) {
			flags.queuedMessageCount = value;
		},
		get hasAdmittedSubmission(): boolean {
			return flags.get("hasAdmittedSubmission");
		},
		set hasAdmittedSubmission(value: boolean) {
			flags.set("hasAdmittedSubmission", value);
		},
		get isStreaming(): boolean {
			return flags.get("isStreaming");
		},
		set isStreaming(value: boolean) {
			flags.set("isStreaming", value);
		},
		get isSessionTransitioning(): boolean {
			return flags.get("isSessionTransitioning");
		},
		set isSessionTransitioning(value: boolean) {
			flags.set("isSessionTransitioning", value);
		},
		waitForAdmittedSubmissions: () => flags.whenCleared("hasAdmittedSubmission"),
		waitForStreamEnd: () => flags.whenCleared("isStreaming"),
		waitForRunEnd: () => flags.whenCleared("isRunActive"),
		waitForSessionTransition: () => flags.whenCleared("isSessionTransitioning"),
		waitForQueueDrain: () => flags.whenQueueDrained(),
	};
}
