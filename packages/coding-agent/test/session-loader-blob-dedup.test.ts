import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import type { SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	resolveBlobRefsInEntries,
	resolveBlobRefsInEntriesSync,
} from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { TempDir } from "@oh-my-pi/pi-utils";

type Mode = "synchronous" | "asynchronous";
const MODES: Mode[] = ["synchronous", "asynchronous"];

function image(data: string): ImageContent {
	return { type: "image", data, mimeType: "image/png" };
}

function entry(images: ImageContent[], details: Record<string, unknown> = {}): SessionMessageEntry {
	return {
		type: "message",
		id: "images",
		parentId: null,
		timestamp: new Date(0).toISOString(),
		message: {
			role: "toolResult",
			toolCallId: "image-read",
			toolName: "read",
			content: images,
			details,
			isError: false,
			timestamp: 0,
		},
	};
}

async function hydrate(mode: Mode, entries: SessionMessageEntry[], store: BlobStore): Promise<void> {
	if (mode === "synchronous") resolveBlobRefsInEntriesSync(entries, store);
	else await resolveBlobRefsInEntries(entries, store);
}

const spyRead = (mode: Mode, store: BlobStore) => vi.spyOn(store, mode === "synchronous" ? "getSync" : "get");
const decoded = (images: ImageContent[]) => images.map(value => Buffer.from(value.data, "base64"));

afterEach(() => {
	vi.restoreAllMocks();
});

describe("session image blob hydration", () => {
	it.each(MODES)(
		"reads each distinct %s resolution once without mixing provider URLs and base64 image data",
		async mode => {
			using tempDir = TempDir.createSync("@session-blob-dedup-");
			const store = new BlobStore(tempDir.path());
			const dataUrl = "data:image/png;base64,AAECAw==";
			const bytes = Buffer.from(dataUrl);
			const otherBytes = Buffer.from([255, 128, 127, 1, 0]);
			const { ref } = store.putSync(bytes);
			const other = store.putSync(otherBytes);
			const empty = store.putSync(Buffer.alloc(0));
			const images = [image(ref), image(ref), image(other.ref)];
			const details = {
				images: [image(ref)],
				generated: { type: "image_generation_call", result: ref },
				unrelatedReference: ref,
				urls: [{ image_url: ref }, { image_url: ref }],
				empty: { images: [image(empty.ref), image(empty.ref)] },
			};
			const read = spyRead(mode, store);

			await hydrate(mode, [entry(images, details)], store);

			// base64 of ref, URL text of ref, other, empty.
			expect(read).toHaveBeenCalledTimes(4);
			expect(decoded(images)).toEqual([bytes, bytes, otherBytes]);
			expect(decoded(details.images)).toEqual([bytes]);
			expect(Buffer.from(details.generated.result, "base64")).toEqual(bytes);
			expect(details.unrelatedReference).toBe(ref);
			expect(details.urls.map(value => value.image_url)).toEqual([dataUrl, dataUrl]);
			expect(details.empty.images.map(value => value.data)).toEqual(["", ""]);
		},
	);

	it("bounds concurrent reads of distinct images while sharing pending resolutions", async () => {
		using tempDir = TempDir.createSync("@session-blob-dedup-concurrency-");
		const store = new BlobStore(tempDir.path());
		const values = Array.from({ length: 16 }, (_, index) => Buffer.alloc(16, index));
		const images = values.flatMap(value => {
			const { ref } = store.putSync(value);
			return [image(ref), image(ref)];
		});
		const readBlob = store.get.bind(store);
		const gate = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		let active = 0;
		let maximum = 0;
		const read = vi.spyOn(store, "get").mockImplementation(async hash => {
			maximum = Math.max(maximum, ++active);
			if (read.mock.calls.length === 8) started.resolve();
			try {
				await gate.promise;
				return await readBlob(hash);
			} finally {
				active--;
			}
		});

		const hydration = resolveBlobRefsInEntries([entry(images)], store);
		try {
			await started.promise;
			expect(read).toHaveBeenCalledTimes(8);
		} finally {
			gate.resolve();
		}
		await hydration;

		expect(maximum).toBe(8);
		expect(read).toHaveBeenCalledTimes(values.length);
		expect(decoded(images)).toEqual(values.flatMap(value => [value, value]));
	});

	it.each(MODES)("leaves missing and malformed references intact and retries the next %s load", async mode => {
		using tempDir = TempDir.createSync("@session-blob-dedup-missing-");
		const store = new BlobStore(tempDir.path());
		const bytes = Buffer.from("published after the first load");
		const ref = `blob:sha256:${new Bun.SHA256().update(bytes).digest("hex")}`;
		const malformed = "blob:sha256:not-a-hash";
		const images = [image(ref), image(ref), image(malformed)];
		const read = spyRead(mode, store);
		const entries = [entry(images)];

		await hydrate(mode, entries, store);
		expect(read).toHaveBeenCalledTimes(1);
		expect(images.map(value => value.data)).toEqual([ref, ref, malformed]);

		store.putSync(bytes);
		await hydrate(mode, entries, store);
		expect(read).toHaveBeenCalledTimes(2);
		const base64 = bytes.toString("base64");
		expect(images.map(value => value.data)).toEqual([base64, base64, malformed]);
	});

	it.each(MODES)("surfaces blob read failures and retries repaired blobs on the next %s load", async mode => {
		using tempDir = TempDir.createSync("@session-blob-dedup-failure-");
		const store = new BlobStore(tempDir.path());
		const bytes = Buffer.from("repaired after a failed load");
		const blob = store.putSync(bytes);
		await fs.rm(blob.path);
		await fs.mkdir(blob.path);
		const images = [image(blob.ref), image(blob.ref)];
		const entries = [entry(images)];
		const read = spyRead(mode, store);

		await expect(hydrate(mode, entries, store)).rejects.toThrow(/director|permitted|denied/i);
		expect(images.map(value => value.data)).toEqual([blob.ref, blob.ref]);

		await fs.rm(blob.path, { recursive: true });
		store.putSync(bytes);
		await hydrate(mode, entries, store);
		expect(read).toHaveBeenCalledTimes(2);
		expect(decoded(images)).toEqual([bytes, bytes]);
	});
});
