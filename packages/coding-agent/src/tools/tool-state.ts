import type { EditStore, SummaryResult } from "@oh-my-pi/pi-natives";
import type { LRUCache } from "@oh-my-pi/pi-utils/lru";
import type { HashlineFallback } from "../edit/hashline-fallback";
import type { DiagnosticsLedger } from "../lsp/diagnostics-ledger";
import type { ConflictHistory } from "./conflict-detect";
import type { ToolSession } from "./index";

/**
 * State a conversation accumulates through its tools, each field created on first use by its accessor.
 * A derived session (an advisor's) sets its own `state` so it never shares this with its source.
 */
export class ToolConversationState {
	/** Native snapshots, clipboard registers, and no-op guard shared by edit calls. */
	editStore?: EditStore;
	/** Outcomes of hashline edits, and whether they switched the edit tool to `replace`. */
	hashlineFallback?: HashlineFallback;
	/**
	 * Set while a session switch replaces this conversation: the resumed session's prompt renders
	 * before the session-change callbacks swap in its own state, so what this one recorded (its
	 * hashline fallback) no longer describes the session's tools. A switch that rolls back clears it.
	 */
	superseded?: boolean;
	/** Unresolved merge conflict regions surfaced by `read`; `write conflict://N` splices entry N. */
	conflictHistory?: ConflictHistory;
	/** Post-edit LSP diagnostics already surfaced to the model for each file. */
	diagnosticsLedger?: DiagnosticsLedger;
	/** Per read selector: hash of the last output and how often it repeated. */
	repeatReads?: Map<string, { hash: bigint; count: number }>;
	/** Memoized tree-sitter summaries; `false` marks a file with nothing to summarize. */
	summaryParses?: LRUCache<string, SummaryResult | false>;
}

/** The session's conversation state, created on first use. */
export function getToolConversationState(session: ToolSession): ToolConversationState {
	session.state ??= new ToolConversationState();
	return session.state;
}
