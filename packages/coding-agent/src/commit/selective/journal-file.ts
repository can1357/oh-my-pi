/**
 * The change journal's files. Writers only ever append to the plain `changes.jsonl`; `omp gc --compress`
 * moves an idle session's records into `changes.jsonl.zst`, and a resumed session starts a new plain file.
 * The journal is the archive's records followed by the plain file's.
 *
 * Compression publishes the archive before it removes the plain file, so a run killed between the two
 * leaves the same records in both. {@link joinJournal} recognizes that: the plain file wins, since only
 * it can have grown.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { isEnoent, tryAcquireFileLock } from "@oh-my-pi/pi-utils";
import { CHANGE_JOURNAL_ARCHIVE_FILE, CHANGE_JOURNAL_FILE } from "../../session/artifacts-dir-entries";
import { replaceFileAtomically } from "../../utils/atomic-file";
import { syncDirectory } from "../../utils/sync-directory";

const ZSTD_LEVEL = 3;
const SKIPPABLE_FRAME_MAGIC = 0x184d2a50;
const ARCHIVE_ID_BYTES = 16;
const NEWLINE = 0x0a;
const EMPTY = Buffer.alloc(0);

/**
 * Compress journal lines the way the archive stores them: a zstd frame, then a skippable frame, which
 * decoders ignore, holding a random id that is new for every archive written.
 */
export async function packJournal(lines: string | Buffer): Promise<Buffer> {
	const id = Buffer.allocUnsafe(8 + ARCHIVE_ID_BYTES);
	id.writeUInt32LE(SKIPPABLE_FRAME_MAGIC, 0);
	id.writeUInt32LE(ARCHIVE_ID_BYTES, 4);
	crypto.getRandomValues(id.subarray(8));
	return Buffer.concat([await Bun.zstdCompress(lines, { level: ZSTD_LEVEL }), id]);
}

/** Id of the archive in the artifacts folder `dir`; empty when there is none. Reads only the id. */
export async function readArchiveId(dir: string): Promise<string> {
	try {
		const id = await Bun.file(path.join(dir, CHANGE_JOURNAL_ARCHIVE_FILE)).slice(-ARCHIVE_ID_BYTES).bytes();
		return id.toHex();
	} catch (error) {
		if (isEnoent(error)) return "";
		throw error;
	}
}

/** Journal lines of the archive at `file`; empty when there is none. */
export async function readJournalArchive(file: string): Promise<Buffer> {
	let packed: Buffer;
	try {
		packed = await fs.promises.readFile(file);
	} catch (error) {
		if (isEnoent(error)) return EMPTY;
		throw error;
	}
	try {
		return await Bun.zstdDecompress(packed);
	} catch (cause) {
		throw new Error(`Cannot decompress change journal ${file}`, { cause });
	}
}

/** `archived` followed by `live`, without the records an interrupted compression left in both. */
function joinJournal(archived: Buffer, live: Buffer): Buffer {
	if (archived.length === 0) return live;
	if (live.length === 0) return archived;
	// Records carry the time of their write, so `live` starts inside `archived` only when it was archived.
	const first = live.subarray(0, live.indexOf(NEWLINE) + 1 || live.length);
	for (let at = archived.indexOf(first); at !== -1; at = archived.indexOf(first, at + 1)) {
		if (at > 0 && archived[at - 1] !== NEWLINE) continue;
		const shared = archived.subarray(at);
		// `live` was read before the archive, so records appended and archived in between are only in the latter.
		if (shared.subarray(0, live.length).equals(live)) return archived;
		if (live.subarray(0, shared.length).equals(shared)) return Buffer.concat([archived.subarray(0, at), live]);
	}
	// A torn last line must not swallow the record after it.
	const parts = archived.at(-1) === NEWLINE ? [archived, live] : [archived, Buffer.from("\n"), live];
	return Buffer.concat(parts);
}

/** Every line of the journal in the artifacts folder `dir`, oldest first; empty when there is none. */
export async function readJournalLines(dir: string): Promise<Buffer> {
	// The plain file first: compression finishing in between then leaves its records in both reads, not in neither.
	let live = EMPTY;
	try {
		live = await fs.promises.readFile(path.join(dir, CHANGE_JOURNAL_FILE));
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	return joinJournal(await readJournalArchive(path.join(dir, CHANGE_JOURNAL_ARCHIVE_FILE)), live);
}

/**
 * Move the records of the plain journal in `dir` into its archive, created with `mode`. Holds the lock
 * appends take, so a concurrent one waits and then starts a new plain file; `unchanged` tells whether the
 * plain file is still the one the caller selected, which also covers omp versions that append without the
 * lock. The new archive is synced and read back before it replaces the old one, and the plain file goes last.
 *
 * Returns the bytes the archive grew by, or `undefined` when a writer holds the lock or the plain file
 * changed, and it was kept.
 */
export async function compressJournal(
	dir: string,
	mode: number,
	unchanged: () => boolean,
): Promise<number | undefined> {
	const lock = tryAcquireFileLock(path.join(dir, CHANGE_JOURNAL_FILE));
	if (!lock) return undefined;
	try {
		return await archiveJournal(dir, mode, unchanged);
	} finally {
		lock.release();
	}
}

async function archiveJournal(dir: string, mode: number, unchanged: () => boolean): Promise<number | undefined> {
	const archive = path.join(dir, CHANGE_JOURNAL_ARCHIVE_FILE);
	const lines = await readJournalLines(dir);
	const packed = await packJournal(lines);
	const previousSize = Bun.file(archive).size;
	// A fixed name, so the next run reuses what a killed one left; `.zst` keeps filesystem compression off it.
	const staged = path.join(dir, `${CHANGE_JOURNAL_FILE}.tmp.zst`);
	try {
		const handle = await fs.promises.open(staged, "w", mode);
		try {
			await handle.writeFile(packed);
			await handle.sync();
		} finally {
			await handle.close();
		}
		if (!(await readJournalArchive(staged)).equals(lines)) {
			throw new Error("compressed change journal does not match the original");
		}
		if (!unchanged()) return undefined;
		await replaceFileAtomically(staged, archive);
	} finally {
		await fs.promises.rm(staged, { force: true });
	}
	// The archive's name must be durable before the plain file's removal can be.
	await syncDirectory(dir);
	if (!unchanged()) return undefined;
	// Synchronous, so nothing in this process runs between the check and the removal.
	fs.unlinkSync(path.join(dir, CHANGE_JOURNAL_FILE));
	return packed.length - previousSize;
}
