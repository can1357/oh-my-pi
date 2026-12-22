import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Skill } from "@oh-my-pi/pi-coding-agent/capability/skill";

const workerArg = "__omp_test_cross_scope_package_rename";
const bunConfig = path.resolve(import.meta.dir, "../../../../bunfig.toml");
const childTimeout = 45_000;
const market = "cross-scope-market";
const plugin = "scope-probe";
const control = "scope-control";
const version = "1.0.0";
const oldCommand = "scope-probe-old";
const newCommand = "scope-probe-new";
const controlCommand = "scope-probe-unrelated";
const entry = "extension.ts";

// All copies get identical extension code. The loaded factory reads its own marker,
// not the manifest, runtime key, registry, or an expectation supplied by the reader.
const extensionSource = `export default async pi => {
	const marker = await Bun.file(new URL("marker.txt", import.meta.url)).text();
	pi.registerCommand(marker, { handler: async () => {} });
};\n`;

type Mode = "seed" | "replace" | "interrupt" | "stop-before-registry" | "link-local" | "read" | "read-skills";
interface Fixture {
	root: string;
	home: string;
	project: string;
	catalog: string;
	userPlugins: string;
	projectPlugins: string;
}
type Activation = { command: string; path: string };
type LoadReceipt = { pid: number; errors: string[]; activations: Activation[] };
type SkillReceipt = { pid: number; skills: { name: string; path: string }[] };
type RuntimeLock = { plugins: Record<string, { marketplaceId?: string | null; enabled: boolean }> };

function fixturePaths(root: string): Fixture {
	const home = path.join(root, "home");
	const project = path.join(root, "project");
	return {
		root,
		home,
		project,
		catalog: path.join(root, "catalog"),
		userPlugins: path.join(home, ".omp", "plugins"),
		projectPlugins: path.join(project, ".omp", "plugins"),
	};
}

function link(pluginsDir: string, name: string): string {
	return path.join(pluginsDir, "node_modules", name);
}

async function writePlugin(dir: string, name: string, marker: string): Promise<void> {
	await Bun.write(
		path.join(dir, "package.json"),
		JSON.stringify({ name, version, omp: { extensions: [`./${entry}`] } }),
	);
	await Bun.write(path.join(dir, entry), extensionSource);
	await Bun.write(path.join(dir, "marker.txt"), marker);
}

async function withFixture(run: (fixture: Fixture) => Promise<void>): Promise<void> {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-cross-scope-")));
	try {
		const f = fixturePaths(root);
		await fs.mkdir(f.home);
		await fs.mkdir(path.join(f.project, ".omp"), { recursive: true });
		await run(f);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
}

async function worker(): Promise<void> {
	const [mode, root, operand] = process.argv.slice(3);
	if (!root || !operand) throw new Error("Expected a private fixture root and worker operand");
	const f = fixturePaths(root);
	const cwd = process.cwd();
	const localProject = mode === "link-local" && cwd === f.project;
	const home = localProject ? f.project : f.home;
	if ((cwd !== f.project && cwd !== f.root) || os.homedir() !== home || os.tmpdir() !== f.root) {
		throw new Error("Worker escaped its private cwd, home or temp root");
	}
	// Keep OMP imports in the child, after its fixture HOME and cwd are checked.
	const { getPluginsDir } = await import("@oh-my-pi/pi-utils/dirs");
	const pluginsDir = localProject ? f.projectPlugins : f.userPlugins;
	if (getPluginsDir() !== pluginsDir) throw new Error(`Unexpected user plugin root: ${getPluginsDir()}`);

	if (mode === "link-local") {
		const { PluginManager } = await import("@oh-my-pi/pi-coding-agent/extensibility/plugins/manager");
		await new PluginManager().link(path.join(root, "local", operand));
		return;
	}

	const { resolveActiveProjectRegistryPath, resolveOrDefaultProjectRegistryPath } =
		await import("@oh-my-pi/pi-coding-agent/discovery/helpers");
	const activeRegistry = cwd === f.project ? path.join(f.projectPlugins, "installed_plugins.json") : null;
	if ((await resolveActiveProjectRegistryPath(cwd)) !== activeRegistry) {
		throw new Error(`Unexpected active project registry for ${cwd}`);
	}
	if (mode === "read") {
		// Match the maintained witness: a reader never imports the marketplace writer.
		if (path.dirname(operand) !== f.root) throw new Error("Discovery receipt must stay inside the fixture");
		const { discoverAndLoadExtensions } = await import("@oh-my-pi/pi-coding-agent/extensibility/extensions/loader");
		const { extensions, errors } = await discoverAndLoadExtensions([], cwd);
		const activations = await Promise.all(
			extensions.flatMap(extension =>
				Array.from(extension.commands.keys(), async command => ({
					command,
					path: await fs.realpath(extension.path),
				})),
			),
		);
		const receipt: LoadReceipt = {
			pid: process.pid,
			errors: errors.map(error => `${error.path}: ${error.error}`),
			activations,
		};
		await Bun.write(operand, JSON.stringify(receipt));
		return;
	}
	if (mode === "read-skills") {
		if (path.dirname(operand) !== f.root) throw new Error("Skill receipt must stay inside the fixture");
		// Register the real provider only in the fresh reader, after its private HOME is checked.
		await import("@oh-my-pi/pi-coding-agent/discovery/agent-plugins");
		const { loadCapability } = await import("@oh-my-pi/pi-coding-agent/capability");
		const report = await loadCapability<Skill>("skills", { cwd, providers: ["agent-plugins"] });
		const skills = await Promise.all(
			report.all.map(async ({ name, path }) => ({ name, path: await fs.realpath(path) })),
		);
		const receipt: SkillReceipt = { pid: process.pid, skills };
		await Bun.write(operand, JSON.stringify(receipt));
		return;
	}

	const projectInstalledRegistryPath = await resolveOrDefaultProjectRegistryPath(cwd);
	if (projectInstalledRegistryPath !== (activeRegistry ?? undefined)) {
		throw new Error(`Unexpected writer project registry for ${cwd}: ${projectInstalledRegistryPath}`);
	}
	const { MarketplaceManager } = await import("@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace/manager");
	const { getInstalledPluginsRegistryPath, getMarketplacesCacheDir, getMarketplacesRegistryPath, getPluginsCacheDir } =
		await import("@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace/registry");
	const manager = new MarketplaceManager({
		marketplacesRegistryPath: getMarketplacesRegistryPath(),
		installedRegistryPath: getInstalledPluginsRegistryPath(),
		marketplacesCacheDir: getMarketplacesCacheDir(),
		pluginsCacheDir: getPluginsCacheDir(),
		projectInstalledRegistryPath,
	});
	if (mode === "seed") {
		const added = await manager.addMarketplace(f.catalog);
		if (added.name !== market || added.sourceType !== "local")
			throw new Error("Expected the local fixture marketplace");
		await manager.installPlugin(control, market, { scope: "user" });
		await manager.installPlugin(plugin, market, { scope: "user" });
		await manager.installPlugin(plugin, market, { scope: "project" });
		return;
	}
	if (mode === "replace") {
		await manager.installPlugin(plugin, market, { force: true, scope: "user" });
		return;
	}
	if (mode === "stop-before-registry") {
		const registryPath = getInstalledPluginsRegistryPath();
		// Only the writer intercepts the real registry rename; earlier writes complete.
		const { spyOn } = await import("bun:test");
		const rename = fs.rename;
		const interruption = new Error("interrupted before publishing user registry");
		const hook = spyOn(fs, "rename").mockImplementation(async (from, to) => {
			if (to === registryPath) throw interruption;
			await rename(from, to);
		});
		try {
			await manager.installPlugin(plugin, market, { force: true, scope: "user" });
			throw new Error("Writer did not reach the user registry boundary");
		} catch (error) {
			if (error !== interruption) throw error;
		} finally {
			hook.mockRestore();
		}
		return;
	}
	const send = process.send?.bind(process);
	if (mode !== "interrupt" || !send) throw new Error("Expected an interrupt writer with a supervisor");

	// Stop only the writer, before its first project runtime mutation. Upstream
	// first removes alpha; generation publication first stages the beta link.
	const pause = async (operation: string, target: string): Promise<never> => {
		const { promise, reject } = Promise.withResolvers<never>();
		process.once("message", () => reject(new Error("Unexpected supervisor message at the scope boundary")));
		process.once("disconnect", () => reject(new Error("Supervisor disconnected at the scope boundary")));
		send({ pid: process.pid, operation, target });
		return promise;
	};
	if (operand === "project") {
		if (!projectInstalledRegistryPath) throw new Error("Expected a project registry to publish");
		const { spyOn } = await import("bun:test");
		const rename = fs.rename;
		const hook = spyOn(fs, "rename").mockImplementation(async (from, to) => {
			await rename(from, to);
			if (to === projectInstalledRegistryPath) await pause("rename", to);
		});
		try {
			await manager.installPlugin(plugin, market, { force: true, scope: "project" });
			throw new Error("Writer did not stop after publishing the project registry");
		} finally {
			hook.mockRestore();
		}
	}
	// Only this child attaches spies. Before/after readers exercise unmodified discovery.
	const { spyOn } = await import("bun:test");
	const rm = fs.rm;
	const symlink = fs.symlink;
	const rmSpy = spyOn(fs, "rm").mockImplementation(async (target, options) => {
		if (target === link(f.projectPlugins, "alpha")) await pause("rm", target);
		return rm(target, options);
	});
	const linkSpy = spyOn(fs, "symlink").mockImplementation(async (target, file, type) => {
		if (typeof file === "string" && path.dirname(file) === path.join(f.projectPlugins, "node_modules")) {
			await pause("symlink", file);
		}
		return symlink(target, file, type);
	});
	try {
		await manager.installPlugin(plugin, market, { force: true, scope: "user" });
		throw new Error("Reinstall exited without reaching the first project runtime mutation");
	} finally {
		linkSpy.mockRestore();
		rmSpy.mockRestore();
	}
}

function spawnWorker(f: Fixture, mode: Mode, cwd: string, operand = "-") {
	const reached = Promise.withResolvers<unknown>();
	const child = Bun.spawn(
		[
			process.execPath,
			`--config=${bunConfig}`,
			"--no-env-file",
			"run",
			import.meta.path,
			workerArg,
			mode,
			f.root,
			operand,
		],
		{
			cwd,
			env: {
				HOME: mode === "link-local" && cwd === f.project ? f.project : f.home,
				TMPDIR: f.root,
				PATH: process.env.PATH,
				TERM: "dumb",
				BUN_RUNTIME_TRANSPILER_CACHE_PATH: path.join(f.root, "bun-transpiler"),
			},
			stdin: "ignore",
			stdout: "ignore",
			stderr: "pipe",
			// A wedged child dies before the test deadline; the test waits for IPC, not time.
			timeout: childTimeout,
			killSignal: "SIGTERM",
			ipc: mode === "interrupt" ? reached.resolve : undefined,
		},
	);
	const stderr = new Response(child.stderr).text();
	const done = child.exited.then(async code => ({ code, signal: child.signalCode, stderr: await stderr }));
	return {
		child,
		done,
		boundary: reached.promise,
		async close() {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			await done;
		},
	};
}

async function runWorker(f: Fixture, mode: Exclude<Mode, "interrupt">, cwd: string, operand?: string) {
	const run = spawnWorker(f, mode, cwd, operand);
	try {
		const result = await run.done;
		if (result.code !== 0 || result.signal) throw new Error(`${mode} ${cwd}: ${JSON.stringify(result)}`);
		return run.child.pid;
	} finally {
		await run.close();
	}
}

async function physicalPackage(dir: string) {
	const manifest: { name: string; version: string } = await Bun.file(path.join(dir, "package.json")).json();
	const stat = await fs.lstat(dir);
	if (!stat.isDirectory()) throw new Error(`Expected a physical directory at ${dir}`);
	return {
		name: manifest.name,
		version: manifest.version,
		identity: [stat.dev, stat.ino],
		marker: await Bun.file(path.join(dir, "marker.txt")).text(),
		entrySource: await Bun.file(path.join(dir, entry)).text(),
	};
}

async function registerTests(): Promise<void> {
	// The same file runs ordinary Bun child processes; only `bun test` registers tests.
	const { expect, it } = await import("bun:test");

	async function discover(f: Fixture, cwd: string, phase: string): Promise<Activation[]> {
		const report = path.join(f.root, `${phase}.json`);
		const pid = await runWorker(f, "read", cwd, report);
		const receipt: LoadReceipt = await Bun.file(report).json();
		expect(receipt.pid).toBe(pid);
		expect(receipt.errors).toEqual([]);
		return receipt.activations.sort((a, b) => a.command.localeCompare(b.command) || a.path.localeCompare(b.path));
	}

	async function stopBetweenScopes(f: Fixture, firstScope: "user" | "project" = "user"): Promise<void> {
		const run = spawnWorker(f, "interrupt", f.project, firstScope);
		try {
			const boundary = await Promise.race([
				run.boundary,
				run.done.then(result => {
					throw new Error(`Writer exited before the scope boundary: ${JSON.stringify(result)}`);
				}),
			]);
			if (
				typeof boundary !== "object" ||
				boundary === null ||
				!("pid" in boundary) ||
				!("operation" in boundary) ||
				!("target" in boundary) ||
				typeof boundary.target !== "string"
			) {
				throw new Error(`Invalid scope boundary: ${JSON.stringify(boundary)}`);
			}
			expect(boundary.pid).toBe(run.child.pid);
			if (firstScope === "project") {
				expect(boundary.operation).toBe("rename");
				expect(boundary.target).toBe(path.join(f.projectPlugins, "installed_plugins.json"));
			} else if (boundary.operation === "rm") {
				expect(boundary.target).toBe(link(f.projectPlugins, "alpha"));
			} else {
				expect(boundary.operation).toBe("symlink");
				expect(path.dirname(boundary.target)).toBe(path.join(f.projectPlugins, "node_modules"));
				expect(path.basename(boundary.target)).toMatch(/^\.link-/);
			}
			expect(run.child.exitCode).toBeNull();
			expect(run.child.signalCode).toBeNull();
			run.child.kill("SIGKILL");
			expect((await run.done).signal).toBe("SIGKILL");
		} finally {
			await run.close();
		}
	}

	function activation(command: string, dir: string): Activation {
		return { command, path: path.join(dir, entry) };
	}

	it.skipIf(process.platform !== "linux")(
		"loads two independently linked local packages despite different scope names",
		async () => {
			await withFixture(async f => {
				const alpha = path.join(f.root, "local", "alpha");
				const beta = path.join(f.root, "local", "beta");
				await writePlugin(alpha, "alpha", oldCommand);
				await writePlugin(beta, "beta", newCommand);
				// Keep this project an anchor even if the link writer creates .omp/agent.
				await fs.mkdir(path.join(f.project, ".git"));
				// `plugin link` targets the user tree. Give only this writer the project
				// as its private HOME to populate its real .omp/plugins runtime layout.
				await runWorker(f, "link-local", f.project, "alpha");
				await runWorker(f, "link-local", f.root, "beta");
				expect(await Bun.file(path.join(f.projectPlugins, "installed_plugins.json")).exists()).toBe(false);
				expect(await Bun.file(path.join(f.userPlugins, "installed_plugins.json")).exists()).toBe(false);
				expect(await discover(f, f.root, "local-outside")).toEqual([activation(newCommand, beta)]);
				expect(await discover(f, f.project, "local-project")).toEqual([
					activation(newCommand, beta),
					activation(oldCommand, alpha),
				]);
			});
		},
		childTimeout * 5,
	);

	async function renamedMarketplace(interrupt: boolean, legacyLocks = false): Promise<void> {
		await withFixture(async f => {
			const source = path.join(f.catalog, "plugins", plugin);
			await writePlugin(source, "alpha", oldCommand);
			await writePlugin(path.join(f.catalog, "plugins", control), control, controlCommand);
			await Bun.write(
				path.join(f.catalog, ".omp-plugin", "marketplace.json"),
				JSON.stringify({
					name: market,
					owner: { name: "Test" },
					plugins: [plugin, control].map(name => ({ name, version, source: `./plugins/${name}` })),
				}),
			);
			await runWorker(f, "seed", f.project);
			if (legacyLocks) {
				// Preserve the real pre-upgrade registry and links; write the old lock shape in both scopes.
				for (const pluginsDir of [f.userPlugins, f.projectPlugins]) {
					const file = path.join(pluginsDir, "omp-plugins.lock.json");
					const lock: RuntimeLock = await Bun.file(file).json();
					for (const state of Object.values(lock.plugins)) delete state.marketplaceId;
					await Bun.write(file, JSON.stringify(lock));
					const installed: RuntimeLock = await Bun.file(file).json();
					expect(installed.plugins.alpha?.enabled).toBe(true);
					expect(installed.plugins.alpha).not.toHaveProperty("marketplaceId");
				}
			}
			const projectAlpha = link(f.projectPlugins, "alpha");
			const userAlpha = link(f.userPlugins, "alpha");
			const prior = await fs.realpath(projectAlpha);
			const previous = await physicalPackage(prior);
			const unrelated = activation(controlCommand, await fs.realpath(link(f.userPlugins, control)));
			expect(previous).toMatchObject({ name: "alpha", version, marker: oldCommand, entrySource: extensionSource });
			expect(await fs.realpath(userAlpha)).toBe(prior);
			expect(await discover(f, f.root, "initial-outside")).toEqual([activation(oldCommand, prior), unrelated]);
			expect(await discover(f, f.project, "initial-project")).toEqual([activation(oldCommand, prior), unrelated]);
			const projectFiles = ["installed_plugins.json", "omp-plugins.lock.json"].map(file =>
				path.join(f.projectPlugins, file),
			);
			const projectState = await Promise.all(projectFiles.map(file => fs.readFile(file, "utf8")));
			const oldLink = await fs.readlink(projectAlpha);

			await writePlugin(source, "beta", newCommand);
			if (interrupt) await stopBetweenScopes(f);
			else await runWorker(f, "replace", f.root);

			expect(await Promise.all(projectFiles.map(file => fs.readFile(file, "utf8")))).toEqual(projectState);
			expect(await fs.readlink(projectAlpha)).toBe(oldLink);
			expect(await fs.realpath(projectAlpha)).toBe(prior);
			const replacement = await fs.realpath(link(f.userPlugins, "beta"));
			expect(await physicalPackage(replacement)).toMatchObject({
				name: "beta",
				version,
				marker: newCommand,
				entrySource: extensionSource,
			});
			const userRegistry: { plugins: Record<string, { scope: string; version: string; installPath: string }[]> } =
				await Bun.file(path.join(f.userPlugins, "installed_plugins.json")).json();
			expect(userRegistry.plugins[`${plugin}@${market}`]).toEqual([
				expect.objectContaining({ scope: "user", version, installPath: replacement }),
			]);
			if (legacyLocks) {
				expect(replacement).not.toBe(prior);
				const userLock: RuntimeLock = await Bun.file(path.join(f.userPlugins, "omp-plugins.lock.json")).json();
				const projectLock: RuntimeLock = await Bun.file(
					path.join(f.projectPlugins, "omp-plugins.lock.json"),
				).json();
				expect(userLock.plugins.beta).toMatchObject({ enabled: true, marketplaceId: `${plugin}@${market}` });
				expect(projectLock.plugins.alpha).not.toHaveProperty("marketplaceId");
			}

			// Upstream replaces the canonical directory in place: the project alpha
			// and user beta links can still resolve to the same extension file.
			// Do not demand old bytes (or two activations) from that baseline.
			const shared = replacement === prior;
			if (shared) expect((await physicalPackage(prior)).identity).not.toEqual(previous.identity);
			else expect(await physicalPackage(prior)).toEqual(previous);

			expect(await discover(f, f.root, "renamed-outside")).toEqual([activation(newCommand, replacement), unrelated]);
			// This is the invariant under test. The project gets exactly one copy
			// of this marketplace ID, selected through its own install, plus the control.
			expect(await discover(f, f.project, "renamed-project")).toEqual([
				activation(shared ? newCommand : oldCommand, prior),
				unrelated,
			]);
		});
	}

	it.skipIf(process.platform !== "linux")(
		"activates one marketplace copy in a project after an outside user-only package rename",
		() => renamedMarketplace(false),
		childTimeout * 7,
	);
	it.skipIf(process.platform !== "linux")(
		"activates one marketplace copy when a package rename stops between user and project publication",
		() => renamedMarketplace(true),
		childTimeout * 7,
	);
	it.skipIf(process.platform !== "linux")(
		"prefers the untouched legacy project copy on a migrated user-only rename",
		() => renamedMarketplace(false, true),
		childTimeout * 7,
	);

	it.skipIf(process.platform !== "linux")(
		"discovers one marketplace skill tree while the registry lags the runtime link",
		async () => {
			await withFixture(async f => {
				const source = path.join(f.catalog, "plugins", plugin);
				const other = path.join(f.catalog, "plugins", control);
				const original = "scope-old-skill";
				const replacement = "scope-new-skill";
				const unrelated = "scope-unrelated-skill";
				const skillPath = (dir: string, name: string) => path.join(dir, "skills", name, "SKILL.md");
				const writeSkill = (dir: string, name: string) =>
					Bun.write(
						skillPath(dir, name),
						`---\nname: ${name}\ndescription: Fixture skill ${name}\n---\nRun the probe.\n`,
					);
				await writePlugin(source, "alpha", oldCommand);
				await writePlugin(other, control, controlCommand);
				for (const [name, dir] of [
					[plugin, source],
					[control, other],
				] as const) {
					await Bun.write(
						path.join(dir, "plugin.json"),
						JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name }),
					);
				}
				await writeSkill(source, original);
				await writeSkill(other, unrelated);
				await Bun.write(
					path.join(f.catalog, ".omp-plugin", "marketplace.json"),
					JSON.stringify({
						name: market,
						owner: { name: "Test" },
						plugins: [plugin, control].map(name => ({ name, version, source: `./plugins/${name}` })),
					}),
				);
				await runWorker(f, "seed", f.project);
				const runtimeLink = link(f.userPlugins, "alpha");
				const oldRoot = await fs.realpath(runtimeLink);
				const controlRoot = await fs.realpath(link(f.userPlugins, control));
				const registryPath = path.join(f.userPlugins, "installed_plugins.json");
				const registryBefore = await fs.readFile(registryPath, "utf8");
				const registered: { plugins: Record<string, { installPath: string }[]> } = JSON.parse(registryBefore);
				expect(registered.plugins[`${plugin}@${market}`]?.[0]?.installPath).toBe(oldRoot);
				const discoverSkills = async (phase: string) => {
					const output = path.join(f.root, `${phase}.json`);
					const pid = await runWorker(f, "read-skills", f.root, output);
					const receipt: SkillReceipt = await Bun.file(output).json();
					expect(receipt.pid).toBe(pid);
					return receipt.skills.sort((a, b) => a.name.localeCompare(b.name));
				};
				const stable = [
					{ name: original, path: skillPath(oldRoot, original) },
					{ name: unrelated, path: skillPath(controlRoot, unrelated) },
				];
				expect(await discoverSkills("initial-skills")).toEqual(stable);

				await fs.rm(skillPath(source, original));
				await writeSkill(source, replacement);
				await runWorker(f, "stop-before-registry", f.root);
				const newRoot = await fs.realpath(runtimeLink);
				expect(newRoot).not.toBe(oldRoot);
				expect(await Bun.file(skillPath(newRoot, replacement)).exists()).toBe(true);
				expect(await Bun.file(skillPath(oldRoot, original)).exists()).toBe(true);
				expect(await fs.readFile(registryPath, "utf8")).toBe(registryBefore);
				const lock: RuntimeLock = await Bun.file(path.join(f.userPlugins, "omp-plugins.lock.json")).json();
				expect(lock.plugins.alpha).toMatchObject({ enabled: true, marketplaceId: `${plugin}@${market}` });
				expect(await discoverSkills("interrupted-skills")).toEqual(stable);

				await runWorker(f, "replace", f.root);
				const completed = await fs.realpath(runtimeLink);
				expect(await discoverSkills("completed-skills")).toEqual([
					{ name: replacement, path: skillPath(completed, replacement) },
					{ name: unrelated, path: skillPath(controlRoot, unrelated) },
				]);
			});
		},
		childTimeout * 7,
	);

	it.skipIf(process.platform !== "linux")(
		"prefers the migrated project copy when a project-first rename leaves the user lock legacy",
		async () => {
			await withFixture(async f => {
				const source = path.join(f.catalog, "plugins", plugin);
				const other = path.join(f.catalog, "plugins", control);
				const userLocal = path.join(f.root, "local", "user-local");
				const projectLocal = path.join(f.root, "local", "project-local");
				const original = "scope-old-skill";
				const replacement = "scope-new-skill";
				const unrelated = "scope-unrelated-skill";
				const userSkill = "scope-user-local-skill";
				const projectSkill = "scope-project-local-skill";
				const skillPath = (dir: string, name: string) => path.join(dir, "skills", name, "SKILL.md");
				const makeSkill = async (dir: string, pluginName: string, name: string) => {
					await Bun.write(
						path.join(dir, "plugin.json"),
						JSON.stringify({
							$schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
							name: pluginName,
						}),
					);
					await Bun.write(
						skillPath(dir, name),
						`---\nname: ${name}\ndescription: Fixture skill ${name}\n---\nRun the probe.\n`,
					);
				};
				for (const [dir, name, command, skill] of [
					[source, "alpha", oldCommand, original],
					[other, control, controlCommand, unrelated],
					[userLocal, "user-local", "scope-user-local", userSkill],
					[projectLocal, "project-local", "scope-project-local", projectSkill],
				] as const) {
					await writePlugin(dir, name, command);
					await makeSkill(dir, name, skill);
				}
				await Bun.write(
					path.join(f.catalog, ".omp-plugin", "marketplace.json"),
					JSON.stringify({
						name: market,
						owner: { name: "Test" },
						plugins: [plugin, control].map(name => ({ name, version, source: `./plugins/${name}` })),
					}),
				);
				await runWorker(f, "seed", f.project);
				const projectLockFile = path.join(f.projectPlugins, "omp-plugins.lock.json");
				const userLockFile = path.join(f.userPlugins, "omp-plugins.lock.json");
				for (const file of [projectLockFile, userLockFile]) {
					const lock: RuntimeLock = await Bun.file(file).json();
					for (const state of Object.values(lock.plugins)) delete state.marketplaceId;
					await Bun.write(file, JSON.stringify(lock));
				}
				await runWorker(f, "link-local", f.root, "user-local");
				await runWorker(f, "link-local", f.project, "project-local");
				for (const [file, local] of [
					[userLockFile, "user-local"],
					[projectLockFile, "project-local"],
				] as const) {
					const lock: RuntimeLock = await Bun.file(file).json();
					expect(lock.plugins.alpha?.enabled).toBe(true);
					expect(lock.plugins.alpha).not.toHaveProperty("marketplaceId");
					expect(lock.plugins[local]).toMatchObject({ enabled: true, marketplaceId: null });
				}

				const id = `${plugin}@${market}`;
				const userRegistryFile = path.join(f.userPlugins, "installed_plugins.json");
				const projectRegistryFile = path.join(f.projectPlugins, "installed_plugins.json");
				const userRegistryBefore = await fs.readFile(userRegistryFile, "utf8");
				const userLockBefore = await fs.readFile(userLockFile, "utf8");
				const userModules = path.join(f.userPlugins, "node_modules");
				const userModulesBefore = (await fs.readdir(userModules)).sort();
				const userAlpha = link(f.userPlugins, "alpha");
				const userAlphaBefore = await fs.readlink(userAlpha);
				const prior = await fs.realpath(userAlpha);
				const originalCopy = await physicalPackage(prior);
				const controlRoot = await fs.realpath(link(f.userPlugins, control));
				expect(await fs.realpath(link(f.projectPlugins, "alpha"))).toBe(prior);
				const beforeProject: { plugins: Record<string, { installPath: string }[]> } =
					await Bun.file(projectRegistryFile).json();
				expect(beforeProject.plugins[id]).toEqual([
					expect.objectContaining({ scope: "project", installPath: prior }),
				]);
				const beforeUser: typeof beforeProject = JSON.parse(userRegistryBefore);
				expect(beforeUser.plugins[id]).toEqual([expect.objectContaining({ scope: "user", installPath: prior })]);

				const discoverSkills = async (phase: string) => {
					const output = path.join(f.root, `${phase}.json`);
					const pid = await runWorker(f, "read-skills", f.project, output);
					const receipt: SkillReceipt = await Bun.file(output).json();
					expect(receipt.pid).toBe(pid);
					return receipt.skills.sort((a, b) => a.name.localeCompare(b.name));
				};
				const stableCommands = [
					activation(controlCommand, controlRoot),
					activation("scope-project-local", projectLocal),
					activation("scope-user-local", userLocal),
				];
				const stableSkills = [
					{ name: projectSkill, path: skillPath(projectLocal, projectSkill) },
					{ name: unrelated, path: skillPath(controlRoot, unrelated) },
					{ name: userSkill, path: skillPath(userLocal, userSkill) },
				];
				expect(await discover(f, f.project, "project-first-before")).toEqual([
					activation(oldCommand, prior),
					...stableCommands,
				]);
				expect(await discoverSkills("project-first-skills-before")).toEqual([
					{ name: original, path: skillPath(prior, original) },
					...stableSkills,
				]);

				await writePlugin(source, "beta", newCommand);
				await fs.rm(skillPath(source, original));
				await makeSkill(source, "beta", replacement);
				await stopBetweenScopes(f, "project");
				expect(await fs.readFile(userRegistryFile, "utf8")).toBe(userRegistryBefore);
				expect(await fs.readFile(userLockFile, "utf8")).toBe(userLockBefore);
				expect((await fs.readdir(userModules)).sort()).toEqual(userModulesBefore);
				expect(await fs.readlink(userAlpha)).toBe(userAlphaBefore);
				expect(await fs.realpath(userAlpha)).toBe(prior);
				expect(await physicalPackage(prior)).toEqual(originalCopy);
				const newRoot = await fs.realpath(link(f.projectPlugins, "beta"));
				expect(newRoot).not.toBe(prior);
				const projectRegistry: typeof beforeProject = await Bun.file(projectRegistryFile).json();
				expect(projectRegistry.plugins[id]).toEqual([
					expect.objectContaining({ scope: "project", version, installPath: newRoot }),
				]);
				const projectLock: RuntimeLock = await Bun.file(projectLockFile).json();
				expect(projectLock.plugins.alpha).toBeUndefined();
				expect(projectLock.plugins.beta).toMatchObject({ enabled: true, marketplaceId: id });
				expect(await Bun.file(skillPath(prior, original)).exists()).toBe(true);
				expect(await Bun.file(skillPath(newRoot, replacement)).exists()).toBe(true);

				expect({
					commands: await discover(f, f.project, "project-first-after"),
					skills: await discoverSkills("project-first-skills-after"),
				}).toEqual({
					commands: [activation(newCommand, newRoot), ...stableCommands],
					skills: [{ name: replacement, path: skillPath(newRoot, replacement) }, ...stableSkills],
				});
			});
		},
		childTimeout * 7,
	);
}

if (process.argv[2] === workerArg) await worker();
else await registerTests();
