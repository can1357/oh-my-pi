import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	BlobStore,
	parseBlobRef,
	resolveImageData,
	resolveImageDataSync,
	resolveImageDataUrl,
} from "../../src/session/blob-store";

it.each([
	"../../../secret.txt",
	"A".repeat(64), // uppercase hex is not the canonical shape
	"a".repeat(63),
	"a".repeat(65),
	"",
])("parseBlobRef rejects malformed suffix %p", suffix => {
	expect(parseBlobRef(`blob:sha256:${suffix}`)).toBeNull();
});

it("parseBlobRef accepts only canonical blob refs", () => {
	expect(parseBlobRef(`blob:sha256:${"a".repeat(64)}`)).toBe("a".repeat(64));
	expect(parseBlobRef("data:image/png;base64,AAAA")).toBeNull();
});

it("leaves a traversal ref unresolved instead of reading outside the blob dir, but resolves stored blobs", async () => {
	using base = TempDir.createSync("@blob-store-test-");
	const blobDir = path.join(base.path(), "agent", "blobs", "data");
	fs.mkdirSync(blobDir, { recursive: true });
	fs.writeFileSync(path.join(base.path(), "secret.txt"), "TOP-SECRET-CONTENTS");
	const store = new BlobStore(blobDir);
	const traversalRef = "blob:sha256:../../../secret.txt";
	expect(await resolveImageData(store, traversalRef)).toBe(traversalRef);
	expect(resolveImageDataSync(store, traversalRef)).toBe(traversalRef);
	expect(await resolveImageDataUrl(store, traversalRef)).toBe(traversalRef);

	const { ref } = store.putSync(Buffer.from("hello"));
	expect(Buffer.from(resolveImageDataSync(store, ref), "base64").toString("utf8")).toBe("hello");
	expect(Buffer.from(await resolveImageData(store, ref), "base64").toString("utf8")).toBe("hello");
});
