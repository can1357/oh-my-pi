import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { encodeAsar, readAsar, sniffAsar } from "../../src/ar/asar";
import { ArchiveError } from "../../src/ar/error";
import { DEFAULT_ARCHIVE_LIMITS } from "../../src/ar/limits";
import { memoryByteSource } from "../../src/ar/source";
import { expectLimitFailures, findEntry, indexWith, memberText, readMember } from "../helpers/uutils1-archive";
import { arFixture } from "./fixtures";

const TEMP_ROOTS: string[] = [];
const encoder = new TextEncoder();

/** A Pickle-framed ASAR: size pickle (4, headerSize), then the header pickle holding the JSON string. */
function headerFixture(files: Record<string, unknown>, payload = new Uint8Array()): Uint8Array {
	const json = encoder.encode(JSON.stringify({ files }));
	const innerPayloadSize = 4 + json.byteLength + ((4 - (json.byteLength % 4)) % 4);
	const headerSize = 4 + innerPayloadSize;
	const bytes = new Uint8Array(8 + headerSize + payload.byteLength);
	const view = new DataView(bytes.buffer);
	for (const [offset, value] of [
		[0, 4],
		[4, headerSize],
		[8, innerPayloadSize],
		[12, json.byteLength],
	]) {
		view.setUint32(offset!, value!, true);
	}
	bytes.set(json, 16);
	bytes.set(payload, 8 + headerSize);
	return bytes;
}

afterAll(async () => {
	for (const root of TEMP_ROOTS) await fs.rm(root, { recursive: true, force: true });
});

describe("ASAR fixtures", () => {
	test("lists nested directories and lazily extracts packed members", async () => {
		expect(sniffAsar(await arFixture("asar-valid.asar"))).toBe(true);
		const entries = await indexWith(readAsar, "asar-valid.asar");
		expect(entries.map(entry => [entry.path, entry.isDirectory, entry.size]).sort()).toEqual([
			["docs", true, 0],
			["docs/hello.txt", false, 11],
			["empty.bin", false, 0],
		]);
		expect(await memberText(entries, "docs/hello.txt")).toBe("hello asar\n");
		expect(await readMember(findEntry(entries, "empty.bin"))).toEqual(new Uint8Array());
	});

	test.each([
		["asar-bad-pickle.asar", "Invalid ASAR archive: invalid size pickle"],
		["asar-oversized-header.asar", "ASAR header is too large"],
		["asar-link-escape.asar", "links outside the archive"],
	])("rejects %s precisely", async (name, message) => {
		await expect(indexWith(readAsar, name)).rejects.toThrow(message);
	});

	test("unpacked sibling reads verify the declared size", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-asar-test-"));
		TEMP_ROOTS.push(root);
		const archivePath = path.join(root, "bundle.asar");
		const bytes = await arFixture("asar-unpacked.asar");
		await Bun.write(archivePath, bytes);
		await Bun.write(path.join(`${archivePath}.unpacked`, "external.txt"), "short");
		const entries = await readAsar(memoryByteSource(bytes), { archivePath, limits: DEFAULT_ARCHIVE_LIMITS });
		await expect(readMember(findEntry(entries, "external.txt"))).rejects.toThrow(
			"size differs from its archive header (5 != 8 bytes)",
		);
	});
});

test("encodeAsar round-trips nested and zero-length members", async () => {
	const bytes = await encodeAsar([
		["top.txt", encoder.encode("top")],
		["nested/data.bin", new Uint8Array([0, 1, 2, 255])],
		["nested/zero", new Uint8Array()],
	] as const);
	expect(sniffAsar(bytes)).toBe(true);
	const entries = await indexWith(readAsar, bytes);
	expect(entries.map(entry => entry.path).sort()).toEqual(["nested", "nested/data.bin", "nested/zero", "top.txt"]);
	expect(await memberText(entries, "top.txt")).toBe("top");
	expect(await readMember(findEntry(entries, "nested/data.bin"))).toEqual(new Uint8Array([0, 1, 2, 255]));
});

test("maps links and executable flags and verifies integrity", async () => {
	const payload = encoder.encode("payload");
	const hash = Bun.SHA256.hash(payload, "hex");
	const integrity = { algorithm: "SHA256", hash, blockSize: 4 * 1024 * 1024, blocks: [hash] };
	const bytes = headerFixture(
		{ bin: { size: payload.byteLength, offset: "0", executable: true, integrity }, alias: { link: "bin" } },
		payload,
	);
	const entries = await indexWith(readAsar, bytes);
	expect(findEntry(entries, "bin").mode).toBe(0o100755);
	expect(findEntry(entries, "alias").storage).toEqual({ type: "link", targetPath: "bin", resolveTarget: true });
	expect(await readMember(findEntry(entries, "bin"))).toEqual(payload);

	bytes[bytes.byteLength - 1] ^= 1;
	const changed = await indexWith(readAsar, bytes);
	await expect(readMember(findEntry(changed, "bin"))).rejects.toThrow("failed SHA256 integrity verification");
});

test("rejects traversal, malformed records, truncation, and non-zero Pickle padding", async () => {
	for (const files of [
		{ "../escape": { size: 0, offset: "0" } },
		{ bad: { size: -1, offset: "0" } },
		{ bad: { size: 1, offset: "0" } },
		{ bad: { size: 0, offset: 1 } },
	]) {
		await expect(indexWith(readAsar, headerFixture(files))).rejects.toBeInstanceOf(ArchiveError);
	}
	// `abc` leaves one padding byte after the JSON string.
	const valid = headerFixture({ abc: { size: 0, offset: "0" } });
	await expect(indexWith(readAsar, valid.subarray(0, 15))).rejects.toThrow("truncated header");
	valid[16 + new DataView(valid.buffer).getUint32(12, true)] = 1;
	await expect(indexWith(readAsar, valid)).rejects.toThrow("non-zero pickle string padding");
});

test("enforces header, entry, member, and path limits before indexing", async () => {
	const bytes = headerFixture({ one: { size: 1, offset: "0" }, two: { size: 0, offset: "1" } }, new Uint8Array([1]));
	await expectLimitFailures("asar", readAsar, bytes, [
		[{ maxIndexSize: 8 }, "ASAR header is too large"],
		[{ maxEntries: 1 }, "too many entries"],
		[{ maxMemberSize: 0 }, "too large to extract"],
	]);
	await expectLimitFailures("asar", readAsar, headerFixture({ lengthy: { size: 0, offset: "0" } }), [
		[{ maxPathBytes: 3 }, "entry name exceeds 3 bytes"],
	]);
});

test("encodeAsar rejects unsafe, duplicate, and file-crossing paths", async () => {
	const empty = new Uint8Array();
	for (const names of [["../escape"], ["bad\0name"], ["same", "same"], ["file", "file/child"]]) {
		await expect(encodeAsar(names.map(name => [name, empty] as const))).rejects.toBeInstanceOf(ArchiveError);
	}
});
