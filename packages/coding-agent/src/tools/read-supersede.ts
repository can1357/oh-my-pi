import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { ReadToolDetails } from "./details/read";

function isReadToolDetails(value: unknown): value is ReadToolDetails {
	return typeof value === "object" && value !== null;
}

/**
 * Whether a successful `read` result contains source evidence that may supersede
 * earlier successful reads of the same key. A beyond-EOF bounds notice has no
 * source lines and must not erase an earlier in-bounds read after a file shrinks.
 */
export function canReadResultSupersede(message: ToolResultMessage): boolean {
	const details = message.details;
	return !isReadToolDetails(details) || details.beyondEof !== true;
}

/**
 * Whether a successful `read` result shows its whole file, so it may supersede earlier range reads of it
 * (`supersedeComplete` for `pruneSupersededToolResults`). Needs positive proof: a scanned line count or a
 * returned image, with no summary, truncation, or column cap.
 */
export function isCompleteReadResult(message: ToolResultMessage): boolean {
	// Typed through the producer's details so a renamed field is a compile error.
	const details = message.details;
	if (!isReadToolDetails(details) || details.beyondEof || details.summary || details.truncation?.truncated) {
		return false;
	}
	if (details.meta?.truncation || details.meta?.limits?.columnTruncated) return false;
	return details.totalLines !== undefined || message.content.some(block => block.type === "image");
}
