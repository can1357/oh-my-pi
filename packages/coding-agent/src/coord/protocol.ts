/**
 * Wire protocol of the coordination room: what agents of every omp instance on
 * one machine settle among themselves about resources they share (a server, a
 * GPU, a deploy), through the daemon's `coord` room unit.
 *
 * - A mutex is a named lock one agent holds while the others wait in line.
 * - A motion is an action one instance announces and every other interactive
 *   instance answers: `aye`, `hold` (not yet, with the reason) or `nay`.
 *   It carries once all of them said `aye` and fails on the first `nay`.
 *
 * Each thread that coordinates attaches one tunnel (LF-delimited JSON). The
 * room answers every change with its whole state, so a client never tracks
 * deltas: what it holds, waits for or owes an answer to is what the latest
 * state says.
 *
 * A claim belongs to one agent of one instance (`pid` + agent id). It is given
 * back when that agent releases it, when its instance says the agent ended, or
 * {@link COORD_AWAY_GRACE_MS} after the instance's last tunnel closed, which
 * leaves a relaunching omp (same pid) time to come back to what it held, moved
 * or was asked.
 *
 * Implementations: `daemon/modules/coord.ts` (room), `coord/link.ts` (client).
 */

/** Daemon module kind and `caps` key. */
export const COORD_KIND = "coord";
/** Bumped on incompatible changes to the messages below. */
export const COORD_VERSION = 2;
/** Key of the one room unit, in the global scope. */
export const COORD_ROOM_KEY = "room";
/** How long an instance with no tunnel keeps its mutexes, its motion and its seat in open motions. */
export const COORD_AWAY_GRACE_MS = 60_000;
/** How long a settled motion stays in the state, for its mover and the widgets. */
export const MOTION_LINGER_MS = 120_000;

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
	/**
	 * Set when the mutex also needs a motion: `wanted` while the claim waits in
	 * line, `asked` while it is first and its motion is open, `given` once that
	 * carried. A claim that is `wanted` or `asked` does not hold the mutex yet.
	 */
	consent?: "wanted" | "asked" | "given";
	/** While `asked`: the motion open for this claim. */
	motion?: string;
}

/** Whether the claim at the head of a line holds its mutex: no motion needed, or it carried. */
export function holdGranted(hold: CoordHold): boolean {
	return hold.consent === undefined || hold.consent === "given";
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
	/** An interactive session whose main agent answers motions. */
	voter?: true;
}

export type MotionVote = "aye" | "hold" | "nay";

/** How a motion ended; `forced` is an operator carrying it over missing or contrary answers. */
export type MotionOutcome = "carried" | "failed" | "withdrawn" | "forced";

/** The latest answer of one instance. */
export interface CoordBallot {
	pid: number;
	vote: MotionVote;
	reason?: string;
	at: number;
}

/** An action announced to every interactive instance, open or settled within {@link MOTION_LINGER_MS}. */
export interface CoordMotion {
	id: string;
	/** The instance that moved it, and its agent. */
	pid: number;
	agent: string;
	/** What the mover is about to do. */
	text: string;
	since: number;
	/** The mutex this motion grants when it carries. */
	mutex?: string;
	/** The instances asked: the voters attached when it was moved, less those that left. */
	voters: number[];
	ballots: CoordBallot[];
	outcome?: MotionOutcome;
	settledAt?: number;
	/** `forced` and `withdrawn`: the instance whose operator or agent did it. */
	by?: number;
}

/** Everything the room holds. */
export interface CoordState {
	mutexes: CoordMutex[];
	instances: CoordInstance[];
	motions: CoordMotion[];
}

/** Client → room. The sender's pid is the tunnel's, never the message's. */
export type CoordUp =
	| { t: "hello"; title?: string; project?: string; voter?: boolean }
	/** `motion`: the claim holds the mutex only after a motion for it carried. */
	| { t: "acquire"; name: string; agent: string; reason?: string; motion?: boolean }
	/** Give a held mutex back, or leave its line. */
	| { t: "release"; name: string; agent: string }
	/** The agent ended: everything it held or waited for goes. */
	| { t: "release-agent"; agent: string }
	/** An operator takes the mutex from whoever holds it. */
	| { t: "evict"; name: string }
	/** Announce `text`; refused while `agent` of the instance has an open motion of its own that grants no mutex. `nonce` names the answer, `moved` or `refused`. */
	| { t: "move"; agent: string; text: string; nonce?: string }
	| { t: "vote"; id: string; vote: MotionVote; reason?: string }
	/** The mover takes its motion back; with `agent`, only the motion of that agent of the instance. */
	| { t: "withdraw"; id: string; agent?: string }
	/** An operator carries the motion whatever the answers. */
	| { t: "force"; id: string };

/** Room → client. */
export type CoordDown =
	/** The state after every change, and once on attach. */
	| { t: "state"; state: CoordState }
	/** To the instance that held `name`: the operator of instance `by` took it from `agent`. */
	| { t: "evicted"; name: string; agent: string; by: number }
	/** To the instance that sent `move` with `nonce`: the motion it opened. */
	| { t: "moved"; nonce: string; id: string }
	/** To the instance that sent `move` with `nonce`: why the room did not open it. */
	| { t: "refused"; nonce: string; reason: string };
