/**
 * Where the SnapCompact archive in a session's model context sits on its live
 * branch. `history://current/archive` reads the span; hints check it exists.
 * Finding the bounds reads no message bodies.
 */
import * as snapcompact from "@oh-my-pi/snapcompact";
import { getReadableCompactionEntry } from "../session/session-context";
import type { CompactionEntry, SessionEntry } from "../session/session-entries";
import type { ToolSession } from "../tools";
import { ownedSessionJournal } from "../tools/context-notes";

export interface SnapcompactArchiveSpan {
	/** The caller's live branch, owned by its session manager: never mutate it. */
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
	const branch = manager.getBranchView?.() ?? manager.getBranch();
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
