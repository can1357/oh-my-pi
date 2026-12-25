/**
 * IrcBus - Process-global mailbox bus for agent-to-agent messaging.
 *
 * Replaces the old auto-reply model: a `send` never blocks on the recipient
 * generating anything. Delivery resolves the recipient via the global
 * AgentRegistry — parked and killed agents are revived through the
 * AgentLifecycleManager, idle agents are woken with a real turn, and busy
 * agents receive the message as a non-interrupting aside at the next step
 * boundary (see AgentSession.deliverIrcMessage).
 */

import { type IrcDeliveryReceipt, type IrcMessage } from "./irc-types";
import { logger, Snowflake } from "@oh-my-pi/pi-utils";
import { type AgentLifecycleApi, AgentLifecycleManager } from "../registry/agent-lifecycle";
import { AgentRegistry, type AgentRegistryApi, MAIN_AGENT_ID } from "../registry/agent-registry";
import type { CustomMessage } from "../session/messages";
import { agentMesh } from "./mesh";
import { parsePeerAddress } from "./mesh-protocol";

interface IrcWaiter {
	filter: IrcWaitFilter;
	resolve: (msg: IrcMessage) => void;
	cancel: () => void;
}

/** Which messages a bus {@link IrcBusApi.wait} consumes. */
export interface IrcWaitFilter {
	/** Only messages from this agent. */
	from?: string;
	/**
	 * Skip broadcast legs and progress notes, which ask the waiter nothing: they
	 * reach it through ordinary delivery, a non-interrupting aside when it is busy.
	 */
	directOnly?: boolean;
	/**
	 * With `directOnly`, still take a broadcast from these agents: the waiter
	 * asked them something, so their news interrupts its wait without settling
	 * the outstanding direct question (see {@link IrcBusApi.unansweredSends}).
	 */
	repliesFrom?: readonly string[];
}

/** Whether a bus wait under `filter` consumes `msg`. */
function ircWaitAccepts(filter: IrcWaitFilter, msg: IrcMessage): boolean {
	if (filter.from !== undefined && msg.from !== filter.from) return false;
	if (!filter.directOnly || (!msg.broadcast && !msg.progress)) return true;
	return !msg.progress && (filter.repliesFrom?.includes(msg.from) ?? false);
}

/** When a send went out: wall-clock `ts`, and `seq` to order sends within one millisecond. */
interface SendMark {
	from: string;
	kind: "direct" | "progress" | "relay" | "broadcast" | "job";
	ts: number;
	seq: number;
	/** The message's opening text (see {@link excerptOf}), for notices that quote an ask or a promise. */
	excerpt: string;
	/** A registry name can be reused by a different agent, even within one millisecond. */
	senderGeneration?: number;
	recipientGeneration?: number;
	/** The recipient's run when delivery began, before the message could wake it. */
	recipientRunStartedAt?: number;
	/** Pending until the receiver returns. Failed sends have no effect on the exchange. */
	delivered?: boolean;
}

interface OpenSend {
	mark: SendMark;
	answer: boolean;
	promise?: string;
	jobReplied?: boolean;
}

/** A parked launch may have no registry ref yet. */
function sameGeneration(left: number | undefined, right: number | undefined): boolean {
	return left === undefined || right === undefined || left === right;
}

/** Each direct send settles the reverse direction, leaving at most one open message between two agents. */
function advanceExchange(open: OpenSend | undefined, mark: SendMark): OpenSend | undefined {
	if (mark.kind === "broadcast") return open;
	const reverse =
		open &&
		open.mark.from !== mark.from &&
		sameGeneration(open.mark.senderGeneration, mark.recipientGeneration) &&
		sameGeneration(open.mark.recipientGeneration, mark.senderGeneration);
	if (mark.kind === "direct") {
		// An answer may ask a question back. The original asker still awaits
		// the outcome after responding to that follow-up.
		const answer =
			!!reverse &&
			open.mark.ts >= (mark.recipientRunStartedAt ?? 0) &&
			(open.promise !== undefined || (!open.jobReplied && !open.answer));
		return { mark, answer };
	}
	if (!reverse) return open;
	if (mark.kind === "relay") return undefined;
	if (mark.kind === "progress") return { ...open, promise: mark.excerpt };
	return { ...open, jobReplied: true };
}

/**
 * Receivers may send and await more messages before returning. Never block
 * delivery on an older receipt. Fold the settled prefix in send order and
 * project successful overlapping sends on reads until their predecessors settle.
 */
class PeerExchange {
	#settled: OpenSend | undefined;
	readonly #pending: SendMark[] = [];

	get hasPending(): boolean {
		return this.#pending.length > 0;
	}

	begin(mark: SendMark): void {
		this.#pending.push(mark);
	}

	settle(mark: SendMark, delivered: boolean): void {
		mark.delivered = delivered;
		let count = 0;
		for (const item of this.#pending) {
			if (item.delivered === undefined) break;
			if (item.delivered) this.#settled = advanceExchange(this.#settled, item);
			count++;
		}
		if (count) this.#pending.splice(0, count);
	}

	current(): OpenSend | undefined {
		let open = this.#settled;
		for (const item of this.#pending) if (item.delivered) open = advanceExchange(open, item);
		return open;
	}
}

interface PeerHistory {
	/** Shared by the two directions, unlike delivery timestamps. */
	exchange: PeerExchange;
	sentAt?: number;
	reply?: SendMark;
}

/** Mailbox cap per agent; oldest messages are dropped beyond it. */
const MAILBOX_CAP = 100;
/** Longest message excerpt the bus keeps per sender → recipient pair. */
const EXCERPT_MAX_CHARS = 280;

/** `body` on one line, cut to {@link EXCERPT_MAX_CHARS}. */
function excerptOf(body: string): string {
	const text = body.replace(/\s+/g, " ").trim();
	return text.length <= EXCERPT_MAX_CHARS ? text : `${text.slice(0, EXCERPT_MAX_CHARS - 1)}…`;
}

/** A direct message still waiting for its answer; see {@link IrcBusApi.unansweredSends}. */
export interface UnansweredSend {
	/** The agent asked. */
	to: string;
	/** Send order distinguishes questions sent in the same millisecond. */
	seq: number;
	/** When the latest unanswered message to it went out. */
	sentAt: number;
	/** The agent asked sent progress since: it promised a later reply. */
	promised: boolean;
	/** Opening text of that message. */
	ask: string;
	/** Opening text of the agent's latest progress note since, when `promised`. */
	promise?: string;
	/**
	 * This message answered what the agent asked, so it may ask nothing back. Unset once `promised`. A message
	 * that follows up on such an answer asks again: whoever asked first still waits for what it asked for.
	 * Only a wait before the next direct send can insist on a reply to the answer.
	 */
	answer?: { lastDirectSeq: number };
}

/** A message awaiting delivery; local-only sends never fall through to a peer tunnel. */
export type IrcSend = Omit<IrcMessage, "id" | "ts"> & { localOnly?: boolean };

/** Public surface of the process-global IRC bus, implemented locally on main and by a proxy in workers. */
export interface IrcBusApi {
	/** Fire-and-forget delivery; the receipt reports how the message reached the recipient. */
	send(msg: IrcSend): Promise<IrcDeliveryReceipt>;
	/** Whether `from` successfully sent `to` anything, progress included, at or after `sinceTs`. */
	sentSince(from: string, to: string, sinceTs: number): boolean;
	/** Agents `from` messaged directly at or after `sinceTs` that have not answered since. */
	unansweredSends(from: string, sinceTs: number): UnansweredSend[];
	/** When `from` last sent `to` a message that ends a wait of `to`'s (not broadcast, not progress); undefined if never. */
	lastMessageAt(from: string, to: string): number | undefined;
	/** Block until a message for `agentId` that `filter` accepts arrives; null on timeout. */
	wait(
		agentId: string,
		filter: IrcWaitFilter,
		timeoutMs: number,
		signal?: AbortSignal,
		options?: { drainPending?: boolean },
	): Promise<IrcMessage | null>;
	/** Consume the oldest pending message for `agentId` (optionally from `from`). */
	take(agentId: string, from?: string): IrcMessage | undefined;
	/** Hold a direct message for a spawned agent that has not started yet; its run takes it on start. */
	park(msg: Omit<IrcMessage, "id" | "ts">): IrcMessage;
	/** Unread count for the local Agent Hub overlay. */
	unreadCount(agentId: string): number;
	/** Count a settled job of agent `from` owned by `to` as `from`'s reply to `to`. */
	recordReply(from: string, to: string): void;
	/**
	 * Route messages for `agentId`, an agent with no local session (one an extension runs elsewhere), to `receive`
	 * instead of a session. A send awaits it: resolving is an `injected` receipt, throwing a `failed` one carrying
	 * the error. One receiver per id; a second attach throws. Returns the detach.
	 */
	attachReceiver(agentId: string, receive: IrcReceiver): () => void;
	/** Whether a receiver is attached for `agentId`. */
	hasReceiver(agentId: string): boolean;
	/**
	 * Hand an operator's message straight to the receiver of `agentId`, outside peer messaging: no send marks, no
	 * relay into the main transcript, no mesh. Rejects with the receiver's error, or when none is attached.
	 */
	handToReceiver(agentId: string, message: Pick<IrcMessage, "from" | "body">): Promise<void>;
}

/** Takes messages for an agent with no local session; see {@link IrcBusApi.attachReceiver}. */
export type IrcReceiver = (message: IrcMessage) => void | Promise<void>;

export class IrcBus implements IrcBusApi {
	static #global: IrcBusApi | undefined;

	/** The installed bus; lazily a local {@link IrcBus} unless a worker installed a proxy. */
	static global(): IrcBusApi {
		if (!IrcBus.#global) {
			IrcBus.#global = new IrcBus();
		}
		return IrcBus.#global;
	}

	/** The process-global bus if one exists; never creates it (no bus means no message was ever held). */
	static existing(): IrcBusApi | undefined {
		return IrcBus.#global;
	}

	/** Install the process-global bus. Worker bootstrap only. */
	static installGlobal(api: IrcBusApi): void {
		IrcBus.#global = api;
	}

	/** Reset the global bus. Test-only. */
	static resetGlobalForTests(): void {
		IrcBus.#global = undefined;
	}

	/**
	 * Count a settled job of agent `from` owned by `to` as `from`'s reply to
	 * `to`: the job delivers that agent's outcome, so it answers what `to`
	 * asked it before now (see {@link unansweredSends}). With no bus yet no
	 * message was ever sent, so there is nothing to answer.
	 */
	static recordReply(from: string, to: string): void {
		IrcBus.#global?.recordReply(from, to);
	}

	readonly #registry: AgentRegistryApi;
	readonly #lifecycle: () => AgentLifecycleApi;
	readonly #mailboxes = new Map<string, IrcMessage[]>();
	readonly #waiters = new Map<string, IrcWaiter[]>();
	readonly #history = new Map<string, Map<string, PeerHistory>>();
	/** Last successful direct send per sender, even when its question has since been answered. */
	readonly #lastDirectSeq = new Map<string, number>();
	/** Last {@link SendMark.seq} handed out, taken when a send starts. */
	#sendSeq = 0;
	readonly #receivers = new Map<string, IrcReceiver>();

	constructor(registry: AgentRegistryApi = AgentRegistry.global(), lifecycle?: AgentLifecycleApi) {
		this.#registry = registry;
		// Lazy: the lifecycle global self-constructs against the global registry,
		// so only touch it when a parked recipient actually needs reviving.
		this.#lifecycle = () => lifecycle ?? AgentLifecycleManager.global();
	}

	/**
	 * Fire-and-forget delivery. Never blocks on the recipient generating
	 * anything: the receipt reports how the message reached the recipient
	 * (waiter/aside = "injected", idle wake = "woken", park revival =
	 * "revived"), not what they did with it.
	 *
	 * Mailbox semantics: a successfully delivered message never lingers in
	 * the recipient's mailbox — injection/wake puts the full body into their
	 * context, so buffering it too would double-deliver via a later
	 * `wait`/`inbox` and inflate unread counts. Only a failed live hand-off
	 * is buffered for the recipient to drain later.
	 */
	async send({ localOnly, ...msg }: IrcSend): Promise<IrcDeliveryReceipt> {
		const message: IrcMessage = { ...msg, id: Snowflake.next(), ts: Date.now() };
		// Taken before delivery: a reply sent while this message is still being
		// delivered must still order after it.
		const { history, mark } = this.#beginSend(message);
		let receipt: IrcDeliveryReceipt | undefined;
		try {
			receipt = await this.#deliver(message, { localOnly });
			if (receipt.outcome === "revived") mark.recipientGeneration = this.#registry.get(message.to)?.generation;
			return receipt;
		} finally {
			this.#finishSend(history, message.to, mark, receipt !== undefined && receipt.outcome !== "failed");
		}
	}

	attachReceiver(agentId: string, receive: IrcReceiver): () => void {
		if (this.#receivers.has(agentId)) throw new Error(`Agent "${agentId}" already has a message receiver.`);
		this.#receivers.set(agentId, receive);
		return () => {
			if (this.#receivers.get(agentId) === receive) this.#receivers.delete(agentId);
		};
	}

	hasReceiver(agentId: string): boolean {
		return this.#receivers.has(agentId);
	}

	async handToReceiver(agentId: string, message: Pick<IrcMessage, "from" | "body">): Promise<void> {
		const receive = this.#receivers.get(agentId);
		if (!receive) throw new Error(`Agent "${agentId}" has no message receiver.`);
		await receive({ ...message, to: agentId, id: Snowflake.next(), ts: Date.now() });
	}

	park(msg: Omit<IrcMessage, "id" | "ts">): IrcMessage {
		const message: IrcMessage = { ...msg, id: Snowflake.next(), ts: Date.now() };
		const { history, mark } = this.#beginSend(message);
		this.#enqueue(message);
		// Counts as sent: a reply wait on the recipient blocks for its answer.
		this.#finishSend(history, message.to, mark, true);
		return message;
	}

	#beginSend({ from, to, ts, body, progress, broadcast, wakeRelay }: IrcMessage) {
		let peers = this.#history.get(from);
		if (!peers) {
			peers = new Map();
			this.#history.set(from, peers);
		}
		let history = peers.get(to);
		if (!history) {
			history = { exchange: this.#history.get(to)?.get(from)?.exchange ?? new PeerExchange() };
			peers.set(to, history);
		}
		const recipient = this.#registry.get(to);
		const mark: SendMark = {
			from,
			kind: progress ? "progress" : broadcast ? "broadcast" : wakeRelay ? "relay" : "direct",
			ts,
			seq: ++this.#sendSeq,
			excerpt: excerptOf(body),
			senderGeneration: this.#registry.get(from)?.generation,
			recipientGeneration: recipient?.generation,
			recipientRunStartedAt: recipient?.session?.runStartedAt,
		};
		history.exchange.begin(mark);
		return { history, mark };
	}

	#finishSend(history: PeerHistory, to: string, mark: SendMark, delivered: boolean): void {
		history.exchange.settle(mark, delivered);
		if (!delivered) {
			if (history.sentAt === undefined && !history.exchange.hasPending) this.#history.get(mark.from)?.delete(to);
			return;
		}
		history.sentAt = Math.max(history.sentAt ?? 0, mark.ts);
		if (mark.kind === "direct" || mark.kind === "relay") {
			if (!history.reply || history.reply.seq < mark.seq) history.reply = mark;
		}
		if (mark.kind === "direct") {
			this.#lastDirectSeq.set(mark.from, Math.max(this.#lastDirectSeq.get(mark.from) ?? 0, mark.seq));
		}
	}

	/** Instance half of {@link IrcBus.recordReply}: records the job-carried reply on this bus. */
	recordReply(from: string, to: string): void {
		const exchange = this.#history.get(to)?.get(from)?.exchange;
		if (!exchange) return;
		const mark: SendMark = {
			from,
			kind: "job",
			ts: Date.now(),
			seq: ++this.#sendSeq,
			excerpt: "",
			senderGeneration: this.#registry.get(from)?.generation,
			recipientGeneration: this.#registry.get(to)?.generation,
		};
		exchange.begin(mark);
		exchange.settle(mark, true);
	}

	/**
	 * Whether `from` successfully sent `to` anything, progress included, at or
	 * after `sinceTs`. The wake-turn relay uses it to skip agents that already
	 * answered their waker themselves, or promised it a later answer.
	 */
	sentSince(from: string, to: string, sinceTs: number): boolean {
		return (this.#history.get(from)?.get(to)?.sentAt ?? -1) >= sinceTs;
	}

	/**
	 * Agents `from` messaged directly at or after `sinceTs` that have not
	 * answered since, with when the latest of those messages went out: the
	 * replies a `wait` can block for. A non-broadcast message back answers, and
	 * so does a settled job of the agent `from` owns, which delivers its result.
	 * Progress answers nothing; it marks the request `promised`, and from then on only
	 * an explicit message answers it (a job settling the turn that sent the
	 * progress must not). "Since" is by send order, not timestamp, so an answer
	 * to an earlier question never settles a later one sent within the same
	 * millisecond. Each row quotes the asking message and, when promised, the
	 * latest progress note.
	 */
	unansweredSends(from: string, sinceTs: number): UnansweredSend[] {
		const peers = this.#history.get(from);
		if (!peers) return [];
		const sender = this.#registry.get(from);
		const unanswered: UnansweredSend[] = [];
		for (const [to, history] of peers) {
			const open = history.exchange.current();
			if (!open || open.mark.from !== from || open.mark.ts < sinceTs) continue;
			if (open.jobReplied && open.promise === undefined) continue;
			const { mark } = open;
			if (!sameGeneration(mark.senderGeneration, sender?.generation)) continue;
			if (!sameGeneration(mark.recipientGeneration, this.#registry.get(to)?.generation)) continue;
			const row: UnansweredSend = {
				to,
				seq: mark.seq,
				sentAt: mark.ts,
				promised: open.promise !== undefined,
				ask: mark.excerpt,
			};
			if (open.promise !== undefined) row.promise = open.promise;
			else if (open.answer) row.answer = { lastDirectSeq: this.#lastDirectSeq.get(from) ?? mark.seq };
			unanswered.push(row);
		}
		return unanswered;
	}

	/**
	 * When `from` last sent `to` a message that ends a wait of `to`'s: a
	 * non-broadcast message that is not progress (wake relays included). A
	 * block `to` took before then is ending, however long its release takes.
	 */
	lastMessageAt(from: string, to: string): number | undefined {
		return this.#history.get(from)?.get(to)?.reply?.ts;
	}

	async #deliver(message: IrcMessage, options: { localOnly?: boolean }): Promise<IrcDeliveryReceipt> {
		const ref = this.#registry.get(message.to);
		const mesh = ref || options.localOnly ? undefined : agentMesh();
		const peer = mesh && parsePeerAddress(message.to);
		if (mesh && peer && peer.pid !== process.pid) {
			// Another omp instance (any project): the mesh forwards it, and the
			// recipient's own bus decides how it lands.
			return mesh.send(peer, message.from, message.body, message.progress);
		}
		if (!ref) {
			return {
				to: message.to,
				outcome: "failed",
				error: `Unknown agent "${message.to}" — check the subagent roster or read history:// for known peers.`,
			};
		}
		// Advisor refs are observability-only transcripts, never messageable peers.
		if (ref.kind === "advisor") {
			return {
				to: message.to,
				outcome: "failed",
				error: `Agent "${message.to}" is a read-only advisor transcript and cannot be messaged.`,
			};
		}

		// An agent without a local session (an extension runs it elsewhere) takes messages through its receiver.
		const receive = this.#receivers.get(message.to);
		if (receive) {
			try {
				await receive(message);
			} catch (error) {
				return { to: message.to, outcome: "failed", error: error instanceof Error ? error.message : String(error) };
			}
			this.#relayToMainUi(message);
			return { to: message.to, outcome: "injected" };
		}

		// A `parked` or killed (`aborted`) recipient always needs the lifecycle to
		// revive it from its transcript — this is read from *this* bus's registry,
		// so it holds for any registry. The mid-park / adopted checks below query
		// the lifecycle's own state, which only describes the registry it manages:
		// consult them only when the lifecycle owns this bus's registry, otherwise
		// a custom-registry bus (fallen back to the global manager) would gate a
		// live recipient on unrelated global park state. Main/non-adopted live
		// peers skip the gate, and pending waiters still win without a session.
		const lifecycle = this.#lifecycle();
		const lifecycleOwnsRegistry = lifecycle.manages(this.#registry);
		const needsLifecycleGate =
			ref.status === "parked" ||
			ref.status === "aborted" ||
			(lifecycleOwnsRegistry && (lifecycle.isParking(message.to) || lifecycle.has(message.to)));

		const priorSession = ref.session;
		let revived = false;
		if (needsLifecycleGate) {
			try {
				const liveSession = await lifecycle.ensureLive(message.to);
				// Revival = we did not keep the same live instance (parked start, or
				// park completed and a fresh session was rebuilt).
				revived = !priorSession || liveSession !== priorSession;
			} catch (error) {
				// Not revivable / released / revive failed. Do not buffer: a permanent
				// failure must not inflate unread counts or pretend delivery is pending.
				return {
					to: message.to,
					outcome: "failed",
					error: error instanceof Error ? error.message : String(error),
				};
			}
		}

		// A pending bus wait from the recipient consumes the message directly
		// and never hits the inbox; the `wait` tool hands it to its own session,
		// which injects it as a user turn.
		const waiter = this.#takeMatchingWaiter(message);
		if (waiter) {
			waiter.resolve(message);
			this.#relayToMainUi(message);
			return { to: message.to, outcome: revived ? "revived" : "injected" };
		}

		const session = this.#registry.get(message.to)?.session;
		if (!session) {
			return { to: message.to, outcome: "failed", error: `Agent "${message.to}" has no live session.` };
		}

		try {
			const delivery = await session.deliverIrcMessage(message);
			this.#relayToMainUi(message);
			return { to: message.to, outcome: revived ? "revived" : delivery };
		} catch (error) {
			// Live hand-off failed (e.g. recipient disposed mid-shutdown): buffer
			// the message so a later `wait`/`inbox` from the recipient can still
			// pick it up. The receipt stays "failed" — the recipient has not
			// seen it.
			this.#enqueue(message);
			return {
				to: message.to,
				outcome: "failed",
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}

	/**
	 * Block until a message for `agentId` that `filter` accepts arrives;
	 * consume + return it. Null on timeout (`timeoutMs <= 0` waits
	 * forever). Rejects when `signal` aborts. By default, already-buffered
	 * mail satisfies the wait before parking a future waiter; callers that
	 * need a strictly future reply can disable that drain.
	 */
	async wait(
		agentId: string,
		filter: IrcWaitFilter,
		timeoutMs: number,
		signal?: AbortSignal,
		options?: { drainPending?: boolean },
	): Promise<IrcMessage | null> {
		if (signal?.aborted) {
			throw signal.reason instanceof Error ? signal.reason : new Error("IRC wait aborted");
		}

		if (options?.drainPending !== false) {
			// Already-pending mail satisfies the wait without parking a waiter.
			const pending = this.#takeFromMailbox(agentId, msg => ircWaitAccepts(filter, msg));
			if (pending) return pending;
		}

		const { promise, resolve, reject } = Promise.withResolvers<IrcMessage | null>();
		let timer: NodeJS.Timeout | undefined;
		let onAbort: (() => void) | undefined;

		const settle = (
			outcome: { kind: "message"; msg: IrcMessage } | { kind: "timeout" } | { kind: "abort"; error: Error },
		): void => {
			cleanup();
			if (outcome.kind === "message") {
				resolve(outcome.msg);
			} else if (outcome.kind === "timeout") {
				resolve(null);
			} else {
				reject(outcome.error);
			}
		};

		const cleanup = (): void => {
			this.#removeWaiter(agentId, waiter);
			clearTimeout(timer);
			if (signal && onAbort) signal.removeEventListener("abort", onAbort);
		};

		const waiter: IrcWaiter = {
			filter,
			resolve: msg => settle({ kind: "message", msg }),
			cancel: () => cleanup(),
		};

		if (signal) {
			onAbort = () =>
				settle({
					kind: "abort",
					error: signal.reason instanceof Error ? signal.reason : new Error("IRC wait aborted"),
				});
			signal.addEventListener("abort", onAbort, { once: true });
		}
		if (timeoutMs > 0) {
			timer = setTimeout(() => settle({ kind: "timeout" }), timeoutMs);
			timer.unref?.();
		}

		let waiters = this.#waiters.get(agentId);
		if (!waiters) {
			waiters = [];
			this.#waiters.set(agentId, waiters);
		}
		waiters.push(waiter);

		return promise;
	}

	/**
	 * Consume the OLDEST pending message for `agentId` (optionally restricted
	 * to `from`), leaving the rest of the mailbox intact. This is the exact
	 * atomic step `wait` performs on entry, exposed for callers that must not
	 * block without draining the entire backlog.
	 */
	take(agentId: string, from?: string): IrcMessage | undefined {
		return this.#takeFromMailbox(agentId, msg => from === undefined || msg.from === from);
	}

	/** Unread count for the local Agent Hub overlay. */
	unreadCount(agentId: string): number {
		return this.#mailboxes.get(agentId)?.length ?? 0;
	}

	#enqueue(message: IrcMessage): void {
		let mailbox = this.#mailboxes.get(message.to);
		if (!mailbox) {
			mailbox = [];
			this.#mailboxes.set(message.to, mailbox);
		}
		mailbox.push(message);
		if (mailbox.length > MAILBOX_CAP) {
			const dropped = mailbox.shift();
			logger.debug("IrcBus: mailbox full, dropped oldest message", {
				agentId: message.to,
				droppedId: dropped?.id,
				droppedFrom: dropped?.from,
			});
		}
	}

	/** Resolve the OLDEST waiter for the recipient whose filter accepts `message`. */
	#takeMatchingWaiter(message: IrcMessage): IrcWaiter | undefined {
		const waiters = this.#waiters.get(message.to);
		if (!waiters) return undefined;
		const index = waiters.findIndex(waiter => ircWaitAccepts(waiter.filter, message));
		if (index === -1) return undefined;
		const [waiter] = waiters.splice(index, 1);
		if (waiters.length === 0) this.#waiters.delete(message.to);
		return waiter;
	}

	#removeWaiter(agentId: string, waiter: IrcWaiter): void {
		const waiters = this.#waiters.get(agentId);
		if (!waiters) return;
		const index = waiters.indexOf(waiter);
		if (index !== -1) waiters.splice(index, 1);
		if (waiters.length === 0) this.#waiters.delete(agentId);
	}

	#takeFromMailbox(agentId: string, accepts: (msg: IrcMessage) => boolean): IrcMessage | undefined {
		const mailbox = this.#mailboxes.get(agentId);
		if (!mailbox) return undefined;
		const index = mailbox.findIndex(accepts);
		if (index === -1) return undefined;
		const [message] = mailbox.splice(index, 1);
		if (mailbox.length === 0) this.#mailboxes.delete(agentId);
		return message;
	}

	/**
	 * Surface agent↔agent traffic as a display-only card on the main session
	 * UI. Skipped when the main agent is either endpoint: as recipient its
	 * own `deliverIrcMessage` already shows the message, and as sender the
	 * irc send tool call already rendered the outbound body — relaying it
	 * again would duplicate it in the transcript.
	 */
	#relayToMainUi(message: IrcMessage): void {
		if (message.to === MAIN_AGENT_ID || message.from === MAIN_AGENT_ID) return;
		const mainSession = this.#registry.get(MAIN_AGENT_ID)?.session;
		if (!mainSession) return;
		const record: CustomMessage = {
			role: "custom",
			customType: "irc:relay",
			content: `[IRC \`${message.from}\` → \`${message.to}\`]\n\n${message.body}`,
			display: true,
			details: {
				from: message.from,
				...(message.fromLabel ? { fromLabel: message.fromLabel } : {}),
				to: message.to,
				body: message.body,
			},
			attribution: "agent",
			timestamp: message.ts,
		};
		try {
			mainSession.emitIrcRelayObservation(record);
		} catch (error) {
			// Display-only forwarding must never affect delivery semantics.
			logger.debug("IrcBus: main UI relay failed", { to: message.to, error: String(error) });
		}
	}
}
