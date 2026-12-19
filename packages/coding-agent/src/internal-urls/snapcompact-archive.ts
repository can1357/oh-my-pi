/**
 * Where the SnapCompact archive in a session's model context sits on its live
 * branch. `history://current/archive` reads the span; hints check it exists.
 * The walk stops at the latest reset and reads only entry types, ids and the
 * active compaction's preserved data, never message bodies.
 */
import { canReplayRemoteCompaction } from "@oh-my-pi/pi-agent-core/compaction";
import * as snapcompact from "@oh-my-pi/snapcompact";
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
	const model = session.getActiveModel?.();
	let compaction: CompactionEntry | undefined;
	let firstKept = -1;
	let start = 0;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "reset_boundary") {
			start = i + 1;
			break;
		}
		if (compaction) {
			if (entry.id === compaction.firstKeptEntryId) firstKept = i;
		} else if (entry.type === "compaction" && (!model || canReplayRemoteCompaction(entry.preserveData, model))) {
			if (!snapcompact.getPreservedArchive(entry.preserveData)) return undefined;
			compaction = entry;
		}
	}
	// SnapCompact always records a kept entry; one missing from this stretch is a foreign boundary.
	if (!compaction || firstKept < 0) return undefined;
	return { branch, start, end: firstKept, compaction };
}
