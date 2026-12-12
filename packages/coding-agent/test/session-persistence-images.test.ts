import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AudioContent, ImageContent, TextContent, VideoDataContent } from "@oh-my-pi/pi-ai";
import { BlobStore, isBlobRef, lazyImageDataSync, parseBlobRef } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import type { CompactionEntry, SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { resolveBlobRefsInEntries } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import {
	forgetExternalizedBlobs,
	prepareEntryForPersistence,
} from "@oh-my-pi/pi-coding-agent/session/session-persistence";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { Archive } from "@oh-my-pi/snapcompact";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { assistantMsg } from "./utilities";

type Frame = Archive["frames"][number];
type Block = TextContent | ImageContent;

const MISSING_NOTICE = "archived image frame unavailable here";
const BUDGET = snapcompact.DEFAULT_FRAME_DATA_BYTES_BUDGET;
const root = TempDir.createSync("session-image-persistence-");
afterAll(() => root.removeSync());
let storeCount = 0;
const newStore = () => new BlobStore(path.join(root.path(), String(storeCount++)));

const png = (data: string): ImageContent => ({ type: "image", data, mimeType: "image/png" });
const b64 = (bytes: number, fill: number): string => Buffer.alloc(bytes, fill).toString("base64");
const frame = (data: string, chars = 100): Frame => ({ data, mimeType: "image/png", cols: 10, rows: 10, chars });
const textOf = (blocks: Block[]) => blocks.map(block => (block.type === "text" ? block.text : "")).join("");

function messageEntry(message: AgentMessage, id = "entry-1"): SessionMessageEntry {
	return { type: "message", id, parentId: null, timestamp: new Date(0).toISOString(), message };
}

/** Every image payload a message carries: content images, tool detail images, Responses image results. */
function imagePayloads({ message }: SessionMessageEntry): unknown[] {
	const content = "content" in message && Array.isArray(message.content) ? (message.content as Block[]) : [];
	const details = message.role === "toolResult" ? (message.details as { images?: Block[] } | undefined)?.images : [];
	const payload = message.role === "assistant" ? message.providerPayload : undefined;
	const items = payload?.type === "openaiResponsesHistory" ? payload.items : [];
	const images = [...content, ...(details ?? [])].flatMap(block => (block.type === "text" ? [] : [block.data]));
	return [...images, ...items.map(item => item.result)];
}

function compaction(archive: Archive): CompactionEntry {
	return {
		type: "compaction",
		id: "compaction-1",
		parentId: null,
		timestamp: new Date(0).toISOString(),
		summary: "summary",
		firstKeptEntryId: "entry-1",
		tokensBefore: 5000,
		preserveData: { [snapcompact.PRESERVE_KEY]: archive },
	};
}

const toolResult = (content: Block[], details?: unknown) =>
	messageEntry({
		role: "toolResult",
		toolCallId: "tc1",
		toolName: "t",
		content,
		details,
		isError: false,
		timestamp: 0,
	});

describe("session image persistence", () => {
	it("externalizes tool and native Responses images, resolving only entries that hold blob refs", async () => {
		const store = newStore();
		const [contentData, untypedData, typedData, nativeData] = [1, 2, 3, 4].map(fill => b64(1500, fill));
		const tool = toolResult([{ type: "text", text: "generated" }, png(contentData)], {
			images: [{ data: untypedData, mimeType: "image/png" }, png(typedData)],
		});
		const native = messageEntry({
			...assistantMsg(""),
			content: [png(nativeData)],
			api: "openai-responses",
			provider: "openai",
			model: "gpt-image-test",
			providerPayload: {
				type: "openaiResponsesHistory",
				provider: "openai",
				items: [{ type: "image_generation_call", id: "ig_1", status: "completed", result: nativeData }],
			},
		});
		const persisted = [tool, native].map(entry => prepareEntryForPersistence(entry, store) as SessionMessageEntry);
		expect(persisted.flatMap(imagePayloads).map(ref => isBlobRef(String(ref)))).toEqual(Array(5).fill(true));

		const get = store.get.bind(store);
		const gets: string[] = [];
		store.get = async (hash: string) => {
			gets.push(hash);
			return get(hash);
		};
		const plain = [0, 1, 2].map(i =>
			messageEntry({ role: "user", content: [{ type: "text", text: `plain ${i}` }], timestamp: 0 }, `text-${i}`),
		);
		const loaded: SessionMessageEntry[] = [...plain, ...persisted.map(entry => structuredClone(entry))];
		await resolveBlobRefsInEntries(loaded, store);

		// Only blob refs reach the async resolver; the plain text entries never do.
		expect(gets).toHaveLength(4);
		expect(loaded.slice(-2).flatMap(imagePayloads)).toEqual([
			contentData,
			untypedData,
			typedData,
			nativeData,
			nativeData,
		]);
	});

	it("re-externalizes an image mutated in place, into each blob store, and after a forgotten write", () => {
		const [first, second] = [newStore(), newStore()];
		const image = png(b64(1500, 5));
		const entry = toolResult([image]);
		const persistedRef = (store: BlobStore) =>
			String(imagePayloads(prepareEntryForPersistence(entry, store) as SessionMessageEntry)[0]);

		const ref = persistedRef(first);
		const hash = parseBlobRef(ref) ?? "";
		expect(persistedRef(first)).toBe(ref);
		expect(persistedRef(second)).toBe(ref);
		expect(second.getSync(hash)?.toString("base64")).toBe(image.data);

		fs.rmSync(path.join(first.dir, hash));
		forgetExternalizedBlobs(first);
		expect(persistedRef(first)).toBe(ref);
		expect(first.getSync(hash)?.toString("base64")).toBe(image.data);

		image.data = b64(1500, 6);
		const mutatedRef = persistedRef(first);
		expect(mutatedRef).not.toBe(ref);
		expect(first.getSync(parseBlobRef(mutatedRef) ?? "")?.toString("base64")).toBe(image.data);
	});
});

describe("snapcompact frame persistence", () => {
	it("externalizes oversized frame base64 to the blob store instead of truncating it", async () => {
		const store = newStore();
		// ~533k base64 chars: past the 500k persist cap that used to truncate frames.
		const frameData = b64(400_000, 7);
		expect(frameData.length).toBeGreaterThan(500_000);
		const entry = compaction({ frames: [frame(frameData, 5000)], totalChars: 5000, truncatedChars: 0, text: "src" });

		const persisted = prepareEntryForPersistence(entry, store) as CompactionEntry;
		expect(isBlobRef(snapcompact.getPreservedArchive(persisted.preserveData)!.frames[0]!.data)).toBe(true);
		const loaded = [structuredClone(persisted)];
		await resolveBlobRefsInEntries(loaded, store);

		const loadedArchive = snapcompact.getPreservedArchive(loaded[0]!.preserveData)!;
		const images = (resolveFrameData?: snapcompact.HistoryBlockOptions["resolveFrameData"]) =>
			snapcompact
				.historyBlocks(loadedArchive, { maxFrameDataBytes: BUDGET, resolveFrameData })
				.flatMap(block => (block.type === "text" ? [] : [block.data]));
		expect(images(data => lazyImageDataSync(store, data))).toEqual([frameData]);
		// Without a resolver a reference must never leave as image data.
		expect(images()).toEqual([]);
	});

	it("keeps archive source text whole while externalizing frames of both views", () => {
		const frameData = b64(4_000, 7);
		const text = "kept archive source ".repeat(30_000);
		const view: Archive = { frames: [frame(frameData)], totalChars: text.length, truncatedChars: 0, text };
		const archive: Archive = {
			...view,
			textTail: text,
			withoutThinking: { summary: "summary", archive: { ...view, frames: [frame(frameData)] } },
		};

		const persisted = prepareEntryForPersistence(compaction(archive), newStore()) as CompactionEntry;
		const stored = snapcompact.getPreservedArchive(persisted.preserveData)!;
		const withoutThinking = stored.withoutThinking!.archive;
		expect([stored.text, stored.textTail, withoutThinking.text]).toEqual([text, text, text]);
		expect([stored.frames[0]!.data, withoutThinking.frames[0]!.data].map(isBlobRef)).toEqual([true, true]);
		expect(archive.frames[0]!.data).toBe(frameData);
	});

	it("marks a malformed or missing frame blob in place instead of claiming a budget omission", () => {
		const store = newStore();
		const archive: Archive = { frames: [frame("blob:sha256:not-a-hash")], totalChars: 100, truncatedChars: 0 };

		const blocks = snapcompact.historyBlocks(archive, { resolveFrameData: data => lazyImageDataSync(store, data) });

		expect(blocks.filter(block => block.type === "image")).toHaveLength(0);
		expect(textOf(blocks)).toContain(MISSING_NOTICE);
		// The budget notice claims the OLDEST frames were dropped; a missing payload must not borrow it.
		expect(textOf(blocks)).not.toContain("snapcompact image middle omitted");
	});

	it("keeps unavailable and budget gaps in frame chronology", () => {
		const missing = "blob:sha256:missing";
		const available = b64(40, 3);
		const omitted = b64(80, 2);
		const resolveFrameData = (data: string) =>
			data === missing ? undefined : { bytes: data.length, read: () => data };
		const history = (frames: Frame[], maxFrameDataBytes?: number) =>
			snapcompact.historyBlocks(
				{ frames, totalChars: 100, truncatedChars: 0 },
				{ maxFrameDataBytes, resolveFrameData },
			);
		const shape = (blocks: Block[]) =>
			blocks.map(block => {
				if (block.type === "image") return "image";
				return block.text.includes(MISSING_NOTICE) ? "unavailable" : "budget";
			});

		// A gap for a newer missing frame follows the older surviving image.
		expect(shape(history([frame(available), frame(missing)]))).toEqual(["image", "unavailable"]);

		const blocks = history([frame(missing), frame(omitted), frame(omitted), frame(available)], available.length);
		expect(shape(blocks)).toEqual(["unavailable", "budget", "image"]);
		expect(textOf([blocks[1]!])).toContain("2 archived image frames");
	});

	it("recovers frames corrupted by older persistence versions as retained source text", async () => {
		const text = "complete normalized archived source";
		const corrupted = `${b64(400_000, 7).slice(0, 499_953)}\n\n[Session persistence truncated large content]`;
		const entry = compaction({ frames: [frame(corrupted, 5000)], totalChars: 5000, truncatedChars: 0, text });

		await resolveBlobRefsInEntries([entry], newStore());
		const recovered = snapcompact.getPreservedArchive(entry.preserveData)!;
		const blocks = snapcompact.historyBlocks(recovered, { maxFrameDataBytes: BUDGET });
		expect(blocks).toEqual([{ type: "text", text }]);
	});

	it("externalizes and rehydrates AudioContent and VideoDataContent above MAX_PERSIST_CHARS without truncation", async () => {
		const store = newStore();
		const audioData = b64(400_000, 3);
		const videoData = b64(400_000, 9);
		expect(audioData.length).toBeGreaterThan(500_000);
		const audio: AudioContent = { type: "audio", data: audioData, mimeType: "audio/mpeg", durationSeconds: 12 };
		const video: VideoDataContent = {
			type: "video_data",
			data: videoData,
			mimeType: "video/mp4",
			durationSeconds: 8,
		};
		const userEntry = messageEntry(
			{ role: "user", content: [{ type: "text", text: "check" }, audio, video], timestamp: 0 },
			"user-av",
		);
		const persisted = JSON.parse(JSON.stringify(prepareEntryForPersistence(userEntry, store)));
		expect(isBlobRef(persisted.message.content[1].data)).toBe(true);
		expect(isBlobRef(persisted.message.content[2].data)).toBe(true);
		await resolveBlobRefsInEntries([persisted], store);
		expect(persisted.message.content[1]).toEqual(audio);
		expect(persisted.message.content[2]).toEqual(video);
	});

	it("externalizes a video's contact sheet and brings it back, also when its bytes already are a blob", async () => {
		const store = newStore();
		const video: VideoDataContent = {
			type: "video_data",
			data: b64(400_000, 9),
			mimeType: "video/mp4",
			preview: png(b64(400_000, 4)),
		};
		const entryWith = (block: VideoDataContent) =>
			messageEntry(
				{ role: "user", content: [{ type: "text", text: "check" }, block], timestamp: 0 },
				"user-preview",
			);
		const persist = (block: VideoDataContent) =>
			JSON.parse(JSON.stringify(prepareEntryForPersistence(entryWith(block), store)));
		const persisted = persist(video);
		const again = persist({ ...video, data: persisted.message.content[1].data });
		for (const entry of [persisted, again]) {
			expect(isBlobRef(entry.message.content[1].data)).toBe(true);
			expect(isBlobRef(entry.message.content[1].preview.data)).toBe(true);
			await resolveBlobRefsInEntries([entry], store);
			expect(entry.message.content[1]).toEqual(video);
		}
	});

	it("externalizes and rehydrates fileMention AudioContent under files[]", async () => {
		const store = newStore();
		const audioData = b64(400_000, 5);
		const audio: AudioContent = { type: "audio", data: audioData, mimeType: "audio/mpeg", durationSeconds: 12 };
		const mentionEntry = messageEntry(
			{
				role: "fileMention",
				files: [{ path: "voice.mp3", content: "Audio clip", audio }],
				timestamp: 0,
			} as unknown as AgentMessage,
			"mention-audio",
		);
		const persisted = JSON.parse(JSON.stringify(prepareEntryForPersistence(mentionEntry, store)));
		expect(isBlobRef(persisted.message.files[0].audio.data)).toBe(true);
		await resolveBlobRefsInEntries([persisted], store);
		expect(persisted.message.files[0].audio).toEqual(audio);
	});
});
