import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as blobs from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { acquireFileLockSync, TempDir } from "@oh-my-pi/pi-utils";

const data = Buffer.from("image-bytes");
const { BlobStore, blobPackPath, decodeBlobPackFrame, parseBlobPackRef } = blobs;

describe("BlobStore", () => {
	afterEach(() => vi.restoreAllMocks());

	it("creates the store on demand, never republishes same content, refreshes stale mtimes, repairs torn blobs", async () => {
		using tempDir = TempDir.createSync("omp-blob-store-dedupe-");
		const store = new blobs.BlobStore(path.join(tempDir.path(), "blobs"));
		const { path: blobPath } = store.putSync(data);
		expect(fs.readFileSync(blobPath)).toEqual(data);

		// An in-place write bumps mtime and a staged write + rename changes file identity.
		const fingerprint = () => {
			const stat = fs.statSync(blobPath, { bigint: true });
			return `${stat.dev}:${stat.ino}:${stat.mtimeNs}`;
		};
		const before = fingerprint();
		store.putSync(data);
		await store.put(data);
		expect(fingerprint()).toBe(before);

		// A new reference to an hour-old blob needs a fresh mtime, or a concurrent `omp gc` sweeps it.
		const old = new Date(Date.now() - 3_600_000);
		fs.utimesSync(blobPath, old, old);
		store.putSync(data);
		expect(Date.now() - fs.statSync(blobPath).mtimeMs).toBeLessThan(60_000);

		fs.truncateSync(blobPath, 3);
		await store.put(data);
		expect(fs.readFileSync(blobPath)).toEqual(data);
	});

	it("never leaves a partial blob at its hash path when a write is interrupted", () => {
		using tempDir = TempDir.createSync("omp-blob-store-interrupted-");
		const realWriteFileSync = fs.writeFileSync;
		vi.spyOn(fs, "writeFileSync").mockImplementationOnce(
			(file: fs.PathOrFileDescriptor, written: string | NodeJS.ArrayBufferView) => {
				if (!Buffer.isBuffer(written)) throw new Error("blob writes stage raw bytes");
				realWriteFileSync(file, written.subarray(0, 5));
				throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
			},
		);
		expect(() => new blobs.BlobStore(tempDir.path()).putSync(data)).toThrow("no space left on device");
		expect(fs.readdirSync(tempDir.path())).toEqual([]);
	});

	it("writes a copied display sidecar once without hardlinks and repairs it when torn", () => {
		using tempDir = TempDir.createSync("omp-blob-store-sidecar-copy-");
		const store = new blobs.BlobStore(tempDir.path());
		vi.spyOn(fs, "linkSync").mockImplementation(() => {
			throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
		});
		const { displayPath } = store.putSync(data, { extension: "png" });
		const writeFileSync = vi.spyOn(fs, "writeFileSync");
		store.putSync(data, { extension: "png" });
		expect(writeFileSync).not.toHaveBeenCalled();

		fs.truncateSync(displayPath, 3);
		store.putSync(data, { extension: "png" });
		expect(fs.readFileSync(displayPath)).toEqual(data);
	});
});

describe("blob packs", () => {
	it("packs a record again when the pack holding its earlier copy was removed", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-blob-pack-"));
		try {
			const store = new BlobStore(dir);
			const first = store.putPackedSync(Buffer.from("same record"))!;
			fs.rmSync(blobPackPath(dir, parseBlobPackRef(first)!.pack));
			const second = store.putPackedSync(Buffer.from("same record"))!;
			expect(second).not.toBe(first);
			expect(store.getPackedSync(second)?.toString()).toBe("same record");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("decodes a frame only up to the largest record size", () => {
		const data = Buffer.alloc(16 * 1024 * 1024);
		const frame = Bun.zstdCompressSync(data);
		const hash = new Bun.SHA256().update(data).digest("hex");
		expect(
			decodeBlobPackFrame({ pack: "0123456789abcdef", offset: 8, length: frame.length, hash }, frame),
		).toBeNull();
	});

	it("keeps an earlier restore's frame when a racing restore also found the new pack absent", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-blob-pack-"));
		try {
			const source = new BlobStore(path.join(dir, "source"));
			const first = source.putPackedSync(Buffer.from("first record"))!;
			const second = source.putPackedSync(Buffer.from("second record"))!;
			const target = new BlobStore(path.join(dir, "target"));
			target.restorePackFrameSync(first, source.getPackFrameSync(first)!);
			const exists = vi.spyOn(fs, "existsSync").mockReturnValue(false);
			try {
				target.restorePackFrameSync(second, source.getPackFrameSync(second)!);
			} finally {
				exists.mockRestore();
			}
			expect(target.getPackedSync(first)?.toString()).toBe("first record");
			expect(target.getPackedSync(second)?.toString()).toBe("second record");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not recreate a removed pack when the next record is new", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-blob-pack-"));
		try {
			const store = new BlobStore(dir);
			const removed = blobPackPath(dir, parseBlobPackRef(store.putPackedSync(Buffer.from("first record")))!.pack);
			fs.rmSync(removed);
			const next = store.putPackedSync(Buffer.from("second record"))!;
			expect(fs.existsSync(removed)).toBe(false);
			expect(store.getPackedSync(next)?.toString()).toBe("second record");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("refuses a frame that differs from a stored record only where the record holds zero bytes", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-blob-pack-"));
		try {
			const store = new BlobStore(dir);
			const file = blobPackPath(dir, "0123456789abcdef");
			const stored = Buffer.from(Array.from({ length: 64 }, (_, i) => (i % 2 ? 0x11 : 0)));
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, Buffer.concat([Buffer.from("OMPPACK1"), stored]));
			const ref = `blobpack:0123456789abcdef:8:64:${"0".repeat(64)}`;
			expect(store.canRestorePackFrameSync(ref, Buffer.from(stored.map(byte => byte || 0x22)))).toBe(false);
			expect(store.canRestorePackFrameSync(ref, stored)).toBe(true);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects refs a writer never produces: past the rotation size or longer than the largest frame", () => {
		const hash = "0".repeat(64);
		expect(parseBlobPackRef(`blobpack:0123456789abcdef:8:64:${hash}`)).not.toBeNull();
		expect(parseBlobPackRef(`blobpack:0123456789abcdef:${64 * 1024 * 1024}:64:${hash}`)).toBeNull();
		expect(parseBlobPackRef(`blobpack:0123456789abcdef:8:${4 * 1024 * 1024 + 1}:${hash}`)).toBeNull();
	});

	it("refuses to restore a frame over different bytes of a local pack", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-blob-pack-"));
		try {
			const store = new BlobStore(dir);
			const ref = store.putPackedSync(Buffer.from("local record"))!;
			const other = Buffer.alloc(parseBlobPackRef(ref)!.length, 0xab);
			expect(store.canRestorePackFrameSync(ref, other)).toBe(false);
			expect(() => store.restorePackFrameSync(ref, other)).toThrow(/overwrite/);
			expect(store.getPackedSync(ref)?.toString()).toBe("local record");
			expect(store.canRestorePackFrameSync(ref, store.getPackFrameSync(ref)!)).toBe(true);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not write a frame while another process holds the pack's lock", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-blob-pack-"));
		try {
			const source = new BlobStore(path.join(dir, "source"));
			const ref = source.putPackedSync(Buffer.from("record"))!;
			const target = new BlobStore(path.join(dir, "target"));
			const pack = blobPackPath(target.dir, parseBlobPackRef(ref)!.pack);
			fs.mkdirSync(path.dirname(pack), { recursive: true });
			const lock = acquireFileLockSync(pack);
			try {
				expect(() => target.restorePackFrameSync(ref, source.getPackFrameSync(ref)!)).toThrow(/lock/);
				expect(fs.existsSync(pack)).toBe(false);
			} finally {
				lock.release();
			}
			target.restorePackFrameSync(ref, source.getPackFrameSync(ref)!);
			expect(target.getPackedSync(ref)?.toString()).toBe("record");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("appends to a new pack while a restore holds the current one's lock", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-blob-pack-"));
		try {
			const store = new BlobStore(dir);
			const first = parseBlobPackRef(store.putPackedSync(Buffer.from("first record")))!.pack;
			const lock = acquireFileLockSync(blobPackPath(dir, first));
			let next: string;
			try {
				next = store.putPackedSync(Buffer.from("second record"))!;
			} finally {
				lock.release();
			}
			expect(parseBlobPackRef(next)!.pack).not.toBe(first);
			expect(store.getPackedSync(next)?.toString()).toBe("second record");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("fills a hole an earlier restore left in a pack it recreated", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-blob-pack-"));
		try {
			// One writer put both sessions' traces in one pack; the later session is unpacked first.
			const source = new BlobStore(path.join(dir, "source"));
			const earlier = source.putPackedSync(Buffer.from("earlier session's trace"))!;
			const later = source.putPackedSync(Buffer.from("later session's trace"))!;
			const target = new BlobStore(path.join(dir, "target"));
			target.restorePackFrameSync(later, source.getPackFrameSync(later)!);
			target.restorePackFrameSync(earlier, source.getPackFrameSync(earlier)!);
			expect(target.getPackedSync(earlier)?.toString()).toBe("earlier session's trace");
			expect(target.getPackedSync(later)?.toString()).toBe("later session's trace");
			// A record overlapping a restored one is still refused.
			const overlapping = `blobpack:${parseBlobPackRef(later)!.pack}:${parseBlobPackRef(later)!.offset + 1}:4:${"0".repeat(64)}`;
			expect(target.canRestorePackFrameSync(overlapping, Buffer.alloc(4, 1))).toBe(false);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("refreshes an old pack's mtime when a restore finds its frame already there", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-blob-pack-"));
		try {
			const store = new BlobStore(dir);
			const ref = store.putPackedSync(Buffer.from("record"))!;
			const pack = blobPackPath(dir, parseBlobPackRef(ref)!.pack);
			const old = new Date(Date.now() - 24 * 60 * 60 * 1000);
			fs.utimesSync(pack, old, old);
			store.restorePackFrameSync(ref, store.getPackFrameSync(ref)!);
			expect(fs.statSync(pack).mtimeMs).toBeGreaterThan(Date.now() - 60_000);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not append to a pack a restore recreated after its writer's copy was removed", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-blob-pack-"));
		try {
			const store = new BlobStore(dir);
			const first = store.putPackedSync(Buffer.from("first record"))!;
			const pack = blobPackPath(dir, parseBlobPackRef(first)!.pack);
			const frame = store.getPackFrameSync(first)!;
			fs.rmSync(pack);
			store.restorePackFrameSync(first, frame);
			const next = store.putPackedSync(Buffer.from("second record"))!;
			expect(parseBlobPackRef(next)!.pack).not.toBe(parseBlobPackRef(first)!.pack);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("records a restored range that an interrupted restore left out when the same frame is restored again", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-blob-pack-"));
		try {
			const source = new BlobStore(path.join(dir, "source"));
			const ref = source.putPackedSync(Buffer.from("record"))!;
			const target = new BlobStore(path.join(dir, "target"));
			target.restorePackFrameSync(ref, source.getPackFrameSync(ref)!);
			const { pack, offset, length } = parseBlobPackRef(ref)!;
			const sidecar = `${blobPackPath(target.dir, pack)}.restored`;
			fs.writeFileSync(sidecar, "");
			target.restorePackFrameSync(ref, source.getPackFrameSync(ref)!);
			expect(fs.readFileSync(sidecar, "utf8").trim()).toBe(`${offset} ${length}`);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("protects a restored record whose sidecar row a failed append left torn", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-blob-pack-"));
		try {
			const source = new BlobStore(path.join(dir, "source"));
			const first = source.putPackedSync(Buffer.from("first record"))!;
			const second = source.putPackedSync(Buffer.from("second record"))!;
			const { pack, offset, length } = parseBlobPackRef(first)!;
			// The retry of the torn row, and the append of another record before that retry.
			for (const [name, refs] of [
				["retried", [first]],
				["other", [second, first]],
			] as const) {
				const target = new BlobStore(path.join(dir, name));
				target.restorePackFrameSync(first, source.getPackFrameSync(first)!);
				const sidecar = `${blobPackPath(target.dir, pack)}.restored`;
				const row = fs.readFileSync(sidecar, "utf8").lastIndexOf(`${offset} ${length}`);
				fs.truncateSync(sidecar, row + `${offset}`.length);
				for (const ref of refs) target.restorePackFrameSync(ref, source.getPackFrameSync(ref)!);
				// The same sidecar in a new directory is parsed from scratch, as after a restart.
				const reopened = new BlobStore(path.join(dir, `${name}-reopened`));
				fs.cpSync(target.dir, reopened.dir, { recursive: true });
				const conflicting = (ref: string) => Buffer.alloc(parseBlobPackRef(ref)!.length, 7);
				expect(refs.map(ref => reopened.canRestorePackFrameSync(ref, conflicting(ref)))).toEqual(
					refs.map(() => false),
				);
			}
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("heads an empty pack a stopped restore left behind before writing into it", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-blob-pack-"));
		try {
			const source = new BlobStore(path.join(dir, "source"));
			const first = source.putPackedSync(Buffer.from("first record"))!;
			const second = source.putPackedSync(Buffer.from("second record"))!;
			const target = new BlobStore(path.join(dir, "target"));
			const pack = blobPackPath(target.dir, parseBlobPackRef(first)!.pack);
			fs.mkdirSync(path.dirname(pack), { recursive: true });
			fs.writeFileSync(pack, "");
			target.restorePackFrameSync(first, source.getPackFrameSync(first)!);
			expect(fs.readFileSync(pack).subarray(0, 8).toString()).toBe("OMPPACK1");
			target.restorePackFrameSync(second, source.getPackFrameSync(second)!);
			expect(target.getPackedSync(second)?.toString()).toBe("second record");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reads a restored pack's sidecar once when its frames are restored again", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-blob-pack-"));
		try {
			const source = new BlobStore(path.join(dir, "source"));
			const refs = Array.from({ length: 20 }, (_, i) => source.putPackedSync(Buffer.from(`record ${i}`))!);
			const target = new BlobStore(path.join(dir, "target"));
			for (const ref of refs) target.restorePackFrameSync(ref, source.getPackFrameSync(ref)!);
			const reads = vi.spyOn(fs, "readFileSync");
			for (const ref of refs) target.restorePackFrameSync(ref, source.getPackFrameSync(ref)!);
			const sidecarReads = reads.mock.calls.length;
			expect(sidecarReads).toBeLessThanOrEqual(1);
		} finally {
			vi.restoreAllMocks();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reads a restored pack's whole sidecar once while later restores fill its holes", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-blob-pack-"));
		try {
			const source = new BlobStore(path.join(dir, "source"));
			const refs = Array.from({ length: 20 }, (_, i) => source.putPackedSync(Buffer.from(`record ${i}`))!);
			const target = new BlobStore(path.join(dir, "target"));
			// The last record first leaves every earlier one a hole to fill.
			target.restorePackFrameSync(refs.at(-1)!, source.getPackFrameSync(refs.at(-1)!)!);
			const reads = vi.spyOn(fs, "readFileSync");
			for (const ref of refs.slice(0, -1)) target.restorePackFrameSync(ref, source.getPackFrameSync(ref)!);
			const sidecarReads = reads.mock.calls.length;
			expect(sidecarReads).toBeLessThanOrEqual(1);
			for (const [i, ref] of refs.entries()) expect(target.getPackedSync(ref)?.toString()).toBe(`record ${i}`);
		} finally {
			vi.restoreAllMocks();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not reuse a ref into its pack while a restore holds that pack's lock", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-blob-pack-"));
		try {
			const store = new BlobStore(dir);
			const first = store.putPackedSync(Buffer.from("same record"))!;
			const lock = acquireFileLockSync(blobPackPath(dir, parseBlobPackRef(first)!.pack));
			let again: string;
			try {
				again = store.putPackedSync(Buffer.from("same record"))!;
			} finally {
				lock.release();
			}
			expect(parseBlobPackRef(again)!.pack).not.toBe(parseBlobPackRef(first)!.pack);
			expect(store.getPackedSync(again)?.toString()).toBe("same record");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reads a recreated pack's sidecar afresh instead of as an append to the removed one", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-blob-pack-"));
		try {
			const source = new BlobStore(path.join(dir, "source"));
			const refs = Array.from({ length: 60 }, (_, i) => source.putPackedSync(Buffer.from(`record ${i}`))!);
			const target = new BlobStore(path.join(dir, "target"));
			const first = refs[0]!;
			const last = refs.at(-1)!;
			const pack = blobPackPath(target.dir, parseBlobPackRef(first)!.pack);
			target.restorePackFrameSync(first, source.getPackFrameSync(first)!);
			// Parses the sidecar while it lists only the first record.
			expect(target.canRestorePackFrameSync(first, Buffer.alloc(parseBlobPackRef(first)!.length, 7))).toBe(false);
			// gc removes the pack; a later import recreates it holding only the last record.
			fs.rmSync(pack);
			fs.rmSync(`${pack}.restored`);
			target.restorePackFrameSync(last, source.getPackFrameSync(last)!);
			expect(target.canRestorePackFrameSync(last, Buffer.alloc(parseBlobPackRef(last)!.length, 7))).toBe(false);
			expect(target.getPackedSync(last)?.toString()).toBe("record 59");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("terminalBlobFiles", () => {
	const hash = (bytes: Uint8Array) => new Bun.SHA256().update(bytes).digest("hex");

	it("resolves a stored blob to its canonical path and persists bytes not stored yet", async () => {
		using tempDir = TempDir.createSync("omp-blob-files-");
		const store = new blobs.BlobStore(path.join(tempDir.path(), "blobs"));
		const files = blobs.terminalBlobFiles(store);
		const stored = store.putSync(data);
		expect(await files.file(stored.hash, data, "image/png")).toBe(fs.realpathSync(stored.path));

		const fresh = Buffer.from("fresh-bytes");
		const freshPath = await files.file(hash(fresh), fresh, "image/png");
		expect(freshPath).toBe(fs.realpathSync(path.join(store.dir, hash(fresh))));
		expect(fs.readFileSync(freshPath!)).toEqual(fresh);
		expect(fs.readFileSync(`${freshPath}.png`)).toEqual(fresh);
	});

	it("reads a noted source file while it keeps its size and mtime, else persists the bytes", async () => {
		using tempDir = TempDir.createSync("omp-blob-files-source-");
		const store = new blobs.BlobStore(path.join(tempDir.path(), "blobs"));
		const files = blobs.terminalBlobFiles(store);
		const bytes = Buffer.from("source-image-bytes");
		const source = path.join(tempDir.path(), "shot.png");
		fs.writeFileSync(source, bytes);
		blobs.noteBlobSourceFile(bytes, source, fs.statSync(source));
		expect(await files.file(hash(bytes), bytes, "image/png")).toBe(fs.realpathSync(source));
		expect(fs.existsSync(path.join(store.dir, hash(bytes)))).toBe(false);

		// Same size, other content: the mtime gives it away.
		fs.writeFileSync(source, Buffer.from("SOURCE-IMAGE-BYTES"));
		const later = new Date(Date.now() + 5_000);
		fs.utimesSync(source, later, later);
		const resolved = await files.file(hash(bytes), bytes, "image/png");
		expect(resolved).toBe(fs.realpathSync(path.join(store.dir, hash(bytes))));
		expect(fs.readFileSync(resolved!)).toEqual(bytes);
	});
});
