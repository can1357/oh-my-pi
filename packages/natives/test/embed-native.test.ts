import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	type EmbeddedAddon,
	type EmbeddedAddonFile,
	embeddedAddonPath,
	extractEmbeddedAddon,
	pruneStaleEmbeddedAddons,
} from "../native/loader-state.js";
import { embeddedAddonFiles } from "../scripts/embed-native";
import { useTempDirs } from "./helpers/tnatives1";

const tempDir = useTempDirs();

/** A native dir holding `addons` (filename → contents). */
async function nativeDirWith(addons: Record<string, string>): Promise<string> {
	const nativeDir = tempDir("pi-natives-embed-");
	for (const name in addons) await Bun.write(path.join(nativeDir, name), addons[name]);
	return nativeDir;
}

describe("native addon embedding", () => {
	it.each([
		["a longer release stamp that starts with the expected version", `binaryPI_NATIVES_VERSION_STAMP:18.1.10\0\0`],
		["a longer legacy sentinel export that starts with the expected version", "binary__piNativesV18_1_10\0"],
		["an unstamped addon", `binaryPI_NATIVES_VERSION_STAMP:${"\0".repeat(39)}`],
	])("rejects %s", async (_label, contents) => {
		const nativeDir = await nativeDirWith({ "pi_natives.win32-arm64.node": contents });
		await expect(
			embeddedAddonFiles({ platform: "win32", arch: "arm64", nativeDir, version: "18.1.1" }),
		).rejects.toThrow("does not carry the @oh-my-pi/pi-natives@18.1.1 version stamp");
	});

	it("embeds identical addon bytes identically", async () => {
		const stamp = "PI_NATIVES_VERSION_STAMP:18.1.1\0";
		const addon = "pi_natives.linux-x64.node";
		const nativeDir = await nativeDirWith({ [addon]: `addon ${stamp}`.repeat(64) });
		const embed = () => embeddedAddonFiles({ platform: "linux", arch: "x64", nativeDir, version: "18.1.1" });
		const first = await embed();
		// Distinct mtimes must not leak into the embedded bytes.
		await fs.utimes(path.join(nativeDir, addon), 1, 1);
		expect(Object.keys(first).map(key => path.basename(key))).toEqual([
			"pi_natives.linux-x64.node.zst",
			"embedded-addon.js",
		]);
		expect(await embed()).toEqual(first);
	});

	it("emits a manifest whose zstd frames the loader extracts back to the addon", async () => {
		// A pre-stamp addon whose legacy sentinel matches the version (the loader accepts it).
		const addon = "binary__piNativesV18_1_1\0";
		const nativeDir = await nativeDirWith({ "pi_natives.win32-arm64.node": addon });
		const outDir = tempDir("pi-natives-embed-out-");
		const cacheDir = tempDir("pi-natives-embed-cache-");
		const files = await embeddedAddonFiles({ platform: "win32", arch: "arm64", nativeDir, version: "18.1.1" });
		for (const filePath in files) await Bun.write(path.join(outDir, path.basename(filePath)), files[filePath]);

		// Dynamic: the manifest under test is generated into a per-test temp dir.
		const { embeddedAddon }: { embeddedAddon: EmbeddedAddon } = await import(path.join(outDir, "embedded-addon.js"));
		expect(embeddedAddon).toEqual({
			platformTag: "win32-arm64",
			version: "18.1.1",
			file: {
				filename: "pi_natives.win32-arm64.node",
				size: addon.length,
				hash: Bun.hash.xxHash64(addon).toString(16).padStart(16, "0"),
				zstdPath: path.join(await fs.realpath(outDir), "pi_natives.win32-arm64.node.zst"),
			},
		});
		const extracted = embeddedAddonPath(cacheDir, embeddedAddon.file);
		expect(extractEmbeddedAddon({ file: embeddedAddon.file, targetDir: cacheDir })).toBe(extracted);
		expect(await Bun.file(extracted).text()).toBe(addon);
	});
});

describe("embedded addon extraction", () => {
	let testDir: string;

	async function embeddedFile(filename: string, content: string): Promise<EmbeddedAddonFile> {
		const bytes = Buffer.from(content);
		const hash = Bun.hash.xxHash64(bytes).toString(16).padStart(16, "0");
		const zstdPath = path.join(testDir, `${hash}-${filename}.zst`);
		await Bun.write(zstdPath, Bun.zstdCompressSync(bytes));
		return { filename, size: bytes.length, hash, zstdPath };
	}
	const extract = (file: EmbeddedAddonFile) => extractEmbeddedAddon({ file, targetDir: testDir });
	const readExtracted = (file: EmbeddedAddonFile) => Bun.file(embeddedAddonPath(testDir, file)).text();

	beforeEach(() => {
		testDir = tempDir("natives-embedded-");
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("extracts the bundled addon to its build's path and skips a build already extracted", async () => {
		const file = await embeddedFile("pi_natives.linux-x64.node", "native addon");
		expect(extract(file)).toBe(embeddedAddonPath(testDir, file));
		expect(await readExtracted(file)).toBe("native addon");
		expect(extract(file)).toBeNull();
	});

	it("keeps same-size builds of one version apart, so neither ever loads the other's addon", async () => {
		// What a rebuild routinely produces, and what a shared cache path could not tell apart.
		const filename = "pi_natives.win32-x64.node";
		const buildA = await embeddedFile(filename, "addon from build A");
		const buildB = await embeddedFile(filename, "addon from build B");
		extract(buildA);
		extract(buildB);
		expect(extract(buildA)).toBeNull();
		expect(await readExtracted(buildA)).toBe("addon from build A");
		expect(await readExtracted(buildB)).toBe("addon from build B");
	});

	it("replaces an interrupted extraction instead of trusting it", async () => {
		const file = await embeddedFile("pi_natives.linux-arm64.node", "complete addon");
		const targetPath = embeddedAddonPath(testDir, file);
		// A truncated copy at the build's own path, plus a temp file left by a process that died before its rename.
		await Bun.write(targetPath, "complete");
		await Bun.write(`${targetPath}.tmp.1.1`, "complete addon");
		expect(extract(file)).toBe(targetPath);
		expect(await Bun.file(targetPath).text()).toBe("complete addon");
	});

	it("accepts the same build published by another process first", async () => {
		// On Windows the rename fails when a concurrent process already published and loaded the same build.
		const file = await embeddedFile("pi_natives.win32-x64.node", "shared addon");
		const targetPath = embeddedAddonPath(testDir, file);
		vi.spyOn(nodeFs, "renameSync").mockImplementation(() => {
			nodeFs.writeFileSync(targetPath, "shared addon");
			throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
		});
		expect(extract(file)).toBeNull();
		expect(await Bun.file(targetPath).text()).toBe("shared addon");
	});

	it("uses an addon already extracted into a version directory it cannot touch, and fails only when extraction is needed", async () => {
		// Read-only natives dir (container image, immutable system) pre-provisioned with this build's addon.
		const present = await embeddedFile("pi_natives.linux-x64.node", "provisioned addon");
		const missing = await embeddedFile("pi_natives.linux-x64.node", "another build's addon");
		extract(present);
		vi.spyOn(nodeFs, "utimesSync").mockImplementation(() => {
			throw Object.assign(new Error(`EROFS: read-only file system, utime '${testDir}'`), { code: "EROFS" });
		});
		expect(extract(present)).toBeNull();
		expect(() => extract(missing)).toThrow("EROFS");
		expect(await fs.exists(embeddedAddonPath(testDir, missing))).toBe(false);
	});

	it("rejects a zstd frame whose size disagrees with the manifest", async () => {
		const file = { ...(await embeddedFile("pi_natives.linux-arm64.node", "addon")), size: 6 };
		expect(() => extract(file)).toThrow(
			"Embedded addon size mismatch for pi_natives.linux-arm64.node: expected 6, got 5",
		);
		expect(await fs.exists(embeddedAddonPath(testDir, file))).toBe(false);
	});

	it("does not cache a same-size payload that disagrees with the manifest hash", async () => {
		const filename = "pi_natives.win32-x64.node";
		const good = await embeddedFile(filename, "native addon");
		const bad = await embeddedFile(filename, "native addom");
		const targetPath = embeddedAddonPath(testDir, good);
		expect(() => extract({ ...good, zstdPath: bad.zstdPath })).toThrow("Embedded addon hash mismatch");
		expect(await fs.exists(targetPath)).toBe(false);
		extract(good);
		expect(await readExtracted(good)).toBe("native addon");
	});

	it("prunes idle builds' extractions and leaves everything else in the version directory", async () => {
		const current = await embeddedFile("pi_natives.win32-x64.node", "current");
		const older = await embeddedFile("pi_natives.win32-x64.node", "older");
		extract(current);
		extract(older);
		const longAgo = new Date(Date.now() - 60 * 60_000);
		nodeFs.utimesSync(path.dirname(embeddedAddonPath(testDir, older)), longAgo, longAgo);
		// Unhashed files belong to node_modules staging, not to extraction.
		const staged = path.join(testDir, "pi_natives.win32-x64.node");
		await Bun.write(staged, "staged");
		expect(pruneStaleEmbeddedAddons({ targetDir: testDir, keepHash: current.hash, inUse: () => false })).toEqual([
			path.dirname(embeddedAddonPath(testDir, older)),
		]);
		expect(await fs.exists(embeddedAddonPath(testDir, current))).toBe(true);
		expect(await fs.exists(staged)).toBe(true);
	});

	it("keeps another build's addon while that build is starting, even when it was extracted long ago", async () => {
		// Issue #20438: two builds of one version share the version directory;
		// one build's prune deleted the addon the other was about to dlopen.
		const x = await embeddedFile("pi_natives.darwin-arm64.node", "build x");
		const y = await embeddedFile("pi_natives.darwin-arm64.node", "build y");
		extract(y);
		const longAgo = new Date(Date.now() - 60 * 60_000);
		nodeFs.utimesSync(path.dirname(embeddedAddonPath(testDir, y)), longAgo, longAgo);

		// Build y starts again: its addon is already there, nothing is written.
		expect(extract(y)).toBeNull();
		// Build x loads concurrently and prunes other builds of this version.
		extract(x);
		expect(pruneStaleEmbeddedAddons({ targetDir: testDir, keepHash: x.hash })).toEqual([]);
		expect(await fs.exists(embeddedAddonPath(testDir, y))).toBe(true);
	});
});
