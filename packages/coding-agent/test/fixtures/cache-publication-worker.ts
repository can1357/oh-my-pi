import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { getPluginsDir } from "@oh-my-pi/pi-utils/dirs";

export const marketplace = "race-market";
export const plugin = "race-plugin";
export const control = "control-plugin";
export const version = "1.0.0";
export const logicalKey = `${marketplace}___${plugin}___${version}`;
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
	kind: "legacy" | "generation";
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
	const [mode, arm, reportPath, installedPath, phase] = process.argv.slice(3);
	if ((mode !== "seed" && mode !== "read" && mode !== "replace") || !arm || !reportPath) {
		throw new Error("Expected a fixture mode, private arm directory, and receipt path");
	}
	const { home, project, catalog, plugins } = fixturePaths(arm);
	if (os.homedir() !== home || process.cwd() !== project || path.dirname(reportPath) !== arm) {
		throw new Error("The cache publication fixture was not started in its private directories");
	}
	if (getPluginsDir() !== plugins) throw new Error(`Unexpected plugin root: ${getPluginsDir()}`);

	if (mode === "read") {
		// Keep extension discovery out of the seed and writer processes.
		const { discoverAndLoadExtensions } = await import("@oh-my-pi/pi-coding-agent/extensibility/extensions/loader");
		const { extensions, errors } = await discoverAndLoadExtensions([], project);
		const receipt: LoadReceipt = {
			pid: process.pid,
			errors: errors.map(error => `${error.path}: ${error.error}`),
			extensions: extensions.map(ext => ({ path: ext.path, commands: Array.from(ext.commands.keys()) })),
		};
		await Bun.write(reportPath, JSON.stringify(receipt));
		return;
	}

	// The reader discovers the installed extension without loading the marketplace writer.
	const { MarketplaceManager } = await import("@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace/manager");
	const { getInstalledPluginsRegistryPath, getMarketplacesCacheDir, getMarketplacesRegistryPath, getPluginsCacheDir } =
		await import("@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace/registry");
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
	const logical = path.join(cache, logicalKey);
	if (
		!installedPath ||
		path.dirname(installedPath) !== cache ||
		(installedPath !== logical && !installedPath.startsWith(`${logical}@`))
	) {
		throw new Error("No existing install from this fixture was supplied to the writer");
	}
	if (phase !== "before" && phase !== "after") throw new Error("Expected a publication barrier phase");
	// Only the writer loads the test spy; seed and discovery run without instrumentation.
	const { spyOn } = await import("bun:test");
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
		let registryStillReferences = false;
		if (file === installedPath) {
			const registry: { plugins: Record<string, { installPath: string }[]> } = await Bun.file(
				dirs.installedRegistryPath,
			).json();
			registryStillReferences =
				registry.plugins[`${plugin}@${marketplace}`]?.some(entry => entry.installPath === installedPath) ?? false;
		}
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
			const previousPrefix = `${installedPath}.previous-`;
			const generationPrefix = `${logical}@`;
			let kind: Publication["kind"] | undefined;
			if (from === installedPath && to.startsWith(previousPrefix)) {
				kind = "legacy";
			} else if (
				from !== installedPath &&
				to !== installedPath &&
				to.startsWith(generationPrefix) &&
				to.length > generationPrefix.length
			) {
				kind = "generation";
			}
			if (kind) {
				if (phase === "before") {
					// The legacy first rename moves the old tree, not the already prepared copy.
					const staging = kind === "legacy" ? `${installedPath}.staging-${to.slice(previousPrefix.length)}` : from;
					if ((await Bun.file(path.join(staging, "extension.ts")).text()) !== extensionSource(newCommand)) {
						throw new Error("The replacement must be complete before the first cache rename");
					}
				} else {
					await observeRemoval("rename", from, () => rename(from, to));
					const command = kind === "legacy" ? oldCommand : newCommand;
					if ((await Bun.file(path.join(to, "extension.ts")).text()) !== extensionSource(command)) {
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
