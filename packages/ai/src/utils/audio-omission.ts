/**
 * Why a recording left the context a request sends:
 * - `limit`: older audio pushed the request past the model's decoded-audio budget.
 * - `oversize`: the recording alone exceeds that budget.
 * - `compacted`: compaction folded it into the summary and kept no copy.
 */
export type AudioOmissionReason = "limit" | "oversize" | "compacted";

const REASON_TEXT: Record<AudioOmissionReason, string> = {
	limit: "provider audio limit",
	oversize: "recording exceeds the provider audio limit",
	compacted: "compacted history",
};

function formatSeconds(seconds: number): string {
	return seconds >= 1 ? `${Math.round(seconds)}s` : "<1s";
}

/**
 * The note that stands in for one recording dropped from a request. It names only that recording, so notes already
 * sent stay byte-identical as more recordings are dropped, and its source path lets the model read it again.
 */
export function formatAudioOmission(
	reason: AudioOmissionReason,
	recording: { durationSeconds?: number; sourcePath?: string },
): string {
	let text = `[audio omitted: ${REASON_TEXT[reason]}`;
	const { durationSeconds, sourcePath } = recording;
	if (durationSeconds !== undefined && Number.isFinite(durationSeconds) && durationSeconds > 0) {
		text += `; ${formatSeconds(durationSeconds)}`;
	}
	if (sourcePath) text += `; source: ${sourcePath}`;
	return `${text}]`;
}
