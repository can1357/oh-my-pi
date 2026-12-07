import * as fs from "node:fs";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";

// Below this size the accessor and slice metadata can cost more than the text.
// Ordinary prompts and tool output must page too, not only exceptional blobs.
const MIN_COLD_CHARS = 512;
const HOT_BYTES = 4 * 1024 * 1024;
/** Dead scratch bytes tolerated before a rotation is attempted. */
const COMPACT_MIN_BYTES = 4 * 1024 * 1024;
/** Copy granularity of a rotation; a rotation never materializes a whole value in memory. */
const COMPACT_CHUNK_BYTES = 1024 * 1024;
interface Slice {
	offset: number;
	bytes: number;
}
interface Cell {
	value: unknown;
	slice?: Slice;
	/** Fresh on every assignment, so a caller can tell an unchanged string from a replaced one. */
	stamp: object;
	/** The store whose scratch file holds `slice`, so releasing a value can reclaim its bytes. */
	owner: ColdPayloadStore;
	/** Registration in the owner's live set; cleared when the cell is dropped from it. */
	ref?: WeakRef<Cell>;
}
const cells = new WeakMap<() => unknown, Cell>();

/** Blob-reference discovery can skip complete cold strings without paging them in. */
export function isColdStringProperty(value: unknown, key: string): boolean {
	if (typeof value !== "object" || value === null) return false;
	const get = Object.getOwnPropertyDescriptor(value, key)?.get;
	return get !== undefined && cells.get(get)?.slice !== undefined;
}
/**
 * Identity of the value currently held by a cold string property, or `undefined`
 * when `key` is not one. A new object on every assignment through the setter,
 * so a caller that remembers a result keyed by this stamp can tell an unchanged
 * string from a replaced one without reading the string — and without paging it
 * back from the scratch file. Two properties holding the same text hold different
 * stamps: the stamp identifies an assignment, not a content.
 */
export function coldStringStamp(value: unknown, key: string): object | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const get = Object.getOwnPropertyDescriptor(value, key)?.get;
	return get === undefined ? undefined : cells.get(get)?.stamp;
}
interface Backing {
	fd: number;
	directory: string;
	file: string;
	/** Finalizer registration of this backing, so one store can hold several over its life. */
	token: object;
}
const backings = new Set<Backing>();
/** Idempotent: an explicit {@link ColdPayloadStore.close} and the finalizer may both reach a backing. */
function closeBacking(backing: Backing): void {
	if (!backings.delete(backing)) return;
	try {
		fs.closeSync(backing.fd);
	} finally {
		fs.rmSync(backing.directory, { recursive: true, force: true });
	}
}
const finalizer = new FinalizationRegistry<Backing>(backing => {
	try {
		closeBacking(backing);
	} catch {
		// Process exit still closes descriptors; a failed Windows unlink can leave a scratch file.
	}
});
let exitHookInstalled = false;

/** Scratch backings this process still holds open; a full rewrite must leave none behind. */
export function openPayloadBackingCount(): number {
	return backings.size;
}

function createBacking(directory: string, owner: ColdPayloadStore): Backing {
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	const scratch = fs.mkdtempSync(path.join(directory, "payload-"));
	const file = path.join(scratch, "strings");
	let fd: number;
	try {
		fd = fs.openSync(file, "wx+", 0o600);
	} catch (error) {
		fs.rmSync(scratch, { recursive: true, force: true });
		throw error;
	}
	const backing: Backing = { fd, directory: scratch, file, token: {} };
	backings.add(backing);
	finalizer.register(owner, backing, backing.token);
	// Only Windows needs an exit hook: the path could not be unlinked while
	// the descriptor was open, so it is removed once the process lets go.
	// POSIX scratch is unlinked below and the kernel closes the descriptors,
	// while closing them here would break an `exit` listener registered
	// later that still reads a paged value (listeners run in that order).
	if (process.platform === "win32" && !exitHookInstalled) {
		exitHookInstalled = true;
		process.once("exit", () => {
			for (const owned of backings) {
				try {
					closeBacking(owned);
				} catch {
					// Best-effort cleanup; the journal, not this scratch file, is durable.
				}
			}
		});
	}
	try {
		fs.unlinkSync(file);
		fs.rmdirSync(scratch);
	} catch {
		// Windows may hold the path until the descriptor closes.
	}
	return backing;
}

/**
 * Pages string leaves without replacing the mutable objects callers own.
 * Only ordinary writable data properties are instrumented; library accessors,
 * frozen objects and custom prototypes retain their original behavior.
 *
 * The scratch file holds UTF-16 code units (including lone surrogates). It is
 * never the durable journal: persistence must still save the complete value.
 * On POSIX it is unlinked immediately, so a crash cannot leak scratch files.
 * Accessor closures own this store, allowing returned objects to outlive their
 * manager. GC closes the descriptor once the last such object is unreachable.
 *
 * Replaced and released values leave dead bytes behind; the scratch file is
 * rotated once they exceed the live ones, so it stays within twice the live
 * bytes plus {@link COMPACT_MIN_BYTES}.
 */
export class ColdPayloadStore {
	#directory: string;
	#backing?: Backing;
	#end = 0;
	#failed = false;
	#closed = false;
	#cache = new Map<Slice, string>();
	#cacheBytes = 0;
	#minimumChars: number;
	#hotBytes: number;
	#compactMinBytes: number;
	#reads = 0;
	#writes = 0;
	#live = new Set<WeakRef<Cell>>();
	#liveBytes = 0;
	#deadBytes = 0;
	#compactions = 0;
	#recountAfter = 0;
	#readBuffer?: Buffer;
	#writeBuffer?: Buffer;

	constructor(
		directory: string,
		options: { minimumChars?: number; hotBytes?: number; compactMinBytes?: number } = {},
	) {
		this.#directory = directory;
		this.#minimumChars = options.minimumChars ?? MIN_COLD_CHARS;
		this.#hotBytes = options.hotBytes ?? HOT_BYTES;
		this.#compactMinBytes = options.compactMinBytes ?? COMPACT_MIN_BYTES;
	}

	/** Metadata only: never reads a cold string or invokes a foreign getter. */
	adopt(value: unknown): void {
		this.#adopt(value, new WeakSet());
	}

	/**
	 * Give the strings of `value` back as ordinary data properties, reading each
	 * paged one once. A caller that needs an object's text on a hot path releases
	 * it first, so the reads stay outside that path.
	 */
	release(value: unknown): void {
		this.#release(value, new WeakSet());
	}

	#adopt(value: unknown, seen: WeakSet<object>): void {
		if (typeof value !== "object" || value === null || seen.has(value) || Object.isFrozen(value)) return;
		const prototype = Object.getPrototypeOf(value);
		if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return;
		seen.add(value);
		for (const key of Object.keys(value)) this.#adoptProperty(value, key, seen);
	}

	#release(value: unknown, seen: WeakSet<object>): void {
		if (typeof value !== "object" || value === null || seen.has(value)) return;
		const prototype = Object.getPrototypeOf(value);
		if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return;
		seen.add(value);
		for (const key of Object.keys(value)) {
			const descriptor = Object.getOwnPropertyDescriptor(value, key);
			if (!descriptor) continue;
			if (!descriptor.get) {
				this.#release(descriptor.value, seen);
				continue;
			}
			const cell = cells.get(descriptor.get);
			// A foreign accessor keeps its own behavior.
			if (!cell) continue;
			const text: unknown = Reflect.get(value, key);
			cells.delete(descriptor.get);
			cell.owner.#discard(cell);
			Object.defineProperty(value, key, {
				value: text,
				writable: true,
				configurable: true,
				enumerable: descriptor.enumerable,
			});
		}
	}

	#adoptProperty(value: object, key: string, seen: WeakSet<object>): void {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (!descriptor) return;
		if (descriptor.get) {
			const cell = cells.get(descriptor.get);
			if (cell && !cell.slice) this.#adopt(cell.value, seen);
			return;
		}
		if (!("value" in descriptor) || !descriptor.configurable || !descriptor.writable) return;
		const original: unknown = descriptor.value;
		this.#adopt(original, seen);
		// Only payload leaves need cells. Wrapping every containing object and
		// metadata field costs more than ordinary small messages themselves.
		// Newly inserted/replaced subtrees are adopted on the next save.
		if (typeof original !== "string" || original.length < this.#minimumChars) return;
		const cell: Cell = { value: original, stamp: {}, owner: this };
		this.#assign(cell, original);
		const get = () => (cell.slice ? this.#read(cell.slice) : cell.value);
		cells.set(get, cell);
		Object.defineProperty(value, key, {
			configurable: true,
			enumerable: descriptor.enumerable,
			get,
			set: (replacement: unknown) => {
				this.adopt(replacement);
				this.#assign(cell, replacement);
			},
		});
	}

	#assign(cell: Cell, value: unknown): void {
		// One stamp per assignment, not per write: a value kept in memory (too
		// short, or a failed backing) is a replacement all the same.
		cell.stamp = {};
		if (cell.slice) this.#reclaim(cell.slice);
		// Keep the original strongly reachable until the entire write succeeds.
		cell.value = value;
		cell.slice = undefined;
		if (typeof value !== "string" || value.length < this.#minimumChars || this.#failed) return;
		try {
			const backing = this.#open();
			// One reusable buffer, like the read path: a sequential writer (a full
			// rewrite) would otherwise allocate a fresh block per value.
			const bytes = value.length * 2;
			if (this.#writeBuffer === undefined || this.#writeBuffer.byteLength < bytes)
				this.#writeBuffer = Buffer.allocUnsafe(bytes);
			const buffer = this.#writeBuffer;
			const written = buffer.write(value, 0, "utf16le");
			const slice = { offset: this.#end, bytes: written };
			let done = 0;
			while (done < written) {
				const n = fs.writeSync(backing.fd, buffer, done, written - done, slice.offset + done);
				if (n === 0) throw new Error("Session payload backing write made no progress");
				done += n;
			}
			this.#end += written;
			this.#writes++;
			cell.slice = slice;
			cell.value = undefined;
			this.#liveBytes += slice.bytes;
			if (!cell.ref) {
				cell.ref = new WeakRef(cell);
				this.#live.add(cell.ref);
			}
			// Cells whose objects were collected are dead too, and only a walk learns
			// it. The walk costs one pass over the live set, so it runs once per
			// live-size worth of new scratch bytes, not once per assignment.
			if (this.#end >= this.#recountAfter) {
				const live = this.#recount();
				if (this.#deadBytes >= this.#compactMinBytes && this.#deadBytes > this.#liveBytes) this.#compact(live);
			}
		} catch (error) {
			this.#failed = true;
			logger.warn("Session payload paging unavailable; retaining complete values in memory", { error });
		}
	}

	/** Account a slice nobody can read any more; its bytes stay in the file until a rotation. */
	#reclaim(slice: Slice): void {
		this.#evict(slice);
		this.#liveBytes -= slice.bytes;
		this.#deadBytes += slice.bytes;
	}

	#discard(cell: Cell): void {
		if (cell.slice) {
			this.#reclaim(cell.slice);
			cell.slice = undefined;
		}
		if (cell.ref) {
			this.#live.delete(cell.ref);
			cell.ref = undefined;
		}
	}

	/**
	 * Walk the live set: drop cells whose objects were collected, recompute the
	 * live and dead byte counts, and schedule the next walk. Returns the cells
	 * still holding a slice, so a rotation can reuse the walk it just paid for.
	 */
	#recount(): Cell[] {
		const live: Cell[] = [];
		const kept = new Set<WeakRef<Cell>>();
		let liveBytes = 0;
		for (const ref of this.#live) {
			const cell = ref.deref();
			if (cell?.slice) {
				live.push(cell);
				kept.add(ref);
				liveBytes += cell.slice.bytes;
			} else if (cell) {
				cell.ref = undefined;
			}
		}
		this.#live = kept;
		this.#liveBytes = liveBytes;
		this.#deadBytes = this.#end - liveBytes;
		this.#recountAfter = this.#end + Math.max(liveBytes, this.#compactMinBytes);
		return live;
	}

	/**
	 * Move the live slices to a fresh scratch file once the dead ones outweigh
	 * them. Values are copied chunk by chunk, so the rotation costs disk time
	 * and a fixed buffer, never a second copy of the history in memory.
	 */
	#compact(live: Cell[]): void {
		const previous = this.#backing;
		if (!previous || this.#closed) return;
		if (this.#deadBytes < this.#compactMinBytes || this.#deadBytes <= this.#liveBytes) return;

		let next: Backing;
		try {
			next = createBacking(this.#directory, this);
		} catch (error) {
			logger.warn("Session payload scratch rotation unavailable; keeping the existing backing", { error });
			return;
		}
		const moved: { cell: Cell; offset: number; bytes: number }[] = [];
		let offset = 0;
		for (const cell of live) {
			const bytes = cell.slice?.bytes ?? 0;
			moved.push({ cell, offset, bytes });
			offset += bytes;
		}
		try {
			let chunk: Buffer | undefined;
			for (const target of moved) {
				const slice = target.cell.slice;
				if (!slice) continue;
				if (!chunk || chunk.byteLength < Math.min(slice.bytes, COMPACT_CHUNK_BYTES)) {
					chunk = Buffer.allocUnsafe(Math.max(Math.min(slice.bytes, COMPACT_CHUNK_BYTES), 1));
				}
				let copied = 0;
				while (copied < slice.bytes) {
					const length = Math.min(chunk.byteLength, slice.bytes - copied);
					let read = 0;
					while (read < length) {
						const n = fs.readSync(previous.fd, chunk, read, length - read, slice.offset + copied + read);
						if (n === 0) throw new Error("Incomplete session payload backing read");
						read += n;
					}
					let written = 0;
					while (written < length) {
						const n = fs.writeSync(next.fd, chunk, written, length - written, target.offset + copied + written);
						if (n === 0) throw new Error("Session payload backing write made no progress");
						written += n;
					}
					copied += length;
				}
			}
		} catch (error) {
			// Nothing was repointed yet: every value still reads from the old backing.
			finalizer.unregister(next.token);
			closeBacking(next);
			logger.warn("Session payload scratch rotation failed; keeping the existing backing", { error });
			return;
		}
		for (const target of moved) target.cell.slice = { offset: target.offset, bytes: target.bytes };
		this.#backing = next;
		finalizer.unregister(previous.token);
		closeBacking(previous);
		this.#end = offset;
		this.#liveBytes = offset;
		this.#deadBytes = 0;
		this.#compactions++;
		// The walk that scheduled the next check measured the file it left behind;
		// the fresh one starts small, so the next check is one live-size away again.
		this.#recountAfter = this.#end + Math.max(this.#liveBytes, this.#compactMinBytes);
		// Slices are cache keys; the hot copies of the old file are worthless now.
		this.#cache.clear();
		this.#cacheBytes = 0;
	}

	#open(): Backing {
		if (this.#backing) return this.#backing;
		// A closed store keeps its escaped values complete in memory instead of
		// opening a second scratch file behind its caller's back.
		if (this.#closed) throw new Error("Session payload store is closed");
		this.#backing = createBacking(this.#directory, this);
		return this.#backing;
	}

	#read(slice: Slice): string {
		const cached = this.#cache.get(slice);
		if (cached !== undefined) {
			this.#cache.delete(slice);
			this.#cache.set(slice, cached);
			return cached;
		}
		if (!this.#backing) throw new Error("Missing session payload backing");
		// One reusable buffer: a sequential scan (a full rewrite, a transcript export)
		// would otherwise allocate a fresh block per value.
		if (this.#readBuffer === undefined || this.#readBuffer.byteLength < slice.bytes)
			this.#readBuffer = Buffer.allocUnsafe(slice.bytes);
		const buffer = this.#readBuffer;
		let read = 0;
		while (read < slice.bytes) {
			const n = fs.readSync(this.#backing.fd, buffer, read, slice.bytes - read, slice.offset + read);
			if (n === 0) throw new Error("Incomplete session payload backing read");
			read += n;
		}
		this.#reads++;
		const value = buffer.toString("utf16le", 0, slice.bytes);
		if (slice.bytes <= this.#hotBytes) {
			while (this.#cacheBytes + slice.bytes > this.#hotBytes) {
				const oldest = this.#cache.keys().next().value;
				if (!oldest) break;
				this.#evict(oldest);
			}
			this.#cache.set(slice, value);
			this.#cacheBytes += slice.bytes;
		}
		return value;
	}

	#evict(slice: Slice): void {
		if (this.#cache.delete(slice)) this.#cacheBytes -= slice.bytes;
	}

	/** Release hot copies without invalidating objects that escaped the manager. */
	clearCache(): void {
		this.#cache.clear();
		this.#cacheBytes = 0;
		this.#readBuffer = undefined;
		this.#writeBuffer = undefined;
	}

	/**
	 * Release the descriptor and scratch file now instead of waiting for GC.
	 *
	 * Only safe for a store whose values nobody reads again — a snapshot of
	 * lines that has already been handed to storage. Escaped objects then fail
	 * their reads, so the long-lived store is never closed this way.
	 */
	close(): void {
		this.#closed = true;
		const backing = this.#backing;
		if (!backing) return;
		this.#backing = undefined;
		this.#cache.clear();
		this.#cacheBytes = 0;
		this.#readBuffer = undefined;
		this.#writeBuffer = undefined;
		// The finalizer may already hold this store; keep it from closing twice.
		finalizer.unregister(backing.token);
		closeBacking(backing);
	}

	get stats(): {
		bytesWritten: number;
		cacheBytes: number;
		reads: number;
		writes: number;
		failed: boolean;
		compactions: number;
	} {
		return {
			bytesWritten: this.#end,
			cacheBytes: this.#cacheBytes,
			reads: this.#reads,
			writes: this.#writes,
			failed: this.#failed,
			compactions: this.#compactions,
		};
	}
}
