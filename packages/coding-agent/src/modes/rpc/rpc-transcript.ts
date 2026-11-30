/**
 * Read-only session replay: build the full display transcript of the attached
 * session (default) or of a named session read from disk, following the
 * continuation chain to the newest copy of that conversation.
 *
 * The transcript is the display projection, not the LLM context window: it
 * preserves compaction history by default (unless `collapseCompactedHistory` is
 * set) and carries every persisted message — tool results included — with its
 * persisted entry id, so hosts can render or branch from any entry.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { SessionContext } from "../../session/session-context";
import { loadSessionTranscriptReadOnly } from "../../session/session-loader";
import { resolveResumeTarget } from "../../session/session-listing";

/** The slice of the live session the replay resolver needs; `AgentSession` satisfies it. */
export interface RpcTranscriptSession {
	sessionManager: {
		getSessionId(): string;
		getLeafId(): string | null;
		getCwd(): string;
		getSessionDir(): string;
	};
	buildTranscriptSessionContext(options?: { collapseCompactedHistory?: boolean }): SessionContext;
}

export interface RpcTranscriptOptions {
	/** Session id (or unique prefix) to replay; absent = the attached session. */
	sessionId?: string;
	/** Render only the latest compacted tail instead of the full history. */
	collapseCompactedHistory?: boolean;
}

/** The resolved transcript the RPC command pages or returns whole. */
export interface RpcTranscriptSnapshot {
	/** The session the transcript was resolved from (may differ from a requested prefix). */
	sessionId: string;
	/** The active leaf the transcript was built along; null for an empty/cleared session. */
	leafId: string | null;
	messages: AgentMessage[];
	/** Persisted entry id of each message, parallel to {@link messages}. */
	entryIds: string[];
}

/**
 * Resolve the transcript for the attached session (default) or for `sessionId`,
 * read from disk. `undefined` when a requested `sessionId` names no session.
 *
 * The attached session is served from the live session manager (freshest leaf,
 * including any in-flight turn), while a named session is read read-only from
 * disk — no writer, no session lock. A named session follows the continuation
 * chain, so an id whose conversation moved into a sibling file replays the
 * newest copy of that conversation.
 */
export async function loadRpcTranscript(
	session: RpcTranscriptSession,
	options: RpcTranscriptOptions,
): Promise<RpcTranscriptSnapshot | undefined> {
	const collapseCompactedHistory = options.collapseCompactedHistory ?? false;
	// The persisted session id, the same one `get_messages_page` and `get_state`
	// report — `AgentSession.sessionId` is a provider session id, not this.
	const sessionId = session.sessionManager.getSessionId();
	if (options.sessionId === undefined || options.sessionId === sessionId) {
		const context = session.buildTranscriptSessionContext({ collapseCompactedHistory });
		return {
			sessionId,
			leafId: session.sessionManager.getLeafId(),
			messages: context.messages,
			entryIds: context.messageEntryIds ?? [],
		};
	}
	// Resolve in the attached session's bucket first, then every project bucket.
	const target = await resolveResumeTarget(
		options.sessionId,
		session.sessionManager.getCwd(),
		session.sessionManager.getSessionDir(),
		{ allowGlobalFallback: true },
	);
	if (!target) return undefined;
	const { messages, entryIds, leafId } = await loadSessionTranscriptReadOnly(target.session.path, {
		collapseCompactedHistory,
	});
	return { sessionId: target.session.id, leafId, messages, entryIds };
}
