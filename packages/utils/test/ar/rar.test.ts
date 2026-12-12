import { describe, expect, test } from "bun:test";
import { ArchiveError } from "../../src/ar/error";
import { DEFAULT_ARCHIVE_LIMITS } from "../../src/ar/limits";
import { readRar, sniffRar } from "../../src/ar/rar";
import type { ArchiveIndexEntry } from "../../src/ar/types";
import {
	countingSource,
	expectLimitFailures,
	findEntry,
	indexOfBytes,
	indexWith,
	readMember,
	sha256,
} from "../helpers/uutils1-archive";
import { arFixture as fixture } from "./fixtures";

const EXPECTED_HASHES: Record<string, string> = {
	"input/hello.txt": "7f1620bec2523375e14494eade9ebdc362926b11904813809c503f2eb691aeff",
	"input/nested/data.bin": "10fc3c51a152e90e5b90319b601d92ccf37290ef53c35ff92507687d8a911a08",
	"input/naive-☃.txt": "1dcc4cea49428fe3a0d2df11ba03ed049e3860511144de489f2e5a0cc53c989d",
	"input/x86.bin": "2aad26e4b16a8535154aa7948ed00398f04104a65b1dfe34e89bd64235b6999d",
};
const LINK = { type: "link", targetPath: "input/hello.txt", resolveTarget: true } as const;

const entries = (input: string | Uint8Array) => indexWith(readRar, input);

/** Every listed member (or just `only`) extracts to its known hash. */
async function expectHashes(index: ArchiveIndexEntry[], only?: string[]): Promise<void> {
	for (const entry of only ? only.map(path => findEntry(index, path)) : index) {
		expect(sha256(await readMember(entry))).toBe(EXPECTED_HASHES[entry.path]!);
	}
}

describe.each(["rar5", "rar4"])("%s", version => {
	test("indexes Unicode and nested paths and extracts stored members with Unix metadata", async () => {
		const index = await entries(`${version}-store.rar`);
		expect(index.map(entry => entry.path)).toEqual(["input/hello.txt", "input/nested/data.bin", "input/naive-☃.txt"]);
		await expectHashes(index);
		for (const entry of index) {
			expect(entry.mtimeMs).toBeGreaterThan(1_700_000_000_000);
			expect(entry.mode! & 0o170000).toBe(0o100000);
		}
	});

	// RAR5: compressed members including x86-filtered data; RAR4: RAR 2.9 LZ/Huffman members.
	test("extracts compressed members", async () => {
		await expectHashes(await entries(`${version}-default.rar`));
	});

	test("indexes Unix symlinks", async () => {
		const link = findEntry(await entries(`${version}-symlink.rar`), "input/links/hello-link");
		expect(link.mode! & 0o170000).toBe(0o120000);
		expect(link.storage).toEqual(LINK);
	});
});

describe("RAR5", () => {
	test("sniffs, and indexes range sources without reading member payloads", async () => {
		const bytes = await fixture("rar5-store.rar");
		expect(sniffRar(bytes)).toBe(true);
		const source = countingSource(bytes);
		const index = await readRar(source, { limits: DEFAULT_ARCHIVE_LIMITS });
		const payloadOffset = indexOfBytes(bytes, "hello from rar\n");
		expect(payloadOffset).toBeGreaterThan(0);
		const payloadRead = () => source.reads.some(([start, end]) => start <= payloadOffset && end > payloadOffset);
		expect(payloadRead()).toBe(false);
		await readMember(findEntry(index, "input/hello.txt"));
		expect(payloadRead()).toBe(true);
	});

	test("finds an archive after an SFX prefix", async () => {
		const archive = await fixture("rar5-store.rar");
		const bytes = new Uint8Array(37 + archive.byteLength).fill(0xcc, 0, 37);
		bytes.set(archive, 37);
		expect(sniffRar(bytes)).toBe(true);
		await expectHashes(await entries(bytes), ["input/hello.txt"]);
	});

	test("reverses a forced x86 filter and decodes solid predecessors for a later member requested first", async () => {
		await expectHashes(await entries("rar5-x86-filter.rar"), ["input/x86.bin"]);
		await expectHashes(await entries("rar5-solid.rar"), ["input/x86.bin", "input/hello.txt"]);
	});

	test("rejects file/header encryption, volumes, recovery records, and unsupported methods precisely", async () => {
		await expect(entries("rar5-password.rar")).rejects.toThrow("Encrypted RAR5 member");
		await expect(entries("rar5-header-password.rar")).rejects.toThrow("Encrypted RAR5 headers");
		await expect(entries("rar5-volume.rar")).rejects.toThrow("multi-volume RAR5");
		await expect(entries("rar5-recovery.rar")).rejects.toThrow("RAR5 recovery record");
		const unsupported = await entries("rar5-unsupported.rar");
		await expect(readMember(findEntry(unsupported, "input/hello.txt"))).rejects.toThrow(
			"Unsupported RAR5 compression method 6",
		);
	});
});

describe("RAR4", () => {
	test("detects unsupported PPMd blocks", async () => {
		const index = await entries("rar4-ppm.rar");
		await expect(readMember(findEntry(index, "input/ppm.txt"))).rejects.toThrow("PPMd compressed block");
	});

	test("rejects encrypted data and headers, recovery records, and unsupported methods", async () => {
		await expect(entries("rar4-password.rar")).rejects.toThrow("Encrypted RAR4 file data");
		await expect(entries("rar4-header-password.rar")).rejects.toThrow("Encrypted RAR4 headers");
		await expect(entries("rar4-recovery.rar")).rejects.toThrow("RAR4 recovery record");
		await expect(entries("rar4-unsupported.rar")).rejects.toThrow("Unsupported RAR4 compression method 0x36");
	});
});

test("RAR corruption, traversal, and limits fail safely", async () => {
	const original = await fixture("rar5-store.rar");
	const traversal = await entries("rar5-traversal.rar");
	expect(traversal.map(entry => entry.path)).not.toContain("../escape.txtxx");
	await expectHashes(traversal, ["input/nested/data.bin"]);
	await expect(entries(original.subarray(0, original.byteLength - 3))).rejects.toBeInstanceOf(ArchiveError);
	const corrupt = original.slice();
	corrupt[20] ^= 1;
	await expect(entries(corrupt)).rejects.toThrow("header CRC32 mismatch");
	const damagedPayload = original.slice();
	damagedPayload[indexOfBytes(damagedPayload, "hello from rar\n")] ^= 1;
	await expect(readMember(findEntry(await entries(damagedPayload), "input/hello.txt"))).rejects.toThrow(
		"CRC32 mismatch",
	);
	await expectLimitFailures("rar", readRar, original, [
		[{ maxMemberSize: 5 }, "too large"],
		[{ maxEntries: 1 }, "too many entries"],
	]);
});
