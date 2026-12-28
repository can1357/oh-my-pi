import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fsSync from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { crc32 } from "../../src/ar/checksums";
import { extractArchive } from "../../src/ar/open";
import { arFixture } from "./fixtures";

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
const onWindows = process.platform === "win32";

afterEach(() => {
	vi.restoreAllMocks();
	Object.defineProperty(process, "platform", platformDescriptor);
});

/** Writes little-endian `[offset, byteWidth, value]` fields into `bytes`. */
function put(bytes: Uint8Array, fields: ReadonlyArray<readonly [number, 2 | 4, number]>): void {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	for (const [offset, width, value] of fields) {
		if (width === 2) view.setUint16(offset, value, true);
		else view.setUint32(offset, value, true);
	}
}

/** A STORE-method ZIP with Unix attributes, so symlink members survive the reader. */
function buildZip(members: ReadonlyArray<{ name: string; content?: string; symlink?: boolean }>): Uint8Array {
	const encoder = new TextEncoder();
	const locals: Uint8Array[] = [];
	const centrals: Uint8Array[] = [];
	let offset = 0;
	for (const member of members) {
		const name = encoder.encode(member.name);
		const content = encoder.encode(member.content ?? "");
		const isDirectory = member.name.endsWith("/");
		const mode = member.symlink ? 0o120777 : isDirectory ? 0o40755 : 0o100644;
		const crc = crc32(content);
		const local = new Uint8Array(30 + name.byteLength + content.byteLength);
		put(local, [
			[0, 4, 0x04034b50],
			[4, 2, 20],
			[6, 2, 0x0800],
			[14, 4, crc],
			[18, 4, content.byteLength],
			[22, 4, content.byteLength],
			[26, 2, name.byteLength],
		]);
		local.set(name, 30);
		local.set(content, 30 + name.byteLength);
		const central = new Uint8Array(46 + name.byteLength);
		put(central, [
			[0, 4, 0x02014b50],
			[4, 2, (3 << 8) | 20],
			[6, 2, 20],
			[8, 2, 0x0800],
			[16, 4, crc],
			[20, 4, content.byteLength],
			[24, 4, content.byteLength],
			[28, 2, name.byteLength],
			[38, 4, ((mode << 16) | (isDirectory ? 0x10 : 0)) >>> 0],
			[42, 4, offset],
		]);
		central.set(name, 46);
		locals.push(local);
		centrals.push(central);
		offset += local.byteLength;
	}
	const directorySize = centrals.reduce((sum, part) => sum + part.byteLength, 0);
	const end = new Uint8Array(22);
	put(end, [
		[0, 4, 0x06054b50],
		[8, 2, members.length],
		[10, 2, members.length],
		[12, 4, directorySize],
		[16, 4, offset],
	]);
	return Buffer.concat([...locals, ...centrals, end]);
}

/** A real file, a directory symlink (`alias -> data`), and a file symlink (`link.txt -> data/file.txt`). */
const symlinkedZip = () =>
	buildZip([
		{ name: "data/" },
		{ name: "data/file.txt", content: "hello through a link\n" },
		{ name: "alias", content: "data", symlink: true },
		{ name: "link.txt", content: "data/file.txt", symlink: true },
	]);

/**
 * Pretends to run on Windows without the symlink privilege: `fs.symlink` fails with EPERM (once, or always except
 * for junctions).
 */
function windowsWithoutSymlinkPrivilege(mode: "once" | "except-junctions") {
	Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });
	const eperm = Object.assign(new Error("operation not permitted"), { code: "EPERM" });
	if (mode === "once") return vi.spyOn(fsPromises, "symlink").mockRejectedValueOnce(eperm);
	const realSymlink = fsPromises.symlink;
	return vi.spyOn(fsPromises, "symlink").mockImplementation(async (target, outputPath, type) => {
		if (type === "junction") return realSymlink(target, outputPath, "junction");
		throw eperm;
	});
}

const tempDir = (prefix: string) => fsSync.mkdtempSync(path.join(os.tmpdir(), prefix));
const extractFixture = async (name: string, format: "zip" | "tar", dest: string) =>
	extractArchive({ bytes: await arFixture(name), format }, dest);

describe("extractArchive symlink handling", () => {
	test("refuses to overwrite an occupied symlink-copy destination", async () => {
		const dest = tempDir("omp-ar-copy-collision-");
		const occupied = path.join(dest, "current");
		try {
			await Bun.write(occupied, "existing user content");
			windowsWithoutSymlinkPrivilege("once");
			await expect(extractFixture("zip-symlink-mode.zip", "zip", dest)).rejects.toMatchObject({ code: "EEXIST" });
			expect(await Bun.file(occupied).text()).toBe("existing user content");
			expect(await Bun.file(path.join(dest, "bin/run.sh")).text()).toContain("zip mode");
		} finally {
			await fsPromises.rm(dest, { recursive: true, force: true });
		}
	});

	test.skipIf(onWindows)("refuses to follow an occupied symlink-copy destination", async () => {
		const root = tempDir("omp-ar-copy-link-collision-");
		const dest = path.join(root, "extract");
		const target = path.join(root, "outside.txt");
		const occupied = path.join(dest, "current");
		try {
			await fsPromises.mkdir(dest);
			await Bun.write(target, "existing outside content");
			await fsPromises.symlink(target, occupied);
			windowsWithoutSymlinkPrivilege("once");
			await expect(extractFixture("zip-symlink-mode.zip", "zip", dest)).rejects.toMatchObject({ code: "EEXIST" });
			expect(await fsPromises.readlink(occupied)).toBe(target);
			expect(await Bun.file(target).text()).toBe("existing outside content");
		} finally {
			await fsPromises.rm(root, { recursive: true, force: true });
		}
	});

	test.skipIf(onWindows)("materializes zip symlinks and tar directory aliases as real symlinks", async () => {
		const zipDest = tempDir("omp-ar-link-");
		expect(await extractArchive({ bytes: symlinkedZip(), format: "zip" }, zipDest)).toBe(4);
		expect(fsSync.statSync(path.join(zipDest, "alias")).isDirectory()).toBe(true);
		expect(fsSync.readFileSync(path.join(zipDest, "link.txt"), "utf8")).toBe("hello through a link\n");
		// Entries that are both a directory and a link used to drop out of the link queue entirely.
		const tarDest = tempDir("omp-ar-alias-");
		expect(await extractFixture("tar-links.tar", "tar", tarDest)).toBeGreaterThan(0);
		expect(fsSync.statSync(path.join(tarDest, "pkg/current")).isDirectory()).toBe(true);
		expect(fsSync.lstatSync(path.join(tarDest, "pkg/current")).isSymbolicLink()).toBe(true);
	});

	test("extracts directory aliases and skips dangling links on Windows EPERM", async () => {
		windowsWithoutSymlinkPrivilege("except-junctions");
		const dest = tempDir("omp-ar-dangling-");
		// 3 directories + 4 files + the junction; the skipped dangling link is not counted.
		expect(await extractFixture("tar-links.tar", "tar", dest)).toBe(8);
		expect(fsSync.readFileSync(path.join(dest, "pkg/hard.txt"), "utf8")).toBe("shared content\n");
		expect(fsSync.statSync(path.join(dest, "pkg/current")).isDirectory()).toBe(true);
		expect(fsSync.existsSync(path.join(dest, "pkg/dangling"))).toBe(false);
	});

	test("degrades directory symlinks to junctions and file symlinks to copies on Windows EPERM", async () => {
		// One refused link used to fail the whole extraction.
		const symlink = windowsWithoutSymlinkPrivilege("except-junctions");
		const dest = tempDir("omp-ar-eprem-");
		expect(await extractArchive({ bytes: symlinkedZip(), format: "zip" }, dest)).toBe(4);
		expect(symlink).toHaveBeenCalledWith(expect.any(String), path.join(dest, "alias"), "junction");
		expect(fsSync.statSync(path.join(dest, "alias")).isDirectory()).toBe(true);
		expect(fsSync.readFileSync(path.join(dest, "link.txt"), "utf8")).toBe("hello through a link\n");
		expect(fsSync.lstatSync(path.join(dest, "link.txt")).isSymbolicLink()).toBe(false);
	});
});
