/**
 * On Windows `bun install -g` cannot overwrite the addon a running `omp` holds open, keeps the old binary
 * next to the new ESM wrapper, and the next launch throws `<sym> is not a function`. So the loader stages
 * `nativeDir/<addon>` into the per-version cache and probes the staged copy first, on Windows node_modules
 * installs only.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	cleanupStaleNativeVersions,
	getAddonFilenames,
	initLoaderContext,
	prepareNativeVersionDir,
	resolveLoaderCandidates,
	shouldStageNodeModulesAddon,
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
		const resolve = (leaf?: string) =>
			resolveLoaderCandidates({
				addonFilenames: getAddonFilenames({ tag: "win32-x64", arch: "x64", variant: "baseline" }),
				isCompiledBinary: false,
				stageFromNodeModules: true,
				leafPackageDir: leaf,
				nativeDir: winNodeModulesNativeDir,
				execDir: "C:\\Users\\Admin\\node_modules\\.bin",
				versionedDir,
				userDataDir,
			});
		const baseline = (dir: string) => path.join(dir, "pi_natives.win32-x64-baseline.node");

		const staged = resolve();
		expect(staged).toContain(path.join(versionedDir, "pi_natives.win32-x64.node"));
		expect(staged.indexOf(baseline(versionedDir))).toBeLessThan(staged.indexOf(baseline(winNodeModulesNativeDir)));
		// User data is reserved for compiled binaries; npm installs never hold the addon there.
		expect(staged).not.toContain(baseline(userDataDir));

		const withLeaf = resolve(leafPackageDir);
		expect(withLeaf.indexOf(baseline(versionedDir))).toBeLessThan(withLeaf.indexOf(baseline(leafPackageDir)));
		expect(withLeaf.indexOf(baseline(leafPackageDir))).toBeLessThan(
			withLeaf.indexOf(baseline(winNodeModulesNativeDir)),
		);
	});

	it("classifies only Windows node_modules paths case-insensitively", () => {
		const leafPackageDir = "/tmp/node_modules/@oh-my-pi/pi-natives-darwin-arm64";
		const uppercaseNativeDir = "/tmp/NODE_MODULES/@oh-my-pi/pi-natives/native";
		const variantCacheKey = "__PI_NATIVE_VARIANT_CACHE";
		const previousVariantCache = process.env[variantCacheKey];
		const context = (platform: string, nativeDir: string) =>
			initLoaderContext({ platform, isCompiledBinary: false, nativeDir, leafPackageDir });
		try {
			const workspace = context("linux", "/tmp/oh-my-pi/packages/natives/native");
			const installed = context("linux", "/tmp/node_modules/@oh-my-pi/pi-natives/native");
			const uppercaseWorkspace = context("linux", uppercaseNativeDir);
			const uppercaseWindowsInstall = context("win32", uppercaseNativeDir);
			const leafCandidate = path.join(leafPackageDir, installed.addonFilenames[0]);

			expect(workspace).toMatchObject({ isWorkspaceLoad: true, leafPackageDir: null });
			expect(workspace.candidates).not.toContain(leafCandidate);
			expect(installed).toMatchObject({ isWorkspaceLoad: false, leafPackageDir });
			expect(installed.candidates[0]).toBe(leafCandidate);
			expect(uppercaseWorkspace).toMatchObject({ isWorkspaceLoad: true, leafPackageDir: null });
			expect(uppercaseWorkspace.candidates[0]).toBe(
				path.join(uppercaseNativeDir, uppercaseWorkspace.addonFilenames[0]),
			);
			expect(uppercaseWindowsInstall).toMatchObject({
				isWorkspaceLoad: false,
				leafPackageDir,
				stageFromNodeModules: true,
			});
			expect(uppercaseWindowsInstall.candidates).toContain(
				path.join(leafPackageDir, uppercaseWindowsInstall.addonFilenames[0]),
			);
		} finally {
			if (previousVariantCache === undefined) delete process.env[variantCacheKey];
			else process.env[variantCacheKey] = previousVariantCache;
		}
	});

	it("removes only older version directories after the current native version loads", async () => {
		const nativesDir = tempDir("omp-natives-cache-");
		const futureVersion = `${Number.parseInt(packageJson.version, 10) + 1}.0.0`;
		const [staleVersion, freshVersion] = ["15.10.11", "15.10.12"];
		for (const dir of [staleVersion, freshVersion, packageJson.version, futureVersion, "not-a-version"]) {
			await fs.mkdir(path.join(nativesDir, dir));
		}
		await Bun.write(path.join(nativesDir, "README.txt"), "not a version directory");
		await fs.utimes(path.join(nativesDir, staleVersion), new Date(0), new Date(0));
		await fs.utimes(path.join(nativesDir, freshVersion), new Date(0), new Date(0));
		prepareNativeVersionDir(path.join(nativesDir, freshVersion));

		const removed = cleanupStaleNativeVersions({ nativesDir, currentVersion: packageJson.version });

		expect(removed.map(filePath => path.basename(filePath))).toEqual([staleVersion]);
		expect((await fs.readdir(nativesDir)).sort()).toEqual(
			["README.txt", freshVersion, packageJson.version, futureVersion, "not-a-version"].sort(),
		);
	});
});
