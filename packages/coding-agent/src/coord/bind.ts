/**
 * What a main session does for the coordination room: it names this instance,
 * tells an agent when someone starts waiting for a mutex it holds or when an
 * operator took one from it, and gives back the mutexes of a subagent that
 * ended. Worker threads only take and release (`tools/mutex.ts`).
 */
import { logger, prompt, toError } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { canonicalProjectDir } from "../daemon/client";
import { IrcBus } from "../irc/bus";
import { formatPeerAddress } from "../irc/mesh-protocol";
import mutexContendedTemplate from "../prompts/system/mutex-contended.md" with { type: "text" };
import mutexEvictedTemplate from "../prompts/system/mutex-evicted.md" with { type: "text" };
import { MAIN_AGENT_ID } from "../registry/agent-hub-types";
import { AgentRegistry } from "../registry/agent-registry";
import type { AgentSession } from "../session/agent-session";
import { holdLabel, instanceLabel } from "./format";
import { descendsFrom } from "./guard";
import { type CoordEviction, type CoordLink, coordLink } from "./link";
import type { CoordHold, CoordState } from "./protocol";
import { cfgMutexEnabled } from "./settings";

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

function notify(from: string, to: string, body: string): void {
	void IrcBus.global()
		.send({ from, to, body, localOnly: true })
		.then(receipt => {
			if (receipt.outcome === "failed")
				logger.debug("coordination notice not delivered", { to, error: receipt.error });
		})
		.catch(error => logger.debug("coordination notice failed", { to, error: toError(error).message }));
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
		notify(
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
	notify(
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
	/** A person sits at the session. Headless, RPC and ACP sessions only take and release mutexes. */
	interactive: boolean;
	/** The process serves other sessions too (ACP): closing this one gives back the mutexes of its main agent. */
	sharesProcess?: boolean;
}

/** Join the room as `session` while `mutex.enabled` is set; returns the unbind. */
export function bindCoordination(
	projectDir: string,
	settings: Settings,
	session: AgentSession,
	options: CoordinationOptions,
): () => void {
	let unbind: (() => void) | undefined;
	const self = session.getAgentId() ?? MAIN_AGENT_ID;
	const apply = (enabled: boolean): void => {
		if (!enabled) {
			unbind?.();
			unbind = undefined;
			return;
		}
		if (unbind) return;
		const link = coordLink();
		const registry = AgentRegistry.global();
		// Sessions of one process share the instance: each tells only the agents that are its own.
		const owns = (agent: string): boolean => descendsFrom(agent, self, registry);
		let project: string | undefined;
		const announce = (): void => {
			// Only an interactive session names the instance; the sessions of a headless host share it.
			const title = options.interactive ? session.sessionManager.getSessionName() : undefined;
			link.announce({ title, project });
		};
		const subscriptions = [
			link.onChange((state, previous) => onState(link, state, previous, owns)),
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
		];
		unbind = () => {
			for (const unsubscribe of subscriptions) unsubscribe();
		};
		wasBound = true;
		announce();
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
	const unlisten = cfgMutexEnabled.listen(settings, apply);
	apply(cfgMutexEnabled.get(settings));
	return () => {
		unlisten();
		apply(false);
		// Its agent's claims would hold for as long as the process runs, with the tunnel still open.
		if (options.sharesProcess && wasBound) coordLink().releaseAgent(self);
	};
}
