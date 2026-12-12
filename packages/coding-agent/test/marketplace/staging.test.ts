import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as bunCli from "@oh-my-pi/pi-coding-agent/extensibility/plugins/bun-cli";
import {
	type InstalledPluginEntry,
	MarketplaceManager,
	type MarketplaceManagerOptions,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { removeSyncWithRetries, withTimeout } from "@oh-my-pi/pi-utils";

const MARKET = "staging-market";
const WIDGET = `widget@${MARKET}`;
const DEPENDENCIES = { dep: "file:./dep" };

function put(file: string, value: string | object): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
}

interface Barrier {
	entered: Promise<void>;
	release(): void;
	pause(): Promise<void>;
}

function barrier(): Barrier {
	const entered = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	return {
		entered: entered.promise,
		release: released.resolve,
		async pause() {
			entered.resolve();
			await released.promise;
		},
	};
}

function pauseDependencyInstall(): Barrier {
	const gate = barrier();
	spyOn(bunCli, "runBunCli").mockImplementation(async () => {
		await gate.pause();
		return { exitCode: 0, stdout: "", stderr: "" };
	});
	return gate;
}

// The deadline only breaks a deadlock on regression. The gates, not delays, order the operations.
function completesWhilePaused<T>(operation: Promise<T>): Promise<T> {
	return withTimeout(operation, 1_500, "Marketplace mutation blocked on a paused staging operation");
}

async function waitForPause(gate: Barrier, operation: Promise<unknown>): Promise<void> {
	await completesWhilePaused(
		Promise.race([
			gate.entered,
			operation.then(() => {
				throw new Error("Marketplace mutation completed without entering the staging barrier");
			}),
		]),
	);
}

describe("marketplace cache staging", () => {
	let root: string;
	let market: string;
	let widget: string;
	let opts: MarketplaceManagerOptions;
	let manager: MarketplaceManager;

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-marketplace-stage-"));
		market = path.join(root, "marketplace");
		widget = path.join(market, "widget");
		opts = {
			marketplacesRegistryPath: path.join(root, "marketplaces.json"),
			installedRegistryPath: path.join(root, "user", "installed_plugins.json"),
			projectInstalledRegistryPath: path.join(root, "project", "installed_plugins.json"),
			marketplacesCacheDir: path.join(root, "marketplaces"),
			pluginsCacheDir: path.join(root, "cache"),
		};
		manager = new MarketplaceManager(opts);
	});

	afterEach(() => {
		mock.restore();
		removeSyncWithRetries(root);
	});

	async function addMarket(widgetFields?: object): Promise<void> {
		put(path.join(market, ".claude-plugin", "marketplace.json"), {
			name: MARKET,
			owner: { name: "Test" },
			plugins: [
				{ name: "widget", source: "./widget", ...widgetFields },
				{ name: "quick", source: "./quick" },
			],
		});
		put(path.join(widget, "package.json"), { name: "widget", version: "1.0.0" });
		put(path.join(market, "quick", "package.json"), { name: "quick", version: "1.0.0" });
		await manager.addMarketplace(market);
	}

	it("lets another scope install during a clone and sweep during a dependency install", async () => {
		await addMarket({ source: { source: "github", repo: "example/widget" } });
		const clone = barrier();
		const dependencies = pauseDependencyInstall();
		spyOn(vcs, "clone").mockImplementation(async (_url, dir) => {
			await clone.pause();
			put(path.join(dir, "package.json"), { name: "widget", version: "1.0.0", dependencies: DEPENDENCIES });
			put(path.join(dir, "marker"), "cloned");
		});

		const project = new MarketplaceManager(opts);
		const install = manager.installPlugin("widget", MARKET);
		let other: Promise<unknown> | undefined;
		try {
			await waitForPause(clone, install);
			const quick = project.installPlugin("quick", MARKET, { scope: "project" });
			other = quick;
			const quickEntry = await completesWhilePaused(quick);
			clone.release();

			await waitForPause(dependencies, install);
			other = project.uninstallPlugin(`quick@${MARKET}`, "project");
			await completesWhilePaused(other);
			expect(fs.existsSync(quickEntry.installPath)).toBe(false);
		} finally {
			clone.release();
			dependencies.release();
			await Promise.allSettled([install, other]);
		}

		const entry = await install;
		expect(fs.readFileSync(path.join(entry.installPath, "marker"), "utf8")).toBe("cloned");
		expect(fs.readdirSync(opts.pluginsCacheDir)).toEqual([path.basename(entry.installPath)]);
	});

	it("rechecks duplicate installs before publishing a stage", async () => {
		await addMarket();
		put(path.join(widget, "package.json"), { name: "widget", version: "1.0.0", dependencies: DEPENDENCIES });
		put(path.join(widget, "marker"), "stale");
		const dependencies = pauseDependencyInstall();

		const first = manager.installPlugin("widget", MARKET);
		let second: Promise<InstalledPluginEntry> | undefined;
		try {
			await waitForPause(dependencies, first);
			put(path.join(widget, "package.json"), { name: "widget", version: "1.0.0" });
			put(path.join(widget, "marker"), "published");
			second = new MarketplaceManager(opts).installPlugin("widget", MARKET);
			const entry = await completesWhilePaused(second);
			dependencies.release();
			await expect(first).rejects.toThrow(/already installed/);
			expect(fs.readFileSync(path.join(entry.installPath, "marker"), "utf8")).toBe("published");
			expect(fs.readdirSync(opts.pluginsCacheDir)).toEqual([path.basename(entry.installPath)]);
		} finally {
			dependencies.release();
			await Promise.allSettled([first, second]);
		}
	});

	it.each(["force", "upgrade", "across"] as const)(
		"does not resurrect a concurrently uninstalled %s target",
		async kind => {
			await addMarket();
			await manager.installPlugin("widget", MARKET, { scope: "project" });
			if (kind === "across") await manager.installPlugin("widget", MARKET);
			put(path.join(widget, "package.json"), { name: "widget", version: "2.0.0", dependencies: DEPENDENCIES });
			const dependencies = pauseDependencyInstall();

			const upgrade: Promise<InstalledPluginEntry | InstalledPluginEntry[]> =
				kind === "force"
					? manager.installPlugin("widget", MARKET, { force: true, scope: "project" })
					: kind === "upgrade"
						? manager.upgradePlugin(WIDGET, "project")
						: manager.upgradePluginAcrossScopes(WIDGET);
			let uninstall: Promise<void> | undefined;
			try {
				await waitForPause(dependencies, upgrade);
				uninstall = new MarketplaceManager(opts).uninstallPlugin(WIDGET, "project");
				await completesWhilePaused(uninstall);
			} finally {
				dependencies.release();
				await Promise.allSettled([upgrade, uninstall]);
			}

			if (kind === "across") {
				expect(await upgrade).toMatchObject([{ scope: "user", version: "2.0.0" }]);
				expect(fs.readdirSync(opts.pluginsCacheDir)).toEqual([`${MARKET}___widget___2.0.0`]);
			} else {
				await expect(upgrade).rejects.toThrow(kind === "force" ? /changed in project scope/ : /not installed/);
				expect(fs.readdirSync(opts.pluginsCacheDir)).toEqual([]);
			}
			expect((await manager.listInstalledPlugins()).some(entry => entry.scope === "project")).toBe(false);
		},
	);

	it.each([".lsp.json", ".dap.json"])("does not publish a cache when embedding %s fails", async filename => {
		await addMarket({
			lspServers: { server: { command: "lsp-server" } },
			dapAdapters: { adapter: { command: "dap-adapter" } },
		});
		// The destination is a directory: embedding fails while writing, not during source validation.
		const blocked = path.join(widget, filename);
		fs.mkdirSync(blocked);
		await expect(manager.installPlugin("widget", MARKET)).rejects.toThrow(filename);
		expect(fs.readdirSync(opts.pluginsCacheDir)).toEqual([]);
		expect(await manager.listInstalledPlugins()).toEqual([]);

		fs.rmdirSync(blocked);
		put(path.join(widget, "marker"), "working copy");
		const entry = await manager.installPlugin("widget", MARKET);
		const link = path.join(path.dirname(opts.installedRegistryPath), "node_modules", "widget");
		const registry = fs.readFileSync(opts.installedRegistryPath, "utf8");
		fs.mkdirSync(blocked);
		put(path.join(widget, "marker"), "bad replacement");
		if (filename === ".dap.json" && process.platform !== "win32") {
			// A copied link may resolve into the working cache before the later DAP write fails.
			fs.symlinkSync(path.join(entry.installPath, "marker"), path.join(widget, ".lsp.json"));
		}

		// First test replacing the same cache key, then a different version.
		await expect(manager.upgradePlugin(WIDGET)).rejects.toThrow(filename);
		put(path.join(widget, "package.json"), { name: "widget", version: "2.0.0" });
		await expect(manager.upgradePlugin(WIDGET)).rejects.toThrow(filename);
		expect(fs.readdirSync(opts.pluginsCacheDir)).toEqual([path.basename(entry.installPath)]);
		expect(fs.readFileSync(path.join(link, "marker"), "utf8")).toBe("working copy");
		expect(fs.readFileSync(opts.installedRegistryPath, "utf8")).toBe(registry);
	});
});
