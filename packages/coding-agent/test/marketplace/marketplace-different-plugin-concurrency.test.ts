import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	getProjectRegistriesIndexPath,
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

	it("keeps an unrelated uninstall that overlaps a same-version project install, and the project's copy", async () => {
		const projectRegistry = path.join(root, "project", ".omp", "plugins", "installed_plugins.json");
		const project = new MarketplaceManager({ ...opts, projectInstalledRegistryPath: projectRegistry });
		const outside = new MarketplaceManager(opts);

		const indexPath = getProjectRegistriesIndexPath(userRegistry);
		const barrier = checkpoint();
		const rename = fsp.rename;
		const publication = spyOn(fsp, "rename").mockImplementation(async (from, to) => {
			await rename(from, to);
			// The project install has read the user registry, which follows it to the new copy, and
			// indexes the project before it registers anything. Do not pause the index rewrite by B.
			if (to === indexPath) await barrier.pause();
		});
		const projectInstall = await overlapMutations(
			barrier,
			"project index publication",
			() => project.installPlugin(A, MARKETPLACE, { scope: "project" }),
			() => outside.uninstallPlugin(B_ID, "user"),
		).finally(() => publication.mockRestore());

		const projectAlias = aliasPath(projectRegistry, A);
		const published = await fsp.realpath(projectInstall.installPath);
		expect({
			version: projectInstall.version,
			projectAlias: await fsp.realpath(projectAlias),
			registered: Object.keys((await readInstalledPluginsRegistry(userRegistry)).plugins),
		}).toEqual({ version: V1, projectAlias: published, registered: [A_ID] });
		await outside.uninstallPlugin(A_ID, "user");
		expect(Object.keys((await readInstalledPluginsRegistry(userRegistry)).plugins)).toEqual([]);
		await expect(fsp.realpath(projectAlias)).resolves.toBe(published);
	});

	it("does not resurrect either registration after concurrent uninstalls", async () => {
		const managerA = new MarketplaceManager(opts);
		const managerB = new MarketplaceManager(opts);
		const aliasA = aliasPath(userRegistry, A);
		const aliasB = aliasPath(userRegistry, B);
		expect(fs.lstatSync(aliasA).isSymbolicLink()).toBe(true);
		expect(fs.lstatSync(aliasB).isSymbolicLink()).toBe(true);

		const barrier = checkpoint();
		const unlink = fsp.unlink;
		const unlinkAlias = spyOn(fsp, "unlink").mockImplementation(async target => {
			await unlink(target);
			if (target === aliasA) await barrier.pause();
		});
		const rm = fsp.rm;
		const removeAlias = spyOn(fsp, "rm").mockImplementation(async (target, options) => {
			await rm(target, options);
			if (target === aliasA) await barrier.pause();
		});
		await overlapMutations(
			barrier,
			"removal of A's runtime alias",
			() => managerA.uninstallPlugin(A_ID, "user"),
			() => managerB.uninstallPlugin(B_ID, "user"),
		).finally(() => {
			removeAlias.mockRestore();
			unlinkAlias.mockRestore();
		});

		expect({
			registered: Object.keys((await readInstalledPluginsRegistry(userRegistry)).plugins).sort(),
			aliasA: fs.lstatSync(aliasA, { throwIfNoEntry: false }) !== undefined,
			aliasB: fs.lstatSync(aliasB, { throwIfNoEntry: false }) !== undefined,
		}).toEqual({ registered: [], aliasA: false, aliasB: false });
	});
});
