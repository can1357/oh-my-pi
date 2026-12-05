/**
 * Keeps the position of a session's last `last-turn` transcript retain with the session.
 *
 * Each successful retain appends a custom entry naming the bank scope it wrote to and the
 * id of the last session entry it sent. The next retain sends from the entry after that one,
 * so a session resumed in a new process does not send again what an earlier process sent,
 * and a turn that no user message started (a custom message such as a notification) is not
 * skipped. Entries are read in the session file's order (`getEntries()`), as the transcript
 * is extracted, so the marker is found across a `/clear` reset boundary and in a copy of the
 * file that keeps entry ids (a fork). A window starts no earlier than the session's
 * retention start (`retentionStart` in `./transcript`), so a `/tan` fork sends none of the
 * transcript it inherited.
 *
 * Before a retain sends a window, it appends a pending record of it: the transcript it sends,
 * the parts of its document id and the window's first and last entries. A process can stop
 * between the send and the marker; the next retain then finds the record with no marker of
 * its scope after it and sends that transcript again under the same document id, which the
 * bank replaces, so no message lands in two documents. A record ends when a marker of its
 * scope is written after it, and a record whose last entry the file no longer holds is passed
 * over. Every field that a reader matches on or builds an id from is a number or a list of
 * UTF-16 code units, so a session store that masks the strings of a custom entry's data
 * changes none of them; a marker keeps its strings too, for clients that read only those.
 */
import type { SessionEntry } from "../session/session-entries";
import type { SessionManager } from "../session/session-manager";
import type { HindsightMessage } from "./content";
import { type HindsightMessageEntry, messageEntryAt } from "./transcript";

export const HINDSIGHT_RETAIN_ENTRY_TYPE = "hindsight_retain";

export const HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE = "hindsight_retain_pending";

export function toCodes(text: string): number[] {
	const codes: number[] = [];
	for (let index = 0; index < text.length; index++) codes.push(text.charCodeAt(index));
	return codes;
}

export function fromCodes(codes: readonly number[]): string {
	return String.fromCharCode(...codes);
}

export function codesMatch(codes: readonly number[], text: string): boolean {
	if (codes.length !== text.length) return false;
	for (let index = 0; index < codes.length; index++) {
		if (codes[index] !== text.charCodeAt(index)) return false;
	}
	return true;
}

function isCodes(value: unknown): value is number[] {
	return Array.isArray(value) && value.every(code => Number.isInteger(code) && code >= 0 && code <= 0xffff);
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

interface HindsightRetainEntryData {
	version: 1;
	/** Server, bank and tags the retain wrote to; a marker counts only for the same ones. */
	scope: string;
	/** Id of the last session entry the retain sent. */
	lastEntryId: string;
	scopeCodes?: number[];
	lastEntryCodes?: number[];
	documentTime?: number;
}

function isHindsightRetainEntryData(data: unknown): data is HindsightRetainEntryData {
	return (
		typeof data === "object" &&
		data !== null &&
		"version" in data &&
		data.version === 1 &&
		"scope" in data &&
		typeof data.scope === "string" &&
		"lastEntryId" in data &&
		typeof data.lastEntryId === "string" &&
		(!("scopeCodes" in data) || isCodes(data.scopeCodes)) &&
		(!("lastEntryCodes" in data) || isCodes(data.lastEntryCodes)) &&
		(!("documentTime" in data) || isFiniteNumber(data.documentTime))
	);
}

function markerOf(entry: SessionEntry, scope: string): HindsightRetainEntryData | undefined {
	if (entry.type !== "custom" || entry.customType !== HINDSIGHT_RETAIN_ENTRY_TYPE) return undefined;
	const data = entry.data;
	if (!isHindsightRetainEntryData(data)) return undefined;
	const matches = data.scopeCodes ? codesMatch(data.scopeCodes, scope) : data.scope === scope;
	return matches ? data : undefined;
}

function retainedPosition(entries: readonly SessionEntry[], scope: string): { index: number; start: boolean } {
	for (let index = entries.length - 1; index >= 0; index--) {
		const marker = markerOf(entries[index], scope);
		if (!marker) continue;
		const lastEntryId = marker.lastEntryCodes ? fromCodes(marker.lastEntryCodes) : marker.lastEntryId;
		if (lastEntryId === "") return { index: -1, start: true };
		const position = entries.findIndex(candidate => candidate.id === lastEntryId);
		if (position !== -1) return { index: position, start: false };
	}
	return { index: -1, start: false };
}

/**
 * Position in `entries` of the last entry an earlier retain to `scope` sent, from the newest
 * marker of `scope` whose entry is still in `entries`. A marker naming an entry the file no
 * longer holds (a branch copy that left it out) gives way to an older one, so the next retain
 * repeats a little rather than skipping anything. -1 when no such marker exists, or when a
 * start marker of `scope` comes first.
 */
export function findRetainedThrough(entries: readonly SessionEntry[], scope: string): number {
	return retainedPosition(entries, scope).index;
}

export function isRetainStart(entries: readonly SessionEntry[], scope: string): boolean {
	return retainedPosition(entries, scope).start;
}

/** Records that a retain to `scope` sent everything up to and including `lastEntryId`. */
export function persistRetainedThrough(
	sessionManager: Pick<SessionManager, "appendCustomEntry">,
	scope: string,
	lastEntryId: string,
	documentTime?: number,
): void {
	const data: HindsightRetainEntryData = {
		version: 1,
		scope,
		lastEntryId,
		scopeCodes: toCodes(scope),
		lastEntryCodes: toCodes(lastEntryId),
	};
	if (documentTime !== undefined) data.documentTime = documentTime;
	sessionManager.appendCustomEntry(HINDSIGHT_RETAIN_ENTRY_TYPE, data);
}

export interface HindsightRetainPendingEntryData {
	version: 1;
	scopeCodes: number[];
	firstEntryCodes: number[];
	lastEntryCodes: number[];
	transcript: string;
	documentTime: number;
	sourceTime: number;
	sessionIdCodes: number[];
}

function isHindsightRetainPendingEntryData(data: unknown): data is HindsightRetainPendingEntryData {
	return (
		typeof data === "object" &&
		data !== null &&
		"version" in data &&
		data.version === 1 &&
		"scopeCodes" in data &&
		isCodes(data.scopeCodes) &&
		"firstEntryCodes" in data &&
		isCodes(data.firstEntryCodes) &&
		"lastEntryCodes" in data &&
		isCodes(data.lastEntryCodes) &&
		"transcript" in data &&
		typeof data.transcript === "string" &&
		"documentTime" in data &&
		isFiniteNumber(data.documentTime) &&
		"sourceTime" in data &&
		isFiniteNumber(data.sourceTime) &&
		"sessionIdCodes" in data &&
		isCodes(data.sessionIdCodes)
	);
}

export function persistRetainPending(
	sessionManager: Pick<SessionManager, "appendCustomEntry">,
	data: HindsightRetainPendingEntryData,
): string {
	return sessionManager.appendCustomEntry(HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE, data);
}

export interface UnfinishedRetain {
	documentId: string;
	sessionId: string;
	transcript: string;
	sourceTime: number;
	documentTime: number;
	lastIndex: number;
	lastEntryId: string;
	pendingEntryId: string;
}

/**
 * A pending record of `scope` counts only while the session still holds its window's last entry.
 * Finding the unfinished window and completing a record both read it, so they cannot disagree.
 */
function countedPending(
	entry: SessionEntry,
	entries: readonly SessionEntry[],
	scope: string,
): { data: HindsightRetainPendingEntryData; lastIndex: number } | undefined {
	if (entry.type !== "custom" || entry.customType !== HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE) return undefined;
	const data = entry.data;
	if (!isHindsightRetainPendingEntryData(data) || !codesMatch(data.scopeCodes, scope)) return undefined;
	const lastEntryId = fromCodes(data.lastEntryCodes);
	const lastIndex = entries.findIndex(candidate => candidate.id === lastEntryId);
	return lastIndex === -1 ? undefined : { data, lastIndex };
}

/**
 * The newest counted pending record of `scope` with no marker of `scope` after it, read back
 * from the newest entry to `entries[start]`: a record before `start` came with the transcript
 * a `/tan` fork inherited, and its parent's file sends it.
 */
function unfinishedRecord(
	entries: readonly SessionEntry[],
	scope: string,
	start: number,
): { index: number; data: HindsightRetainPendingEntryData; lastIndex: number } | undefined {
	for (let index = entries.length - 1; index >= start; index--) {
		const entry = entries[index];
		if (markerOf(entry, scope)) return undefined;
		const pending = countedPending(entry, entries, scope);
		if (pending) return { index, ...pending };
	}
	return undefined;
}

export function newestRetainPending(entries: readonly SessionEntry[], scope: string): string | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		if (countedPending(entries[index], entries, scope)) return entries[index].id;
	}
	return undefined;
}

/** The window a retain to `scope` sent and no marker completed, at or after `entries[start]`. */
export function findUnfinishedRetain(
	entries: readonly SessionEntry[],
	scope: string,
	start: number,
): UnfinishedRetain | undefined {
	const record = unfinishedRecord(entries, scope, start);
	if (!record) return undefined;
	const { data } = record;
	const sessionId = fromCodes(data.sessionIdCodes);
	return {
		documentId: `${sessionId}-r-${data.documentTime}`,
		sessionId,
		transcript: data.transcript,
		sourceTime: data.sourceTime,
		documentTime: data.documentTime,
		lastIndex: record.lastIndex,
		lastEntryId: entries[record.lastIndex].id,
		pendingEntryId: entries[record.index].id,
	};
}

export function nextDocumentTime(entries: readonly SessionEntry[], now: number): number {
	let time = now;
	for (const entry of entries) {
		if (entry.type !== "custom") continue;
		const data = entry.data;
		let documentTime: number | undefined;
		if (entry.customType === HINDSIGHT_RETAIN_ENTRY_TYPE && isHindsightRetainEntryData(data)) {
			documentTime = data.documentTime;
		} else if (entry.customType === HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE && isHindsightRetainPendingEntryData(data)) {
			documentTime = data.documentTime;
		}
		if (documentTime !== undefined) time = Math.max(time, documentTime + 1);
	}
	return time;
}

function retainScopes(entries: readonly SessionEntry[]): Map<string, boolean> {
	const scopes = new Map<string, boolean>();
	for (const entry of entries) {
		if (entry.type !== "custom") continue;
		const data = entry.data;
		if (entry.customType === HINDSIGHT_RETAIN_ENTRY_TYPE && isHindsightRetainEntryData(data)) {
			scopes.set(data.scopeCodes ? fromCodes(data.scopeCodes) : data.scope, true);
		} else if (entry.customType === HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE && isHindsightRetainPendingEntryData(data)) {
			const scope = fromCodes(data.scopeCodes);
			if (!scopes.has(scope)) scopes.set(scope, false);
		}
	}
	return scopes;
}

export function carryRetainPosition(
	sessionManager: Pick<SessionManager, "getEntries" | "appendCustomEntry">,
	sourceEntries: readonly SessionEntry[],
): void {
	const scopes = retainScopes(sourceEntries);
	if (scopes.size === 0) return;
	const copyEntries = sessionManager.getEntries();
	const copyIds = new Set(copyEntries.map(entry => entry.id));
	const sourceIndex = new Map(sourceEntries.map((entry, index) => [entry.id, index]));
	const held = (index: number) =>
		copyIds.has(sourceEntries[index].id) && messageEntryAt(sourceEntries, index) !== undefined;
	for (const [scope, hasMarker] of scopes) {
		const pending = unfinishedRecord(sourceEntries, scope, 0);
		const firstIndex = pending ? (sourceIndex.get(fromCodes(pending.data.firstEntryCodes)) ?? -1) : -1;
		const doneThrough = Math.max(findRetainedThrough(sourceEntries, scope), firstIndex - 1);
		if (pending && copyIds.has(sourceEntries[pending.index].id) && copyIds.has(sourceEntries[pending.lastIndex].id)) {
			if (firstIndex === -1 || !copyIds.has(sourceEntries[firstIndex].id)) {
				let oldest = firstIndex === -1 ? doneThrough + 1 : firstIndex;
				while (oldest <= pending.lastIndex && !held(oldest)) oldest++;
				if (oldest <= pending.lastIndex) {
					persistRetainPending(sessionManager, {
						...pending.data,
						firstEntryCodes: toCodes(sourceEntries[oldest].id),
					});
				}
			}
			continue;
		}
		let done = doneThrough;
		while (done >= 0 && !held(done)) done--;
		if (done >= 0) {
			const copyAt = findRetainedThrough(copyEntries, scope);
			const copyPosition = copyAt === -1 ? -1 : (sourceIndex.get(copyEntries[copyAt].id) ?? -1);
			if (copyPosition < done) persistRetainedThrough(sessionManager, scope, sourceEntries[done].id);
		} else if (hasMarker || pending) {
			persistRetainedThrough(sessionManager, scope, "");
		}
		if (!pending) continue;
		const window: string[] = [];
		for (let index = doneThrough + 1; index <= pending.lastIndex; index++) {
			if (held(index)) window.push(sourceEntries[index].id);
		}
		if (window.length === 0) continue;
		persistRetainPending(sessionManager, {
			...pending.data,
			firstEntryCodes: toCodes(window[0]),
			lastEntryCodes: toCodes(window[window.length - 1]),
		});
	}
}

export interface RetainWindow {
	/** Messages to send, in session order. */
	messages: HindsightMessage[];
	firstEntryId: string;
	/** Id of the entry of the last message in {@link messages}: the next marker. */
	lastEntryId: string;
}

export interface RetainWindowOptions {
	/** First entry a window may hold: the session's `retentionStart`. */
	start: number;
	/**
	 * User turns a session with no marker sends: `hindsight.retainEveryNTurns`, or at session
	 * end the turns this process added.
	 */
	everyNTurns: number;
	/** `hindsight.retainOverlapTurns`: user turns sent again from before the first new message. */
	overlapTurns: number;
	/**
	 * `/memory enqueue`: also send the last `everyNTurns + overlapTurns` user turns again, even
	 * when an earlier retain sent them.
	 */
	forced?: boolean;
}

/**
 * The messages the next `last-turn` retain to `scope` sends. With a marker, every message
 * after the entry it names, preceded by `overlapTurns` user turns from before it. Without
 * one, the last `everyNTurns + overlapTurns` user turns, as before markers existed, or the
 * whole session when it holds no more user turns than that, so a session's first retain
 * keeps what came before its first user message. Undefined when there is nothing to send.
 *
 * The messages are read back from the newest entry, no further than the window reaches
 * (without a marker, to one user turn before it, which tells whether the session holds more
 * user turns than the window), so a body the session keeps out of memory is not read back.
 */
export function nextRetainWindow(
	entries: readonly SessionEntry[],
	scope: string,
	options: RetainWindowOptions,
): RetainWindow | undefined {
	const retained = retainedPosition(entries, scope);
	const lastTurns = options.everyNTurns + options.overlapTurns;
	const back = new MessagesFromEnd(entries, options.start);
	let size: number;
	if (retained.index === -1 && !retained.start) {
		if (lastTurns <= 0) return undefined;
		size = back.reachUserTurn(lastTurns + 1) ? back.sizeThroughUserTurn(lastTurns) : back.records.length;
	} else {
		back.readAfter(retained.index);
		size = back.records.length;
		if (options.overlapTurns > 0) size = back.sizeThroughUserTurn(back.userTurnsRead + options.overlapTurns);
		if (options.forced && lastTurns > 0) size = Math.max(size, back.sizeThroughUserTurn(lastTurns));
	}
	if (size === 0) return undefined;
	const window = back.records.slice(0, size).reverse();
	return {
		messages: window.map(record => record.message),
		firstEntryId: back.records[size - 1]!.entryId,
		lastEntryId: back.records[0]!.entryId,
	};
}

/** A session's messages read back from its newest entry, as far as asked and no further than `start`. */
class MessagesFromEnd {
	/** The messages read, newest first. */
	readonly records: HindsightMessageEntry[] = [];
	/** Positions in {@link records} of the user messages, newest first. */
	readonly #userPositions: number[] = [];
	/** Position in `entries` of the next entry to read. */
	#next: number;

	constructor(
		readonly entries: readonly SessionEntry[],
		readonly start: number,
	) {
		this.#next = entries.length - 1;
	}

	/** User messages read so far. */
	get userTurnsRead(): number {
		return this.#userPositions.length;
	}

	/** Reads every message after `entries[index]`. */
	readAfter(index: number): void {
		while (this.#next > index && this.#next >= this.start) this.#readOne();
	}

	/** Reads back to the `turns`-th user message from the newest; false when the session holds fewer. */
	reachUserTurn(turns: number): boolean {
		while (this.#userPositions.length < turns && this.#next >= this.start) this.#readOne();
		return this.#userPositions.length >= turns;
	}

	/**
	 * How many of the newest messages reach back to the `turns`-th user message from the
	 * newest; every message, read back to the session's start, when it holds fewer.
	 */
	sizeThroughUserTurn(turns: number): number {
		return this.reachUserTurn(turns) ? this.#userPositions[turns - 1]! + 1 : this.records.length;
	}

	#readOne(): void {
		const record = messageEntryAt(this.entries, this.#next--);
		if (!record) return;
		if (record.message.role === "user") this.#userPositions.push(this.records.length);
		this.records.push(record);
	}
}
