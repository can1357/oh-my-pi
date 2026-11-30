import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	type EmbeddedAddon,
	type EmbeddedAddonFile,
	embeddedAddonPath,
	extractEmbeddedAddons,
	pruneStaleEmbeddedAddons,
} from "../native/loader-state.js";
import packageJson from "../package.json" with { type: "json" };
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
		const modern = "pi_natives.linux-x64-modern.node";
		const nativeDir = await nativeDirWith({
			[modern]: `modern ${stamp}`.repeat(64),
			"pi_natives.linux-x64-baseline.node": `baseline ${stamp}`.repeat(64),
		});
		const embed = () => embeddedAddonFiles({ platform: "linux", arch: "x64", nativeDir, version: "18.1.1" });
		const first = await embed();
		// Distinct mtimes must not leak into the embedded bytes.
		await fs.utimes(path.join(nativeDir, modern), 1, 1);
		expect(Object.keys(first).map(key => path.basename(key))).toEqual([
			"pi_natives.linux-x64-modern.node.zst",
			"pi_natives.linux-x64-baseline.node.zst",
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
			files: [
				{
					variant: "default",
					filename: "pi_natives.win32-arm64.node",
					size: addon.length,
					hash: Bun.hash.xxHash64(addon).toString(16).padStart(16, "0"),
					zstdPath: path.join(await fs.realpath(outDir), "pi_natives.win32-arm64.node.zst"),
				},
			],
		});
		const extracted = embeddedAddonPath(cacheDir, embeddedAddon.files[0]);
		expect(extractEmbeddedAddons({ files: embeddedAddon.files, targetDir: cacheDir })).toEqual([extracted]);
		expect(await Bun.file(extracted).text()).toBe(addon);
	});

	it.skipIf(process.arch !== "x64")("extracts only the selected addon until the loader tries a fallback", async () => {
		const root = tempDir("pi-natives-first-run-");
		const manifestDir = path.join(import.meta.dir, "../native");
		const tag = `${process.platform}-${process.arch}`;
		const addon = (variant: string) => `pi_natives.${tag}-${variant}.node`;
		const nativeDir = await nativeDirWith({
			[addon("modern")]: `fake modern PI_NATIVES_VERSION_STAMP:${packageJson.version}\0`,
			[addon("baseline")]: `fake baseline PI_NATIVES_VERSION_STAMP:${packageJson.version}\0`,
		});
		const embedded = await embeddedAddonFiles({
			platform: process.platform,
			arch: process.arch,
			nativeDir,
			version: packageJson.version,
		});
		const files: Record<string, string | Uint8Array> = {};
		for (const file in embedded) files[path.join(manifestDir, path.basename(file))] = embedded[file];

		const entry = path.join(root, "entry.ts");
		const loader = JSON.stringify(path.join(manifestDir, "loader-state.js"));
		await Bun.write(entry, `import { loadNative } from ${loader};\ntry { loadNative(); } catch {}\n`);
		const binary = path.join(root, process.platform === "win32" ? "probe.exe" : "probe");
		const build = await Bun.build({
			entrypoints: [entry],
			root: path.resolve(import.meta.dir, "../../.."),
			target: "bun",
			format: "esm",
			files,
			compile: { outfile: binary, autoloadBunfig: false, autoloadDotenv: false },
		});
		expect(build.success).toBe(true);

		for (const [variant, expected] of [
			["baseline", [addon("baseline")]],
			["modern", [addon("baseline"), addon("modern")]],
		] as const) {
			const cache = path.join(root, variant);
			const child = Bun.spawn([binary], {
				env: { ...process.env, PI_NATIVES_DIR: cache, PI_NATIVE_VARIANT: variant },
				stdout: "ignore",
				stderr: "ignore",
			});
			expect(await child.exited).toBe(0);
			const extracted = (await fs.readdir(path.join(cache, packageJson.version), { recursive: true })).filter(file =>
				file.endsWith(".node"),
			);
			// Each extracted addon sits in its own build's `embedded-<hash>/` directory.
			expect(extracted.every(file => path.dirname(file).startsWith("embedded-"))).toBe(true);
			expect(extracted.map(file => path.basename(file)).sort()).toEqual([...expected]);
		}
	});
});

describe("embedded addon extraction", () => {
	let testDir: string;

	async function embeddedFile(
		variant: EmbeddedAddonFile["variant"],
		filename: string,
		hash: string,
		content: string,
	): Promise<EmbeddedAddonFile> {
		const zstdPath = path.join(testDir, `${hash}-${filename}.zst`);
		await Bun.write(zstdPath, Bun.zstdCompressSync(Buffer.from(content)));
		return { variant, filename, size: Buffer.byteLength(content), hash, zstdPath };
	}
	const extract = (...files: EmbeddedAddonFile[]) => extractEmbeddedAddons({ files, targetDir: testDir });
	const readExtracted = (file: EmbeddedAddonFile) => Bun.file(embeddedAddonPath(testDir, file)).text();

	beforeEach(() => {
		testDir = tempDir("natives-embedded-");
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("extracts every bundled variant to its build's path and skips builds already extracted", async () => {
		const files = [
			await embeddedFile("modern", "pi_natives.linux-x64-modern.node", "aa01", "modern native addon"),
			await embeddedFile("baseline", "pi_natives.linux-x64-baseline.node", "bb02", "baseline native addon"),
		];
		expect(extract(...files).sort()).toEqual(files.map(file => embeddedAddonPath(testDir, file)).sort());
		expect(await readExtracted(files[0])).toBe("modern native addon");
		expect(await readExtracted(files[1])).toBe("baseline native addon");
		expect(extract(...files)).toEqual([]);
	});

	it("keeps same-size builds of one version apart, so neither ever loads the other's addon", async () => {
		// What a rebuild routinely produces, and what a shared cache path could not tell apart.
		const filename = "pi_natives.win32-x64-baseline.node";
		const buildA = await embeddedFile("baseline", filename, "aaaa", "addon from build A");
		const buildB = await embeddedFile("baseline", filename, "bbbb", "addon from build B");
		extract(buildA);
		extract(buildB);
		expect(extract(buildA)).toEqual([]);
		expect(await readExtracted(buildA)).toBe("addon from build A");
		expect(await readExtracted(buildB)).toBe("addon from build B");
	});

	it("replaces an interrupted extraction instead of trusting it", async () => {
		const file = await embeddedFile("default", "pi_natives.linux-arm64.node", "c0de", "complete addon");
		const targetPath = embeddedAddonPath(testDir, file);
		// A truncated copy at the build's own path, plus a temp file left by a process that died before its rename.
		await Bun.write(targetPath, "complete");
		await Bun.write(`${targetPath}.tmp.1.1`, "complete addon");
		expect(extract(file)).toEqual([targetPath]);
		expect(await Bun.file(targetPath).text()).toBe("complete addon");
	});

	it("accepts the same build published by another process first", async () => {
		// On Windows the rename fails when a concurrent process already published and loaded the same build.
		const file = await embeddedFile("default", "pi_natives.win32-x64.node", "d00d", "shared addon");
		const targetPath = embeddedAddonPath(testDir, file);
		vi.spyOn(nodeFs, "renameSync").mockImplementation(() => {
			nodeFs.writeFileSync(targetPath, "shared addon");
			throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
		});
		expect(extract(file)).toEqual([]);
		expect(await Bun.file(targetPath).text()).toBe("shared addon");
	});

	it("uses an addon already extracted into a version directory it cannot touch, and fails only when extraction is needed", async () => {
		// Read-only natives dir (container image, immutable system) pre-provisioned with this build's addon.
		const present = await embeddedFile("modern", "pi_natives.linux-x64-modern.node", "f00d", "provisioned addon");
		const missing = await embeddedFile("baseline", "pi_natives.linux-x64-baseline.node", "beef", "baseline addon");
		extract(present);
		vi.spyOn(nodeFs, "utimesSync").mockImplementation(() => {
			throw Object.assign(new Error(`EROFS: read-only file system, utime '${testDir}'`), { code: "EROFS" });
		});
		expect(extract(present)).toEqual([]);
		expect(() => extract(missing)).toThrow("EROFS");
		expect(await fs.exists(embeddedAddonPath(testDir, missing))).toBe(false);
	});

	it("rejects a zstd frame whose size disagrees with the manifest", async () => {
		const file = { ...(await embeddedFile("default", "pi_natives.linux-arm64.node", "e1", "addon")), size: 6 };
		expect(() => extract(file)).toThrow(
			"Embedded addon size mismatch for pi_natives.linux-arm64.node: expected 6, got 5",
		);
		expect(await fs.exists(embeddedAddonPath(testDir, file))).toBe(false);
	});

	it("prunes idle builds' extractions and leaves everything else in the version directory", async () => {
		const current = await embeddedFile("baseline", "pi_natives.win32-x64-baseline.node", "aaaa", "current");
		const older = await embeddedFile("baseline", "pi_natives.win32-x64-baseline.node", "bbbb", "older");
		extract(current, older);
		const longAgo = new Date(Date.now() - 60 * 60_000);
		nodeFs.utimesSync(path.dirname(embeddedAddonPath(testDir, older)), longAgo, longAgo);
		// Unhashed files belong to node_modules staging, not to extraction.
		const staged = path.join(testDir, "pi_natives.win32-x64-baseline.node");
		await Bun.write(staged, "staged");
		expect(pruneStaleEmbeddedAddons({ targetDir: testDir, keepHashes: ["aaaa"] })).toEqual([
			path.dirname(embeddedAddonPath(testDir, older)),
		]);
		expect(await fs.exists(embeddedAddonPath(testDir, current))).toBe(true);
		expect(await fs.exists(staged)).toBe(true);
	});

	it("keeps another build's addon while that build is starting, even when it was extracted long ago", async () => {
		// Issue #20438: two builds of one version share the version directory;
		// one build's prune deleted the addon the other was about to dlopen.
		const x = await embeddedFile("default", "pi_natives.darwin-arm64.node", "c506", "build x");
		const y = await embeddedFile("default", "pi_natives.darwin-arm64.node", "22bc", "build y");
		extract(y);
		const longAgo = new Date(Date.now() - 60 * 60_000);
		nodeFs.utimesSync(path.dirname(embeddedAddonPath(testDir, y)), longAgo, longAgo);

		// Build y starts again: its addon is already there, nothing is written.
		expect(extract(y)).toEqual([]);
		// Build x loads concurrently and prunes other builds of this version.
		extract(x);
		expect(pruneStaleEmbeddedAddons({ targetDir: testDir, keepHashes: [x.hash] })).toEqual([]);
		expect(await fs.exists(embeddedAddonPath(testDir, y))).toBe(true);
	});
});
