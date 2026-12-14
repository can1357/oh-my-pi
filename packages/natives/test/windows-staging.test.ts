/**
 * On Windows `bun install -g` cannot overwrite the addon a running `omp` holds open, keeps the old binary
 * next to the new ESM wrapper, and the next launch throws `<sym> is not a function`. So the loader stages
 * `nativeDir/<addon>` into the per-version cache and probes the staged copy first, on Windows node_modules
 * installs only.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	cleanupStaleNativeVersions,
	initLoaderContext,
	nativeCacheHolders,
	prepareNativeVersionDir,
	resolveLoaderCandidates,
	shouldStageNodeModulesAddon,
	stageFileToVersionedDir,
} from "../native/loader-state.js";
import packageJson from "../package.json" with { type: "json" };
import { useTempDirs } from "./helpers/tnatives1";

const winNodeModulesNativeDir = "C:\\Users\\Admin\\node_modules\\@oh-my-pi\\pi-natives\\native";
const tempDir = useTempDirs();

describe("windows native addon staging", () => {
	it.each([
		["a Windows node_modules install", "win32", false, winNodeModulesNativeDir, true],
		// Rebuilds would be shadowed by a stale cache copy.
		["Windows workspace dev", "win32", false, "C:\\Users\\Admin\\dev\\oh-my-pi\\packages\\natives\\native", false],
		// The embedded-addon extractor already populates versionedDir.
		["a Windows compiled binary", "win32", true, winNodeModulesNativeDir, false],
		// bun's atomic rename works elsewhere.
		["linux", "linux", false, "/home/u/proj/node_modules/@oh-my-pi/pi-natives/native", false],
		["darwin", "darwin", false, "/home/u/proj/node_modules/@oh-my-pi/pi-natives/native", false],
	] as const)("staging for %s: %p", (_label, platform, isCompiledBinary, nativeDir, stage) => {
		expect(shouldStageNodeModulesAddon({ platform, isCompiledBinary, nativeDir })).toBe(stage);
	});

	it("probes staged candidates first, then the leaf package, then core nativeDir, never user data", () => {
		const versionedDir = "C:\\Users\\Admin\\.omp\\natives\\15.0.1";
		const userDataDir = "C:\\Users\\Admin\\AppData\\Local\\omp";
		const leafPackageDir = "C:\\Users\\Admin\\node_modules\\@oh-my-pi\\pi-natives-win32-x64";
		const execDir = "C:\\Users\\Admin\\node_modules\\.bin";
		const resolve = (leaf?: string) =>
			resolveLoaderCandidates({
				addonFilename: "pi_natives.win32-x64.node",
				isCompiledBinary: false,
				stageFromNodeModules: true,
				leafPackageDir: leaf,
				nativeDir: winNodeModulesNativeDir,
				execDir,
				versionedDir,
				userDataDir,
			});
		const addon = (dir: string) => path.join(dir, "pi_natives.win32-x64.node");

		// User data is reserved for compiled binaries; npm installs never hold the addon there.
		expect(resolve()).toEqual([versionedDir, winNodeModulesNativeDir, execDir].map(addon));
		expect(resolve(leafPackageDir)).toEqual(
			[versionedDir, leafPackageDir, winNodeModulesNativeDir, execDir].map(addon),
		);
	});

	it("classifies only Windows node_modules paths case-insensitively", () => {
		const leafPackageDir = "/tmp/node_modules/@oh-my-pi/pi-natives-darwin-arm64";
		const uppercaseNativeDir = "/tmp/NODE_MODULES/@oh-my-pi/pi-natives/native";
		const context = (platform: string, nativeDir: string) =>
			initLoaderContext({ platform, isCompiledBinary: false, nativeDir, leafPackageDir });
		const workspace = context("linux", "/tmp/oh-my-pi/packages/natives/native");
		const installed = context("linux", "/tmp/node_modules/@oh-my-pi/pi-natives/native");
		const uppercaseWorkspace = context("linux", uppercaseNativeDir);
		const uppercaseWindowsInstall = context("win32", uppercaseNativeDir);
		const leafCandidate = path.join(leafPackageDir, installed.addonFilename);

		expect(workspace).toMatchObject({ isWorkspaceLoad: true, leafPackageDir: null });
		expect(workspace.candidates).not.toContain(leafCandidate);
		expect(installed).toMatchObject({ isWorkspaceLoad: false, leafPackageDir });
		expect(installed.candidates[0]).toBe(leafCandidate);
		expect(uppercaseWorkspace).toMatchObject({ isWorkspaceLoad: true, leafPackageDir: null });
		expect(uppercaseWorkspace.candidates[0]).toBe(path.join(uppercaseNativeDir, uppercaseWorkspace.addonFilename));
		expect(uppercaseWindowsInstall).toMatchObject({
			isWorkspaceLoad: false,
			leafPackageDir,
			stageFromNodeModules: true,
		});
		expect(uppercaseWindowsInstall.candidates).toContain(
			path.join(leafPackageDir, uppercaseWindowsInstall.addonFilename),
		);
	});

	it("removes only older version directories after the current native version loads", async () => {
		const nativesDir = tempDir("omp-natives-cache-");
		const futureVersion = `${Number.parseInt(packageJson.version, 10) + 1}.0.0`;
		const [staleVersion, freshVersion] = ["15.10.11", "15.10.12"];
		for (const dir of [staleVersion, freshVersion, packageJson.version, futureVersion, "not-a-version"]) {
			await fs.promises.mkdir(path.join(nativesDir, dir));
		}
		await Bun.write(path.join(nativesDir, "README.txt"), "not a version directory");
		await fs.promises.utimes(path.join(nativesDir, staleVersion), new Date(0), new Date(0));
		await fs.promises.utimes(path.join(nativesDir, freshVersion), new Date(0), new Date(0));
		prepareNativeVersionDir(path.join(nativesDir, freshVersion));

		const removed = cleanupStaleNativeVersions({
			nativesDir,
			currentVersion: packageJson.version,
			inUse: () => false,
		});

		expect(removed.map(filePath => path.basename(filePath))).toEqual([staleVersion]);
		expect((await fs.promises.readdir(nativesDir)).sort()).toEqual(
			["README.txt", freshVersion, packageJson.version, futureVersion, "not-a-version"].sort(),
		);
	});

	it("keeps an in-use older release and skips probing it again within the grace period", async () => {
		const nativesDir = tempDir("omp-natives-cache-");
		const versionDir = path.join(nativesDir, "19.4.1");
		await fs.promises.mkdir(versionDir);
		await fs.promises.utimes(versionDir, 0, 0);
		const input = { nativesDir, currentVersion: "19.4.2" };

		expect(cleanupStaleNativeVersions({ ...input, inUse: () => true })).toEqual([]);
		const probed: string[] = [];
		const idle = (dir: string) => {
			probed.push(dir);
			return false;
		};
		expect(cleanupStaleNativeVersions({ ...input, inUse: idle })).toEqual([]);
		expect(probed).toEqual([]);

		await fs.promises.utimes(versionDir, 0, 0);
		expect(cleanupStaleNativeVersions({ ...input, inUse: idle })).toEqual([versionDir]);
		expect(probed).toEqual([versionDir]);
	});

	it.skipIf(process.platform === "win32")("reports the process mapping a cache file until it exits", async () => {
		const versionDir = path.join(tempDir("omp-natives-cache-"), "19.4.1");
		const addon = path.join(versionDir, "embedded-a", `pi_natives.${process.platform}-${process.arch}.node`);
		await Bun.write(addon, "native addon");
		const holder = Bun.spawn(
			[
				process.execPath,
				"--eval",
				`import { openSync } from "node:fs";
				const file = process.argv[1];
				const mapping = Bun.mmap(file, { shared: false });
				// Darwin's lsof can see open descriptors even for a non-image mmap.
				if (process.platform === "darwin") openSync(file);
				console.log("mapped:", mapping[0]);
				await Bun.stdin.text();
				console.log(mapping[0]);`,
				addon,
			],
			{ stdin: "pipe", stdout: "pipe" },
		);
		const output = holder.stdout.getReader();
		try {
			expect(new TextDecoder().decode((await output.read()).value)).toContain("mapped: 110");
			expect(nativeCacheHolders(versionDir).holders).toContain(holder.pid);
		} finally {
			holder.kill();
			await holder.exited;
			output.releaseLock();
		}
		expect(nativeCacheHolders(versionDir).holders).not.toContain(holder.pid);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("stages companion binaries by size and reuses a locked Windows target when rename loses a race", async () => {
		const root = tempDir("omp-v8-stage-");
		const srcDir = path.join(root, "node_modules");
		const versionedDir = path.join(root, "natives", "19.2.1");
		await fs.promises.mkdir(srcDir, { recursive: true });
		const filename = "omp_v8_eval.win32-x64.exe";
		const sourcePath = path.join(srcDir, filename);
		const targetPath = path.join(versionedDir, filename);
		await Bun.write(sourcePath, "companion-binary-payload");

		expect(stageFileToVersionedDir(sourcePath, versionedDir, filename)).toBe(targetPath);
		expect(await Bun.file(targetPath).text()).toBe("companion-binary-payload");

		// Simulate a second process failing `renameSync` with EBUSY because another
		// process already published and locked `targetPath` at the matching size.
		const raceVersionDir = path.join(root, "natives", "19.2.2");
		const raceTarget = path.join(raceVersionDir, filename);
		vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
			fs.mkdirSync(raceVersionDir, { recursive: true });
			fs.writeFileSync(raceTarget, "companion-binary-payload");
			const ebusy = Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
			throw ebusy;
		});

		expect(stageFileToVersionedDir(sourcePath, raceVersionDir, filename)).toBe(raceTarget);
		const leftovers = (await fs.promises.readdir(raceVersionDir)).filter(entry => entry.endsWith(".tmp"));
		expect(leftovers).toEqual([]);

		// Same-size but different-content staged file must be replaced, not reused.
		const tamperedVersionDir = path.join(root, "natives", "19.2.3");
		const tamperedTarget = path.join(tamperedVersionDir, filename);
		await fs.promises.mkdir(tamperedVersionDir, { recursive: true });
		await Bun.write(tamperedTarget, "TAMPERED!-binary-payload");
		expect(Buffer.byteLength("TAMPERED!-binary-payload")).toBe(Buffer.byteLength("companion-binary-payload"));
		expect(stageFileToVersionedDir(sourcePath, tamperedVersionDir, filename)).toBe(tamperedTarget);
		expect(await Bun.file(tamperedTarget).text()).toBe("companion-binary-payload");

		// In an EBUSY rename race, a same-size different-content target must NOT be reused.
		const badRaceVersionDir = path.join(root, "natives", "19.2.4");
		const badRaceTarget = path.join(badRaceVersionDir, filename);
		vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
			fs.mkdirSync(badRaceVersionDir, { recursive: true });
			fs.writeFileSync(badRaceTarget, "TAMPERED!-binary-payload");
			throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
		});
		expect(() => stageFileToVersionedDir(sourcePath, badRaceVersionDir, filename)).toThrow(/EBUSY/);
	});
});
