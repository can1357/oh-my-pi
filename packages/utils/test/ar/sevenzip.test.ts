import { describe, expect, test } from "bun:test";
import { ArchiveError } from "../../src/ar/error";
import { DEFAULT_ARCHIVE_LIMITS } from "../../src/ar/limits";
import { readSevenZip, sniffSevenZip } from "../../src/ar/sevenzip";
import {
	countingSource,
	expectLimitFailures,
	findEntry,
	indexWith,
	readMember,
	sha256,
} from "../helpers/uutils1-archive";
import { arFixture as fixture } from "./fixtures";

const MESSAGE_HASH = "5ef6774c4d7f61a40b8ff89151687d63129888e89efffe183d0de94da95dfd8c";

const entries = (input: string | Uint8Array) => indexWith(readSevenZip, input);
const memberHash = async (input: string, memberPath: string) =>
	sha256(await readMember(findEntry(await entries(input), memberPath)));

describe("7z container", () => {
	test("sniffs, indexes nested directories, and preserves time and Unix mode", async () => {
		expect(sniffSevenZip(await fixture("sevenzip-default.7z"))).toBe(true);
		expect(sniffSevenZip(Uint8Array.of(0x37, 0x7a))).toBe(false);
		const index = await entries("sevenzip-default.7z");
		expect(index.map(entry => [entry.path, entry.isDirectory])).toEqual([
			["nested", true],
			["empty.txt", false],
			["nested/message.txt", false],
		]);
		const message = findEntry(index, "nested/message.txt");
		expect(await readMember(findEntry(index, "empty.txt"))).toEqual(new Uint8Array(0));
		expect(message.mtimeMs).toBeGreaterThan(1_700_000_000_000);
		expect(message.mode! & 0o170000).toBe(0o100000);
		expect(findEntry(index, "nested").mode! & 0o170000).toBe(0o040000);
	});

	test.each([
		["sevenzip-copy.7z", "nested/message.txt", MESSAGE_HASH],
		["sevenzip-lzma.7z", "nested/message.txt", MESSAGE_HASH],
		["sevenzip-default.7z", "nested/message.txt", MESSAGE_HASH],
		["sevenzip-delta.7z", "delta.bin", "0b74a8aff5d7381fa418fe1dcf8b84de32344acc6bea8f1ed3dac26754ba281c"],
		["sevenzip-bcj.7z", "x86.bin", "3ecc97b751572f0c2078683f95b56e0468b5d75a581531b6dee209727c3d2f48"],
	])("extracts %s byte-identically", async (archive, memberPath, hash) => {
		expect(await memberHash(archive, memberPath)).toBe(hash);
	});

	test("shares one decoded folder across solid members requested out of order", async () => {
		const source = countingSource(await fixture("sevenzip-solid.7z"));
		const index = await readSevenZip(source, { limits: DEFAULT_ARCHIVE_LIMITS });
		const readsAfterIndex = source.reads.length;
		const hashes = [];
		for (const memberPath of ["nested/message.txt", "alpha.txt", "beta.txt"]) {
			hashes.push(sha256(await readMember(findEntry(index, memberPath))));
		}
		expect(hashes).toEqual([
			MESSAGE_HASH,
			"a5db0353cdd8fda86cfc74087d4e52b2826e29f72b2bcc2485fa977947a8d8f1",
			"5e78ec08a413b9961fae10bf2220968746fa770c80299f66d74a158bf5b6ac84",
		]);
		expect(source.reads.length).toBe(readsAfterIndex + 1);
	});

	test("models Unix symlinks from attributes and payload", async () => {
		const link = findEntry(await entries("sevenzip-symlink.7z"), "link-to-message");
		expect(link.mode! & 0o170000).toBe(0o120000);
		expect(link.storage).toEqual({ type: "link", targetPath: "nested/message.txt", resolveTarget: true });
	});

	test("drops traversal names without disturbing stream mapping", async () => {
		expect(await entries("sevenzip-traversal.7z")).toEqual([]);
	});

	test("rejects encrypted headers and unsupported PPMd precisely", async () => {
		await expect(entries("sevenzip-encrypted.7z")).rejects.toThrow("7zAES");
		await expect(memberHash("sevenzip-ppmd.7z", "nested/message.txt")).rejects.toThrow("PPMd");
	});

	test("detects truncation, payload corruption, and member-size limits", async () => {
		const original = await fixture("sevenzip-copy.7z");
		await expect(entries(original.subarray(0, 20))).rejects.toBeInstanceOf(ArchiveError);
		const corrupt = original.slice();
		corrupt[32] ^= 0x80;
		await expect(readMember(findEntry(await entries(corrupt), "nested/message.txt"))).rejects.toBeInstanceOf(
			ArchiveError,
		);
		await expectLimitFailures("7z", readSevenZip, original, [[{ maxMemberSize: 1 }, "too large"]]);
	});
});
