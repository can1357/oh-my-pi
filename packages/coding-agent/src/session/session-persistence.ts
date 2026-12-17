import type { CursorHistoryPayload } from "@oh-my-pi/pi-ai";
import { isAnthropicServerToolHistoryBlock } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import { countNewlines, isRecord, logger, stringifyJson } from "@oh-my-pi/pi-utils";
import { isShellTrace } from "@oh-my-pi/pi-wire";
import { PRESERVE_KEY as SNAPCOMPACT_PRESERVE_KEY } from "@oh-my-pi/snapcompact";
import {
	type BlobStore,
	externalizeImageDataSync,
	externalizeImageDataUrlSync,
	isAudioDataUrl,
	isBlobPackRef,
	isBlobRef,
	isImageDataUrl,
} from "./blob-store";
import type { FileEntry } from "./session-entries";
import { SHAKE_DELTA_TYPE } from "./compaction/types";

export const MAX_PERSIST_CHARS = 500_000;
export const TRUNCATION_NOTICE = "\n\n[Session persistence truncated large content]";
/** Minimum base64 length to externalize to blob store (skip tiny inline images) */
const BLOB_EXTERNALIZE_THRESHOLD = 1024;
const TEXT_CONTENT_KEY = "content";
/** Parent key under which snapcompact persists its base64 PNG frame archive
 *  (`preserveData.snapcompact.frames[]`). Frame objects are image payloads, so
 *  their base64 must externalize to the blob store rather than fall through to
 *  generic string truncation, which appends {@link TRUNCATION_NOTICE} and
 *  corrupts the base64 the provider decodes on resume. */
const SNAPCOMPACT_FRAMES_KEY = "frames";

/** First unavailable UTF-16 offset when generic text is clipped, preserving surrogate pairs. */
export function persistedPrefixLength(value: string): number {
	if (value.length <= MAX_PERSIST_CHARS) return value.length;
	const limit = MAX_PERSIST_CHARS - TRUNCATION_NOTICE.length;
	const last = value.charCodeAt(limit - 1);
	return last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit;
}

/** Exact on-disk form of a generic unsigned text field, including surrogate-safe clipping. */
export function persistedText(value: string): string {
	if (value.length <= MAX_PERSIST_CHARS) return value;
	return `${value.slice(0, persistedPrefixLength(value))}${TRUNCATION_NOTICE}`;
}

/** Detect strings damaged by an older persistence pass so loaders can migrate them safely. */
export function isPersistenceTruncatedString(value: unknown): value is string {
	return typeof value === "string" && value.endsWith(TRUNCATION_NOTICE);
}

export function isImageBlock(value: unknown): value is { type: "image"; data: string; mimeType?: string } {
	return (
		typeof value === "object" &&
		value !== null &&
		"type" in value &&
		(value as { type?: string }).type === "image" &&
		"data" in value &&
		typeof (value as { data?: string }).data === "string"
	);
}

function isAudioBlock(value: unknown): value is { type: "audio"; data: string; mimeType?: string } {
	return (
		typeof value === "object" &&
		value !== null &&
		"type" in value &&
		(value as { type?: string }).type === "audio" &&
		"data" in value &&
		typeof (value as { data?: string }).data === "string"
	);
}

function isImageMimeType(value: unknown): value is string {
	return typeof value === "string" && value.toLowerCase().startsWith("image/");
}

function isAudioMimeType(value: unknown): value is string {
	return typeof value === "string" && value.toLowerCase().startsWith("audio/");
}

export function isImageDataPayload(value: unknown): value is { data: string; mimeType?: string } {
	return (
		typeof value === "object" &&
		value !== null &&
		"data" in value &&
		typeof (value as { data?: string }).data === "string" &&
		(isImageBlock(value) ||
			isAudioBlock(value) ||
			("mimeType" in value &&
				(isImageMimeType((value as { mimeType?: unknown }).mimeType) ||
					isAudioMimeType((value as { mimeType?: unknown }).mimeType))))
	);
}

/**
 * True when an image or audio payload sits in a persistence position whose base64 is
 * externalized to the blob store instead of truncated as a generic string: a
 * `content` image/audio block, a `VideoContent.preview` block, an `images[]`/`audios[]`
 * entry, or a snapcompact frame under `frames[]`. The eager load path uses the same
 * position check but deliberately leaves snapcompact frames as references for lazy
 * context rebuilding.
 */
export function isExternalizableImagePosition(
	value: unknown,
	key: string | undefined,
): value is { data: string; mimeType?: string } {
	if (!isImageDataPayload(value)) return false;
	return (
		(key === TEXT_CONTENT_KEY && (isImageBlock(value) || isAudioBlock(value))) ||
		(key === "preview" && isImageBlock(value)) ||
		key === "images" ||
		key === "audios" ||
		key === SNAPCOMPACT_FRAMES_KEY
	);
}

function shouldExternalizeImagePayload(
	value: unknown,
	key: string | undefined,
): value is { data: string; mimeType?: string } {
	if (!isExternalizableImagePosition(value, key)) return false;
	if (isBlobRef(value.data) || value.data.length < BLOB_EXTERNALIZE_THRESHOLD) return false;
	return true;
}

/** True for a non-empty string — marks signature/encrypted fields whose block must persist verbatim. */
function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

interface ExternalizedImage {
	readonly data: string;
	readonly mimeType: string | undefined;
	readonly ref: string;
}

/**
 * Blob refs already minted for live image payload objects, per blob store.
 * The persisted copy of an entry is structurally shared while the in-memory
 * entry keeps its base64, so without this every full rewrite would decode,
 * hash, and stat every image in the session again. A hit requires the
 * payload's current data and mime type, so a payload mutated in place is
 * externalized afresh; keying by store keeps a ref minted into one blob dir
 * from being reused for another.
 */
const externalizedImageRefs = new WeakMap<BlobStore, WeakMap<object, ExternalizedImage>>();

function externalizeImagePayloadSync(
	blobStore: BlobStore,
	payload: object,
	data: string,
	mimeType: string | undefined,
): string {
	let refs = externalizedImageRefs.get(blobStore);
	const cached = refs?.get(payload);
	if (cached && cached.data === data && cached.mimeType === mimeType) return cached.ref;
	const ref = externalizeImageDataSync(blobStore, data, mimeType);
	if (!refs) {
		refs = new WeakMap();
		externalizedImageRefs.set(blobStore, refs);
	}
	refs.set(payload, { data, mimeType, ref });
	return ref;
}

interface ExternalizedCursorHistory {
	/** The records array the persisted copy was built from; a payload given new records is externalized afresh. */
	readonly records: readonly string[];
	readonly persisted: CursorHistoryPayload;
}

/** Persisted copies of live Cursor history payloads, per blob store; see {@link externalizedImageRefs}. */
const externalizedCursorHistories = new WeakMap<BlobStore, WeakMap<CursorHistoryPayload, ExternalizedCursorHistory>>();

/**
 * Move a Cursor turn's large server records into the blob store, keeping their refs in the line.
 *
 * Every assistant message of a turn carries all the records written since the turn's user message, so the same
 * records (tool results, signed reasoning) repeat across messages and the inline copies grow the session file by
 * megabytes per turn. Content-addressed blobs store each record once; the loader restores the strings.
 */
function externalizeCursorHistoryRecords(entry: FileEntry, blobStore: BlobStore): FileEntry {
	if (entry.type !== "message" || entry.message.role !== "assistant") return entry;
	const message = entry.message;
	const payload = message.providerPayload;
	if (payload?.type !== "cursorHistory" || !Array.isArray(payload.records)) return entry;
	let memo = externalizedCursorHistories.get(blobStore);
	const cached = memo?.get(payload);
	let persisted = cached?.records === payload.records ? cached.persisted : undefined;
	if (!persisted) {
		let changed = false;
		const records = payload.records.map(record => {
			if (record.length < BLOB_EXTERNALIZE_THRESHOLD || isBlobRef(record)) return record;
			changed = true;
			return blobStore.putSync(Buffer.from(record, "utf8")).ref;
		});
		persisted = changed ? { ...payload, records } : payload;
		if (!memo) {
			memo = new WeakMap();
			externalizedCursorHistories.set(blobStore, memo);
		}
		memo.set(payload, { records: payload.records, persisted });
	}
	if (persisted === payload) return entry;
	return { ...entry, message: { ...message, providerPayload: persisted } };
}

/**
 * Drop every blob ref remembered for `blobStore`, so the next persist checks
 * each blob on disk again. Call when a session write failed: a ref whose line
 * never reached a session file is unreferenced, so `omp gc` may collect its blob.
 */
export function forgetExternalizedBlobs(blobStore: BlobStore): void {
	externalizedImageRefs.delete(blobStore);
	externalizedCursorHistories.delete(blobStore);
	externalizedShellTraces.delete(blobStore);
}

/** Packed refs of live shell traces, per blob store, so a rewrite does not pack the same trace again. */
const externalizedShellTraces = new WeakMap<BlobStore, WeakMap<object, string>>();

/** Lazy `details.trace` accessors the loader installed, by the `details` object holding them. */
const lazyShellTraces = new WeakMap<object, { ref: string; get: () => unknown }>();

function rememberShellTraceRef(blobStore: BlobStore, trace: object, ref: string): void {
	let memo = externalizedShellTraces.get(blobStore);
	if (!memo) {
		memo = new WeakMap();
		externalizedShellTraces.set(blobStore, memo);
	}
	memo.set(trace, ref);
}

/**
 * True for `holder[key]` being a trace accessor {@link installLazyShellTraces} installed: walkers
 * that scan every field skip it, so they do not read the trace back from its pack.
 */
export function isUnreadShellTrace(holder: object, key: string): boolean {
	if (key !== "trace") return false;
	const lazy = lazyShellTraces.get(holder);
	return lazy !== undefined && Object.getOwnPropertyDescriptor(holder, key)?.get === lazy.get;
}

/** The `blobpack:` ref behind `holder.trace` while it is the unread accessor {@link installLazyShellTraces} put there. */
export function lazyShellTraceRef(holder: object): string | undefined {
	return isUnreadShellTrace(holder, "trace") ? lazyShellTraces.get(holder)?.ref : undefined;
}

/**
 * A shallow copy of `record` for a display projection: an unread trace accessor stays unread in the
 * copy (a spread would read the trace from its pack), and the copy is known to hold it.
 */
export function copyKeepingUnreadShellTrace(record: Record<string, unknown>): Record<string, unknown> {
	const lazy = lazyShellTraces.get(record);
	if (!lazy || !isUnreadShellTrace(record, "trace")) return { ...record };
	const copy: Record<string, unknown> = {};
	for (const key of Object.keys(record)) {
		if (key === "trace") Object.defineProperty(copy, key, Object.getOwnPropertyDescriptor(record, key)!);
		else copy[key] = record[key];
	}
	lazyShellTraces.set(copy, lazy);
	return copy;
}

/**
 * The `blobpack:` ref a tool result's shell trace persists as; undefined keeps the trace inline.
 * A trace the loader installed keeps its ref without being read.
 */
function shellTraceRef(details: Record<string, unknown>, blobStore: BlobStore): string | undefined {
	const lazy = lazyShellTraces.get(details);
	if (lazy && isUnreadShellTrace(details, "trace")) return lazy.ref;
	const trace = details.trace;
	if (isBlobPackRef(trace)) return trace;
	if (!isShellTrace(trace)) return undefined;
	const cached = externalizedShellTraces.get(blobStore)?.get(trace);
	if (cached) return cached;
	const json = JSON.stringify(trace);
	if (json.length < BLOB_EXTERNALIZE_THRESHOLD) return undefined;
	const ref = blobStore.putPackedSync(Buffer.from(json, "utf8"));
	if (ref === undefined) return undefined;
	rememberShellTraceRef(blobStore, trace, ref);
	return ref;
}

/**
 * Move a tool result's shell visualization trace (`details.trace`, up to about a megabyte per bash
 * call) into a blob pack, keeping its `blobpack:` ref in the line. {@link installLazyShellTraces}
 * reads it back when a replay first asks for it.
 */
function externalizeShellTrace(entry: FileEntry, blobStore: BlobStore): FileEntry {
	if (entry.type !== "message" || entry.message.role !== "toolResult") return entry;
	const details: unknown = entry.message.details;
	if (!isRecord(details) || !Object.hasOwn(details, "trace")) return entry;
	const ref = shellTraceRef(details, blobStore);
	if (ref === undefined) return entry;
	// Copy key by key: a spread would read the lazy accessor this keeps unread.
	const persisted: Record<string, unknown> = {};
	for (const key of Object.keys(details)) persisted[key] = key === "trace" ? ref : details[key];
	return { ...entry, message: { ...entry.message, details: persisted } };
}

/**
 * Turn each persisted `details.trace` ref in `entries` into an accessor that reads the trace from
 * its pack on first use, so loading a session does not read every bash trace it holds. A record
 * that is gone reads as no trace: the card draws the plain command. A loaded trace is held weakly:
 * the card drawing it keeps it (and its restored visualization), and once nothing does, a later
 * access reads it again, so a long session's drawn traces do not pile up in memory.
 */
export function installLazyShellTraces(entries: readonly FileEntry[], blobStore: BlobStore): void {
	for (const entry of entries) {
		if (entry.type === "message") installLazyShellTrace(entry.message, blobStore);
	}
}

/** {@link installLazyShellTraces} for bare messages, as a session mirror receives them. */
export function installLazyShellTracesInMessages(messages: readonly unknown[], blobStore: BlobStore): void {
	for (const message of messages) installLazyShellTrace(message, blobStore);
}

function installLazyShellTrace(message: unknown, blobStore: BlobStore): void {
	if (!isRecord(message) || message.role !== "toolResult") return;
	const details: unknown = message.details;
	if (!isRecord(details) || lazyShellTraces.has(details)) return;
	const ref = details.trace;
	if (!isBlobPackRef(ref)) return;
	let gone = false;
	let warned = false;
	let held: WeakRef<object> | undefined;
	const unavailable = (error?: unknown): undefined => {
		if (!warned) {
			warned = true;
			logger.warn("Stored shell trace is unavailable; rendering without visualization", {
				ref,
				...(error === undefined ? {} : { error: String(error) }),
			});
		}
		return undefined;
	};
	// A property read must not throw: a failed read (EMFILE, EIO) reads as no trace and is retried
	// on the next access; only a record that is gone or unreadable is given up on. A record missing
	// while its pack is locked may be mid-move (gc stages a pack it then restores) and is retried too.
	const get = (): unknown => {
		if (gone) return undefined;
		const kept = held?.deref();
		if (kept) return kept;
		let data: Buffer | null;
		try {
			data = blobStore.getPackedSync(ref);
			if (!data) {
				if (blobStore.isPackLockedSync(ref)) return undefined;
				// The lock was free after the miss, so a move that caused it has finished: read again.
				data = blobStore.getPackedSync(ref);
			}
		} catch (error) {
			return unavailable(error);
		}
		let trace: unknown;
		try {
			trace = data && JSON.parse(data.toString("utf8"));
		} catch (error) {
			gone = true;
			return unavailable(error);
		}
		if (!isRecord(trace)) {
			gone = true;
			return unavailable();
		}
		held = new WeakRef(trace);
		rememberShellTraceRef(blobStore, trace, ref);
		return trace;
	};
	Object.defineProperty(details, "trace", {
		configurable: true,
		enumerable: true,
		get,
		set(this: object, value: unknown) {
			Object.defineProperty(this, "trace", { value, writable: true, enumerable: true, configurable: true });
		},
	});
	lazyShellTraces.set(details, { ref, get });
}

/** True for the snapcompact archive slot, `preserveData[PRESERVE_KEY]`. */
function isSnapcompactArchiveSlot(
	key: string | undefined,
	childKey: string,
	value: unknown,
): value is Record<string, unknown> {
	return key === "preserveData" && childKey === SNAPCOMPACT_PRESERVE_KEY && isRecord(value);
}

/**
 * The snapcompact archive under `preserveData[PRESERVE_KEY]`: its frames
 * externalize to the blob store, and every other field persists verbatim. The
 * next compaction re-renders the archive from `text`, so a cut would drop the
 * newest history uncounted and render {@link TRUNCATION_NOTICE} into the frames.
 */
function persistSnapcompactArchive(archive: Record<string, unknown>, blobStore: BlobStore): Record<string, unknown> {
	const frames = truncateForPersistence(archive.frames, blobStore, SNAPCOMPACT_FRAMES_KEY);
	const persisted = frames === archive.frames ? archive : { ...archive, frames };
	const view = archive.withoutThinking;
	if (!isRecord(view) || !isRecord(view.archive)) return persisted;
	const viewArchive = persistSnapcompactArchive(view.archive, blobStore);
	return viewArchive === view.archive
		? persisted
		: { ...persisted, withoutThinking: { ...view, archive: viewArchive } };
}

function snapcompactArchiveNeedsRewrite(archive: Record<string, unknown>): boolean {
	if (persistenceNodeNeedsRewrite(archive.frames, SNAPCOMPACT_FRAMES_KEY)) return true;
	const view = archive.withoutThinking;
	return isRecord(view) && isRecord(view.archive) && snapcompactArchiveNeedsRewrite(view.archive);
}

function isEncryptedOpenAiCompactionItem(value: unknown): value is Record<string, unknown> {
	return (
		isRecord(value) &&
		(value.type === "compaction" || value.type === "compaction_summary") &&
		isNonEmptyString(value.encrypted_content)
	);
}

function persistOpenAiRemoteCompaction(state: Record<string, unknown>, blobStore: BlobStore): Record<string, unknown> {
	const compactionItem = state.compactionItem;
	const history = state.replacementHistory;
	const keepCompactionItem = isEncryptedOpenAiCompactionItem(compactionItem);
	if (!keepCompactionItem && !Array.isArray(history)) {
		return truncateForPersistence(state, blobStore, "openaiRemoteCompaction") as Record<string, unknown>;
	}

	const ordinary = { ...state };
	if (keepCompactionItem) delete ordinary.compactionItem;
	if (Array.isArray(history)) delete ordinary.replacementHistory;
	const persisted = truncateForPersistence(ordinary, blobStore, "openaiRemoteCompaction") as Record<string, unknown>;
	let persistedHistory = history;
	if (Array.isArray(history)) {
		let changed: unknown[] | undefined;
		for (let i = 0; i < history.length; i++) {
			const item = history[i];
			const next = isEncryptedOpenAiCompactionItem(item)
				? item
				: truncateForPersistence(item, blobStore, "replacementHistory");
			if (next === item) continue;
			changed ??= history.slice();
			changed[i] = next;
		}
		persistedHistory = changed ?? history;
	}
	if (persisted === ordinary && persistedHistory === history) return state;
	// `ordinary` is a private projection, so neither assignment mutates the live state.
	if (keepCompactionItem) persisted.compactionItem = compactionItem;
	if (Array.isArray(history)) persisted.replacementHistory = persistedHistory;
	return persisted;
}

function persistEntryForPersistence(entry: FileEntry, blobStore: BlobStore): FileEntry {
	if (
		entry.type !== "compaction" ||
		!isRecord(entry.preserveData) ||
		!isRecord(entry.preserveData.openaiRemoteCompaction)
	) {
		return truncateForPersistence(entry, blobStore) as FileEntry;
	}
	const state = entry.preserveData.openaiRemoteCompaction;
	const preserveData = { ...entry.preserveData };
	delete preserveData.openaiRemoteCompaction;
	const ordinary = { ...entry, preserveData };
	const persisted = truncateForPersistence(ordinary, blobStore) as typeof ordinary;
	const persistedState = persistOpenAiRemoteCompaction(state, blobStore);
	if (persisted === ordinary && persistedState === state) return entry;
	return { ...persisted, preserveData: { ...persisted.preserveData, openaiRemoteCompaction: persistedState } };
}

/**
 * Recursively truncate large strings in an object for session persistence.
 * - Truncates oversized string fields (key-agnostic), except signed/encrypted
 *   blocks and signature keys, which persist verbatim
 * - Externalizes oversized image payloads to blob refs
 * - Updates lineCount when content is truncated
 * - Returns original object if no changes needed (structural sharing)
 *
 * Runs in one synchronous tick so an OOM/SIGKILL landing right after a persist
 * call returns cannot lose the entry. Image externalization happens via the
 * synchronous blob-store path (`fs.writeFileSync`), so blob bytes are in the
 * kernel page cache before the JSONL line referencing them is written.
 */
function truncateForPersistence(obj: unknown, blobStore: BlobStore, key?: string): unknown {
	if (obj === null || obj === undefined) return obj;
	if (
		typeof obj === "object" &&
		"type" in obj &&
		obj.type === "image_generation_call" &&
		"result" in obj &&
		typeof obj.result === "string" &&
		!isBlobRef(obj.result) &&
		obj.result.length >= BLOB_EXTERNALIZE_THRESHOLD
	) {
		return { ...obj, result: externalizeImagePayloadSync(blobStore, obj, obj.result, undefined) };
	}
	if (shouldExternalizeImagePayload(obj, key)) {
		return { ...obj, data: externalizeImagePayloadSync(blobStore, obj, obj.data, obj.mimeType) };
	}
	// Signed content is bound to its exact bytes: a truncated `thinking`/`text`/
	// `arguments` no longer matches its signature and a truncated
	// `redacted_thinking` blob is undecryptable, so the provider 400s the replay.
	// Persist signed blocks verbatim — never truncate, externalize, or descend.
	// Unsigned blocks (e.g. an interrupted stream) have no such binding and stay
	// truncatable for size control.
	// Anthropic validates native web-search and tool-search history byte-for-byte
	// on replay. Keep the complete typed block atomic, including opaque content.
	if (typeof obj === "object" && "type" in obj && obj.type === "anthropicServerTool" && "block" in obj) {
		const block = obj.block;
		if (typeof block === "object" && block !== null && "type" in block && typeof block.type === "string") {
			const validationView = {
				type: block.type,
				...("name" in block ? { name: block.name } : {}),
				...("id" in block ? { id: block.id } : {}),
				...("tool_use_id" in block ? { tool_use_id: block.tool_use_id } : {}),
				...("content" in block ? { content: block.content } : {}),
			};
			if (isAnthropicServerToolHistoryBlock(validationView)) return obj;
		}
	}
	// Anthropic server-side compaction replay state: `encrypted_content` is
	// opaque provider state the API validates byte-for-byte on replay, so the
	// carrier persists atomically with its summary and metadata — both as a
	// message `providerPayload` (`type: "anthropicCompaction"`) and under the
	// preserveData slot, whose object carries no `type` marker of its own.
	// Cursor server records are addressed by the SHA-256 of their bytes and carry
	// signed reasoning, and Gemini native content replays its signed parts
	// byte-for-byte, so both persist atomically too.
	if (
		typeof obj === "object" &&
		obj !== null &&
		(("type" in obj &&
			(obj.type === "anthropicCompaction" || obj.type === "cursorHistory" || obj.type === "geminiNativeContent")) ||
			(key === "anthropicCompaction" && "content" in obj && typeof obj.content === "string"))
	) {
		return obj;
	}
	if (typeof obj === "object" && "type" in obj) {
		const signed =
			(obj.type === "thinking" && "thinkingSignature" in obj && isNonEmptyString(obj.thinkingSignature)) ||
			(obj.type === "text" && "textSignature" in obj && isNonEmptyString(obj.textSignature)) ||
			(obj.type === "toolCall" && "thoughtSignature" in obj && isNonEmptyString(obj.thoughtSignature));
		const redacted = obj.type === "redactedThinking" && "data" in obj && isNonEmptyString(obj.data);
		// OpenAI Responses reasoning items (providerPayload.items) carry
		// `encrypted_content`, server-validated on replay — atomic like signed blocks.
		const encryptedReasoning =
			obj.type === "reasoning" && "encrypted_content" in obj && isNonEmptyString(obj.encrypted_content);
		if (signed || redacted || encryptedReasoning) return obj;
	}

	if (typeof obj === "string") {
		if ((key === "image_url" && isImageDataUrl(obj)) || (key === "audio_url" && isAudioDataUrl(obj))) {
			return externalizeImageDataUrlSync(blobStore, obj);
		}
		if (obj.length > MAX_PERSIST_CHARS) {
			// Defensive: signature keys normally sit on blocks the guard above returns
			// verbatim, but if one is reached here (unknown carrier shape), preserve it —
			// truncation produces an invalid signature the API rejects, and clearing
			// drops reasoning context the provider needs on replay.
			if (key === "thinkingSignature" || key === "thoughtSignature" || key === "textSignature") {
				return obj;
			}
			return persistedText(obj);
		}
		return obj;
	}

	if (Array.isArray(obj)) {
		let changed = false;
		// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
		const result: unknown[] = new Array(obj.length);
		for (let i = 0; i < obj.length; i++) {
			const item = obj[i];
			const newItem = truncateForPersistence(item, blobStore, key);
			if (newItem !== item) changed = true;
			result[i] = newItem;
		}
		return changed ? result : obj;
	}

	if (typeof obj === "object") {
		// Two-phase: first a no-allocation scan for the only things that can
		// change (jsonlEvents presence, oversized/image/signature strings).
		// The common persisted entry is already clean and returns here with
		// zero array/tuple allocation; only a dirty node pays for the rebuild.
		if (!persistenceNodeNeedsRewrite(obj)) return obj;
		let changed = false;
		const entries: Array<readonly [string, unknown]> = [];
		for (const childKey in obj) {
			if (!Object.hasOwn(obj, childKey)) continue;
			const value = (obj as Record<string, unknown>)[childKey];
			// Strip transient/redundant properties that shouldn't be persisted.
			// - jsonlEvents: raw subprocess streaming events (already saved to artifact files)
			if (childKey === "jsonlEvents") {
				changed = true;
				continue;
			}
			const newValue = isSnapcompactArchiveSlot(key, childKey, value)
				? persistSnapcompactArchive(value, blobStore)
				: truncateForPersistence(value, blobStore, childKey);
			if (newValue !== value) changed = true;
			entries.push([childKey, newValue]);
		}
		if (!changed) return obj;

		const contentEntry = entries.find(([childKey]) => childKey === "content");
		const lineCountEntry = entries.find(([childKey]) => childKey === "lineCount");
		if (
			contentEntry &&
			typeof contentEntry[1] === "string" &&
			lineCountEntry &&
			typeof lineCountEntry[1] === "number"
		) {
			// Same count as `content.split("\n").length` without the array.
			const lineCount = countNewlines(contentEntry[1]) + 1;
			const updatedEntries = entries.map(([childKey, value]) =>
				childKey === "lineCount" ? ([childKey, lineCount] as const) : ([childKey, value] as const),
			);
			return Object.fromEntries(updatedEntries);
		}
		return Object.fromEntries(entries);
	}

	return obj;
}

/**
 * Whether this node can possibly change under `truncateForPersistence`:
 * carries `jsonlEvents`, an oversized or image-position string, or (for
 * objects) any child that can. Mirrors the change conditions of the rebuild
 * pass exactly — a false negative silently keeps oversized content, so when
 * in doubt this must return true.
 */
function persistenceNodeNeedsRewrite(obj: unknown, key?: string): boolean {
	if (obj === null || obj === undefined) return false;
	if (typeof obj === "string") {
		if (
			obj.length > MAX_PERSIST_CHARS &&
			key !== "thinkingSignature" &&
			key !== "thoughtSignature" &&
			key !== "textSignature"
		)
			return true;
		if ((key === "image_url" && isImageDataUrl(obj)) || (key === "audio_url" && isAudioDataUrl(obj))) return true;
		return false;
	}
	if (Array.isArray(obj)) {
		for (const item of obj) {
			if (
				item !== null && typeof item === "object"
					? persistenceNodeNeedsRewrite(item, key)
					: persistenceNodeNeedsRewrite(item, key)
			)
				return true;
		}
		return false;
	}
	if (typeof obj === "object") {
		if ("jsonlEvents" in obj) return true;
		// Externalize shapes rewrite (not verbatim): check before the
		// atomic/verbatim classification below.
		if (typeof obj === "object" && "type" in obj) {
			const typed = obj as Record<string, unknown>;
			if (
				typed.type === "image_generation_call" &&
				"result" in typed &&
				typeof typed.result === "string" &&
				!isBlobRef(typed.result) &&
				typed.result.length >= BLOB_EXTERNALIZE_THRESHOLD
			) {
				return true;
			}
		}
		if (shouldExternalizeImagePayload(obj, key)) return true;
		if (isAtomicPersistenceNode(obj, key)) return false;
		for (const childKey in obj) {
			if (!Object.hasOwn(obj, childKey)) continue;
			const value = (obj as Record<string, unknown>)[childKey];
			if (isSnapcompactArchiveSlot(key, childKey, value)) {
				if (snapcompactArchiveNeedsRewrite(value)) return true;
				continue;
			}
			if (persistenceNodeNeedsRewrite(value, childKey)) return true;
		}
		return false;
	}
	return false;
}

/**
 * True for nodes `truncateForPersistence` returns verbatim without
 * descending: image-generation results, externalizable image payloads,
 * anthropic server-tool/compaction carriers, and signed/encrypted blocks.
 * Must stay in sync with the early-return guards above the recursion.
 */
function isAtomicPersistenceNode(obj: object, key?: string): boolean {
	// NOTE: image_generation_call results and externalizable image payloads
	// are NOT atomic — truncateForPersistence rewrites them via the blob
	// store. They are checked explicitly in the predicate and must never be
	// classified here.
	if (typeof obj === "object" && "type" in obj) {
		const typed = obj as Record<string, unknown>;
		// Mirror the truncate guard exactly: only a block that passes
		// isAnthropicServerToolHistoryBlock is atomic. An interrupted,
		// corrupt, or forward-version block that FAILS validation falls
		// through here (and in the main function) into the generic
		// recursion, so oversized strings and jsonlEvents inside it are
		// still truncated/stripped instead of bypassing size controls.
		if (typed.type === "anthropicServerTool" && "block" in typed) {
			const block = typed.block;
			if (
				typeof block === "object" &&
				block !== null &&
				"type" in block &&
				typeof (block as { type?: unknown }).type === "string"
			) {
				const asBlock = block as Record<string, unknown>;
				const validationView = {
					type: asBlock.type as string,
					...("name" in asBlock ? { name: asBlock.name } : {}),
					...("id" in asBlock ? { id: asBlock.id } : {}),
					...("tool_use_id" in asBlock ? { tool_use_id: asBlock.tool_use_id } : {}),
					...("content" in asBlock ? { content: asBlock.content } : {}),
				};
				if (isAnthropicServerToolHistoryBlock(validationView)) return true;
			}
			return false;
		}
		if (
			typed.type === "anthropicCompaction" ||
			typed.type === "cursorHistory" ||
			typed.type === "geminiNativeContent" ||
			(key === "anthropicCompaction" && "content" in typed && typeof typed.content === "string")
		)
			return true;
		const signed =
			(typed.type === "thinking" && "thinkingSignature" in typed && isNonEmptyString(typed.thinkingSignature)) ||
			(typed.type === "text" && "textSignature" in typed && isNonEmptyString(typed.textSignature)) ||
			(typed.type === "toolCall" && "thoughtSignature" in typed && isNonEmptyString(typed.thoughtSignature));
		const redacted = typed.type === "redactedThinking" && "data" in typed && isNonEmptyString(typed.data);
		const encryptedReasoning =
			typed.type === "reasoning" && "encrypted_content" in typed && isNonEmptyString(typed.encrypted_content);
		if (signed || redacted || encryptedReasoning) return true;
	}
	return false;
}

/**
 * Read the duplication-relevant fields of an OpenAI Responses reasoning item.
 * Returns `undefined` for anything that is not a `type: "reasoning"` object, so
 * non-reasoning payload entries and corrupt signatures are never matched.
 */
function readReasoningItem(item: unknown): { encrypted_content?: string; id?: string } | undefined {
	if (item === null || typeof item !== "object") return undefined;
	if (!("type" in item) || item.type !== "reasoning") return undefined;
	const reasoning: { encrypted_content?: string; id?: string } = {};
	if ("encrypted_content" in item && typeof item.encrypted_content === "string" && item.encrypted_content.length > 0) {
		reasoning.encrypted_content = item.encrypted_content;
	}
	if ("id" in item && typeof item.id === "string" && item.id.length > 0) reasoning.id = item.id;
	return reasoning;
}

/**
 * True when a `thinkingSignature` (a JSON-encoded reasoning item) is already
 * carried by a reasoning item in the message's provider payload — matched on
 * `encrypted_content` (the load-bearing blob) when present, else on item `id`.
 * A signature the payload does not cover is never reported as recoverable, so it
 * is always kept.
 */
function signatureCoveredByPayload(
	signature: string,
	encrypted: ReadonlySet<string>,
	ids: ReadonlySet<string>,
): boolean {
	let parsed: unknown;
	try {
		parsed = JSON.parse(signature);
	} catch {
		return false;
	}
	const reasoning = readReasoningItem(parsed);
	if (!reasoning) return false;
	if (reasoning.encrypted_content) return encrypted.has(reasoning.encrypted_content);
	if (reasoning.id) return ids.has(reasoning.id);
	return false;
}

/**
 * Drop `thinkingSignature` from assistant thinking blocks whose reasoning item is
 * already carried, verbatim, in the message's OpenAI Responses `providerPayload`.
 *
 * Responses/Codex turns mint each reasoning item once and store it twice:
 * `providerPayload.items` (the authoritative native-history copy that replay and
 * remote compaction read) and `content[].thinkingSignature`, which is literally
 * `JSON.stringify(reasoningItem)` — including the large `encrypted_content` blob.
 * Replay only ever reads the payload; the signature is a no-payload fallback that
 * same-provider turns never reach and cross-model turns strip as untrustworthy.
 * Persisting both stores the encrypted reasoning twice for zero token or replay
 * benefit, so the on-disk copy drops the duplicate signature whenever its
 * reasoning item is recoverable from the payload. The in-memory entry is left
 * untouched; only the serialized line is slimmed.
 */
function stripReplayedReasoningSignatures(entry: FileEntry): FileEntry {
	if (entry.type !== "message" || entry.message.role !== "assistant") return entry;
	const message = entry.message;
	const payload = message.providerPayload;
	if (payload?.type !== "openaiResponsesHistory" || !Array.isArray(payload.items)) return entry;
	const hasSignedThinking = message.content.some(
		block =>
			block.type === "thinking" && typeof block.thinkingSignature === "string" && block.thinkingSignature.length > 0,
	);
	if (!hasSignedThinking) return entry;

	const encrypted = new Set<string>();
	const ids = new Set<string>();
	for (const rawItem of payload.items) {
		const reasoning = readReasoningItem(rawItem);
		if (!reasoning) continue;
		if (reasoning.encrypted_content) encrypted.add(reasoning.encrypted_content);
		if (reasoning.id) ids.add(reasoning.id);
	}
	if (encrypted.size === 0 && ids.size === 0) return entry;

	let changed = false;
	const content = message.content.map(block => {
		if (
			block.type !== "thinking" ||
			typeof block.thinkingSignature !== "string" ||
			block.thinkingSignature.length === 0
		) {
			return block;
		}
		if (!signatureCoveredByPayload(block.thinkingSignature, encrypted, ids)) return block;
		changed = true;
		return { ...block, thinkingSignature: undefined };
	});
	if (!changed) return entry;
	return { ...entry, message: { ...message, content } };
}

/**
 * Spilled MCP text already includes the rendered structured payload in its
 * artifact. Keep the live object for eval, but omit the duplicate from the
 * serialized top-level tool result. Never mutate the in-memory message.
 */
function stripSpilledMcpStructuredContent(entry: FileEntry): FileEntry {
	if (entry.type !== "message" || entry.message.role !== "toolResult") return entry;
	const details = entry.message.details;
	if (
		!isRecord(details) ||
		typeof details.serverName !== "string" ||
		typeof details.mcpToolName !== "string" ||
		!Object.hasOwn(details, "structuredContent") ||
		!isRecord(details.meta) ||
		!isRecord(details.meta.truncation) ||
		typeof details.meta.truncation.artifactId !== "string" ||
		details.meta.truncation.artifactId.length === 0
	) {
		return entry;
	}
	const persistedDetails = { ...details };
	delete persistedDetails.structuredContent;
	return { ...entry, message: { ...entry.message, details: persistedDetails } };
}

/** Bash widgets can include text from tapped pipes and redirected files, not just tool output. */
function stripWaitBashWidgets(entry: FileEntry): FileEntry {
	if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== "wait") {
		return entry;
	}
	const details = entry.message.details;
	if (!isRecord(details) || !Array.isArray(details.jobs)) return entry;
	const jobs: readonly unknown[] = details.jobs;
	let persistedJobs: unknown[] | undefined;
	for (let i = 0; i < jobs.length; i++) {
		const job = jobs[i];
		if (!isRecord(job) || job.type !== "bash" || !Object.hasOwn(job, "widget")) continue;
		const { widget: _widget, ...persistedJob } = job;
		(persistedJobs ??= jobs.slice())[i] = persistedJob;
	}
	if (!persistedJobs) return entry;
	return { ...entry, message: { ...entry.message, details: { ...details, jobs: persistedJobs } } };
}

export function prepareEntryForPersistence(entry: FileEntry, blobStore: BlobStore): FileEntry {
	if (entry.type === "custom" && entry.customType === SHAKE_DELTA_TYPE) return entry;
	const projected = externalizeShellTrace(
		externalizeCursorHistoryRecords(
			stripWaitBashWidgets(stripSpilledMcpStructuredContent(stripReplayedReasoningSignatures(entry))),
			blobStore,
		),
		blobStore,
	);
	try {
		return persistEntryForPersistence(projected, blobStore);
	} catch (error) {
		// The walk probes fields such as `data` and `type` with `in` and plain
		// reads, so it also reaches non-enumerable and inherited accessors that
		// the JSONL line never holds. Tool `details` can keep a library object
		// whose getter throws (firecrawl-js `SearchData.data`). Left unhandled,
		// that latches a disk failure, and every later rewrite of the session
		// meets the same entry, so nothing persists for the rest of the process.
		// Retry once on the plain JSON of the entry: it holds the fields the
		// line would serialize, and no accessors.
		let json: string | undefined;
		try {
			json = stringifyJson(projected);
		} catch {
			throw error;
		}
		if (json === undefined) throw error;
		try {
			return persistEntryForPersistence(JSON.parse(json), blobStore);
		} catch {
			// A cause the clone does not remove (blob I/O) fails again: keep the
			// first error so the logged cause stays stable.
			throw error;
		}
	}
}
