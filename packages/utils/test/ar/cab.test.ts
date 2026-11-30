import { describe, expect, test } from "bun:test";
import { readUInt32LE } from "../../src/ar/bytes";
import { readCab, sniffCab } from "../../src/ar/cab";
import { ArchiveError } from "../../src/ar/error";
import { DEFAULT_ARCHIVE_LIMITS } from "../../src/ar/limits";
import {
	countingSource,
	expectLimitFailures,
	findEntry,
	indexOfBytes,
	indexWith,
	memberText,
	readMember,
	sha256,
} from "../helpers/uutils1-archive";
import { arFixture } from "./fixtures";

const expectedNestedPayload = `nested cabinet payload\n${"history-window-line\n".repeat(3000)}`;

/** A writable copy of a fixture. */
const mutable = async (name: string) => (await arFixture(name)).slice();

describe("Microsoft Cabinet fixtures", () => {
	test("indexes nested paths and extracts uncompressed folder members", async () => {
		const bytes = await arFixture("cab-none.cab");
		expect(sniffCab(bytes.subarray(0, 128 * 1024))).toBe(true);
		expect(sniffCab(new TextEncoder().encode("not a cabinet"))).toBe(false);
		const entries = await indexWith(readCab, bytes);
		expect(entries.map(entry => entry.path)).toEqual(["root.txt", "nested/hello.txt", "aa/evil.txt"]);
		expect(findEntry(entries, "root.txt")).toMatchObject({ isDirectory: false, size: 17, mode: 0o100644 });
		expect(findEntry(entries, "root.txt").mtimeMs).toBeNumber();
		expect(await memberText(entries, "root.txt")).toBe("CAB root payload\n");
		expect(await memberText(entries, "nested/hello.txt")).toBe(expectedNestedPayload);
	});

	test("carries the MSZIP dictionary across CFDATA blocks and caches the decoded folder", async () => {
		const fixture = await arFixture("cab-mszip.cab");
		const source = countingSource(fixture);
		const entries = await readCab(source, { limits: DEFAULT_ARCHIVE_LIMITS });
		const indexedReads = source.reads.length;
		expect(source.bytesRead()).toBeLessThan(fixture.byteLength);
		expect(await memberText(entries, "root.txt")).toBe("CAB root payload\n");
		expect(await memberText(entries, "nested/hello.txt")).toBe(expectedNestedPayload);
		expect(source.reads.length).toBe(indexedReads + 1);
	});

	test("extracts known-good libmspack MSZIP and LZX folders and detects Quantum", async () => {
		const entries = await indexWith(readCab, "cab-mixed-reference.cab");
		expect(entries.map(entry => [entry.path, entry.size])).toEqual([
			["mszip.txt", 57],
			["lzx.txt", 187],
			["qtm.txt", 59],
		]);
		expect(sha256(await readMember(findEntry(entries, "mszip.txt")))).toBe(
			"6a2d9536b995c42a9b9daa2c2eaabf9a1e13e594669a420f8d3e66150af33cff",
		);
		expect(sha256(await readMember(findEntry(entries, "lzx.txt")))).toBe(
			"e978598104671296857e0543f4280f4d4e0506dd3cad5162e9f2a4f604fafc78",
		);
		await expect(readMember(findEntry(entries, "qtm.txt"))).rejects.toThrow("Quantum (level 18)");
	});

	test("decodes LZX uncompressed blocks and applies the intra-frame E8 transform", async () => {
		const extracted = await readMember(findEntry(await indexWith(readCab, "cab-lzx-e8.cab"), "e8.bin"));
		expect(sha256(extracted)).toBe("ea4ff46bad2ca4bea457b9a5cabbbc353f9446b7b40f83f15fd6fab262192d52");
		expect(Array.from(extracted.subarray(5, 10))).toEqual([0xe8, 15, 0, 0, 0]);
	});

	test("skips CFHEADER, CFFOLDER, and CFDATA reserve areas while verifying the block checksum", async () => {
		const entries = await indexWith(readCab, "cab-reserved.cab");
		expect(entries.map(entry => entry.path)).toEqual(["reserved.txt"]);
		expect(sha256(await readMember(entries[0]!))).toBe(
			"356fccab233a844365ec431e6208ca69cf7a57884f32a5f5f831124102f4fb84",
		);
	});
});

test("drops a member path that escapes the archive root", async () => {
	const bytes = await mutable("cab-none.cab");
	const offset = indexOfBytes(bytes, "aa\\evil.txt");
	expect(offset).toBeGreaterThanOrEqual(0);
	bytes.set(new TextEncoder().encode("..\\evil.txt"), offset);
	const entries = await indexWith(readCab, bytes);
	expect(entries.some(entry => entry.path === "aa/evil.txt" || entry.path === "evil.txt")).toBe(false);
});

test("honors UTF-8 names and maps CAB directory attributes to Unix mode bits", async () => {
	const utf8 = await mutable("cab-reserved.cab");
	const fileOffset = readUInt32LE(utf8, 16);
	const encodedName = new TextEncoder().encode("résumé.txt");
	expect(encodedName.byteLength).toBe("reserved.txt".length);
	utf8.set(encodedName, fileOffset + 16);
	utf8[fileOffset + 14]! |= 0x80;
	expect((await indexWith(readCab, utf8))[0]?.path).toBe("résumé.txt");

	const directory = await mutable("cab-reserved.cab");
	const directoryOffset = readUInt32LE(directory, 16);
	new DataView(directory.buffer).setUint32(directoryOffset, 0, true);
	directory[directoryOffset + 14]! |= 0x10;
	expect((await indexWith(readCab, directory))[0]).toMatchObject({
		path: "reserved.txt",
		isDirectory: true,
		size: 0,
		mode: 0o040755,
		storage: undefined,
	});
});

test("rejects truncation, multi-volume links, checksum damage, and invalid MSZIP framing", async () => {
	const fixture = await arFixture("cab-none.cab");
	await expect(indexWith(readCab, fixture.subarray(0, fixture.byteLength - 1))).rejects.toBeInstanceOf(ArchiveError);

	const multiVolume = fixture.slice();
	multiVolume[30]! |= 1;
	await expect(indexWith(readCab, multiVolume)).rejects.toThrow("multi-volume CAB archive");

	const corrupt = fixture.slice();
	corrupt[corrupt.byteLength - 1]! ^= 0xff;
	await expect(readMember(findEntry(await indexWith(readCab, corrupt), "root.txt"))).rejects.toThrow(
		"checksum mismatch",
	);

	const mszip = await mutable("cab-mszip.cab");
	const dataStart = readUInt32LE(mszip, 36);
	mszip.fill(0, dataStart, dataStart + 4);
	mszip[dataStart + 8] = 0;
	await expect(readMember(findEntry(await indexWith(readCab, mszip), "root.txt"))).rejects.toThrow("CK signature");
});

test("detects unsupported compression parameters and verifies extraction size", async () => {
	const quantum = await mutable("cab-none.cab");
	quantum[42] = 2;
	quantum[43] = 18;
	await expect(readMember(findEntry(await indexWith(readCab, quantum), "root.txt"))).rejects.toThrow(
		"Quantum (level 18)",
	);

	const root = findEntry(await indexWith(readCab, "cab-mszip.cab"), "root.txt");
	if (root.storage?.type !== "member") throw new Error("root.txt is not a member");
	await expect(root.storage.source.read(root.size + 1, root.path)).rejects.toThrow("size changed");
});

test("enforces index, entry, member, path, and in-memory folder limits", async () => {
	await expectLimitFailures("cab", readCab, "cab-none.cab", [
		[{ maxIndexSize: 64 }, "CAB index"],
		[{ maxEntries: 2 }, "too many entries"],
		[{ maxMemberSize: 16 }, "too large to extract"],
		[{ maxPathBytes: 7 }, "member path exceeds 7 bytes"],
		[{ maxInMemorySize: 32 * 1024 }, "too large to read in memory"],
	]);
});
