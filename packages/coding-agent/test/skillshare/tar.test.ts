import { describe, expect, test } from "bun:test";
import { readTar, writeTar } from "../../src/skillshare/tar";

const encoder = new TextEncoder();
const BLOCK = 512;

function bytes(text: string): Uint8Array {
	return encoder.encode(text);
}

/** One ustar header + padded body with a raw `name` field (≤100 bytes) and `type`, checksum fixed up. */
function rawEntry(name: string, type: string, content: Uint8Array = new Uint8Array(0)): Uint8Array {
	const archive = writeTar([{ path: "placeholder", content, executable: false }]);
	const entry = archive.slice(0, archive.length - BLOCK * 2);
	entry.fill(0, 0, 100);
	entry.set(bytes(name), 0);
	entry[156] = type.charCodeAt(0);
	entry.fill(0x20, 148, 156);
	let sum = 0;
	for (let i = 0; i < BLOCK; i++) sum += entry[i];
	entry.set(encoder.encode(`${sum.toString(8).padStart(6, "0")}\0 `), 148);
	return entry;
}

function concat(...parts: Uint8Array[]): Uint8Array {
	return Buffer.concat([...parts, new Uint8Array(BLOCK * 2)]);
}

function paxBody(path: string): Uint8Array {
	const record = ` path=${path}\n`;
	let length = record.length + 1;
	while (`${length}${record}`.length !== length) length++;
	return bytes(`${length}${record}`);
}

function file(path: string, content = new Uint8Array(0) as Uint8Array, executable = false) {
	return { path, content, executable };
}

describe("writeTar/readTar", () => {
	test("round-trips permissions and varied lengths, with order-independent bytes and stable mtime", () => {
		const entries = [
			file("scripts/run.sh", bytes("#!/bin/sh\necho hi\n"), true),
			file(`${"d".repeat(120)}/${"f".repeat(99)}`, new Uint8Array(1300).fill(7)),
			file("empty.txt"),
			file("docs/ünïcode.md", bytes("é")),
		];
		const archive = writeTar(entries);
		expect(readTar(archive)).toEqual(entries.toSorted((a, b) => Buffer.compare(bytes(a.path), bytes(b.path))));
		expect(writeTar(entries.toReversed())).toEqual(archive);
		expect(new TextDecoder().decode(archive.subarray(136, 147))).toBe("0".repeat(11));
	});

	test.each([
		[`${"a".repeat(200)}/${"b".repeat(60)}`, /exceeds 255 bytes/],
		["x".repeat(150), /prefix\/name/],
		["../escape", /not normalized/],
		["/abs", /absolute/],
	] as const)("refuses invalid write path %s", (path, error) => {
		expect(() => writeTar([file(path)])).toThrow(error);
	});

	test("rejects duplicate paths rather than writing an ambiguous archive", () => {
		expect(() => writeTar([file("dup"), file("dup", bytes("different"), true)])).toThrow(/duplicate/);
	});

	test("reader rejects symlinks and hard links", () => {
		expect(() => readTar(concat(rawEntry("link", "2")))).toThrow(/symlink/);
		expect(() => readTar(concat(rawEntry("hard", "1")))).toThrow(/hard link/);
	});

	test("reader skips directories and honors PAX path and GNU long names", () => {
		const paxPath = `${"p".repeat(180)}/${"q".repeat(120)}.md`;
		const gnuPath = `${"g".repeat(170)}/${"h".repeat(110)}.md`;
		const archive = concat(
			rawEntry("dir/", "5"),
			rawEntry("PaxHeader", "x", paxBody(paxPath)),
			rawEntry("short-a", "0", bytes("pax")),
			rawEntry("././@LongLink", "L", bytes(`${gnuPath}\0`)),
			rawEntry("short-b", "0", bytes("gnu")),
			rawEntry("./plain.txt", "0", bytes("plain")),
		);
		const read = readTar(archive);
		expect(read.map(entry => entry.path)).toEqual([paxPath, gnuPath, "plain.txt"]);
		expect(new TextDecoder().decode(read[0].content)).toBe("pax");
		expect(new TextDecoder().decode(read[1].content)).toBe("gnu");
	});

	test("reader rejects traversal, absolute paths, and corrupted headers", () => {
		const corrupted = rawEntry("safe", "0", bytes("x"));
		corrupted[0] = 0x74;
		expect(() => readTar(concat(corrupted))).toThrow(/checksum/);
		expect(() => readTar(concat(rawEntry("aa/../../etc", "0")))).toThrow(/not normalized/);
		expect(() => readTar(concat(rawEntry("/etc/passwd", "0")))).toThrow(/absolute/);
	});
});
