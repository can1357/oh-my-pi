import { untilAborted } from "@oh-my-pi/pi-utils";

export const MEMORY_CLEAR_ENTRY_TYPE = "memory-clear";
export const MEMORY_SNAPSHOT_ENTRY_TYPE = "memory-snapshot";

/** The canonical manager owns clear admission, including reads made before AgentSession exists. */
export interface MemoryPublicationOwner {
	sessionManager: object;
}

export interface MemoryClearSession extends MemoryPublicationOwner {
	sessionManager: { appendCustomEntry(type: string): unknown };
	invalidatePublishedMemory?(): void;
}

export interface MemoryPublicationStamp {
	readonly generation: number | undefined;
}

export interface AdvisorMemoryBuild {
	prompt: string | undefined;
	stamp?: MemoryPublicationStamp;
}

interface MemoryClearState {
	started: number;
	running: number;
	settled: { promise: Promise<void>; resolve(): void } | undefined;
}

const clearsByManager = new WeakMap<object, MemoryClearState>();

function clearState(session: MemoryPublicationOwner): MemoryClearState {
	let state = clearsByManager.get(session.sessionManager);
	if (!state) {
		state = { started: 0, running: 0, settled: undefined };
		clearsByManager.set(session.sessionManager, state);
	}
	return state;
}

export function memoryClearsStarted(session: MemoryPublicationOwner): number {
	return clearsByManager.get(session.sessionManager)?.started ?? 0;
}

/** Undefined excludes reads made while deletion can expose a partially cleared bank. */
export function memoryReadGeneration(session: MemoryPublicationOwner): number | undefined {
	const state = clearsByManager.get(session.sessionManager);
	return state && state.running > 0 ? undefined : (state?.started ?? 0);
}

export function memoryPublicationStamp(session: MemoryPublicationOwner): MemoryPublicationStamp {
	return { generation: memoryReadGeneration(session) };
}

export function isPublishedMemoryCurrent(
	session: MemoryPublicationOwner,
	stamp: MemoryPublicationStamp | undefined,
): boolean {
	return stamp?.generation !== undefined && stamp.generation === memoryReadGeneration(session);
}

/** A standalone invalidation fences in-flight reads without claiming deletion is running. */
export function invalidateMemoryPublication(session: MemoryPublicationOwner): void {
	clearState(session).started++;
}

/** Called synchronously at the backend's entry, never behind a session or registry queue. */
export function beginMemoryClear(session: MemoryClearSession | undefined): () => void {
	if (!session) return () => {};
	const state = clearState(session);
	state.started++;
	if (state.running++ === 0) state.settled = Promise.withResolvers<void>();
	const finishClear = () => {
		if (--state.running === 0) {
			state.settled?.resolve();
			state.settled = undefined;
		}
	};
	try {
		session.invalidatePublishedMemory?.();
		// A clear on the selected branch must survive reopen, even before a prompt can be rebuilt.
		session.sessionManager.appendCustomEntry(MEMORY_SNAPSHOT_ENTRY_TYPE);
		session.sessionManager.appendCustomEntry(MEMORY_CLEAR_ENTRY_TYPE);
	} catch (error) {
		finishClear();
		throw error;
	}
	return finishClear;
}

/** Wait outside mutation/transition scopes. A subsequent clear invalidates the one repair attempt. */
export async function waitForMemoryClears(session: MemoryPublicationOwner, signal?: AbortSignal): Promise<void> {
	const pending = clearsByManager.get(session.sessionManager)?.settled;
	if (pending) await untilAborted(signal, pending.promise);
	else signal?.throwIfAborted();
}

export class MemoryPublicationError extends Error {
	constructor(
		message = "Memory changed before this request could be sent. Retry after memory refresh succeeds.",
		options?: ErrorOptions,
	) {
		super(message, options);
		this.name = "MemoryPublicationError";
	}
}
