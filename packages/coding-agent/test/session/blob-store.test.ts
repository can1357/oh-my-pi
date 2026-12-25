import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as blobs from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { TempDir } from "@oh-my-pi/pi-utils";

const data = Buffer.from("image-bytes");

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
