/**
 * Session-derived caller contexts for the internal URL router. Tools build
 * their {@link ResolveContext}/{@link WriteContext} here instead of assembling
 * per-tool literals, so every handler sees the same caller identity.
 */
import type { ToolSession } from "../tools";
import { owningSessionId } from "../tools/session-id";
import { getExperimentalContextSession } from "../tools/context-notes";
import type { MCPElicitHandler } from "../mcp/types";
import type { AgentSessionHandle } from "../session/agent-session-handle";
import type { ArtifactManagerApi } from "../session/artifacts";
import type { LocalProtocolOptions } from "./local-protocol";
import type { ResolveContext, WriteContext } from "./types";

import { cfgCompactionExperimentalContextManagement } from "../session/context-settings";

/** Shared launch paths follow the parent. Project moves update the same binding retained for revival. */
export interface AgentResultDirectory {
	dir: string;
	readonly parent?: ArtifactManagerApi;
}

/** Live reads and later turns use the same binding; a reused agent id must not inherit it. */
export const sessionResultDirectories = new WeakMap<AgentSessionHandle, AgentResultDirectory>();

/**
 * Effective result dir for a binding: its pinned `dir` when it has no parent,
 * otherwise the parent's live session dir. A null or throwing parent dir yields
 * `undefined` rather than the stale pinned dir.
 */
export function liveResultDirectory(binding: AgentResultDirectory): string | undefined {
	if (!binding.parent) return binding.dir;
	try {
		return binding.parent.sessionDir ?? undefined;
	} catch {
		return undefined;
	}
}

/**
 * The session's `local://` mapping: its pinned {@link LocalProtocolOptions}
 * (subagents and multi-session hosts pin a parent/foreign root) or else its own
 * artifacts dir and session id, so `local://` never falls through to another
 * session's root. Takes a tool session or a `SessionManager`.
 */
export function sessionLocalProtocolOptions(
	session: Pick<ToolSession, "localProtocolOptions" | "getArtifactsDir" | "getSessionId">,
): LocalProtocolOptions {
	return (
		session.localProtocolOptions ?? {
			getArtifactsDir: () => session.getArtifactsDir?.() ?? null,
			getSessionId: () => session.getSessionId?.() ?? null,
		}
	);
}

/**
 * Router-facing `local://` mapping: a session with neither pinned options nor
 * its own artifacts dir defers to the process mapping (LocalProtocolHandler
 * override, then the registry's main session) instead of pinning a null root.
 */
export function contextLocalProtocolOptions(session: ToolSession): LocalProtocolOptions | undefined {
	if (!session.localProtocolOptions && !session.getArtifactsDir) return undefined;
	return sessionLocalProtocolOptions(session);
}

/** The single ResolveContext builder for a tool session; replaces per-tool literal assembly. */
export function sessionResolveContext(
	session: ToolSession,
	options: {
		signal?: AbortSignal;
		elicit?: MCPElicitHandler;
		skipDirectoryListing?: boolean;
		containSkillPaths?: boolean;
	} = {},
): ResolveContext {
	return {
		cwd: session.cwd,
		activeRepoRoot: session.getActiveRepoRoot?.(),
		settings: session.settings,
		signal: options.signal,
		elicit: options.elicit,
		sessionFile: session.getSessionFile() ?? undefined,
		sessionStorage: session.sessionManager?.getStorage?.(),
		experimentalContextManagement: cfgCompactionExperimentalContextManagement.get(session.settings) === true,
		getSessionBranch: () => getExperimentalContextSession(session).getBranch(),
		sessionId: owningSessionId(session),
		agentRegistry: session.agentRegistry,
		localProtocolOptions: contextLocalProtocolOptions(session),
		skills: session.skills,
		containSkillPaths: options.containSkillPaths,
		rules: session.activeRules,
		session,
		skipDirectoryListing: options.skipDirectoryListing,
	};
}

/** The single WriteContext builder for a tool session; replaces per-tool literal assembly. */
export function sessionWriteContext(
	session: ToolSession,
	options: { signal?: AbortSignal; toolCall?: WriteContext["toolCall"] } = {},
): WriteContext {
	return {
		cwd: session.cwd,
		signal: options.signal,
		localProtocolOptions: contextLocalProtocolOptions(session),
		session,
		toolCall: options.toolCall,
	};
}
