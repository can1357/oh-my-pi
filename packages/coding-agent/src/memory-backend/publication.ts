import { untilAborted } from "@oh-my-pi/pi-utils";

/**
 * @internal The session's branch records the snapshot its prompt was built from, so a resumed process reuses it
 * instead of rereading files another session may have changed.
 */
export const MEMORY_SNAPSHOT_ENTRY_TYPE = "memory-snapshot";

/** The canonical manager owns clear admission, including reads made before AgentSession exists. */
interface MemoryPublicationOwner {
	sessionManager: object;
}

/**
 * The session a memory clear withdraws published memory from, such as an `AgentSession`. `clearMemoryData` keys the
 * clear by its `sessionManager`, records an empty memory snapshot there through `appendCustomEntry`, and calls
 * `invalidatePublishedMemory()`, when present, so the session stops sending the memory it published.
 */
export interface MemoryClearSession extends MemoryPublicationOwner {
	sessionManager: { appendCustomEntry(type: string): unknown };
	invalidatePublishedMemory?(): void;
}

/**
 * The memory generation a read was made under; a later clear makes it stale. A host takes one with
 * {@link memoryPublicationStamp} when it reads memory for a prompt, and keeps it with that prompt.
 */
export interface MemoryPublicationStamp {
	readonly generation: number | undefined;
}

/**
 * @internal The memory prompt built for advisor sessions, with the generation it was read under and the
 * {@link memoryContentDigest} of the memory block the build embeds.
 */
export interface AdvisorMemoryBuild {
	prompt: string | undefined;
	stamp?: MemoryPublicationStamp;
	digest?: string;
}

/**
 * @internal The identity of the memory block a prompt embeds, kept with a persisted head: unlike a generation, it means
 * the same in every process, so a resume reuses a head only while the memory it embeds is the memory published now.
 */
export function memoryContentDigest(content: string | undefined): string {
	return Bun.hash(content ?? "").toString(36);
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

/** @internal Undefined excludes reads made while deletion can expose a partially cleared bank. */
export function memoryReadGeneration(session: MemoryPublicationOwner): number | undefined {
	const state = clearsByManager.get(session.sessionManager);
	return state && state.running > 0 ? undefined : (state?.started ?? 0);
}

/**
 * The stamp of a memory read made now, for the memory of `session.sessionManager`: take it when reading memory for a
 * prompt and keep it with that prompt. While a clear is deleting memory its generation is undefined, and such a stamp
 * is never current.
 */
export function memoryPublicationStamp(session: MemoryPublicationOwner): MemoryPublicationStamp {
	return { generation: memoryReadGeneration(session) };
}

/** @internal Whether `stamp` was taken under the current memory generation. */
export function isPublishedMemoryCurrent(
	session: MemoryPublicationOwner,
	stamp: MemoryPublicationStamp | undefined,
): boolean {
	return stamp?.generation !== undefined && stamp.generation === memoryReadGeneration(session);
}

/**
 * @internal Withdraws what the session published from its memory: bumps the memory generation, so reads in flight and
 * stamps already taken are stale, withdraws the session's published memory, and appends an empty snapshot that ends the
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
 * @internal Runs a backend's clear `work` inside the clear fence. The fence opens synchronously at the call, never
 * behind a session or registry queue, and closes when `work` settles.
 */
export async function runMemoryClear<T>(session: MemoryClearSession | undefined, work: () => Promise<T>): Promise<T> {
	const finishClear = beginMemoryClear(session);
	try {
		return await work();
	} finally {
		finishClear();
	}
}

/** @internal Wait outside mutation/transition scopes. A subsequent clear invalidates the one repair attempt. */
export async function waitForMemoryClears(session: MemoryPublicationOwner, signal?: AbortSignal): Promise<void> {
	const pending = clearsByManager.get(session.sessionManager)?.settled;
	if (pending) await untilAborted(signal, pending.promise);
	else signal?.throwIfAborted();
}

/**
 * @internal What every memory refusal says. The words are not its provenance: its producer records the refusal it
 * throws.
 */
export const MEMORY_PUBLICATION_REFUSAL =
	"Memory changed before this request could be sent. Retry after memory refresh succeeds.";

/**
 * @internal The value a memory refusal throws. Its class is no provenance either: an owner ends a refused request only
 * on the refusal its request's record holds, which the memory check writes before it throws this.
 */
export class MemoryPublicationError extends Error {
	constructor(message = MEMORY_PUBLICATION_REFUSAL, options?: ErrorOptions) {
		super(message, options);
		this.name = "MemoryPublicationError";
	}
}

/**
 * @internal A new memory refusal, recorded through `onRefusal` (the refused request's record,
 * `DispatchRefusalRecord.refuse`) before the caller throws it: the request's owner ends it on that record, never on the
 * error's type or text.
 */
export function refuseMemoryRequest(onRefusal: ((error: unknown) => void) | undefined): MemoryPublicationError {
	const refusal = new MemoryPublicationError();
	onRefusal?.(refusal);
	return refusal;
}
