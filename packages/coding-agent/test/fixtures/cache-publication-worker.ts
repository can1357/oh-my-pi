import { spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { discoverAndLoadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { MarketplaceManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace/manager";
import {
	getInstalledPlugin,
	getInstalledPluginsRegistryPath,
	getMarketplacesCacheDir,
	getMarketplacesRegistryPath,
	getPluginsCacheDir,
	readInstalledPluginsRegistry,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace/registry";
import { buildPluginId } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace/types";
import { hasFsCode, isEnoent } from "@oh-my-pi/pi-utils";
import { getPluginsDir } from "@oh-my-pi/pi-utils/dirs";

export const marketplace = "race-market";
export const plugin = "race-plugin";
export const pluginId = buildPluginId(plugin, marketplace);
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

/**
 * The first rename inside the plugin cache that a reinstall makes. `retire` moves the registered copy
 * away, as an in-place replacement does; `publish` moves the complete replacement to a cache path.
 */
export interface Publication {
	kind: "retire" | "publish";
	phase: PublicationPhase;
	pid: number;
	from: string;
	to: string;
}

type Mutation = "rename" | "rm" | "unlink";

export interface WriteReceipt {
	pid: number;
	referencedCacheRemovals: { operation: Mutation; registry: boolean; runtime: boolean }[];
	runtimeLinkGaps: Mutation[];
	runtimeLinkReplacements: string[];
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

/** True when `dir` is a plugin copy whose extension registers `command`. */
async function holdsExtension(dir: string, command: string): Promise<boolean> {
	try {
		return (await Bun.file(path.join(dir, "extension.ts")).text()) === extensionSource(command);
	} catch (error) {
		if (isEnoent(error) || hasFsCode(error, "ENOTDIR")) return false;
		throw error;
	}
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
		const { extensions, errors } = await discoverAndLoadExtensions([], project);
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
	const runtimeLink = path.join(plugins, "node_modules", plugin);
	const receipt: WriteReceipt = {
		pid: process.pid,
		referencedCacheRemovals: [],
		runtimeLinkGaps: [],
		runtimeLinkReplacements: [],
	};
	const readRuntimeTarget = async () => {
		try {
			return path.resolve(path.dirname(runtimeLink), await fs.readlink(runtimeLink));
		} catch (error) {
			if (isEnoent(error)) return undefined;
			throw error;
		}
	};
	const observeRemoval = async (operation: Mutation, file: unknown, perform: () => Promise<void>) => {
		if (file !== installedPath && file !== runtimeLink) return perform();
		const runtimeTarget = await readRuntimeTarget();
		const registryStillReferences = file === installedPath && (await registeredPaths()).includes(installedPath);
		await perform();
		if (file === installedPath && (registryStillReferences || runtimeTarget === installedPath)) {
			receipt.referencedCacheRemovals.push({
				operation,
				registry: registryStillReferences,
				runtime: runtimeTarget === installedPath,
			});
		}
		if (file === runtimeLink && runtimeTarget !== undefined && (await readRuntimeTarget()) === undefined) {
			receipt.runtimeLinkGaps.push(operation);
		}
	};
	// Every mode loads bun:test, which `bun run` allows; only this writer installs spies, so the seed and
	// discovery processes run uninstrumented.
	const rename = fs.rename;
	const rm = fs.rm;
	const unlink = fs.unlink;
	const rmHook = spyOn(fs, "rm").mockImplementation((file, options) =>
		observeRemoval("rm", file, () => rm(file, options)),
	);
	const unlinkHook = spyOn(fs, "unlink").mockImplementation(file =>
		observeRemoval("unlink", file, () => unlink(file)),
	);
	let observed = false;
	const hook = spyOn(fs, "rename").mockImplementation(async (from, to) => {
		if (
			!observed &&
			typeof from === "string" &&
			typeof to === "string" &&
			path.dirname(from) === cache &&
			path.dirname(to) === cache
		) {
			// Recognize the publication by what moves, not by the cache's names for its copies.
			let kind: Publication["kind"] | undefined;
			if (from === installedPath) kind = "retire";
			else if (await holdsExtension(from, newCommand)) kind = "publish";
			if (kind) {
				if (phase === "before") {
					// A retire moves the old copy, so look for the prepared replacement anywhere in the cache.
					let prepared = false;
					for (const entry of await fs.readdir(cache)) {
						if (await holdsExtension(path.join(cache, entry), newCommand)) prepared = true;
					}
					if (!prepared) throw new Error("The replacement must be complete before the first cache rename");
				} else {
					await observeRemoval("rename", from, () => rename(from, to));
					const command = kind === "retire" ? oldCommand : newCommand;
					if (!(await holdsExtension(to, command))) {
						throw new Error(`Matched ${kind} rename did not carry the complete expected fixture`);
					}
				}
				observed = true;
				await pauseAtPublication({ kind, phase, pid: process.pid, from, to });
				if (phase === "after") return;
			}
		}
		await observeRemoval("rename", from, () => rename(from, to));
		if (to === runtimeLink) {
			const target = await readRuntimeTarget();
			if (target !== undefined) receipt.runtimeLinkReplacements.push(target);
		}
	});
	try {
		await manager.installPlugin(plugin, marketplace, { force: true, scope: "user" });
		if (!observed) throw new Error("The real cache publication did not reach the barrier");
		await Bun.write(reportPath, JSON.stringify(receipt));
	} finally {
		hook.mockRestore();
		unlinkHook.mockRestore();
		rmHook.mockRestore();
		process.disconnect?.();
	}
}

// Bun may enter this file through a preload. Only the supervisor's explicit marker may run a mode.
if (process.argv[2] === workerArg) await runWorker();
