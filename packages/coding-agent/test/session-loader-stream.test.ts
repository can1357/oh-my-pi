import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import type { FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import * as sessionLoader from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { MemorySessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";

// Parity contract for the ≥8MiB streaming loader: it must produce the SAME entries + titleSlot as
// parseSessionContent on identical content. loadEntriesFromFileStream works on any file size (8MiB is only
// the routing decision in loadEntriesFromFile), so small fixtures exercise the full code path.

const ISO = "2026-06-29T12:00:00.000Z";
const HEADER = { type: "session", version: 3, id: "s1", timestamp: ISO, cwd: "/tmp" };
const HEADER_LINE = JSON.stringify(HEADER);
const slot = (title: string) => serializeTitleSlot({ title, source: "user", updatedAt: ISO });
const msg = (id: string, parentId: string, text: string) =>
	JSON.stringify({
		type: "message",
		id,
		parentId,
		timestamp: ISO,
		message: { role: "user", content: [{ type: "text", text }], timestamp: 0 },
	});
const ids = (entries: FileEntry[]) => entries.map(entry => entry.id);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sess-loader-test-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
let fileIndex = 0;
function writeTemp(content: string): string {
	const file = path.join(dir, `session-${fileIndex++}.jsonl`);
	fs.writeFileSync(file, content);
	return file;
}

async function visit(content: string, options?: sessionLoader.VisitEntriesFromFileStreamOptions) {
	const visited: FileEntry[] = [];
	let malformed = 0;
	const titleSlot = await sessionLoader.visitEntriesFromFileStream(
		writeTemp(content),
		entry => void visited.push(entry),
		{
			...options,
			onMalformedRecord: () => {
				malformed++;
			},
		},
	);
	return { visited, malformed, titleSlot };
}

const multibyte = "✓ checkmark, 🚀 emoji, こんにちは unicode ✓ ".repeat(20);
function multibyteJournal(): string {
	const lines = [HEADER_LINE];
	for (let i = 1; i <= 3_000; i++) lines.push(msg(`m${i}`, i === 1 ? "s1" : `m${i - 1}`, multibyte));
	return lines.join("\n");
}

describe("loadEntriesFromFileStream (Bun.JSONL parity)", () => {
	it.each([
		// title slot | header | valid | blank | malformed | valid, no trailing newline
		[
			"title slot + valid + malformed + blank lines",
			[slot("Hello world"), HEADER_LINE, msg("m1", "s1", "first"), "", "{ not json", msg("m2", "m1", "second")].join(
				"\n",
			),
			["s1", "m1", "m2"],
			1,
		],
		[
			"no title slot",
			[HEADER_LINE, msg("m1", "s1", "first"), "", msg("m2", "m1", "second")].join("\n"),
			["s1", "m1", "m2"],
			0,
		],
		[
			"an unfinished value across embedded newlines",
			`${HEADER_LINE}\n{\n"type":"message","id":"multiline","parentId":"s1","timestamp":"${ISO}","message":{"role":"user","content":"continued","timestamp":0}}`,
			["s1", "multiline"],
			0,
		],
		[
			"an unfinished malformed record across chunks before a valid trailing record",
			`${HEADER_LINE}\n{${" ".repeat(2 * 1024 * 1024)}\n${msg("tail", "s1", "x".repeat(128 * 1024))}\n`,
			["s1", "tail"],
			1,
		],
		// parseChunk reports "incomplete" rather than a syntax error; the fragment must still be counted.
		["a truncated header-only file", HEADER_LINE.slice(0, 30), [], 1],
		[
			"an unterminated truncated tail record",
			`${HEADER_LINE}\n${msg("tail", "s1", "cut short").slice(0, 40)}`,
			["s1"],
			1,
		],
	])("matches parseSessionContent on %s", async (_name, content, expectedIds, malformed) => {
		const stream = await sessionLoader.loadEntriesFromFileStream(writeTemp(content));
		expect(stream).toEqual(sessionLoader.parseSessionContent(content));
		expect(ids(stream.entries)).toEqual(expectedIds);
		expect(stream.malformedRecords).toBe(malformed);
	});

	it("matches parseSessionContent on multibyte UTF-8 spanning many stream chunks", async () => {
		// Regression: decoding per chunk split multibyte sequences into U+FFFD.
		const content = multibyteJournal();
		const stream = await sessionLoader.loadEntriesFromFileStream(writeTemp(content));
		expect(stream).toEqual(sessionLoader.parseSessionContent(content));
		expect(JSON.stringify(stream.entries)).not.toContain("\uFFFD");
	});

	it("preserves a large multibyte record and its signature around malformed records", async () => {
		const largeMessage: FileEntry = {
			type: "message",
			id: "large",
			parentId: "s1",
			timestamp: ISO,
			message: {
				role: "user",
				content: [{ type: "text", text: "✓🚀こんにちは".repeat(256 * 1024), textSignature: "signed" }],
				timestamp: 0,
			},
		};
		const content = [
			HEADER_LINE,
			JSON.stringify(largeMessage),
			`{ malformed ${"x".repeat(256 * 1024)}`,
			msg("tail", "large", "t"),
		].join("\n");
		const loaded = await sessionLoader.loadEntriesFromFileStream(writeTemp(content));
		expect(ids(loaded.entries)).toEqual(["s1", "large", "tail"]);
		expect(loaded.entries[1]).toEqual(largeMessage);
		expect(loaded.malformedRecords).toBe(1);
	});

	it("returns empty for a missing file (ENOENT)", async () => {
		const stream = await sessionLoader.loadEntriesFromFileStream(path.join(dir, "does-not-exist.jsonl"));
		expect(stream).toMatchObject({ entries: [], titleSlot: undefined, malformedRecords: 0 });
	});
});

describe("visitEntriesFromFileStream", () => {
	it("visits each entry once, skipping a chunk-spanning malformed line and folding the title slot into the header", async () => {
		const content = [
			slot("Visitor"),
			HEADER_LINE,
			msg("m1", "s1", "first"),
			`{ not json ${"x".repeat(2 * 1024 * 1024)}`,
			msg("m2", "m1", "second"),
		].join("\n");
		const { visited, malformed, titleSlot } = await visit(content);
		expect(titleSlot?.title).toBe("Visitor");
		expect(ids(visited)).toEqual(["s1", "m1", "m2"]);
		expect(visited[0]).toMatchObject({ title: "Visitor", titleSource: "user" });
		expect(malformed).toBe(1);
	});

	it("leaves records appended while visiting for the next load", async () => {
		const file = writeTemp(`${HEADER_LINE}\n${msg("m1", "s1", "first")}\n`);
		const visited: FileEntry[] = [];
		await sessionLoader.visitEntriesFromFileStream(file, entry => {
			visited.push(entry);
			if (entry.id === "m1") fs.appendFileSync(file, `${msg("m2", "m1", "appended")}\n`);
		});
		expect(ids(visited)).toEqual(["s1", "m1"]);
	});

	it("bounds visitor scans by physical records, including malformed lines", async () => {
		const content = [HEADER_LINE, "{ bad one", "{ bad two", "{ bad three", msg("after-bad", "s1", "x")].join("\n");
		expect(ids((await visit(content, { maxRecords: 2 })).visited)).toEqual(["s1"]);
	});

	it.each([
		["an incomplete large record", msg("large", "s1", "🚀".repeat(256 * 1024)), 256 * 1024 + 1],
		["an incomplete small record", msg("tail", "s1", "cut short"), 40],
	])("counts %s left by the byte limit without visiting the tail", async (_name, record, cut) => {
		const prefix = `${HEADER_LINE}\n`;
		const { visited, malformed } = await visit(`${prefix}${record}\n${msg("tail2", "s1", "outside")}`, {
			maxBytes: Buffer.byteLength(prefix) + cut,
		});
		expect(ids(visited)).toEqual(["s1"]);
		expect(malformed).toBe(1);
	});

	it("ends at a byte limit well inside the file when no record completes before it", async () => {
		const file = writeTemp(`{\n  "results": [\n${'    "row",\n'.repeat(160_000)}    "end"\n  ]\n}\n`);
		let bytesRead = 0;
		await sessionLoader.visitEntriesFromFileStream(file, () => {}, {
			maxBytes: 1024 * 1024,
			onBytesConsumed: bytes => {
				bytesRead += bytes;
			},
		});
		expect(bytesRead).toBe(1024 * 1024);
		expect(await sessionLoader.readSessionHeaderId(file)).toBeUndefined();
	});

	it("propagates ENOENT errors thrown by the visitor", async () => {
		const failure = Object.assign(new Error("visitor failed"), { code: "ENOENT" });
		const run = sessionLoader.visitEntriesFromFileStream(writeTemp(`${HEADER_LINE}\n`), () => {
			throw failure;
		});
		await expect(run).rejects.toBe(failure);
	});

	it("stops after the first read of a delimiter-free file when the record cap is zero", async () => {
		// The delimiter-free fast path skips the parser, so the cap must be enforced before buffering.
		const content = `{"type":"session","version":3,"id":"s1","timestamp":"${ISO}","cwd":"/tmp","pad":"${"z".repeat(4 * 1024 * 1024)}"}`;
		let reads = 0;
		let bytesRead = 0;
		const visited: FileEntry[] = [];
		await sessionLoader.visitEntriesFromFileStream(writeTemp(content), entry => void visited.push(entry), {
			maxRecords: 0,
			onBytesConsumed: bytes => {
				reads++;
				bytesRead += bytes;
			},
		});
		expect(visited).toEqual([]);
		expect(reads).toBe(1);
		expect(bytesRead).toBeLessThan(Buffer.byteLength(content));
	});

	it("pulls no further chunk once the visitor stops", async () => {
		// A storage iterator is strictly pull-driven, without platform stream read-ahead.
		const lines = [HEADER_LINE, msg("m1", "s1", "one"), msg("m2", "m1", "two")].map(line => Buffer.from(`${line}\n`));
		let pulls = 0;
		const storage: SessionStorage = new MemorySessionStorage();
		storage.readChunks = async function* () {
			for (const line of lines) {
				pulls++;
				yield line;
			}
		};
		const visited: string[] = [];
		await sessionLoader.visitEntriesFromFileStream(
			path.join(dir, "chunk-only.jsonl"),
			entry => {
				visited.push(entry.id);
				return false;
			},
			{ storage },
		);
		expect(visited).toEqual(["s1"]);
		expect(pulls).toBe(1);
	});

	it("reads a configured storage's chunks instead of its text or a nonexistent local file", async () => {
		const file = path.join(dir, "stored-chunks.jsonl");
		const content = `${slot("Chunk title")}${HEADER_LINE}\n${msg("m1", "s1", "café 🚀")}\n{ bad\n`;
		const bytes = Buffer.from(content);
		const storage: SessionStorage = new MemorySessionStorage();
		storage.readChunks = async function* () {
			// Split the emoji's bytes as well as the title slot.
			const split = bytes.indexOf("🚀") + 1;
			yield bytes.subarray(0, 100);
			yield bytes.subarray(100, split);
			yield bytes.subarray(split);
		};
		storage.readText = async () => {
			throw new Error("This storage only supports chunked reads");
		};

		const loaded = await sessionLoader.loadEntriesFromFileStream(file, { storage });
		expect(loaded).toEqual(sessionLoader.parseSessionContent(content));
		expect(ids(loaded.entries)).toEqual(["s1", "m1"]);
		expect(loaded.entries[0]).toMatchObject({ title: "Chunk title", titleSource: "user" });
		expect(loaded.malformedRecords).toBe(1);
	});

	it("reads a configured storage's text when it has no chunks or local file", async () => {
		const file = path.join(dir, "stored-text.jsonl");
		const content = `${slot("Text title")}${HEADER_LINE}\n${msg("m1", "s1", "text fallback")}\n{ bad\n`;
		const storage = new MemorySessionStorage();
		storage.writeTextSync(file, content);

		const loaded = await sessionLoader.loadEntriesFromFileStream(file, { storage });
		expect(loaded).toEqual(sessionLoader.parseSessionContent(content));
		expect(ids(loaded.entries)).toEqual(["s1", "m1"]);
		expect(loaded.entries[0]).toMatchObject({ title: "Text title", titleSource: "user" });
		expect(loaded.malformedRecords).toBe(1);
	});

	it("leaves appended records outside an opened multi-chunk snapshot", async () => {
		const content = [
			HEADER_LINE,
			msg("large", "s1", "x".repeat(2 * 1024 * 1024)),
			msg("tail", "large", "last at open"),
			"",
		].join("\n");
		const file = writeTemp(content);
		const visited: FileEntry[] = [];
		const reads: number[] = [];
		await sessionLoader.visitEntriesFromFileStream(
			file,
			entry => {
				visited.push(entry);
				if (entry.id === "s1") fs.appendFileSync(file, `${msg("appended", "tail", "next load")}\n`);
			},
			{ onBytesConsumed: bytes => void reads.push(bytes) },
		);

		expect(ids(visited)).toEqual(["s1", "large", "tail"]);
		expect(reads.length).toBeGreaterThan(1);
		expect(reads.reduce((total, bytes) => total + bytes, 0)).toBe(Buffer.byteLength(content));
		expect(ids((await sessionLoader.loadEntriesFromFileStream(file)).entries)).toEqual([
			"s1",
			"large",
			"tail",
			"appended",
		]);
	});

	it("grows no-storage reads from 64 KiB to 1 MiB without reading past the byte budget", async () => {
		const expectedReads = [64, 128, 256, 512, 1024, 1024].map(kib => kib * 1024);
		expectedReads.push(7);
		const maxBytes = expectedReads.reduce((total, bytes) => total + bytes, 0);
		const reads: number[] = [];
		const { visited, malformed } = await visit(
			`${HEADER_LINE}\n${msg("large", "s1", "x".repeat(4 * 1024 * 1024))}\n`,
			{ maxBytes, onBytesConsumed: bytes => void reads.push(bytes) },
		);

		expect(reads).toEqual(expectedReads);
		expect(ids(visited)).toEqual(["s1"]);
		expect(malformed).toBe(1);
	});

	it.each([
		["at a record boundary", `${HEADER_LINE}\n`, ["s1"], 0],
		["inside a delimiter-free record", '{"type":"session","id":"cut', [], 1],
	] as const)("stops pulling storage chunks at the byte limit %s", async (_name, prefix, expectedIds, malformed) => {
		const storage: SessionStorage = new MemorySessionStorage();
		let pulls = 0;
		storage.readChunks = async function* () {
			pulls++;
			yield Buffer.from(`${prefix}${msg("outside", "s1", "not in the prefix")}\n`);
			pulls++;
			yield Buffer.from(`${msg("later", "outside", "not pulled")}\n`);
		};
		const visited: FileEntry[] = [];
		let malformedRecords = 0;
		let bytesConsumed = 0;
		await sessionLoader.visitEntriesFromFileStream(
			path.join(dir, "bounded-storage.jsonl"),
			entry => void visited.push(entry),
			{
				storage,
				maxBytes: Buffer.byteLength(prefix),
				onMalformedRecord: () => malformedRecords++,
				onBytesConsumed: bytes => {
					bytesConsumed += bytes;
				},
			},
		);

		expect(ids(visited)).toEqual([...expectedIds]);
		expect(malformedRecords).toBe(malformed);
		expect(bytesConsumed).toBe(Buffer.byteLength(prefix));
		expect(pulls).toBe(1);
	});

	it("lets a queued macrotask stop the scan before the next entry", async () => {
		const file = path.join(dir, "interruptible-storage.jsonl");
		const storage = new MemorySessionStorage();
		storage.writeTextSync(file, `${HEADER_LINE}\n${msg("m1", "s1", "one")}\n${msg("m2", "m1", "two")}\n`);
		let keepGoing = true;
		let stop: Promise<void> | undefined;
		const visited: FileEntry[] = [];
		await sessionLoader.visitEntriesFromFileStream(
			file,
			entry => {
				visited.push(entry);
				if (entry.id === "s1") {
					stop = setImmediate().then(() => {
						keepGoing = false;
					});
				}
			},
			{ storage, yieldEveryEntries: 1, yieldEveryBytes: 0, shouldContinue: () => keepGoing },
		);
		await stop;

		expect(ids(visited)).toEqual(["s1"]);
	});
});

describe("visitEntriesFromFile", () => {
	it("visits a large journal before reading its tail", async () => {
		const largeText = "x".repeat(1024 * 1024);
		const lines = [slot("Visitor"), JSON.stringify({ ...HEADER, title: "stale", titleSource: "generated" })];
		for (let i = 1; i <= 9; i++) lines.push(msg(`m${i}`, i === 1 ? "s1" : `m${i - 1}`, largeText));
		const file = writeTemp(`${lines.join("\n")}\n`);
		expect(fs.statSync(file).size).toBeGreaterThan(8 * 1024 * 1024);

		let visited = 0;
		let header: FileEntry | undefined;
		await sessionLoader.visitEntriesFromFile(file, entry => {
			if (entry.type === "session") header = entry;
			if (++visited === 1) fs.truncateSync(file, 0);
		});

		// A collecting load reads the tail before the first callback and would still visit every entry.
		expect(visited).toBeLessThan(10);
		expect(header).toMatchObject({ title: "Visitor", titleSource: "user" });
	});
});

describe("readSessionHeaderId", () => {
	const wideCwd = `/${"d".repeat(40 * 1024)}`;
	const trailing = `${msg("m1", "s1", "x".repeat(64 * 1024))}\n`;
	it.each([
		[
			"after a title slot and past the first read window",
			`${slot("Wide")}\n${JSON.stringify({ ...HEADER, cwd: wideCwd })}\n${trailing}`,
		],
		["with no trailing newline", HEADER_LINE],
		// Braces and escaped quotes inside a string value must not end the header early.
		["of a pretty-printed header", `${JSON.stringify({ ...HEADER, cwd: '/a}b"{' }, null, 2)}\n${trailing}`],
		[
			"of a pretty-printed header past the first read window",
			`${JSON.stringify({ ...HEADER, cwd: wideCwd }, null, 2)}\n${trailing}`,
		],
	])("reads the session id %s", async (_name, content) => {
		expect(await sessionLoader.readSessionHeaderId(writeTemp(content))).toBe("s1");
	});
});
