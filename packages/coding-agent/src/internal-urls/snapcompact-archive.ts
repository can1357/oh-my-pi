/**
 * Where the SnapCompact archive in a session's model context sits on its live
 * branch. `history://current/archive` reads the span; hints check it exists.
 * Finding the bounds reads no message bodies.
 */
import type { ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { isReplacedAttempt } from "../session/messages";
import { getReadableCompactionEntry } from "../session/session-context";
import type { CompactionEntry, SessionEntry } from "../session/session-entries";
import type { ToolSession } from "../tools";
import { ownedSessionJournal } from "../tools/context-notes";

export interface SnapcompactArchiveSpan {
	/** The caller's live branch as its model reads it, pruning applied; owned by its session manager: never mutate it. */
	branch: readonly SessionEntry[];
	/** First archived index: just after the latest reset boundary, else 0. */
	start: number;
	/** End of the archive (exclusive): the compaction's first kept entry. */
	end: number;
	/** The compaction whose archive the model context attaches. */
	compaction: CompactionEntry;
}

/**
 * The archived stretch of `session`'s live branch when its model context
 * carries a SnapCompact archive: the latest compaction the active model can
 * read (as model context selects it), after the latest reset, holding a frame
 * archive and a first kept entry on that stretch. Undefined otherwise, and when
 * the session is not the live owner of its journal.
 */
export function snapcompactArchiveSpan(session: ToolSession): SnapcompactArchiveSpan | undefined {
	const manager = ownedSessionJournal(session);
	if (typeof manager === "string") return undefined;
	const branch = manager.getModelBranchView?.() ?? manager.getBranch();
	const compaction = getReadableCompactionEntry(branch, session.getActiveModel?.());
	if (!compaction || !snapcompact.getPreservedArchive(compaction.preserveData)) return undefined;
	const start = branch.findLastIndex(entry => entry.type === "reset_boundary") + 1;
	const index = branch.lastIndexOf(compaction);
	if (index <= start) return undefined;
	// A kept entry outside this stretch belongs to another window or branch.
	for (let end = index - 1; end >= start; end--) {
		if (branch[end].id === compaction.firstKeptEntryId) return { branch, start, end, compaction };
	}
	return undefined;
}

/** Recovery hints must not reveal calls that the archive itself hides. */
export function* snapcompactArchiveItems({
	branch,
	start,
	end,
}: SnapcompactArchiveSpan): Generator<
	{ entryId: string; call: ToolCall } | { entryId: string; result: ToolResultMessage }
> {
	const hiddenCalls = new Set<ToolCall>();
	const latestCalls = new Map<string, ToolCall>();
	const replacedCalls = new Set<string>();
	for (let i = start; i < end; i++) {
		const entry = branch[i];
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type === "toolCall") latestCalls.set(block.id, block);
			}
		} else if (message.role === "toolResult" && message.collapsedAt !== undefined) {
			const owner = latestCalls.get(message.toolCallId);
			if (owner) hiddenCalls.add(owner);
		}
	}
	for (let i = start; i < end; i++) {
		const entry = branch[i];
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "assistant") {
			const replaced = isReplacedAttempt(message);
			for (const block of message.content) {
				if (block.type !== "toolCall") continue;
				if (replaced) {
					replacedCalls.add(block.id);
				} else {
					replacedCalls.delete(block.id);
					if (!hiddenCalls.has(block)) yield { entryId: entry.id, call: block };
				}
			}
		} else if (
			message.role === "toolResult" &&
			message.collapsedAt === undefined &&
			!replacedCalls.has(message.toolCallId)
		) {
			yield { entryId: entry.id, result: message };
		}
	}
}
