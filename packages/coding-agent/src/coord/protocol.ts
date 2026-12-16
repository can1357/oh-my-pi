/**
 * Wire protocol of the coordination room: named mutexes that agents of every
 * omp instance on one machine take on resources they share (a server, a GPU,
 * a deploy), through the daemon's `coord` room unit.
 *
 * Each thread that coordinates attaches one tunnel (LF-delimited JSON). The
 * room answers every change with its whole state, so a client never tracks
 * deltas: what it holds or waits for is what the latest state says.
 *
 * A mutex belongs to one agent of one instance (`pid` + agent id). It is given
 * back when that agent releases it, when its instance says the agent ended, or
 * {@link COORD_AWAY_GRACE_MS} after the instance's last tunnel closed, which
 * leaves a relaunching omp (same pid) time to come back to what it held.
 *
 * Implementations: `daemon/modules/coord.ts` (room), `coord/link.ts` (client).
 */

/** Daemon module kind and `caps` key. */
export const COORD_KIND = "coord";
/** Bumped on incompatible changes to the messages below. */
export const COORD_VERSION = 1;
/** Key of the one room unit, in the global scope. */
export const COORD_ROOM_KEY = "room";
/** How long an instance with no tunnel keeps its mutexes. */
export const COORD_AWAY_GRACE_MS = 60_000;

/** A mutex name: a word of letters, digits and `. _ : / -`, at most 64 characters. */
const MUTEX_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/;

/** Whether `name` can name a mutex. */
export function isMutexName(name: string): boolean {
	return MUTEX_NAME_RE.test(name);
}

/** One agent's claim on a mutex: the holder's, or a waiter's place in line. */
export interface CoordHold {
	pid: number;
	/** Agent id inside that instance. */
	agent: string;
	/** Why the agent wants the mutex, in its words. */
	reason?: string;
	/** When it asked. */
	since: number;
}

/** A taken mutex. A free one is not listed. */
export interface CoordMutex {
	name: string;
	holder: CoordHold;
	/** In the order they asked; the first is next. */
	waiters: CoordHold[];
}

/** An omp instance the room knows. */
export interface CoordInstance {
	pid: number;
	/** Title of its root session. */
	title?: string;
	/** Canonical project directory it runs in. */
	project?: string;
	/** No tunnel right now: it left, or it is relaunching. */
	away?: true;
}

/** Everything the room holds. */
export interface CoordState {
	mutexes: CoordMutex[];
	instances: CoordInstance[];
}

/** Client → room. The sender's pid is the tunnel's, never the message's. */
export type CoordUp =
	| { t: "hello"; title?: string; project?: string }
	| { t: "acquire"; name: string; agent: string; reason?: string }
	/** Give a held mutex back, or leave its line. */
	| { t: "release"; name: string; agent: string }
	/** The agent ended: everything it held or waited for goes. */
	| { t: "release-agent"; agent: string }
	/** An operator takes the mutex from whoever holds it. */
	| { t: "evict"; name: string };

/** Room → client. */
export type CoordDown =
	/** The state after every change, and once on attach. */
	| { t: "state"; state: CoordState }
	/** To the instance that held `name`: the operator of instance `by` took it from `agent`. */
	| { t: "evicted"; name: string; agent: string; by: number };
