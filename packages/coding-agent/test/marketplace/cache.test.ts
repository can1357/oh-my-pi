import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	cachePlugin,
	cleanOrphanedCache,
	getCachedPluginPath,
	isCached,
	isValidVersionForCache,
	removeCachedPlugin,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";

describe("isValidVersionForCache", () => {
	it("accepts up to 128 chars without path separators or traversal", () => {
		for (const ok of ["1.0.0", "v2.0.0-beta.1", "1.0.0+build.42", "a".repeat(128)]) {
			expect(isValidVersionForCache(ok)).toBe(true);
		}
		for (const bad of ["a".repeat(129), "", "..", "1.0/0", "1.0\\0"]) expect(isValidVersionForCache(bad)).toBe(false);
	});
});

describe("getCachedPluginPath", () => {
	it.each([
		["a/b", "plugin", "1.0.0", /Invalid marketplace name/],
		["market", "bad plugin", "1.0.0", /Invalid plugin name/],
		["market", "plugin", "..", /Invalid version/],
	])("rejects %p / %p / %p", (market, plugin, version, error) => {
		expect(() => getCachedPluginPath("/cache", market, plugin, version)).toThrow(error);
	});
});

describe("plugin cache", () => {
	let tmpDir: string;
	let cacheDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cache-test-"));
		cacheDir = path.join(tmpDir, "cache");
	});

	afterEach(() => {
		removeSyncWithRetries(tmpDir);
	});

	async function cacheSource(name: string, version = "1.0.0"): Promise<{ source: string; cached: string }> {
		const source = path.join(tmpDir, "sources", name);
		await fsp.mkdir(source, { recursive: true });
		await fsp.writeFile(path.join(source, "plugin.json"), JSON.stringify({ name }));
		return { source, cached: await cachePlugin(source, cacheDir, "HexRaysSA", name, version) };
	}

	it("caches (mixed-case marketplace), reports, and removes an entry; removing a missing entry is a no-op", async () => {
		expect(isCached(cacheDir, "HexRaysSA", "p", "1.0.0")).toBe(false);
		const { cached } = await cacheSource("p");
		expect(cached).toBe(path.join(cacheDir, "HexRaysSA___p___1.0.0"));
		expect(fs.existsSync(path.join(cached, "plugin.json"))).toBe(true);
		expect(isCached(cacheDir, "HexRaysSA", "p", "1.0.0")).toBe(true);

		await removeCachedPlugin(cacheDir, "HexRaysSA", "p", "1.0.0");
		expect(isCached(cacheDir, "HexRaysSA", "p", "1.0.0")).toBe(false);
		await expect(removeCachedPlugin(cacheDir, "HexRaysSA", "p", "1.0.0")).resolves.toBeUndefined();
	});

	it("re-caching the same version publishes only the replacement files and keeps old copies readable", async () => {
		const { source, cached } = await cacheSource("p");
		const staleFile = path.join(cached, "stale.txt");
		await fsp.writeFile(staleFile, "old only");

		await fsp.writeFile(path.join(source, "plugin.json"), "second");
		const second = await cachePlugin(source, cacheDir, "HexRaysSA", "p", "1.0.0");
		await fsp.writeFile(path.join(source, "plugin.json"), "third");
		const third = await cachePlugin(source, cacheDir, "HexRaysSA", "p", "1.0.0");

		expect(new Set([cached, second, third]).size).toBe(3);
		expect(await Bun.file(staleFile).text()).toBe("old only");
		expect(await Bun.file(path.join(cached, "plugin.json")).json()).toEqual({ name: "p" });
		expect(await Bun.file(path.join(second, "plugin.json")).text()).toBe("second");
		expect(await Bun.file(path.join(third, "plugin.json")).text()).toBe("third");
		expect(await Bun.file(path.join(third, "stale.txt")).exists()).toBe(false);
	});

	it("removes only the legacy cache path and still finds a published generation", async () => {
		const { source, cached } = await cacheSource("p");
		const manifest = { name: "p", marker: "published replacement" };
		await fsp.writeFile(path.join(source, "plugin.json"), JSON.stringify(manifest));
		const generation = await cachePlugin(source, cacheDir, "HexRaysSA", "p", "1.0.0");
		expect(generation).not.toBe(cached);
		expect((await fsp.lstat(generation)).isDirectory()).toBe(true);
		expect(await Bun.file(path.join(generation, "plugin.json")).json()).toEqual(manifest);

		await removeCachedPlugin(cacheDir, "HexRaysSA", "p", "1.0.0");
		expect(fs.existsSync(cached)).toBe(false);
		expect(isCached(cacheDir, "HexRaysSA", "p", "1.0.0")).toBe(true);
		await expect(removeCachedPlugin(cacheDir, "HexRaysSA", "p", "1.0.0")).resolves.toBeUndefined();
		expect(await Bun.file(path.join(generation, "plugin.json")).json()).toEqual(manifest);
	});

	it("cleanOrphanedCache removes entries not in installedPaths", async () => {
		expect(await cleanOrphanedCache(cacheDir, new Set())).toEqual({ removed: 0 });
		const { cached: pathA } = await cacheSource("plugin-a");
		await cacheSource("plugin-b", "2.0.0");

		expect(await cleanOrphanedCache(cacheDir, new Set([pathA]))).toEqual({ removed: 1 });
		expect(fs.existsSync(pathA)).toBe(true);
		expect(isCached(cacheDir, "HexRaysSA", "plugin-b", "2.0.0")).toBe(false);

		expect(await cleanOrphanedCache(cacheDir, new Set())).toEqual({ removed: 1 });
		expect(fs.readdirSync(cacheDir)).toHaveLength(0);
	});
});
