import { stringifyJsonLine } from "@oh-my-pi/pi-utils/json";
import type { SessionEntry } from "../../session/session-entries";
import type { SessionManager } from "../../session/session-manager";
import { shrinkRecordToFit } from "./rpc-frame";
import { DEFAULT_RPC_MESSAGE_PAGE_LIMIT, MAX_RPC_MESSAGE_PAGE_BYTES, MAX_RPC_MESSAGE_PAGE_LIMIT } from "./rpc-messages";

/** Machine-readable reasons a `get_entries` cursor can fail; carried as `code` on the error response. */
export type RpcEntriesCursorErrorCode = "unknown_since" | "unknown_before";

/** `get_entries` cursor that names no entry of the session. */
export class RpcEntriesCursorError extends Error {
	constructor(
		entryId: string,
		readonly code: RpcEntriesCursorErrorCode,
	) {
		super(`Unknown entries cursor: ${entryId}`);
		this.name = "RpcEntriesCursorError";
	}
}

export interface RpcEntriesOptions {
	since?: string;
	before?: string;
	limit?: number;
}

interface RpcEntriesBase {
	leafId: string | null;
	/** Older entries remain before this page; set only on paged reads. */
	hasMore?: boolean;
}

export interface RpcFullEntries extends RpcEntriesBase {
	entries: SessionEntry[];
	truncated?: false;
}

/** An entry cut to fit one response: other fields can be missing or hold cut values of another type. */
export type RpcTruncatedEntry = Pick<SessionEntry, "type" | "id" | "parentId" | "timestamp"> & Record<string, unknown>;

/** The page's only entry was too large for one response, so its content was cut. */
export interface RpcTruncatedEntries extends RpcEntriesBase {
	entries: [RpcTruncatedEntry];
	truncated: true;
}

export type RpcEntriesResult = RpcFullEntries | RpcTruncatedEntries;

/** The canonical history that `get_entries` reads. */
export type RpcEntriesSource = Pick<SessionManager, "getEntriesView" | "getLeafId">;

/** Searches from the end: cursors name recent entries, and a page's serialization outweighs the scan. */
function positionOfCursor(entries: readonly SessionEntry[], id: string, code: RpcEntriesCursorErrorCode): number {
	const position = entries.findLastIndex(entry => entry.id === id);
	if (position === -1) throw new RpcEntriesCursorError(id, code);
	return position;
}

/**
 * Slice canonical append-history for the Pi-compatible `get_entries` command.
 *
 * Delegates to the canonical `SessionManager` entry list (append order) and
 * applies only the entry-id cursors — never a second history/indexing layer.
 *
 * - no option → all entries in append order;
 * - `since` → entries strictly after the matching durable entry;
 * - `before` or `limit` → one page: the newest entries strictly before `before`
 *   (default: the end), in append order, bounded by count and bytes. Entry ids
 *   stay valid while the session grows, so appends never shift older pages;
 * - unknown cursor → throws; the caller maps it to an explicit RPC failure;
 * - always passes through the current `leafId` unchanged.
 *
 * `maxEntryBytes` is the largest entry one response can carry: a larger one is
 * cut to fit, so it cannot block the pages behind it.
 */
export function selectRpcEntries(
	source: RpcEntriesSource,
	{ since, before, limit }: RpcEntriesOptions,
	maxEntryBytes: number,
): RpcEntriesResult {
	const entries = source.getEntriesView();
	const leafId = source.getLeafId();
	const start = since === undefined ? 0 : positionOfCursor(entries, since, "unknown_since") + 1;
	if (before === undefined && limit === undefined) return { entries: entries.slice(start), leafId };

	const maxCount = limit ?? DEFAULT_RPC_MESSAGE_PAGE_LIMIT;
	if (!Number.isSafeInteger(maxCount) || maxCount < 1 || maxCount > MAX_RPC_MESSAGE_PAGE_LIMIT)
		throw new Error(`RPC entries page limit must be between 1 and ${MAX_RPC_MESSAGE_PAGE_LIMIT}`);
	const end = before === undefined ? entries.length : positionOfCursor(entries, before, "unknown_before");

	// Always take one entry, even above the page budget, so paging advances.
	const maxPageBytes = Math.min(MAX_RPC_MESSAGE_PAGE_BYTES, maxEntryBytes);
	let first = end;
	let pageBytes = 2;
	while (first > start && end - first < maxCount) {
		const entryBytes = Buffer.byteLength(stringifyJsonLine(entries[first - 1]), "utf8") + (first === end ? 0 : 1);
		if (first < end && pageBytes + entryBytes > maxPageBytes) break;
		pageBytes += entryBytes;
		first--;
	}

	const hasMore = first > start;
	if (pageBytes - 2 <= maxEntryBytes) return { entries: entries.slice(first, end), leafId, hasMore };

	// Clients rebuild the active path from these fields, so they survive any cut.
	const { type, id, parentId, timestamp } = entries[first];
	const treeFields = { type, id, parentId, timestamp };
	const entry = { ...shrinkRecordToFit(entries[first], treeFields, maxEntryBytes), ...treeFields };
	return { entries: [entry], leafId, hasMore, truncated: true };
}
