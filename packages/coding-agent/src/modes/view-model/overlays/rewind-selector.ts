import type { SessionEntry } from "../../../session/session-entries";
import type { JobResultData } from "../../../session/transcript/tool-execution";
import { type TranscriptEntryLike as TranscriptEntry } from "../../../session/transcript/transcript-entry";

/** How the rewind picker was opened. */
export interface RewindOpen {
	/** Entry to outline for a turn action; otherwise start on the latest item. */
	readonly startAt?: string;
	/** End of the opening Esc gesture; one trailing Esc in that gesture isn't Cancel. */
	readonly ignoreEscapeUntil?: number;
}

/** The column's path before clipping and filtering, including jobs that finished after the last turn. */
export interface RewindHistory {
	readonly path: readonly SessionEntry[];
	readonly jobResults: ReadonlyMap<string, JobResultData>;
}

/** One alternate branch at a divergence: its root and message path root → most-recent leaf. */
export interface BranchVariantPath {
	rootId: string;
	entries: TranscriptEntry[];
	history?: RewindHistory;
}
