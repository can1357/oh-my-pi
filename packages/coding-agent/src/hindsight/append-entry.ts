/**
 * The session-file records of the append mode (`hindsight.retainMode: append`): one Hindsight
 * document for each session and scope, appended to.
 *
 * Before each write the client appends a claim (`hindsight_append_pending`): the window's first
 * entry (when the write adds a window) and last entry, its own transcript in parts, the document
 * and operation ids, whether the write replaces the document, and the metadata and entities it is
 * sent with. Once the bank answers, a marker (`hindsight_append`) names the window's last entry,
 * which is the scope's position, the document's last operation, the operations that no read has
 * shown final yet, whether the next write must send the document whole, and whether the bank
 * refused the write (storing the window's first entry when it did). A claim with no marker of its
 * scope after it is unfinished: the next retain sends it again, the same request, under its own
 * operation id.
 *
 * A replace is built from the claims, never from the entries: the joined parts of every earlier
 * claim of the document that the bank did not refuse, followed by its own. Every field that a
 * reader matches on or makes an id from is a number, a boolean or a list of UTF-16 code units, so
 * a session store that masks the strings of a custom entry's data changes none of them.
 *
 * The `last-turn` mode keeps its own records in the same file: a marker (`hindsight_retain`) and
 * a pending record (`hindsight_retain_pending`) whose document is `<session>-r-<time>`. They are
 * read here as data. Both modes share one position per scope, the entry the newest marker of
 * either type names, so a mode change sends nothing twice; only the newest record of a scope can
 * be unfinished, and each is finished by its own mode's resend, whichever mode runs. A fork's copy
 * holds no record: {@link carryAppendPosition} writes it a position marker per scope.
 */
import type { SessionEntry } from "../session/session-entries";
import type { SessionManager } from "../session/session-manager";
import type { RetainEntity, UpdateMode } from "./client";
import { type AppendEntryRecord, type AppendExtractOptions, extractAppendRecords, isUserTurn } from "./transcript";

export const HINDSIGHT_APPEND_ENTRY_TYPE = "hindsight_append";

export const HINDSIGHT_APPEND_PENDING_ENTRY_TYPE = "hindsight_append_pending";

/** The `last-turn` mode's marker: read as a position, and written to finish its record and in a fork's copy. */
export const HINDSIGHT_RETAIN_ENTRY_TYPE = "hindsight_retain";

/** The `last-turn` mode's pending record: an unfinished one is sent again under its own document id. */
export const HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE = "hindsight_retain_pending";

/** Namespace of the append mode's operation ids (UUID v5). */
const OPERATION_ID_NAMESPACE = "3d6a8f52-1c4e-4b7a-9e2d-5f0c8b1a7e64";

/** Separates the claims' texts in a replace, as a transcript separates its messages. */
const CLAIM_SEPARATOR = "\n\n";

/**
 * Maximum UTF-16 code units per stored transcript part: stays below session persistence's
 * 500,000-character string cap even after a store mask lengthens masked values.
 */
const MAX_STORED_PART_CHARS = 200_000;

export function toCodes(text: string): number[] {
	const codes: number[] = [];
	for (let index = 0; index < text.length; index++) codes.push(text.charCodeAt(index));
	return codes;
}

export function fromCodes(codes: readonly number[]): string {
	return String.fromCharCode(...codes);
}

function codesMatch(codes: readonly number[], text: string): boolean {
	if (codes.length !== text.length) return false;
	for (let index = 0; index < codes.length; index++) {
		if (codes[index] !== text.charCodeAt(index)) return false;
	}
	return true;
}

/** `text` in parts of at most {@link MAX_STORED_PART_CHARS} code units, no cut between the halves of a surrogate pair. */
export function cutParts(text: string): string[] {
	if (text.length <= MAX_STORED_PART_CHARS) return [text];
	const parts: string[] = [];
	let start = 0;
	while (start < text.length) {
		let end = Math.min(start + MAX_STORED_PART_CHARS, text.length);
		if (end < text.length) {
			const prev = text.charCodeAt(end - 1);
			const next = text.charCodeAt(end);
			if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
				end -= 1;
			}
		}
		parts.push(text.slice(start, end));
		start = end;
	}
	return parts;
}

function joinParts(parts: readonly string[]): string {
	return parts.join("");
}

function isCodes(value: unknown): value is number[] {
	return Array.isArray(value) && value.every(code => Number.isInteger(code) && code >= 0 && code <= 0xffff);
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function isStrings(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(part => typeof part === "string");
}

/** A claim: one write of an append document, recorded before it is sent. */
export interface HindsightAppendPendingEntryData {
	version: 1;
	scopeCodes: number[];
	lastEntryCodes: number[];
	documentCodes: number[];
	operationCodes: number[];
	/** Whether the write replaces the document with every earlier claim's text and its own. */
	replace: boolean;
	/** The window's own transcript, cut into parts that each stay under the session's string cap. */
	parts: string[];
	sourceTime: number;
	/** The session header id the document belongs to (`session_id` metadata). */
	sessionIdCodes: number[];
	metadata: Record<string, string>;
	/** The window's own entities; a send adds those of the document's earlier claims. */
	entities: RetainEntity[];
	/** UTF-16 code units of the window's first entry id; omitted when the write adds no window. */
	firstEntryCodes?: number[];
}

/** A marker: the document's state after a write, and the scope's position. */
export interface HindsightAppendEntryData {
	version: 1;
	scopeCodes: number[];
	lastEntryCodes: number[];
	documentCodes: number[];
	lastOperationCodes: number[];
	/** Operation ids that no read has shown final yet. */
	openOperationCodes: number[][];
	/** The client cannot know what the document holds: its next write sends it whole. */
	replaceNext: boolean;
	/** The bank refused the write of the claim that `lastOperationCodes` names. */
	refused: boolean;
	/** UTF-16 code units of the refused window's first entry id; omitted on accepted markers. */
	firstEntryCodes?: number[];
}

/** A `last-turn` marker, as that mode writes it. */
interface HindsightRetainEntryData {
	version: 1;
	/** Server, bank and tags the retain wrote to; a marker counts only for the same ones. */
	scope: string;
	/** Id of the last session entry the retain sent. */
	lastEntryId: string;
	scopeCodes?: number[];
	lastEntryCodes?: number[];
	documentTime?: number;
	/** The bank refused the window with a definitive answer. */
	refused?: boolean;
	/** UTF-16 code units of the refused window's first entry id; omitted on accepted markers. */
	firstEntryCodes?: number[];
}

/** A `last-turn` pending record, as that mode writes it. */
interface HindsightRetainPendingEntryData {
	version: 1;
	scopeCodes: number[];
	firstEntryCodes: number[];
	lastEntryCodes: number[];
	transcriptParts: string[];
	documentTime: number;
	sourceTime: number;
	sessionIdCodes: number[];
}

function isMetadata(value: unknown): value is Record<string, string> {
	return typeof value === "object" && value !== null && isStrings(Object.values(value));
}

function isEntities(value: unknown): value is RetainEntity[] {
	return (
		Array.isArray(value) &&
		value.every(
			entity =>
				typeof entity === "object" &&
				entity !== null &&
				typeof entity.text === "string" &&
				typeof entity.type === "string",
		)
	);
}

function isHindsightAppendPendingEntryData(data: unknown): data is HindsightAppendPendingEntryData {
	return (
		typeof data === "object" &&
		data !== null &&
		"version" in data &&
		data.version === 1 &&
		"scopeCodes" in data &&
		isCodes(data.scopeCodes) &&
		"lastEntryCodes" in data &&
		isCodes(data.lastEntryCodes) &&
		"documentCodes" in data &&
		isCodes(data.documentCodes) &&
		"operationCodes" in data &&
		isCodes(data.operationCodes) &&
		"replace" in data &&
		typeof data.replace === "boolean" &&
		"parts" in data &&
		isStrings(data.parts) &&
		"sourceTime" in data &&
		isFiniteNumber(data.sourceTime) &&
		"sessionIdCodes" in data &&
		isCodes(data.sessionIdCodes) &&
		"metadata" in data &&
		isMetadata(data.metadata) &&
		"entities" in data &&
		isEntities(data.entities) &&
		(!("firstEntryCodes" in data) || isCodes(data.firstEntryCodes))
	);
}

function isHindsightAppendEntryData(data: unknown): data is HindsightAppendEntryData {
	return (
		typeof data === "object" &&
		data !== null &&
		"version" in data &&
		data.version === 1 &&
		"scopeCodes" in data &&
		isCodes(data.scopeCodes) &&
		"lastEntryCodes" in data &&
		isCodes(data.lastEntryCodes) &&
		"documentCodes" in data &&
		isCodes(data.documentCodes) &&
		"lastOperationCodes" in data &&
		isCodes(data.lastOperationCodes) &&
		"openOperationCodes" in data &&
		Array.isArray(data.openOperationCodes) &&
		data.openOperationCodes.every(isCodes) &&
		"replaceNext" in data &&
		typeof data.replaceNext === "boolean" &&
		"refused" in data &&
		typeof data.refused === "boolean" &&
		(!("firstEntryCodes" in data) || isCodes(data.firstEntryCodes))
	);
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
		(!("documentTime" in data) || isFiniteNumber(data.documentTime)) &&
		(!("refused" in data) || typeof data.refused === "boolean") &&
		(!("firstEntryCodes" in data) || isCodes(data.firstEntryCodes))
	);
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
		"transcriptParts" in data &&
		isStrings(data.transcriptParts) &&
		"documentTime" in data &&
		isFiniteNumber(data.documentTime) &&
		"sourceTime" in data &&
		isFiniteNumber(data.sourceTime) &&
		"sessionIdCodes" in data &&
		isCodes(data.sessionIdCodes)
	);
}

/** The data of `entry` when it is an append marker of `scope`. */
function appendMarkerOf(entry: SessionEntry, scope: string): HindsightAppendEntryData | undefined {
	if (entry.type !== "custom" || entry.customType !== HINDSIGHT_APPEND_ENTRY_TYPE) return undefined;
	const data = entry.data;
	return isHindsightAppendEntryData(data) && codesMatch(data.scopeCodes, scope) ? data : undefined;
}

/** The data of `entry` when it is an append claim of `scope`. */
function appendClaimOf(entry: SessionEntry, scope: string): HindsightAppendPendingEntryData | undefined {
	if (entry.type !== "custom" || entry.customType !== HINDSIGHT_APPEND_PENDING_ENTRY_TYPE) return undefined;
	const data = entry.data;
	return isHindsightAppendPendingEntryData(data) && codesMatch(data.scopeCodes, scope) ? data : undefined;
}

/** The data of `entry` when it is a `last-turn` marker of `scope`, read by its code units where it has them. */
function retainMarkerOf(entry: SessionEntry, scope: string): HindsightRetainEntryData | undefined {
	if (entry.type !== "custom" || entry.customType !== HINDSIGHT_RETAIN_ENTRY_TYPE) return undefined;
	const data = entry.data;
	if (!isHindsightRetainEntryData(data)) return undefined;
	const matches = data.scopeCodes ? codesMatch(data.scopeCodes, scope) : data.scope === scope;
	return matches ? data : undefined;
}

/** The data of `entry` when it is a `last-turn` pending record of `scope`. */
function retainPendingOf(entry: SessionEntry, scope: string): HindsightRetainPendingEntryData | undefined {
	if (entry.type !== "custom" || entry.customType !== HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE) return undefined;
	const data = entry.data;
	return isHindsightRetainPendingEntryData(data) && codesMatch(data.scopeCodes, scope) ? data : undefined;
}

/**
 * The document of a session's append retains to `scope`: the session header id (stable over
 * `/clear`, a resume and a switch back; a fork mints its own) and the first 32 hex digits of the
 * scope's SHA-256, so two scopes of one session never share a document.
 */
export function appendDocumentId(headerId: string, scope: string): string {
	const digest = new Bun.CryptoHasher("sha256").update(scope).digest("hex").slice(0, 32);
	return `${headerId}-a-${digest}`;
}

/**
 * The operation id of one write: a UUID v5 of the bank, the document, the update mode, the last
 * operation id sent for the document and the request's text, so two writes of the same text
 * after different predecessors get different ids. It is computed once, at the claim.
 */
export function appendOperationId(
	bankId: string,
	documentId: string,
	updateMode: UpdateMode,
	previousOperationId: string,
	text: string,
): string {
	return Bun.randomUUIDv5(
		[bankId, documentId, updateMode, previousOperationId, text].join("\n"),
		OPERATION_ID_NAMESPACE,
	);
}

export function persistAppendClaim(
	sessionManager: Pick<SessionManager, "appendCustomEntry">,
	data: HindsightAppendPendingEntryData,
): string {
	return sessionManager.appendCustomEntry(HINDSIGHT_APPEND_PENDING_ENTRY_TYPE, data);
}

export function persistAppendMarker(
	sessionManager: Pick<SessionManager, "appendCustomEntry">,
	data: HindsightAppendEntryData,
): void {
	sessionManager.appendCustomEntry(HINDSIGHT_APPEND_ENTRY_TYPE, data);
}

/**
 * Records, as the `last-turn` mode does, that a retain to `scope` sent everything up to and
 * including `lastEntryId` (`""`: the session's start). It finishes that mode's pending record
 * and carries a position into a fork's copy.
 */
export function persistRetainPosition(
	sessionManager: Pick<SessionManager, "appendCustomEntry">,
	scope: string,
	lastEntryId: string,
	options: { documentTime?: number; refused?: boolean; firstEntryId?: string } = {},
): void {
	const data: HindsightRetainEntryData = {
		version: 1,
		scope,
		lastEntryId,
		scopeCodes: toCodes(scope),
		lastEntryCodes: toCodes(lastEntryId),
	};
	if (options.documentTime !== undefined) data.documentTime = options.documentTime;
	if (options.refused) {
		data.refused = true;
		if (options.firstEntryId !== undefined) data.firstEntryCodes = toCodes(options.firstEntryId);
	}
	sessionManager.appendCustomEntry(HINDSIGHT_RETAIN_ENTRY_TYPE, data);
}

/** The entry a marker of `scope` names, of either type; undefined for any other entry. */
function markerPosition(entry: SessionEntry, scope: string): string | undefined {
	const marker = retainMarkerOf(entry, scope);
	if (marker) return marker.lastEntryCodes ? fromCodes(marker.lastEntryCodes) : marker.lastEntryId;
	const appendMarker = appendMarkerOf(entry, scope);
	return appendMarker ? fromCodes(appendMarker.lastEntryCodes) : undefined;
}

/** The entry a marker of `scope` names when it says the bank refused its window, of either type; undefined otherwise. */
function refusedPosition(entry: SessionEntry, scope: string): string | undefined {
	const marker = retainMarkerOf(entry, scope);
	if (marker) {
		if (!marker.refused) return undefined;
		return marker.lastEntryCodes ? fromCodes(marker.lastEntryCodes) : marker.lastEntryId;
	}
	const appendMarker = appendMarkerOf(entry, scope);
	return appendMarker?.refused ? fromCodes(appendMarker.lastEntryCodes) : undefined;
}

/**
 * The position of `scope` in `entries`: the entry that the newest marker of `scope` whose entry
 * is still in `entries` names, or `start` when a start marker (`""`) comes first. A marker naming
 * an entry the file no longer holds gives way to an older one.
 */
function retainedPosition(entries: readonly SessionEntry[], scope: string): { index: number; start: boolean } {
	for (let index = entries.length - 1; index >= 0; index--) {
		const lastEntryId = markerPosition(entries[index]!, scope);
		if (lastEntryId === undefined) continue;
		if (lastEntryId === "") return { index: -1, start: true };
		const position = entries.findIndex(candidate => candidate.id === lastEntryId);
		if (position !== -1) return { index: position, start: false };
	}
	return { index: -1, start: false };
}

/** Index in `entries` of the entry at `scope`'s position; -1 when there is none or a start marker comes first. */
export function findRetainedThrough(entries: readonly SessionEntry[], scope: string): number {
	return retainedPosition(entries, scope).index;
}

/** The id of the entry at `scope`'s position ({@link findRetainedThrough}); undefined when there is none. */
export function retainedEntryId(entries: readonly SessionEntry[], scope: string): string | undefined {
	const index = findRetainedThrough(entries, scope);
	return index === -1 ? undefined : entries[index]!.id;
}

/** A pending record of either mode: a `last-turn` window or an append claim. */
type PendingRecord =
	| { kind: "retain"; data: HindsightRetainPendingEntryData }
	| { kind: "append"; data: HindsightAppendPendingEntryData };

/**
 * A pending record of `scope` counts only while the session still holds its window's last entry.
 * Finding the unfinished record and completing one both read it, so they cannot disagree.
 */
function countedPending(
	entry: SessionEntry,
	entries: readonly SessionEntry[],
	scope: string,
): (PendingRecord & { lastIndex: number }) | undefined {
	let record: PendingRecord | undefined;
	const retain = retainPendingOf(entry, scope);
	if (retain) {
		record = { kind: "retain", data: retain };
	} else {
		const append = appendClaimOf(entry, scope);
		if (append) record = { kind: "append", data: append };
	}
	if (!record) return undefined;
	const lastEntryId = fromCodes(record.data.lastEntryCodes);
	const lastIndex = entries.findIndex(candidate => candidate.id === lastEntryId);
	return lastIndex === -1 ? undefined : { ...record, lastIndex };
}

/**
 * The newest counted pending record of `scope`, of either mode, when no marker of `scope` follows
 * it, read back from the newest entry to `entries[start]`: a record before `start` came with the
 * transcript a `/tan` fork inherited, and its parent's file sends it.
 */
export function findUnfinishedRecord(
	entries: readonly SessionEntry[],
	scope: string,
	start: number,
): (PendingRecord & { index: number; lastIndex: number }) | undefined {
	for (let index = entries.length - 1; index >= start; index--) {
		const entry = entries[index]!;
		if (markerPosition(entry, scope) !== undefined) return undefined;
		const pending = countedPending(entry, entries, scope);
		if (pending) return { index, ...pending };
	}
	return undefined;
}

/** The id of the newest counted pending record of `scope`, of either mode. */
export function newestPendingRecord(entries: readonly SessionEntry[], scope: string): string | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		if (countedPending(entries[index]!, entries, scope)) return entries[index]!.id;
	}
	return undefined;
}

/** A `last-turn` window to send again: its document, text and session id, and its record's entries. */
export interface UnfinishedRetain {
	documentId: string;
	sessionId: string;
	transcript: string;
	sourceTime: number;
	documentTime: number;
	lastEntryId: string;
	pendingEntryId: string;
	firstEntryId: string;
}

/** The `last-turn` record `record` ({@link findUnfinishedRecord}) as a retain sends it again. */
export function unfinishedRetainOf(
	entries: readonly SessionEntry[],
	record: { data: HindsightRetainPendingEntryData; index: number; lastIndex: number },
): UnfinishedRetain {
	const { data } = record;
	const sessionId = fromCodes(data.sessionIdCodes);
	return {
		documentId: `${sessionId}-r-${data.documentTime}`,
		sessionId,
		transcript: joinParts(data.transcriptParts),
		sourceTime: data.sourceTime,
		documentTime: data.documentTime,
		lastEntryId: entries[record.lastIndex]!.id,
		pendingEntryId: entries[record.index]!.id,
		firstEntryId: fromCodes(data.firstEntryCodes),
	};
}

/** What the session file says about one append document. */
export interface AppendDocumentState {
	/** Operation ids that no read has shown final yet, from the document's newest marker. */
	openOperationIds: string[];
	/** The next write sends the document whole. */
	replaceNext: boolean;
	/** The last operation id sent for the document, refused and failed ones included; "" before the first. */
	lastOperationId: string;
	/** A claim of the document that the bank did not refuse exists, so a later write may append. */
	written: boolean;
}

/** The operation ids of `documentId` whose writes a marker of `scope` says the bank refused. */
function refusedOperations(entries: readonly SessionEntry[], scope: string, documentId: string): Set<string> {
	const refused = new Set<string>();
	for (const entry of entries) {
		const marker = appendMarkerOf(entry, scope);
		if (marker?.refused && codesMatch(marker.documentCodes, documentId)) {
			refused.add(fromCodes(marker.lastOperationCodes));
		}
	}
	return refused;
}

/** The claims of `documentId` before index `before`, in file order. */
function documentClaims(
	entries: readonly SessionEntry[],
	scope: string,
	documentId: string,
	before: number,
): HindsightAppendPendingEntryData[] {
	const claims: HindsightAppendPendingEntryData[] = [];
	for (let index = 0; index < before; index++) {
		const claim = appendClaimOf(entries[index]!, scope);
		if (claim && codesMatch(claim.documentCodes, documentId)) claims.push(claim);
	}
	return claims;
}

/** The claims of `documentId` before index `before` that the bank did not refuse, in file order. */
function keptClaims(
	entries: readonly SessionEntry[],
	scope: string,
	documentId: string,
	before: number,
): HindsightAppendPendingEntryData[] {
	const refused = refusedOperations(entries, scope, documentId);
	return documentClaims(entries, scope, documentId, before).filter(
		claim => !refused.has(fromCodes(claim.operationCodes)),
	);
}

/** The state of `documentId`: its newest marker of `scope`, and the claims the file holds. */
export function findAppendState(
	entries: readonly SessionEntry[],
	scope: string,
	documentId: string,
): AppendDocumentState {
	let marker: HindsightAppendEntryData | undefined;
	for (let index = entries.length - 1; index >= 0 && !marker; index--) {
		const candidate = appendMarkerOf(entries[index]!, scope);
		if (candidate && codesMatch(candidate.documentCodes, documentId)) marker = candidate;
	}
	const claims = documentClaims(entries, scope, documentId, entries.length);
	const refused = refusedOperations(entries, scope, documentId);
	const last = claims.at(-1);
	return {
		openOperationIds: marker ? marker.openOperationCodes.map(fromCodes) : [],
		replaceNext: marker?.replaceNext ?? false,
		lastOperationId: last ? fromCodes(last.operationCodes) : "",
		written: claims.some(claim => !refused.has(fromCodes(claim.operationCodes))),
	};
}

/** An append claim to send: one that a retain just made, or one left unfinished that it sends again. */
export interface UnfinishedAppend {
	data: HindsightAppendPendingEntryData;
	/** The claim's entry. */
	entryId: string;
	/** The id of its window's last entry. */
	lastEntryId: string;
	documentId: string;
	operationId: string;
}

/** The append claim `record` ({@link findUnfinishedRecord}) as a retain sends it again. */
export function unfinishedAppendOf(
	entries: readonly SessionEntry[],
	record: { data: HindsightAppendPendingEntryData; index: number; lastIndex: number },
): UnfinishedAppend {
	return {
		data: record.data,
		entryId: entries[record.index]!.id,
		lastEntryId: entries[record.lastIndex]!.id,
		documentId: fromCodes(record.data.documentCodes),
		operationId: fromCodes(record.data.operationCodes),
	};
}

/**
 * The text of a write of `documentId` claimed at index `before` with its own `parts`: a replace
 * sends the joined parts of each earlier claim of the document that the bank did not refuse, in
 * file order, then its own; an append its own joined parts. The claim's operation id is made from
 * this text, and its send sends it.
 */
export function appendRequestText(
	entries: readonly SessionEntry[],
	scope: string,
	documentId: string,
	replace: boolean,
	parts: readonly string[],
	before: number = entries.length,
): string {
	if (!replace) return joinParts(parts);
	return [...keptClaims(entries, scope, documentId, before).map(claim => joinParts(claim.parts)), joinParts(parts)]
		.filter(text => text !== "")
		.join(CLAIM_SEPARATOR);
}

/**
 * The entities a write of `documentId` claimed at index `before` carries: those of each earlier
 * claim of the document that the bank did not refuse, then `ownEntities`, without repeats.
 * Hindsight keeps a document's entities from its last write, so each write names them all.
 */
export function appendDocumentEntities(
	entries: readonly SessionEntry[],
	scope: string,
	documentId: string,
	ownEntities: readonly RetainEntity[],
	before: number = entries.length,
): RetainEntity[] {
	const seen = new Set<string>();
	const entities: RetainEntity[] = [];
	for (const entity of [
		...keptClaims(entries, scope, documentId, before).flatMap(claim => claim.entities),
		...ownEntities,
	]) {
		const key = `${entity.type}\n${entity.text}`;
		if (seen.has(key)) continue;
		seen.add(key);
		entities.push({ text: entity.text, type: entity.type });
	}
	return entities;
}

/**
 * The entries the next append retain to `scope` sends: each one after the position, and none
 * before `start` (the session's retention start). Without a position, the last `everyNTurns`
 * user turns, or the whole session from `start` when it holds no more user turns than that; only
 * those entries are read. `retainOverlapTurns` does not apply: a window holds only what no claim
 * of the document holds.
 */
export function nextAppendWindow(
	entries: readonly SessionEntry[],
	scope: string,
	everyNTurns: number,
	start: number,
	options: AppendExtractOptions,
): AppendEntryRecord[] {
	const position = retainedPosition(entries, scope);
	if (position.index !== -1 || position.start) {
		return extractAppendRecords(entries, Math.max(position.index + 1, start), options);
	}
	// No turn to send for a count that is not positive, `NaN` included.
	if (!(everyNTurns > 0)) return [];
	let from = entries.length;
	let seen = 0;
	for (let index = entries.length - 1; index >= start; index--) {
		if (!isUserTurn(entries[index]!)) continue;
		// A user turn before the last `everyNTurns`: the window starts at the oldest of those. Tool
		// results are still read from `start`, as a whole-session read reads them.
		if (seen >= everyNTurns) return extractAppendRecords(entries, from, options, start);
		seen++;
		from = index;
	}
	return extractAppendRecords(entries, start, options);
}

/**
 * Index in `entries` of the last entry of a window of `scope` that the bank refused: the largest
 * index that a refused marker of `scope`, of either type, names among the entries before it in
 * file order; -1 when there is none.
 */
function refusedThrough(entries: readonly SessionEntry[], scope: string): number {
	const named = new Set<string>();
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (named.has(entry.id)) return index;
		const lastEntryId = refusedPosition(entry, scope);
		if (lastEntryId !== undefined) named.add(lastEntryId);
	}
	return -1;
}

/** Each scope that a marker or a pending record of either mode names, and whether a marker names it. */
function retainScopes(entries: readonly SessionEntry[]): Map<string, boolean> {
	const scopes = new Map<string, boolean>();
	for (const entry of entries) {
		if (entry.type !== "custom") continue;
		const data = entry.data;
		if (entry.customType === HINDSIGHT_RETAIN_ENTRY_TYPE && isHindsightRetainEntryData(data)) {
			scopes.set(data.scopeCodes ? fromCodes(data.scopeCodes) : data.scope, true);
		} else if (entry.customType === HINDSIGHT_APPEND_ENTRY_TYPE && isHindsightAppendEntryData(data)) {
			scopes.set(fromCodes(data.scopeCodes), true);
		} else if (
			(entry.customType === HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE && isHindsightRetainPendingEntryData(data)) ||
			(entry.customType === HINDSIGHT_APPEND_PENDING_ENTRY_TYPE && isHindsightAppendPendingEntryData(data))
		) {
			const scope = fromCodes(data.scopeCodes);
			if (!scopes.has(scope)) scopes.set(scope, false);
		}
	}
	return scopes;
}

/**
 * Each window of `scope` that a marker of `scope` says the bank refused, as the indexes in
 * `entries` of its first entry and of the last entry the marker names. The marker's own stored
 * first entry is read first; only for a marker without it (or whose stored entry is absent) does
 * it fall back to the `last-turn` pending record's first entry, the entry after the position the
 * append claim was made at, or the entries after the position before the marker.
 */
function refusedRanges(entries: readonly SessionEntry[], scope: string): Array<{ first: number; last: number }> {
	const ranges: Array<{ first: number; last: number }> = [];
	// Each entry's index, for the entries before the current one.
	const seen = new Map<string, number>();
	// The index of the entry the newest marker of `scope` names; -1 for none or a start marker.
	let position = -1;
	// The `last-turn` pending records of `scope` since its newest marker.
	const records: HindsightRetainPendingEntryData[] = [];
	// The position each append claim of `scope` was made at, by its operation id.
	const claimedAt = new Map<string, number>();
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index]!;
		const named = markerPosition(entry, scope);
		if (named !== undefined) {
			const last = seen.get(named);
			if (last !== undefined && refusedPosition(entry, scope) !== undefined) {
				const marker = retainMarkerOf(entry, scope);
				const appendMarker = marker ? undefined : appendMarkerOf(entry, scope);
				const ownFirst = marker?.firstEntryCodes ?? appendMarker?.firstEntryCodes;
				let first = ownFirst ? seen.get(fromCodes(ownFirst)) : undefined;
				if (first === undefined && marker) {
					const record = records.findLast(
						data =>
							codesMatch(data.lastEntryCodes, named) &&
							(marker.documentTime === undefined || data.documentTime === marker.documentTime),
					);
					first = record && seen.get(fromCodes(record.firstEntryCodes));
				} else if (first === undefined && appendMarker) {
					const claimed = claimedAt.get(fromCodes(appendMarker.lastOperationCodes));
					first = claimed === undefined ? undefined : claimed + 1;
				}
				ranges.push({ first: Math.min(first ?? position + 1, last), last });
			}
			position = named === "" ? -1 : (last ?? position);
			records.length = 0;
		} else {
			const record = retainPendingOf(entry, scope);
			if (record) records.push(record);
			const claim = record ? undefined : appendClaimOf(entry, scope);
			if (claim) claimedAt.set(fromCodes(claim.operationCodes), position);
		}
		seen.set(entry.id, index);
	}
	return ranges;
}

/**
 * Writes into a fork's copy, per scope that the source's markers or pending records name, a
 * position marker (`hindsight_retain`) naming the newest copied message at or before the
 * source's furthest counted position: its position, or the last entry of its unfinished record,
 * whichever is later; a start marker when no copied message lies at or before it. When the copy
 * holds a message of a window the bank refused that its own markers do not cover, a marker that
 * says `refused` names the newest such message and stores the first copied message of that
 * window (in place of the position marker when both name one message, else before it), so the
 * copy keeps the refusal. A copy that ends before every refused window gets no refused marker.
 */
export function carryAppendPosition(
	sessionManager: Pick<SessionManager, "getEntries" | "appendCustomEntry">,
	sourceEntries: readonly SessionEntry[],
): void {
	const scopes = retainScopes(sourceEntries);
	if (scopes.size === 0) return;
	const copyEntries = sessionManager.getEntries();
	const copyIds = new Set(copyEntries.map(entry => entry.id));
	const sourceIndex = new Map(sourceEntries.map((entry, index) => [entry.id, index]));
	// The source's index of the copy's entry at `copyAt`; -1 for none.
	const inSource = (copyAt: number) => (copyAt === -1 ? -1 : (sourceIndex.get(copyEntries[copyAt]!.id) ?? -1));
	// Every copied message entry, a tool call's included: the append mode's window counts each one.
	const held = sourceEntries.flatMap((entry, index) =>
		entry.type === "message" && copyIds.has(entry.id) ? [{ entryId: entry.id, index }] : [],
	);
	for (const [scope, hasMarker] of scopes) {
		const pending = findUnfinishedRecord(sourceEntries, scope, 0);
		const furthest = Math.max(findRetainedThrough(sourceEntries, scope), pending?.lastIndex ?? -1);
		const done = held.findLast(record => record.index <= furthest);
		if (!done) {
			if (hasMarker || pending) persistRetainPosition(sessionManager, scope, "");
			continue;
		}
		const copyPosition = inSource(findRetainedThrough(copyEntries, scope));
		const ranges = refusedRanges(sourceEntries, scope);
		const refusedDone = held.findLast(record =>
			ranges.some(range => record.index >= range.first && record.index <= range.last),
		);
		const floor =
			refusedDone &&
			refusedDone.index > copyPosition &&
			inSource(refusedThrough(copyEntries, scope)) < refusedDone.index
				? refusedDone
				: undefined;
		const floorRange = floor && ranges.find(range => floor.index >= range.first && floor.index <= range.last);
		const firstEntryId = floorRange && held.find(record => record.index >= floorRange.first)?.entryId;
		if (floor && floor !== done) {
			persistRetainPosition(sessionManager, scope, floor.entryId, { refused: true, firstEntryId });
		}
		if (copyPosition < done.index) {
			persistRetainPosition(sessionManager, scope, done.entryId, { refused: floor === done, firstEntryId });
		}
	}
}
