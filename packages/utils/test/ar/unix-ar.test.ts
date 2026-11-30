import { describe, expect, test } from "bun:test";
import { readDeb, sniffDeb } from "../../src/ar/deb";
import { ArchiveError } from "../../src/ar/error";
import { DEFAULT_ARCHIVE_LIMITS } from "../../src/ar/limits";
import { readUnixAr, readUnixArEntriesFromBuffer, sniffUnixAr } from "../../src/ar/unix-ar";
import {
	countingSource,
	expectLimitFailures,
	findEntry,
	indexOfBytes,
	indexWith,
	memberText,
	readMember,
} from "../helpers/uutils1-archive";
import { arFixture as fixture } from "./fixtures";

describe("Unix ar", () => {
	test("reads BSD short and extended names from bsdtar", async () => {
		expect(sniffUnixAr(await fixture("unix-bsdtar.a"))).toBe(true);
		const entries = await indexWith(readUnixAr, "unix-bsdtar.a");
		const long = "this-is-a-very-long-member-name.txt";
		expect(entries.map(entry => entry.path)).toEqual(["short.txt", "deep.txt", long]);
		expect(await memberText(entries, "short.txt")).toBe("short member\n");
		expect(await memberText(entries, "deep.txt")).toBe("nested member\n");
		expect(await memberText(entries, long)).toBe("long member\n");
		expect(findEntry(entries, long).mode).toBe(0o100644);
		expect(findEntry(entries, long).mtimeMs).toBeGreaterThan(0);
	});

	test("handles Darwin ar NUL-padded BSD names and skips its symbol table", async () => {
		const entries = readUnixArEntriesFromBuffer(await fixture("unix-bsd.a"), { limits: DEFAULT_ARCHIVE_LIMITS });
		expect(entries.map(entry => entry.path)).toEqual(["short.txt", "this-is-a-very-long-member-name.txt"]);
		expect(await memberText(entries, "short.txt")).toStartWith("short member\n");
	});

	test("resolves GNU long names, creates parents, and drops traversal", async () => {
		const entries = await indexWith(readUnixAr, "unix-gnu.a");
		expect(entries.map(entry => entry.path).sort()).toEqual([
			"nested",
			"nested/really-long-file-name.txt",
			"short.txt",
		]);
		const long = findEntry(entries, "nested/really-long-file-name.txt");
		expect(long).toMatchObject({ mode: 0o100644, mtimeMs: 1_700_000_000_000 });
		expect(await memberText(entries, long.path)).toBe("gnu long\n");
	});

	test("accepts blank optional numeric fields", async () => {
		const bytes = (await fixture("unix-gnu.a")).slice();
		const shortHeaderOffset = 192;
		bytes.fill(0x20, shortHeaderOffset + 16, shortHeaderOffset + 28);
		bytes.fill(0x20, shortHeaderOffset + 40, shortHeaderOffset + 48);
		const entries = await indexWith(readUnixAr, bytes);
		const short = findEntry(entries, "short.txt");
		expect([short.mtimeMs, short.mode]).toEqual([undefined, undefined]);
		expect(await memberText(entries, "short.txt")).toBe("short gnu\n");
	});

	test("lists COFF import-library members without parsing COFF payloads", async () => {
		const entries = await indexWith(readUnixAr, "windows-import.lib");
		expect(entries.map(entry => entry.path)).toEqual(["short.obj", "very-long-windows-object-name.obj"]);
		expect(await memberText(entries, "short.obj")).toBe("COFF-short");
		expect(await memberText(entries, "very-long-windows-object-name.obj")).toBe("COFF-long");
	});

	test("indexes with ranges and defers ordinary member payload reads", async () => {
		const bytes = await fixture("unix-gnu.a");
		const source = countingSource(bytes);
		const entries = await readUnixAr(source, { limits: DEFAULT_ARCHIVE_LIMITS });
		const indexedBytesRead = source.bytesRead();
		expect(indexedBytesRead).toBeLessThan(bytes.byteLength);
		await readMember(findEntry(entries, "short.txt"));
		expect(source.bytesRead()).toBeGreaterThan(indexedBytesRead);
	});

	test("rejects truncation, malformed headers, missing long tables, and configured limits", async () => {
		const original = await fixture("unix-gnu.a");
		await expect(indexWith(readUnixAr, original.subarray(0, original.byteLength - 1))).rejects.toBeInstanceOf(
			ArchiveError,
		);
		const badHeader = original.slice();
		badHeader[8 + 58] = 0;
		await expect(indexWith(readUnixAr, badHeader)).rejects.toThrow("member header");
		const missingTable = original.slice();
		missingTable.set(new TextEncoder().encode("not-table       "), 8 + 60 + 4);
		await expect(indexWith(readUnixAr, missingTable)).rejects.toThrow("missing long-name table");
		await expectLimitFailures("ar", readUnixAr, original, [
			[{ maxMemberSize: 8 }, "too large to extract"],
			[{ maxPathBytes: 10 }, "member path exceeds 10 bytes"],
		]);
	});
});

describe("deb", () => {
	test("presents debian-binary, prefixed control files, and data at root", async () => {
		expect(sniffDeb(await fixture("tiny.deb"))).toBe(true);
		const entries = await indexWith(readDeb, "tiny.deb");
		expect(entries.map(entry => entry.path).sort()).toEqual([
			"control",
			"control/control",
			"control/escape-link",
			"control/missing-link",
			"control/postinst",
			"debian-binary",
			"usr",
			"usr/share",
			"usr/share/demo",
			"usr/share/demo/hello.txt",
		]);
		expect(await memberText(entries, "debian-binary")).toBe("2.0\n");
		expect(findEntry(entries, "control/postinst").mode! & 0o777).toBe(0o755);
		for (const [link, targetPath] of [
			["control/missing-link", "control/missing-target"],
			["control/escape-link", "../../outside"],
		]) {
			expect(findEntry(entries, link!).storage).toEqual({ type: "link", targetPath, resolveTarget: false });
		}
	});

	test.each(["tiny.deb", "tiny-uncompressed.deb", "tiny-bz2.deb", "tiny-xz.deb", "tiny-zst.deb", "tiny-lzma.deb"])(
		"expands the control and data tar members of %s",
		async archiveName => {
			const entries = await indexWith(readDeb, archiveName);
			expect(await memberText(entries, "control/control")).toContain("Package: tiny\n");
			expect(await memberText(entries, "usr/share/demo/hello.txt")).toBe("hello from deb\n");
		},
	);

	test("requires debian-binary first and rejects unsupported control compression", async () => {
		expect(sniffDeb(await fixture("unix-gnu.a"))).toBe(false);
		await expect(indexWith(readDeb, "unix-gnu.a")).rejects.toThrow("first member is not debian-binary");
		const unsupported = (await fixture("tiny.deb")).slice();
		const markerOffset = indexOfBytes(unsupported, "control.tar.gz");
		expect(markerOffset).toBeGreaterThan(0);
		unsupported.set(new TextEncoder().encode("control.tar.zz"), markerOffset);
		await expect(indexWith(readDeb, unsupported)).rejects.toThrow("Unsupported deb tar compression");
	});
});
