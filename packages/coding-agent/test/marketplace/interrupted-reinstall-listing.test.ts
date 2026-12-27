import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { publishPluginDirectoryLink } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/directory-link";
import { PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/manager";
import {
	buildPluginId,
	getInstalledPlugin,
	MarketplaceManager,
	readInstalledPluginsRegistry,
	stagePluginCache,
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

test("lists a marketplace plugin once when a reinstall stopped between its link swap and its registry write", async () => {
	const catalog = dir.join("market");
	const source = path.join(catalog, "plugins", pluginName);
	await Bun.write(
		path.join(source, "package.json"),
		JSON.stringify({ name: pluginName, version, omp: { extensions: ["./extension.ts"] } }),
	);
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
	const pluginsCacheDir = dir.join("cache", "plugins");
	const marketplace = new MarketplaceManager({
		marketplacesRegistryPath: dir.join("marketplaces.json"),
		installedRegistryPath: registryPath,
		marketplacesCacheDir: dir.join("cache", "marketplaces"),
		pluginsCacheDir,
	});
	await marketplace.addMarketplace(catalog);
	const installed = await marketplace.installPlugin(pluginName, marketplaceName);
	const link = path.join(utils.getPluginsNodeModules(), pluginName);

	// A same-version reinstall publishes another copy and swaps the link to it before it rewrites the
	// registry. Make the same two moves and stop, as a kill at that point does.
	await using staged = await stagePluginCache(
		installed.installPath,
		pluginsCacheDir,
		marketplaceName,
		pluginName,
		version,
	);
	const published = await staged.publish();
	await publishPluginDirectoryLink(published, link, [installed.installPath]);

	const pluginId = buildPluginId(pluginName, marketplaceName);
	const registered = getInstalledPlugin(await readInstalledPluginsRegistry(registryPath), pluginId);
	expect(registered?.map(entry => entry.installPath)).toEqual([installed.installPath]);
	expect(published).not.toBe(installed.installPath);
	expect(await fs.realpath(link)).toBe(await fs.realpath(published));

	const plugins = new PluginManager(dir.path());
	// The shape `omp plugin list --json` prints.
	expect({
		npm: (await plugins.list()).map(plugin => plugin.name),
		marketplace: (await marketplace.listInstalledPlugins()).map(plugin => plugin.id),
	}).toEqual({ npm: [], marketplace: [pluginId] });
	expect((await plugins.doctor()).filter(check => check.name.includes(pluginName))).toEqual([]);
});
