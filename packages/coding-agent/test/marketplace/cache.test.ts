import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	getCachedPluginPath,
	isValidVersionForCache,
	stagePluginCache,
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

	it("publishes the first copy at the logical path and same-version replacements beside the earlier copies", async () => {
		const source = path.join(tmpDir, "sources", "p");
		await fsp.mkdir(source, { recursive: true });
		await fsp.writeFile(path.join(source, "plugin.json"), "first");
		const first = await publish(source);
		expect(first).toBe(getCachedPluginPath(cacheDir, "HexRaysSA", "p", "1.0.0"));
		const staleFile = path.join(first, "stale.txt");
		await fsp.writeFile(staleFile, "old only");

		await fsp.writeFile(path.join(source, "plugin.json"), "second");
		const second = await publish(source);
		await fsp.writeFile(path.join(source, "plugin.json"), "third");
		const third = await publish(source);

		// Only the three published copies remain: no staging directory is left behind.
		expect((await fsp.readdir(cacheDir)).sort()).toEqual([first, second, third].map(p => path.basename(p)).sort());
		expect(new Set([first, second, third]).size).toBe(3);
		expect(await Bun.file(staleFile).text()).toBe("old only");
		expect(await Bun.file(path.join(first, "plugin.json")).text()).toBe("first");
		expect(await Bun.file(path.join(second, "plugin.json")).text()).toBe("second");
		expect(await Bun.file(path.join(third, "plugin.json")).text()).toBe("third");
		expect(await Bun.file(path.join(third, "stale.txt")).exists()).toBe(false);
	});
});
