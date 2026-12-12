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

	it("keeps aliased references and sweeps only real version directories", async () => {
		const { cached: active } = await cacheSource("plugin-a");
		const { cached: unused } = await cacheSource("plugin-b");
		const alias = path.join(tmpDir, "alias");
		await fsp.symlink(cacheDir, alias, "junction");
		const versionLink = getCachedPluginPath(cacheDir, "HexRaysSA", "plugin-c", "1.0.0");
		await fsp.symlink(active, versionLink, "junction");
		const versionFile = getCachedPluginPath(cacheDir, "HexRaysSA", "plugin-d", "1.0.0");
		await Bun.write(versionFile, "keep");
		const unrelated = path.join(cacheDir, "user-notes");
		await fsp.mkdir(unrelated);

		const reference = path.join(alias, path.basename(active));
		expect(await cleanOrphanedCache(cacheDir, new Set([reference]))).toEqual({ removed: 1 });
		expect(fs.existsSync(unused)).toBe(false);
		for (const file of [active, versionLink, versionFile, unrelated]) {
			expect(fs.existsSync(file)).toBe(true);
		}
	});

	it("retains referenced cache versions and collects orphans with swap-like suffixes", async () => {
		const { cached: active } = await cacheSource("p", "1.0.0.previous-123");
		const { cached: unused } = await cacheSource("p", "1.0.0.staging-456");
		expect(active).toBe(path.join(cacheDir, "HexRaysSA___p___1.0.0.previous-123"));
		expect(unused).toBe(path.join(cacheDir, "HexRaysSA___p___1.0.0.staging-456"));

		expect(await cleanOrphanedCache(cacheDir, new Set([active]), "p@HexRaysSA")).toEqual({ removed: 1 });
		expect(fs.existsSync(path.join(active, "plugin.json"))).toBe(true);
		expect(fs.existsSync(unused)).toBe(false);

		expect(await cleanOrphanedCache(cacheDir, new Set())).toEqual({ removed: 1 });
		expect(fs.existsSync(active)).toBe(false);
	});

	it.each(["publish", "rollback"] as const)("preserves both copies during an older CLI's %s", async outcome => {
		const { cached } = await cacheSource("p");
		const suffix = Date.now();
		const staged = `${cached}.staging-${suffix}`;
		const previous = `${cached}.previous-${suffix}`;
		await Bun.write(path.join(staged, "plugin.json"), JSON.stringify({ name: "replacement" }));
		await fsp.rename(cached, previous);

		const { cached: orphan } = await cacheSource("p", "0.9.0");
		const scope = outcome === "publish" ? "p@HexRaysSA" : undefined;
		expect(await cleanOrphanedCache(cacheDir, new Set([cached]), scope)).toEqual({ removed: 1 });
		expect(fs.existsSync(orphan)).toBe(false);
		expect(await Bun.file(path.join(staged, "plugin.json")).json()).toEqual({ name: "replacement" });
		expect(await Bun.file(path.join(previous, "plugin.json")).json()).toEqual({ name: "p" });
		await fsp.rename(outcome === "publish" ? staged : previous, cached);
		expect(await Bun.file(path.join(cached, "plugin.json")).json()).toEqual({
			name: outcome === "publish" ? "replacement" : "p",
		});
	});

	it("keeps live swap copies during cleanup and restores the old cache if promotion fails", async () => {
		const { source, cached } = await cacheSource("p");
		const { cached: orphan } = await cacheSource("p", "1.0.0.staging-456");
		await fsp.writeFile(path.join(source, "plugin.json"), "rebuilt");

		const promotionError = new Error("Cannot promote staged cache");
		const rename = fsp.rename;
		const renameSpy = spyOn(fsp, "rename").mockImplementation(async (from, to) => {
			if (to === cached && path.basename(String(from)).startsWith(".staging-")) throw promotionError;
			await rename(from, to);
			if (from !== cached) return;

			// The previous copy has just moved aside, and the staged copy has not been promoted yet.
			expect(await cleanOrphanedCache(cacheDir, new Set())).toEqual({ removed: 1 });
			expect(fs.existsSync(orphan)).toBe(false);
			expect(fs.readdirSync(cacheDir).sort()).toEqual([
				expect.stringMatching(/^\.previous-/),
				expect.stringMatching(/^\.staging-/),
			]);
		});
		try {
			await expect(cachePlugin(source, cacheDir, "HexRaysSA", "p", "1.0.0")).rejects.toBe(promotionError);
		} finally {
			renameSpy.mockRestore();
		}

		expect(fs.readdirSync(cacheDir)).toEqual([path.basename(cached)]);
		expect(await Bun.file(path.join(cached, "plugin.json")).json()).toEqual({ name: "p" });
	});
});
