/**
 * The sessions above a subagent, found by what identifies them. A registry id does not: ids are reused after an agent
 * ends, a helper session can take over `Main`, and separate registries each hold a `Main`.
 */
import * as path from "node:path";
import type { AgentRef, AgentRegistryApi } from "../registry/agent-registry";
import { sessionFileBelongsToRoot } from "../registry/persisted-agents";
import { type AgentSessionHandle, isLocalAgentSession } from "../session/agent-session-handle";
import { isThreadId } from "./identity";
import { resolveSessionToken } from "./services/identity";
import { localAgentSessions } from "./session-directory";

interface Holder {
	/** Its transcript, resolved. */
	file: string;
	session: AgentSessionHandle | null;
	/** Absent for a session `registry` does not hold: a private registry's, or one whose id was taken over. */
	ref: AgentRef | undefined;
}

/** The agent, live or parked, whose transcript tree most closely holds the transcript `file`. */
function nearestHolder(file: string, registry: AgentRegistryApi): Holder | undefined {
	let nearest: Holder | undefined;
	const consider = (sessionFile: string | null | undefined, session: AgentSessionHandle | null, ref?: AgentRef) => {
		if (!sessionFile) return;
		const holder = path.resolve(sessionFile);
		if (holder === file || !sessionFileBelongsToRoot(file, holder)) return;
		// Every holder is on the one path up from `file`, so the longest is the nearest.
		const closer = holder.length - (nearest?.file.length ?? 0);
		if (closer > 0) nearest = { file: holder, session, ref };
		else if (closer === 0 && nearest)
			nearest = { ...nearest, session: nearest.session ?? session, ref: nearest.ref ?? ref };
	};
	for (const ref of registry.list()) {
		// Only a main session moves on to another transcript, which its ref does not follow.
		consider(ref.kind === "main" && ref.session ? ref.session.sessionFile : ref.sessionFile, ref.session, ref);
	}
	for (const session of localAgentSessions()) if (!session.isDisposed) consider(session.sessionFile, session);
	return nearest;
}

/** The session that spawned `ref`, unless it has since moved on to another conversation (`/new`, `/resume`). */
function spawner(ref: AgentRef, file: string | undefined, registry: AgentRegistryApi): AgentSessionHandle | undefined {
	const key = ref.parentSessionKey;
	const home = key?.slice(0, key.indexOf(":"));
	if (!key || !isThreadId(home)) return undefined;
	const session = resolveSessionToken({ home, key });
	const rootId = ref.history?.rootSessionId;
	if (rootId === undefined) {
		const above = session.sessionFile;
		return file && above && !sessionFileBelongsToRoot(file, above) ? undefined : session;
	}
	const current = isLocalAgentSession(session)
		? session.sessionManager.continuesSession(rootId)
		: session.sessionManager.getSessionId() === rootId;
	if (current) return session;
	// A subagent's own id is not the root's; its record names the root it was spawned under.
	const above = registry.list().find(candidate => candidate.session === session);
	return above?.history?.rootSessionId === rootId ? session : undefined;
}

/**
 * The sessions above `agentId`, whose session is `self`, nearest first: at each level the session that spawned the
 * agent, then the one whose transcript tree holds the agent's (its spawner revived as another session, or a restored
 * agent's parent); last the main session it was spawned under. Never one that is not an ancestor. A yielded handle may
 * name a session that has ended: its calls fail, and the next one is further up.
 */
export function* sessionsAbove(
	self: AgentSessionHandle,
	agentId: string,
	registry: AgentRegistryApi,
): Generator<AgentSessionHandle, void> {
	const own = registry.get(agentId);
	if (own?.session !== self || own.parentId === undefined) return;
	let ref: AgentRef | undefined = own;
	let file = self.sessionFile && path.resolve(self.sessionFile);
	while (ref) {
		const spawned = spawner(ref, file, registry);
		if (spawned) yield spawned;
		const holder: Holder | undefined = file ? nearestHolder(file, registry) : undefined;
		if (holder?.session) yield holder.session;
		ref = holder?.ref;
		file = holder?.file;
	}
	// A security scan's transcript lies outside its caller's tree.
	const rootId = own.history?.rootSessionId;
	if (rootId === undefined) return;
	for (const { kind, session } of registry.list()) {
		if (kind === "main" && session && session !== self && session.sessionManager.getSessionId() === rootId) {
			yield session;
		}
	}
	for (const session of localAgentSessions()) {
		if (session !== self && !session.isDisposed && session.sessionManager.continuesSession(rootId)) yield session;
	}
}
