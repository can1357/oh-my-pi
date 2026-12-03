import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import packageJson from "../package.json" with { type: "json" };

const sourceDir = path.resolve(import.meta.dir, "../native");
const filename = `pi_natives.${process.platform}-${process.arch}${process.arch === "x64" ? "-baseline" : ""}.node`;

describe("workspace native cache fallback", () => {
	let root: string;
	let nativeDir: string;
	let cache: string;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "natives-workspace-cache-"));
		nativeDir = path.join(root, "package/native");
		cache = path.join(root, "cache");
		await fs.mkdir(nativeDir, { recursive: true });
		for (const name of ["loader-state.js", "version-sentinel.js", "embedded-addon.js"]) {
			await fs.copyFile(path.join(sourceDir, name), path.join(nativeDir, name));
		}
		await Bun.write(path.join(root, "package/package.json"), JSON.stringify(packageJson));
	});

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	async function addon(dir: string) {
		await fs.mkdir(dir, { recursive: true });
		const target = path.join(dir, filename);
		await Bun.write(target, "fixture");
		return target;
	}

	function candidates() {
		// Each subprocess imports a runtime-created loader with its own HOME/cache.
		const script = `
			import { initLoaderContext } from ${JSON.stringify(path.join(nativeDir, "loader-state.js"))};
			console.log(JSON.stringify(initLoaderContext().candidates));
		`;
		const child = Bun.spawnSync([process.execPath, "--eval", script], {
			env: { ...process.env, PI_COMPILED: "", PI_NATIVES_DIR: cache, PI_NATIVE_VARIANT: "baseline" },
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(child.exitCode).toBe(0);
		return JSON.parse(child.stdout.toString()) as string[];
	}

	function load() {
		const script = `
			import { loadNative } from ${JSON.stringify(path.join(nativeDir, "loader-state.js"))};
			loadNative();
		`;
		return Bun.spawnSync([process.execPath, "--eval", script], {
			env: { ...process.env, PI_COMPILED: "", PI_NATIVES_DIR: cache, PI_NATIVE_VARIANT: "baseline" },
			stdout: "pipe",
			stderr: "pipe",
		});
	}

	it("names the prebuilt directory and override when nothing loads", () => {
		const child = load();
		expect(child.exitCode).not.toBe(0);
		expect(child.stderr.toString()).toContain(path.join(cache, packageJson.version));
		expect(child.stderr.toString()).toContain("PI_NATIVES_DIR");
	});

	it.each(["", "embedded-123abc"])("discovers the matching release in cache subdirectory %s", async subdir => {
		const cached = await addon(path.join(cache, packageJson.version, subdir));
		expect(candidates()).toContain(cached);
	});

	it("keeps every local variant ahead of cached addons", async () => {
		const local = await addon(nativeDir);
		const cached = await addon(path.join(cache, packageJson.version, "embedded-123abc"));
		const paths = candidates();
		expect(paths.indexOf(local)).toBeGreaterThanOrEqual(0);
		expect(paths.indexOf(cached)).toBeGreaterThan(paths.indexOf(local));
	});

	it("ignores another release and unrelated nested directories", async () => {
		const other = await addon(path.join(cache, "999.0.0", "embedded-123abc"));
		const unrelated = await addon(path.join(cache, packageJson.version, "unrelated"));
		const paths = candidates();
		expect(paths).not.toContain(other);
		expect(paths).not.toContain(unrelated);
	});

	it("tolerates a missing cache directory", () => {
		expect(candidates()).toContain(path.join(nativeDir, filename));
	});
});
