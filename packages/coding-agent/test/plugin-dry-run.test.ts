import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type PluginCommandArgs, runPluginCommand } from "@oh-my-pi/pi-coding-agent/cli/plugin-cli";
import Update from "@oh-my-pi/pi-coding-agent/commands/update";
import * as piUtils from "@oh-my-pi/pi-utils";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import type { CliConfig } from "@oh-my-pi/pi-utils/cli";
import { initTheme } from "../src/ui/theme/service";

const PLUGIN_ID = "hello@fixmkt";
const LINKED = "lp";
const UPGRADE_PREVIEW = `Would upgrade ${PLUGIN_ID} (user): 1.0.0 -> 2.0.0`;
const CLI_CONFIG: CliConfig = { bin: "omp", version: "0.0.0-test", commands: new Map() };

async function writeMarketplace(dir: string, name: string, version: string | undefined): Promise<void> {
	await Bun.write(
		path.join(dir, ".claude-plugin", "marketplace.json"),
		JSON.stringify({
			name,
			owner: { name: "fixture" },
			plugins: [{ name: "hello", source: "./plugins/hello", version, description: "fixture" }],
		}),
	);
	await Bun.write(
		path.join(dir, "plugins", "hello", ".claude-plugin", "plugin.json"),
		JSON.stringify({ name: "hello", version, description: "fixture" }),
	);
	await Bun.write(
		path.join(dir, "plugins", "hello", "skills", "hi", "SKILL.md"),
		`---\nname: hi\ndescription: hi ${version}\n---\nhi\n`,
	);
}

/** Every file (bytes) and symlink (target) under `dir`, so any write, delete, new entry or repoint shows up. */
async function snapshotTree(dir: string): Promise<Record<string, string>> {
	const snapshot: Record<string, string> = {};
	for (const entry of await fs.readdir(dir, { recursive: true, withFileTypes: true })) {
		const entryPath = path.join(entry.parentPath, entry.name);
		const key = path.relative(dir, entryPath);
		if (entry.isSymbolicLink()) snapshot[key] = `-> ${await fs.readlink(entryPath)}`;
		else if (entry.isFile()) snapshot[key] = await Bun.file(entryPath).text();
	}
	return snapshot;
}

describe("plugin --dry-run beyond install, uninstall and link", () => {
	let root: string;
	let pluginsDir: string;
	let marketplaceDir: string;
	let otherMarketplaceDir: string;
	let output: string[];

	beforeAll(async () => {
		initTheme();
	});

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-plugin-dry-run-"));
		pluginsDir = path.join(root, "state", "plugins");
		marketplaceDir = path.join(root, "marketplace");
		otherMarketplaceDir = path.join(root, "other-marketplace");
		const projectDir = path.join(root, "project");
		spyOn(piUtils, "getPluginsDir").mockReturnValue(pluginsDir);
		spyOn(piUtils, "getPluginsNodeModules").mockReturnValue(path.join(pluginsDir, "node_modules"));
		spyOn(piUtils, "getPluginsPackageJson").mockReturnValue(path.join(pluginsDir, "package.json"));
		spyOn(piUtils, "getPluginsLockfile").mockReturnValue(path.join(pluginsDir, "omp-plugins.lock.json"));
		spyOn(piUtils, "getMarketplacesRegistryPath").mockReturnValue(path.join(root, "state", "marketplaces.json"));
		spyOn(piUtils, "getProjectDir").mockReturnValue(projectDir);
		spyOn(piUtils, "getProjectPluginOverridesPath").mockReturnValue(
			path.join(projectDir, ".omp", "plugin-overrides.json"),
		);
		output = [];
		spyOn(console, "log").mockImplementation((...args: unknown[]) => {
			output.push(args.map(String).join(" "));
		});
		spyOn(console, "error").mockImplementation(() => undefined);

		// An npm-installed plugin as package.json records it, for the npm/git upgrade path.
		await Bun.write(
			path.join(pluginsDir, "package.json"),
			JSON.stringify({ name: "omp-plugins", private: true, dependencies: { "remote-pkg": "^1.0.0" } }),
		);
		// A linked local plugin with a feature and a setting, for enable/features/config.
		const linkedDir = path.join(root, LINKED);
		await Bun.write(
			path.join(linkedDir, "package.json"),
			JSON.stringify({
				name: LINKED,
				version: "1.0.0",
				omp: {
					features: { search: { description: "search", default: false } },
					settings: { apiKey: { type: "string", description: "key" } },
				},
			}),
		);
		await runPluginCommand({ action: "link", args: [linkedDir], flags: {} });
		await runPluginCommand({ action: "config", args: ["set", LINKED, "apiKey", "k1"], flags: {} });
		await runPluginCommand({ action: "disable", args: [LINKED], flags: {} });

		await writeMarketplace(marketplaceDir, "fixmkt", "1.0.0");
		await writeMarketplace(otherMarketplaceDir, "othermkt", "1.0.0");
		await runPluginCommand({ action: "marketplace", args: ["add", marketplaceDir], flags: {} });
		await runPluginCommand({ action: "install", args: [PLUGIN_ID], flags: {} });
		// A newer version is now available, so upgrade and marketplace update have real work to do.
		await writeMarketplace(marketplaceDir, "fixmkt", "2.0.0");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await removeWithRetries(root);
	});

	async function record(run: () => Promise<unknown>): Promise<string> {
		output.length = 0;
		await run();
		return output.join("\n");
	}

	function command(action: PluginCommandArgs["action"], args: string[] = [], flags: PluginCommandArgs["flags"] = {}) {
		return runPluginCommand({ action, args, flags });
	}

	function upgrade(args: string[] = [PLUGIN_ID], dryRun = true) {
		return record(() => command("upgrade", args, { dryRun }));
	}

	async function unchanged(run: () => Promise<string>, expected: string): Promise<void> {
		const before = await snapshotTree(root);
		expect(await run()).toContain(expected);
		expect(await snapshotTree(root)).toEqual(before);
	}

	async function refused(run: () => Promise<unknown>, message: string): Promise<void> {
		const exit = spyOn(process, "exit").mockImplementation(() => {
			throw new Error("process.exit");
		});
		try {
			await expect(run()).rejects.toThrow("process.exit");
			expect(exit).toHaveBeenCalledWith(1);
			expect(console.error).toHaveBeenCalledWith(expect.stringContaining(message));
		} finally {
			exit.mockRestore();
		}
	}

	test.each(["named", "all", "update command"] as const)(
		"previews upgrades without editing plugin state (%s)",
		async kind => {
			const run =
				kind === "update command"
					? () => record(() => new Update(["--plugins", "--check"], CLI_CONFIG).run())
					: () => upgrade(kind === "named" ? [PLUGIN_ID] : []);
			await unchanged(run, UPGRADE_PREVIEW);
		},
	);

	test.each([
		["1.0.0", "reinstall"],
		["0.5.0", "downgrade"],
		[undefined, "downgrade"],
		["nightly", "upgrade"],
	] as const)("previews %s releases consistently with real upgrade", async (version, verb) => {
		await writeMarketplace(marketplaceDir, "fixmkt", version);
		if (!version) await command("marketplace", ["update", "fixmkt"]);
		const release = version ?? "0.0.0";
		const expected = `Would ${verb} ${PLUGIN_ID} (user): 1.0.0 -> ${release}`;
		await unchanged(() => upgrade(), expected);
		await unchanged(() => upgrade([]), version === "nightly" ? expected : "All marketplace plugins are up to date");
		expect(await upgrade([PLUGIN_ID], false)).toContain(`Upgraded ${PLUGIN_ID} (user) to ${release}`);
	});

	test("validates --scope only when targeting one plugin", async () => {
		const before = await snapshotTree(root);
		await refused(
			() => command("upgrade", [PLUGIN_ID], { dryRun: true, scope: "project" }),
			"is not installed in project scope",
		);
		const preview = await record(() => command("upgrade", [], { dryRun: true, scope: "user" }));
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining("--scope is ignored"));
		expect(preview).toContain(UPGRADE_PREVIEW);
		expect(await snapshotTree(root)).toEqual(before);
	});

	test.each(["runtime conflict", "invalid cache version"] as const)(
		"refuses a release with %s before changing state",
		async problem => {
			const pluginDir = path.join(marketplaceDir, "plugins", "hello");
			const conflict = problem === "runtime conflict";
			if (conflict)
				await Bun.write(path.join(pluginDir, "package.json"), JSON.stringify({ name: LINKED, version: "2.0.0" }));
			else
				await Bun.write(
					path.join(pluginDir, ".claude-plugin", "plugin.json"),
					JSON.stringify({ name: "hello", version: "2/0" }),
				);
			await command("marketplace", ["update", "fixmkt"]);
			const before = await snapshotTree(root);
			const message = conflict ? `Runtime package name "${LINKED}" conflicts` : 'Invalid version for cache: "2/0"';
			for (const dryRun of [true, false]) await refused(() => upgrade([PLUGIN_ID], dryRun), message);
			if (conflict) {
				for (const dryRun of [true, false]) {
					const log = await upgrade([], dryRun);
					expect(log).toContain("All marketplace plugins are up to date");
					expect(log).not.toContain(UPGRADE_PREVIEW);
				}
			}
			expect(await snapshotTree(root)).toEqual(before);
		},
	);

	test("all-plugin upgrade leaves out an unversioned source installed from a non-semver tag", async () => {
		for (const version of ["nightly", undefined]) {
			await writeMarketplace(marketplaceDir, "fixmkt", version);
			await command("marketplace", ["update", "fixmkt"]);
			if (version) await upgrade([PLUGIN_ID], false);
		}
		const before = await snapshotTree(root);
		const log = await upgrade([]);
		expect(log).toContain("All marketplace plugins are up to date");
		expect(log).not.toContain("0.0.0");
		await upgrade([], false);
		expect(await snapshotTree(root)).toEqual(before);
		expect(await upgrade()).toContain(`Would upgrade ${PLUGIN_ID} (user): nightly -> 0.0.0`);
	});

	test("install <npm-pkg> --dry-run does not create the plugins package.json", async () => {
		await fs.rm(path.join(pluginsDir, "package.json"));
		await unchanged(() => record(() => command("install", ["left-pad"], { dryRun: true })), "Would install left-pad");
	});

	test("list --dry-run still lists installed plugins", async () => {
		await unchanged(() => record(() => command("list", [], { dryRun: true })), PLUGIN_ID);
	});

	const unsupported: Array<[string, () => Pick<PluginCommandArgs, "action" | "args"> & Partial<PluginCommandArgs>]> = [
		["marketplace update <name>", () => ({ action: "marketplace", args: ["update", "fixmkt"] })],
		["marketplace update (all)", () => ({ action: "marketplace", args: ["update"] })],
		["marketplace add", () => ({ action: "marketplace", args: ["add", otherMarketplaceDir] })],
		["marketplace remove", () => ({ action: "marketplace", args: ["remove", "fixmkt"] })],
		["disable (marketplace)", () => ({ action: "disable", args: [PLUGIN_ID] })],
		["enable (npm/link)", () => ({ action: "enable", args: [LINKED] })],
		["upgrade <npm package>", () => ({ action: "upgrade", args: ["remote-pkg"] })],
		["features --enable", () => ({ action: "features", args: [LINKED], flags: { enable: "search" } })],
		["features --set", () => ({ action: "features", args: [LINKED], flags: { set: "search" } })],
		["config set", () => ({ action: "config", args: ["set", LINKED, "apiKey", "k2"] })],
		["config delete", () => ({ action: "config", args: ["delete", LINKED, "apiKey"] })],
		["doctor --fix", () => ({ action: "doctor", args: [], flags: { fix: true } })],
	];

	for (const [label, cmd] of unsupported) {
		test(`${label} --dry-run exits 1 and changes no plugin state`, async () => {
			const before = await snapshotTree(root);
			const { action, args, flags } = cmd();
			await refused(() => command(action, args, { ...flags, dryRun: true }), "--dry-run is not supported");
			expect(await snapshotTree(root)).toEqual(before);
		});
	}

	test("forgetting an offline project requires doctor --fix and never runs in preview", async () => {
		const before = await snapshotTree(root);
		const forgetMissing = path.join(root, "deleted", "installed_plugins.json");
		await refused(() => command("doctor", [], { forgetMissing }), "--forget-missing requires");
		await refused(() => command("uninstall", [PLUGIN_ID], { fix: true, forgetMissing }), "--forget-missing requires");
		await refused(
			() => command("doctor", [], { fix: true, dryRun: true, forgetMissing }),
			"--dry-run is not supported",
		);
		expect(await snapshotTree(root)).toEqual(before);
	});

	test("upgrade <unknown name> --dry-run reports that it is not installed", async () => {
		await refused(() => upgrade(["nosuchplugin"]), "nosuchplugin is not installed");
	});
});
