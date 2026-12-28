import { type TranscriptEntryLike as TranscriptEntry } from "../../../session/transcript/transcript-entry";

/** How the rewind picker was opened. */
export interface RewindOpen {
	/** Entry to outline for a turn action; otherwise start on the latest item. */
	readonly startAt?: string;
	/** End of the opening Esc gesture; one trailing Esc in that gesture isn't Cancel. */
	readonly ignoreEscapeUntil?: number;
}

/** One alternate branch at a divergence: its root and message path root → most-recent leaf. */
export interface BranchVariantPath {
	rootId: string;
	entries: TranscriptEntry[];
}
