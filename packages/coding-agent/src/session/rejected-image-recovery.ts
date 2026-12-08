import { invalidateMessageCache } from "@oh-my-pi/pi-agent-core/compaction";
import type { ImageContent, Model, TextContent } from "@oh-my-pi/pi-ai";
import {
	isEmptyErrorTurn,
	PLAN_MODE_CONTEXT_MESSAGE_TYPE,
	PREWALK_PLAN_MESSAGE_TYPE,
	VIBE_MODE_CONTEXT_MESSAGE_TYPE,
} from "./messages";
import { sendsComputerScreenshotMetadata } from "./provider-image-budget";
import { getReadableCompactionEntry, resolveCompactionRetainedStart, type TranscriptEntry } from "./session-context";
import type { SessionEntry } from "./session-entries";

/** Text block that takes a stripped image's place, so the turn keeps its shape. */
export const STRIPPED_IMAGE_PLACEHOLDER = "[pruned: image removed]";

export interface StripActiveContextImagesOptions {
	/**
	 * Token estimate for the message an entry sends. Called on each edited entry
	 * right before and right after its edit, so callers can account freed tokens.
	 */
	measure?: (entry: TranscriptEntry) => number;
}

export interface StripActiveContextImagesResult {
	/** Image blocks replaced or dropped. */
	removed: number;
	/** Tokens freed per edited branch index; empty without {@link StripActiveContextImagesOptions.measure}. */
	tokensFreedByIndex: Map<number, number>;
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

/** Count the image blocks of `content`, replacing them with the placeholder when `apply` is set. */
function stripContentImages(content: (TextContent | ImageContent)[], apply: boolean): number {
	let count = 0;
	for (let index = 0; index < content.length; index++) {
		if (content[index]!.type !== "image") continue;
		if (apply) content[index] = { type: "text", text: STRIPPED_IMAGE_PLACEHOLDER };
		count++;
	}
	return count;
}

/**
 * Count the images `entry` sends, stripping them in place when `apply` is set.
 * Native Responses `computer` results send `providerMetadata.screenshot`
 * instead of their content images, and `computer_call_output` requires that
 * screenshot, so they stay untouched on those wires rather than turning into
 * a fabricated tool failure.
 */
function stripEntryImages(entry: TranscriptEntry, metadataWire: boolean, apply: boolean): number {
	if (entry.type === "custom_message") {
		return typeof entry.content === "string" ? 0 : stripContentImages(entry.content, apply);
	}
	const message = entry.message;
	switch (message.role) {
		case "user":
		case "developer":
		case "custom":
		case "hookMessage":
			return typeof message.content === "string" ? 0 : stripContentImages(message.content, apply);
		case "toolResult":
			if (metadataWire && message.providerMetadata?.type === "computer") return 0;
			return stripContentImages(message.content, apply);
		case "bashExecution": {
			const count = message.images?.length ?? 0;
			if (apply && count > 0) message.images = undefined;
			return count;
		}
		case "fileMention": {
			let count = 0;
			for (const file of message.files) {
				if (!file.image) continue;
				if (apply) {
					file.image = undefined;
					file.content ||= STRIPPED_IMAGE_PLACEHOLDER;
				}
				count++;
			}
			return count;
		}
		default:
			return 0;
	}
}

function isStrippableEntry(entry: SessionEntry, metadataWire: boolean): entry is TranscriptEntry {
	return isSentEntry(entry) && stripEntryImages(entry, metadataWire, false) > 0;
}

function findLastStrippableEntry(entries: readonly SessionEntry[], start: number, metadataWire: boolean): number {
	for (let index = entries.length - 1; index >= start; index--) {
		if (isStrippableEntry(entries[index]!, metadataWire)) return index;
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
 * Replace images after the last accepted assistant turn with {@link STRIPPED_IMAGE_PLACEHOLDER},
 * or strip only the newest remaining image carrier when all were previously accepted.
 * Only the active context is edited; history before the newest reset or readable
 * compaction keeps its images.
 *
 * Signed thinking after an edit is bound to the pre-edit bytes. When a sent
 * assistant turn carries it, the nearest `user` message before that turn gets
 * `historyRewriteAt`, so prefix-bound providers drop the stale signatures
 * instead of rejecting them; persisted assistant turns stay untouched.
 *
 * Callers persist the edit (`rewriteEntries`) and rebuild the live history.
 */
export function stripActiveContextImagesInEntries(
	entries: readonly SessionEntry[],
	model: Model | undefined,
	options: StripActiveContextImagesOptions = {},
): StripActiveContextImagesResult {
	const { measure } = options;
	const start = activeContextStart(entries, model);
	const metadataWire = usesComputerScreenshotMetadata(model);
	const tokensFreedByIndex = new Map<number, number>();
	const newestStrippable = findLastStrippableEntry(entries, start, metadataWire);
	if (newestStrippable < 0) return { removed: 0, tokensFreedByIndex };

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
	for (let index = Math.min(unacceptedStart, newestStrippable); index <= newestStrippable; index++) {
		const entry = entries[index]!;
		if (!isStrippableEntry(entry, metadataWire)) continue;
		const before = measure?.(entry);
		removed += stripEntryImages(entry, metadataWire, true);
		// Message entries keep their identity across rebuilds; custom entries are re-materialized.
		if (entry.type === "message") invalidateMessageCache(entry.message);
		if (measure && before !== undefined) tokensFreedByIndex.set(index, Math.max(0, before - measure(entry)));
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
	if (firstSignedIndex < 0) return { removed, tokensFreedByIndex };
	for (let index = firstSignedIndex - 1; index >= start; index--) {
		const entry = entries[index]!;
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const rewriteAt = Math.max(Date.now(), latestSignedAt);
		entry.message.historyRewriteAt = Math.max(entry.message.historyRewriteAt ?? rewriteAt, rewriteAt);
		invalidateMessageCache(entry.message);
		break;
	}
	return { removed, tokensFreedByIndex };
}
