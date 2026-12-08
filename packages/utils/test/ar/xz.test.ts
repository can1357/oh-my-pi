import { describe, expect, test } from "bun:test";
import { crc32 } from "../../src/ar/checksums";
import { lzmaAloneDecompress } from "../../src/ar/codecs/lzma";
import { isXz, xzDecompress } from "../../src/ar/codecs/xz";
import { ArchiveError } from "../../src/ar/error";
import { sha256 } from "../helpers/uutils1-archive";
import { arFixture as fixture } from "./fixtures";

const TEXT_HASH = "ee8e31cbfe3ffd471a71273fc17c68c50db0aa63d48d6b6b294f5560bfc08c2a";

describe("XZ container", () => {
	test.each([
		["xz-crc32.xz", TEXT_HASH],
		["xz-crc64.xz", TEXT_HASH],
		["xz-sha256.xz", TEXT_HASH],
		["xz-multiblock.xz", TEXT_HASH],
		["xz-delta.xz", "0b74a8aff5d7381fa418fe1dcf8b84de32344acc6bea8f1ed3dac26754ba281c"],
		["xz-x86.xz", "3ecc97b751572f0c2078683f95b56e0468b5d75a581531b6dee209727c3d2f48"],
	])("sniffs and decodes %s (stream checks, multi-block, Delta and x86 BCJ filters)", async (name, hash) => {
		const bytes = await fixture(name);
		expect(isXz(bytes)).toBe(true);
		expect(sha256(await xzDecompress(bytes, 4096))).toBe(hash);
	});

	test("decodes unknown-size LZMA-alone streams through their end marker", async () => {
		const bytes = await fixture("lzma-alone.lzma");
		expect(Array.from(bytes.subarray(5, 13))).toEqual(Array(8).fill(0xff));
		expect(sha256(await lzmaAloneDecompress(bytes, 215))).toBe(TEXT_HASH);
		await expect(lzmaAloneDecompress(bytes, 10)).rejects.toThrow("size limit");
	});

	test("rejects bad magic, corrupt checks, truncation, unsupported filters, and output overflow", async () => {
		expect(isXz(Uint8Array.of(0xfd, 0x37))).toBe(false);
		const original = await fixture("xz-crc32.xz");
		const corruptCheck = original.slice();
		const view = new DataView(corruptCheck.buffer);
		const footer = corruptCheck.byteLength - 12;
		corruptCheck[footer - (view.getUint32(footer + 4, true) + 1) * 4 - 1] ^= 1;
		await expect(xzDecompress(corruptCheck, 4096)).rejects.toThrow("CRC32 mismatch");
		await expect(xzDecompress(original.subarray(0, original.byteLength - 4), 4096)).rejects.toBeInstanceOf(
			ArchiveError,
		);
		await expect(xzDecompress(original, 10)).rejects.toThrow("size limit");

		// Swap the LZMA2 filter ID (0x21) in the block header for 0x22 and re-seal the header CRC.
		const unsupported = original.slice();
		const headerEnd = 12 + (unsupported[12]! + 1) * 4;
		const filterId = unsupported.subarray(14, headerEnd - 4).indexOf(0x21);
		if (filterId < 0) throw new Error("Fixture LZMA2 filter ID not found");
		unsupported[14 + filterId] = 0x22;
		new DataView(unsupported.buffer).setUint32(headerEnd - 4, crc32(unsupported.subarray(12, headerEnd - 4)), true);
		await expect(xzDecompress(unsupported, 4096)).rejects.toThrow("terminal filter ID 0x22");
	});
});
