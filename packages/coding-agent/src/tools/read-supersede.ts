import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { ReadToolDetails } from "./details/read";

/** Bounds notices contain no source lines. Older results without the flag keep their usual behavior. */
export function canSupersedeReadResult(message: ToolResultMessage): boolean {
	const details = message.details as ReadToolDetails | undefined;
	return details?.canSupersede !== false;
}

/**
 * Whether a successful `read` result shows its whole file, so it may supersede earlier range reads of it
 * (`supersedeComplete` for `pruneSupersededToolResults`). Needs positive proof: a scanned line count or a
 * returned image, with no summary, truncation, or column cap.
 */
export function isCompleteReadResult(message: ToolResultMessage): boolean {
	// Typed through the producer's details so a renamed field is a compile error.
	const details = message.details as ReadToolDetails | undefined;
	if (!details || details.summary || details.truncation?.truncated) return false;
	if (details.meta?.truncation || details.meta?.limits?.columnTruncated) return false;
	return details.totalLines !== undefined || message.content.some(block => block.type === "image");
}
