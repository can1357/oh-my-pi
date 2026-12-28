import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	MarketplaceManager,
	type MarketplaceManagerOptions,
	readInstalledPluginsRegistry,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import * as piUtils from "@oh-my-pi/pi-utils";

const MARKETPLACE = "test-marketplace";
const A = "plugin-a";
const B = "plugin-b";
const A_ID = `${A}@${MARKETPLACE}`;
const B_ID = `${B}@${MARKETPLACE}`;
const V1 = "1.0.0";

interface Checkpoint {
	entered: Promise<void>;
	resume(): void;
	pause(): Promise<void>;
}

function checkpoint(): Checkpoint {
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	let paused = false;
	return {
		entered: entered.promise,
		resume: resume.resolve,
		async pause() {
			if (paused) return;
			paused = true;
			entered.resolve();
			await resume.promise;
		},
	};
}

async function overlapMutations<T>(
	barrier: Checkpoint,
	description: string,
	startFirst: () => Promise<T>,
	startSecond: () => Promise<void>,
): Promise<T> {
	const secondContext = new AsyncLocalStorage<boolean>();
	const contended = Promise.withResolvers<void>();
	const withFileLock = piUtils.withFileLock;
	const observeContention = spyOn(piUtils, "withFileLock").mockImplementation((subject, operation, options) => {
		if (secondContext.getStore() && piUtils.isFileLockHeld(subject)) contended.resolve();
		return withFileLock(subject, operation, options);
	});
	const first = startFirst();
	let second: Promise<void> | undefined;
	try {
		await Promise.race([
			barrier.entered,
			first.then(() => {
				throw new Error(`First operation completed without reaching ${description}`);
			}),
		]);
		second = secondContext.run(true, startSecond);
		// Let an independent mutation finish while the first is paused. If it tries a
		// held filesystem lock, release the first mutation so serialization can finish.
		await Promise.race([second, contended.promise]);
		barrier.resume();
		const [result] = await Promise.all([first, second]);
		return result;
	} finally {
		barrier.resume();
		await Promise.allSettled(second ? [first, second] : [first]);
		observeContention.mockRestore();
	}
}

function putJson(file: string, data: Record<string, unknown>): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify(data));
}

function setVersion(source: string, name: string, version: string): void {
	const plugin = path.join(source, "plugins", name);
	putJson(path.join(plugin, ".claude-plugin", "plugin.json"), { name, version });
	putJson(path.join(plugin, "package.json"), { name, version });
}

function aliasPath(registry: string, name: string): string {
	return path.join(path.dirname(registry), "node_modules", name);
}

describe("concurrent marketplace mutations of different plugins", () => {
	let root: string;
	let source: string;
	let userRegistry: string;
	let opts: MarketplaceManagerOptions;

	beforeEach(async () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-marketplace-concurrent-"));
		source = path.join(root, "marketplace");
		const user = path.join(root, "home", ".omp", "plugins");
		userRegistry = path.join(user, "installed_plugins.json");
		opts = {
			marketplacesRegistryPath: path.join(user, "marketplaces.json"),
			installedRegistryPath: userRegistry,
			marketplacesCacheDir: path.join(user, "cache", "marketplaces"),
			pluginsCacheDir: path.join(user, "cache", "plugins"),
		};
		putJson(path.join(source, ".claude-plugin", "marketplace.json"), {
			name: MARKETPLACE,
			owner: { name: "Test Author" },
			plugins: [A, B].map(name => ({ name, source: `./plugins/${name}`, version: V1 })),
		});
		setVersion(source, A, V1);
		setVersion(source, B, V1);
		const manager = new MarketplaceManager(opts);
		await manager.addMarketplace(source);
		await manager.installPlugin(A, MARKETPLACE, { scope: "user" });
		await manager.installPlugin(B, MARKETPLACE, { scope: "user" });
		expect(Object.keys((await readInstalledPluginsRegistry(userRegistry)).plugins).sort()).toEqual([A_ID, B_ID]);
	});

	afterEach(() => {
		piUtils.removeSyncWithRetries(root);
	});

	it("keeps an unrelated uninstall that overlaps a forced reinstall in the same scope", async () => {
		const first = new MarketplaceManager(opts);
		const second = new MarketplaceManager(opts);
		const key = path.join(opts.pluginsCacheDir, "test-marketplace___plugin-a___1.0.0");
		const barrier = checkpoint();
		const rename = fsp.rename;
		const publication = spyOn(fsp, "rename").mockImplementation(async (from, to) => {
			await rename(from, to);
			if (to === key) await barrier.pause();
		});
		await overlapMutations(
			barrier,
			"cache publication",
			() => first.installPlugin(A, MARKETPLACE, { force: true, scope: "user" }),
			() => second.uninstallPlugin(B_ID, "user"),
		).finally(() => publication.mockRestore());

		expect(Object.keys((await readInstalledPluginsRegistry(userRegistry)).plugins)).toEqual([
			"plugin-a@test-marketplace",
		]);
		expect(await Bun.file(path.join(aliasPath(userRegistry, A), "package.json")).json()).toEqual({
			name: "plugin-a",
			version: "1.0.0",
		});
		expect(await Bun.file(path.join(aliasPath(userRegistry, B), "package.json")).exists()).toBe(false);
	});

	it("does not resurrect either registration after concurrent uninstalls", async () => {
		const managerA = new MarketplaceManager(opts);
		const managerB = new MarketplaceManager(opts);
		const aliasA = aliasPath(userRegistry, A);
		const aliasB = aliasPath(userRegistry, B);
		expect(fs.lstatSync(aliasA).isSymbolicLink()).toBe(true);
		expect(fs.lstatSync(aliasB).isSymbolicLink()).toBe(true);

		const barrier = checkpoint();
		const rename = fsp.rename;
		const removeAlias = spyOn(fsp, "rename").mockImplementation(async (from, to) => {
			await rename(from, to);
			if (from === aliasA) await barrier.pause();
		});
		await overlapMutations(
			barrier,
			"removal of A's runtime alias",
			() => managerA.uninstallPlugin(A_ID, "user"),
			() => managerB.uninstallPlugin(B_ID, "user"),
		).finally(() => {
			removeAlias.mockRestore();
		});

		expect({
			registered: Object.keys((await readInstalledPluginsRegistry(userRegistry)).plugins).sort(),
			aliasA: fs.lstatSync(aliasA, { throwIfNoEntry: false }) !== undefined,
			aliasB: fs.lstatSync(aliasB, { throwIfNoEntry: false }) !== undefined,
		}).toEqual({ registered: [], aliasA: false, aliasB: false });
	});
});
