import * as fs from "node:fs";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import {
	ConcatSink,
	getBlobsDir,
	isEisdir,
	isEnoent,
	isEnotdir,
	isRecord,
	JSONL_PARSE_WINDOW,
	jsonlWindowEnd,
	parseJsonlLenient,
	parseJsonlLenientAsync,
} from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { Semaphore } from "../task/parallel";
import {
	BlobStore,
	isBlobRef,
	lazyImageDataSync,
	resolveImageData,
	resolveImageDataSync,
	resolveImageDataUrl,
	resolveImageDataUrlSync,
} from "./blob-store";
import {
	buildSessionContext,
	buildSessionContextFromLeafPath,
	selectSessionContextEntriesFromLeafPath,
	sessionContextEntryMetadata,
	type SessionContextEntryMetadata,
} from "./session-context";
import {
	CURRENT_SESSION_VERSION,
	type CompactionEntry,
	type FileEntry,
	type SessionEntry,
	type SessionHeader,
	sessionEntryLeafId,
} from "./session-entries";
import { sanitizeRehydratedOpenAIResponsesAssistantMessage } from "./messages";
import { generateId, migrateToCurrentVersion, migrateV1SessionEntry } from "./session-migrations";
import { isExternalizableImagePosition, isPersistenceTruncatedString } from "./session-persistence";
import { customSessionStorage, FileSessionStorage, type SessionStorage } from "./session-storage";
import { enotdir } from "./session-storage-errors";
import { readSessionHeaderPrefix } from "./session-header-id";
import {
	parseTitleSlotFromContent,
	parseTitleSlotLine,
	type SessionTitleUpdate,
	titleUpdateFromSlot,
} from "./session-title-slot";

const LF = new Uint8Array([0x0a]);

const STREAM_LOAD_THRESHOLD_BYTES = 8 * 1024 * 1024;
const STREAM_YIELD_BYTES = 1 * 1024 * 1024;
const STREAM_YIELD_ENTRIES = 8_192;
/**
 * Bytes per read of the streaming loader: the first read is small so a scan
 * that stops after a few records parses little, and each later read doubles up
 * to the full size.
 */
const STREAM_FIRST_READ_BYTES = 64 * 1024;
const STREAM_READ_BYTES = 1 * 1024 * 1024;
const BLOB_READ_CONCURRENCY = 8;

/**
 * Complete optional accounting fields from persisted/imported assistant turns.
 * Complete provider usage is left untouched; missing prices never discard reported tokens.
 */
export function normalizeAssistantUsage(message: Extract<AgentMessage, { role: "assistant" }>): boolean {
	const usage = message.usage;
	if (
		usage &&
		usage.input !== undefined &&
		usage.output !== undefined &&
		usage.cacheRead !== undefined &&
		usage.cacheWrite !== undefined &&
		usage.totalTokens !== undefined &&
		usage.cost?.input !== undefined &&
		usage.cost.output !== undefined &&
		usage.cost.cacheRead !== undefined &&
		usage.cost.cacheWrite !== undefined &&
		usage.cost.total !== undefined
	) {
		return false;
	}
	const input = usage?.input ?? 0;
	const output = usage?.output ?? 0;
	const cacheRead = usage?.cacheRead ?? 0;
	const cacheWrite = usage?.cacheWrite ?? 0;
	const cost = usage?.cost;
	message.usage = {
		...usage,
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens:
			usage?.totalTokens ??
			input +
				output +
				cacheRead +
				cacheWrite +
				(usage?.orchestration?.input ?? 0) +
				(usage?.orchestration?.cacheRead ?? 0) +
				(usage?.orchestration?.output ?? 0),
		cost: {
			...cost,
			input: cost?.input ?? 0,
			output: cost?.output ?? 0,
			cacheRead: cost?.cacheRead ?? 0,
			cacheWrite: cost?.cacheWrite ?? 0,
			total:
				cost?.total ?? (cost?.input ?? 0) + (cost?.output ?? 0) + (cost?.cacheRead ?? 0) + (cost?.cacheWrite ?? 0),
		},
	};
	return true;
}

export interface VisitEntriesFromFileStreamOptions {
	/** Stop after the visitor returns `false`. */
	shouldContinue?: () => boolean;
	/** Stop after this many valid or malformed JSONL records have been consumed. */
	maxRecords?: number;
	/** Read at most this many bytes from the file's current prefix. */
	maxBytes?: number;
	/** Yield to the macrotask queue after this many bytes have been consumed. */
	yieldEveryBytes?: number;
	/** Yield to the macrotask queue after this many entries have been visited. */
	yieldEveryEntries?: number;
	/** Called once for every malformed JSONL record skipped by the stream. */
	onMalformedRecord?: () => void;
	/** Rethrow missing source instead of visiting nothing (fork backstop). */
	throwIfMissing?: boolean;
	/**
	 * Called with each stream chunk's byte length as it is consumed. Lets
	 * callers derive the exact snapshot size without re-stating the file.
	 */
	onBytesConsumed?: (bytes: number) => void;
	/** Physical UTF-8 byte range of each valid record (including its newline, when present). */
	onEntryPosition?: (entry: FileEntry, offset: number, length: number) => void;
	/** Borrow an already-open source so scanning and indexed reads share one inode. */
	sourceFd?: number;
}

/** Controls how a missing session file is handled. */
export interface LoadSessionOptions {
	/** Propagate ENOENT instead of treating the path as a new empty session. */
	throwIfMissing?: boolean;
}

/** Parsed session entries plus corruption metadata needed by writable loaders. */
export interface SessionLoadResult {
	entries: FileEntry[];
	titleSlot: SessionTitleUpdate | undefined;
	malformedRecords: number;
	/** Byte length of the snapshot actually parsed, or `null` when the path did not exist. */
	sourceSize?: number | null;
	/** Whether non-empty session data was found without a valid leading session header. */
	invalidHeader: boolean;
}

function splitTitleSlot(content: string): { body: string; slot: SessionTitleUpdate | undefined } {
	const slot = titleUpdateFromSlot(parseTitleSlotFromContent(content));
	if (!slot) return { body: content, slot: undefined };
	const newlineIndex = content.indexOf("\n");
	return { body: content.slice(newlineIndex + 1), slot };
}

function isValidSessionHeader(entry: FileEntry | undefined): entry is SessionHeader {
	return entry?.type === "session" && typeof entry.id === "string";
}

function applyTitleSlot(entry: FileEntry | undefined, slot: SessionTitleUpdate | undefined): void {
	if (!slot || !isValidSessionHeader(entry)) return;
	if (slot.title && slot.title.length > 0) {
		entry.title = slot.title;
	} else {
		delete entry.title;
	}
	if (slot.source) {
		entry.titleSource = slot.source;
	} else {
		delete entry.titleSource;
	}
}

function sessionContentReader(content: string) {
	const { body, slot } = splitTitleSlot(content);
	let malformedRecords = 0;
	return {
		body,
		onMalformedRecord: () => {
			malformedRecords++;
		},
		result(entries: FileEntry[]): SessionLoadResult {
			applyTitleSlot(entries[0], slot);
			return {
				entries,
				titleSlot: slot,
				malformedRecords,
				sourceSize: Buffer.byteLength(content, "utf8"),
				invalidHeader: entries.length > 0 ? !isValidSessionHeader(entries[0]) : malformedRecords > 0,
			};
		},
	};
}

/** Parse session JSONL while stripping and folding the optional fixed title slot. */
export function parseSessionContent(content: string): SessionLoadResult {
	const reader = sessionContentReader(content);
	return reader.result(parseJsonlLenient<FileEntry>(reader.body, reader));
}

/** Read the session id from the header without parsing the rest of the transcript. */
export async function readSessionHeaderId(filePath: string): Promise<string | undefined> {
	try {
		return (await readSessionHeaderPrefix(filePath))?.header.id;
	} catch (err) {
		if (isEnoent(err) || isEnotdir(err) || isEisdir(err)) return undefined;
		throw err;
	}
}

/**
 * How far {@link firstSettledNewline} has searched for the end of one value.
 * Offsets count from the value's start, which consumed bytes before it do not move.
 */
interface SettleSearch {
	/** How many newlines past the value's first newline have been tried, the value unfinished at each. */
	tried: number;
	/** The newlines found past the last one tried, short of the next one to try. */
	found: number[];
	/** Where the search for the next newline resumes. */
	scanned: number;
}

/**
 * The first newline at which the value starting at `start` completes or
 * fails, or -1 while it is still unfinished. Trying one newline at a time
 * re-parses the growing range once per line, quadratic for a record that
 * spans many lines, and trying the buffer's last newline first parses every
 * record after this one. So the 1st, 2nd, 4th, … newlines past the value's
 * first one are tried and the gap past the last unsettled one is bisected: no
 * parsed range runs past twice the record's lines. `search` keeps the
 * progress, so a value that spans stream chunks goes on where the last chunk
 * left it, and nothing is parsed again until the buffer reaches the next
 * newline to try or, `atEnd`, the end of the file.
 */
function firstSettledNewline(view: Uint8Array, start: number, search: SettleSearch, atEnd: boolean): number {
	const settles = (newline: number): boolean => {
		const { values, error, done } = Bun.JSONL.parseChunk(view, start, start + newline + 1);
		return values.length > 0 || Boolean(error) || done;
	};
	while (true) {
		const wanted = Math.max(1, search.tried * 2) - search.tried;
		while (search.found.length < wanted) {
			const next = view.indexOf(0x0a, start + search.scanned);
			if (next < 0) {
				search.scanned = view.length - start;
				break;
			}
			search.found.push(next - start);
			search.scanned = next - start + 1;
		}
		const gap = search.found;
		if (gap.length === 0 || (gap.length < wanted && !atEnd)) return -1;
		if (!settles(gap.at(-1)!)) {
			search.tried += gap.length;
			search.found = [];
			// At the end of the file there is no further newline to try.
			if (gap.length < wanted) return -1;
			continue;
		}
		let low = 0;
		let high = gap.length - 1;
		while (low < high) {
			const middle = (low + high) >>> 1;
			if (settles(gap[middle]!)) high = middle;
			else low = middle + 1;
		}
		return start + gap[low]!;
	}
}
/** Parse session JSONL and visit each entry without retaining prior entries. */
export async function visitEntriesFromFileStream(
	filePath: string,
	visit: (entry: FileEntry) => void | boolean,
	options: VisitEntriesFromFileStreamOptions = {},
): Promise<SessionTitleUpdate | undefined> {
	let titleSlot: SessionTitleUpdate | undefined;
	let sawFirstLine = false;
	let sawFirstEntry = false;
	let bytesSinceYield = 0;
	let parseWorkSinceYield = 0;
	let entriesSinceYield = 0;
	let recordsSeen = 0;
	let sourceBytes = 0;
	let offset = 0;
	let stopped = false;
	const maxRecords = Math.max(0, options.maxRecords ?? Number.POSITIVE_INFINITY);
	const maxBytes = Math.max(0, options.maxBytes ?? Number.POSITIVE_INFINITY);
	const yieldEveryBytes = Math.max(0, options.yieldEveryBytes ?? STREAM_YIELD_BYTES);
	const yieldEveryEntries = Math.max(0, options.yieldEveryEntries ?? STREAM_YIELD_ENTRIES);
	const sink = new ConcatSink();
	const decoder = new TextDecoder();
	let visitorThrew = false;

	const yieldToMacrotask = (nextParse = 0): Promise<void> | undefined => {
		const bytesReady = yieldEveryBytes === 0 || bytesSinceYield < yieldEveryBytes;
		const entriesReady = yieldEveryEntries === 0 || entriesSinceYield < yieldEveryEntries;
		const parseReady = parseWorkSinceYield === 0 || parseWorkSinceYield + nextParse <= JSONL_PARSE_WINDOW;
		if (bytesReady && entriesReady && parseReady) return;
		bytesSinceYield = 0;
		entriesSinceYield = 0;
		parseWorkSinceYield = 0;
		return setImmediate();
	};
	const hasPayload = (bytes: Uint8Array, from: number, to: number): boolean => {
		for (let index = from; index < to; index++) {
			const byte = bytes[index];
			if (byte !== 0x09 && byte !== 0x0a && byte !== 0x0d && byte !== 0x20) return true;
		}
		return false;
	};
	// The value the previous drain left unfinished, now first in the buffer,
	// and how far the search for its end has got.
	let unfinished: SettleSearch | undefined;
	const drain = async (atEnd = false): Promise<void> => {
		const view = sink.flush();
		if (!view) return;
		if (options.onEntryPosition) {
			let consumed = 0;
			const emit = async (entry: FileEntry, start: number, end: number): Promise<void> => {
				if (!sawFirstEntry) {
					sawFirstEntry = true;
					applyTitleSlot(entry, titleSlot);
				}
				try {
					options.onEntryPosition?.(entry, offset + start, Math.min(end - start, sourceBytes - offset - start));
					stopped = visit(entry) === false;
					recordsSeen++;
					entriesSinceYield++;
					if (recordsSeen >= maxRecords) stopped = true;
				} catch (err) {
					visitorThrew = true;
					throw err;
				}
				const pause = yieldToMacrotask();
				if (pause) await pause;
			};
			const skipMalformed = (from: number, to: number): void => {
				if (hasPayload(view, from, to)) options.onMalformedRecord?.();
				recordsSeen++;
				if (recordsSeen >= maxRecords) stopped = true;
			};
			while (consumed < view.length && !stopped) {
				if (recordsSeen >= maxRecords || options.shouldContinue?.() === false) {
					stopped = true;
					break;
				}
				const start = consumed;
				let search = unfinished;
				unfinished = undefined;
				let recordEnd: number;
				if (search) recordEnd = firstSettledNewline(view, start, search, atEnd);
				else {
					const firstNewline = view.indexOf(0x0a, consumed);
					if (firstNewline < 0) break;
					const firstLine = decoder.decode(view.subarray(start, firstNewline)).trim();
					if (!firstLine) {
						consumed = firstNewline + 1;
						continue;
					}
					let lineEntry: FileEntry | undefined;
					try {
						lineEntry = JSON.parse(firstLine) as FileEntry;
					} catch {}
					if (lineEntry) {
						consumed = firstNewline + 1;
						await emit(lineEntry, start, consumed);
						continue;
					}
					recordEnd = firstNewline;
				}
				let settled = false;
				while (recordEnd >= 0 && !settled) {
					const { values, error, read, done } = Bun.JSONL.parseChunk(view, start, recordEnd + 1);
					if (values.length > 0) {
						// `read` is the absolute end of the parsed value. On success the
						// record keeps its trailing whitespace and newline.
						const valueEnd = error ? read : recordEnd + 1;
						consumed = recordEnd + 1;
						await emit(values[0] as FileEntry, start, valueEnd);
						if (error && !stopped) skipMalformed(read, recordEnd);
						settled = true;
					} else if (error || done) {
						// Malformed before any value: skip its physical line only.
						const errorStart = Math.max(start, read);
						const nextNewline = view.indexOf(0x0a, errorStart);
						consumed = nextNewline + 1;
						skipMalformed(errorStart, nextNewline);
						settled = true;
					} else {
						search ??= { tried: 0, found: [], scanned: recordEnd - start + 1 };
						recordEnd = firstSettledNewline(view, start, search, atEnd);
					}
				}
				if (settled) continue;
				if (!atEnd) {
					unfinished = search;
					break;
				}
				// The value never completes before EOF: one malformed record.
				consumed = view.length;
				skipMalformed(start, view.length);
			}
			sink.consume(consumed);
			offset += consumed;
			return;
		}
		const lastNewline = view.lastIndexOf(0x0a);
		if (lastNewline === -1) return;
		let buffer: Uint8Array = view.subarray(0, lastNewline + 1);
		let consumed = 0;
		const advance = (count: number): void => {
			consumed += count;
			buffer = buffer.subarray(count);
		};
		// Bound the native parse itself, not just the subsequent visitor calls.
		let window = JSONL_PARSE_WINDOW;
		while (buffer.length > 0 && !stopped) {
			if (recordsSeen >= maxRecords) {
				stopped = true;
				break;
			}
			const end = jsonlWindowEnd(buffer, 0, window);
			const partial = end < buffer.length;
			const input = partial ? buffer.subarray(0, end) : buffer;
			const pause = yieldToMacrotask(input.length);
			if (pause) await pause;
			parseWorkSinceYield += input.length;
			const { values, error, read, done } = Bun.JSONL.parseChunk(input);
			for (const value of values) {
				if (recordsSeen >= maxRecords) {
					stopped = true;
					break;
				}
				if (options.shouldContinue && !options.shouldContinue()) {
					stopped = true;
					break;
				}
				const entry = value as FileEntry;
				if (!sawFirstEntry) {
					sawFirstEntry = true;
					applyTitleSlot(entry, titleSlot);
				}
				try {
					if (visit(entry) === false) {
						stopped = true;
						break;
					}
					recordsSeen++;
					entriesSinceYield++;
					if (recordsSeen >= maxRecords) {
						stopped = true;
						break;
					}
				} catch (err) {
					visitorThrew = true;
					throw err;
				}
				const pause = yieldToMacrotask();
				if (pause) await pause;
			}
			if (stopped) break;
			if (error) {
				// Malformed record: skip past the next newline and continue.
				const nextNewline = buffer.indexOf(0x0a, read);
				if (nextNewline === -1) break; // rest of the bad line not yet received
				if (hasPayload(buffer, read, nextNewline)) options.onMalformedRecord?.();
				recordsSeen++;
				advance(nextNewline + 1);
				window = 1;
				if (recordsSeen >= maxRecords) {
					stopped = true;
					break;
				}
				continue;
			}
			if (read === 0) {
				if (done && partial) {
					// An entire window of whitespace is consumed without producing a value.
					advance(input.length);
					window = JSONL_PARSE_WINDOW;
					continue;
				}
				if (partial) {
					// The record runs past the window, not past the buffered input.
					window = Math.max(window, input.length) * 2;
					continue;
				}
				if (atEnd) {
					if (hasPayload(buffer, 0, buffer.length)) options.onMalformedRecord?.();
					recordsSeen++;
					advance(buffer.length);
				}
				break;
			}
			advance(read);
			if (done) {
				advance(input.length - read);
				if (!partial) break;
			}
			if (partial) window = Math.min(JSONL_PARSE_WINDOW, Math.max(window, input.length) * 2);
		}
		sink.consume(consumed);
		offset += consumed;
	};

	let handle: fsp.FileHandle | undefined;
	try {
		const size =
			options.sourceFd !== undefined
				? fs.fstatSync(options.sourceFd).size
				: ((handle = await fsp.open(filePath, "r")), (await handle.stat()).size);
		let unread = Math.min(maxBytes, size);
		const readBuffer = Buffer.allocUnsafe(Math.min(STREAM_READ_BYTES, unread));
		let readSize = STREAM_FIRST_READ_BYTES;
		while (unread > 0 && !stopped) {
			const toRead = Math.min(readSize, unread);
			const bytesRead =
				options.sourceFd !== undefined
					? fs.readSync(options.sourceFd, readBuffer, 0, toRead, sourceBytes)
					: (await handle!.read(readBuffer, 0, toRead, null)).bytesRead;
			if (bytesRead === 0) break;
			readSize = Math.min(readSize * 2, STREAM_READ_BYTES);
			const chunk = readBuffer.subarray(0, bytesRead);
			unread -= bytesRead;
			sourceBytes += bytesRead;
			bytesSinceYield += bytesRead;
			options.onBytesConsumed?.(bytesRead);
			if (chunk.lastIndexOf(0x0a) === -1) {
				if (recordsSeen >= maxRecords) {
					stopped = true;
					break;
				}
				sink.append(chunk);
				const pause = yieldToMacrotask();
				if (pause) await pause;
				continue;
			}
			sink.append(chunk);
			if (!sawFirstLine) {
				const buffered = sink.flush()!;
				const newline = buffered.indexOf(0x0a);
				if (newline !== -1) {
					sawFirstLine = true;
					const firstLine = decoder.decode(buffered.subarray(0, newline)).trim();
					if (firstLine) {
						const slot = parseTitleSlotLine(firstLine);
						if (slot) {
							titleSlot = titleUpdateFromSlot(slot);
							sink.consume(newline + 1);
							offset += newline + 1;
						}
					}
				}
			}
			await drain();
			const pause = yieldToMacrotask();
			if (pause) await pause;
		}
		if (!stopped && recordsSeen < maxRecords && !sink.isEmpty) {
			sink.append(LF);
			await drain(true);
		}
	} catch (err) {
		if (visitorThrew) throw err;
		if (options.throwIfMissing && (isEnoent(err) || isEnotdir(err))) {
			throw err;
		}
		if (isEnoent(err) && sourceBytes === 0) {
			return undefined;
		}
		throw err;
	} finally {
		await handle?.close();
	}
	return titleSlot;
}
/** Exported for testing — the ≥8MiB streaming path (works on any file size). */
export async function loadEntriesFromFileStream(
	filePath: string,
	options?: Pick<VisitEntriesFromFileStreamOptions, "throwIfMissing">,
): Promise<SessionLoadResult> {
	const entries: FileEntry[] = [];
	let malformedRecords = 0;
	let bytesConsumed = 0;
	const titleSlot = await visitEntriesFromFileStream(
		filePath,
		entry => {
			entries.push(entry);
		},
		{
			onMalformedRecord: () => {
				malformedRecords++;
			},
			throwIfMissing: options?.throwIfMissing,
			onBytesConsumed: bytes => {
				bytesConsumed += bytes;
			},
		},
	);
	return {
		entries,
		titleSlot,
		malformedRecords,
		sourceSize: bytesConsumed,
		invalidHeader: entries.length > 0 ? !isValidSessionHeader(entries[0]) : malformedRecords > 0,
	};
}
/** Exported for compaction.test.ts */
export function parseSessionEntries(content: string): FileEntry[] {
	return parseSessionContent(content).entries;
}
function shouldStreamEntries(storage: SessionStorage, size: number): boolean {
	return customSessionStorage(storage) === undefined && size >= STREAM_LOAD_THRESHOLD_BYTES;
}

async function loadWithKnownSize(
	filePath: string,
	storage: SessionStorage,
	size: number,
	options?: { throwIfMissing?: boolean },
): Promise<SessionLoadResult> {
	let loaded: SessionLoadResult;
	if (shouldStreamEntries(storage, size)) {
		loaded = await loadEntriesFromFileStream(filePath, { throwIfMissing: options?.throwIfMissing });
	} else {
		const reader = sessionContentReader(await storage.readText(filePath));
		loaded = reader.result(await parseJsonlLenientAsync<FileEntry>(reader.body, reader));
	}
	return loaded.invalidHeader ? { ...loaded, entries: [] } : loaded;
}

/**
 * Windows reports ENOENT when a path component is a regular file, where POSIX
 * yields ENOTDIR. Inspecting the leaf itself and then climbing to the first
 * existing ancestor distinguishes that path error from a genuinely missing
 * file.
 */
export async function hasFileAsPathComponent(filePath: string): Promise<boolean> {
	let current = path.resolve(filePath);
	for (;;) {
		try {
			return !(await fsp.stat(current)).isDirectory();
		} catch {
			// Missing component: climb to the first existing ancestor.
		}
		const parent = path.dirname(current);
		if (parent === current) return false;
		current = parent;
	}
}

/** Load and validate a session while retaining malformed-record diagnostics. */
export async function loadSessionFile(
	filePath: string,
	storage: SessionStorage = new FileSessionStorage(),
	options: LoadSessionOptions = {},
): Promise<SessionLoadResult> {
	try {
		const statSize = storage.statSync(filePath).size;
		return await loadWithKnownSize(filePath, storage, statSize, options);
	} catch (caught) {
		// Windows reports ENOENT where POSIX reports ENOTDIR for a path running
		// through a regular file; restore ENOTDIR so that path error is never
		// masked as a missing session.
		const err =
			isEnoent(caught) &&
			process.platform === "win32" &&
			customSessionStorage(storage) === undefined &&
			(await hasFileAsPathComponent(filePath))
				? enotdir(filePath)
				: caught;
		if (options?.throwIfMissing && (isEnoent(err) || isEnotdir(err))) {
			throw err;
		}
		if (isEnoent(err)) {
			return {
				entries: [],
				titleSlot: undefined,
				malformedRecords: 0,
				sourceSize: null,
				invalidHeader: false,
			};
		}
		throw err;
	}
}

/**
 * Load the valid entries from a session file, skipping malformed records.
 * Each call returns freshly parsed entries owned by the caller.
 */
export async function loadEntriesFromFile(
	filePath: string,
	storage: SessionStorage = new FileSessionStorage(),
	options?: { throwIfMissing?: boolean },
): Promise<FileEntry[]> {
	return (await loadSessionFile(filePath, storage, options)).entries;
}

/** Physical payload source and migrated identity shared by resume and read-only history. */
export interface PositionedSessionEntry extends SessionContextEntryMetadata {
	offset: number;
	length: number;
	firstKeptEntryId?: string;
}

/** Stream canonical migrations; caller owns the returned source descriptor and must close or adopt it. */
export async function visitSessionFileForResume(
	filePath: string,
	visit: (entry: SessionEntry, position: PositionedSessionEntry) => void,
	options: LoadSessionOptions = {},
): Promise<SessionLoadResult & { migrated: boolean; sourceFd?: number }> {
	let sourceFd: number;
	try {
		sourceFd = fs.openSync(filePath, "r");
	} catch (error) {
		const err =
			isEnoent(error) && process.platform === "win32" && (await hasFileAsPathComponent(filePath))
				? enotdir(filePath)
				: error;
		if (options.throwIfMissing || !isEnoent(err)) throw err;
		return {
			entries: [],
			titleSlot: undefined,
			malformedRecords: 0,
			sourceSize: null,
			invalidHeader: false,
			migrated: false,
		};
	}
	let transferred = false;
	try {
		let header: SessionHeader | undefined;
		let version = CURRENT_SESSION_VERSION;
		let malformedRecords = 0;
		let sourceSize = 0;
		let invalidHeader = false;
		let migrated = false;
		let parentId: string | null = null;
		const ids = new Set<string>();
		const legacyIds: Array<string | undefined> = [undefined];
		const rawIds: Array<string | undefined> = [undefined];
		const forwardReferences: Array<{ position: PositionedSessionEntry; target: number }> = [];
		const titleSlot = await visitEntriesFromFileStream(filePath, () => !invalidHeader, {
			sourceFd,
			throwIfMissing: options.throwIfMissing,
			onBytesConsumed: bytes => {
				sourceSize += bytes;
			},
			onMalformedRecord: () => {
				malformedRecords++;
			},
			onEntryPosition: (entry, offset, length) => {
				if (!header) {
					if (!isValidSessionHeader(entry)) {
						invalidHeader = true;
						return;
					}
					header = entry;
					version = header.version ?? 1;
					header.version = Math.max(version, CURRENT_SESSION_VERSION);
					migrated = version < CURRENT_SESSION_VERSION;
					return;
				}
				const arrayIndex = legacyIds.length;
				rawIds.push(entry.type === "session" ? undefined : entry.id);
				if (entry.type === "session") {
					legacyIds.push(undefined);
					return;
				}
				const target =
					version < 2 && entry.type === "compaction"
						? (entry as CompactionEntry & { firstKeptEntryIndex?: number }).firstKeptEntryIndex
						: undefined;
				if (version < 2) {
					const id = generateId(ids);
					migrateV1SessionEntry(
						entry,
						id,
						parentId,
						target === arrayIndex ? id : target === undefined ? undefined : legacyIds[target],
					);
				}
				legacyIds.push(entry.id);
				ids.add(entry.id);
				parentId = entry.id;
				migrateToCurrentVersion([{ ...header, version: Math.max(version, 2) }, entry]);
				if (entry.type === "message" && entry.message.role === "assistant") {
					const sanitized = sanitizeRehydratedOpenAIResponsesAssistantMessage(entry.message);
					if (sanitized !== entry.message) {
						entry.message = sanitized;
						migrated = true;
					}
				}
				const position: PositionedSessionEntry = {
					...sessionContextEntryMetadata(entry),
					offset,
					length,
					firstKeptEntryId: entry.type === "compaction" ? entry.firstKeptEntryId : undefined,
				};
				if (target !== undefined && target > arrayIndex) forwardReferences.push({ position, target });
				visit(entry, position);
			},
		});
		// Array migration reads a forward target's original id before that target is
		// migrated. Preserve that exact behavior rather than inventing a future id.
		for (const { position, target } of forwardReferences) {
			if (rawIds[target] !== undefined) position.firstKeptEntryId = rawIds[target];
		}
		if (sourceSize > 0 && header && !invalidHeader) {
			const lastByte = Buffer.allocUnsafe(1);
			if (fs.readSync(sourceFd, lastByte, 0, 1, sourceSize - 1) === 1 && lastByte[0] !== 0x0a) migrated = true;
			transferred = true;
		}
		return {
			entries: header && !invalidHeader ? [header] : [],
			titleSlot,
			malformedRecords,
			sourceSize,
			sourceFd: transferred ? sourceFd : undefined,
			invalidHeader: invalidHeader || (!header && malformedRecords > 0),
			migrated,
		};
	} finally {
		if (!transferred) fs.closeSync(sourceFd);
	}
}

/** Read one record from an open inode; atomic replacement cannot invalidate its offsets. */
export function readPositionedSessionEntry(fd: number, position: PositionedSessionEntry): SessionEntry {
	const bytes = Buffer.allocUnsafe(position.length);
	let read = 0;
	while (read < bytes.length) {
		const count = fs.readSync(fd, bytes, read, bytes.length - read, position.offset + read);
		if (count === 0) throw new Error(`Session entry ${position.id} was truncated`);
		read += count;
	}
	const entry = JSON.parse(bytes.toString("utf8")) as SessionEntry;
	entry.id = position.id;
	entry.parentId = position.parentId;
	if (entry.type === "compaction") {
		entry.firstKeptEntryId = position.firstKeptEntryId!;
		delete (entry as CompactionEntry & { firstKeptEntryIndex?: number }).firstKeptEntryIndex;
	}
	migrateToCurrentVersion([{ type: "session", version: 2 } as SessionHeader, entry]);
	if (entry.type === "message" && entry.message.role === "assistant") {
		entry.message = sanitizeRehydratedOpenAIResponsesAssistantMessage(entry.message);
	}
	repairTruncatedSnapcompactFrames(entry);
	return entry;
}

/**
 * Visit session entries, using bounded streaming for large file-backed journals.
 * Small files and non-file backends keep the existing full-load path.
 */
export async function visitEntriesFromFile(
	filePath: string,
	visit: (entry: FileEntry) => void | boolean,
	storage: SessionStorage = new FileSessionStorage(),
): Promise<void> {
	const size = storage.statSync(filePath).size;
	if (shouldStreamEntries(storage, size)) {
		let sawFirstEntry = false;
		await visitEntriesFromFileStream(filePath, entry => {
			if (!sawFirstEntry) {
				sawFirstEntry = true;
				if (!isValidSessionHeader(entry)) return false;
			}
			return visit(entry);
		});
		return;
	}

	for (const entry of (await loadWithKnownSize(filePath, storage, size)).entries) {
		if (visit(entry) === false) return;
	}
}

function hasImageUrl(value: unknown): value is { image_url: string } {
	return typeof value === "object" && value !== null && "image_url" in value && typeof value.image_url === "string";
}

function hasAudioUrl(value: unknown): value is { audio_url: string } {
	return typeof value === "object" && value !== null && "audio_url" in value && typeof value.audio_url === "string";
}

/** A persisted blob reference and the field that holds it. */
interface BlobRefSite {
	ref: string;
	/** Provider image URLs and text records persist the whole string; image payloads persist bare base64. */
	asDataUrl: boolean;
	/** Store the resolved data in place; a blob that is gone resolves to `ref` itself. */
	settle(data: string): void;
}

function fieldSite(holder: Record<string, unknown>, key: string, ref: string, asDataUrl: boolean): BlobRefSite {
	return {
		ref,
		asDataUrl,
		settle: data => {
			holder[key] = data;
		},
	};
}

/**
 * Sites for a Cursor assistant turn's externalized server records. A record whose blob is gone voids the turn's
 * payload: the provider then rebuilds the turn from its content, rather than sending a storage ref as a record.
 */
function collectCursorRecordSites(message: Record<string, unknown>, sites: BlobRefSite[]): void {
	const payload = message.providerPayload;
	if (!isRecord(payload) || payload.type !== "cursorHistory" || !Array.isArray(payload.records)) return;
	const records: unknown[] = payload.records;
	for (let index = 0; index < records.length; index++) {
		const ref = records[index];
		if (typeof ref !== "string" || !isBlobRef(ref)) continue;
		sites.push({
			ref,
			asDataUrl: true,
			settle: data => {
				if (isBlobRef(data)) delete message.providerPayload;
				else records[index] = data;
			},
		});
	}
}

/**
 * Collect the blob references in session image blocks and provider image URLs.
 * Snapcompact frames stay as references until context rebuilding selects them.
 */
function collectBlobRefSites(value: unknown, sites: BlobRefSite[], key?: string): void {
	if (key !== "frames" && isExternalizableImagePosition(value, key) && isBlobRef(value.data)) {
		sites.push(fieldSite(value, "data", value.data, false));
		return;
	}

	if (Array.isArray(value)) {
		for (const item of value) collectBlobRefSites(item, sites, key);
		return;
	}

	if (typeof value !== "object" || value === null) return;
	const holder = value as Record<string, unknown>;
	if (holder.type === "image_generation_call" && typeof holder.result === "string" && isBlobRef(holder.result)) {
		sites.push(fieldSite(holder, "result", holder.result, false));
	}

	if (hasImageUrl(value) && isBlobRef(value.image_url)) {
		sites.push(fieldSite(holder, "image_url", value.image_url, true));
	}
	if (hasAudioUrl(value) && isBlobRef(value.audio_url)) {
		sites.push(fieldSite(holder, "audio_url", value.audio_url, true));
	}

	if (holder.role === "assistant") collectCursorRecordSites(holder, sites);

	for (const childKey in holder) collectBlobRefSites(holder[childKey], sites, childKey);
}

/**
 * Cheap synchronous precheck: does this value's tree contain any `blob:sha256:` string?
 * Early-exits on the first hit, so blob-free entries skip the
 * {@link collectBlobRefSites} descent entirely. Conservative — a blob ref in a
 * non-resolved position still returns true, which only costs an extra (no-op) walk.
 */
function containsBlobRef(value: unknown): boolean {
	if (typeof value === "string") return isBlobRef(value);
	if (Array.isArray(value)) {
		for (const item of value) {
			if (containsBlobRef(item)) return true;
		}
		return false;
	}
	if (typeof value !== "object" || value === null) return false;
	for (const key in value) {
		if (containsBlobRef((value as Record<string, unknown>)[key])) return true;
	}
	return false;
}

/**
 * Older persistence versions truncated oversized frame base64 in place. Recover
 * those archives from their retained source text so an already-wedged session
 * resumes as text instead of sending malformed image data to the provider.
 */
function repairTruncatedSnapcompactFrames(entry: FileEntry): void {
	if (entry.type !== "compaction") return;
	const archive = snapcompact.getPreservedArchive(entry.preserveData);
	if (!archive?.frames.some(frame => isPersistenceTruncatedString(frame.data))) return;
	const slot = entry.preserveData?.[snapcompact.PRESERVE_KEY];
	if (typeof slot !== "object" || slot === null) return;

	if (archive.text) {
		Object.assign(slot, { frames: [], textHead: archive.text, textTail: "" });
		return;
	}
	Object.assign(slot, {
		frames: archive.frames.filter(frame => !isPersistenceTruncatedString(frame.data)),
	});
}

function blobRefSites(values: readonly unknown[]): BlobRefSite[] {
	const sites: BlobRefSite[] = [];
	for (const value of values) {
		if (containsBlobRef(value)) collectBlobRefSites(value, sites);
	}
	return sites;
}

function blobSiteKey(site: BlobRefSite): string {
	return `${site.asDataUrl ? "url" : "base64"}:${site.ref}`;
}

async function resolveBlobRefs(values: readonly unknown[], blobStore: BlobStore): Promise<void> {
	const semaphore = new Semaphore(BLOB_READ_CONCURRENCY);
	const resolved = new Map<string, Promise<string>>();
	await Promise.all(
		blobRefSites(values).map(async site => {
			const key = blobSiteKey(site);
			let data = resolved.get(key);
			if (!data) {
				data = (async () => {
					await semaphore.acquire();
					try {
						return await (site.asDataUrl
							? resolveImageDataUrl(blobStore, site.ref)
							: resolveImageData(blobStore, site.ref));
					} finally {
						semaphore.release();
					}
				})();
				resolved.set(key, data);
			}
			site.settle(await data);
		}),
	);
}

/** The non-header entries, with legacy truncated snapcompact frames repaired before their blobs resolve. */
function entriesForBlobResolution(entries: FileEntry[]): FileEntry[] {
	const sessionEntries = entries.filter(entry => entry.type !== "session");
	for (const entry of sessionEntries) repairTruncatedSnapcompactFrames(entry);
	return sessionEntries;
}

/** Restore the image data that persistence externalized to the blob store, in place. */
export async function resolveBlobRefsInEntries(entries: FileEntry[], blobStore: BlobStore): Promise<void> {
	await resolveBlobRefs(entriesForBlobResolution(entries), blobStore);
}

/** Synchronous {@link resolveBlobRefsInEntries}. */
export function resolveBlobRefsInEntriesSync(entries: FileEntry[], blobStore: BlobStore): void {
	const resolved = new Map<string, string>();
	for (const site of blobRefSites(entriesForBlobResolution(entries))) {
		const key = blobSiteKey(site);
		let data = resolved.get(key);
		if (data === undefined) {
			data = site.asDataUrl
				? resolveImageDataUrlSync(blobStore, site.ref)
				: resolveImageDataSync(blobStore, site.ref);
			resolved.set(key, data);
		}
		site.settle(data);
	}
}

/**
 * Read-only transcript view of a session file: load entries, migrate to the
 * current version, resolve blob refs, and build the display transcript along
 * the replayed leaf path (including late usage's captured leaf). Uses transcript mode (collapsed to the
 * latest compaction) so failed/aborted tail turns stay visible, unlike the
 * provider-context builder which drops them. Does NOT create a writer or take
 * the session lock — safe to call against a file another session is writing.
 */
export async function loadSessionMessagesReadOnly(filePath: string, storage?: SessionStorage): Promise<AgentMessage[]> {
	const blobs = new BlobStore(getBlobsDir());
	let messages: AgentMessage[];
	if (storage !== undefined && customSessionStorage(storage) !== undefined) {
		const sessionEntries = await loadSessionEntriesReadOnly(filePath, storage);
		if (sessionEntries.length === 0) return [];
		({ messages } = buildSessionContext(sessionEntries, undefined, undefined, {
			transcript: true,
			collapseCompactedHistory: true,
			resolveFrameData: data => lazyImageDataSync(blobs, data),
		}));
	} else {
		const byId = new Map<string, PositionedSessionEntry>();
		let leafId: string | null = null;
		let lastSelfSelected: string | null = null;
		const loaded = await visitSessionFileForResume(filePath, (entry, position) => {
			byId.set(position.id, position);
			leafId = sessionEntryLeafId(entry);
			if (leafId === entry.id) lastSelfSelected = leafId;
		});
		if (leafId !== null && !byId.has(leafId)) leafId = lastSelfSelected;
		let leaf = leafId === null ? undefined : byId.get(leafId);
		if (loaded.invalidHeader || loaded.entries.length === 0 || loaded.sourceFd === undefined) return [];
		const fd = loaded.sourceFd;
		try {
			const path: PositionedSessionEntry[] = [];
			const seen = new Set<string>();
			while (leaf && !seen.has(leaf.id)) {
				seen.add(leaf.id);
				path.push(leaf);
				leaf = leaf.parentId ? byId.get(leaf.parentId) : undefined;
			}
			const options = {
				transcript: true,
				collapseCompactedHistory: true,
				resolveFrameData: (data: string) => lazyImageDataSync(blobs, data),
			};
			const selected = selectSessionContextEntriesFromLeafPath(
				path,
				id => readPositionedSessionEntry(fd, byId.get(id)!),
				options,
			);
			({ messages } = buildSessionContextFromLeafPath(selected, options));
		} finally {
			fs.closeSync(fd);
		}
	}
	// A collapsed summary carries the remote-compaction replacement history for
	// provider replay only; this transcript is never replayed, and the renderer
	// reads just the summary. Dropping it keeps hydration off every image blob
	// buried in that hidden history.
	const displayMessages = messages.map(message =>
		message.role === "compactionSummary" && message.providerPayload !== undefined
			? { ...message, providerPayload: undefined }
			: message,
	);
	await resolveBlobRefs(displayMessages, blobs);
	return displayMessages;
}

/**
 * Whole text transcript of a session file along the persisted leaf path: every
 * turn, each compaction inline as its summary, so turns number as in the file
 * however often the context was compacted. Image blob refs stay unresolved; the
 * transcript renders text only. No writer, no session lock.
 */
export async function loadSessionTranscriptReadOnly(
	filePath: string,
	storage?: SessionStorage,
): Promise<AgentMessage[]> {
	const sessionEntries = await loadSessionEntriesReadOnly(filePath, storage);
	if (sessionEntries.length === 0) return [];
	return buildSessionContext(sessionEntries, undefined, undefined, { transcript: true }).messages;
}

/** A session file's entries, migrated to the current version, legacy snapcompact frames repaired. */
async function loadSessionEntriesReadOnly(filePath: string, storage?: SessionStorage): Promise<SessionEntry[]> {
	const entries = await loadEntriesFromFile(filePath, storage);
	if (entries.length === 0) return [];
	migrateToCurrentVersion(entries);
	for (const entry of entries) repairTruncatedSnapcompactFrames(entry);
	return entries.filter((e): e is SessionEntry => e.type !== "session");
}
