/**
 * Client side of the coordination room (see `protocol.ts`): one link per
 * thread attaches a tunnel to the daemon's room, mirrors its state, and asks
 * for mutexes on behalf of the agents homed on that thread.
 *
 * Unlike the daemon's dedupe `mutex`, this one fails closed: without the room
 * nothing is granted, and {@link CoordLink.acquire} rejects.
 */
import { isRecord, logger, toError } from "@oh-my-pi/pi-utils";
import { daemonClient, openTunnel } from "../daemon/client";
import { type DaemonClient, type DaemonTunnel, GLOBAL_SCOPE } from "../daemon/protocol";
import { lineReader } from "../irc/mesh-protocol";
import {
	COORD_KIND,
	COORD_ROOM_KEY,
	COORD_VERSION,
	type CoordDown,
	type CoordHold,
	type CoordMotion,
	type CoordMutex,
	type CoordState,
	type CoordUp,
	holdGranted,
	type MotionVote,
} from "./protocol";
import { motionKey } from "./motions";

/** Bound on opening and attaching the room once the daemon answered. */
const ATTACH_TIMEOUT_MS = 10_000;
/** How long a request waits for the state that shows its effect. */
const REPLY_TIMEOUT_MS = 10_000;
const REJOIN_DELAY_MS = 1_000;
/** Between attempts of {@link CoordLink.join} while the room cannot be reached. */
const JOIN_RETRY_MS = 30_000;

/** What a {@link CoordLink} uses of the daemon connection. */
export type CoordDaemon = Pick<DaemonClient, "welcome" | "open" | "release" | "attach" | "onReconnect">;

/** The room cannot be reached, so nothing can be taken or proven held. */
export class CoordUnavailableError extends Error {
	constructor(cause: string) {
		super(`The coordination room is unavailable: ${cause}`);
		this.name = "CoordUnavailableError";
	}
}

export interface CoordLinkOptions {
	/** Reaches the daemon; default {@link daemonClient}. */
	connect?: () => Promise<CoordDaemon>;
	/** The pid the room knows this link by; default this process's. */
	pid?: number;
	/** Limit of one wait for the room's answer; default 10 s. */
	replyMs?: number;
}

/** Called with the room's state, undefined while the link has none, and the last state before it. */
export type CoordListener = (state: CoordState | undefined, previous: CoordState | undefined) => void;

/** A mutex an operator took from an agent of this instance. */
export type CoordEviction = Omit<Extract<CoordDown, { t: "evicted" }>, "t">;

interface Attached {
	daemon: CoordDaemon;
	tunnel: DaemonTunnel;
	lease: string | undefined;
	offReconnect: () => void;
}

/** Place of `agent` of instance `pid` on `mutex`: 0 is first (it holds the mutex once {@link holdGranted}), n waits behind n claims, -1 has no claim. */
export function claimPosition(mutex: CoordMutex | undefined, pid: number, agent: string): number {
	if (!mutex) return -1;
	const mine = (hold: CoordHold) => hold.pid === pid && hold.agent === agent;
	if (mine(mutex.holder)) return 0;
	const waiting = mutex.waiters.findIndex(mine);
	return waiting < 0 ? -1 : waiting + 1;
}

/** The open motion that asks consent for the claim of `agent` of instance `pid` on `name`, if any. */
export function claimMotion(
	state: CoordState | undefined,
	name: string,
	pid: number,
	agent: string,
): CoordMotion | undefined {
	const mutex = state?.mutexes.find(candidate => candidate.name === name);
	if (!mutex || claimPosition(mutex, pid, agent) !== 0 || mutex.holder.motion === undefined) return undefined;
	return state?.motions.find(motion => motion.id === mutex.holder.motion);
}

/**
 * A motion as a caller means it: an id names whichever motion carries it now;
 * a motion the caller was shown names that one only, since a restarted room
 * numbers its motions from 1 again and reuses ids for other motions.
 */
export type MotionRef = string | CoordMotion;

function motionRefId(ref: MotionRef): string {
	return typeof ref === "string" ? ref : ref.id;
}

function findMotion(state: CoordState, ref: MotionRef): CoordMotion | undefined {
	if (typeof ref === "string") return state.motions.find(motion => motion.id === ref);
	const key = motionKey(ref);
	return state.motions.find(motion => motion.pid === ref.pid && motionKey(motion) === key);
}

export class CoordLink {
	readonly pid: number;
	readonly #connect: () => Promise<CoordDaemon>;
	readonly #replyMs: number;
	readonly #listeners = new Set<CoordListener>();
	readonly #evictionListeners = new Set<(eviction: CoordEviction) => void>();
	#attached: Attached | undefined;
	#attaching: Promise<Attached> | undefined;
	#state: CoordState | undefined;
	/** The last state received, kept across a gap so a change over it is still seen. */
	#known: CoordState | undefined;
	#hello: Extract<CoordUp, { t: "hello" }> | undefined;
	/** `move`s sent and not yet answered by the room, by nonce. */
	readonly #moves = new Map<string, PromiseWithResolvers<string>>();
	#rejoin: NodeJS.Timeout | undefined;
	#stopped = false;

	constructor(options: CoordLinkOptions = {}) {
		this.pid = options.pid ?? process.pid;
		this.#connect = options.connect ?? daemonClient;
		this.#replyMs = options.replyMs ?? REPLY_TIMEOUT_MS;
	}

	/** The room's state; undefined while not attached. */
	get state(): CoordState | undefined {
		return this.#state;
	}

	/** Observe the state; returns the unsubscribe. */
	onChange(listener: CoordListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Observe mutexes taken from this instance's agents; returns the unsubscribe. */
	onEvicted(listener: (eviction: CoordEviction) => void): () => void {
		this.#evictionListeners.add(listener);
		return () => this.#evictionListeners.delete(listener);
	}

	/** Attach now instead of on the first request, and keep trying while the room cannot be reached. */
	join(): void {
		void this.#attach().catch(error => {
			logger.debug("coordination room unavailable", { error: toError(error).message });
			if (this.#stopped) return;
			clearTimeout(this.#rejoin);
			this.#rejoin = setTimeout(() => this.join(), JOIN_RETRY_MS);
			this.#rejoin.unref();
		});
	}

	/** The room's state, attaching first; rejects with {@link CoordUnavailableError} without the room. */
	async ready(): Promise<CoordState> {
		await this.#attach();
		return this.#until(state => state);
	}

	/** Tell the room how to show this instance and whether it answers motions; repeated on every attach. */
	announce(hello: { title?: string; project?: string; voter?: boolean }): void {
		this.#hello = { t: "hello", ...hello };
		if (this.#attached) this.#emit(this.#attached, this.#hello);
	}

	mutex(name: string): CoordMutex | undefined {
		return this.#state?.mutexes.find(mutex => mutex.name === name);
	}

	/** The motion `ref` names in the current state. */
	motion(ref: MotionRef): CoordMotion | undefined {
		return this.#state && findMotion(this.#state, ref);
	}

	/**
	 * Claim `name` for `agent`; resolves with the mutex once the room shows the
	 * claim, first or waiting ({@link claimPosition}). A claim the agent already
	 * has is kept as it is. With `motion` the claim holds the mutex only after
	 * every other interactive instance agreed.
	 */
	async acquire(name: string, agent: string, reason?: string, motion?: boolean): Promise<CoordMutex> {
		const attached = await this.#attach();
		this.#emit(attached, { t: "acquire", name, agent, ...(reason ? { reason } : {}), ...(motion ? { motion } : {}) });
		return this.#until(state => {
			const mutex = state.mutexes.find(candidate => candidate.name === name);
			return claimPosition(mutex, this.pid, agent) >= 0 ? mutex : undefined;
		});
	}

	/**
	 * Announce `text` as a motion of `agent`; resolves with it, already settled
	 * when no other instance answers motions. Rejects with the room's reason
	 * while this instance has an open motion of its own, however many moves are
	 * in flight at once.
	 */
	async move(agent: string, text: string): Promise<CoordMotion> {
		const attached = await this.#attach();
		const nonce = crypto.randomUUID();
		const reply = Promise.withResolvers<string>();
		this.#moves.set(nonce, reply);
		const timer = setTimeout(
			() => reply.reject(new CoordUnavailableError("the room did not answer.")),
			this.#replyMs,
		);
		timer.unref();
		let id: string;
		try {
			this.#emit(attached, { t: "move", agent, text, nonce });
			id = await reply.promise;
		} finally {
			clearTimeout(timer);
			this.#moves.delete(nonce);
		}
		return this.#until(state => state.motions.find(motion => motion.id === id));
	}

	/** Answer motion `ref` for this instance; resolves with the motion once it shows the answer or settled. */
	async vote(ref: MotionRef, vote: MotionVote, reason?: string): Promise<CoordMotion> {
		const attached = await this.#attach();
		const motion = this.motion(ref);
		const id = motionRefId(ref);
		if (!motion) throw new Error(`There is no motion #${id}.`);
		if (motion.outcome !== undefined) throw new Error(`Motion #${id} is already ${motion.outcome}.`);
		if (!motion.voters.includes(this.pid)) throw new Error(`Motion #${id} does not ask this session.`);
		const sent = Date.now();
		this.#emit(attached, { t: "vote", id, vote, ...(reason ? { reason } : {}) });
		return this.#until(state => {
			const now = findMotion(state, motion);
			if (!now) return undefined;
			const mine = now.ballots.find(ballot => ballot.pid === this.pid);
			return now.outcome !== undefined || (mine?.vote === vote && mine.at >= sent) ? now : undefined;
		});
	}

	/**
	 * Take back (`withdraw`, the mover only: with `agent`, only that agent's
	 * motion) or carry regardless (`force`, an operator) the open motion `ref`;
	 * resolves with it settled.
	 */
	async conclude(ref: MotionRef, how: "withdraw" | "force", agent?: string): Promise<CoordMotion> {
		const attached = await this.#attach();
		const motion = this.motion(ref);
		const id = motionRefId(ref);
		if (!motion) throw new Error(`There is no motion #${id}.`);
		if (motion.outcome !== undefined) throw new Error(`Motion #${id} is already ${motion.outcome}.`);
		if (how === "withdraw" && motion.pid !== this.pid) throw new Error(`Motion #${id} is not this session's.`);
		if (how === "withdraw" && agent !== undefined && motion.agent !== agent) {
			throw new Error(`Motion #${id} is not this agent's.`);
		}
		this.#emit(attached, how === "withdraw" && agent !== undefined ? { t: how, id, agent } : { t: how, id });
		return this.#until(state => {
			const now = findMotion(state, motion);
			return now?.outcome !== undefined ? now : undefined;
		});
	}

	/** Give `name` back or leave its line; false when `agent` had no claim on it. */
	async release(name: string, agent: string): Promise<boolean> {
		const attached = await this.#attach();
		if (claimPosition(this.mutex(name), this.pid, agent) < 0) return false;
		this.#emit(attached, { t: "release", name, agent });
		await this.#until(state =>
			claimPosition(
				state.mutexes.find(mutex => mutex.name === name),
				this.pid,
				agent,
			) < 0
				? true
				: undefined,
		);
		return true;
	}

	/**
	 * `agent` ended: drop every claim it has. Attaches first when this thread's
	 * link is not attached: an agent on another thread of this process claims
	 * through that thread's link, which keeps the instance attached.
	 */
	releaseAgent(agent: string): void {
		const message: CoordUp = { t: "release-agent", agent };
		if (this.#attached) {
			this.#emit(this.#attached, message);
			return;
		}
		this.#attach().then(
			attached => this.#emit(attached, message),
			error => logger.debug("coordination room unavailable", { error: toError(error).message }),
		);
	}

	/** Take `name` from its holder, whoever that is; resolves with the claim that was removed. */
	async evict(name: string): Promise<CoordHold | undefined> {
		const attached = await this.#attach();
		const holder = this.mutex(name)?.holder;
		if (!holder) return undefined;
		this.#emit(attached, { t: "evict", name });
		await this.#until(state => {
			const now = state.mutexes.find(mutex => mutex.name === name)?.holder;
			return now?.pid === holder.pid && now.agent === holder.agent && now.since === holder.since ? undefined : true;
		});
		return holder;
	}

	/**
	 * Resolves once `agent` holds `name`; rejects when its claim is gone (an
	 * operator evicted it, its motion failed, or the room lost its state) or
	 * `signal` aborts. A gap in the link is waited out.
	 */
	granted(name: string, agent: string, signal?: AbortSignal): Promise<void> {
		return this.#watch<void>(state => {
			const mutex = state.mutexes.find(candidate => candidate.name === name);
			const position = claimPosition(mutex, this.pid, agent);
			if (position < 0) return { gone: new Error(`The claim on mutex "${name}" is gone.`) };
			return position === 0 && mutex && holdGranted(mutex.holder) ? { done: undefined } : undefined;
		}, signal);
	}

	/** Resolves with motion `ref` once it settled; rejects when the room no longer knows it (a restarted room that numbers another motion alike does not count) or `signal` aborts. */
	settled(ref: MotionRef, signal?: AbortSignal): Promise<CoordMotion> {
		return this.#watch<CoordMotion>(state => {
			const motion = findMotion(state, ref);
			if (!motion) return { gone: new Error(`Motion #${motionRefId(ref)} is gone.`) };
			return motion.outcome === undefined ? undefined : { done: motion };
		}, signal);
	}

	/** Follow the state until `probe` answers; a gap in the link is waited out. */
	#watch<T>(
		probe: (state: CoordState) => { done: T } | { gone: Error } | undefined,
		signal?: AbortSignal,
	): Promise<T> {
		const { promise, resolve, reject } = Promise.withResolvers<T>();
		const check = (state: CoordState | undefined): boolean => {
			const answer = state && probe(state);
			if (!answer) return false;
			if ("gone" in answer) reject(answer.gone);
			else resolve(answer.done);
			return true;
		};
		if (check(this.#state)) return promise;
		const off = this.onChange(state => {
			if (check(state)) cleanup();
		});
		const onAbort = (): void => {
			cleanup();
			reject(signal?.reason instanceof Error ? signal.reason : new Error("Aborted"));
		};
		const cleanup = (): void => {
			off();
			signal?.removeEventListener("abort", onAbort);
		};
		if (signal?.aborted) onAbort();
		else signal?.addEventListener("abort", onAbort, { once: true });
		return promise;
	}

	/** Leave the room; this instance's claims lapse unless another of its links stays. */
	stop(): void {
		this.#stopped = true;
		clearTimeout(this.#rejoin);
		if (this.#attached) this.#detach(this.#attached);
		this.#listeners.clear();
		this.#evictionListeners.clear();
	}

	#emit(attached: Attached, message: CoordUp): void {
		attached.tunnel.send(`${JSON.stringify(message)}\n`);
	}

	/** Wait for a state `accept` answers; the current one counts. */
	#until<T>(accept: (state: CoordState) => T | undefined): Promise<T> {
		const now = this.#state && accept(this.#state);
		if (now !== undefined) return Promise.resolve(now);
		const { promise, resolve, reject } = Promise.withResolvers<T>();
		const timer = setTimeout(() => {
			off();
			reject(new CoordUnavailableError("the room did not answer."));
		}, this.#replyMs);
		timer.unref();
		const off = this.onChange(state => {
			const accepted = state && accept(state);
			if (accepted === undefined) return;
			clearTimeout(timer);
			off();
			resolve(accepted);
		});
		return promise;
	}

	#attach(): Promise<Attached> {
		if (this.#stopped) return Promise.reject(new CoordUnavailableError("this session left it."));
		if (this.#attached) return Promise.resolve(this.#attached);
		this.#attaching ??= this.#open().finally(() => {
			this.#attaching = undefined;
		});
		return this.#attaching;
	}

	async #open(): Promise<Attached> {
		let daemon: CoordDaemon;
		try {
			daemon = await this.#connect();
		} catch (error) {
			throw new CoordUnavailableError(`no daemon (${toError(error).message}).`);
		}
		// A daemon of another build may not serve this module or this protocol.
		if (daemon.welcome.caps[COORD_KIND] !== COORD_VERSION) {
			throw new CoordUnavailableError("the running omp daemon is of a build without it.");
		}
		let opened: { tunnel: DaemonTunnel; lease: string | undefined };
		try {
			opened = await openTunnel(
				daemon,
				{ kind: COORD_KIND, scope: GLOBAL_SCOPE, key: COORD_ROOM_KEY, label: "coordination room" },
				AbortSignal.timeout(ATTACH_TIMEOUT_MS),
			);
		} catch (error) {
			throw new CoordUnavailableError(toError(error).message);
		}
		const { tunnel, lease } = opened;
		// Mirroring the room never keeps the process alive.
		tunnel.unref();
		const attached: Attached = { daemon, tunnel, lease, offReconnect: () => {} };
		// Leases and tunnels die with the daemon connection.
		attached.offReconnect = daemon.onReconnect(() => this.#lost(attached));
		this.#attached = attached;
		const first = this.#until(state => state);
		tunnel.start(
			lineReader(message => {
				if (this.#attached !== attached || !isRecord(message)) return;
				const down = message as unknown as CoordDown;
				if (down.t === "state") this.#publish(down.state);
				else if (down.t === "evicted") {
					const { name, agent, by } = down;
					for (const listener of Array.from(this.#evictionListeners)) listener({ name, agent, by });
				} else if (down.t === "moved") this.#moves.get(down.nonce)?.resolve(down.id);
				else if (down.t === "refused") this.#moves.get(down.nonce)?.reject(new Error(down.reason));
			}),
			() => this.#lost(attached),
		);
		if (this.#hello) this.#emit(attached, this.#hello);
		try {
			await first;
		} catch (error) {
			this.#detach(attached);
			throw error;
		}
		return attached;
	}

	#publish(state: CoordState | undefined): void {
		const previous = this.#known;
		this.#state = state;
		if (state) this.#known = state;
		for (const listener of Array.from(this.#listeners)) {
			try {
				listener(state, previous);
			} catch (error) {
				logger.warn("coordination listener failed", { error: toError(error).message });
			}
		}
	}

	#detach(attached: Attached): boolean {
		if (this.#attached !== attached) return false;
		this.#attached = undefined;
		attached.offReconnect();
		attached.tunnel.close();
		if (attached.lease) void attached.daemon.release(attached.lease).catch(() => {});
		return true;
	}

	/** The tunnel closed under the link: forget the state and come back. */
	#lost(attached: Attached): void {
		if (!this.#detach(attached)) return;
		for (const move of this.#moves.values()) move.reject(new CoordUnavailableError("the connection closed first."));
		this.#publish(undefined);
		if (this.#stopped) return;
		clearTimeout(this.#rejoin);
		this.#rejoin = setTimeout(() => this.join(), REJOIN_DELAY_MS);
		this.#rejoin.unref();
	}
}

let link: CoordLink | undefined;

/** The {@link CoordLink} of this thread. */
export function coordLink(): CoordLink {
	link ??= new CoordLink();
	return link;
}

/** Replace this thread's link. Test-only. */
export function setCoordLinkForTests(replacement: CoordLink | undefined): void {
	link?.stop();
	link = replacement;
}
