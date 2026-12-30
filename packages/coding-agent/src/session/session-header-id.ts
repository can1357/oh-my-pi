import * as path from "node:path";
import { jsonContainerEnd, peekFile, peekFileSync, tryParseJson } from "@oh-my-pi/pi-utils";
import type { FileEntry, SessionHeader } from "./session-entries";
import { parseTitleSlotLine } from "./session-title-slot";

/** Upper bound on the bytes read to find a header: real headers (and the title slot before them) are far smaller. */
const SESSION_HEADER_READ_LIMIT = 1024 * 1024;
const SESSION_HEADER_FIRST_READ = 16 * 1024;
const HEADER_INCOMPLETE = Symbol("header-incomplete");

function isValidSessionHeader(entry: FileEntry | undefined): entry is SessionHeader {
	return entry?.type === "session" && typeof entry.id === "string";
}

/**
 * The creation time (epoch milliseconds) and session id a generated
 * `<file-safe timestamp>_<id>.jsonl` name records
 * (`2026-10-26T18-29-27-740Z_…`, the ISO time with `:` and `.` replaced);
 * `undefined` for any other name.
 */
export function parseSessionFileName(file: string): { createdAt: number; id: string } | undefined {
	const match = /^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z_(.+)\.jsonl$/.exec(path.basename(file));
	if (!match) return undefined;
	const createdAt = Date.parse(`${match[1]}:${match[2]}:${match[3]}.${match[4]}Z`);
	return Number.isFinite(createdAt) ? { createdAt, id: match[5] } : undefined;
}

/** Header and byte range of its JSON object, excluding the title slot and trailing newline. */
export interface SessionHeaderPrefix {
	header: SessionHeader;
	start: number;
	end: number;
}

/** Parse the first record after the optional title slot, including pretty-printed headers. */
export function sessionHeaderFromPrefix(prefix: Uint8Array): SessionHeaderPrefix | undefined {
	let offset = 0;
	const newline = prefix.indexOf(0x0a);
	const decoder = new TextDecoder();
	if (newline !== -1) {
		const firstLine = decoder.decode(prefix.subarray(0, newline)).trim();
		if (firstLine && parseTitleSlotLine(firstLine)) offset = newline + 1;
	}
	while (offset < prefix.length) {
		const byte = prefix[offset];
		if (byte !== 0x20 && byte !== 0x0a && byte !== 0x0d && byte !== 0x09) break;
		offset++;
	}
	if (prefix[offset] !== 0x7b) return undefined;
	const text = decoder.decode(prefix.subarray(offset));
	const end = jsonContainerEnd(text, 0);
	if (end === -1) return undefined;
	const json = text.slice(0, end);
	const header = tryParseJson<FileEntry>(json) ?? undefined;
	return isValidSessionHeader(header) ? { header, start: offset, end: offset + Buffer.byteLength(json) } : undefined;
}

/** Read just the first record and its byte range; retry with a larger window for large headers. */
export async function readSessionHeaderPrefix(file: string): Promise<SessionHeaderPrefix | undefined> {
	const header = await peekFile(
		file,
		SESSION_HEADER_FIRST_READ,
		prefix =>
			sessionHeaderFromPrefix(prefix) ??
			(prefix.length === SESSION_HEADER_FIRST_READ ? HEADER_INCOMPLETE : undefined),
	);
	return header === HEADER_INCOMPLETE ? peekFile(file, SESSION_HEADER_READ_LIMIT, sessionHeaderFromPrefix) : header;
}

/** The session id in a bounded file prefix, past the optional title slot. */
export function sessionHeaderIdFromPrefix(prefix: Uint8Array): string | undefined {
	return sessionHeaderFromPrefix(prefix)?.header.id;
}

/**
 * The session id in `content`'s header, past the optional title slot, using
 * the same tolerant rules as the file readers (leading whitespace, title
 * slot, multi-line pretty-printed headers). Returns `undefined` for content
 * whose first record is still truncated.
 */
export function sessionIdFromContent(content: string): string | undefined {
	return sessionHeaderIdFromPrefix(Buffer.from(content, "utf8"));
}

/**
 * Synchronous session-header id reader shared by synchronous delete paths:
 * the session id in `filePath`'s header, read from a bounded prefix (title
 * slot plus the 1 MiB header budget), or `undefined` when there is no
 * readable file or no valid header. Never throws: `claimSession` and the
 * delete purge both promise not to fail on an unreadable transcript. Parses
 * like the async `readSessionHeaderId` in `./session-loader` (kept there to
 * avoid a storage/loader import cycle); change both together.
 */
export function readSessionHeaderIdSync(filePath: string): string | undefined {
	try {
		return peekFileSync(filePath, SESSION_HEADER_READ_LIMIT, sessionHeaderIdFromPrefix);
	} catch {
		return undefined;
	}
}
