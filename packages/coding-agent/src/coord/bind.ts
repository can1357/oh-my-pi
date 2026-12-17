/**
 * What a main session does for the coordination room: it names this instance,
 * tells an agent when someone starts waiting for a mutex it holds or when an
 * operator took one from it, and gives back the mutexes of a subagent that
 * ended. An interactive session also puts the motions of other instances to
 * its main agent. Worker threads only take and release (`tools/mutex.ts`).
 */
import { logger, prompt, toError } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { canonicalProjectDir } from "../daemon/client";
import { IrcBus } from "../irc/bus";
import { formatPeerAddress } from "../irc/mesh-protocol";
import motionHoldDueTemplate from "../prompts/system/motion-hold-due.md" with { type: "text" };
import motionIncomingTemplate from "../prompts/system/motion-incoming.md" with { type: "text" };
import motionOutcomeTemplate from "../prompts/system/motion-outcome.md" with { type: "text" };
import mutexContendedTemplate from "../prompts/system/mutex-contended.md" with { type: "text" };
import mutexEvictedTemplate from "../prompts/system/mutex-evicted.md" with { type: "text" };
import { MAIN_AGENT_ID } from "../registry/agent-hub-types";
import { AgentRegistry } from "../registry/agent-registry";
import type { AgentSession } from "../session/agent-session";
import { holdLabel, instanceLabel } from "./format";
import { descendsFrom } from "./guard";
import { type CoordEviction, type CoordLink, coordLink } from "./link";
import { castByOperator, MOTION_TOOL, motionKey, motionProceeds, moverLabel, owedMotions } from "./motions";
import type { CoordHold, CoordMotion, CoordState } from "./protocol";
import { cfgMotionEnabled, cfgMutexEnabled } from "./settings";

/** Times a session that voted `hold` is asked again once it sits idle. */
const HOLD_NUDGE_LIMIT = 3;
/** How long the main agent must have been idle before a `hold` of its is taken up again. */
const IDLE_SETTLE_MS = 1_000;

const sameClaim = (left: CoordHold, right: CoordHold): boolean => left.pid === right.pid && left.agent === right.agent;

/** How an agent of this instance addresses the agent behind `hold`: a local id, or a mesh address. */
function claimAddress(hold: CoordHold, selfPid: number): string {
	if (hold.pid === selfPid) return hold.agent;
	return formatPeerAddress({ pid: hold.pid, ...(hold.agent === MAIN_AGENT_ID ? {} : { id: hold.agent }) });
}

/**
 * The waiters each holder of this instance has not been told about: those that
 * joined a line since `previous`, and the whole line of a mutex just granted.
 * `owns` limits it to the holders a session answers for, when several sessions
 * of one process share the instance.
 */
export function newContention(
	state: CoordState,
	previous: CoordState | undefined,
	selfPid: number,
	owns: (agent: string) => boolean = () => true,
): { name: string; holder: CoordHold; waiters: CoordHold[] }[] {
	const contended: { name: string; holder: CoordHold; waiters: CoordHold[] }[] = [];
	for (const mutex of state.mutexes) {
		if (mutex.holder.pid !== selfPid || mutex.waiters.length === 0 || !owns(mutex.holder.agent)) continue;
		const before = previous?.mutexes.find(candidate => candidate.name === mutex.name);
		const known = before && sameClaim(before.holder, mutex.holder) ? before.waiters : [];
		const waiters = mutex.waiters.filter(waiter => !known.some(seen => sameClaim(seen, waiter)));
		if (waiters.length > 0) contended.push({ name: mutex.name, holder: mutex.holder, waiters });
	}
	return contended;
}

/** Send `body` to agent `to` of this instance; resolves false when it did not reach it. */
function notify(from: string, to: string, body: string, progress?: boolean): Promise<boolean> {
	return IrcBus.global()
		.send({ from, to, body, localOnly: true, ...(progress ? { progress } : {}) })
		.then(
			receipt => {
				if (receipt.outcome !== "failed") return true;
				logger.debug("coordination notice not delivered", { to, error: receipt.error });
				return false;
			},
			error => {
				logger.debug("coordination notice failed", { to, error: toError(error).message });
				return false;
			},
		);
}

/** The motions that settled between `previous` and `state` among those instance `pid` was asked. */
export function settledMotions(state: CoordState, previous: CoordState | undefined, pid: number): CoordMotion[] {
	return state.motions.filter(
		motion =>
			motion.outcome !== undefined &&
			motion.voters.includes(pid) &&
			previous?.motions.find(before => before.id === motion.id)?.outcome === undefined &&
			previous?.motions.some(before => before.id === motion.id) === true,
	);
}

/** What a {@link MotionDesk} needs of the session it speaks to. */
export interface MotionDeskHost {
	/** Whether the main agent is in a turn. */
	mainRunning(): boolean;
	/** Background jobs and subagents of the session still running. */
	runningJobs(): number;
	/** Send `body` to the main agent as coming from `from`; `quiet` never interrupts. Resolves false when it did not arrive. */
	send(from: string, body: string, quiet?: boolean): Promise<boolean>;
}

/** Puts motions to this instance's main agent and remembers what it was sent, so nothing is sent twice. */
export class MotionDesk {
	/** Motions put to the main agent, by {@link motionKey}. */
	readonly #asked = new Set<string>();
	/** Per motion held, by {@link motionKey}: how often the idle main agent was asked again, and whether the next idle is the end of that asking turn. */
	readonly #nudges = new Map<string, { count: number; answering: boolean }>();
	readonly #link: CoordLink;
	readonly #host: MotionDeskHost;

	constructor(link: CoordLink, host: MotionDeskHost) {
		this.#link = link;
		this.#host = host;
	}

	#moverAddress(motion: CoordMotion): string {
		return formatPeerAddress({ pid: motion.pid, ...(motion.agent === MAIN_AGENT_ID ? {} : { id: motion.agent }) });
	}

	onState(state: CoordState, previous: CoordState | undefined): void {
		const link = this.#link;
		for (const motion of owedMotions(state, link.pid)) {
			const key = motionKey(motion);
			if (this.#asked.has(key)) continue;
			this.#asked.add(key);
			const body = prompt.render(motionIncomingTemplate, {
				id: motion.id,
				mover: moverLabel(state, motion, link.pid),
				mutex: motion.mutex,
				text: motion.text,
				others: motion.voters.length - 1,
			});
			// Undelivered: the next state change tries again.
			void this.#host.send(this.#moverAddress(motion), body).then(delivered => {
				if (!delivered) this.#asked.delete(key);
			});
		}
		// A busy main agent reads the outcome at its next step; an idle one is not woken for it.
		if (!this.#host.mainRunning()) return;
		for (const motion of settledMotions(state, previous, link.pid)) {
			const body = prompt.render(motionOutcomeTemplate, {
				id: motion.id,
				mover: moverLabel(state, motion, link.pid),
				text: motion.text,
				outcome: motion.outcome,
				by: motion.by === undefined ? undefined : instanceLabel(state, motion.by, link.pid),
				proceeds: motionProceeds(motion),
			});
			void this.#host.send(this.#moverAddress(motion), body, true);
		}
	}

	/**
	 * The main agent went idle: a `hold` it gave with nothing running any more
	 * is due for its `aye`. The idle that ends the turn this asking starts is
	 * passed over, so a session that holds again is asked next after other work.
	 */
	onMainIdle(): void {
		const link = this.#link;
		const state = link.state;
		if (!state || this.#host.runningJobs() > 0) return;
		for (const motion of state.motions) {
			const mine = motion.ballots.find(ballot => ballot.pid === link.pid);
			if (motion.outcome !== undefined || mine?.vote !== "hold" || !motion.voters.includes(link.pid)) continue;
			// A hold the operator gave is the operator's to lift.
			if (castByOperator(motion)) continue;
			const key = motionKey(motion);
			const nudges = this.#nudges.get(key) ?? { count: 0, answering: false };
			this.#nudges.set(key, nudges);
			if (nudges.answering) {
				nudges.answering = false;
				continue;
			}
			if (nudges.count >= HOLD_NUDGE_LIMIT) continue;
			nudges.count++;
			nudges.answering = true;
			const body = prompt.render(motionHoldDueTemplate, {
				id: motion.id,
				mover: moverLabel(state, motion, link.pid),
				text: motion.text,
				reason: mine.reason,
			});
			void this.#host.send(this.#moverAddress(motion), body);
		}
	}
}

function onState(
	link: CoordLink,
	state: CoordState | undefined,
	previous: CoordState | undefined,
	owns: (agent: string) => boolean,
): void {
	if (!state) return;
	for (const { name, holder, waiters } of newContention(state, previous, link.pid, owns)) {
		const self = { pid: link.pid, agent: holder.agent };
		void notify(
			claimAddress(waiters[0]!, link.pid),
			holder.agent,
			prompt.render(mutexContendedTemplate, {
				mutex: name,
				waiters: waiters.map(waiter => holdLabel(state, waiter, self)).join(", "),
				plural: waiters.length > 1,
				reason: waiters.length === 1 ? waiters[0]!.reason : undefined,
			}),
		);
	}
}

function onEvicted(link: CoordLink, eviction: CoordEviction, owns: (agent: string) => boolean): void {
	if (!owns(eviction.agent)) return;
	void notify(
		String(eviction.by),
		eviction.agent,
		prompt.render(mutexEvictedTemplate, {
			mutex: eviction.name,
			by: instanceLabel(link.state, eviction.by, link.pid),
		}),
	);
}

/** How a session takes part in the room. */
export interface CoordinationOptions {
	/** A person sits at the session: its main agent is asked motions. Headless, RPC and ACP sessions only take and release mutexes. */
	interactive: boolean;
	/** The process serves other sessions too (ACP): closing this one gives back the mutexes of its main agent. */
	sharesProcess?: boolean;
}

/**
 * Join the room as `session` while `mutex.enabled` or `motion.enabled` is set.
 * An interactive session whose main agent can run the motion tool also
 * answers motions. Returns the unbind.
 */
export function bindCoordination(
	projectDir: string,
	settings: Settings,
	session: AgentSession,
	options: CoordinationOptions,
): () => void {
	let unbind: (() => void) | undefined;
	let announce = (): void => {};
	let announceWhenToolsSettle = (): void => {};
	const self = session.getAgentId() ?? MAIN_AGENT_ID;
	const apply = (): void => {
		if (!cfgMotionEnabled.get(settings) && !cfgMutexEnabled.get(settings)) {
			// Leave the seat: a session that no longer answers motions must not be asked them.
			announce();
			unbind?.();
			unbind = undefined;
			return;
		}
		if (unbind) {
			announce();
			announceWhenToolsSettle();
			return;
		}
		const link = coordLink();
		const registry = AgentRegistry.global();
		// Sessions of one process share the instance: each tells only the agents that are its own.
		const owns = (agent: string): boolean => descendsFrom(agent, self, registry);
		/** Whether this session is asked motions: the setting is on and its main agent has the tool to answer. */
		const canVote = (): boolean =>
			options.interactive && cfgMotionEnabled.get(settings) && session.getEnabledToolNames().includes(MOTION_TOOL);
		let announcedVoter: boolean | undefined;
		let running = session.isStreaming;
		let settling: NodeJS.Timeout | undefined;
		const desk = new MotionDesk(link, {
			mainRunning: () => running,
			runningJobs: () => session.getAsyncJobTree({ recentLimit: 0 })?.running.length ?? 0,
			send: (from, body, quiet) => notify(from, MAIN_AGENT_ID, body, quiet),
		});
		let project: string | undefined;
		announce = (): void => {
			announcedVoter = canVote();
			// Only an interactive session names the instance; the sessions of a headless host share it.
			const title = options.interactive ? session.sessionManager.getSessionName() : undefined;
			link.announce({ title, project, voter: announcedVoter });
		};
		announceWhenToolsSettle = (): void => {
			// The session adds or drops the motion tool under its registry lock after the setting changed.
			void session
				.runToolRegistryMutation(async () => {})
				.then(
					() => {
						if (unbind && canVote() !== announcedVoter) announce();
					},
					() => {},
				);
		};
		const subscriptions = [
			link.onChange((state, previous) => {
				onState(link, state, previous, owns);
				if (state && options.interactive && cfgMotionEnabled.get(settings)) desk.onState(state, previous);
			}),
			link.onEvicted(eviction => onEvicted(link, eviction, owns)),
			session.sessionManager.onSessionNameChanged(announce),
			session.registerSessionChangeCallback(announce),
			// A subagent's mutexes end with its run; the main agent keeps its own between turns.
			registry.onChange(event => {
				if (event.ref.kind !== "sub") return;
				if (event.type === "removed" || (event.type === "status_changed" && event.ref.status !== "running")) {
					link.releaseAgent(event.ref.id);
				}
			}),
			session.subscribeRunState(state => {
				running = state === "running";
				// The tools of the session may have changed since the last announcement.
				if (canVote() !== announcedVoter) announce();
				clearTimeout(settling);
				if (running || !options.interactive || !cfgMotionEnabled.get(settings)) return;
				// The run is still closing, and a queued message may open the next one at once.
				settling = setTimeout(() => {
					if (!running) desk.onMainIdle();
				}, IDLE_SETTLE_MS);
				settling.unref();
			}),
			() => clearTimeout(settling),
		];
		unbind = () => {
			for (const unsubscribe of subscriptions) unsubscribe();
		};
		wasBound = true;
		announce();
		announceWhenToolsSettle();
		// A headless session attaches when its tools first need the room.
		if (options.interactive) link.join();
		void canonicalProjectDir(projectDir).then(
			dir => {
				project = dir;
				if (unbind) announce();
			},
			() => {},
		);
	};
	// Releasing connects, and a session that never joined the room has nothing in it.
	let wasBound = false;
	const unlisten = [cfgMutexEnabled.listen(settings, apply), cfgMotionEnabled.listen(settings, apply)];
	apply();
	return () => {
		for (const off of unlisten) off();
		unbind?.();
		unbind = undefined;
		// Its agent's claims would hold for as long as the process runs, with the tunnel still open.
		if (options.sharesProcess && wasBound) coordLink().releaseAgent(self);
	};
}
