import { describe, expect, test } from "bun:test";
import { ArchiveError } from "../../src/ar/error";
import { readIso, sniffIso } from "../../src/ar/iso";
import { DEFAULT_ARCHIVE_LIMITS } from "../../src/ar/limits";
import {
	countingSource,
	expectLimitFailures,
	findEntry,
	indexOfBytes,
	indexWith,
	memberText,
} from "../helpers/uutils1-archive";
import { arFixture } from "./fixtures";

const ISO = "rock-ridge-joliet.iso";

const ucs2be = (value: string): Uint8Array => Buffer.from(value, "utf16le").swap16();

describe("ISO 9660 fixtures", () => {
	test("prefers Joliet names and lists deep directories and Rock Ridge links", async () => {
		expect(sniffIso((await arFixture(ISO)).subarray(0, 128 * 1024))).toBe(true);
		const entries = await indexWith(readIso, ISO);
		expect(entries.map(entry => entry.path)).toEqual([
			"empty-dir",
			"hello.txt",
			"nested",
			"nested/deep",
			"nested/日本語-long-name.txt",
			"nested/deep/level",
			"nested/deep/level/three",
			"nested/deep/level/three/end.bin",
			"nested/hello-link",
		]);
		expect(findEntry(entries, "empty-dir")).toMatchObject({ isDirectory: true, size: 0 });
		expect(findEntry(entries, "nested/deep/level/three")).toMatchObject({ isDirectory: true, size: 0 });
		expect((findEntry(entries, "hello.txt").mode ?? 0) & 0o170000).toBe(0o100000);
		const link = findEntry(entries, "nested/hello-link");
		expect(link.storage).toEqual({ type: "link", targetPath: "hello.txt", resolveTarget: true });
		expect((link.mode ?? 0) & 0o170000).toBe(0o120000);
		expect(link.mtimeMs).toBeNumber();
	});

	test("extracts file extents lazily and verifies declared sizes", async () => {
		const bytes = await arFixture(ISO);
		const source = countingSource(bytes);
		const entries = await readIso(source, { limits: DEFAULT_ARCHIVE_LIMITS });
		const indexedBytes = source.bytesRead();
		expect(indexedBytes).toBeLessThan(bytes.byteLength);
		expect(await memberText(entries, "hello.txt")).toBe("hello from iso\n");
		expect(await memberText(entries, "nested/日本語-long-name.txt")).toBe("unicode payload\n");
		expect(await memberText(entries, "nested/deep/level/three/end.bin")).toBe("deep end\n");
		expect(source.bytesRead()).toBeGreaterThan(indexedBytes);
		const hello = findEntry(entries, "hello.txt");
		if (hello.storage?.type !== "member") throw new Error("hello.txt is not a member");
		await expect(hello.storage.source.read(hello.size + 1, hello.path)).rejects.toThrow(
			"produced 15 bytes, expected 16",
		);
	});
});

test("drops a Joliet path that escapes the archive root", async () => {
	const bytes = (await arFixture(ISO)).slice();
	const offset = indexOfBytes(bytes, ucs2be("hello.txt"));
	expect(offset).toBeGreaterThanOrEqual(0);
	bytes.set(ucs2be("../bad.txt"), offset);
	const entries = await indexWith(readIso, bytes);
	expect(entries.some(entry => entry.path === "hello.txt" || entry.path === "bad.txt")).toBe(false);
});

test("rejects truncation, mismatched both-endian fields, and Rock Ridge relocation", async () => {
	const fixture = await arFixture(ISO);
	await expect(indexWith(readIso, fixture.subarray(0, 64 * 1024))).rejects.toBeInstanceOf(ArchiveError);

	// The supplementary (Joliet) volume descriptor: type 2, then "CD001".
	const endian = fixture.slice();
	let supplementary = 16 * 2048;
	while (
		!(
			endian[supplementary] === 2 &&
			indexOfBytes(endian.subarray(supplementary + 1, supplementary + 6), "CD001") === 0
		)
	)
		supplementary += 2048;
	endian[supplementary + 130] ^= 1;
	await expect(indexWith(readIso, endian)).rejects.toThrow("logical block size has mismatched byte orders");

	const relocation = fixture.slice();
	const slOffset = indexOfBytes(relocation, Uint8Array.of(0x53, 0x4c, 0x12, 0x01));
	expect(slOffset).toBeGreaterThanOrEqual(0);
	relocation[slOffset] = 0x43;
	await expect(indexWith(readIso, relocation)).rejects.toThrow("Rock Ridge relocated directory (CL)");
});

test.each([
	["CDROM", 9, "High Sierra"],
	["NSR02", 1, "UDF-only"],
])("detects %s images with a precise error", async (signature, signatureOffset, message) => {
	const bytes = new Uint8Array(17 * 2048);
	bytes.set(new TextEncoder().encode(signature), 16 * 2048 + signatureOffset);
	bytes[16 * 2048 + signatureOffset + 5] = 1;
	await expect(indexWith(readIso, bytes)).rejects.toThrow(message);
});

test("enforces metadata, entry, member, and path limits", async () => {
	await expectLimitFailures("iso", readIso, ISO, [
		[{ maxIndexSize: 2047 }, "metadata limit"],
		[{ maxEntries: 2 }, "too many entries"],
		[{ maxMemberSize: 8 }, "too large to extract"],
		[{ maxPathBytes: 5 }, "member name exceeds 5 bytes"],
	]);
});

test("accepts zero-length records with junk extents (bsdtar symlink Joliet entries)", async () => {
	// bsdtar's Joliet record for a Rock Ridge symlink is a zero-length file whose extent points at an unallocated
	// block; 7-Zip and bsdtar accept these, and the Rock Ridge merge must still surface the link.
	const entries = await indexWith(readIso, "minimal-symlink.iso");
	expect(findEntry(entries, "link.txt").storage).toMatchObject({ type: "link", targetPath: "real.txt" });
	expect(await memberText(entries, "real.txt")).toBe("target\n");
});
