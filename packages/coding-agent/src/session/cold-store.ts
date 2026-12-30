/**
 * Disk-backed space for the bulky fields of session entries the model's context no longer holds.
 *
 * A session keeps its whole journal in memory, and compaction shrinks the model's context, never the
 * journal: the tool results, diffs and shell traces of a session that compacted hundreds of times add
 * up to gigabytes. {@link ColdStore.stow} moves one field of an entry (a message's `content`,
 * `details`, `providerPayload`) to an append-only spill file and leaves an accessor in its place.
 * Reading the field loads it back and keeps it, so every reader, and every in-place edit, sees the
 * entry as before; {@link readColdTransiently} lets a whole-journal serializer read stowed fields
 * without keeping them. A field stowed again unchanged reuses its spilled copy.
 *
 * Fields round-trip through JSON, as the session file stores them.
 *
 * The spill file is unlinked once open where the system allows it (POSIX), so a crash leaves nothing
 * behind; elsewhere it is removed when its store is collected. A store lives as long as any entry
 * still stows a field in it, including entries a manager snapshot or clone shares. The files of a
 * worker thread's stores are closed by the main thread ({@link setSpillFileOwner}).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";

/** Fields shorter than this, as JSON, stay in memory: their accessor would cost about as much. */
const MIN_STOW_CHARS = 2048;

/** Where a stowed field's JSON sits in its store's spill file. */
interface Slot {
	readonly store: ColdStore;
	readonly key: string;
	readonly offset: number;
	readonly bytes: number;
	/** Hash and length of the JSON, to tell a field stowed again unchanged. */
	readonly hash: number | bigint;
	readonly chars: number;
}

/** What a store knows about one holder's fields. */
interface ColdRecord {
	/** Fields stowed, kept after a load so a field stowed again unchanged reuses its copy. */
	slots: Slot[];
	/** Fields found too small or not serializable, which later passes skip without serializing them. */
	settled: string[];
}

/** A holder's {@link ColdRecord}; non-enumerable, so spreads and `Object.assign` copies do not take it along. */
const kCold = Symbol("coldStore.record");

interface ColdHolder {
	[kCold]?: ColdRecord;
}

function recordOf(holder: object): ColdRecord {
	const tagged = holder as ColdHolder;
	let record = tagged[kCold];
	if (!record) {
		record = { slots: [], settled: [] };
		Object.defineProperty(holder, kCold, { value: record, configurable: true });
	}
	return record;
}

/** Nesting depth of {@link readColdTransiently}: while positive, loads leave fields stowed. */
let transientReads = 0;

/** One open spill file. */
export interface SpillFile {
	readonly fd: number;
	/** Where the file is, when it could not be unlinked while open. */
	readonly path: string | undefined;
}

/** Closes this thread's spill files in its place; see {@link setSpillFileOwner}. */
export interface SpillFileOwner {
	/** A store opened `file`, which the owner closes from here on. */
	opened(file: SpillFile): void;
	/** The store of the file open as `fd` was collected. */
	collected(fd: number): void;
}

let spillFileOwner: SpillFileOwner | undefined;

/**
 * Hand the files opened from now on to `owner`. For a worker thread, which can be terminated before
 * its finalizers run while its descriptors stay open in the process.
 */
export function setSpillFileOwner(owner: SpillFileOwner): void {
	spillFileOwner = owner;
}

/** Closes (and, where it could not be unlinked while open, removes) a spill file nothing reads any more. */
export function closeSpillFile(file: SpillFile): void {
	try {
		fs.closeSync(file.fd);
		if (file.path) fs.unlinkSync(file.path);
	} catch {
		// Already gone; nothing else holds the descriptor.
	}
}

/** Lets go of the spill file of a collected store. */
const spillFiles = new FinalizationRegistry<{ file: SpillFile; owner: SpillFileOwner | undefined }>(
	({ file, owner }) => {
		if (owner) owner.collected(file.fd);
		else closeSpillFile(file);
	},
);

/**
 * Run `read` with stowed fields loaded for it alone: fields it reads stay stowed. For synchronous
 * whole-journal readers (serializing the session body, cloning every entry) that would otherwise
 * bring the whole history back into memory.
 */
export function readColdTransiently<T>(read: () => T): T {
	transientReads++;
	try {
		return read();
	} finally {
		transientReads--;
	}
}

/** Append-only spill file of one session's stowed fields; see the module docs. */
export class ColdStore {
	readonly #fd: number;
	#size = 0;
	#failed = false;

	private constructor(fd: number) {
		this.#fd = fd;
	}

	/**
	 * A store spilling into `dir` (the system temp dir on Windows, which cannot unlink an open file).
	 * `undefined`, logged, when the file cannot be created.
	 */
	static open(dir: string): ColdStore | undefined {
		const unlinkOpen = process.platform !== "win32";
		const file = path.join(unlinkOpen ? dir : os.tmpdir(), `.omp-cold-${process.pid}-${Bun.randomUUIDv7()}`);
		let fd: number;
		try {
			fd = fs.openSync(file, "wx+", 0o600);
		} catch (error) {
			logger.warn("Session cold store unavailable; history stays in memory", { file, error: String(error) });
			return undefined;
		}
		let unlinked = false;
		if (unlinkOpen) {
			try {
				fs.unlinkSync(file);
				unlinked = true;
			} catch {
				// Removed when the store is collected instead.
			}
		}
		const store = new ColdStore(fd);
		const spill: SpillFile = { fd, path: unlinked ? undefined : file };
		const owner = spillFileOwner;
		owner?.opened(spill);
		spillFiles.register(store, { file: spill, owner });
		return store;
	}

	/**
	 * Move `holder[key]` to the spill file, leaving an accessor that loads it back. No-op for a field that
	 * is absent, stowed already, small, or not JSON-serializable, and once a spill write has failed.
	 * Returns whether it moved the field, so the caller can drop caches derived from the old value.
	 */
	stow(holder: object, key: string): boolean {
		if (this.#failed || (holder as ColdHolder)[kCold]?.settled.includes(key)) return false;
		const descriptor = Object.getOwnPropertyDescriptor(holder, key);
		if (!descriptor || !("value" in descriptor) || !descriptor.configurable) return false;
		const value: unknown = descriptor.value;
		if (value === null || (typeof value !== "object" && typeof value !== "string")) return false;
		let json: string | undefined;
		try {
			json = JSON.stringify(value);
		} catch {
			json = undefined;
		}
		const record = recordOf(holder);
		if (json === undefined || json.length < MIN_STOW_CHARS) {
			record.settled.push(key);
			return false;
		}
		const hash = Bun.hash(json);
		const prior = record.slots.find(slot => slot.key === key);
		let slot = prior;
		if (!slot || slot.store !== this || slot.hash !== hash || slot.chars !== json.length) {
			const spilled = this.#append(json);
			if (!spilled) return false;
			slot = { store: this, key, offset: spilled.offset, bytes: spilled.bytes, hash, chars: json.length };
			if (prior) record.slots[record.slots.indexOf(prior)] = slot;
			else record.slots.push(slot);
		}
		const kept = slot;
		Object.defineProperty(holder, key, {
			get(this: object) {
				const loaded = kept.store.#read(kept);
				if (transientReads === 0) keep(this, key, loaded);
				return loaded;
			},
			set(this: object, next: unknown) {
				keep(this, key, next);
			},
			enumerable: descriptor.enumerable,
			configurable: true,
		});
		return true;
	}

	#append(json: string): { offset: number; bytes: number } | undefined {
		const data = Buffer.from(json, "utf8");
		const offset = this.#size;
		try {
			let written = 0;
			while (written < data.length) {
				written += fs.writeSync(this.#fd, data, written, data.length - written, offset + written);
			}
		} catch (error) {
			this.#failed = true;
			logger.warn("Session cold store write failed; history stays in memory", { error: String(error) });
			return undefined;
		}
		this.#size += data.length;
		return { offset, bytes: data.length };
	}

	#read(slot: Slot): unknown {
		const data = Buffer.allocUnsafe(slot.bytes);
		let read = 0;
		while (read < slot.bytes) {
			const count = fs.readSync(this.#fd, data, read, slot.bytes - read, slot.offset + read);
			if (count === 0)
				throw new Error(`Session cold store ended ${slot.bytes - read} bytes short of field "${slot.key}"`);
			read += count;
		}
		return JSON.parse(data.toString("utf8"));
	}
}

/** Turn a stowed field back into a plain data property holding `value`. */
function keep(holder: object, key: string, value: unknown): void {
	Object.defineProperty(holder, key, { value, writable: true, enumerable: true, configurable: true });
}
