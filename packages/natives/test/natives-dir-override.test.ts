import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { initLoaderContext, prepareNativeVersionDir } from "../native/loader-state.js";
import packageJson from "../package.json" with { type: "json" };
import { useTempDirs } from "./helpers/tnatives1";

const ENV_KEYS = [
	"HOME",
	"USERPROFILE",
	"PI_NATIVES_DIR",
	"XDG_DATA_HOME",
	"PI_NATIVE_VARIANT",
	"__PI_NATIVE_VARIANT_CACHE",
];
const tempDir = useTempDirs();
const versionedDir = () => initLoaderContext({ isCompiledBinary: true }).versionedDir;

describe("native addon directory override", () => {
	let tempRoot = "";
	let home = "";
	let xdgData = "";
	const originalEnv: Record<string, string | undefined> = {};

	beforeEach(async () => {
		for (const key of ENV_KEYS) {
			originalEnv[key] = process.env[key];
			delete process.env[key];
		}
		tempRoot = tempDir("omp-natives-dir-");
		home = path.join(tempRoot, "home");
		xdgData = path.join(tempRoot, "data");
		await fs.mkdir(home);
		await fs.mkdir(path.join(xdgData, "omp"), { recursive: true });
		process.env.HOME = home;
		process.env.USERPROFILE = home;
		process.env.PI_NATIVE_VARIANT = "baseline";
		vi.spyOn(os, "homedir").mockReturnValue(home);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		for (const key of ENV_KEYS) {
			if (originalEnv[key] === undefined) delete process.env[key];
			else process.env[key] = originalEnv[key];
		}
	});

	it("places the versioned cache outside a fresh HOME and takes precedence over initialized XDG", async () => {
		const shared = path.join(tempRoot, "shared");
		process.env.PI_NATIVES_DIR = ` ${shared} `;
		const dir = versionedDir();
		prepareNativeVersionDir(dir);

		expect(dir).toBe(path.join(shared, packageJson.version));
		process.env.XDG_DATA_HOME = xdgData;
		expect(versionedDir()).toBe(dir);
		expect(await fs.readdir(shared)).toEqual([packageJson.version]);
		expect(await fs.readdir(home)).toEqual([]);
		expect(await fs.readdir(path.join(xdgData, "omp"))).toEqual([]);
	});

	it.each([
		["~", []],
		[" ~/unused/../shared ", ["shared"]],
	])("expands the home-relative override %p before appending the package version", (override, segments) => {
		process.env.PI_NATIVES_DIR = override;
		expect(versionedDir()).toBe(path.join(home, ...segments, packageJson.version));
	});

	it.each([
		["empty", ""],
		["whitespace", " \t "],
		["relative", "relative/natives"],
	])("falls back to XDG when the override is %s", (_label, override) => {
		process.env.XDG_DATA_HOME = xdgData;
		process.env.PI_NATIVES_DIR = override;
		expect(versionedDir()).toBe(path.join(xdgData, "omp", "natives", packageJson.version));
	});
});
