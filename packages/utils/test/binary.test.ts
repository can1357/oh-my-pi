import { afterAll, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isProbablyBinary, isProbablyBinaryHeader, isProbablyBinarySync } from "@oh-my-pi/pi-utils/binary";

const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-binary-"));
afterAll(() => fs.rm(tempDir, { recursive: true, force: true }));

it.each([
	["empty", [], false],
	["NUL", [0x00, 0x01], true],
	["invalid UTF-8", [0x4d, 0xff], true],
	["truncated multibyte sequence", [0xf0, 0x9f], false],
] as const)("classifies a %s header", (_label, bytes, binary) => {
	expect(isProbablyBinaryHeader(new Uint8Array(bytes))).toBe(binary);
});

it.each([
	["font.ttf", new Uint8Array([0, 1, 0, 0]), true],
	["notes.md", "# héllo — 日本語 🚀\n", false],
] as const)("classifies %s from disk consistently", async (name, bytes, binary) => {
	const file = path.join(tempDir, name);
	await Bun.write(file, bytes);
	expect(await isProbablyBinary(file)).toBe(binary);
	expect(isProbablyBinarySync(file)).toBe(binary);
});
