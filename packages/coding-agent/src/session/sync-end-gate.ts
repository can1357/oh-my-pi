/**
 * `advisor.syncEnd`: the session's one gate between the agent loop and every
 * session listener (TUI, collab host, RPC, print JSON, extensions, speech).
 *
 * While a hold could apply, an assistant message's events wait here from its
 * `message_start`. A tool-call block, or an end that is not a clean text-only
 * stop, replays them at once: the message is not a final reply. A clean final
 * reply also keeps its `turn_end` and stays unsaved until the advisor review
 * decides: {@link SyncEndGate.reveal} saves and replays it as if it had just
 * finished; {@link SyncEndGate.replace} saves it as a `replaced_draft` entry
 * and drops its events, so no listener ever sees the draft's text.
 */
import type { AgentEvent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";

/** What the working row says while a reply is held: written, reviewed, or rewritten. */
export type SyncEndPhase = "writing" | "reviewing" | "revising";

/** A gate change: the phase (undefined once the reply shows) and, on a rewrite, the replaced draft. */
export interface SyncEndUpdate {
	readonly phase: SyncEndPhase | undefined;
	readonly replacedDraft?: AssistantMessage;
}

/** A final reply waiting for its review. */
export interface SyncEndHeldReply {
	readonly message: AssistantMessage;
	/** When the reply finished: the `on` cap counts from here. */
	readonly endedAt: number;
}

/** Session capabilities the gate borrows. */
export interface SyncEndGateHost {
	/** Whether a final reply starting now could be held. */
	armed(): boolean;
	/** The session's transcript generation; a save never lands in a session that replaced it. */
	generation(): number;
	/** Deliver held events to every listener, in order, as if they had just happened. */
	replay(events: readonly AgentEvent[]): void;
	/** Save the reply as the normal assistant message. */
	persist(message: AssistantMessage, generation: number): void;
	/** Save the reply as a `replaced_draft` entry. */
	persistDraft(message: AssistantMessage, generation: number): void;
}

interface Held {
	readonly events: AgentEvent[];
	readonly generation: number;
	reply?: SyncEndHeldReply;
}

export class SyncEndGate {
	readonly #host: SyncEndGateHost;
	#held: Held | undefined;
	#phase: SyncEndPhase | undefined;
	/** The draft {@link replace} saved, while its rewrite runs. */
	#revisingDraft: AssistantMessage | undefined;
	readonly #listeners = new Set<(update: SyncEndUpdate) => void>();

	constructor(host: SyncEndGateHost) {
		this.#host = host;
	}

	/** The phase the working row shows; undefined when nothing is held. */
	get phase(): SyncEndPhase | undefined {
		return this.#phase;
	}

	/** The draft a rewrite is replacing now; undefined once the run ends. */
	get revisingDraft(): AssistantMessage | undefined {
		return this.#revisingDraft;
	}

	/** The ended final reply under review, if any. */
	get heldReply(): SyncEndHeldReply | undefined {
		return this.#held?.reply;
	}

	/** Whether anything is held: the reply streaming now, or the ended one under review. */
	get holding(): boolean {
		return this.#held !== undefined;
	}

	/** Whether `message` is held: a reply listeners have not seen. */
	holds(message: AssistantMessage): boolean {
		return this.#held?.reply?.message === message;
	}

	/**
	 * Route one agent event, synchronously, before anything derived from it runs.
	 * True holds the event. A release replays what was held before returning false,
	 * so the caller's event follows it in order.
	 */
	hold(event: AgentEvent): boolean {
		const held = this.#held;
		if (!held) {
			if (event.type !== "message_start" || event.message.role !== "assistant" || !this.#host.armed()) return false;
			this.#held = { events: [event], generation: this.#host.generation() };
			this.setPhase("writing");
			return true;
		}
		if (held.reply) {
			if (event.type !== "turn_end" || event.message !== held.reply.message) return false;
			held.events.push(event);
			return true;
		}
		if (event.type === "message_update" && event.message.role === "assistant") {
			if (event.assistantMessageEvent.type === "toolcall_start") {
				this.reveal();
				return false;
			}
			held.events.push(event);
			return true;
		}
		if (event.type === "message_end" && event.message.role === "assistant") {
			const message = event.message;
			if (message.stopReason !== "stop" || message.content.some(block => block.type === "toolCall")) {
				this.reveal();
				return false;
			}
			held.events.push(event);
			held.reply = { message, endedAt: Date.now() };
			return true;
		}
		return false;
	}

	/** Show what is held as written: an ended reply is saved first. */
	reveal(): void {
		const held = this.#held;
		if (!held) return;
		this.#held = undefined;
		if (held.reply) this.#host.persist(held.reply.message, held.generation);
		this.setPhase(undefined);
		this.#host.replay(held.events);
	}

	/** The review asked for a rewrite: save the held reply as a replaced draft and drop its events. */
	replace(): void {
		const reply = this.#held?.reply;
		const generation = this.#held?.generation;
		if (!reply || generation === undefined) return;
		this.#held = undefined;
		this.#host.persistDraft(reply.message, generation);
		this.#phase = "revising";
		this.#revisingDraft = reply.message;
		this.#notify({ phase: "revising", replacedDraft: reply.message });
	}

	/** The run ended: anything still held shows as written, and the working row takes its default back. */
	end(): void {
		this.reveal();
		this.setPhase(undefined);
	}

	setPhase(phase: SyncEndPhase | undefined): void {
		if (phase !== "revising") this.#revisingDraft = undefined;
		if (phase === this.#phase) return;
		this.#phase = phase;
		this.#notify({ phase });
	}

	/** Follow gate changes (the TUI working row); returns the unsubscribe. */
	subscribe(listener: (update: SyncEndUpdate) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	#notify(update: SyncEndUpdate): void {
		for (const listener of this.#listeners) {
			try {
				listener(update);
			} catch (error) {
				logger.warn("sync-end listener threw", { error: String(error) });
			}
		}
	}
}
