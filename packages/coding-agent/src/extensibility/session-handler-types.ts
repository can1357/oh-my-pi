/**
 * Session-lifecycle handler types shared by the extension runner and the hook
 * loader/runner. Both surfaces wire the same new-session / branch / navigate
 * handlers into their command contexts; this is the single source of truth.
 */
import type { SessionManager } from "../session/session-manager";

/** Handler for `ctx.newSession()` — creates (and optionally seeds) a session. */
export type NewSessionHandler = (options?: {
	parentSession?: string;
	setup?: (sessionManager: SessionManager) => Promise<void>;
}) => Promise<{ cancelled: boolean }>;

/** Handler for `ctx.branch()` — branches from a transcript entry. */
export type BranchHandler = (entryId: string) => Promise<{ cancelled: boolean }>;

/** Handler for `ctx.navigateTree()` — navigates the session tree. */
export type NavigateTreeHandler = (
	targetId: string,
	options?: { summarize?: boolean },
) => Promise<{ cancelled: boolean }>;

/**
 * Session-control methods shared by extension and hook command contexts; only
 * safe from user-initiated commands, never from handlers inside the agent loop.
 */
export interface SessionControlContext {
	/** Wait for the agent to finish streaming */
	waitForIdle(): Promise<void>;

	/**
	 * Start a new session, optionally with a setup callback to initialize it.
	 * The setup callback receives a writable SessionManager for the new session.
	 *
	 * @param options.parentSession - Path to parent session for lineage tracking
	 * @param options.setup - Async callback to initialize the new session (e.g., append messages)
	 * @returns Object with `cancelled: true` if a handler cancelled the new session
	 *
	 * @example
	 * // Handoff: summarize current session and start fresh with context
	 * await ctx.newSession({
	 *   parentSession: ctx.sessionManager.getSessionFile(),
	 *   setup: async (sm) => {
	 *     sm.appendMessage({ role: "user", content: [{ type: "text", text: summary }] });
	 *   }
	 * });
	 */
	newSession(options?: {
		parentSession?: string;
		setup?: (sessionManager: SessionManager) => Promise<void>;
	}): Promise<{ cancelled: boolean }>;

	/**
	 * Branch from a specific entry, creating a new session file.
	 *
	 * @param entryId - ID of the entry to branch from
	 * @returns Object with `cancelled: true` if a handler cancelled the branch
	 */
	branch(entryId: string): Promise<{ cancelled: boolean }>;

	/**
	 * Navigate to a different point in the session tree (in-place).
	 *
	 * @param targetId - ID of the entry to navigate to
	 * @param options.summarize - Whether to summarize the abandoned branch
	 * @returns Object with `cancelled: true` if a handler cancelled the navigation
	 */
	navigateTree(targetId: string, options?: { summarize?: boolean }): Promise<{ cancelled: boolean }>;
}
