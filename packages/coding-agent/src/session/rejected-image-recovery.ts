import type { Model } from "@oh-my-pi/pi-ai";
import {
	isEmptyErrorTurn,
	PLAN_MODE_CONTEXT_MESSAGE_TYPE,
	PREWALK_PLAN_MESSAGE_TYPE,
	VIBE_MODE_CONTEXT_MESSAGE_TYPE,
} from "./messages";
import { sendsComputerScreenshotMetadata } from "./provider-image-budget";
import { getReadableCompactionEntry, resolveCompactionRetainedStart, type TranscriptEntry } from "./session-context";
import type { SessionEntry } from "./session-entries";
import { applyRejectedImages, countRejectedImages, type ShakeDelta } from "./shake-delta";

interface RejectedImageRepair {
	removed: number;
	savings: [entryIndex: number, tokens: number][];
	delta: ShakeDelta;
}

/**
 * First branch index `buildSessionContext` sends to `model`: after the newest
 * `/clear` boundary when it follows the newest compaction `model` can read,
 * else that compaction's retained tail (or the entries after it). Everything
 * earlier is reset or summarized and never reaches the provider.
 */
function activeContextStart(entries: readonly SessionEntry[], model: Model | undefined): number {
	const resetIndex = entries.findLastIndex(entry => entry.type === "reset_boundary");
	const compaction = getReadableCompactionEntry(entries, model);
	const compactionIndex = compaction ? entries.lastIndexOf(compaction) : -1;
	if (!compaction || resetIndex > compactionIndex) return resetIndex + 1;
	const { retainedStart } = resolveCompactionRetainedStart(entries, compaction, compactionIndex);
	return retainedStart < compactionIndex ? retainedStart : compactionIndex + 1;
}

/** Whether `entry` reaches the provider as part of the model context. */
function isSentEntry(entry: SessionEntry): entry is TranscriptEntry {
	if (entry.type === "custom_message") {
		return (
			entry.excludeFromContext !== true &&
			entry.customType !== PREWALK_PLAN_MESSAGE_TYPE &&
			entry.customType !== VIBE_MODE_CONTEXT_MESSAGE_TYPE &&
			entry.customType !== PLAN_MODE_CONTEXT_MESSAGE_TYPE
		);
	}
	if (entry.type !== "message") return false;
	const message = entry.message;
	if ("excludeFromContext" in message && message.excludeFromContext === true) return false;
	return message.role !== "assistant" || (!message.retryRecovery && !isEmptyErrorTurn(message));
}

function findLastStrippableEntry(entries: readonly SessionEntry[], start: number, metadataWire: boolean): number {
	for (let index = entries.length - 1; index >= start; index--) {
		const entry = entries[index]!;
		if (isSentEntry(entry) && countRejectedImages(entry, metadataWire) > 0) return index;
	}
	return -1;
}

function usesComputerScreenshotMetadata(model: Model | undefined): boolean {
	return model === undefined || sendsComputerScreenshotMetadata(model);
}

/** Whether the active model context includes a carrier the rewrite can edit. */
export function hasStrippableActiveContextImages(entries: readonly SessionEntry[], model: Model | undefined): boolean {
	return (
		findLastStrippableEntry(entries, activeContextStart(entries, model), usesComputerScreenshotMetadata(model)) >= 0
	);
}

/** Whether `entry` is a sent assistant turn whose signed or redacted thinking binds to the history before it. */
function hasSignedThinking(entry: SessionEntry): boolean {
	if (!isSentEntry(entry) || entry.type !== "message" || entry.message.role !== "assistant") return false;
	return entry.message.content.some(
		block =>
			block.type === "redactedThinking" || (block.type === "thinking" && block.thinkingSignature !== undefined),
	);
}

/**
 * Plan a durable, model-only strip of images after the last accepted assistant
 * turn, or just the newest remaining carrier when all images were accepted.
 * History outside the active context is never edited.
 *
 * Signed thinking after an edit is bound to the pre-edit bytes. Mark the
 * nearest user turn before the first affected signed turn so prefix-bound
 * providers omit stale signatures without editing stored assistant turns.
 */
export function planRejectedImageRepair(
	entries: readonly SessionEntry[],
	model: Model | undefined,
	measure?: (entry: TranscriptEntry) => number,
): RejectedImageRepair | undefined {
	const start = activeContextStart(entries, model);
	const metadataWire = usesComputerScreenshotMetadata(model);
	const newestStrippable = findLastStrippableEntry(entries, start, metadataWire);
	if (newestStrippable < 0) return undefined;

	let unacceptedStart = entries.length;
	for (; unacceptedStart > start; unacceptedStart--) {
		const entry = entries[unacceptedStart - 1]!;
		if (
			entry.type === "message" &&
			entry.message.role === "assistant" &&
			entry.message.stopReason !== "error" &&
			entry.message.stopReason !== "aborted" &&
			isSentEntry(entry)
		) {
			break;
		}
	}
	let removed = 0;
	let firstEditedIndex = -1;
	const savings: RejectedImageRepair["savings"] = [];
	const delta: ShakeDelta = { at: Date.now(), ops: [] };
	for (let index = Math.min(unacceptedStart, newestStrippable); index <= newestStrippable; index++) {
		const entry = entries[index]!;
		if (!isSentEntry(entry)) continue;
		const count = countRejectedImages(entry, metadataWire);
		if (!count) continue;
		removed += count;
		delta.ops.push({ kind: "rejectedImages", entryId: entry.id });
		if (measure) savings.push([index, Math.max(0, measure(entry) - measure(applyRejectedImages(entry)))]);
		if (firstEditedIndex < 0) firstEditedIndex = index;
	}

	let firstSignedIndex = -1;
	let latestSignedAt = 0;
	for (let index = firstEditedIndex + 1; index < entries.length; index++) {
		const entry = entries[index]!;
		if (entry.type !== "message" || entry.message.role !== "assistant" || !hasSignedThinking(entry)) continue;
		if (firstSignedIndex < 0) firstSignedIndex = index;
		latestSignedAt = Math.max(latestSignedAt, entry.message.timestamp);
	}
	for (let index = firstSignedIndex - 1; index >= start; index--) {
		const entry = entries[index]!;
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		delta.at = Math.max(delta.at, latestSignedAt);
		delta.ops.push({ kind: "historyRewrite", entryId: entry.id });
		break;
	}
	return { removed, savings, delta };
}
