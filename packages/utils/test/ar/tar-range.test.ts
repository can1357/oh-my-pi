import { describe, expect, test } from "bun:test";
import { ArchiveError } from "../../src/ar/error";
import { DEFAULT_ARCHIVE_LIMITS } from "../../src/ar/limits";
import { openArchive } from "../../src/ar/open";
import { ArchiveReader } from "../../src/ar/reader";
import { type ByteSource, readByteSourceChunks, STREAM_CHUNK_SIZE } from "../../src/ar/source";
import { encodeTar, readTar } from "../../src/ar/tar";
import { countingSource, expectLimitFailures, indexWith } from "../helpers/uutils1-archive";
import { arFixture as fixture } from "./fixtures";

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
/** Forces the ranged (non-buffered) path. */
const RANGED = { maxInMemorySize: 512 };
const failingSource = (size: number, onRead = () => {}): ByteSource => ({
	size,
	async read() {
		onRead();
		throw new Error("source unavailable");
	},
});

describe("plain tar range reads", () => {
	test("lists past the in-memory ceiling without reading unrelated payloads", async () => {
		const bytes = await encodeTar([
			["large.bin", new Uint8Array(8192)],
			["identity.json", new TextEncoder().encode('{"ok":true}')],
		]);
		const source = countingSource(bytes);
		const entries = await readTar(source, { limits: { ...DEFAULT_ARCHIVE_LIMITS, maxInMemorySize: 1024 } });
		const archive = new ArchiveReader("tar", entries, { ...DEFAULT_ARCHIVE_LIMITS, maxMemberSize: 4096 });
		expect(archive.listDirectory("").map(entry => [entry.name, entry.size])).toEqual([
			["identity.json", 11],
			["large.bin", 8192],
		]);
		expect(source.reads).toEqual([
			[0, 512],
			[8704, 9216],
			[9728, 10240],
		]);
		expect(decode((await archive.readFile("identity.json")).bytes)).toBe('{"ok":true}');
		expect(source.reads.at(-1)).toEqual([9216, 9227]);
		const beforeOversizedRead = source.reads.length;
		await expect(archive.readFile("large.bin")).rejects.toThrow("too large to extract");
		expect(source.reads.length).toBe(beforeOversizedRead);
	});

	test("refuses an oversized member through readFileChunks as over maxMemberSize, before reading it", async () => {
		const source = countingSource(await encodeTar([["large.bin", new Uint8Array(8192)]]));
		const archive = await openArchive({ source, format: "tar" }, { limits: { maxMemberSize: 4096 } });
		source.reads.length = 0;
		// Plain tar reads the member 1 MiB at a time, so memory is not what refuses it.
		await expect(archive.readFileChunks("large.bin").next()).rejects.toThrow(
			/^Archive member 'large\.bin' exceeds the member size limit \(8\.0KB > 4\.0KB\)$/,
		);
		// `readFile` holds the member whole, so its refusal still says so.
		await expect(archive.readFile("large.bin")).rejects.toThrow(
			/^Archive member 'large\.bin' is too large to extract in memory \(8\.0KB > 4\.0KB limit\)$/,
		);
		expect(source.reads).toEqual([]);
	});

	test("opens a plain tar above a lowered in-memory limit through the public API", async () => {
		const bytes = await encodeTar([
			["first.txt", new TextEncoder().encode("first")],
			["fill.bin", new Uint8Array(6000)],
			["last.txt", new TextEncoder().encode("last")],
		]);
		const archive = await openArchive({ bytes, format: "tar" }, { limits: { maxInMemorySize: 1024 } });
		expect(decode((await archive.readFile("last.txt")).bytes)).toBe("last");
		expect(decode((await archive.readFile("first.txt")).bytes)).toBe("first");
	});

	test.each([
		["tar-pax-long.tar", undefined, "pax long path\n"],
		["tar-gnu-longlink.tar", undefined, "gnu long link payload\n"],
		["tar-gnu-long-links.tar", "pkg/current", "long target\n"],
		["tar-links.tar", "pkg/hard.txt", "shared content\n"],
		["tar-sparse-oldgnu.tar", "after.txt", "after sparse\n"],
	])(
		"preserves PAX and GNU names, links, and sparse metadata of %s with ranged indexing",
		async (name, member, expected) => {
			const archive = await openArchive({ bytes: await fixture(name), format: "tar" }, { limits: RANGED });
			const memberPath =
				member ??
				[...archive.indexEntries()].find(
					entry => entry.path.endsWith("payload.txt") && !entry.path.endsWith("/._payload.txt"),
				)!.path;
			expect(decode((await archive.readFile(memberPath)).bytes)).toBe(expected);
			if (name === "tar-sparse-oldgnu.tar") {
				await expect(archive.readFile("data/sparse.bin")).rejects.toThrow("sparse file");
				await expect(archive.readFileChunks("data/sparse.bin").next()).rejects.toThrow("sparse file");
			}
		},
	);

	test("rejects truncated headers, payloads, and short selected-member reads", async () => {
		const bytes = await fixture("tar-ustar.tar");
		await expect(indexWith(readTar, bytes.subarray(0, 100), RANGED)).rejects.toBeInstanceOf(ArchiveError);
		await expect(indexWith(readTar, "tar-truncated.tar", RANGED)).rejects.toThrow("truncated");
		let shortReads = false;
		const entries = await readTar(
			{
				size: bytes.byteLength,
				async read(start, end) {
					return bytes.subarray(start, shortReads ? end - 1 : end);
				},
			},
			{ limits: { ...DEFAULT_ARCHIVE_LIMITS, ...RANGED } },
		);
		shortReads = true;
		await expect(new ArchiveReader("tar", entries).readFile("hello.txt")).rejects.toThrow("truncated");
	});

	test("rejects a short member range before yielding it, even if the next range would be long", async () => {
		const bytes = await encodeTar([["data.bin", new Uint8Array(STREAM_CHUNK_SIZE + 2)]]);
		let readingMember = false;
		let reads = 0;
		const source: ByteSource = {
			size: bytes.byteLength,
			async read(start, end) {
				// The two wrong lengths add up to the declared member size.
				return bytes.subarray(start, readingMember ? end + (reads++ === 0 ? -1 : 1) : end);
			},
		};
		const archive = await openArchive({ source, format: "tar" });
		readingMember = true;
		await expect(archive.readFileChunks("data.bin").next()).rejects.toThrow("Archive member 'data.bin' is truncated");
		expect(reads).toBe(1);
	});

	test("keeps corrupt-header, entry, path, and metadata limits on the ranged path", async () => {
		const corrupt = (await fixture("tar-ustar.tar")).slice();
		corrupt[0] ^= 1;
		await expect(indexWith(readTar, corrupt, RANGED)).rejects.toThrow("corrupt tar archive header");
		await expectLimitFailures("tar", readTar, "tar-ustar.tar", [
			[{ ...RANGED, maxEntries: 1 }, "too many entries"],
			[{ ...RANGED, maxPathBytes: 5 }, "exceeds 5 bytes"],
		]);
		await expectLimitFailures("tar", readTar, "tar-pax-long.tar", [
			[{ ...RANGED, maxIndexSize: 8 }, "PAX metadata is too large"],
		]);
	});

	test("rejects unsafe source and member sizes and wraps source failures", async () => {
		for (const firstByte of [0x80, 0xff]) {
			const bytes = await encodeTar([["invalid.bin", new Uint8Array(0)]]);
			// Base-256 values outside the nonnegative safe-integer range, with a valid checksum so numeric
			// validation, not sniffing, rejects them.
			bytes.fill(0xff, 124, 136);
			bytes[124] = firstByte;
			bytes.fill(0x20, 148, 156);
			const checksum = bytes.subarray(0, 512).reduce((sum, byte) => sum + byte, 0);
			bytes.set(new TextEncoder().encode(`${checksum.toString(8).padStart(6, "0")}\0 `), 148);
			await expect(indexWith(readTar, bytes, RANGED)).rejects.toThrow("Invalid tar member size");
		}
		for (const size of [-1, Number.MAX_SAFE_INTEGER + 1]) {
			let reads = 0;
			const source = failingSource(size, () => reads++);
			await expect(readTar(source, { limits: DEFAULT_ARCHIVE_LIMITS })).rejects.toThrow("too large to read safely");
			expect(reads).toBe(0);
		}
		await expect(readTar(failingSource(1024), { limits: DEFAULT_ARCHIVE_LIMITS })).rejects.toBeInstanceOf(
			ArchiveError,
		);
	});
});

describe("readByteSourceChunks ranges", () => {
	const source: ByteSource = {
		size: 10,
		async read() {
			throw new Error("This range must not read from the source");
		},
	};

	test.each([
		["a reversed range", 5, 3],
		["a NaN end", 0, Number.NaN],
	] as const)("rejects %s", async (_name, start, end) => {
		await expect(readByteSourceChunks(source, start, end).next()).rejects.toThrow("Invalid archive range");
	});

	test("yields no chunks for a valid empty range", async () => {
		expect(await readByteSourceChunks(source, 5, 5).next()).toEqual({ done: true, value: undefined });
	});
});
