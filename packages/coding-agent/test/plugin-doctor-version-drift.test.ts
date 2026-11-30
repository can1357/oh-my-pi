import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/manager";
import type { DoctorCheck, PluginRuntimeState } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/types";
import * as piUtils from "@oh-my-pi/pi-utils";

// Regression for #11090: `omp-plugins.lock.json` can diverge from the package
// version in node_modules. `plugin doctor` must surface the stale copy instead
// of treating the on-disk manifest alone as proof of health.
describe("PluginManager.doctor version drift", () => {
	let tmp: piUtils.TempDir;
	let tmpRoot: string;
	let pluginsDir: string;
	let pluginsNodeModules: string;

	beforeEach(async () => {
		tmp = piUtils.TempDir.createSync("@omp-plugin-drift-");
		tmpRoot = tmp.path();
		pluginsDir = path.join(tmpRoot, "plugins");
		pluginsNodeModules = path.join(pluginsDir, "node_modules");
		await fs.mkdir(pluginsNodeModules, { recursive: true });

		vi.spyOn(piUtils, "getPluginsDir").mockReturnValue(pluginsDir);
		vi.spyOn(piUtils, "getPluginsNodeModules").mockReturnValue(pluginsNodeModules);
		vi.spyOn(piUtils, "getPluginsPackageJson").mockReturnValue(path.join(pluginsDir, "package.json"));
		vi.spyOn(piUtils, "getPluginsLockfile").mockReturnValue(path.join(pluginsDir, "omp-plugins.lock.json"));
		vi.spyOn(piUtils, "getProjectDir").mockReturnValue(tmpRoot);
		vi.spyOn(piUtils, "getProjectPluginOverridesPath").mockReturnValue(path.join(tmpRoot, "plugin-overrides.json"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await tmp.remove();
	});

	async function seed(name: string, diskVersion: string, lockVersion: string): Promise<void> {
		const installedDir = path.join(pluginsNodeModules, name);
		await fs.mkdir(installedDir, { recursive: true });
		await Bun.write(
			path.join(installedDir, "package.json"),
			JSON.stringify({ name, version: diskVersion, omp: { version: diskVersion } }, null, 2),
		);
		await Bun.write(
			path.join(pluginsDir, "package.json"),
			JSON.stringify({ name: "omp-plugins", private: true, dependencies: { [name]: `^${lockVersion}` } }, null, 2),
		);
		const state: PluginRuntimeState = { version: lockVersion, enabledFeatures: null, enabled: true };
		await Bun.write(
			path.join(pluginsDir, "omp-plugins.lock.json"),
			JSON.stringify({ plugins: { [name]: state }, settings: {} }, null, 2),
		);
	}

	const NAME = "@scope/plugin";
	const check = (checks: DoctorCheck[], suffix = "") => checks.find(c => c.name === `plugin:${NAME}${suffix}`);

	/** Makes `bun install` "reinstall" the plugin with `manifest`, or fail when it is undefined. */
	function mockInstall(manifest?: Record<string, unknown>) {
		const install = Bun.spawn([process.execPath, "-e", manifest ? "" : "process.exit(1)"], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		if (manifest) {
			Object.defineProperty(install, "exited", {
				get: async () => {
					await Bun.write(path.join(pluginsNodeModules, NAME, "package.json"), JSON.stringify(manifest));
					return 0;
				},
			});
		}
		return vi.spyOn(Bun, "spawn").mockReturnValue(install);
	}

	test("reports an error when the lock version differs from the installed version", async () => {
		await seed(NAME, "1.0.2", "1.0.3");
		const drift = check(await new PluginManager(tmpRoot).doctor(), ":version");
		expect(drift?.status).toBe("error");
		expect(drift?.message).toContain("v1.0.3");
		expect(drift?.message).toContain("v1.0.2");
	});

	test("reconciles version drift by re-extracting only the drifted package", async () => {
		await seed(NAME, "1.0.2", "1.0.3");
		const spawnSpy = mockInstall({ name: NAME, version: "1.0.3", omp: { version: "1.0.3" } });
		const checks = await new PluginManager(tmpRoot).doctor({ fix: true });
		// Targeted repair: bare `bun install`, no global `--force` re-extracting sibling plugins.
		expect(spawnSpy).toHaveBeenCalledWith(
			[process.execPath, "install"],
			expect.objectContaining({ cwd: pluginsDir }),
		);
		expect(check(checks, ":version")).toEqual({
			name: `plugin:${NAME}:version`,
			status: "ok",
			message: "Reconciled version drift: node_modules now matches lock v1.0.3",
			fixed: true,
		});
		// Rescan: the plugin check reflects the freshly installed version.
		expect(check(checks)).toMatchObject({ message: "v1.0.3" });
	});

	test("restores the stale package when repair fails", async () => {
		await seed(NAME, "1.0.2", "1.0.3");
		mockInstall();
		const checks = await new PluginManager(tmpRoot).doctor({ fix: true });
		expect(check(checks, ":version")).toMatchObject({ status: "error", fixed: false });
		expect(await Bun.file(path.join(pluginsNodeModules, NAME, "package.json")).json()).toMatchObject({
			version: "1.0.2",
		});
	});

	test("revalidates the repaired plugin so a newly broken manifest surfaces", async () => {
		await seed(NAME, "1.0.2", "1.0.3");
		mockInstall({ name: NAME, version: "1.0.3", omp: { version: "1.0.3", tools: "./missing.js" } });
		const checks = await new PluginManager(tmpRoot).doctor({ fix: true });
		expect(check(checks, ":version")).toMatchObject({ fixed: true });
		expect(check(checks, ":tools")).toEqual({
			name: `plugin:${NAME}:tools`,
			status: "error",
			message: `Tools entry "./missing.js" not found`,
		});
	});

	test("does not report version drift for a config-only local link", async () => {
		const name = NAME;
		await seed(name, "1.0.2", "1.0.2");
		const sourcePath = path.join(tmpRoot, "linked-plugin");
		await fs.mkdir(sourcePath, { recursive: true });
		await Bun.write(
			path.join(sourcePath, "package.json"),
			JSON.stringify({ name, version: "1.0.3", omp: { version: "1.0.3" } }),
		);
		const installedPath = path.join(pluginsNodeModules, name);
		await fs.rm(installedPath, { recursive: true });
		await fs.symlink(sourcePath, installedPath);
		await Bun.write(
			path.join(pluginsDir, "package.json"),
			JSON.stringify({ name: "omp-plugins", private: true, dependencies: {} }),
		);

		const checks = await new PluginManager(tmpRoot).doctor();
		expect(check(checks)).toMatchObject({ message: "v1.0.3" });
		expect(check(checks, ":version")).toBeUndefined();
	});

	test("does not report drift when the lock version matches the installed version", async () => {
		await seed(NAME, "1.0.3", "1.0.3");
		const checks = await new PluginManager(tmpRoot).doctor();
		expect(check(checks, ":version")).toBeUndefined();
		expect(checks.filter(c => c.status === "error")).toHaveLength(0);
	});
});
