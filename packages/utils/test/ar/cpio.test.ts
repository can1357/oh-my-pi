import { describe, expect, test } from "bun:test";
import { readCpio, readCpioEntriesFromBuffer, sniffCpio } from "../../src/ar/cpio";
import { ArchiveError } from "../../src/ar/error";
import { DEFAULT_ARCHIVE_LIMITS } from "../../src/ar/limits";
import { readRpm, sniffRpm } from "../../src/ar/rpm";
import type { ArchiveIndexEntry } from "../../src/ar/types";
import { findEntry, indexOfBytes, indexWith, memberText, readMember } from "../helpers/uutils1-archive";
import { arFixture as fixture } from "./fixtures";

const LINK_TO_ROOT = { type: "link", targetPath: "root.txt", resolveTarget: true } as const;

/** `root.txt` and `hard.txt` are hard links: whichever holds the payload, it reads as the root payload. */
async function hardLinkedPayload(entries: ArchiveIndexEntry[]): Promise<string> {
	const root = findEntry(entries, "root.txt");
	return new TextDecoder().decode(
		await readMember(root.storage?.type === "member" ? root : findEntry(entries, "hard.txt")),
	);
}

async function patched(name: string, find: string, replace: string): Promise<Uint8Array> {
	const bytes = (await fixture(name)).slice();
	const offset = indexOfBytes(bytes, find);
	expect(offset).toBeGreaterThan(0);
	bytes.set(new TextEncoder().encode(replace), offset);
	return bytes;
}

describe("CPIO", () => {
	test.each([
		["newc", "cpio-newc.cpio"],
		["crc", "cpio-crc.cpio"],
		["odc", "cpio-odc.cpio"],
		["old binary little-endian", "cpio-bin-le.cpio"],
		["old binary big-endian", "cpio-bin-be.cpio"],
	])("lists and extracts %s", async (_variant, fileName) => {
		expect(sniffCpio(await fixture(fileName))).toBe(true);
		const entries = await indexWith(readCpio, fileName);
		expect(entries.map(entry => entry.path)).toEqual(
			expect.arrayContaining(["root.txt", "hard.txt", "dir", "dir/file.txt", "dir/link"]),
		);
		expect(findEntry(entries, "dir")).toMatchObject({ isDirectory: true, mode: 0o040750 });
		expect(findEntry(entries, "dir/file.txt")).toMatchObject({ mode: 0o100644, mtimeMs: 1_700_000_000_000 });
		expect(await memberText(entries, "dir/file.txt")).toBe("nested payload\n");

		const root = findEntry(entries, "root.txt");
		const hard = findEntry(entries, "hard.txt");
		const [member, link] = root.storage?.type === "member" ? [root, hard] : [hard, root];
		expect(await hardLinkedPayload(entries)).toBe("root payload\n");
		expect(link.storage).toEqual({ type: "link", targetPath: member.path, resolveTarget: false });
		expect(link.size).toBe(13);
		expect(findEntry(entries, "dir/link")).toMatchObject({ mode: 0o120755, storage: LINK_TO_ROOT });
	});

	test("reads a bsdtar-created portable archive", async () => {
		const entries = readCpioEntriesFromBuffer(await fixture("cpio-bsdtar.cpio"), { limits: DEFAULT_ARCHIVE_LIMITS });
		expect(await memberText(entries, "dir/file.txt")).toBe("nested payload\n");
		expect(findEntry(entries, "dir/link").storage).toEqual(LINK_TO_ROOT);
	});

	test.each([
		["skips device nodes, FIFOs, and sockets safely", "cpio-specials.cpio", ["pipe", "tty", "socket"], "kept"],
		[
			"drops traversal paths while retaining safe members",
			"cpio-traversal.cpio",
			["../escape.txt", "escape.txt"],
			"safe",
		],
	])("%s", async (_name, fileName, dropped, kept) => {
		const entries = await indexWith(readCpio, fileName);
		for (const path of dropped) expect(entries.some(entry => entry.path === path)).toBe(false);
		expect(await memberText(entries, `${kept}.txt`)).toBe(`${kept}\n`);
	});

	test("verifies CRC payload checksums when extracting", async () => {
		const bytes = await patched("cpio-crc.cpio", "nested payload\n", "Nested payload\n");
		await expect(readMember(findEntry(await indexWith(readCpio, bytes), "dir/file.txt"))).rejects.toThrow(
			"invalid CRC checksum",
		);
	});

	test("requires a complete stream and TRAILER!!!", async () => {
		const bytes = await fixture("cpio-newc.cpio");
		await expect(indexWith(readCpio, bytes.subarray(0, 200))).rejects.toBeInstanceOf(ArchiveError);
		const trailerName = indexOfBytes(bytes, "TRAILER!!!");
		expect(trailerName).toBeGreaterThan(110);
		await expect(indexWith(readCpio, bytes.subarray(0, trailerName - 110))).rejects.toThrow("missing TRAILER!!!");
	});

	test("rejects unsupported wire magic", async () => {
		const bytes = (await fixture("cpio-newc.cpio")).slice();
		bytes.set(new TextEncoder().encode("070799"), 0);
		expect(sniffCpio(bytes)).toBe(false);
		await expect(indexWith(readCpio, bytes)).rejects.toThrow("unsupported or corrupt magic");
	});
});

describe("RPM", () => {
	test("parses headers, decompresses gzip, and strips leading ./", async () => {
		expect(sniffRpm(await fixture("minimal-gzip.rpm"))).toBe(true);
		const entries = await indexWith(readRpm, "minimal-gzip.rpm");
		expect(entries.some(entry => entry.path === "./root.txt")).toBe(false);
		expect(await hardLinkedPayload(entries)).toBe("root payload\n");
		expect(await memberText(entries, "dir/file.txt")).toBe("nested payload\n");
		expect(findEntry(entries, "dir/link").storage).toEqual(LINK_TO_ROOT);
	});

	test.each(["bzip2", "xz", "zstd", "lzma"])("decompresses %s payloads", async compressor => {
		expect(await hardLinkedPayload(await indexWith(readRpm, `minimal-${compressor}.rpm`))).toBe("root payload\n");
	});

	test("decompresses end-marked LZMA payloads with unknown declared size", async () => {
		expect(await memberText(await indexWith(readRpm, "minimal-lzma-unknown.rpm"), "dir/file.txt")).toBe(
			"nested payload\n",
		);
	});

	test("falls back to payload magic when the compressor tag is unknown", async () => {
		const bytes = await patched("minimal-gzip.rpm", "gzip\0", "xxxx");
		expect(await hardLinkedPayload(await indexWith(readRpm, bytes))).toBe("root payload\n");
	});

	test("reports unsupported payload formats with package identity", async () => {
		const bytes = await patched("minimal-gzip.rpm", "cpio\0", "drpm");
		await expect(indexWith(readRpm, bytes)).rejects.toThrow(
			"RPM package 'fixture-1.0' uses unsupported payload format 'drpm'",
		);
	});

	test("rejects truncated and unsupported-compressor payloads", async () => {
		await expect(indexWith(readRpm, (await fixture("minimal-gzip.rpm")).subarray(0, 120))).rejects.toBeInstanceOf(
			ArchiveError,
		);
		const bytes = await patched("minimal-gzip.rpm", "gzip\0", "xxxx");
		bytes[bytes.length - 1] = 0;
		const gzipMagic = bytes.lastIndexOf(0x1f);
		if (gzipMagic >= 0 && bytes[gzipMagic + 1] === 0x8b) bytes[gzipMagic] = 0;
		await expect(indexWith(readRpm, bytes)).rejects.toThrow("unsupported payload compressor 'xxxx'");
	});
});
