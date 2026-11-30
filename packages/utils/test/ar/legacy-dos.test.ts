import { describe, expect, test } from "bun:test";
import { readArj, sniffArj } from "../../src/ar/arj";
import { ArchiveError } from "../../src/ar/error";
import { readLzh, sniffLzh } from "../../src/ar/lzh";
import { findEntry, indexWith, memberText, readMember, sha256 } from "../helpers/uutils1-archive";
import { arFixture } from "./fixtures";

const REPEAT_SHA256 = "6c569d00a8d8d31338d7f1ac134f0d6cbd014446568063ac0b919ab042e0dcf5";

describe("LZH/LHA", () => {
	test("sniffs valid headers and rejects unrelated bytes", async () => {
		expect(sniffLzh(await arFixture("lzh-level0-lh5.lzh"))).toBe(true);
		expect(sniffLzh(new Uint8Array(64))).toBe(false);
	});

	test.each(["lzh-level0-lh5.lzh", "lzh-level1-lh6.lzh", "lzh-level2-lh7.lzh"])(
		"indexes header levels and nested entries: %s",
		async fixture => {
			const entries = await indexWith(readLzh, fixture);
			expect(entries.map(entry => entry.path)).toEqual([
				"hello.txt",
				"nested",
				"nested/mode.sh",
				"nested/repeat.txt",
			]);
			expect(findEntry(entries, "nested").isDirectory).toBe(true);
			expect(entries[0]?.mtimeMs).toBe(1_700_000_000_000);
		},
	);

	test.each(["lzh-level0-lh4.lzh", "lzh-level0-lh5.lzh", "lzh-level1-lh6.lzh", "lzh-level2-lh7.lzh"])(
		"decodes every static-Huffman method in %s",
		async fixture => {
			expect(sha256(await readMember(findEntry(await indexWith(readLzh, fixture), "nested/repeat.txt")))).toBe(
				REPEAT_SHA256,
			);
		},
	);

	test.each(["lz4", "lzs"])("decodes the legacy -%s- stream", async method => {
		expect(await memberText(await indexWith(readLzh, `lzh-${method}.lzh`), `legacy/${method}.txt`)).toBe(
			"LArc legacy stream\n",
		);
	});

	test("prefers Unicode path extensions and exposes Unix metadata", async () => {
		const entries = await indexWith(readLzh, "lzh-unicode-level2.lzh");
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({ path: "unicode/雪.txt", mode: 0x81a4, mtimeMs: 1_700_000_000_000 });
		expect(await memberText(entries, "unicode/雪.txt")).toBe("Unicode LZH path\n");
	});

	test("drops traversal paths", async () => {
		expect(await indexWith(readLzh, "lzh-traversal.lzh")).toEqual([]);
	});

	test("reports unsupported dynamic Huffman precisely", async () => {
		const entries = await indexWith(readLzh, "lzh-unsupported-lh1.lzh");
		await expect(readMember(findEntry(entries, "unsupported.txt"))).rejects.toThrow(
			"unsupported dynamic-Huffman method -lh1-",
		);
	});

	test("rejects truncated headers and corrupt member CRCs", async () => {
		const original = await arFixture("lzh-level2-stored.lzh");
		await expect(indexWith(readLzh, original.subarray(0, 12))).rejects.toBeInstanceOf(ArchiveError);
		const corrupted = original.slice();
		corrupted[corrupted.length - 2]! ^= 0x80;
		const entries = await indexWith(readLzh, corrupted);
		await expect(readMember(findEntry(entries, "nested/repeat.txt"))).rejects.toThrow("CRC-16 verification");
	});
});

describe("ARJ", () => {
	test("sniffs a CRC-valid main header and rejects unrelated bytes", async () => {
		expect(sniffArj(await arFixture("arj-method1.arj"))).toBe(true);
		expect(sniffArj(new Uint8Array(64))).toBe(false);
	});

	test.each([0, 1, 2, 3, 4])("decodes method %i", async method => {
		const entries = await indexWith(readArj, `arj-method${method}.arj`);
		expect(entries.map(entry => entry.path)).toEqual(["hello.txt", "nested/mode.sh", "nested/repeat.txt"]);
		expect(sha256(await readMember(findEntry(entries, "nested/repeat.txt")))).toBe(REPEAT_SHA256);
	});

	test("exposes Unix mode and host timestamp metadata", async () => {
		const entries = await indexWith(readArj, "arj-method1.arj");
		expect(findEntry(entries, "hello.txt")).toMatchObject({ mode: 0x81a4, mtimeMs: 1_700_000_000_000 });
		expect(findEntry(entries, "nested/mode.sh").mode).toBe(0x81ed);
	});

	test.each([
		["arj-encrypted.arj", "Encrypted ARJ members are unsupported"],
		["arj-multivolume.arj", "Multi-volume ARJ members are unsupported"],
	])("detects unsupported archive features in %s", async (fixture, message) => {
		await expect(indexWith(readArj, fixture)).rejects.toThrow(message);
	});

	test("reports unknown methods when extraction is requested", async () => {
		const entries = await indexWith(readArj, "arj-unsupported.arj");
		await expect(readMember(findEntry(entries, "hello.txt"))).rejects.toThrow("unsupported compression method 7");
	});

	test("drops traversal paths while retaining safe entries", async () => {
		const entries = await indexWith(readArj, "arj-traversal.arj");
		expect(entries.map(entry => entry.path)).toEqual(["nested/mode.sh", "nested/repeat.txt"]);
	});

	test("rejects truncated and header-CRC-corrupt input", async () => {
		const original = await arFixture("arj-method1.arj");
		await expect(indexWith(readArj, original.subarray(0, 20))).rejects.toBeInstanceOf(ArchiveError);
		const corrupted = original.slice();
		corrupted[12]! ^= 1;
		await expect(indexWith(readArj, corrupted)).rejects.toThrow("archive header");
	});
});
