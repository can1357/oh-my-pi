/**
 * Routing tests for `omp plugin install <local-path>` (#1945): local paths go
 * through `PluginManager.link` (symlink + lockfile entry), never the npm
 * `install` path that produced `Invalid package name: .`.
 *
 * `flags.json` keeps the renderer on the JSON branch, which needs no theme.
 */
import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { runPluginCommand } from "@oh-my-pi/pi-coding-agent/cli/plugin-cli";
import { PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/manager";
import { MarketplaceManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import type { InstalledPlugin } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/types";
import { usePluginEnv, writeManifest } from "./helpers/tcodingagen39-plugin-install";

const FAKE_INSTALLED: InstalledPlugin = {
	name: "kimi-datasource",
	version: "1.0.0",
	path: "/tmp/fake/plugins/node_modules/kimi-datasource",
	manifest: { version: "1.0.0" },
	enabledFeatures: null,
	enabled: true,
};
const LOCK_ENTRY = { version: "1.0.0", enabledFeatures: null, enabled: true };

describe("runPluginCommand({ action: 'install', args: [<local>] })", () => {
	const env = usePluginEnv();
	const linkTarget = (name = "kimi-datasource") => path.join(env.nodeModules, name);

	async function createLocalPlugin(
		name = "kimi-datasource",
		version = "1.0.0",
		dir = path.join(env.root, name),
	): Promise<string> {
		await Bun.write(
			path.join(dir, "package.json"),
			JSON.stringify({ name, version, omp: { extensions: ["./src/extension.ts"] } }),
		);
		return dir;
	}

	beforeEach(() => {
		// runPluginCommand enumerates marketplaces; none must compete with local paths.
		spyOn(MarketplaceManager.prototype, "listMarketplaces").mockResolvedValue([]);
		spyOn(console, "log").mockImplementation(() => undefined);
		spyOn(console, "error").mockImplementation(() => undefined);
	});

	test.each([
		// A bare package name must stay on the npm path.
		["some-pkg", false, "install"],
		[".", false, "link"],
		[".", true, undefined],
	] as const)("install %s (dryRun=%p) dispatches to %s", async (arg, dryRun, expected) => {
		const spies = {
			link: spyOn(PluginManager.prototype, "link").mockResolvedValue(FAKE_INSTALLED),
			install: spyOn(PluginManager.prototype, "install").mockResolvedValue(FAKE_INSTALLED),
		};

		await runPluginCommand({ action: "install", args: [arg], flags: { dryRun, json: true } });

		expect(spies.link.mock.calls.map(call => call[0])).toEqual(expected === "link" ? [arg] : []);
		expect(spies.install.mock.calls.map(call => call[0])).toEqual(expected === "install" ? [arg] : []);
	});

	test("link dry-run leaves filesystem state untouched", async () => {
		await runPluginCommand({
			action: "link",
			args: [await createLocalPlugin()],
			flags: { dryRun: true, json: true },
		});

		await expect(fs.lstat(linkTarget())).rejects.toHaveProperty("code", "ENOENT");
		expect(await Bun.file(env.lockfile).exists()).toBe(false);
	});

	test("real local plugin directory: install symlinks it like link would", async () => {
		const localPlugin = await createLocalPlugin();

		await runPluginCommand({ action: "install", args: [localPlugin], flags: { json: true } });

		expect((await fs.lstat(linkTarget())).isSymbolicLink()).toBe(true);
		expect(await fs.readlink(linkTarget())).toBe(localPlugin);
		expect((await Bun.file(env.lockfile).json()).plugins["kimi-datasource"]).toEqual(LOCK_ENTRY);
	});

	test("links over a real directory left by a git install", async () => {
		const localPlugin = await createLocalPlugin();
		await Bun.write(path.join(linkTarget(), "package.json"), JSON.stringify({ name: "kimi-datasource" }));

		await new PluginManager(env.root).link(localPlugin);

		expect((await fs.lstat(linkTarget())).isSymbolicLink()).toBe(true);
		expect(await fs.readlink(linkTarget())).toBe(localPlugin);
	});

	test("rejects a package name that could escape the plugin directory", async () => {
		const sentinel = path.join(env.root, "victim", "sentinel.txt");
		await Bun.write(sentinel, "keep");

		// The hostile name resolves to `victim` from node_modules; the source itself stays inside the root.
		const source = await createLocalPlugin("../../victim", "1.0.0", path.join(env.root, "escape-source"));
		await expect(new PluginManager(env.root).link(source)).rejects.toThrow("Invalid package name");
		expect(await Bun.file(sentinel).text()).toBe("keep");
	});

	test("uninstall removes a linked scoped plugin from node_modules", async () => {
		const name = "@getpipher/omp-statusline";
		const manager = new PluginManager(env.root);

		await manager.link(await createLocalPlugin(name));
		await manager.uninstall(name);

		await expect(fs.lstat(linkTarget(name))).rejects.toHaveProperty("code", "ENOENT");
	});

	test("list --json includes linked local plugin without package dependencies", async () => {
		const output: string[] = [];
		spyOn(console, "log").mockImplementation(message => {
			output.push(String(message));
		});
		spyOn(MarketplaceManager.prototype, "listInstalledPlugins").mockResolvedValue([]);

		await runPluginCommand({ action: "link", args: [await createLocalPlugin()], flags: { json: true } });
		output.length = 0;
		await runPluginCommand({ action: "list", args: [], flags: { json: true } });

		const listed = JSON.parse(output.join("\n")) as { npm: InstalledPlugin[] };
		expect(listed.npm.map(plugin => plugin.name)).toContain("kimi-datasource");
	});

	test("doctor --fix preserves linked local plugin state without package dependencies", async () => {
		await writeManifest(env, {});
		const manager = new PluginManager(env.root);

		await manager.link(await createLocalPlugin());
		const checks = await manager.doctor({ fix: true });

		expect(checks.find(check => check.name === "orphan:kimi-datasource")).toBeUndefined();
		expect((await Bun.file(env.lockfile).json()).plugins["kimi-datasource"]).toEqual(LOCK_ENTRY);
		expect((await manager.list()).map(plugin => plugin.name)).toContain("kimi-datasource");
	});
});
