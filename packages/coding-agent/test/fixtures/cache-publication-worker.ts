import { spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { getEnabledPlugins, resolvePluginExtensionPaths } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import { MarketplaceManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace/manager";
import {
	getInstalledPlugin,
	getInstalledPluginsRegistryPath,
	getMarketplacesCacheDir,
	getMarketplacesRegistryPath,
	getPluginsCacheDir,
	readInstalledPluginsRegistry,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace/registry";
import { getPluginsDir } from "@oh-my-pi/pi-utils/dirs";

export const marketplace = "race-market";
export const plugin = "race-plugin";
export const pluginId = "race-plugin@race-market";
export const control = "control-plugin";
export const version = "1.0.0";
export const oldCommand = "cache-probe-old";
export const newCommand = "cache-probe-new";
export const controlCommand = "cache-probe-working-control";
export const workerArg = "__omp_test_cache_publication";

export type Mode = "seed" | "read" | "replace";
export type PublicationPhase = "before" | "after";

export interface LoadReceipt {
	pid: number;
	errors: string[];
	extensions: { path: string; commands: string[] }[];
}

export interface Publication {
	phase: PublicationPhase;
	pid: number;
	from: string;
	to: string;
}

export function extensionSource(command: string): string {
	return `export default pi => pi.registerCommand(${JSON.stringify(command)}, { handler: async () => {} });\n`;
}

export function fixturePaths(arm: string) {
	const home = path.join(arm, "home");
	return {
		home,
		project: path.join(arm, "project"),
		catalog: path.join(arm, "market"),
		plugins: path.join(home, ".omp", "plugins"),
	};
}

async function pauseAtPublication(boundary: Publication): Promise<void> {
	if (!process.send) throw new Error("The publication writer has no supervisor IPC channel");
	const released = Promise.withResolvers<void>();
	const onRelease = (message: unknown) => {
		if (message === "release-publication") released.resolve();
		else released.reject(new Error("Invalid publication release"));
	};
	const onDisconnect = () => released.reject(new Error("Supervisor disconnected at publication"));
	process.once("message", onRelease);
	process.once("disconnect", onDisconnect);
	try {
		process.send(boundary);
		await released.promise;
	} finally {
		process.off("message", onRelease);
		process.off("disconnect", onDisconnect);
	}
}

async function runWorker(): Promise<void> {
	const [mode, arm, reportPath, phase] = process.argv.slice(3);
	if ((mode !== "seed" && mode !== "read" && mode !== "replace") || !arm || !reportPath) {
		throw new Error("Expected a fixture mode, private arm directory, and receipt path");
	}
	const { home, project, catalog, plugins } = fixturePaths(arm);
	if (os.homedir() !== home || process.cwd() !== project || path.dirname(reportPath) !== arm) {
		throw new Error("The cache publication fixture was not started in its private directories");
	}
	if (getPluginsDir() !== plugins) throw new Error(`Unexpected plugin root: ${getPluginsDir()}`);

	if (mode === "read") {
		// Discovery alone, as a fresh session runs it: this process constructs no marketplace manager.
		const plugins = await getEnabledPlugins(project);
		const { extensions, errors } = await loadExtensions(plugins.flatMap(resolvePluginExtensionPaths), project);
		const receipt: LoadReceipt = {
			pid: process.pid,
			errors: errors.map(error => `${error.path}: ${error.error}`),
			extensions: extensions.map(ext => ({ path: ext.path, commands: Array.from(ext.commands.keys()) })),
		};
		await Bun.write(reportPath, JSON.stringify(receipt));
		return;
	}

	const dirs = {
		marketplacesRegistryPath: getMarketplacesRegistryPath(),
		installedRegistryPath: getInstalledPluginsRegistryPath(),
		marketplacesCacheDir: getMarketplacesCacheDir(),
		pluginsCacheDir: getPluginsCacheDir(),
	};
	if (Object.values(dirs).some(file => !file.startsWith(home + path.sep))) {
		throw new Error("Marketplace paths escape the fixture home");
	}
	const manager = new MarketplaceManager(dirs);
	if (mode === "seed") {
		const added = await manager.addMarketplace(catalog);
		if (added.name !== marketplace || added.sourceType !== "local") throw new Error("Wrong fixture marketplace");
		for (const name of [plugin, control]) {
			await manager.installPlugin(name, marketplace, { scope: "user" });
		}
		await Bun.write(reportPath, JSON.stringify({ pid: process.pid }));
		return;
	}

	const cache = dirs.pluginsCacheDir;
	const registeredPaths = async () =>
		(getInstalledPlugin(await readInstalledPluginsRegistry(dirs.installedRegistryPath), pluginId) ?? []).map(
			entry => entry.installPath,
		);
	// The seed's registration names the copy this reinstall replaces.
	const seeded = await registeredPaths();
	const installedPath = seeded[0];
	if (seeded.length !== 1 || !installedPath || path.dirname(installedPath) !== cache) {
		throw new Error(`The seeded registration does not name one plugin cache copy: ${JSON.stringify(seeded)}`);
	}
	if (phase !== "before" && phase !== "after") throw new Error("Expected a publication barrier phase");
	let expectSwap = false;
	const rename = fs.rename;
	const hook = spyOn(fs, "rename").mockImplementation(async (from, to) => {
		if (to !== installedPath || typeof from !== "string") return rename(from, to);
		expectSwap = true;
		if (phase === "after") await rename(from, to);
		await pauseAtPublication({ phase, pid: process.pid, from, to });
		if (phase === "before") await rename(from, to);
	});
	try {
		await manager.installPlugin(plugin, marketplace, { force: true, scope: "user" });
		if (!expectSwap) throw new Error("The reinstall did not rename a link over the registered cache key");
	} finally {
		hook.mockRestore();
		process.disconnect?.();
	}
}

// Bun may enter this file through a preload. Only the supervisor's explicit marker may run a mode.
if (process.argv[2] === workerArg) await runWorker();
