import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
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
import { isEnoent, removeSyncWithRetries } from "@oh-my-pi/pi-utils";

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

	it("re-caching the same version drops stale files and deletes the old copy only after the new one is in place", async () => {
		const { source, cached } = await cacheSource("p");
		const staleFile = path.join(cached, "stale.txt");
		await fsp.writeFile(staleFile, "stale");
		await fsp.writeFile(path.join(source, "plugin.json"), "rebuilt");
		// A running session reads the cached plugin at any moment of a same-version reinstall.
		const readAfterRemoval: string[] = [];
		const rm = fsp.rm;
		const rmSpy = spyOn(fsp, "rm").mockImplementation(async (target, options) => {
			await rm(target, options);
			try {
				readAfterRemoval.push(await Bun.file(path.join(cached, "plugin.json")).text());
			} catch (err) {
				if (!isEnoent(err)) throw err;
				readAfterRemoval.push("missing");
			}
		});
		try {
			await cachePlugin(source, cacheDir, "HexRaysSA", "p", "1.0.0");
		} finally {
			rmSpy.mockRestore();
		}

		expect(readAfterRemoval).toEqual(["rebuilt"]);
		expect(fs.existsSync(staleFile)).toBe(false);
		expect(fs.readdirSync(cacheDir)).toEqual(["HexRaysSA___p___1.0.0"]);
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
