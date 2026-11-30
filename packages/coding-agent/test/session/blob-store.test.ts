import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as blobs from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { blobExtensionForImageMimeType } from "@oh-my-pi/pi-coding-agent/utils/image-format";
import { TempDir } from "@oh-my-pi/pi-utils";

const data = Buffer.from("image-bytes");

describe("BlobStore", () => {
	afterEach(() => vi.restoreAllMocks());

	it("keeps refs extensionless and adds a mime-derived display sidecar for images", async () => {
		using tempDir = TempDir.createSync("@omp-blob-store-image-link-");
		const store = new blobs.BlobStore(tempDir.path());
		const result = await store.put(data, { extension: "png" });
		expect(result.path.endsWith(result.hash)).toBe(true);
		expect(result.ref).toBe(`blob:sha256:${result.hash}`);
		expect(result.displayPath).toBe(`${result.path}.png`);
		expect(fs.readFileSync(result.path)).toEqual(data);
		expect(fs.readFileSync(result.displayPath)).toEqual(data);

		const ref = await blobs.externalizeImageData(store, data.toString("base64"), "image/webp");
		expect(fs.readFileSync(path.join(tempDir.path(), `${blobs.parseBlobRef(ref)}.webp`))).toEqual(data);
		expect(await blobs.resolveImageData(store, ref)).toBe(data.toString("base64"));
		expect(blobExtensionForImageMimeType("image/jpeg")).toBe("jpg");
		expect(blobExtensionForImageMimeType("text/plain")).toBeUndefined();
	});

	it("creates the store on demand, never republishes same content, refreshes stale mtimes, repairs torn blobs", async () => {
		using tempDir = TempDir.createSync("@omp-blob-store-dedupe-");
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
		using tempDir = TempDir.createSync("@omp-blob-store-interrupted-");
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
		using tempDir = TempDir.createSync("@omp-blob-store-sidecar-copy-");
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
