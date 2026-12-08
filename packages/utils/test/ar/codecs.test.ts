import { describe, expect, test } from "bun:test";
import { bzip2Decompress, isBzip2 } from "../../src/ar/codecs/bzip2";
import { isCompressZ, lzwDecompress } from "../../src/ar/codecs/lzw";
import { ArchiveError } from "../../src/ar/error";
import { sha256 } from "../helpers/uutils1-archive";
import { arFixture } from "./fixtures";

const fixture = (name: string) => arFixture(`codecs/${name}`);

/** The promise rejects with an ArchiveError carrying `message`. */
async function expectArchiveError(promise: Promise<unknown>, message: string): Promise<void> {
	await expect(promise).rejects.toBeInstanceOf(ArchiveError);
	await expect(promise).rejects.toThrow(message);
}

describe("bzip2 decoder", () => {
	test.each([
		["bzip-level-1.txt.bz2", 813_520, "81e63e3c3942b040fbcd62e0dcfcccfa97c95ede85c0d9df1e60d9452574728b"],
		["bzip-level-9.txt.bz2", 1_829_150, "63d3996fced6e1df4e9346ba5378620800a95ce77d51b5088863db96675a0912"],
		["bzip-concatenated.bz2", 71, "47f7efe1fd83980f616b5e824ce079c39d83d70898a1acc7d3fa9e649d1c3cfd"],
	])("decodes the multi-block or concatenated stream %s byte-identically", async (name, size, hash) => {
		const compressed = await fixture(name);
		expect(isBzip2(compressed)).toBe(true);
		const decoded = await bzip2Decompress(compressed, size);
		expect(decoded.byteLength).toBe(size);
		expect(sha256(decoded)).toBe(hash);
	});

	test("rejects truncated streams, bad block CRCs, and output past maxOutput", async () => {
		const compressed = await fixture("bzip-level-1.txt.bz2");
		await expect(bzip2Decompress(compressed.subarray(0, compressed.byteLength - 1), 1_000_000)).rejects.toThrow(
			"Truncated bzip2 stream",
		);
		const badCrc = compressed.slice();
		badCrc[10] ^= 0x01;
		await expect(bzip2Decompress(badCrc, 1_000_000)).rejects.toThrow("Bzip2 block CRC mismatch");
		await expectArchiveError(bzip2Decompress(compressed, 1000), "Bzip2 output exceeds the 1000-byte limit");
	});

	test("sniffing rejects partial and invalid signatures", () => {
		expect(isBzip2(Uint8Array.of(0x42, 0x5a, 0x68))).toBe(false);
		expect(isBzip2(Uint8Array.of(0x42, 0x5a, 0x68, 0x30))).toBe(false);
	});
});

describe("ncompress LZW decoder", () => {
	test("decodes a 16-bit block-mode stream byte-identically", async () => {
		const compressed = await fixture("ncompress.bin.Z");
		expect(isCompressZ(compressed)).toBe(true);
		const decoded = await lzwDecompress(compressed, 180_000);
		expect(decoded.byteLength).toBe(180_000);
		expect(sha256(decoded)).toBe("35b19599038e534308e21e6c57cb60953ea6fb2e559ced2f870f76c3a16b2dc6");
	});

	test("resets block-mode state after a CLEAR code group", async () => {
		const compressed = Uint8Array.of(0x1f, 0x9d, 0x89, 0x41, 0x00, 0x02, 0, 0, 0, 0, 0, 0, 0x42, 0x00);
		expect(new TextDecoder().decode(await lzwDecompress(compressed, 2))).toBe("AB");
	});

	test.each([
		[[0x1f, 0x9d], "Truncated compress (.Z) header"],
		[[0x1f, 0x9d, 0xa9], "Unsupported compress (.Z) header flags"],
		[[0x1f, 0x9d, 0x90, 0x01, 0x01], "dictionary code 257"],
	])("rejects the malformed stream %j", async (bytes, message) => {
		await expect(lzwDecompress(Uint8Array.from(bytes), 100)).rejects.toThrow(message);
	});

	test("rejects fixture truncation and output past maxOutput", async () => {
		const compressed = await fixture("ncompress.bin.Z");
		await expect(lzwDecompress(compressed.subarray(0, compressed.byteLength - 1), 200_000)).rejects.toThrow(
			"padding",
		);
		await expectArchiveError(lzwDecompress(compressed, 1024), "Compress (.Z) output exceeds the 1024-byte limit");
	});

	test("sniffing requires both magic bytes", () => {
		expect([[0x1f], [0x1f, 0x9d], [0x1f, 0x8b]].map(bytes => isCompressZ(Uint8Array.from(bytes)))).toEqual([
			false,
			true,
			false,
		]);
	});
});
