import { untilAborted } from "@oh-my-pi/pi-utils";

// The session's branch records the snapshot its prompt was built from, so a resumed
// process reuses it instead of rereading files another session may have changed.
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

/**
 * Withdraws what the session published from its memory: bumps the memory generation, so reads in flight and stamps
 * already taken are stale, withdraws the session's published memory, and appends an empty snapshot that ends the
 * recorded one on the selected branch, so a reopen rereads the files.
 */
export function withdrawPublishedMemory(session: MemoryClearSession): void {
	clearState(session).started++;
	session.invalidatePublishedMemory?.();
	session.sessionManager.appendCustomEntry(MEMORY_SNAPSHOT_ENTRY_TYPE);
}

/** Opens the clear fence: memory reads stay stale, and repairs wait, until the returned finish runs. */
function beginMemoryClear(session: MemoryClearSession | undefined): () => void {
	if (!session) return () => {};
	const state = clearState(session);
	if (state.running++ === 0) state.settled = Promise.withResolvers<void>();
	const finishClear = () => {
		if (--state.running === 0) {
			state.settled?.resolve();
			state.settled = undefined;
		}
	};
	try {
		withdrawPublishedMemory(session);
	} catch (error) {
		finishClear();
		throw error;
	}
	return finishClear;
}

/**
 * Runs a backend's clear `work` inside the clear fence. The fence opens synchronously at the call, never behind a
 * session or registry queue, and closes when `work` settles.
 */
export async function runMemoryClear<T>(session: MemoryClearSession | undefined, work: () => Promise<T>): Promise<T> {
	const finishClear = beginMemoryClear(session);
	try {
		return await work();
	} finally {
		finishClear();
	}
}

/** Wait outside mutation/transition scopes. A subsequent clear invalidates the one repair attempt. */
export async function waitForMemoryClears(session: MemoryPublicationOwner, signal?: AbortSignal): Promise<void> {
	const pending = clearsByManager.get(session.sessionManager)?.settled;
	if (pending) await untilAborted(signal, pending.promise);
	else signal?.throwIfAborted();
}

/** What every memory refusal says; an agent run records a thrown refusal as its turn's `errorMessage`. */
export const MEMORY_PUBLICATION_REFUSAL =
	"Memory changed before this request could be sent. Retry after memory refresh succeeds.";

export class MemoryPublicationError extends Error {
	constructor(message = MEMORY_PUBLICATION_REFUSAL, options?: ErrorOptions) {
		super(message, options);
		this.name = "MemoryPublicationError";
	}
}

/**
 * Whether `failure` is a memory refusal: a {@link MemoryPublicationError}, itself or as a wrapper's cause, or a turn
 * error message recording one. The refused request sent nothing, and no other attempt, model or compaction method can
 * send it while memory is stale, so no retry or fallback acts on it.
 */
export function isMemoryPublicationRefusal(failure: unknown): boolean {
	if (failure instanceof MemoryPublicationError) return true;
	if (failure instanceof Error) {
		const seen = new Set<Error>();
		for (let link = failure.cause; link instanceof Error && !seen.has(link); link = link.cause) {
			if (link instanceof MemoryPublicationError) return true;
			seen.add(link);
		}
		return false;
	}
	return (
		typeof failure === "object" &&
		failure !== null &&
		"errorMessage" in failure &&
		failure.errorMessage === MEMORY_PUBLICATION_REFUSAL
	);
}
