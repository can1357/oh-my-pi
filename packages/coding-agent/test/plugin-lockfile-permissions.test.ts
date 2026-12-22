import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/manager";
import { MarketplaceManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace/manager";
import * as utils from "@oh-my-pi/pi-utils";

let dir: utils.TempDir;
let lockfile: string;
const secret = "fixture-private-token";
const name = "omp-commit";

beforeEach(() => {
	dir = utils.TempDir.createSync("omp-plugin-lock-");
	lockfile = dir.join("omp-plugins.lock.json");
	spyOn(utils, "getPluginsDir").mockReturnValue(dir.path());
	spyOn(utils, "getPluginsLockfile").mockReturnValue(lockfile);
	spyOn(utils, "getProjectDir").mockReturnValue(dir.path());
	spyOn(utils, "getProjectPluginOverridesPath").mockReturnValue(dir.join("plugin-overrides.json"));
});

afterEach(async () => {
	mock.restore();
	await dir.remove();
});

async function seedLockfile(plugins: object, settings: object) {
	await Bun.write(lockfile, JSON.stringify({ plugins, settings }));
	await fs.chmod(lockfile, 0o644);
	return fs.stat(lockfile);
}

test.skipIf(process.platform === "win32")(
	"plugin settings replace a world-readable lockfile before storing secrets",
	async () => {
		const before = await seedLockfile({}, {});
		await new PluginManager(dir.path()).setPluginSetting(name, "apiToken", secret);
		const after = await fs.stat(lockfile);
		expect(after.mode & 0o777).toBe(0o600);
		expect(after.ino).not.toBe(before.ino);
		expect(await Bun.file(lockfile).json()).toMatchObject({ settings: { [name]: { apiToken: secret } } });
		expect((await fs.readdir(dir.path())).filter(file => file.endsWith(".tmp"))).toEqual([]);
	},
);

test.skipIf(process.platform === "win32")(
	"marketplace enable changes secure the lockfile without discarding secrets",
	async () => {
		const installPath = dir.join("cache", "plugins", "sample___omp-commit___1.0.0");
		const version = "1.0.0";
		const id = `${name}@sample`;
		const time = "2026-01-01T00:00:00Z";
		await Bun.write(`${installPath}/package.json`, JSON.stringify({ name, version }));
		await fs.mkdir(dir.join("node_modules"));
		await fs.symlink(installPath, dir.join("node_modules", name), "dir");
		const installedRegistryPath = dir.join("installed_plugins.json");
		await Bun.write(
			installedRegistryPath,
			JSON.stringify({
				version: 2,
				plugins: { [id]: [{ scope: "user", installPath, version, installedAt: time, lastUpdated: time }] },
			}),
		);
		const settings = { [name]: { apiToken: secret } };
		await seedLockfile({ [name]: { version, enabledFeatures: null, enabled: true } }, settings);
		const manager = new MarketplaceManager({
			marketplacesRegistryPath: dir.join("marketplaces.json"),
			installedRegistryPath,
			marketplacesCacheDir: dir.join("cache", "marketplaces"),
			pluginsCacheDir: dir.join("cache", "plugins"),
		});
		await manager.setPluginEnabled(id, false);

		expect((await fs.stat(lockfile)).mode & 0o777).toBe(0o600);
		expect(await Bun.file(lockfile).json()).toMatchObject({ plugins: { [name]: { enabled: false } }, settings });
	},
);
