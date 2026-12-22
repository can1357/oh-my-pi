import { logger } from "@oh-my-pi/pi-utils";
import type { ApprovalAnswerer, ApprovalMode } from "../tools/approval";
import { SessionManager } from "./session-manager";

const TOOL_APPROVAL_REQUESTED_CUSTOM_TYPE = "tool_approval_requested";
const TOOL_APPROVAL_RESOLVED_CUSTOM_TYPE = "tool_approval_resolved";

/** Persisted when a tool call starts waiting on the user's approval. */
export interface ToolApprovalRequestedData {
	toolCallId: string;
	/** Eval or kernel-defined tool invocation that dispatched this call; absent for direct calls. */
	parentToolCallId?: string;
	toolName: string;
	approvalMode: ApprovalMode;
	reason?: string;
	requestedAt: string;
}

/** Persisted when that wait ends: approved, denied, aborted, or refused for lack of a UI. */
export interface ToolApprovalResolvedData {
	toolCallId: string;
	toolName: string;
	/** The answer, not whether the call ran: a call aborted after an approval keeps `true`. */
	approved: boolean;
	reason?: string;
	/** `extension` when an extension answered through `ctx.resolveToolApproval`; `local` otherwise. */
	by: ApprovalAnswerer;
	resolvedAt: string;
}

export type ApprovalRecordSink = Pick<
	SessionManager,
	| "appendCustomEntry"
	| "ensureOnDisk"
	| "flush"
	| "getSessionId"
	| "getSessionFile"
	| "getStorage"
	| "onLocationChanged"
>;

interface ApprovalJournal {
	sink: ApprovalRecordSink;
	requestId: string;
	sessionId: string;
	file: string | undefined;
	unsubscribe?: () => void;
}

/**
 * Approval prompts otherwise reach only extension hooks and the terminal, so a process reading the
 * session file (a multiplexer sidebar, a dashboard) cannot tell a session blocked on the user from
 * one still working. A request is pending until a resolution follows, or a tool result for its call or,
 * for a call dispatched from an eval, for its `parentToolCallId`: fork and resume repair close an
 * interrupted assistant call with a tool result, never with a resolution, and never close the nested
 * calls an eval made.
 *
 * The request is on disk before the prompt opens, even in a session that has no assistant message
 * yet and so no file (a first-turn Cursor exec frame, a direct tool call).
 */
export async function recordToolApprovalRequested(
	sink: ApprovalRecordSink,
	data: Omit<ToolApprovalRequestedData, "requestedAt">,
): Promise<ApprovalJournal | undefined> {
	const sessionId = sink.getSessionId();
	let journal: ApprovalJournal | undefined;
	await persist(async () => {
		await sink.ensureOnDisk();
		if (sink.getSessionId() !== sessionId) return;
		const requestId = sink.appendCustomEntry(TOOL_APPROVAL_REQUESTED_CUSTOM_TYPE, {
			...data,
			requestedAt: new Date().toISOString(),
		} satisfies ToolApprovalRequestedData);
		// Appending can move a contested transcript to a new file and session ID.
		const owner: ApprovalJournal = { sink, requestId, sessionId: sink.getSessionId(), file: sink.getSessionFile() };
		journal = owner;
		if (owner.file) {
			owner.unsubscribe = sink.onLocationChanged(() => {
				if (sink.getSessionId() === owner.sessionId) owner.file = sink.getSessionFile();
			});
		}
		await sink.flush();
	});
	return journal;
}

export async function recordToolApprovalResolved(
	journal: ApprovalJournal | undefined,
	data: Omit<ToolApprovalResolvedData, "resolvedAt">,
): Promise<void> {
	if (!journal) return;
	journal.unsubscribe?.();
	const { sink, sessionId, file } = journal;
	await persist(async () => {
		// A manager follows /new. Reopen only on a switch, never recreating a dropped transcript.
		let original: SessionManager | undefined;
		try {
			if (sink.getSessionId() !== sessionId) {
				if (!file) return;
				original = await SessionManager.open(file, undefined, sink.getStorage(), {
					throwIfMissing: true,
					suppressBreadcrumb: true,
				});
				if (original.getSessionId() !== sessionId || !original.getEntry(journal.requestId)) return;
			}
			const target = original ?? sink;
			target.appendCustomEntry(TOOL_APPROVAL_RESOLVED_CUSTOM_TYPE, {
				...data,
				resolvedAt: new Date().toISOString(),
			} satisfies ToolApprovalResolvedData);
			await target.flush();
		} finally {
			await original?.close();
		}
	});
}

/** The records serve observers; a failed disk write must not decide the approval itself. */
async function persist(append: () => Promise<void>): Promise<void> {
	try {
		await append();
	} catch (error) {
		logger.warn("Failed to persist a tool approval record", { error: String(error) });
	}
}
