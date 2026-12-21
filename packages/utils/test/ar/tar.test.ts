import { describe, expect, test } from "bun:test";
import { gzipCompress } from "../../src/ar/codecs/gzip";
import { zstdCompress } from "../../src/ar/codecs/zstd";
import { ArchiveError } from "../../src/ar/error";
import { DEFAULT_ARCHIVE_LIMITS } from "../../src/ar/limits";
import { openArchive } from "../../src/ar/open";
import type { ByteSource } from "../../src/ar/source";
import { encodeTar, readTar, readTarEntriesFromBuffer, sniffTar } from "../../src/ar/tar";
import type { ArchiveIndexEntry, FormatReadOptions } from "../../src/ar/types";
import { expectLimitFailures, findEntry, indexWith, memberText, readMember } from "../helpers/uutils1-archive";
import { arFixture as fixture } from "./fixtures";

const readFromBuffer = (source: ByteSource, options: FormatReadOptions) =>
	source.read(0, source.size).then(bytes => readTarEntriesFromBuffer(bytes, options));
const index = (input: string | Uint8Array) => indexWith(readFromBuffer, input);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const endingWith = (entries: ArchiveIndexEntry[], suffix: string) =>
	entries.find(entry => entry.path.endsWith(suffix))!;

describe("tar reader", () => {
	test("indexes ustar paths, modes, mtimes, directories, and member bytes", async () => {
		expect(sniffTar(await fixture("tar-ustar.tar"))).toBe(true);
		const entries = await index("tar-ustar.tar");
		expect(entries.map(entry => entry.path)).toEqual(["nested", "hello.txt", "nested/data.bin"]);
		expect(findEntry(entries, "hello.txt")).toMatchObject({ mode: 0o640, mtimeMs: 1_700_000_000_000 });
		expect(await memberText(entries, "hello.txt")).toBe("hello tar\n");
		expect(findEntry(entries, "nested").isDirectory).toBe(true);
		expect(findEntry(entries, "nested/data.bin").mode).toBe(0o755);
		expect([...(await readMember(findEntry(entries, "nested/data.bin")))]).toEqual([0, 1, 2, 255]);
	});

	test("reads a whole ByteSource once and rejects short source reads", async () => {
		// An empty tar needs only its terminating header, read exactly once.
		const bytes = (await encodeTar([])).subarray(0, 512);
		let reads = 0;
		const source = (shorten: number): ByteSource => ({
			size: bytes.byteLength,
			async read(start, end) {
				reads++;
				return bytes.subarray(start, end - shorten);
			},
		});
		expect(await readTar(source(0), { limits: DEFAULT_ARCHIVE_LIMITS })).toEqual([]);
		expect(reads).toBe(1);
		await expect(readTar(source(1), { limits: DEFAULT_ARCHIVE_LIMITS })).rejects.toThrow("truncated");
	});

	test("applies PAX local long paths, PAX global set/delete records, and GNU L and K long records", async () => {
		const paxLong = endingWith(await index("tar-pax-long.tar"), "/payload.txt");
		expect(paxLong.path.length).toBeGreaterThan(160);
		expect(decode(await readMember(paxLong))).toBe("pax long path\n");

		const globalEntries = await index("tar-pax-global.tar");
		expect(await memberText(globalEntries, "global.txt")).toBe("global\n");
		expect(await memberText(globalEntries, "literal.txt")).toBe("literal\n");
		expect(globalEntries.some(entry => entry.path === "ignored.txt")).toBe(false);

		const gnuLong = endingWith(await index("tar-gnu-longlink.tar"), "payload.txt");
		expect(gnuLong.path.length).toBeGreaterThan(150);
		expect(decode(await readMember(gnuLong))).toBe("gnu long link payload\n");
		expect(await memberText(await index("tar-gnu-long-links.tar"), "pkg/current")).toBe("long target\n");
	});

	test("resolves hard links, relative file symlinks, and directory aliases, keeping dangling links", async () => {
		const entries = await index("tar-links.tar");
		expect(await memberText(entries, "pkg/hard.txt")).toBe("shared content\n");
		expect(await memberText(entries, "pkg/bin/tool")).toBe("export const tool = true;\n");
		expect(findEntry(entries, "pkg/current")).toMatchObject({
			isDirectory: true,
			storage: { type: "link", targetPath: "pkg/lib", resolveTarget: false },
		});
		expect(findEntry(entries, "pkg/dangling").storage).toEqual({
			type: "link",
			targetPath: "pkg/missing-target",
			resolveTarget: false,
		});
		await expect(index("tar-cyclic-links.tar")).rejects.toThrow("cyclic or unsupported links");
	});

	test.each(["tar-sparse-pax-0.0.tar", "tar-sparse-pax-0.1.tar", "tar-sparse-pax.tar", "tar-sparse-oldgnu.tar"])(
		"recognizes GNU sparse members in %s, rejects their extraction, and keeps later members",
		async name => {
			const entries = await index(name);
			const sparse = findEntry(entries, "data/sparse.bin");
			if (name !== "tar-sparse-oldgnu.tar") expect(sparse.size).toBe(33_554_432);
			await expect(readMember(sparse)).rejects.toThrow("sparse file");
			expect(await memberText(entries, "after.txt")).toBe("after sparse\n");
		},
	);

	test("accepts base-256 numerics, signed checksums, and old-GNU rename records", async () => {
		const base256 = findEntry(await index("tar-base256.tar"), "binary.txt");
		expect(base256).toMatchObject({ size: 3, mtimeMs: 42_000 });
		expect(decode(await readMember(base256))).toBe("bin");
		expect(await memberText(await index("tar-signed-checksum.tar"), "signed.txt")).toBe("signed");

		const renamed = await index("tar-oldgnu-rename.tar");
		expect(renamed.some(entry => entry.path === "old/file.txt")).toBe(false);
		expect(await memberText(renamed, "moved/file.txt")).toBe("renamed\n");
		expect(await memberText(renamed, "outside.txt")).toBe("renamed\n");
	});

	test("drops traversal entries and rejects corrupt, truncated, unterminated, or multi-volume archives", async () => {
		const traversal = await index("tar-traversal.tar");
		expect(traversal.map(entry => entry.path)).toEqual(["safe.txt"]);
		expect(await memberText(traversal, "safe.txt")).toBe("safe");

		await expect(index("tar-truncated.tar")).rejects.toThrow("truncated");
		const valid = await fixture("tar-ustar.tar");
		await expect(index(valid.subarray(0, valid.byteLength - 1024))).rejects.toThrow("missing terminating zero block");
		const corrupt = valid.slice();
		corrupt[0] ^= 1;
		await expect(index(corrupt)).rejects.toThrow("corrupt tar archive header");
		expect(sniffTar(corrupt)).toBe(false);
		await expect(index("tar-unsupported-multivolume.tar")).rejects.toThrow(
			"multi-volume tar members are not supported",
		);
	});

	test("enforces archive, member, path, entry, and metadata limits", async () => {
		const bytes = await fixture("tar-ustar.tar");
		await expectLimitFailures("tar", readFromBuffer, bytes, [
			[{ maxInMemorySize: bytes.byteLength - 1 }, "too large to read in memory"],
			[{ maxMemberSize: 3 }, "too large to extract"],
			[{ maxPathBytes: 5 }, "exceeds 5 bytes"],
			[{ maxEntries: 1 }, "too many entries"],
		]);
		await expectLimitFailures("tar", readFromBuffer, "tar-pax-long.tar", [
			[{ maxIndexSize: 8 }, "PAX metadata is too large"],
		]);
	});
});

describe("compressed tar past maxInMemorySize", () => {
	const members = [
		["first.txt", new TextEncoder().encode("first\n")],
		["data/fill.bin", new Uint8Array(6000).fill(0x41)],
		["data/last.txt", new TextEncoder().encode("last\n")],
	] as const;
	// The decompressed tar is about 9 KB, so this ceiling forces the streaming walk.
	const limits = { maxInMemorySize: 4096 };
	const openFailure = (bytes: Uint8Array, format: "tar.gz" | "gz", extra = {}) =>
		openArchive({ bytes, format }, { limits: { ...limits, ...extra } }).then(
			() => undefined,
			(reason: unknown) => reason,
		);

	test.each([
		["tar.gz", gzipCompress],
		["tar.zst", zstdCompress],
	] as const)("%s lists and reads members in any order", async (format, compress) => {
		const archive = await openArchive({ bytes: await compress(await encodeTar(members)), format }, { limits });
		expect(archive.listDirectory("").map(entry => entry.name)).toEqual(["data", "first.txt"]);
		expect(decode((await archive.readFile("data/last.txt")).bytes)).toBe("last\n");
		expect((await archive.readFile("data/fill.bin")).bytes).toEqual(members[1][1]);
		expect(decode((await archive.readFile("first.txt")).bytes)).toBe("first\n");
	});

	test("reading every member in archive order decompresses the stream once, holding only member bytes", async () => {
		const bytes = await gzipCompress(await encodeTar(members));
		let passes = 0;
		const source: ByteSource = {
			size: bytes.byteLength,
			async read(start, end) {
				if (start === 0) passes++;
				return bytes.subarray(start, end);
			},
		};
		const archive = await openArchive({ source, format: "tar.gz" }, { limits });
		const indexPasses = passes;
		for (const [memberPath, content] of members) {
			const read = (await archive.readFile(memberPath)).bytes;
			expect(read).toEqual(content);
			expect(read.buffer.byteLength).toBe(read.byteLength);
		}
		expect(passes - indexPasses).toBe(1);
	});

	test("rejects a stream whose gzip trailer is cut off", async () => {
		const bytes = await gzipCompress(await encodeTar(members));
		expect(await openFailure(bytes.subarray(0, bytes.byteLength - 8), "tar.gz")).toBeInstanceOf(ArchiveError);
	});

	test("a stream that is not a tar fails on the in-memory limit", async () => {
		const error = await openFailure(await gzipCompress(new TextEncoder().encode("log line\n".repeat(1000))), "gz");
		expect(error).toBeInstanceOf(ArchiveError);
		expect(String(error)).toContain("too large to read in memory");
		expect(String(error)).toContain("4.0KB limit");
	});

	test("a decompression bomb stops at maxStreamSize", async () => {
		// All zeros sniff as an empty tar, so only the stream ceiling stops the walk.
		const error = await openFailure(await gzipCompress(new Uint8Array(64 * 1024)), "tar.gz", {
			maxStreamSize: 16 * 1024,
		});
		expect(error).toBeInstanceOf(ArchiveError);
		expect(String(error)).toContain("past the 16.0KB stream limit");
	});
});

describe("tar writer", () => {
	test("is deterministic, creates parent directories, and round-trips PAX paths", async () => {
		const longPath = `long/${"segment".repeat(30)}/payload.txt`;
		const members = [
			["tree/repeat.txt", new Uint8Array(1025).fill(0x41)],
			["tree/deep/note.txt", new TextEncoder().encode("nested")],
			[longPath, new TextEncoder().encode("long name")],
		] as const;
		const first = await encodeTar(members);
		expect(first).toEqual(await encodeTar(members));
		expect(first.byteLength % 512).toBe(0);
		expect(sniffTar(first)).toBe(true);
		const entries = await index(first);
		expect(findEntry(entries, "tree")).toMatchObject({ isDirectory: true, mode: 0o755 });
		expect(findEntry(entries, "tree/deep").isDirectory).toBe(true);
		expect(findEntry(entries, "tree/repeat.txt").mode).toBe(0o644);
		expect(await readMember(findEntry(entries, "tree/repeat.txt"))).toEqual(members[0][1]);
		expect(await memberText(entries, longPath)).toBe("long name");
	});

	test("supports explicit empty directories and rejects unsafe or conflicting paths", async () => {
		const empty = new Uint8Array(0);
		expect(findEntry(await index(await encodeTar([["empty/", empty]])), "empty").isDirectory).toBe(true);
		await expect(encodeTar([["../escape", empty]])).rejects.toBeInstanceOf(ArchiveError);
		await expect(
			encodeTar([
				["node", empty],
				["node/child", empty],
			]),
		).rejects.toThrow("not a directory");
		await expect(encodeTar([["empty/", new Uint8Array([1])]])).rejects.toThrow("cannot contain file data");
	});

	test("empty output is a valid two-zero-block tar", async () => {
		const encoded = await encodeTar([]);
		expect(encoded.byteLength).toBe(1024);
		expect(sniffTar(encoded)).toBe(true);
		expect(await index(encoded)).toEqual([]);
	});
});
