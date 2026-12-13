/**
 * The slice of mode context collab hosting actually needs.
 *
 * `CollabHost`/`CollabController` were typed against {@link InteractiveModeContext}
 * but use none of the interactive shell: no composer, no dock, no event controller.
 * Narrowing the contract lets non-interactive modes (rpc, rpc-ui) host collab
 * sessions: they provide the real session/sessionManager/settings and no-op the
 * purely visual members. The interactive context structurally satisfies this
 * interface, so interactive mode needs no adapter.
 */
import type { Settings } from "../config/settings";
import type { CollabStatus } from "../modes/types";
import type { StatusFacts } from "../ui/status/facts";
import type { ShowStatusOptions } from "../modes/view-model/chrome/status-notice";
import type { AgentSession } from "../session/agent-session";
import type { SessionManager } from "../session/session-manager";
import type { EventBus } from "../utils/event-bus";
import type { CollabGuestLink } from "./guest";
import type { CollabHost } from "./host";

export interface CollabModeContext {
	session: AgentSession;
	sessionManager: SessionManager;
	settings: Settings;
	collabHost?: CollabHost;
	readonly collabGuest?: CollabGuestLink;
	eventBus?: EventBus;
	subagentEventBus?: EventBus;
	showStatus(message: string, options?: ShowStatusOptions): void;
	/**
	 * Collab reads `facts().context` for the host state broadcast and writes the
	 * participant segment through `setCollabStatus`; the rest of the status line
	 * is interactive chrome. Non-interactive modes implement both as a minimal
	 * shim: facts narrow to the context usage, the segment write is a no-op.
	 */
	statusLine: {
		readonly facts: () => Pick<StatusFacts, "context"> & Partial<StatusFacts>;
		setCollabStatus(status: CollabStatus | null): void;
	};
	updatePendingMessagesDisplay(): void;
	/** Interrupt through the host mode's input machinery when it has its own admission queue. */
	abortFromGuest?(): Promise<void>;
}
