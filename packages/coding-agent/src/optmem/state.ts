/** Per-session first-turn wake state for the OptMem backend. */
import { findPersistedRecall, persistRecall } from "../memory-backend/recall-entry";
import type { MemoryPromptPreparation } from "../memory-backend/types";
import type { AgentSession } from "../session/agent-session";
import type { OptmemConfig } from "./config";
import { wake } from "./store";

/** The store scope a persisted wake belongs to; a store move or backend switch recalls afresh. */
export function optmemRecallScope(dir: string): string {
	return JSON.stringify(["optmem", dir]);
}

export class OptmemSessionState {
	#generation = 0;
	hasWoken = false;
	wakeSnippet: string | undefined;

	constructor(
		readonly session: AgentSession,
		readonly config: OptmemConfig,
	) {}

	/**
	 * Stage the first prompt's wake. A resumed session resends the recall it was
	 * given instead of waking from a store that has changed since, so the system
	 * prompt (and the provider cache built on it) stays stable.
	 */
	async beforeAgentStartPrompt(
		promptText: string,
		signal?: AbortSignal,
	): Promise<MemoryPromptPreparation | undefined> {
		if (!this.config.autoWake || this.hasWoken) return undefined;
		if (!promptText.trim()) return undefined;
		const generation = ++this.#generation;
		const scope = optmemRecallScope(this.config.dir);
		const persisted = findPersistedRecall(this.session.sessionManager, scope);
		if (persisted !== undefined) {
			return {
				context: persisted.text || undefined,
				commit: () => this.#commit(generation, persisted.text, scope, false),
			};
		}
		const result = wake(this.config);
		if (signal?.aborted) return undefined;
		return {
			context: result.text,
			commit: () => this.#commit(generation, result.text, scope, true),
		};
	}

	#commit(generation: number, text: string, scope: string, persist: boolean): boolean {
		if (this.#generation !== generation) return false;
		this.hasWoken = true;
		if (text) this.wakeSnippet = text;
		if (persist) persistRecall(this.session.sessionManager, scope, { text, memories: [] });
		return true;
	}
}

let states = new WeakMap<AgentSession, OptmemSessionState>();

export function getOptmemSessionState(session: AgentSession | undefined): OptmemSessionState | undefined {
	return session ? states.get(session) : undefined;
}

/** Install a session's state, returning the state it replaced. */
export function setOptmemSessionState(
	session: AgentSession,
	state: OptmemSessionState | undefined,
): OptmemSessionState | undefined {
	const previous = states.get(session);
	if (state) states.set(session, state);
	else states.delete(session);
	return previous;
}

/** Tests only: drop every session binding. */
export function resetOptmemSessionStatesForTests(): void {
	states = new WeakMap<AgentSession, OptmemSessionState>();
}
