import { describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { buildLeafManifest, generateNpmPackages } from "../scripts/gen-npm-packages";
import { useTempDirs } from "./helpers/tnatives1";

const tempDir = useTempDirs();
const LEAF_FILES = ["*.node", "README.md", "LICENSE", "THIRD-PARTY-NOTICES.txt"];
const ALL_TAGS = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64", "win32-x64", "win32-arm64"];

/** A natives package dir at version 15.5.15 holding `files` (relative path → contents). */
async function packageWith(files: Record<string, string>, packageDir = tempDir("pi-natives-npm-")): Promise<string> {
	await Bun.write(path.join(packageDir, "package.json"), JSON.stringify({ version: "15.5.15" }));
	for (const name in files) await Bun.write(path.join(packageDir, name), files[name]);
	return packageDir;
}

describe("generated native npm leaf packages", () => {
	it.each([
		["linux-x64", "linux", "x64", ["pi_natives.linux-x64.node"]],
		["darwin-arm64", "darwin", "arm64", ["pi_natives.darwin-arm64.node"]],
	])("builds the %s leaf manifest exposing its addon files without package exports", (tag, os, cpu, files) => {
		const manifest = buildLeafManifest({ tag, os, cpu, files, version: "15.5.15" });
		expect(manifest).toMatchObject({
			name: `@oh-my-pi/pi-natives-${tag}`,
			version: "15.5.15",
			os: [os],
			cpu: [cpu],
			files: LEAF_FILES,
			author: "Stencil Labs, Inc.",
			license: "MIT",
			repository: { type: "git", url: "git+https://github.com/can1357/oh-my-pi.git", directory: "packages/natives" },
		});
		expect(manifest.main).toBe(`./${files[0]}`);
		expect("exports" in manifest).toBe(false);
	});

	it("generates every leaf package by copying present addon files", async () => {
		const addons = [
			"pi_natives.linux-x64.node",
			"pi_natives.linux-arm64.node",
			"pi_natives.darwin-x64.node",
			"pi_natives.darwin-arm64.node",
			"pi_natives.win32-x64.node",
			"pi_natives.win32-arm64.node",
		];
		const files: Record<string, string> = { LICENSE: "MIT payload\n", "THIRD-PARTY-NOTICES.txt": "Notice payload\n" };
		for (const addon of addons) files[`native/${addon}`] = addon;
		const packageDir = await packageWith(files);
		const leafFile = (name: string) => Bun.file(path.join(packageDir, "npm/linux-x64", name));

		const leaves = await generateNpmPackages({ packageDir });

		expect(leaves.map(leaf => leaf.tag)).toEqual(ALL_TAGS);
		expect(leaves.find(leaf => leaf.tag === "linux-x64")?.files).toEqual(addons.slice(0, 1));
		expect(await leafFile("pi_natives.linux-x64.node").text()).toBe("pi_natives.linux-x64.node");
		const manifest = await leafFile("package.json").json();
		expect(manifest).toMatchObject({ main: "./pi_natives.linux-x64.node", files: LEAF_FILES });
		expect("exports" in manifest).toBe(false);
		expect(await leafFile("LICENSE").text()).toBe("MIT payload\n");
		expect(await leafFile("THIRD-PARTY-NOTICES.txt").text()).toBe("Notice payload\n");
	});

	it("includes omp_v8_eval companion binaries when present while keeping the .node addon as main", async () => {
		const packageDir = await packageWith({
			LICENSE: "MIT payload\n",
			"THIRD-PARTY-NOTICES.txt": "Notice payload\n",
			"native/pi_natives.darwin-arm64.node": "addon-bytes",
			"native/omp_v8_eval.darwin-arm64": "v8-eval-bytes",
			"native/pi_natives.win32-arm64.node": "win-arm64-addon",
			"native/omp_v8_eval.win32-arm64.exe": "win-arm64-v8",
		});

		const leaves = await generateNpmPackages({ packageDir, tags: ["darwin-arm64", "win32-arm64"] });
		expect(leaves).toHaveLength(2);
		expect(leaves[0]?.files).toEqual(["pi_natives.darwin-arm64.node", "omp_v8_eval.darwin-arm64"]);
		expect(leaves[1]?.files).toEqual(["pi_natives.win32-arm64.node", "omp_v8_eval.win32-arm64.exe"]);
		expect(await Bun.file(path.join(packageDir, "npm/darwin-arm64/omp_v8_eval.darwin-arm64")).text()).toBe(
			"v8-eval-bytes",
		);
		expect(await Bun.file(path.join(packageDir, "npm/win32-arm64/omp_v8_eval.win32-arm64.exe")).text()).toBe(
			"win-arm64-v8",
		);
		const manifest = await Bun.file(path.join(packageDir, "npm/darwin-arm64/package.json")).json();
		expect(manifest.main).toBe("./pi_natives.darwin-arm64.node");
		expect(manifest.files).toEqual(["*.node", "omp_v8_eval.*", "README.md", "LICENSE", "THIRD-PARTY-NOTICES.txt"]);
		const winArmManifest = await Bun.file(path.join(packageDir, "npm/win32-arm64/package.json")).json();
		expect(winArmManifest.main).toBe("./pi_natives.win32-arm64.node");
		expect(winArmManifest.files).toEqual([
			"*.node",
			"omp_v8_eval.*",
			"README.md",
			"LICENSE",
			"THIRD-PARTY-NOTICES.txt",
		]);
	});

	it("refuses to stand in another notice for the natives package's own", async () => {
		const root = tempDir("pi-natives-npm-notice-");
		await Bun.write(path.join(root, "THIRD-PARTY-NOTICES.txt"), "Repository notice\n");
		const packageDir = await packageWith(
			{ "native/pi_natives.darwin-arm64.node": "darwin", LICENSE: "MIT payload\n" },
			path.join(root, "packages/natives"),
		);
		await expect(generateNpmPackages({ packageDir, tags: ["darwin-arm64"] })).rejects.toThrow(
			"Missing legal payload THIRD-PARTY-NOTICES.txt for generated native leaf darwin-arm64",
		);
	});

	it("reports missing leaves during dry runs without writing generated packages", async () => {
		const packageDir = await packageWith({ "native/pi_natives.darwin-arm64.node": "darwin" });
		const logSpy = spyOn(console, "log").mockImplementation(() => {});
		try {
			const leaves = await generateNpmPackages({ packageDir, dryRun: true });
			expect(leaves.filter(leaf => leaf.missing).map(leaf => leaf.tag)).toEqual(
				ALL_TAGS.filter(tag => tag !== "darwin-arm64"),
			);
			expect(await Bun.file(path.join(packageDir, "npm/darwin-arm64/package.json")).exists()).toBe(false);
		} finally {
			logSpy.mockRestore();
		}
	});
});
