import type * as fs from "node:fs";
import type { CompactionEntry } from "../../../session/session-entries";
import type { SessionMessageEntryLike } from "../../../session/transcript/transcript-entry";

/**
 * Parsed messages, compaction entries and model metadata relevant to a transcript viewer, plus the custom entries holding
 * the last frames of backgrounded calls' jobs (`jobResultOf`).
 */
export type AgentTranscriptEntry =
	| SessionMessageEntryLike
	| CompactionEntry
	| { type: "model_change"; model: string }
	| { type: "custom"; customType: string; timestamp: string; data?: unknown };

/** Local filesystem and session parsing capabilities supplied by the host. */
export interface AgentTranscriptSource {
	/**
	 * Sync primitives drive the first paint and the incremental tail. When the
	 * host also supplies `promises.readFile` (e.g. passes `node:fs` itself), full
	 * reloads after rotation/rewrite read the file off the UI thread.
	 */
	fs: Pick<typeof fs, "openSync" | "closeSync" | "readSync" | "readFileSync" | "statSync"> & {
		promises?: Pick<typeof fs.promises, "readFile">;
	};
	parseEntries(text: string): AgentTranscriptEntry[];
}
