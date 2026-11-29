import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	detectCompiledBinary,
	getAddonFilenames,
	resolveLoaderCandidates,
	resolveRuntimeCandidates,
} from "../native/loader-state.js";
import { useTempDirs } from "./helpers/tnatives1";

const VERSION = "19.0.1";
const TAG = `${process.platform}-${process.arch}`;
const LEAF_PACKAGE = `@oh-my-pi/pi-natives-${TAG}`;
const ADDON = `pi_natives.${TAG}.node`;
const tempDir = useTempDirs();

describe("native loader candidate resolution", () => {
	// A standalone binary sees no `PI_COMPILED` (`--define` skips property accesses) and keeps build-host
	// `__filename`s, so the embedded-addon module (a `null` stub outside `--compile`) is the authoritative signal.
	it.each([
		[
			"a populated embedded addon without env or url markers",
			{
				embeddedAddon: {
					platformTag: "linux-x64",
					version: "14.5.2",
					files: [
						{
							variant: "modern" as const,
							filename: "pi_natives.linux-x64-modern.node",
							size: 1,
							hash: "0000000000000001",
							zstdPath: "/$bunfs/root/pi_natives.linux-x64-modern-a1b2c3d4.node.zst",
						},
					],
				},
				env: {},
				importMetaUrl: "/home/u/build-host/packages/natives/native/index.js",
			},
			true,
		],
		[
			"no markers at all",
			{ embeddedAddon: null, env: {}, importMetaUrl: "/home/u/dev/packages/natives/native/index.js" },
			false,
		],
		[
			"a PI_COMPILED=1 override",
			{ embeddedAddon: null, env: { PI_COMPILED: "1" }, importMetaUrl: "/anywhere" },
			true,
		],
		["a bunfs import.meta.url", { embeddedAddon: null, env: {}, importMetaUrl: "file:///$bunfs/root/cli" }, true],
	])("detects compiled-binary mode from %s", (_label, input, compiled) => {
		expect(detectCompiledBinary(input)).toBe(compiled);
	});

	it("places embedded-extracted candidates ahead of build-host candidates for linux-x64 standalone", () => {
		const versionedDir = "/home/u/.omp/natives/14.5.2";
		const userDataDir = "/home/u/.local/bin";
		const nativeDir = "/build-host/packages/natives/native";
		const candidates = resolveLoaderCandidates({
			addonFilenames: getAddonFilenames({ tag: "linux-x64", arch: "x64", variant: "modern" }),
			isCompiledBinary: true,
			nativeDir,
			execDir: userDataDir,
			versionedDir,
			userDataDir,
		});
		const versionedModern = path.join(versionedDir, "pi_natives.linux-x64-modern.node");
		// Extraction lands in ~/.omp/natives/<v>; `omp update` writes the binary to ~/.local/bin on linux.
		expect(candidates).toContain(versionedModern);
		expect(candidates).toContain(path.join(versionedDir, "pi_natives.linux-x64-baseline.node"));
		expect(candidates).toContain(path.join(userDataDir, "pi_natives.linux-x64-modern.node"));
		expect(candidates.indexOf(versionedModern)).toBeLessThan(
			candidates.indexOf(path.join(nativeDir, "pi_natives.linux-x64-modern.node")),
		);
	});

	it("prefers the platform leaf package, if installed, ahead of core nativeDir candidates", () => {
		const leafPackageDir = "/app/node_modules/@oh-my-pi/pi-natives-linux-x64";
		const nativeDir = "/app/node_modules/@oh-my-pi/pi-natives/native";
		const execDir = "/app/node_modules/.bin";
		const addonFilenames = getAddonFilenames({ tag: "linux-x64", arch: "x64", variant: "baseline" });
		const resolve = (leaf?: string) =>
			resolveLoaderCandidates({
				addonFilenames,
				isCompiledBinary: false,
				leafPackageDir: leaf,
				nativeDir,
				execDir,
				versionedDir: "/home/u/.omp/natives/15.5.15",
				userDataDir: "/home/u/.local/bin",
			});

		const candidates = resolve(leafPackageDir);
		const leafBaseline = path.join(leafPackageDir, "pi_natives.linux-x64-baseline.node");
		expect(candidates).toContain(leafBaseline);
		expect(candidates.indexOf(leafBaseline)).toBeLessThan(
			candidates.indexOf(path.join(nativeDir, "pi_natives.linux-x64-baseline.node")),
		);
		expect(resolve()).toEqual(
			addonFilenames.flatMap(filename => [path.join(nativeDir, filename), path.join(execDir, filename)]),
		);
	});

	it("never probes the shared version-directory paths when the binary embeds its own addon", () => {
		// A file there may come from any build of this version and passes the release-version check.
		const versionedDir = "/home/u/.omp/natives/18.20.2";
		const userData = "/home/u/.local/bin/pi_natives.linux-x64-modern.node";
		const candidates = [path.join(versionedDir, "pi_natives.linux-x64-modern.node"), userData];
		const own = [
			path.join(versionedDir, "embedded-aaaa", "pi_natives.linux-x64-modern.node"),
			path.join(versionedDir, "embedded-bbbb", "pi_natives.linux-x64-baseline.node"),
		];
		const resolve = (hasEmbedded: boolean, embedded: string[]) =>
			resolveRuntimeCandidates({ candidates, versionedDir, hasEmbedded, embedded, staged: null });

		expect(resolve(true, own)).toEqual([...own, userData]);
		// Extraction failed: only non-cache locations remain.
		expect(resolve(true, [])).toEqual([userData]);
		// Without an embedded addon the version directory is still a valid source.
		expect(resolve(false, [])).toEqual(candidates);
	});
});

/**
 * A release run from bun's install cache has no `node_modules` segment; its leaf is a version-pinned sibling:
 *   <cache>/@oh-my-pi/pi-natives@<ver>@@@1/        core, manifest declares the leaf
 *   <cache>/@oh-my-pi/pi-natives-<tag>@<ver>@@@1/  leaf, holds the addon
 * Each layout imports its own loader copy, so `import.meta.url` is the layout's path.
 */
describe("platform leaf beside a bun-cache copy of the core package", () => {
	/** Lays out a core package at `coreDir` and a leaf at `leafDir`; returns the addon paths its loader lists. */
	async function candidatesFor(coreDir: string, leafDir: string, declaresLeaf: boolean): Promise<string[]> {
		const native = path.join(coreDir, "native");
		fs.mkdirSync(native, { recursive: true });
		const manifest = { name: "@oh-my-pi/pi-natives", version: VERSION };
		const optional = declaresLeaf ? { optionalDependencies: { [LEAF_PACKAGE]: VERSION } } : {};
		fs.writeFileSync(path.join(coreDir, "package.json"), JSON.stringify({ ...manifest, ...optional }));
		for (const file of ["loader-state.js", "embedded-addon.js", "version-sentinel.js"]) {
			fs.copyFileSync(path.join(import.meta.dir, "..", "native", file), path.join(native, file));
		}
		fs.mkdirSync(leafDir, { recursive: true });
		// `require.resolve` finds a package only through its package.json, as for an installed leaf.
		fs.writeFileSync(path.join(leafDir, "package.json"), JSON.stringify({ name: LEAF_PACKAGE, version: VERSION }));
		fs.writeFileSync(path.join(leafDir, ADDON), "");
		// Dynamic: each layout's loader copy is the module under test.
		const { initLoaderContext } = await import(path.join(native, "loader-state.js"));
		return initLoaderContext().candidates;
	}

	it.each([
		["lists the leaf's addon", `pi-natives-${TAG}@${VERSION}@@@1`, true],
		["ignores a foreign-version sibling", `pi-natives-${TAG}@18.9.0@@@1`, false],
	])("%s", async (_label, leafName, listed) => {
		const scope = path.join(fs.realpathSync(tempDir("natives-leaf-layout-")), "@oh-my-pi");
		const leaf = path.join(scope, leafName);
		const candidates = await candidatesFor(path.join(scope, `pi-natives@${VERSION}@@@1`), leaf, true);
		expect(candidates.includes(path.join(leaf, ADDON))).toBe(listed);
	});

	it("still skips the leaf for a checkout, whose manifest declares none", async () => {
		const root = fs.realpathSync(tempDir("natives-leaf-layout-"));
		const leaf = path.join(root, "checkout", "node_modules", LEAF_PACKAGE);
		const candidates = await candidatesFor(path.join(root, "checkout", "packages", "natives"), leaf, false);
		expect(candidates).not.toContain(path.join(leaf, ADDON));
	});
});
