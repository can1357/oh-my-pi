import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
	InstalledPluginEntry,
	MarketplaceRegistryEntry,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import {
	addInstalledPlugin,
	addMarketplaceEntry,
	buildPluginId,
	getInstalledPlugin,
	getMarketplaceEntry,
	isValidNameSegment,
	parsePluginId,
	readInstalledPluginsRegistry,
	readMarketplacesRegistry,
	removeInstalledPlugin,
	removeMarketplaceEntry,
	writeInstalledPluginsRegistry,
	writeMarketplacesRegistry,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";

const MARKET: MarketplaceRegistryEntry = {
	name: "test-market",
	sourceType: "github",
	sourceUri: "owner/repo",
	catalogPath: "/tmp/market/catalog.json",
	addedAt: "2025-01-01T00:00:00.000Z",
	updatedAt: "2025-01-01T00:00:00.000Z",
};

const PLUGIN: InstalledPluginEntry = {
	scope: "user",
	installPath: "/tmp/plugins/cache/mkt--plug--1.0.0",
	version: "1.0.0",
	installedAt: "2025-01-01T00:00:00.000Z",
	lastUpdated: "2025-01-01T00:00:00.000Z",
};

describe("plugin IDs", () => {
	it("isValidNameSegment accepts any-case alphanumerics with inner hyphens up to 64 chars", () => {
		for (const ok of ["hello", "a1-b2-c3", "HexRaysSA", "a".repeat(64)]) expect(isValidNameSegment(ok)).toBe(true);
		for (const bad of ["", "my plugin", "my@plugin", "my/plugin", "-leading", "trailing-", "a".repeat(65)]) {
			expect(isValidNameSegment(bad)).toBe(false);
		}
	});

	it("buildPluginId round-trips through parsePluginId and rejects invalid input", () => {
		expect(buildPluginId("my-plugin", "my-market")).toBe("my-plugin@my-market");
		expect(parsePluginId("my-plugin@my-market")).toEqual({ name: "my-plugin", marketplace: "my-market" });
		expect(() => buildPluginId("bad name", "market")).toThrow(/Invalid plugin name/);
		expect(() => buildPluginId("ok", "Bad Market")).toThrow(/Invalid marketplace name/);
		// 64 + "@" + 64 = 129 > 128
		expect(() => buildPluginId("a".repeat(64), "b".repeat(64))).toThrow(/exceeds 128/);
	});

	it.each(["no-at-sign", "@market", "plugin@", "bad name@market", "plugin@bad name"])(
		"parsePluginId(%p) → null",
		id => {
			expect(parsePluginId(id)).toBeNull();
		},
	);
});

describe("registry CRUD", () => {
	it("adds, gets, and removes marketplace entries", () => {
		const other = { ...MARKET, name: "other" };
		let reg = addMarketplaceEntry({ version: 1, marketplaces: [] }, MARKET);
		expect(getMarketplaceEntry(reg, "test-market")).toEqual(MARKET);
		expect(() => addMarketplaceEntry(reg, MARKET)).toThrow(/already exists/);

		reg = removeMarketplaceEntry(addMarketplaceEntry(reg, other), "test-market");
		expect(getMarketplaceEntry(reg, "test-market")).toBeUndefined();
		expect(getMarketplaceEntry(reg, "other")).toEqual(other);
		expect(() => removeMarketplaceEntry(reg, "ghost")).toThrow(/not found/);
	});

	it("appends installed entries per ID and removes all entries for an ID", () => {
		const v2 = { ...PLUGIN, version: "2.0.0" };
		const other = { ...PLUGIN, installPath: "/other" };
		let reg = addInstalledPlugin({ version: 2, plugins: {} }, "plug@mkt", PLUGIN);
		reg = addInstalledPlugin(reg, "plug@mkt", v2);
		reg = addInstalledPlugin(reg, "other@other", other);
		expect(getInstalledPlugin(reg, "plug@mkt")).toEqual([PLUGIN, v2]);

		reg = removeInstalledPlugin(reg, "plug@mkt");
		expect(getInstalledPlugin(reg, "plug@mkt")).toBeUndefined();
		expect(getInstalledPlugin(reg, "other@other")).toEqual([other]);
		expect(() => removeInstalledPlugin(reg, "ghost@nowhere")).toThrow(/not found/);
	});
});

describe("registry file I/O", () => {
	let tmpDir: string;
	let marketplacesPath: string;
	let installedPath: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mkt-test-"));
		marketplacesPath = path.join(tmpDir, "marketplaces.json");
		installedPath = path.join(tmpDir, "installed_plugins.json");
	});

	afterEach(() => {
		removeSyncWithRetries(tmpDir);
	});

	it("reads empty registries from missing or malformed files", async () => {
		expect(await readMarketplacesRegistry(marketplacesPath)).toEqual({ version: 1, marketplaces: [] });
		expect(await readInstalledPluginsRegistry(installedPath)).toEqual({ version: 2, plugins: {} });
		await Bun.write(marketplacesPath, "not json{{{");
		await Bun.write(installedPath, "}{broken");
		expect(await readMarketplacesRegistry(marketplacesPath)).toEqual({ version: 1, marketplaces: [] });
		expect(await readInstalledPluginsRegistry(installedPath)).toEqual({ version: 2, plugins: {} });
	});

	it.each([1, 2])("preserves a readable registry after %i Windows replacement denials", async denials => {
		const original = { version: 2 as const, plugins: { "plug@mkt": [PLUGIN] } };
		await writeInstalledPluginsRegistry(installedPath, original);
		const updated = removeInstalledPlugin(original, "plug@mkt");
		const rename = fs.promises.rename;
		let remaining: number = denials;
		const fault = spyOn(fs.promises, "rename").mockImplementation(async (source, target) => {
			if (target === installedPath && String(source).endsWith(".tmp") && remaining > 0) {
				remaining--;
				throw Object.assign(new Error("destination in use"), { code: "EPERM" });
			}
			await rename(source, target);
		});
		try {
			const write = writeInstalledPluginsRegistry(installedPath, updated);
			if (denials === 1) await write;
			else await expect(write).rejects.toThrow("destination in use");
			expect(remaining).toBe(0);
			expect(await readInstalledPluginsRegistry(installedPath, "required")).toEqual(
				denials === 1 ? updated : original,
			);
			expect(fs.readdirSync(tmpDir)).toEqual(["installed_plugins.json"]);
		} finally {
			fault.mockRestore();
		}
	});

	it("round-trips both registries with unknown fields and leaves no .tmp file behind", async () => {
		const marketplaces = { version: 1 as const, marketplaces: [MARKET] };
		await writeMarketplacesRegistry(marketplacesPath, marketplaces);
		expect(await readMarketplacesRegistry(marketplacesPath)).toEqual(marketplaces);

		const withExtra = { ...PLUGIN, someExtraField: "preserved" };
		const installed = { version: 2 as const, plugins: { "plug@mkt": [withExtra] } };
		await writeInstalledPluginsRegistry(installedPath, installed);
		expect(await readInstalledPluginsRegistry(installedPath)).toEqual(installed);
		expect(fs.existsSync(`${installedPath}.tmp`)).toBe(false);
	});
});
