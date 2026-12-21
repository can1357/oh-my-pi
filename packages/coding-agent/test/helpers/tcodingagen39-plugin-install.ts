/**
 * Shared fixture for `PluginManager` install tests: points the pi-utils plugin
 * path getters at a temp tree and fakes `Bun.spawn` so `bun install`/`update`
 * side effects are simulated on disk without hitting the network.
 */
import { afterEach, beforeEach, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as piUtils from "@oh-my-pi/pi-utils";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import type { Subprocess } from "bun";

export interface PluginEnv {
	root: string;
	dir: string;
	nodeModules: string;
	pkgJson: string;
	lockfile: string;
}

/** Registers hooks creating a fresh plugin tree per test; fields are valid inside tests. */
export function usePluginEnv(): PluginEnv {
	const env: PluginEnv = { root: "", dir: "", nodeModules: "", pkgJson: "", lockfile: "" };
	beforeEach(async () => {
		env.root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-plugin-install-"));
		env.dir = path.join(env.root, "plugins");
		env.nodeModules = path.join(env.dir, "node_modules");
		env.pkgJson = path.join(env.dir, "package.json");
		env.lockfile = path.join(env.root, "omp-plugins.lock.json");
		await fs.mkdir(env.nodeModules, { recursive: true });
		vi.spyOn(piUtils, "getPluginsDir").mockReturnValue(env.dir);
		vi.spyOn(piUtils, "getPluginsNodeModules").mockReturnValue(env.nodeModules);
		vi.spyOn(piUtils, "getPluginsPackageJson").mockReturnValue(env.pkgJson);
		vi.spyOn(piUtils, "getPluginsLockfile").mockReturnValue(env.lockfile);
		vi.spyOn(piUtils, "getProjectDir").mockReturnValue(env.root);
		vi.spyOn(piUtils, "getProjectPluginOverridesPath").mockReturnValue(path.join(env.root, "plugin-overrides.json"));
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await removeWithRetries(env.root);
	});
	return env;
}

/** Writes the plugins `package.json` manifest with the given dependencies. */
export function writeManifest(env: PluginEnv, dependencies: Record<string, string>): Promise<number> {
	return Bun.write(env.pkgJson, JSON.stringify({ name: "omp-plugins", private: true, dependencies }, null, 2));
}

export function writeLock(env: PluginEnv, name: string, version: string, enabled = true): Promise<number> {
	return Bun.write(
		env.lockfile,
		JSON.stringify({ plugins: { [name]: { version, enabledFeatures: null, enabled } }, settings: {} }),
	);
}

/** Writes `node_modules/<name>/package.json` (`{ name, ...manifest }`) plus extra files relative to it. */
export async function writePackage(
	env: PluginEnv,
	name: string,
	manifest: Record<string, unknown>,
	files: Record<string, string> = {},
): Promise<void> {
	const dir = path.join(env.nodeModules, name);
	await Bun.write(path.join(dir, "package.json"), JSON.stringify({ name, ...manifest }, null, 2));
	for (const file in files) await Bun.write(path.join(dir, file), files[file]);
}

/** Simulates `bun install` adding `name` to the manifest and node_modules. */
export async function simulateInstall(
	env: PluginEnv,
	name: string,
	spec: string,
	manifest: Record<string, unknown>,
	files?: Record<string, string>,
): Promise<void> {
	await writeManifest(env, { [name]: spec });
	await writePackage(env, name, manifest, files);
}

export function textStream(text = ""): ReadableStream<Uint8Array> {
	const body = new Response(text).body;
	if (!body) throw new Error("Failed to create response stream");
	return body;
}

/**
 * Fakes `Bun.spawn`: `bun pm cache` reports a nonexistent cache dir; every other
 * command exits 0 once `effect` settles (a rejected effect fails the command's caller).
 * Returns the recorded commands.
 */
export function mockSpawn(
	env: PluginEnv,
	effect: (cmd: string[], cwd: string | undefined) => Promise<unknown> | undefined = () => undefined,
): string[][] {
	const calls: string[][] = [];
	vi.spyOn(Bun, "spawn").mockImplementation(((cmd: string[], options?: { cwd?: string }) => {
		calls.push([...cmd]);
		const isCache = cmd[1] === "pm";
		const exited = isCache ? Promise.resolve() : Promise.resolve(effect(cmd, options?.cwd));
		return {
			pid: 1,
			stdout: textStream(isCache ? path.join(env.root, "no-such-bun-cache") : ""),
			stderr: textStream(),
			exited: exited.then(() => 0),
		} as Subprocess;
	}) as typeof Bun.spawn);
	return calls;
}
