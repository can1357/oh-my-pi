import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	MarketplaceManager,
	readInstalledPluginsRegistry,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import { runMarketplaceAutoUpdate } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace-auto-update";
import * as piUtils from "@oh-my-pi/pi-utils";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

describe("runMarketplaceAutoUpdate", () => {
	let root: string;
	let projectRegistry: string;
	let manager: MarketplaceManager;

	const installedRegistry = () => path.join(root, "plugins", "installed_plugins.json");

	const publish = (name: string, version: string) =>
		Bun.write(
			path.join(root, "mkt", "plugins", name, ".claude-plugin", "plugin.json"),
			JSON.stringify({ name, version }),
		);

	const run = (autoUpdate: "off" | "notify" | "auto") =>
		runMarketplaceAutoUpdate({
			autoUpdate,
			resolveActiveProjectRegistryPath: async () => projectRegistry,
			clearPluginRootsCache: () => {},
		});

	async function installedVersion(pluginId: string): Promise<string | undefined> {
		return (await readInstalledPluginsRegistry(installedRegistry())).plugins[pluginId]?.[0]?.version;
	}

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-auto-update-"));
		projectRegistry = path.join(root, "project", "installed_plugins.json");
		vi.spyOn(piUtils, "getPluginsDir").mockReturnValue(path.join(root, "plugins"));
		vi.spyOn(piUtils, "getMarketplacesRegistryPath").mockReturnValue(path.join(root, "marketplaces.json"));
		await Bun.write(
			path.join(root, "mkt", ".claude-plugin", "marketplace.json"),
			JSON.stringify({
				name: "demo",
				owner: { name: "Test" },
				plugins: ["foo", "bar"].map(name => ({ name, source: `./plugins/${name}` })),
			}),
		);
		await publish("foo", "1.0.0");
		await publish("bar", "2.3.0");
		manager = new MarketplaceManager({
			marketplacesRegistryPath: path.join(root, "marketplaces.json"),
			installedRegistryPath: installedRegistry(),
			projectInstalledRegistryPath: projectRegistry,
			marketplacesCacheDir: path.join(root, "plugins", "cache", "marketplaces"),
			pluginsCacheDir: path.join(root, "plugins", "cache", "plugins"),
		});
		await manager.addMarketplace(path.join(root, "mkt"));
		await manager.installPlugin("foo", "demo");
		await manager.installPlugin("bar", "demo");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await removeWithRetries(root);
	});

	it("notify names each outdated plugin and installs nothing", async () => {
		expect(await run("notify")).toBeUndefined();

		await publish("foo", "1.1.0");
		const single = await run("notify");
		expect(single).toContain("1 plugin update available: foo@demo 1.0.0 → 1.1.0.");
		expect(single).not.toContain("bar");

		await publish("bar", "2.4.0");
		expect(await run("notify")).toContain(
			"2 plugin updates available: foo@demo 1.0.0 → 1.1.0, bar@demo 2.3.0 → 2.4.0.",
		);
		expect(await installedVersion("foo@demo")).toBe("1.0.0");
	});

	it("notify tells a project install apart from a user install of the same plugin", async () => {
		await manager.installPlugin("foo", "demo", { scope: "project" });
		await publish("foo", "1.1.0");
		expect(await run("notify")).toContain("foo@demo 1.0.0 → 1.1.0, foo@demo (project) 1.0.0 → 1.1.0");
	});

	it("auto installs the update and off leaves it, both without a notice", async () => {
		await publish("foo", "1.1.0");
		expect(await run("off")).toBeUndefined();
		expect(await installedVersion("foo@demo")).toBe("1.0.0");
		expect(await run("auto")).toBeUndefined();
		expect(await installedVersion("foo@demo")).toBe("1.1.0");
	});

	it("a failed check resolves without a notice", async () => {
		await publish("foo", "1.1.0");
		await Bun.write(path.join(root, "marketplaces.json"), "{ not json");
		await Bun.write(installedRegistry(), "{ not json");
		expect(await run("notify")).toBeUndefined();
	});
});
