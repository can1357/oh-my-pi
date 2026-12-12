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
	ts: number;
	seq: number;
	/** The message's opening text (see {@link excerptOf}), for notices that quote an ask or a promise. */
	excerpt: string;
	/**
	 * Set while the send is still being delivered: it was recorded before its recipient's revival. `prior` tracks
	 * the previous send in start order, even if it finished later; `failed` marks a send taken back.
	 */
	delivery?: { prior: SendMark | undefined; failed: boolean };
}

/** One table's record of a send that is still being delivered: the sender's marks, and the entry put in them. */
interface DeliveringRecord {
	marks: Map<string, SendMark>;
	entry: SendMark;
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
	/** When the latest unanswered message to it went out. */
	sentAt: number;
	/** The agent asked sent progress since: it promised a later reply. */
	promised: boolean;
	/** Opening text of that message. */
	ask: string;
	/** Opening text of the agent's latest progress note since, when `promised`. */
	promise?: string;
	/** The message is still being delivered: its recipient is being revived, so it can still answer. */
	delivering?: boolean;
}

/** A message awaiting delivery; local-only sends never fall through to a peer tunnel. */
export type IrcSend = Omit<IrcMessage, "id" | "ts"> & {
	localOnly?: boolean;
	/**
	 * A harness notice about a delivery: kept out of the sent and replied bookkeeping, so it answers no ask. Set only by
	 * the bus itself; the worker link drops it.
	 */
	untracked?: boolean;
};

/**
 * Whether a message to `id` waits for a revival before it is delivered: the agent is parked or killed, or `lifecycle`
 * (when it owns `registry`) is already reviving it, its status then reading `running` before its session is ready.
 */
export function awaitsRevival(registry: AgentRegistryApi, id: string, lifecycle: AgentLifecycleApi): boolean {
	const status = registry.get(id)?.status;
	if (status === "parked" || status === "aborted") return true;
	return lifecycle.manages(registry) && lifecycle.isReviving(id);
}

/** Public surface of the process-global IRC bus, implemented locally on main and by a proxy in workers. */
export interface IrcBusApi {
	/** Fire-and-forget delivery; the receipt reports how the message reached the recipient. */
	send(msg: IrcSend): Promise<IrcDeliveryReceipt>;
	/**
	 * {@link send} to a recipient that waits for a revival: the receipt when delivery settles within `graceMs`, else
	 * `undefined` while delivery goes on. A delivery that then fails is reported to the sender by a message from the
	 * recipient's id. The report is owned by the bus (the main thread), so it outlives a sender's worker.
	 */
	sendWithGrace(msg: IrcSend, graceMs: number): Promise<IrcDeliveryReceipt | undefined>;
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
	/** The latest successful non-progress send per `from` → `to`; see {@link sentSince}. */
	readonly #lastSent = new Map<string, Map<string, SendMark>>();
	/** The latest non-broadcast, non-progress reply per `from` → `to`, including wake relays. */
	readonly #lastReply = new Map<string, Map<string, SendMark>>();
	/** The latest direct (non-broadcast, non-progress, non-relay) send per `from` → `to`; see {@link unansweredSends}. */
	readonly #lastDirect = new Map<string, Map<string, SendMark>>();
	/** The latest progress message per `from` → `to`: a promise that a reply will follow. */
	readonly #lastProgress = new Map<string, Map<string, SendMark>>();
	/** The latest job-carried reply per agent → owner; see {@link IrcBus.recordReply}. */
	readonly #lastJobReply = new Map<string, Map<string, SendMark>>();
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
	async send({ localOnly, untracked, ...msg }: IrcSend): Promise<IrcDeliveryReceipt> {
		const message: IrcMessage = { ...msg, id: Snowflake.next(), ts: Date.now() };
		// Taken before delivery: a reply sent while this message is still being
		// delivered must still order after it.
		const mark: SendMark = { ts: message.ts, seq: ++this.#sendSeq, excerpt: excerptOf(message.body) };
		// A parked or killed recipient is revived before delivery, which can take long: count the send at once, so a
		// `wait` of the sender blocks for its answer meanwhile, and take it back if the delivery fails.
		if (untracked) return this.#deliver(message, { localOnly });
		if (!awaitsRevival(this.#registry, message.to, this.#lifecycle())) {
			const receipt = await this.#deliver(message, { localOnly });
			if (receipt.outcome !== "failed") this.#recordSent(message, mark);
			return receipt;
		}
		const records = this.#recordSent(message, mark, true);
		let delivered = false;
		try {
			const receipt = await this.#deliver(message, { localOnly });
			delivered = receipt.outcome !== "failed";
			return receipt;
		} finally {
			// A delivery that threw is taken back like one that failed.
			this.#settleDelivery(message.to, records, delivered);
		}
	}

	/** Settles the records {@link #recordSent} made while delivering to `to`: kept if `delivered`, else taken back. */
	#settleDelivery(to: string, records: DeliveringRecord[], delivered: boolean): void {
		for (const { marks, entry } of records) {
			const delivery = entry.delivery;
			if (!delivery) continue;
			if (delivered) {
				entry.delivery = undefined;
				continue;
			}
			delivery.failed = true;
			if (marks.get(to) !== entry) continue;
			// Restore the latest earlier send that was not taken back too.
			let prior = delivery.prior;
			while (prior?.delivery?.failed) prior = prior.delivery.prior;
			if (prior) marks.set(to, prior);
			else marks.delete(to);
		}
	}

	async sendWithGrace(msg: IrcSend, graceMs: number): Promise<IrcDeliveryReceipt | undefined> {
		const sending = this.send(msg);
		const grace = Promise.withResolvers<undefined>();
		const timer = setTimeout(() => grace.resolve(undefined), graceMs);
		const receipt = await Promise.race([sending, grace.promise]).finally(() => clearTimeout(timer));
		if (receipt) return receipt;
		void sending.then(
			late => {
				if (late.outcome === "failed")
					this.#reportUndelivered(msg.from, msg.to, late.error ?? "it could not be revived");
			},
			error => this.#reportUndelivered(msg.from, msg.to, error instanceof Error ? error.message : String(error)),
		);
		return undefined;
	}

	/** Tell `senderId` that its message to `to` was not delivered after all; untracked, so it answers no ask. */
	#reportUndelivered(senderId: string, to: string, error: string): void {
		logger.warn("Message to a reviving agent was not delivered", { from: senderId, to, error });
		void this.send({
			from: to,
			to: senderId,
			body: `Your message to ${to} was not delivered: ${error}`,
			wakeRelay: true,
			localOnly: true,
			untracked: true,
		}).catch(() => {});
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
		const mark: SendMark = { ts: message.ts, seq: ++this.#sendSeq, excerpt: excerptOf(message.body) };
		this.#enqueue(message);
		// Counts as sent: a reply wait on the recipient blocks for its answer.
		if (message.progress) {
			this.#record(this.#lastProgress, message.from, message.to, mark);
		} else {
			this.#record(this.#lastSent, message.from, message.to, mark);
			this.#record(this.#lastReply, message.from, message.to, mark);
			this.#record(this.#lastDirect, message.from, message.to, mark);
		}
		return message;
	}

	/**
	 * Record `message` as sent at `mark` in the tables its kind belongs to. With `delivering`, each table gets its own
	 * entry carrying the record it replaced (see {@link SendMark.delivery}).
	 */
	#recordSent(message: IrcMessage, mark: SendMark, delivering = false): DeliveringRecord[] {
		const tables = message.progress
			? [this.#lastProgress]
			: message.broadcast
				? [this.#lastSent]
				: message.wakeRelay
					? [this.#lastSent, this.#lastReply]
					: [this.#lastSent, this.#lastReply, this.#lastDirect];
		return tables.map(table => {
			const marks = this.#marks(table, message.from);
			const entry = delivering ? { ...mark, delivery: { prior: marks.get(message.to), failed: false } } : mark;
			this.#record(table, message.from, message.to, entry);
			return { marks, entry };
		});
	}

	#marks(table: Map<string, Map<string, SendMark>>, from: string): Map<string, SendMark> {
		let sent = table.get(from);
		if (!sent) {
			sent = new Map();
			table.set(from, sent);
		}
		return sent;
	}

	#record(table: Map<string, Map<string, SendMark>>, from: string, to: string, mark: SendMark): void {
		const sent = this.#marks(table, from);
		const current = sent.get(to);
		if (!current || current.seq < mark.seq) {
			sent.set(to, mark);
			return;
		}
		// A live handoff can succeed after newer sends started a revival. Keep it as their
		// rollback point unless a newer send has already succeeded.
		let delivery = current.delivery;
		while (delivery?.prior && delivery.prior.seq > mark.seq) delivery = delivery.prior.delivery;
		if (delivery) delivery.prior = mark;
	}

	/** Instance half of {@link IrcBus.recordReply}: records the job-carried reply on this bus. */
	recordReply(from: string, to: string): void {
		this.#record(this.#lastJobReply, from, to, { ts: Date.now(), seq: ++this.#sendSeq, excerpt: "" });
	}

	/**
	 * Whether `from` successfully sent `to` anything, progress included, at or
	 * after `sinceTs`. The wake-turn relay uses it to skip agents that already
	 * answered their waker themselves, or promised it a later answer.
	 */
	sentSince(from: string, to: string, sinceTs: number): boolean {
		return [this.#lastSent, this.#lastProgress].some(table => (table.get(from)?.get(to)?.ts ?? -1) >= sinceTs);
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
		const sends = this.#lastDirect.get(from);
		if (!sends) return [];
		const unanswered: UnansweredSend[] = [];
		for (const [to, sent] of sends) {
			if (sent.ts < sinceTs) continue;
			const after = (table: Map<string, Map<string, SendMark>>) => (table.get(to)?.get(from)?.seq ?? 0) > sent.seq;
			const promised = after(this.#lastProgress);
			if (after(this.#lastReply) || (!promised && after(this.#lastJobReply))) continue;
			const row: UnansweredSend = { to, sentAt: sent.ts, promised, ask: sent.excerpt };
			const promise = promised ? this.#lastProgress.get(to)?.get(from)?.excerpt : undefined;
			if (promise !== undefined) row.promise = promise;
			if (sent.delivery) row.delivering = true;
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
		return this.#lastReply.get(from)?.get(to)?.ts;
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
