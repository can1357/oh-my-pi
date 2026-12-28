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
 * POSIX spills are unlinked immediately. Named spills are removed on collection or process exit;
 * Windows also reclaims abandoned spills when opening the first store in its temp directory.
 * A store lives as long as any entry still stows a field in it, including entries a manager
 * snapshot or clone shares.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { dlopen, FFIType, ptr } from "bun:ffi";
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

interface SpillFile {
	fd: number;
	file?: string;
}

const namedSpills = new Set<SpillFile>();
let spillExitHookInstalled = false;

function closeSpill(spill: SpillFile): void {
	// An exit and a finalizer must not close the same descriptor twice.
	if (spill.file && !namedSpills.delete(spill)) return;
	try {
		fs.closeSync(spill.fd);
		if (spill.file) fs.unlinkSync(spill.file);
	} catch {
		// A Windows spill that could not be removed can be reclaimed on the next launch.
	}
}

const spillFiles = new FinalizationRegistry(closeSpill);

function trackNamedSpill(spill: SpillFile): void {
	namedSpills.add(spill);
	if (spillExitHookInstalled) return;
	spillExitHookInstalled = true;
	// Wait for the exit event itself: shutdown callbacks can still serialize stowed history.
	process.once("exit", () => {
		for (const spill of namedSpills) closeSpill(spill);
	});
}

const windowsSpillName = /^\.omp-cold-[1-9]\d*-[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;
const sweptWindowsDirs = new Set<string>();

function sweepWindowsSpills(dir: string): void {
	if (sweptWindowsDirs.has(dir)) return;
	sweptWindowsDirs.add(dir);
	try {
		const spills = fs
			.readdirSync(dir, { withFileTypes: true })
			.filter(entry => entry.isFile() && windowsSpillName.test(entry.name));
		if (!spills.length) return;
		const kernel32 = dlopen("kernel32.dll", {
			CreateFileW: {
				args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr],
				returns: FFIType.i64,
			},
			CloseHandle: { args: [FFIType.i64], returns: FFIType.i32 },
		});
		try {
			const DELETE = 0x0001_0000;
			const OPEN_EXISTING = 3;
			const FILE_FLAG_DELETE_ON_CLOSE = 0x0400_0000;
			const FILE_FLAG_OPEN_REPARSE_POINT = 0x0020_0000;
			for (const { name } of spills) {
				const file = Buffer.from(`${path.toNamespacedPath(path.join(dir, name))}\0`, "utf16le");
				// Share mode zero refuses any live reader/writer, even across hosts;
				// delete by handle so there is no race between the check and removal.
				const handle = kernel32.symbols.CreateFileW(
					ptr(file),
					DELETE,
					0,
					null,
					OPEN_EXISTING,
					FILE_FLAG_DELETE_ON_CLOSE | FILE_FLAG_OPEN_REPARSE_POINT,
					null,
				);
				if (handle !== -1n) kernel32.symbols.CloseHandle(handle);
			}
		} finally {
			kernel32.close();
		}
	} catch (error) {
		logger.debug("Could not sweep abandoned session cold spills", { dir, error: String(error) });
	}
}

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
		const spillDir = unlinkOpen ? dir : path.resolve(os.tmpdir());
		if (!unlinkOpen) sweepWindowsSpills(spillDir);
		const file = path.join(spillDir, `.omp-cold-${process.pid}-${Bun.randomUUIDv7()}`);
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
		const spill = unlinked ? { fd } : { fd, file };
		if (!unlinked) trackNamedSpill(spill);
		spillFiles.register(store, spill);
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
