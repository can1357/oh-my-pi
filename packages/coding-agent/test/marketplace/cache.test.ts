import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	getCachedPluginPath,
	isValidVersionForCache,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import {
	removeAbandonedStagingCopies,
	stagePluginCache,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace/cache";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";

describe("isValidVersionForCache", () => {
	it("accepts up to 128 chars without path separators or traversal", () => {
		for (const ok of ["1.0.0", "v2.0.0-beta.1", "1.0.0+build.42", "a".repeat(128)]) {
			expect(isValidVersionForCache(ok)).toBe(true);
		}
		for (const bad of ["a".repeat(129), "", "..", "1.0/0", "1.0\\0"]) expect(isValidVersionForCache(bad)).toBe(false);
	});
});

describe("marketplace public exports", () => {
	it("exposes only the cache helpers that do not need the cache lock", async () => {
		const marketplace = await import("@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace");
		const cacheNames = [
			"DEPENDENCY_INSTALL_ARGS",
			"cacheKeyIsPublished",
			"collectCacheKeys",
			"getCachedPluginPath",
			"getCachedPluginPrefix",
			"getPublishedCacheVersion",
			"isValidVersionForCache",
			"logicalCachePath",
			"pluginPathIdentity",
			"readDeclaredDependencies",
			"recordCacheRetirement",
			"removeAbandonedStagingCopies",
			"repairCachedPlugin",
			"stagePluginCache",
		];
		expect(cacheNames.filter(name => name in marketplace)).toEqual([
			"DEPENDENCY_INSTALL_ARGS",
			"getCachedPluginPath",
			"isValidVersionForCache",
			"readDeclaredDependencies",
		]);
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

describe("stagePluginCache", () => {
	let tmpDir: string;
	let cacheDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cache-test-"));
		cacheDir = path.join(tmpDir, "cache");
	});

	afterEach(() => {
		removeSyncWithRetries(tmpDir);
	});

	async function publish(source: string): Promise<string> {
		await using staged = await stagePluginCache(source, cacheDir, "HexRaysSA", "p", "1.0.0");
		return await staged.publish();
	}

	it("publishes a complete replacement through the same cache path", async () => {
		const source = path.join(tmpDir, "sources", "p");
		await fsp.mkdir(source, { recursive: true });
		await fsp.writeFile(path.join(source, "plugin.json"), "first");
		const key = await publish(source);
		await fsp.writeFile(path.join(key, "stale.txt"), "old only");

		await fsp.writeFile(path.join(source, "plugin.json"), "second");
		const next = await publish(source);
		expect(next).toBe(path.join(cacheDir, "HexRaysSA___p___1.0.0"));
		expect(await Bun.file(path.join(key, "plugin.json")).text()).toBe("second");
		expect(await Bun.file(path.join(key, "stale.txt")).exists()).toBe(false);
		expect((await fsp.readdir(cacheDir)).filter(entry => entry.startsWith(".stage-"))).toEqual([]);
	});

	// Only Unix leases leave a file in the cache; a Windows lease is a named mutex.
	it.skipIf(process.platform === "win32")(
		"removes the lease file a stopped install left and keeps the one a live install holds",
		async () => {
			const source = path.join(tmpDir, "sources", "p");
			await fsp.mkdir(source, { recursive: true });
			await fsp.writeFile(path.join(source, "plugin.json"), "{}");
			// This install stops after it publishes: it removes nothing more from the cache.
			const rm = fsp.rm;
			const stop = spyOn(fsp, "rm").mockImplementation(async (target, options) => {
				if (typeof target === "string" && path.dirname(target) === cacheDir) return;
				await rm(target, options);
			});
			try {
				await publish(source);
			} finally {
				stop.mockRestore();
			}

			const live = await stagePluginCache(source, cacheDir, "HexRaysSA", "p", "1.0.0");
			const unpublished = async () => (await fsp.readdir(cacheDir)).filter(entry => entry.startsWith(".stage-"));
			let beforeCleanup: string[];
			let afterCleanup: string[];
			try {
				await live.publish();
				beforeCleanup = await unpublished();
				await removeAbandonedStagingCopies(live.logicalPath);
				afterCleanup = await unpublished();
			} finally {
				await live[Symbol.asyncDispose]();
			}
			// The entry the cleanup keeps is the live install's: it goes when that install ends.
			expect({
				beforeCleanup: beforeCleanup.length,
				afterCleanup: afterCleanup.length,
				afterLiveInstall: await unpublished(),
			}).toEqual({ beforeCleanup: 2, afterCleanup: 1, afterLiveInstall: [] });
		},
	);
});
