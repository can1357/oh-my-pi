import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as path from "node:path";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import type { FileEntry, SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { formatSessionHistoryMarkdown } from "@oh-my-pi/pi-coding-agent/session/session-history-format";
import {
	loadSessionMessagesReadOnly,
	resolveBlobRefsInEntries,
} from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";

const timestamp = new Date(0).toISOString();
const header = { type: "session", version: 3, id: "session", timestamp, cwd: "/tmp" };

function userEntry(id: string, parentId: string | null, content: UserMessage["content"]): SessionMessageEntry {
	return { type: "message", id, parentId, timestamp, message: { role: "user", content, timestamp: 0 } };
}

const imageEntry = (id: string, parentId: string | null, data: string): SessionMessageEntry =>
	userEntry(id, parentId, [{ type: "image", data, mimeType: "image/png" }]);

/** Writes the session, then loads it read-only while recording every blob hash read. */
async function loadRecordingReads(dir: TempDir, store: BlobStore, entries: FileEntry[]) {
	const file = path.join(dir.path(), "session.jsonl");
	await Bun.write(file, [header, ...entries].map(value => JSON.stringify(value)).join("\n"));
	const get = store.get.bind(store);
	const reads: string[] = [];
	spyOn(BlobStore.prototype, "get").mockImplementation(async hash => {
		reads.push(hash);
		return get(hash);
	});
	return { messages: await loadSessionMessagesReadOnly(file), reads };
}

afterEach(() => {
	mock.restore();
});

describe("read-only session blob hydration", () => {
	it("reads only retained branch images after a clear boundary and preserves URL and missing-blob fallbacks", async () => {
		using dir = TempDir.createSync("@read-only-hydration-");
		const store = new BlobStore(path.join(dir.path(), "blobs"));
		const discarded = await store.put(Buffer.from("discarded"));
		const retained = await store.put(Buffer.from("retained"));
		const dataUrl = "data:image/png;base64,aW1hZ2U=";
		const url = await store.put(Buffer.from(dataUrl));
		const missing = `blob:sha256:${"0".repeat(64)}`;
		const visible = imageEntry("visible", "reset", retained.ref);
		if (visible.message.role !== "user") throw new Error("Expected user fixture");
		visible.message.providerPayload = {
			type: "openaiResponsesHistory",
			provider: "openai",
			items: [{ type: "message", role: "user", content: [{ type: "input_image", image_url: url.ref }] }],
		};
		const { messages, reads } = await loadRecordingReads(dir, store, [
			imageEntry("old", null, discarded.ref),
			{ type: "reset_boundary", id: "reset", parentId: "old", timestamp },
			imageEntry("sibling", "reset", discarded.ref),
			visible,
			imageEntry("missing", "visible", missing),
		]);
		expect(reads.toSorted()).toEqual([retained.hash, url.hash, "0".repeat(64)].toSorted());
		expect(messages).toMatchObject([
			{
				content: [{ type: "image", data: Buffer.from("retained").toString("base64") }],
				providerPayload: { items: [{ content: [{ image_url: dataUrl }] }] },
			},
			{ content: [{ type: "image", data: missing }] },
		]);
		expect(messages).toHaveLength(2);
	});

	it.each([
		{
			name: "archived snapcompact frames",
			preserveData: (ref: string) => ({
				[snapcompact.PRESERVE_KEY]: {
					frames: [{ data: ref, mimeType: "image/png", cols: 1, rows: 1, chars: 1 }],
					totalChars: 1,
					truncatedChars: 0,
					text: "archived source",
				},
			}),
		},
		{
			name: "a remote-compaction replacement history",
			preserveData: (ref: string) => ({
				openaiRemoteCompaction: {
					provider: "openai-codex",
					replacementHistory: [
						{ type: "message", role: "user", content: [{ type: "input_image", image_url: ref }] },
						{ type: "image_generation_call", id: "ig_1", result: ref },
					],
				},
			}),
		},
	])("does not read compacted-away images or images hidden in $name", async ({ preserveData }) => {
		using dir = TempDir.createSync("@read-only-compaction-");
		const store = new BlobStore(path.join(dir.path(), "blobs"));
		const { ref } = await store.put(Buffer.from("data:image/png;base64,aGlkZGVu"));
		const { messages, reads } = await loadRecordingReads(dir, store, [
			imageEntry("old", null, ref),
			userEntry("keep", "old", "keep"),
			{
				type: "compaction",
				id: "compact",
				parentId: "keep",
				timestamp,
				firstKeptEntryId: "keep",
				summary: "summary",
				tokensBefore: 1000,
				preserveData: preserveData(ref),
			},
		]);
		expect(reads).toEqual([]);
		expect(messages).toMatchObject([
			{ role: "user", content: "keep" },
			{ role: "compactionSummary", summary: "summary" },
		]);
		expect(formatSessionHistoryMarkdown(messages)).toContain("[compaction] summary");
	});

	it("bounds simultaneous blob reads inside one large message", async () => {
		using dir = TempDir.createSync("@message-hydration-limit-");
		const store = new BlobStore(path.join(dir.path(), "blobs"));
		const blob = await store.put(Buffer.from("image"));
		const images = Array.from({ length: 48 }, () => ({
			type: "image" as const,
			data: blob.ref,
			mimeType: "image/png",
		}));
		const get = store.get.bind(store);
		let active = 0;
		let peak = 0;
		spyOn(store, "get").mockImplementation(async hash => {
			peak = Math.max(peak, ++active);
			try {
				return await get(hash);
			} finally {
				active--;
			}
		});
		await resolveBlobRefsInEntries([userEntry("message", null, images)], store);
		expect(peak).toBeLessThanOrEqual(8);
		expect(images.map(image => image.data)).toEqual(Array(48).fill(Buffer.from("image").toString("base64")));
	});
});
