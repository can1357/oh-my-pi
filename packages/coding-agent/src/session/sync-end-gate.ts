/**
 * `advisor.syncEnd`: the session's one gate between the agent loop and every
 * session listener (TUI, collab host, RPC, print JSON, extensions, speech).
 *
 * While a hold could apply, an assistant message's events wait here from its
 * `message_start`. A tool-call block, or an end that is not a clean text-only
 * stop, replays them at once: the message is not a final reply. A clean final
 * reply also keeps its `turn_end` and stays unsaved until the advisor review
 * finished; {@link SyncEndGate.replace} saves it as a `replaced_draft` entry
 * and keeps its events back while the rewrite runs. A rewrite that ends
 * complete leaves the draft unseen; a run that ends, or user input that starts,
 * without one replays the draft as written, so the user always gets a reply.
 *
 * The loop's events carry copies of one message (`message_end` a snapshot,
 * `turn_end` and `agent_end` the loop's own object), so a held or replaced
 * reply is matched by its persistence key, never by reference.
 */
import type { AgentEvent, AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import { isUserAuthoredMessage } from "./messages";
import { sessionMessagePersistenceKey } from "./turn-persistence";

/** What the working row says while a reply is held: written, reviewed, or rewritten. */
export type SyncEndPhase = "writing" | "reviewing" | "revising";

/**
 * A gate change: the phase (undefined once the reply shows) and, on a rewrite, the replaced draft.
 * A rewrite that never completed ends its phase, then replays the draft's own events: they show it
 * as written.
 */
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
	/** The session's transcript identity: a held reply never lands in, or shows on, a transcript that replaced its own. */
	generation(): number;
	/** Deliver one held event to every listener, in order, as if it had just happened. */
	deliver(event: AgentEvent): void;
	/** Queue a persistence commit for `message` in emission order. */
	queuePersist(message: AssistantMessage, commit: () => void): Promise<void>;
	/** Save the reply as the normal assistant message. */
	persist(message: AssistantMessage): void;
	/** Save the reply as a `replaced_draft` entry. */
	persistDraft(message: AssistantMessage): void;
}

/**
 * A reply that stands on its own: a clean stop with text and no tool call. A rewrite
 * replaces its draft only once one exists; transcripts fold a draft only before one.
 */
export function isCompleteReply(message: AssistantMessage): boolean {
	if (message.stopReason !== "stop") return false;
	let text = false;
	for (const block of message.content) {
		if (block.type === "toolCall") return false;
		if (block.type === "text" && block.text.trim().length > 0) text = true;
	}
	return text;
}

interface Held {
	readonly events: AgentEvent[];
	readonly generation: number;
	reply?: SyncEndHeldReply;
}

/** A draft {@link SyncEndGate.replace} saved, while its rewrite runs. */
interface Revising {
	readonly draft: AssistantMessage;
	readonly key: string | undefined;
	/** The draft's events, replayed if the run ends without a complete rewrite. */
	readonly events: AgentEvent[];
	readonly generation: number;
	/** A complete rewrite ended: the draft stays unseen. */
	rewritten: boolean;
}

/** Whether `message` is (a copy of) `reply`. */
function sameReply(message: AgentMessage, reply: AssistantMessage, key: string | undefined): boolean {
	return message === reply || (key !== undefined && sessionMessagePersistenceKey(message) === key);
}

export class SyncEndGate {
	readonly #host: SyncEndGateHost;
	#held: Held | undefined;
	#revising: Revising | undefined;
	/** Keys of drafts replaced in the open run: run and loop ends list them for no listener. */
	readonly #replacedKeys = new Set<string>();
	#phase: SyncEndPhase | undefined;
	readonly #listeners = new Set<(update: SyncEndUpdate) => void>();

	constructor(host: SyncEndGateHost) {
		this.#host = host;
	}

	/** The phase the working row shows; undefined when nothing is held. */
	get phase(): SyncEndPhase | undefined {
		return this.#phase;
	}

	/** The draft a rewrite is replacing now; undefined once the rewrite completes or the run ends. */
	get revisingDraft(): AssistantMessage | undefined {
		return this.#revising?.draft;
	}

	/** The ended final reply under review, if any. */
	get heldReply(): SyncEndHeldReply | undefined {
		return this.#held?.reply;
	}

	/** Whether anything is held: the reply streaming now, or the ended one under review. */
	get holding(): boolean {
		return this.#held !== undefined;
	}

	/** Whether `message` (or a copy of it) is held: a reply listeners have not seen. */
	holds(message: AgentMessage): boolean {
		const reply = this.#held?.reply?.message;
		return reply !== undefined && sameReply(message, reply, sessionMessagePersistenceKey(reply));
	}

	/**
	 * `messages` as listeners have seen them: without a reply still held for review.
	 * A replaced draft stays: it is model context, folded only in transcripts.
	 */
	visibleMessages(messages: AgentMessage[]): AgentMessage[] {
		const held = this.#held?.reply?.message;
		return held ? messages.filter(message => message !== held) : messages;
	}

	/** Most recent visible assistant message, stepping past a held reply listeners have not seen. */
	visibleLastAssistant(
		last: AssistantMessage | undefined,
		messages: readonly AgentMessage[],
	): AssistantMessage | undefined {
		if (!last || !this.holds(last)) return last;
		return messages.findLast(
			(message): message is AssistantMessage => message.role === "assistant" && message !== last,
		);
	}

	/**
	 * Route one agent event on arrival: a loop end shows anything still held first,
	 * then returns whether this event itself is held back from listeners and persistence.
	 */
	interceptEvent(event: AgentEvent): boolean {
		if (event.type === "agent_end") this.end();
		return this.hold(event);
	}

	/** End the run and return the `agent_end` event with replaced drafts omitted from its messages. */
	finishRunEvent<T extends { messages: AgentMessage[] }>(event: T): T {
		const shown = this.endRun(event.messages);
		return shown === event.messages ? event : { ...event, messages: shown };
	}

	/**
	 * Route one agent event, synchronously, before anything derived from it runs.
	 * True holds the event. A release replays what was held before returning false,
	 * so the caller's event follows it in order.
	 */
	hold(event: AgentEvent): boolean {
		const revising = this.#revising;
		if (revising) {
			// The replaced draft's own turn end stays with its events: no listener gets a turn without its message.
			if (event.type === "turn_end" && sameReply(event.message, revising.draft, revising.key)) {
				revising.events.push(event);
				return true;
			}
			if (event.type === "message_end" && event.message.role === "assistant" && isCompleteReply(event.message)) {
				revising.rewritten = true;
			}
			// Input the user wrote ends the rewrite: what follows answers it, not the draft's request.
			if (event.type === "message_start" && isUserAuthoredMessage(event.message)) this.#endRevision();
		}
		const held = this.#held;
		if (!held) {
			if (event.type !== "message_start" || event.message.role !== "assistant" || !this.#host.armed()) return false;
			this.#held = { events: [event], generation: this.#host.generation() };
			this.setPhase("writing");
			return true;
		}
		if (held.reply) {
			const reply = held.reply.message;
			if (event.type !== "turn_end" || !sameReply(event.message, reply, sessionMessagePersistenceKey(reply))) {
				return false;
			}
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

	/**
	 * Show what is held as written: an ended reply is saved first. A hold from a transcript the
	 * session has since replaced is dropped: it belongs to no conversation listeners now show.
	 */
	reveal(): void {
		const held = this.#held;
		if (!held) return;
		this.#held = undefined;
		this.setPhase(this.#revising ? "revising" : undefined);
		if (held.generation !== this.#host.generation()) return;
		if (held.reply) {
			const message = held.reply.message;
			this.#commitPersist(message, held.generation, () => this.#host.persist(message), "held reply");
		}
		for (const event of held.events) this.#host.deliver(event);
	}

	/**
	 * The review asked for a rewrite: save the held reply as a replaced draft, ahead of the
	 * rewrite request, and keep its events back until the rewrite completes or the run ends.
	 */
	replace(): void {
		const held = this.#held;
		const reply = held?.reply;
		if (!held || !reply) return;
		this.#held = undefined;
		const key = sessionMessagePersistenceKey(reply.message);
		const draft = reply.message;
		this.#commitPersist(draft, held.generation, () => this.#host.persistDraft(draft), "replaced draft");
		this.#revising = {
			draft: reply.message,
			key,
			events: held.events,
			generation: held.generation,
			rewritten: false,
		};
		if (key !== undefined) this.#replacedKeys.add(key);
		this.#phase = "revising";
		this.#notify({ phase: "revising", replacedDraft: reply.message });
	}

	/** A model loop ended: anything still held shows as written; a completed rewrite ends its phase. */
	end(): void {
		this.reveal();
		if (this.#revising?.rewritten) this.#revising = undefined;
		this.setPhase(this.#revising ? "revising" : undefined);
	}

	/**
	 * The run ended. A rewrite that never completed (an interrupt, a provider error, a request
	 * that never ran) leaves the draft it replaced as the reply: it shows as written, before the
	 * run's end. Returns the run end's `messages` without the drafts that stay replaced.
	 */
	endRun(messages: AgentMessage[]): AgentMessage[] {
		this.end();
		this.#endRevision();
		const shown = this.shown(messages);
		this.#replacedKeys.clear();
		return shown;
	}

	/**
	 * The rewrite is over: its run ended, or user input started. A draft no complete rewrite
	 * replaced shows as written, once, where it stood: its own events replay right away.
	 */
	#endRevision(): void {
		const revising = this.#revising;
		if (!revising) return;
		this.#revising = undefined;
		this.setPhase(this.#held ? this.#phase : undefined);
		if (revising.rewritten) return;
		if (revising.key !== undefined) this.#replacedKeys.delete(revising.key);
		if (revising.generation === this.#host.generation()) {
			for (const event of revising.events) this.#host.deliver(event);
		}
	}

	/** `messages` as listeners see them: without a draft replaced in this run. */
	shown(messages: AgentMessage[]): AgentMessage[] {
		if (this.#replacedKeys.size === 0) return messages;
		return messages.filter(message => {
			const key = sessionMessagePersistenceKey(message);
			return key === undefined || !this.#replacedKeys.has(key);
		});
	}

	/**
	 * The session stops hearing the loop (a session transition, `/compact`, disposal): no end
	 * reaches the gate any more. The streaming reply and a running rewrite are dropped (the
	 * transcript a transition rebuilds shows the saved draft as the reply). An ended reply stays
	 * held: the abort that follows every detach shows it ({@link end}) before the transcript changes.
	 */
	detach(): void {
		if (this.#held && !this.#held.reply) this.#held = undefined;
		this.#revising = undefined;
		this.#replacedKeys.clear();
		if (!this.#held) this.setPhase(undefined);
	}

	setPhase(phase: SyncEndPhase | undefined): void {
		if (phase === this.#phase) return;
		this.#phase = phase;
		this.#notify({ phase });
	}

	/** Follow gate changes (the TUI working row); returns the unsubscribe. */
	subscribe(listener: (update: SyncEndUpdate) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	#commitPersist(message: AssistantMessage, generation: number, commit: () => void, label: string): void {
		this.#host
			.queuePersist(message, () => {
				// Never write into a transcript that replaced this one.
				if (this.#host.generation() === generation) commit();
			})
			.catch(err => logger.warn(`${label} persistence failed`, { err: String(err) }));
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
