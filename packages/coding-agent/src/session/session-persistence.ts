import type { CursorHistoryPayload } from "@oh-my-pi/pi-ai";
import { isAnthropicServerToolHistoryBlock } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import { countNewlines, isRecord, stringifyJson } from "@oh-my-pi/pi-utils";
import { PRESERVE_KEY as SNAPCOMPACT_PRESERVE_KEY } from "@oh-my-pi/snapcompact";
import {
	type BlobStore,
	externalizeImageDataSync,
	externalizeImageDataUrlSync,
	isBlobRef,
	isImageDataUrl,
} from "./blob-store";
import { coldStringStamp, isColdStringProperty } from "./cold-payload-store";
import type { FileEntry } from "./session-entries";

const MAX_PERSIST_CHARS = 500_000;
const TRUNCATION_NOTICE = "\n\n[Session persistence truncated large content]";
/** Minimum base64 length to externalize to blob store (skip tiny inline images) */
const BLOB_EXTERNALIZE_THRESHOLD = 1024;
const TEXT_CONTENT_KEY = "content";
/** Parent key under which snapcompact persists its base64 PNG frame archive
 *  (`preserveData.snapcompact.frames[]`). Frame objects are image payloads, so
 *  their base64 must externalize to the blob store rather than fall through to
 *  generic string truncation, which appends {@link TRUNCATION_NOTICE} and
 *  corrupts the base64 the provider decodes on resume. */
const SNAPCOMPACT_FRAMES_KEY = "frames";

function truncateString(value: string, maxLength: number): string {
	if (value.length <= maxLength) return value;
	let truncated = value.slice(0, maxLength);
	if (truncated.length > 0) {
		const last = truncated.charCodeAt(truncated.length - 1);
		if (last >= 0xd800 && last <= 0xdbff) {
			truncated = truncated.slice(0, -1);
		}
	}
	return truncated;
}

/** Detect strings damaged by an older persistence pass so loaders can migrate them safely. */
export function isPersistenceTruncatedString(value: unknown): value is string {
	return typeof value === "string" && value.endsWith(TRUNCATION_NOTICE);
}

/**
 * Whether `key` holds a string, without reading a string that is paged out: a
 * paged property is known to be one, and reading it would pull it back from
 * the scratch file just to answer a type question.
 */
function hasStringProperty(value: object, key: string): boolean {
	if (!(key in value)) return false;
	if (isColdStringProperty(value, key)) return true;
	const property: unknown = Reflect.get(value, key);
	return typeof property === "string";
}

export function isImageBlock(value: unknown): value is { type: "image"; data: string; mimeType?: string } {
	return (
		typeof value === "object" &&
		value !== null &&
		"type" in value &&
		(value as { type?: string }).type === "image" &&
		hasStringProperty(value, "data")
	);
}

function isImageMimeType(value: unknown): value is string {
	return typeof value === "string" && value.toLowerCase().startsWith("image/");
}

export function isImageDataPayload(value: unknown): value is { data: string; mimeType?: string } {
	return (
		typeof value === "object" &&
		value !== null &&
		hasStringProperty(value, "data") &&
		(isImageBlock(value) || ("mimeType" in value && isImageMimeType((value as { mimeType?: unknown }).mimeType)))
	);
}

/**
 * True when an image payload sits in a persistence position whose base64 is
 * externalized to the blob store instead of truncated as a generic string: a
 * `content` image block, an `images[]` entry, or a snapcompact frame under
 * `frames[]`. The eager load path uses the same position check but deliberately
 * leaves snapcompact frames as references for lazy context rebuilding.
 */
export function isExternalizableImagePosition(
	value: unknown,
	key: string | undefined,
): value is { data: string; mimeType?: string } {
	if (!isImageDataPayload(value)) return false;
	return (key === TEXT_CONTENT_KEY && isImageBlock(value)) || key === "images" || key === SNAPCOMPACT_FRAMES_KEY;
}

/**
 * `{ ...source, [key]: replacement }` that never reads `source[key]`: a paged
 * string must not be pulled back from the scratch file only to be replaced by
 * the blob ref minted from it.
 */
function withReplacedOwnProperty(source: object, key: string, replacement: unknown): Record<PropertyKey, unknown> {
	const copy: Record<PropertyKey, unknown> = {};
	for (const childKey of Reflect.ownKeys(source)) {
		if (!Object.getOwnPropertyDescriptor(source, childKey)?.enumerable) continue;
		copy[childKey] = childKey === key ? replacement : Reflect.get(source, childKey);
	}
	return copy;
}

/** True for a non-empty string — marks signature/encrypted fields whose block must persist verbatim. */
function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

interface ExternalizedImage {
	readonly key: string;
	/** What identified the string when the ref was minted; a paged string is never remembered. */
	readonly token: object | string;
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
 *
 * The memo remembers what identifies the data, never a copy of it: a paged
 * base64 is identified by the cold store's assignment stamp, which changes on
 * every setter call, so a hit costs no read of the scratch file and no hash. A
 * string the cold store does not hold is identified by its own identity — the
 * payload holds it anyway, and once the property is paged the next persist
 * mints afresh from the stamp and lets go of it.
 */
const externalizedImageRefs = new WeakMap<BlobStore, WeakMap<object, ExternalizedImage>>();

/**
 * The blob ref `payload[key]` persists as, or `undefined` when it stays inline
 * (not a string, already a ref, or below the threshold). Mints the blob on a
 * miss; both the rewrite check and the rewrite itself go through here, so a
 * paged base64 is read from the scratch file once per assignment, never once
 * per pass.
 */
function blobRefForImagePayload(
	blobStore: BlobStore,
	payload: object,
	key: string,
	mimeType: string | undefined,
): string | undefined {
	let refs = externalizedImageRefs.get(blobStore);
	const cached = refs?.get(payload);
	const stamp = coldStringStamp(payload, key);
	const token: object | string = stamp ?? Reflect.get(payload, key);
	if (cached && cached.key === key && cached.token === token && cached.mimeType === mimeType) return cached.ref;
	// A miss reads the string — the only read of a paged base64, since a hit
	// above answers from the stamp alone.
	const data: unknown = stamp === undefined ? token : Reflect.get(payload, key);
	if (typeof data !== "string" || isBlobRef(data) || data.length < BLOB_EXTERNALIZE_THRESHOLD) return undefined;
	const ref = externalizeImageDataSync(blobStore, data, mimeType);
	if (!refs) {
		refs = new WeakMap();
		externalizedImageRefs.set(blobStore, refs);
	}
	refs.set(payload, { key, token, mimeType, ref });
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
			// UTF-8 blobs cannot represent lone surrogates; JSON preserves them.
			if (record.length < BLOB_EXTERNALIZE_THRESHOLD || isBlobRef(record) || !record.isWellFormed()) return record;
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

function snapcompactArchiveNeedsRewrite(archive: Record<string, unknown>, blobStore: BlobStore): boolean {
	if (persistenceNodeNeedsRewrite(archive.frames, blobStore, SNAPCOMPACT_FRAMES_KEY)) return true;
	const view = archive.withoutThinking;
	return isRecord(view) && isRecord(view.archive) && snapcompactArchiveNeedsRewrite(view.archive, blobStore);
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
	if (typeof obj === "object" && obj !== null) {
		if ("type" in obj && obj.type === "image_generation_call" && "result" in obj) {
			const ref = blobRefForImagePayload(blobStore, obj, "result", undefined);
			if (ref !== undefined) return withReplacedOwnProperty(obj, "result", ref);
		}
		if (isExternalizableImagePosition(obj, key)) {
			const ref = blobRefForImagePayload(blobStore, obj, "data", obj.mimeType);
			if (ref !== undefined) return withReplacedOwnProperty(obj, "data", ref);
		}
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
		if (key === "image_url" && isImageDataUrl(obj)) {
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
			const limit = Math.max(0, MAX_PERSIST_CHARS - TRUNCATION_NOTICE.length);
			return `${truncateString(obj, limit)}${TRUNCATION_NOTICE}`;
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
		if (!persistenceNodeNeedsRewrite(obj, blobStore)) return obj;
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
function persistenceNodeNeedsRewrite(obj: unknown, blobStore: BlobStore, key?: string): boolean {
	if (obj === null || obj === undefined) return false;
	if (typeof obj === "string") {
		if (
			obj.length > MAX_PERSIST_CHARS &&
			key !== "thinkingSignature" &&
			key !== "thoughtSignature" &&
			key !== "textSignature"
		)
			return true;
		if (key === "image_url" && isImageDataUrl(obj)) return true;
		return false;
	}
	if (Array.isArray(obj)) {
		for (const item of obj) {
			if (
				item !== null && typeof item === "object"
					? persistenceNodeNeedsRewrite(item, blobStore, key)
					: persistenceNodeNeedsRewrite(item, blobStore, key)
			)
				return true;
		}
		return false;
	}
	if (typeof obj === "object") {
		if ("jsonlEvents" in obj) return true;
		// Externalize shapes rewrite (not verbatim): check before the
		// atomic/verbatim classification below.
		if ("type" in obj && obj.type === "image_generation_call" && "result" in obj) {
			if (blobRefForImagePayload(blobStore, obj, "result", undefined) !== undefined) return true;
		}
		if (isExternalizableImagePosition(obj, key)) {
			if (blobRefForImagePayload(blobStore, obj, "data", obj.mimeType) !== undefined) return true;
		}
		if (isAtomicPersistenceNode(obj, key)) return false;
		for (const childKey in obj) {
			if (!Object.hasOwn(obj, childKey)) continue;
			const value = (obj as Record<string, unknown>)[childKey];
			if (isSnapcompactArchiveSlot(key, childKey, value)) {
				if (snapcompactArchiveNeedsRewrite(value, blobStore)) return true;
				continue;
			}
			if (persistenceNodeNeedsRewrite(value, blobStore, childKey)) return true;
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

export function prepareEntryForPersistence(entry: FileEntry, blobStore: BlobStore): FileEntry {
	const projected = externalizeCursorHistoryRecords(
		stripSpilledMcpStructuredContent(stripReplayedReasoningSignatures(entry)),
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
