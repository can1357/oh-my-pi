/**
 * `coord` module: the room of the coordination protocol (`coord/protocol.ts`).
 *
 * One global unit. Every omp thread that coordinates attaches one tunnel; the
 * room keeps the mutexes and sends its whole state to every tunnel after each
 * change. It survives an in-place daemon re-exec: restored claims belong to
 * instances that are away until they attach again.
 */
import { isRecord, truncate } from "@oh-my-pi/pi-utils";
import {
	COORD_AWAY_GRACE_MS,
	COORD_KIND,
	COORD_VERSION,
	type CoordDown,
	type CoordHold,
	type CoordInstance,
	type CoordState,
	type CoordUp,
	isMutexName,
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
	/** Attached tunnels. */
	tunnels: number;
	/** Runs out while {@link tunnels} is 0; then the instance's claims go. */
	away?: NodeJS.Timeout;
}

/** What {@link CoordRoom.snapshot} keeps across a daemon re-exec. */
export interface CoordRoomSnapshot {
	v: typeof COORD_VERSION;
	mutexes: [name: string, queue: CoordHold[]][];
	instances: Pick<Instance, "pid" | "title" | "project">[];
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
	readonly #graceMs: number;
	readonly #out: CoordRoomOut;

	constructor(out: CoordRoomOut, graceMs = COORD_AWAY_GRACE_MS, restored?: CoordRoomSnapshot) {
		this.#out = out;
		this.#graceMs = graceMs;
		if (restored?.v !== COORD_VERSION) return;
		for (const [name, queue] of restored.mutexes) this.#mutexes.set(name, queue);
		// Nobody is attached yet: each instance has the grace period to come back.
		for (const instance of restored.instances) {
			this.#instances.set(instance.pid, { ...instance, tunnels: 0 });
			this.#leaveAfterGrace(instance.pid);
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
				instance.title = clip(message.title);
				instance.project = typeof message.project === "string" ? message.project : undefined;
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
				queue.push({ pid, agent: message.agent, ...(reason ? { reason } : {}), since: Date.now() });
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
			};
		});
		return { mutexes, instances };
	}

	/** Claims exist: the unit must outlive a moment with no tunnel. */
	busy(): boolean {
		return this.#mutexes.size > 0;
	}

	snapshot(): CoordRoomSnapshot {
		return {
			v: COORD_VERSION,
			mutexes: Array.from(this.#mutexes),
			instances: Array.from(this.#instances.values(), ({ pid, title, project }) => ({ pid, title, project })),
		};
	}

	/** Stop the grace timers. */
	dispose(): void {
		for (const instance of this.#instances.values()) clearTimeout(instance.away);
	}

	#instance(pid: number): Instance {
		let instance = this.#instances.get(pid);
		if (!instance) {
			instance = { pid, tunnels: 0 };
			this.#instances.set(pid, instance);
		}
		return instance;
	}

	#leaveAfterGrace(pid: number): void {
		const instance = this.#instances.get(pid);
		if (!instance) return;
		// With no claim there is nothing to come back to.
		if (!this.#claims(pid)) {
			this.#instances.delete(pid);
			this.#out.changed();
			return;
		}
		instance.away = setTimeout(() => {
			this.#instances.delete(pid);
			this.#drop(hold => hold.pid === pid);
			this.#out.changed();
		}, this.#graceMs);
		instance.away.unref();
		this.#out.changed();
	}

	#claims(pid: number): boolean {
		for (const queue of this.#mutexes.values()) if (queue.some(hold => hold.pid === pid)) return true;
		return false;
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
		if (dropped) this.#out.changed();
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
