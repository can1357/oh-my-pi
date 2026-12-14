import {
	applyShakeRegions,
	type ProgressiveShakeItem,
	type ShakeActionLevel,
	type ShakeApplicationItem,
	type ShakeApplicationRegion,
} from "@oh-my-pi/pi-agent-core/compaction";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { AssistantMessage, TextContent, ToolResultMessage, UserContentBlock } from "@oh-my-pi/pi-ai";
import { INTERRUPTED_THINKING_MESSAGE_TYPE, stripImagesFromMessage } from "./messages";
import type { SessionEntry } from "./session-entries";
import type { IdleCompactionMarkerInfo } from "./compaction/labels";

import {
	isPersistenceTruncatedString,
	MAX_PERSIST_CHARS,
	persistedPrefixLength,
	persistedText,
	TRUNCATION_NOTICE,
} from "./session-persistence";
import { SHAKE_DELTA_TYPE } from "./compaction/types";

export { SHAKE_DELTA_TYPE };

export const PRUNED_IMAGE_PLACEHOLDER = "[image pruned from context]";

type PersistedSpan = { end: number; digest: string };
type Replacement = { replacement: string; replacementTokens: number; level: ShakeActionLevel };
/** Sparse edits address an ancestor entry, never the transient message index. */
export type ShakeEdit = { entryId: string } & (
	| { kind: "images" | "thinking" | "suppressNote" }
	| { kind: "pruneImages"; count: number; historyRewriteAt?: number }
	| (Replacement &
			(
				| {
						kind: "block" | "prose";
						blockIndex: number;
						start: number;
						end: number;
						tokens: number;
						digest: string;
						persisted?: PersistedSpan;
				  }
				| { kind: "toolResult"; toolCallId: string; digest: string; persistedDigest?: string }
				| { kind: "toolExchange"; assistantId: string; toolCallId: string; toolName: string; callTokens: number }
			))
);
/** A single ordered pass, including its replay timestamp and provider usage adjustment. */
export interface ShakeDelta {
	at: number;
	ops: ShakeEdit[];
	/** Rejected surgical prune passes to omit on this branch only. */
	reverts?: string[];
	/** Display-only summary of this pass, recorded atomically with its reductions. */
	marker?: IdleCompactionMarkerInfo;
	anchor?: {
		entryId: string;
		tokensRemoved: number;
		contextSnapshot: NonNullable<AssistantMessage["contextSnapshot"]>;
	};
}

type SpliceRegion = Extract<ShakeApplicationRegion, { kind: "block" | "prose" }>;
// A previous model-only splice can move the persisted cutoff even when the new text fits the cap.
// Key by content identity, not transient block index (thinking/collapse can shift later blocks).
const projectedCutoff = Symbol("shake.persistedPrefixLength");

function textSource(region: SpliceRegion): { key: object & { [projectedCutoff]?: number }; text: string } | undefined {
	const owner = region.entry.type === "message" ? region.entry.message : region.entry;
	if (!("content" in owner)) return;
	if (typeof owner.content === "string") return { key: owner, text: owner.content };
	const block = Array.isArray(owner.content) ? owner.content[region.blockIndex] : undefined;
	if (block?.type === "text") return { key: block, text: block.text };
}

function observeSplice(region: SpliceRegion, replacement: string) {
	const source = textSource(region);
	if (!source) return;
	const cutoff = source.key[projectedCutoff] ?? persistedPrefixLength(source.text);
	if (cutoff >= source.text.length) return;
	const nextCutoff =
		region.start >= cutoff
			? cutoff
			: region.end === source.text.length
				? Number.POSITIVE_INFINITY
				: cutoff - (Math.min(cutoff, region.end) - region.start) + replacement.length;
	return () => {
		const next = textSource(region);
		if (next) next.key[projectedCutoff] = nextCutoff;
	};
}

const digest = (text: string) => Bun.hash.wyhash(text, 0n).toString(16);
// Ignore image blocks: a later image-only prune does not invalidate a result's text replacement.
function resultDigest(content: readonly { type: string; text?: string }[], persisted = false): string {
	let hash = 0n;
	for (const block of content) {
		if (block.type === "text") {
			const signed =
				"textSignature" in block && typeof block.textSignature === "string" && block.textSignature.length > 0;
			hash = Bun.hash.wyhash(persisted && !signed ? persistedText(block.text!) : block.text!, hash);
		}
	}
	return hash.toString(16);
}

/** Encode an elision against the text of the currently projected tool result. */
export function shakeToolResultEdit(
	entryId: string,
	message: ToolResultMessage,
	replacement: string,
	replacementTokens: number,
	level: ShakeActionLevel,
): Extract<ShakeEdit, { kind: "toolResult" }> {
	return {
		entryId,
		kind: "toolResult",
		toolCallId: message.toolCallId,
		level,
		replacement,
		replacementTokens,
		digest: resultDigest(message.content),
		...(message.content.some(block => block.type === "text" && block.text.length > MAX_PERSIST_CHARS) && {
			persistedDigest: resultDigest(message.content, true),
		}),
	};
}

/** Persist the planner's replacements, not its source entries or artifact originals. */
export function shakePlanDelta(items: readonly ProgressiveShakeItem[]): ShakeDelta {
	const ops = items.map(({ region, level, replacement, replacementTokens }): ShakeEdit => {
		const entryId = region.entry.id;
		if (region.kind === "thinking") return { kind: "thinking", entryId };
		const base = { entryId, level, replacement, replacementTokens };
		switch (region.kind) {
			case "block":
			case "prose": {
				const { kind, blockIndex, start, end, tokens } = region;
				const source = textSource(region);
				let persisted: PersistedSpan | undefined;
				if (source) {
					const cutoff = source.key[projectedCutoff] ?? persistedPrefixLength(source.text);
					if (start < cutoff && end > cutoff) {
						// Only consume the truncation notice when this splice consumes the entire missing suffix.
						const tail = end === source.text.length ? TRUNCATION_NOTICE : "";
						persisted = { end: cutoff + tail.length, digest: digest(source.text.slice(start, cutoff) + tail) };
					}
				}
				return {
					...base,
					kind,
					blockIndex,
					start,
					end,
					tokens,
					digest: digest(region.originalText),
					...(persisted && { persisted }),
				};
			}
			case "toolResult": {
				const message = region.entry.message;
				if (message.role !== "toolResult") throw new Error("Shake result targets a non-result message");
				return shakeToolResultEdit(entryId, message, replacement, replacementTokens, level);
			}
			case "toolExchange": {
				const { kind, toolCallId, toolName, callTokens } = region;
				return { ...base, kind, toolCallId, toolName, callTokens, assistantId: region.assistantEntry.id };
			}
		}
	});
	return { at: Date.now(), ops };
}

/** Copy-on-write image removal used for both planning token savings and replay. */
export function applyShakeImages(entry: SessionEntry): { entry: SessionEntry; removed: number } {
	if (entry.type === "message") {
		const message = { ...entry.message };
		if (message.role === "fileMention") message.files = message.files.map(file => (file.image ? { ...file } : file));
		if (
			message.role === "toolResult" &&
			message.details &&
			typeof message.details === "object" &&
			"images" in message.details
		) {
			message.details = { ...message.details };
		}
		const removed = stripImagesFromMessage(message);
		if (removed) return { entry: { ...entry, message }, removed };
	} else if (entry.type === "custom_message" && Array.isArray(entry.content)) {
		const content = entry.content.filter(block => block.type !== "image");
		const removed = entry.content.length - content.length;
		if (removed) {
			if (!content.length) content.push({ type: "text", text: "[image removed]" });
			return { entry: { ...entry, content }, removed };
		}
	}
	return { entry, removed: 0 };
}

type Editable = Extract<SessionEntry, { type: "message" | "custom_message" }>;

function pruneContentImages<T extends UserContentBlock>(
	content: string | T[],
	count: number,
): (T | TextContent)[] | undefined {
	if (typeof content === "string") return undefined;
	let reduced: (T | TextContent)[] | undefined;
	for (let i = 0; count > 0 && i < content.length; i++) {
		if (content[i].type !== "image") continue;
		(reduced ??= content.slice())[i] = { type: "text", text: PRUNED_IMAGE_PLACEHOLDER };
		count--;
	}
	return reduced;
}

function applySurgicalImages(entry: Editable, op: Extract<ShakeEdit, { kind: "pruneImages" }>): Editable {
	let { count } = op;
	const carrier = entry.type === "custom_message" ? entry : entry.message;
	const marker =
		op.historyRewriteAt === undefined
			? undefined
			: {
					historyRewriteAt: Math.max(
						"historyRewriteAt" in carrier ? (carrier.historyRewriteAt ?? 0) : 0,
						op.historyRewriteAt,
					),
				};
	if (entry.type === "custom_message") {
		const content = pruneContentImages(entry.content, count);
		return content ? { ...entry, ...marker, content } : entry;
	}
	const message = entry.message;
	switch (message.role) {
		case "custom":
		case "hookMessage": {
			const content = pruneContentImages(message.content, count);
			return content ? { ...entry, message: { ...message, ...marker, content } } : entry;
		}
		case "user":
		case "developer":
		case "toolResult": {
			const content = pruneContentImages(message.content, count);
			return content ? { ...entry, message: { ...message, ...marker, content } } : entry;
		}
		case "bashExecution": {
			if (!message.images?.length) return entry;
			const images = count >= message.images.length ? undefined : message.images.slice(count);
			return { ...entry, message: { ...message, ...marker, images } };
		}
		case "fileMention": {
			if (!message.files.some(file => file.image)) return entry;
			const files = message.files.map(file =>
				file.image && count-- > 0
					? { ...file, image: undefined, content: file.content || PRUNED_IMAGE_PLACEHOLDER }
					: file,
			);
			return { ...entry, message: { ...message, ...marker, files } };
		}
		default:
			return entry;
	}
}

function writable<T extends Editable>(entry: T): T {
	if (entry.type === "custom_message")
		return { ...entry, content: Array.isArray(entry.content) ? entry.content.slice() : entry.content };
	const message = { ...entry.message };
	if ("content" in message && Array.isArray(message.content)) message.content = message.content.slice();
	return { ...entry, message };
}

function nonnegative(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isEdit(value: unknown): value is ShakeEdit {
	if (!isRecord(value) || typeof value.entryId !== "string") return false;
	switch (value.kind) {
		case "images":
		case "thinking":
		case "suppressNote":
			return true;
		case "pruneImages":
			return (
				nonnegative(value.count) &&
				value.count > 0 &&
				(value.historyRewriteAt === undefined || nonnegative(value.historyRewriteAt))
			);
	}
	if (
		typeof value.replacement !== "string" ||
		!nonnegative(value.replacementTokens) ||
		(value.level !== "compact" && value.level !== "elide" && value.level !== "collapse")
	)
		return false;
	switch (value.kind) {
		case "toolResult":
			return typeof value.toolCallId === "string" && typeof value.digest === "string";
		case "toolExchange":
			return (
				typeof value.assistantId === "string" &&
				typeof value.toolName === "string" &&
				typeof value.toolCallId === "string" &&
				nonnegative(value.callTokens)
			);
		case "block":
		case "prose":
			return (
				(value.blockIndex === -1 || nonnegative(value.blockIndex)) &&
				nonnegative(value.start) &&
				nonnegative(value.end) &&
				value.start < value.end &&
				nonnegative(value.tokens) &&
				typeof value.digest === "string"
			);
		default:
			return false;
	}
}

function validAnchor(value: unknown): value is NonNullable<ShakeDelta["anchor"]> {
	if (!isRecord(value) || typeof value.entryId !== "string" || !nonnegative(value.tokensRemoved)) return false;
	const snapshot = value.contextSnapshot;
	return (
		isRecord(snapshot) &&
		nonnegative(snapshot.promptTokens) &&
		nonnegative(snapshot.nonMessageTokens) &&
		["toolSchemaTokens", "historyRewriteTokensRemoved", "compactionEpoch", "lastMessageTimestamp"].every(
			key => snapshot[key] === undefined || nonnegative(snapshot[key]),
		)
	);
}

function spliceSlot(
	entry: Editable,
	op: Extract<ShakeEdit, { kind: "block" | "prose" }>,
): { blockIndex: number; end: number } | undefined {
	const owner = entry.type === "message" ? entry.message : entry;
	if (!("content" in owner)) return;
	const match = (text: string, blockIndex: number) => {
		if (op.end <= text.length && digest(text.slice(op.start, op.end)) === op.digest)
			return { blockIndex, end: op.end };
		const disk = op.persisted;
		if (
			disk &&
			isPersistenceTruncatedString(text) &&
			nonnegative(disk.end) &&
			disk.end > op.start &&
			disk.end <= text.length &&
			digest(text.slice(op.start, disk.end)) === disk.digest
		)
			return { blockIndex, end: disk.end };
	};
	if (typeof owner.content === "string") return op.blockIndex === -1 ? match(owner.content, -1) : undefined;
	if (!Array.isArray(owner.content)) return;
	const block = owner.content[op.blockIndex];
	const slot = block?.type === "text" ? match(block.text, op.blockIndex) : undefined;
	if (slot) return slot;
	// Removing an earlier image may shift the slot. Only rebind an unambiguous match.
	let found: { blockIndex: number; end: number } | undefined;
	for (const [i, candidate] of owner.content.entries()) {
		const other = candidate.type === "text" ? match(candidate.text, i) : undefined;
		if (!other) continue;
		if (found) return;
		found = other;
	}
	return found;
}

function suppressNote(entry: Editable): Editable {
	if (entry.type === "custom_message" && entry.customType === INTERRUPTED_THINKING_MESSAGE_TYPE)
		return { ...entry, content: "", excludeFromContext: true };
	if (
		entry.type === "message" &&
		entry.message.role === "custom" &&
		entry.message.customType === INTERRUPTED_THINKING_MESSAGE_TYPE
	)
		return { ...entry, message: { ...entry.message, content: "", excludeFromContext: true } };
	return entry;
}

/** One event's mutable overlay. Shared primitives only receive entries owned by this pass. */
class ShakePass {
	readonly items: ShakeApplicationItem[] = [];
	readonly owned = new Set<Editable>();
	constructor(
		readonly path: SessionEntry[],
		readonly indices: Map<string, number>,
	) {}

	copy<T extends Editable>(entry: T): T {
		if (this.owned.has(entry)) return entry;
		const clone = writable(entry);
		this.owned.add(clone);
		this.path[this.indices.get(entry.id)!] = clone;
		return clone;
	}

	queue(op: ShakeEdit): void {
		const pos = this.indices.get(op.entryId);
		if (pos === undefined) return;
		const entry = this.path[pos];
		if (entry.type !== "message" && entry.type !== "custom_message") return;
		switch (op.kind) {
			case "images":
				this.path[pos] = applyShakeImages(entry).entry;
				return;
			case "pruneImages":
				this.path[pos] = applySurgicalImages(entry, op);
				return;
			case "suppressNote":
				this.path[pos] = suppressNote(entry);
				return;
			case "block":
			case "prose": {
				const slot = spliceSlot(entry, op);
				if (slot) this.items.push({ ...op, region: { ...op, ...slot, entry: this.copy(entry) } });
				return;
			}
		}
		if (entry.type !== "message") return;
		const message = entry.message;
		switch (op.kind) {
			case "thinking":
				if (message.role === "assistant")
					this.items.push({
						region: { kind: "thinking", entry: this.copy(entry) },
						replacement: "",
						replacementTokens: 0,
					});
				return;
			case "toolResult": {
				if (message.role !== "toolResult" || message.toolCallId !== op.toolCallId) return;
				const actual = resultDigest(message.content);
				if (actual === op.digest || actual === op.persistedDigest)
					this.items.push({ ...op, region: { ...op, entry: this.copy(entry) } });
				return;
			}
			case "toolExchange": {
				if (
					message.role !== "toolResult" ||
					message.toolCallId !== op.toolCallId ||
					message.collapsedAt ||
					message.collapsedStub
				)
					return;
				const assistantPos = this.indices.get(op.assistantId);
				const assistant = assistantPos === undefined ? undefined : this.path[assistantPos];
				if (
					assistant?.type !== "message" ||
					assistant.message.role !== "assistant" ||
					!assistant.message.content.some(
						b => b.type === "toolCall" && b.id === op.toolCallId && b.name === op.toolName,
					)
				)
					return;
				this.items.push({
					...op,
					region: { ...op, entry: this.copy(entry), assistantEntry: this.copy(assistant) },
				});
			}
		}
	}

	applyAnchor(anchor: NonNullable<ShakeDelta["anchor"]>): void {
		const pos = this.indices.get(anchor.entryId);
		if (pos === undefined) return;
		const entry = this.path[pos];
		if (entry.type !== "message" || entry.message.role !== "assistant") return;
		const existing = entry.message.contextSnapshot;
		const contextSnapshot = existing
			? {
					...existing,
					historyRewriteTokensRemoved: (existing.historyRewriteTokensRemoved ?? 0) + anchor.tokensRemoved,
				}
			: { ...anchor.contextSnapshot };
		this.path[pos] = { ...entry, message: { ...entry.message, contextSnapshot } };
	}
}

/** IDs of prior surgical reductions reverted by one branch-local journal entry. */
export function shakeRollbackIds(entry: SessionEntry): readonly string[] | undefined {
	if (entry.type !== "custom" || entry.customType !== SHAKE_DELTA_TYPE || !isRecord(entry.data)) return;
	const ids = entry.data.reverts;
	if (Array.isArray(ids) && ids.length > 0 && ids.every(id => typeof id === "string")) return ids;
}

/** Apply only events encountered on this root-to-leaf path, to their ancestors. */
export function projectShakeBranch(path: SessionEntry[]): SessionEntry[] {
	if (!path.some(entry => entry.type === "custom" && entry.customType === SHAKE_DELTA_TYPE)) return path;
	let reverted: Set<string> | undefined;
	for (const entry of path) {
		const ids = shakeRollbackIds(entry);
		if (!ids) continue;
		reverted ??= new Set();
		for (const id of ids) reverted.add(id);
	}
	const projected = path.slice();
	const indices = new Map<string, number>();
	for (const [index, event] of path.entries()) {
		if (event.type === "custom" && event.customType === SHAKE_DELTA_TYPE) {
			// Preserve tree topology but consume this event, so projecting this view again is inert.
			projected[index] = { ...event, customType: `${SHAKE_DELTA_TYPE}:applied`, data: undefined };
			const delta = event.data;
			if (
				!reverted?.has(event.id) &&
				!indices.has(event.id) &&
				isRecord(delta) &&
				nonnegative(delta.at) &&
				Array.isArray(delta.ops)
			) {
				const pass = new ShakePass(projected, indices);
				for (const op of delta.ops) if (isEdit(op)) pass.queue(op);
				applyShakeRegions(pass.items, delta.at, observeSplice);
				if (validAnchor(delta.anchor)) pass.applyAnchor(delta.anchor);
			}
		}
		indices.set(event.id, index);
	}
	return projected;
}
