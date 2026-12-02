/** The `archive.transcript` view: one session file rendered within a character budget by the shared transcript view. */
import type { TimeWindow } from "../session/time-window";
import { renderTranscriptRecords, type TranscriptDetailRequest, type TranscriptView } from "../session/transcript-view";
import { readTranscript } from "./activity";
import type { ArchiveView } from "./archive";

/** One rendered transcript and the file it came from. */
export interface ArchiveTranscript extends TranscriptView {
	file: string;
}

/** The scanner's `limit` is a u32; this reads every record. */
const ALL_RECORDS = 0xffff_ffff;

/**
 * One transcript, a session by id prefix or any transcript file, rendered within `options.budget` characters.
 * `turns` is one turn or an inclusive range, negative counting back from the last; every turn when omitted.
 *
 * @throws {ToolError} when no session or several match, or the file is not readable.
 * @throws {SessionStorageUnsupportedError} under `session.storage: sql`.
 */
export async function archiveTranscript(
	idOrFile: string,
	options: {
		budget: number;
		detail: TranscriptDetailRequest;
		turns: number | readonly [number, number] | undefined;
		window: TimeWindow | undefined;
		signal?: AbortSignal;
	},
): Promise<ArchiveView<ArchiveTranscript>> {
	const { file, records } = await readTranscript(
		idOrFile,
		{ limit: ALL_RECORDS, signal: options.signal },
		"transcript",
	);
	const view = renderTranscriptRecords(records, { ...options, title: "Transcript" });
	return { text: view.text, records: { file, ...view } };
}
