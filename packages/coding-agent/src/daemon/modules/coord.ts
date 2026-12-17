/**
 * `coord` module: the room of the coordination protocol (`coord/protocol.ts`).
 *
 * One global unit. Every omp thread that coordinates attaches one tunnel; the
 * room keeps the mutexes and the motions and sends its whole state to every
 * tunnel after each change. It survives an in-place daemon re-exec: restored
 * claims belong to instances that are away until they attach again.
 */
import { isRecord, truncate } from "@oh-my-pi/pi-utils";
import {
	COORD_AWAY_GRACE_MS,
	COORD_KIND,
	COORD_VERSION,
	type CoordDown,
	type CoordHold,
	type CoordInstance,
	type CoordMotion,
	type CoordState,
	type CoordUp,
	isMutexName,
	MOTION_LINGER_MS,
	type MotionOutcome,
} from "../../coord/protocol";
import { lineReader } from "../../irc/mesh-protocol";
import type { DaemonModule, ModuleTunnel, ModuleUnit } from "../module";
import type { UnitPolicy } from "../protocol";

const POLICY: UnitPolicy = { hold: "leases", idleMs: 0, onIdle: "stop", restart: "no", survive: "exec" };

/** Longest reason or title the room keeps. */
const TEXT_MAX_CHARS = 200;

function clip(text: unknown): string | undefined {
	if (typeof text !== "string") return undefined;
	// Shown in every session's terminal and context: one line, no control characters.
	const line = text
		.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!line) return undefined;
	return truncate(line, TEXT_MAX_CHARS);
}

function emit(tunnel: ModuleTunnel, message: CoordDown): void {
	tunnel.send(`${JSON.stringify(message)}\n`);
}

interface Instance {
	pid: number;
	title?: string;
	project?: string;
	voter?: boolean;
	/** Attached tunnels. */
	tunnels: number;
	/** Runs out while {@link tunnels} is 0; then the instance's claims go. */
	away?: NodeJS.Timeout;
}

/** What {@link CoordRoom.snapshot} keeps across a daemon re-exec. */
export interface CoordRoomSnapshot {
	v: typeof COORD_VERSION;
	mutexes: [name: string, queue: CoordHold[]][];
	instances: Pick<Instance, "pid" | "title" | "project" | "voter">[];
	motions: CoordMotion[];
	motionSerial: number;
}

/** How a {@link CoordRoom} reaches its tunnels. */
export interface CoordRoomOut {
	/** The state changed. */
	changed(): void;
	/** Send `message` to every tunnel of instance `pid`. */
	tell(pid: number, message: CoordDown): void;
}

/** The room's state and rules, apart from its tunnels. */
export class CoordRoom {
	/** Per taken mutex: the claims on it in the order they came; the first holds it. */
	readonly #mutexes = new Map<string, CoordHold[]>();
	readonly #instances = new Map<number, Instance>();
	/** Open motions, and settled ones until their linger timer runs out. */
	readonly #motions = new Map<string, CoordMotion>();
	readonly #lingering = new Map<string, NodeJS.Timeout>();
	#motionSerial = 0;
	readonly #graceMs: number;
	readonly #lingerMs: number;
	readonly #out: CoordRoomOut;

	constructor(
		out: CoordRoomOut,
		graceMs = COORD_AWAY_GRACE_MS,
		restored?: CoordRoomSnapshot,
		lingerMs = MOTION_LINGER_MS,
	) {
		this.#out = out;
		this.#graceMs = graceMs;
		this.#lingerMs = lingerMs;
		if (restored?.v !== COORD_VERSION) return;
		for (const [name, queue] of restored.mutexes) this.#mutexes.set(name, queue);
		this.#motionSerial = restored.motionSerial;
		for (const motion of restored.motions) {
			this.#motions.set(motion.id, motion);
			if (motion.settledAt !== undefined) this.#linger(motion.id, motion.settledAt + lingerMs - Date.now());
		}
		// Nobody is attached yet: each instance has the grace period to come back.
		for (const instance of restored.instances) {
			this.#instances.set(instance.pid, { ...instance, tunnels: 0 });
			this.#leaveAfterGrace(instance.pid, instance.voter === true);
		}
	}

	/** A tunnel of instance `pid` attached. */
	attach(pid: number): void {
		const instance = this.#instance(pid);
		instance.tunnels++;
		if (instance.away) {
			clearTimeout(instance.away);
			instance.away = undefined;
			this.#out.changed();
		}
	}

	/** A tunnel of instance `pid` closed. */
	detach(pid: number): void {
		const instance = this.#instances.get(pid);
		if (!instance || instance.tunnels === 0) return;
		if (--instance.tunnels === 0) this.#leaveAfterGrace(pid);
	}

	handle(pid: number, message: CoordUp): void {
		switch (message.t) {
			case "hello": {
				const instance = this.#instance(pid);
				const wasVoter = instance.voter === true;
				instance.title = clip(message.title);
				instance.project = typeof message.project === "string" ? message.project : undefined;
				instance.voter = message.voter === true;
				// A session that stops answering motions leaves the ones already asking it.
				if (wasVoter && !instance.voter) {
					this.#unseat(pid);
					this.#reconcile();
				}
				this.#out.changed();
				return;
			}
			case "acquire": {
				if (!isMutexName(message.name) || typeof message.agent !== "string" || !message.agent) return;
				let queue = this.#mutexes.get(message.name);
				if (!queue) {
					queue = [];
					this.#mutexes.set(message.name, queue);
				}
				if (queue.some(hold => hold.pid === pid && hold.agent === message.agent)) return;
				const reason = clip(message.reason);
				queue.push({
					pid,
					agent: message.agent,
					...(reason ? { reason } : {}),
					since: Date.now(),
					...(message.motion === true ? { consent: "wanted" as const } : {}),
				});
				this.#reconcile();
				this.#out.changed();
				return;
			}
			case "release":
				this.#drop(hold => hold.pid === pid && hold.agent === message.agent, message.name);
				return;
			case "release-agent":
				this.#drop(hold => hold.pid === pid && hold.agent === message.agent);
				return;
			case "evict": {
				const queue = this.#mutexes.get(message.name);
				if (!queue) return;
				const evicted = queue.shift();
				if (evicted)
					this.#out.tell(evicted.pid, { t: "evicted", name: message.name, agent: evicted.agent, by: pid });
				if (queue.length === 0) this.#mutexes.delete(message.name);
				this.#reconcile();
				this.#out.changed();
				return;
			}
			case "move": {
				const nonce = typeof message.nonce === "string" ? message.nonce : undefined;
				const refuse = (reason: string): void => {
					if (nonce) this.#out.tell(pid, { t: "refused", nonce, reason });
				};
				const text = clip(message.text);
				if (!text || typeof message.agent !== "string" || !message.agent) {
					refuse("A motion needs an agent and the text of the action.");
					return;
				}
				for (const motion of this.#motions.values()) {
					if (
						motion.pid === pid &&
						motion.agent === message.agent &&
						motion.outcome === undefined &&
						motion.mutex === undefined
					) {
						refuse(`This agent's motion #${motion.id} is still open: "${motion.text}".`);
						return;
					}
				}
				const moved = this.#move(pid, message.agent, text);
				if (nonce) this.#out.tell(pid, { t: "moved", nonce, id: moved.id });
				this.#reconcile();
				this.#out.changed();
				return;
			}
			case "vote": {
				const motion = this.#motions.get(message.id);
				if (!motion || motion.outcome !== undefined || !motion.voters.includes(pid)) return;
				if (message.vote !== "aye" && message.vote !== "hold" && message.vote !== "nay") return;
				const reason = clip(message.reason);
				motion.ballots = motion.ballots.filter(ballot => ballot.pid !== pid);
				motion.ballots.push({ pid, vote: message.vote, ...(reason ? { reason } : {}), at: Date.now() });
				this.#reconcile();
				this.#out.changed();
				return;
			}
			case "withdraw":
			case "force": {
				const motion = this.#motions.get(message.id);
				if (!motion || motion.outcome !== undefined) return;
				if (
					message.t === "withdraw" &&
					(motion.pid !== pid || (message.agent !== undefined && motion.agent !== message.agent))
				)
					return;
				this.#settle(motion, message.t === "force" ? "forced" : "withdrawn", pid);
				this.#reconcile();
				this.#out.changed();
				return;
			}
		}
	}

	state(): CoordState {
		const mutexes = Array.from(this.#mutexes, ([name, [holder, ...waiters]]) => ({ name, holder, waiters }));
		const instances = Array.from(this.#instances.values(), (instance): CoordInstance => {
			const { pid, title, project } = instance;
			return {
				pid,
				...(title ? { title } : {}),
				...(project ? { project } : {}),
				...(instance.tunnels === 0 ? { away: true } : {}),
				...(instance.voter ? { voter: true } : {}),
			};
		});
		return { mutexes, instances, motions: Array.from(this.#motions.values()) };
	}

	/** Claims or open motions exist: the unit must outlive a moment with no tunnel. */
	busy(): boolean {
		if (this.#mutexes.size > 0) return true;
		for (const motion of this.#motions.values()) if (motion.outcome === undefined) return true;
		return false;
	}

	snapshot(): CoordRoomSnapshot {
		return {
			v: COORD_VERSION,
			mutexes: Array.from(this.#mutexes),
			instances: Array.from(this.#instances.values(), ({ pid, title, project, voter }) => ({
				pid,
				title,
				project,
				voter,
			})),
			motions: Array.from(this.#motions.values()),
			motionSerial: this.#motionSerial,
		};
	}

	/** Stop the timers. */
	dispose(): void {
		for (const instance of this.#instances.values()) clearTimeout(instance.away);
		for (const timer of this.#lingering.values()) clearTimeout(timer);
	}

	#instance(pid: number): Instance {
		let instance = this.#instances.get(pid);
		if (!instance) {
			instance = { pid, tunnels: 0 };
			this.#instances.set(pid, instance);
		}
		return instance;
	}

	/** `keepSeat`: a restored voter keeps its seat for the grace period, so a motion moved before it rejoins still asks it. */
	#leaveAfterGrace(pid: number, keepSeat = false): void {
		const instance = this.#instances.get(pid);
		if (!instance) return;
		// With no claim there is nothing to come back to.
		if (!keepSeat && !this.#claims(pid)) {
			this.#instances.delete(pid);
			this.#out.changed();
			return;
		}
		instance.away = setTimeout(() => {
			this.#instances.delete(pid);
			for (const motion of this.#motions.values()) {
				if (motion.outcome === undefined && motion.pid === pid) this.#settle(motion, "withdrawn", pid);
			}
			this.#unseat(pid);
			this.#drop(hold => hold.pid === pid);
			this.#reconcile();
			this.#out.changed();
		}, this.#graceMs);
		instance.away.unref();
		this.#out.changed();
	}

	/** Remove instance `pid` from the voters of every open motion. */
	#unseat(pid: number): void {
		for (const motion of this.#motions.values()) {
			if (motion.outcome === undefined && motion.voters.includes(pid)) {
				motion.voters = motion.voters.filter(voter => voter !== pid);
			}
		}
	}

	/** Whether instance `pid` has something to come back to: a claim, an open motion, or a seat in one. */
	#claims(pid: number): boolean {
		for (const queue of this.#mutexes.values()) if (queue.some(hold => hold.pid === pid)) return true;
		for (const motion of this.#motions.values()) {
			if (motion.outcome === undefined && (motion.pid === pid || motion.voters.includes(pid))) return true;
		}
		return false;
	}

	/** Open a motion of `agent` of instance `pid`, asking every other voter the room knows. */
	#move(pid: number, agent: string, text: string, mutex?: string): CoordMotion {
		const voters: number[] = [];
		for (const instance of this.#instances.values())
			if (instance.voter && instance.pid !== pid) voters.push(instance.pid);
		const motion: CoordMotion = {
			id: String(++this.#motionSerial),
			pid,
			agent,
			text,
			since: Date.now(),
			...(mutex ? { mutex } : {}),
			voters,
			ballots: [],
		};
		this.#motions.set(motion.id, motion);
		return motion;
	}

	#settle(motion: CoordMotion, outcome: MotionOutcome, by?: number): void {
		motion.outcome = outcome;
		motion.settledAt = Date.now();
		if (by !== undefined && outcome !== "carried" && outcome !== "failed") motion.by = by;
		this.#linger(motion.id, this.#lingerMs);
	}

	#linger(id: string, ms: number): void {
		const timer = setTimeout(
			() => {
				this.#lingering.delete(id);
				if (this.#motions.delete(id)) this.#out.changed();
			},
			Math.max(0, ms),
		);
		timer.unref();
		this.#lingering.set(id, timer);
	}

	/**
	 * Bring motions and claims back in step after any change: count the
	 * answers, grant or drop the claim a settled motion was for, withdraw a
	 * motion whose claim is gone, and ask for the claim that is now first.
	 */
	#reconcile(): void {
		// Each pass settles a motion or advances a line, so the passes end.
		for (let moved = true; moved;) {
			moved = false;
			for (const motion of this.#motions.values()) {
				const queue = motion.mutex === undefined ? undefined : this.#mutexes.get(motion.mutex);
				const head = queue?.[0];
				// By id: a claim the same agent made again later has a motion of its own.
				const claimed = head?.motion === motion.id;
				if (motion.outcome === undefined) {
					if (motion.mutex !== undefined && !claimed) this.#settle(motion, "withdrawn", motion.pid);
					else if (motion.ballots.some(ballot => ballot.vote === "nay" && motion.voters.includes(ballot.pid)))
						this.#settle(motion, "failed");
					else if (
						motion.voters.every(voter =>
							motion.ballots.some(ballot => ballot.pid === voter && ballot.vote === "aye"),
						)
					)
						this.#settle(motion, "carried");
					else continue;
					moved = true;
				}
				if (!claimed || !queue || !head) continue;
				// The claim this motion was for: held now, or out of the line.
				moved = true;
				if (motion.outcome === "carried" || motion.outcome === "forced") {
					head.consent = "given";
					delete head.motion;
				} else if (queue.length === 1) this.#mutexes.delete(motion.mutex!);
				else queue.shift();
			}
			for (const [name, queue] of this.#mutexes) {
				const head = queue[0];
				if (head?.consent !== "wanted") continue;
				head.consent = "asked";
				head.motion = this.#move(head.pid, head.agent, head.reason ?? `hold mutex ${name}`, name).id;
				moved = true;
			}
		}
	}

	/** Remove the claims `matches` accepts, on `name` or on every mutex. */
	#drop(matches: (hold: CoordHold) => boolean, name?: string): void {
		let dropped = false;
		for (const [key, queue] of this.#mutexes) {
			if (name !== undefined && key !== name) continue;
			const kept = queue.filter(hold => !matches(hold));
			if (kept.length === queue.length) continue;
			dropped = true;
			// Deleting the current Map entry while iterating is safe.
			if (kept.length === 0) this.#mutexes.delete(key);
			else this.#mutexes.set(key, kept);
		}
		if (!dropped) return;
		this.#reconcile();
		this.#out.changed();
	}
}

class CoordUnit implements ModuleUnit {
	label = "coordination room";
	readonly ready = Promise.resolve();
	readonly exited: Promise<{ exitCode?: number; reason?: string }>;
	readonly #exit = Promise.withResolvers<{ exitCode?: number; reason?: string }>();
	readonly #tunnels = new Set<ModuleTunnel>();
	readonly #room: CoordRoom;
	#broadcastQueued = false;

	constructor(restored?: CoordRoomSnapshot) {
		this.exited = this.#exit.promise;
		this.#room = new CoordRoom(
			{
				changed: () => this.#scheduleBroadcast(),
				tell: (pid, message) => {
					for (const tunnel of this.#tunnels) if (tunnel.client.pid === pid) emit(tunnel, message);
				},
			},
			COORD_AWAY_GRACE_MS,
			restored,
		);
	}

	pids(): number[] {
		return [];
	}

	busy(): boolean {
		return this.#room.busy();
	}

	attach(tunnel: ModuleTunnel): void {
		const pid = tunnel.client.pid;
		this.#tunnels.add(tunnel);
		this.#room.attach(pid);
		tunnel.start(
			lineReader(message => {
				if (isRecord(message)) this.#room.handle(pid, message as unknown as CoordUp);
			}),
			() => {
				if (!this.#tunnels.delete(tunnel)) return;
				this.#room.detach(pid);
			},
		);
		this.#send(tunnel);
	}

	snapshot(): CoordRoomSnapshot {
		return this.#room.snapshot();
	}

	async stop(reason: string): Promise<void> {
		this.#room.dispose();
		const tunnels = Array.from(this.#tunnels);
		this.#tunnels.clear();
		for (const tunnel of tunnels) tunnel.close();
		this.#exit.resolve({ reason });
	}

	/** Send the state once per microtask, however many changes land in it. */
	#scheduleBroadcast(): void {
		if (this.#broadcastQueued) return;
		this.#broadcastQueued = true;
		queueMicrotask(() => {
			this.#broadcastQueued = false;
			for (const tunnel of this.#tunnels) this.#send(tunnel);
		});
	}

	#send(tunnel: ModuleTunnel): void {
		emit(tunnel, { t: "state", state: this.#room.state() });
	}
}

/** Coordination room, one global unit (key: `COORD_ROOM_KEY`). */
export const coordModule: DaemonModule = {
	kind: COORD_KIND,
	version: COORD_VERSION,
	policy: () => POLICY,
	open: () => new CoordUnit(),
	restore: async (_context, _request, state) => new CoordUnit(state as CoordRoomSnapshot),
};
