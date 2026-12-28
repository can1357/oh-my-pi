import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/manager";
import {
	buildPluginId,
	getInstalledPlugin,
	MarketplaceManager,
	readInstalledPluginsRegistry,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import * as utils from "@oh-my-pi/pi-utils";

const marketplaceName = "test-market";
const pluginName = "hello-plugin";
const version = "1.0.0";

let dir: utils.TempDir;

beforeEach(() => {
	dir = utils.TempDir.createSync("omp-interrupted-reinstall-");
	spyOn(utils, "getPluginsDir").mockReturnValue(dir.path());
	spyOn(utils, "getPluginsNodeModules").mockReturnValue(dir.join("node_modules"));
	spyOn(utils, "getPluginsPackageJson").mockReturnValue(dir.join("package.json"));
	spyOn(utils, "getPluginsLockfile").mockReturnValue(dir.join("omp-plugins.lock.json"));
	spyOn(utils, "getProjectPluginOverridesPath").mockReturnValue(dir.join("plugin-overrides.json"));
});

afterEach(async () => {
	mock.restore();
	await dir.remove();
});

test.each([
	["a same-name reinstall", pluginName, pluginName],
	["a package rename", pluginName, "hello-renamed"],
	["a case-only package rename", pluginName, "Hello-Plugin"],
])(
	"lists a marketplace plugin once when %s stops before its registry write",
	async (_case, installedName, reinstalledName) => {
		const catalog = dir.join("market");
		const source = path.join(catalog, "plugins", pluginName);
		const writePackage = (packageName: string) =>
			Bun.write(
				path.join(source, "package.json"),
				JSON.stringify({ name: packageName, version, omp: { extensions: ["./extension.ts"] } }),
			);
		await writePackage(installedName);
		await Bun.write(path.join(source, "extension.ts"), "export default () => {};\n");
		await Bun.write(
			path.join(catalog, ".claude-plugin", "marketplace.json"),
			JSON.stringify({
				name: marketplaceName,
				owner: { name: "Test" },
				plugins: [{ name: pluginName, version, source: `./plugins/${pluginName}` }],
			}),
		);
		const registryPath = dir.join("installed_plugins.json");
		const marketplace = new MarketplaceManager({
			marketplacesRegistryPath: dir.join("marketplaces.json"),
			installedRegistryPath: registryPath,
			marketplacesCacheDir: dir.join("cache", "marketplaces"),
			pluginsCacheDir: dir.join("cache", "plugins"),
		});
		await marketplace.addMarketplace(catalog);
		const installed = await marketplace.installPlugin(pluginName, marketplaceName);

		// The reinstall publishes a new copy and links it under its package name before it rewrites the
		// registry. Fail the registry write, as a kill at that point leaves the same state.
		await writePackage(reinstalledName);
		const rename = fs.rename;
		const stop = spyOn(fs, "rename").mockImplementation(async (from, to) => {
			if (to === registryPath) throw new Error("test stop at the registry write");
			await rename(from, to);
		});
		try {
			await expect(marketplace.installPlugin(pluginName, marketplaceName, { force: true })).rejects.toThrow(
				"test stop at the registry write",
			);
		} finally {
			stop.mockRestore();
		}
		const pluginId = buildPluginId(pluginName, marketplaceName);
		const registered = getInstalledPlugin(await readInstalledPluginsRegistry(registryPath), pluginId);
		expect(registered?.map(entry => entry.installPath)).toEqual([installed.installPath]);
		const link = path.join(utils.getPluginsNodeModules(), reinstalledName);
		expect(await fs.realpath(link)).not.toBe(await fs.realpath(installed.installPath));

		const plugins = new PluginManager(dir.path());
		// The shape `omp plugin list --json` prints.
		expect({
			npm: (await plugins.list()).map(plugin => plugin.name),
			marketplace: (await marketplace.listInstalledPlugins()).map(plugin => plugin.id),
		}).toEqual({ npm: [], marketplace: [pluginId] });
		const runtimeNames = [installedName, reinstalledName];
		expect((await plugins.doctor()).filter(check => runtimeNames.some(name => check.name.includes(name)))).toEqual(
			[],
		);
	},
);
