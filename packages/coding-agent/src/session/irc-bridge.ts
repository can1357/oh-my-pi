import type { Agent, AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isRecord, prompt } from "@oh-my-pi/pi-utils";
import { type IrcMessage } from "../irc/irc-types";
import parentIrcSteerTemplate from "../prompts/steering/parent-irc.md" with { type: "text" };
import ircIncomingTemplate from "../prompts/system/irc-incoming.md" with { type: "text" };
import { AgentRegistry, MAIN_AGENT_ID } from "../registry/agent-registry";
import type { AgentSessionEvent } from "./agent-session-events";
import { escapeHarnessTags } from "./harness-tags";
import type { CustomMessage } from "./messages";
import { restoreHeldAt } from "./refusal-hold";
import type { SessionManager } from "./session-manager";

/** @internal Capabilities the IRC bridge borrows from its owning session; only AgentSession implements it. */
export interface IrcBridgeHost {
	agent: Agent;
	sessionManager: SessionManager;
	isDisposed(): boolean;
	isStreaming(): boolean;
	planModeEnabled(): boolean;
	emitSessionEvent(event: AgentSessionEvent): Promise<void>;
	wakeForIrc(records: AgentMessage[]): void;
}

/** Every queued IRC record, by queue: what a session transition clears and a rollback restores. */
interface PendingIrc {
	interrupts: AgentMessage[];
	asides: AgentMessage[];
	deferredWakes: AgentMessage[];
	idleWakes: AgentMessage[];
	held: HeldIrcRecord[];
}

/** A drained record a refusal held when its request was refused before it was accepted ({@link IrcBridge.returnDrained}). */
interface HeldIrcRecord {
	readonly record: AgentMessage;
	readonly queue: "interrupt" | "aside";
	readonly heldUnder: number;
}

/** Owns incoming IRC queues and the session's non-interrupting aside queue. */
export class IrcBridge {
	/** Tracks parent IRC steers by object identity without trusting prompt text or publication on receipt. */
	readonly #parentSteers = new WeakSet<AgentMessage>();
	/** A subagent's records from anyone but its parent: answered in their own turn, never by
	 *  extending a finished one (whose text is the subagent's result). */
	readonly #peerMessages = new WeakSet<AgentMessage>();
	/** Queued peer broadcast legs and progress notes: they ask nothing of the recipient, so
	 *  they inject at the next step boundary like any record but never cut a `wait` short.
	 *  A broadcast leg from the recipient's ancestor does interrupt and is not kept here. */
	readonly #quietRecords = new WeakSet<AgentMessage>();
	/**
	 * @internal The session's queued input that carries authority after a refused run, recorded where it is queued. An
	 * IRC message is outside input and carries it; the session records the rest.
	 */
	readonly authorizedInput = new WeakSet<AgentMessage>();

	readonly #host: IrcBridgeHost;
	#interrupts: AgentMessage[] = [];
	#asides: AgentMessage[] = [];
	/** The queue each drained record came from, so one whose request was not accepted goes back to it. */
	readonly #drainedFrom = new WeakMap<AgentMessage, "interrupt" | "aside">();
	/** Drained records a refusal held: out of every queue until an explicit request carries them ({@link takeHeld}). */
	#held: HeldIrcRecord[] = [];
	/** Wake-intended records parked while a pooled yield contract owns the worker or a
	 *  driven run holds wakes (`AgentSession.holdIrcWakes`). Turns must not flush these
	 *  (no observer would reply to the sender); they resume into a monitored wake once
	 *  the contract clears or the hold is released. */
	#deferredWakes: AgentMessage[] = [];
	/** Wake records waiting out the session's idle delivery window, after which they start a turn
	 *  together with whatever else was delivered meanwhile. Invisible to turn injection, as
	 *  {@link #deferredWakes} are. */
	#idleWakes: AgentMessage[] = [];
	/** In-flight wake-turn relays owed to peers. */
	readonly #pendingReplies = new Set<Promise<void>>();

	constructor(host: IrcBridgeHost) {
		this.#host = host;
	}

	/** Identifies a consumed user-role steer as an actual parent IRC request, not another agent-authored steer. */
	isParentSteer(message: AgentMessage): boolean {
		return this.#parentSteers.has(message);
	}

	/** Whether `record` came to a subagent from anyone but its parent, or as a broadcast leg. */
	isPeerMessage(record: AgentMessage): boolean {
		return this.#peerMessages.has(record);
	}

	/** Whether an incoming message can interrupt a wait: anything queued but a peer
	 *  broadcast or progress note. */
	hasInterrupts(): boolean {
		return this.#interrupts.some(record => !this.#quietRecords.has(record));
	}

	/** Whether an aside is ready for step-boundary injection (not a parked wake). */
	hasAsides(): boolean {
		return this.#asides.length > 0;
	}

	/**
	 * Whether a queued record wakes a turn once the session idles. Parked deferred wakes do
	 * not: they wait for a turn of their own after the driven run or pooled contract that
	 * parked them.
	 */
	hasWakeable(): boolean {
		return this.#interrupts.length > 0 || this.#asides.length > 0 || this.#idleWakes.length > 0;
	}

	/** Whether any undelivered IRC record remains queued. */
	hasPending(): boolean {
		return this.hasWakeable() || this.#deferredWakes.length > 0;
	}

	/** Whether an IRC message from `from` is still queued for a turn yet to run. */
	hasQueuedFrom(from: string): boolean {
		return [this.#interrupts, this.#asides, this.#deferredWakes, this.#idleWakes, this.#heldRecords()].some(queue =>
			queue.some(
				record =>
					record.role === "custom" &&
					record.customType === "irc:incoming" &&
					isRecord(record.details) &&
					record.details.from === from,
			),
		);
	}

	/** Distinct senders with an IRC message still queued for a turn yet to run (see {@link hasQueuedFrom}). */
	queuedSenders(): string[] {
		const senders = new Set<string>();
		for (const queue of [this.#interrupts, this.#asides, this.#deferredWakes, this.#idleWakes, this.#heldRecords()]) {
			for (const record of queue) {
				if (record.role !== "custom" || record.customType !== "irc:incoming" || !isRecord(record.details)) continue;
				const from = record.details.from;
				if (typeof from === "string") senders.add(from);
			}
		}
		return [...senders];
	}

	/** Waits until every in-flight wake-turn relay has settled. */
	async waitForReplies(): Promise<void> {
		while (this.#pendingReplies.size > 0) {
			await Promise.all(this.#pendingReplies);
		}
	}

	/** Registers a reply obligation that {@link waitForReplies} must outlast. */
	trackReply(pending: Promise<void>): void {
		this.#pendingReplies.add(pending);
		void pending.finally(() => this.#pendingReplies.delete(pending));
	}

	/** Takes queued IRC records in interrupt-before-aside order; `keepPeerMessages` leaves a
	 *  subagent's non-parent messages queued for their own wake turn. */
	drainPending(options?: { keepPeerMessages?: boolean }): AgentMessage[] {
		const isPeer = (record: AgentMessage) => this.isPeerMessage(record);
		const taken = (queue: AgentMessage[]) =>
			options?.keepPeerMessages ? queue.filter(record => !isPeer(record)) : queue;
		const interrupts = taken(this.#interrupts);
		const asides = taken(this.#asides);
		for (const record of interrupts) this.#drainedFrom.set(record, "interrupt");
		for (const record of asides) this.#drainedFrom.set(record, "aside");
		this.#interrupts = options?.keepPeerMessages ? this.#interrupts.filter(isPeer) : [];
		this.#asides = options?.keepPeerMessages ? this.#asides.filter(isPeer) : [];
		return [...interrupts, ...asides];
	}

	/**
	 * @internal Puts back drained records ({@link drainPending}) whose request was refused or aborted before it was
	 * accepted, as the same records, ahead of what queued since. Aborted, each goes back to the queue it came from; a
	 * refusal holds them under `heldUnder` instead, until an explicit request carries them ({@link takeHeld}).
	 */
	returnDrained(records: readonly AgentMessage[], heldUnder?: number): void {
		const queueOf = (record: AgentMessage) => this.#drainedFrom.get(record) ?? "aside";
		if (heldUnder !== undefined) {
			this.#held = [...records.map(record => ({ record, queue: queueOf(record), heldUnder })), ...this.#held];
			return;
		}
		this.#interrupts = [...records.filter(record => queueOf(record) === "interrupt"), ...this.#interrupts];
		this.#asides = [...records.filter(record => queueOf(record) === "aside"), ...this.#asides];
	}

	/**
	 * @internal Takes the held records ({@link returnDrained}) refusals up to `generation` hold, in order, for the request
	 * about to carry an explicit item stamped at `generation`; `restore` holds one again where it was.
	 */
	takeHeld(generation: number): Array<{ record: AgentMessage; restore(): void }> {
		const before = this.#held;
		const taken = before.filter(held => held.heldUnder <= generation);
		if (taken.length === 0) return [];
		this.#held = before.filter(held => held.heldUnder > generation);
		return taken.map(held => ({
			record: held.record,
			restore: () => {
				this.#held = restoreHeldAt(this.#held, before, held);
			},
		}));
	}

	#heldRecords(): AgentMessage[] {
		return this.#held.map(held => held.record);
	}

	/** Snapshots and discards every queued IRC record — used when a session-boundary transition
	 *  (new/switch) begins, since an aborted turn skips its final aside poll and would otherwise
	 *  leak the outgoing transcript's extension/peer content into the next session via the first
	 *  ordinary prompt's `flushPending()`. Deferred wakes ride along: without them a later
	 *  contract clear could wake the new transcript with a peer message belonging to the
	 *  previous session; idle wakes likewise. Pass the snapshot to `restorePending` to undo
	 *  the clear if the transition is rolled back. */
	clearPending(): PendingIrc {
		const snapshot = {
			interrupts: this.#interrupts,
			asides: this.#asides,
			deferredWakes: this.#deferredWakes,
			idleWakes: this.#idleWakes,
			held: this.#held,
		};
		this.#interrupts = [];
		this.#asides = [];
		this.#deferredWakes = [];
		this.#idleWakes = [];
		this.#held = [];
		return snapshot;
	}

	/** Restores a snapshot taken by `clearPending`, for a rolled-back session transition. Merges
	 *  ahead of whatever queued in the meantime (e.g. an in-flight IRC auto-reply appending while
	 *  the rolled-back switch's async load/hooks were still running) instead of overwriting it, so
	 *  those newly arrived records aren't silently discarded — snapshot records precede them since
	 *  they arrived first. */
	restorePending(snapshot: PendingIrc): void {
		this.#interrupts = [...snapshot.interrupts, ...this.#interrupts];
		this.#asides = [...snapshot.asides, ...this.#asides];
		this.#deferredWakes = [...snapshot.deferredWakes, ...this.#deferredWakes];
		this.#idleWakes = [...snapshot.idleWakes, ...this.#idleWakes];
		this.#held = [...snapshot.held, ...this.#held];
	}

	/** Queues records for the next step-boundary aside injection: IRC wakes deferred by a
	 *  session transition, and extension `deliverAs: "aside"` sends. */
	queueAside(records: AgentMessage[]): void {
		this.#asides.push(...records);
	}

	/** @internal Takes the queued asides without authority ({@link authorizedInput}), in queue order. */
	takeUnauthorizedAsides(): AgentMessage[] {
		const taken = this.#asides.filter(record => !this.authorizedInput.has(record));
		if (taken.length > 0) this.#asides = this.#asides.filter(record => this.authorizedInput.has(record));
		return taken;
	}

	/** Parks wake-intended records while a pooled contract owns the worker. Unlike
	 *  asides, these are invisible to turn injection (`flushPending`, the loop
	 *  aside poll) and resume into a monitored wake once the contract clears. */
	queueDeferredWake(records: AgentMessage[]): void {
		this.#deferredWakes.push(...records);
	}

	/** Takes parked wake records for a post-clear monitored wake, oldest first. */
	drainDeferredWakes(): AgentMessage[] {
		const records = this.#deferredWakes;
		this.#deferredWakes = [];
		return records;
	}

	/** Holds wake records until the idle delivery window closes (see {@link drainIdleWakes}). */
	queueIdleWake(records: AgentMessage[]): void {
		this.#idleWakes.push(...records);
	}

	/** Takes the records held for the idle delivery window, oldest first. */
	drainIdleWakes(): AgentMessage[] {
		const records = this.#idleWakes;
		this.#idleWakes = [];
		return records;
	}

	/** Delivers an IRC message into the recipient session without awaiting any wake turn. */
	async deliver(msg: IrcMessage): Promise<"injected" | "woken"> {
		if (this.#host.isDisposed()) throw new Error("Recipient session is disposed.");
		const streaming = this.#host.isStreaming();
		const planModeIdle = !streaming && this.#host.planModeEnabled();
		const registry = AgentRegistry.global();
		const parentId = registry.get(msg.to)?.parentId;
		const fromParent = parentId === msg.from;
		// A subagent's result answers its parent, and its run may be waiting on its
		// own descendants, whose questions it must see in-run. Anyone else's
		// message, or a broadcast leg, gets a turn of its own: a broadcast asks
		// everyone, so answering it must never replace a finished report.
		let fromDescendant = false;
		const seen = new Set<string>();
		for (
			let id = registry.get(msg.from)?.parentId;
			id !== undefined && !seen.has(id);
			id = registry.get(id)?.parentId
		) {
			if (id === msg.to) {
				fromDescendant = true;
				break;
			}
			seen.add(id);
		}
		// The recipient's ancestor: its parent, grandparent, and so on. The main
		// agent is the only broadcaster and every subagent descends from it, so a
		// broadcast leg from it interrupts a busy descendant (ending its `wait`)
		// rather than waiting quietly for the next step boundary.
		let fromAncestor = false;
		const walked = new Set<string>();
		for (let id = parentId; id !== undefined && !walked.has(id); id = registry.get(id)?.parentId) {
			if (id === msg.from) {
				fromAncestor = true;
				break;
			}
			walked.add(id);
		}
		const peerMessage = parentId !== undefined && (msg.broadcast === true || (!fromParent && !fromDescendant));
		// An idle subagent runs a monitored wake turn whose output is relayed
		// back to the sender (task executor `relayWakeTurnOutput`); the main
		// agent, mid-turn asides, relays, broadcast legs and progress notes have no such relay.
		const relayOnStop =
			!streaming &&
			!planModeIdle &&
			msg.to !== MAIN_AGENT_ID &&
			msg.wakeRelay !== true &&
			msg.broadcast !== true &&
			msg.progress !== true;
		// A progress note, or a broadcast leg from a peer rather than the
		// recipient's ancestor, asks nothing of the recipient, so a busy one reads
		// it at its next step boundary without being interrupted.
		const quiet = msg.progress === true || (msg.broadcast === true && !fromAncestor);
		// The body is agent-authored (a peer's message, or a wake relay's
		// `<task-result>` around a subagent's output), so it must not close the
		// harness envelope it is rendered into or open a forged one, e.g. a parent
		// steer. `details.message` keeps the raw body for the transcript card and inbox.
		const envelopeBody = escapeHarnessTags(msg.body);
		const record: CustomMessage = {
			role: "custom",
			customType: "irc:incoming",
			content: prompt.render(ircIncomingTemplate, {
				from: msg.from,
				message: envelopeBody,
				replyTo: msg.replyTo ?? "",
				progress: msg.progress === true,
				interrupting: streaming && !quiet,
				relayOnStop,
			}),
			// The parent steer becomes the transcript card when consumed; keep this
			// observation available to listeners without also painting a live card.
			display: !(streaming && fromParent && !peerMessage),
			details: {
				id: msg.id,
				from: msg.from,
				...(msg.fromLabel ? { fromLabel: msg.fromLabel } : {}),
				message: msg.body,
				...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
				...(msg.wakeRelay ? { wakeRelay: true } : {}),
				...(msg.broadcast ? { broadcast: true } : {}),
				...(msg.progress ? { progress: true } : {}),
				...(fromParent ? { fromParent: true } : {}),
			},
			attribution: "agent",
			timestamp: msg.ts,
		};
		if (peerMessage) this.#peerMessages.add(record);
		this.authorizedInput.add(record);
		void this.#host.emitSessionEvent({ type: "irc_message", message: record });
		if (streaming) {
			if (fromParent && !peerMessage) {
				const steer: AgentMessage = {
					role: "user",
					content: prompt.render(parentIrcSteerTemplate, { from: msg.from, message: envelopeBody }),
					parentIrc: { from: msg.from, body: msg.body },
					attribution: "agent",
					timestamp: msg.ts,
					steering: true,
				};
				this.#parentSteers.add(steer);
				this.authorizedInput.add(steer);
				this.#host.agent.steer(steer);
			} else {
				if (quiet) this.#quietRecords.add(record);
				this.#interrupts.push(record);
			}
			return "injected";
		}
		if (this.#host.planModeEnabled()) {
			this.#host.agent.appendMessage(record);
			this.#host.sessionManager.appendCustomMessageEntry(
				record.customType,
				record.content,
				record.display,
				record.details,
				record.attribution ?? "agent",
			);
			return "injected";
		}
		this.#host.wakeForIrc([record]);
		return "woken";
	}

	/** Emits an IRC relay observation for rendering without persisting it. */
	emitRelayObservation(record: CustomMessage): void {
		void this.#host.emitSessionEvent({ type: "irc_message", message: record });
	}

	/** Persists queued IRC records that missed their step-boundary injection, idle wakes included. */
	flushPending(): void {
		for (const record of [...this.drainPending(), ...this.drainIdleWakes()]) {
			this.#host.agent.emitExternalEvent({ type: "message_start", message: record });
			this.#host.agent.emitExternalEvent({ type: "message_end", message: record });
		}
	}
}
