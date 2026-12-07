import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { getProjectAgentDir, removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

import { cfgCompactionEnabled } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { cfgEnabledModels, cfgModelRoleStorage } from "@oh-my-pi/pi-coding-agent/config/model-settings";

it("applies project role mutations over active runtime overrides", () => {
	const settings = Settings.isolated({});
	settings.overrideModelRoles({ smol: "anthropic/runtime" });

	settings.setProjectModelRole("smol", "anthropic/project");
	expect(settings.getModelRole("smol")).toBe("anthropic/project");

	settings.clearProjectModelRole("smol");
	expect(settings.getModelRole("smol")).toBeUndefined();
});

it("reports effective model-role provenance across merge precedence", () => {
	const settings = Settings.isolated({});
	// Absent → default.
	expect(settings.getModelRoleProvenance("default")).toBe("default");

	// Global only → global.
	settings.setModelRole("default", "anthropic/global");
	expect(settings.getModelRoleProvenance("default")).toBe("global");

	// Project overrides global → project.
	settings.setProjectModelRole("default", "anthropic/project");
	expect(settings.getModelRoleProvenance("default")).toBe("project");

	// Provenance follows the winning layer even when its value matches global.
	settings.overrideModelRoles({ default: "anthropic/global" });
	expect(settings.getModelRoleProvenance("default")).toBe("runtime");

	// Clearing the project role restores the pre-edit runtime override
	// (captured and restored by clearProjectModelRole). Since the runtime
	// override was set by overrideModelRoles and then the project edit
	// captured+replaced it, clearing removes both the project value and
	// the captured override, falling back to global.
	settings.clearProjectModelRole("default");
	expect(settings.getModelRoleProvenance("default")).toBe("global");
});

it("reports overlay provenance for a null tombstone that blocks the global fallback after project clear", async () => {
	const testDir = path.join(os.tmpdir(), `provenance-null-${Snowflake.next()}`);
	const projectDir = path.join(testDir, "project");
	const overlayPath = path.join(testDir, "overlay.yml");
	fs.mkdirSync(projectDir, { recursive: true });
	fs.writeFileSync(overlayPath, "modelRoles:\n  default: null\n");
	try {
		const settings = await Settings.loadIsolated({
			cwd: projectDir,
			agentDir: testDir,
			inMemory: true,
			configFiles: [overlayPath],
			overrides: { modelRoleStorage: "project" },
		});
		settings.setModelRole("default", "anthropic/global");
		settings.setProjectModelRole("default", "anthropic/project");

		// The overlay null tombstone suppresses the role in the merged view.
		expect(settings.getModelRole("default")).toBeUndefined();
		expect(settings.getModelRoleProvenance("default")).toBe("overlay");

		// Clearing the project role must not expose the global layer: the
		// overlay null is still the effective source.
		settings.clearProjectModelRole("default");
		expect(settings.getProjectModelRole("default")).toBeUndefined();
		expect(settings.getGlobalModelRole("default")).toBe("anthropic/global");
		expect(settings.getModelRole("default")).toBeUndefined();
		expect(settings.getModelRoleProvenance("default")).toBe("overlay");
	} finally {
		if (fs.existsSync(testDir)) removeSyncWithRetries(testDir);
	}
});

describe("Settings.reloadForCwd", () => {
	let settingsState: SettingsTestState | undefined;

	beforeEach(() => {
		settingsState = beginSettingsTest();
	});

	afterEach(() => {
		restoreSettingsTestState(settingsState);
		settingsState = undefined;
	});

	it("re-resolves path-scoped settings against the new directory in place", async () => {
		const projectA = path.resolve("/tmp", `reload-a-${Snowflake.next()}`);
		const projectB = path.resolve("/tmp", `reload-b-${Snowflake.next()}`);
		const settings = Settings.isolated({
			enabledModels: [
				{ paths: [projectA], models: ["model-a"] },
				{ paths: [projectB], models: ["model-b"] },
			],
			// A plain (non-scoped) override must survive re-scoping.
			"compaction.enabled": false,
		});

		await settings.reloadForCwd(projectA);
		expect(settings.getCwd()).toBe(path.normalize(projectA));
		expect(cfgEnabledModels.get(settings)).toEqual(["model-a"]);
		expect(cfgCompactionEnabled.get(settings)).toBe(false);

		await settings.reloadForCwd(projectB);
		expect(settings.getCwd()).toBe(path.normalize(projectB));
		expect(cfgEnabledModels.get(settings)).toEqual(["model-b"]);
		// Non-scoped override is preserved across the switch.
		expect(cfgCompactionEnabled.get(settings)).toBe(false);
	});

	it("is a no-op when the target directory is already the active scope", async () => {
		const projectA = path.resolve("/tmp", `reload-noop-${Snowflake.next()}`);
		const settings = Settings.isolated({
			enabledModels: [{ paths: [projectA], models: ["model-a"] }],
		});

		await settings.reloadForCwd(projectA);
		expect(cfgEnabledModels.get(settings)).toEqual(["model-a"]);
		await settings.reloadForCwd(projectA);
		expect(settings.getCwd()).toBe(path.normalize(projectA));
		expect(cfgEnabledModels.get(settings)).toEqual(["model-a"]);
	});

	it("loads extra config overlays after project settings", async () => {
		const testDir = path.join(os.tmpdir(), "test-config-overlay", Snowflake.next());
		const projectDir = path.join(testDir, "project");
		const overlayPath = path.join(testDir, "overlay.yml");
		try {
			resetSettingsForTest();
			fs.mkdirSync(projectDir, { recursive: true });
			fs.mkdirSync(getProjectAgentDir(projectDir), { recursive: true });
			fs.writeFileSync(
				path.join(getProjectAgentDir(projectDir), "settings.json"),
				JSON.stringify({ compaction: { enabled: true } }),
			);
			fs.writeFileSync(overlayPath, "compaction:\n  enabled: false\n");

			const settings = await Settings.init({ cwd: projectDir, inMemory: true, configFiles: [overlayPath] });
			expect(cfgCompactionEnabled.get(settings)).toBe(false);

			cfgCompactionEnabled.override(settings, true);
			expect(cfgCompactionEnabled.get(settings)).toBe(true);
		} finally {
			resetSettingsForTest();
			if (fs.existsSync(testDir)) removeSyncWithRetries(testDir);
		}
	});

	it("rejects a missing --config overlay instead of silently ignoring it", async () => {
		const testDir = path.join(os.tmpdir(), "test-config-overlay-missing", Snowflake.next());
		try {
			resetSettingsForTest();
			fs.mkdirSync(testDir, { recursive: true });

			const missingPath = path.join(testDir, "nope.yml");
			await expect(Settings.init({ cwd: testDir, inMemory: true, configFiles: [missingPath] })).rejects.toThrow(
				`Config overlay not found: ${missingPath}`,
			);
		} finally {
			resetSettingsForTest();
			if (fs.existsSync(testDir)) removeSyncWithRetries(testDir);
		}
	});

	it("rejects a malformed --config overlay", async () => {
		const testDir = path.join(os.tmpdir(), "test-config-overlay-bad", Snowflake.next());
		const overlayPath = path.join(testDir, "bad.yml");
		try {
			resetSettingsForTest();
			fs.mkdirSync(testDir, { recursive: true });
			fs.writeFileSync(overlayPath, "compaction: [unclosed\n");

			await expect(Settings.init({ cwd: testDir, inMemory: true, configFiles: [overlayPath] })).rejects.toThrow(
				"Failed to parse config overlay",
			);
		} finally {
			resetSettingsForTest();
			if (fs.existsSync(testDir)) removeSyncWithRetries(testDir);
		}
	});

	describe("project layer (on disk)", () => {
		let testDir: string;
		let agentDir: string;
		let startDir: string;
		let scopedProject: string;
		let bareProject: string;

		beforeEach(() => {
			resetSettingsForTest();
			testDir = path.join(os.tmpdir(), "test-reload-cwd", Snowflake.next());
			agentDir = path.join(testDir, "agent");
			startDir = path.join(testDir, "start");
			scopedProject = path.join(testDir, "scoped");
			bareProject = path.join(testDir, "bare");
			fs.mkdirSync(agentDir, { recursive: true });
			fs.mkdirSync(startDir, { recursive: true });
			fs.mkdirSync(bareProject, { recursive: true });
			// Only the scoped project ships a project-level settings file.
			fs.mkdirSync(getProjectAgentDir(scopedProject), { recursive: true });
			fs.writeFileSync(
				path.join(getProjectAgentDir(scopedProject), "settings.json"),
				JSON.stringify({ compaction: { enabled: false } }),
			);
		});

		afterEach(() => {
			resetSettingsForTest();
			// Persisted instances open agent.db under testDir; close it before the directory goes away.
			AgentStorage.close();
			if (fs.existsSync(testDir)) {
				removeSyncWithRetries(testDir);
			}
		});

		it("loads and drops project settings as the working directory changes", async () => {
			const settings = await Settings.init({ cwd: startDir, agentDir });
			// No project file under startDir → schema default.
			expect(cfgCompactionEnabled.get(settings)).toBe(true);

			await settings.reloadForCwd(scopedProject);
			expect(settings.getCwd()).toBe(path.normalize(scopedProject));
			expect(cfgCompactionEnabled.get(settings)).toBe(false);

			// Moving to a project without settings drops the previous project's config.
			await settings.reloadForCwd(bareProject);
			expect(settings.getCwd()).toBe(path.normalize(bareProject));
			expect(cfgCompactionEnabled.get(settings)).toBe(true);
		});
		it("keeps failed project writes bound to their original cwd", async () => {
			const settings = await Settings.init({ cwd: startDir, agentDir });
			settings.setProjectModelRole("default", "anthropic/project");
			const mkdirSpy = vi.spyOn(fs.promises, "mkdir").mockRejectedValueOnce(new Error("simulated save failure"));

			try {
				await expect(settings.reloadForCwd(bareProject)).rejects.toThrow("simulated save failure");
				expect(settings.getCwd()).toBe(path.normalize(startDir));
				expect(await Bun.file(path.join(bareProject, ".omp", "config.yml")).exists()).toBe(false);
			} finally {
				mkdirSpy.mockRestore();
			}

			await settings.flush();
			expect(YAML.parse(await Bun.file(path.join(startDir, ".omp", "config.yml")).text())).toEqual({
				modelRoles: { default: "anthropic/project" },
			});
		});

		it("writes project model roles only to the project YAML", async () => {
			const settings = await Settings.init({ cwd: startDir, agentDir });
			const projectConfigPath = path.join(startDir, ".omp", "config.yml");
			const globalConfigPath = path.join(agentDir, "config.yml");

			settings.setProjectModelRole("default", "anthropic/claude-sonnet-4-5");
			await settings.flush();

			expect(YAML.parse(await Bun.file(projectConfigPath).text())).toEqual({
				modelRoles: { default: "anthropic/claude-sonnet-4-5" },
			});
			expect(await Bun.file(globalConfigPath).exists()).toBe(false);
			const reloaded = await Settings.loadIsolated({ cwd: startDir, agentDir });
			expect(reloaded.getProjectModelRole("default")).toBe("anthropic/claude-sonnet-4-5");
		});
		it("does not copy unedited roles from other project settings providers", async () => {
			await Bun.write(
				path.join(scopedProject, ".omp", "settings.json"),
				JSON.stringify({ modelRoles: { default: "anthropic/external" } }),
			);
			const settings = await Settings.init({ cwd: scopedProject, agentDir });

			settings.setProjectModelRole("smol", "anthropic/project-smol");
			await settings.flush();

			expect(YAML.parse(await Bun.file(path.join(scopedProject, ".omp", "config.yml")).text())).toEqual({
				modelRoles: { smol: "anthropic/project-smol" },
			});
			expect(settings.getProjectModelRole("default")).toBe("anthropic/external");
		});

		it("merges concurrent role writes under the project file lock", async () => {
			const first = await Settings.loadIsolated({ cwd: startDir, agentDir });
			const second = await Settings.loadIsolated({ cwd: startDir, agentDir });
			first.setProjectModelRole("default", "anthropic/default");
			second.setProjectModelRole("smol", "anthropic/smol");

			await Promise.all([first.flush(), second.flush()]);

			expect(YAML.parse(await Bun.file(path.join(startDir, ".omp", "config.yml")).text())).toEqual({
				modelRoles: {
					default: "anthropic/default",
					smol: "anthropic/smol",
				},
			});
		});

		it("falls back to the global role after reloading a project without config", async () => {
			await Bun.write(path.join(agentDir, "config.yml"), "modelRoles:\n  default: anthropic/global\n");
			await Bun.write(path.join(scopedProject, ".omp", "config.yml"), "modelRoles:\n  default: anthropic/project\n");
			const settings = await Settings.init({ cwd: scopedProject, agentDir });
			expect(settings.getModelRole("default")).toBe("anthropic/project");
			expect(settings.getGlobalModelRole("default")).toBe("anthropic/global");
			expect(settings.getProjectModelRole("default")).toBe("anthropic/project");
			expect(settings.getModelRoleSource("default")).toBe("project");

			await settings.reloadForCwd(bareProject);

			expect(settings.getModelRole("default")).toBe("anthropic/global");
			expect(settings.getProjectModelRole("default")).toBeUndefined();
			expect(settings.getModelRoleSource("default")).toBe("global");
		});
		it("keeps JSON-backed project roles cleared across later assignments and reload", async () => {
			await Bun.write(path.join(agentDir, "config.yml"), "modelRoles:\n  default: anthropic/global\n");
			await Bun.write(
				path.join(scopedProject, ".omp", "settings.json"),
				JSON.stringify({ modelRoles: { default: "anthropic/project" } }),
			);
			const settings = await Settings.init({ cwd: scopedProject, agentDir });
			expect(settings.getModelRole("default")).toBe("anthropic/project");

			settings.clearProjectModelRole("default");
			settings.setProjectModelRole("smol", "anthropic/project-smol");
			await settings.flush();

			expect(settings.getModelRole("default")).toBe("anthropic/global");
			expect(YAML.parse(await Bun.file(path.join(scopedProject, ".omp", "config.yml")).text())).toEqual({
				modelRoles: { default: null, smol: "anthropic/project-smol" },
			});
			const reloaded = await Settings.loadIsolated({ cwd: scopedProject, agentDir });
			expect(reloaded.getModelRole("default")).toBe("anthropic/global");
			expect(reloaded.getProjectModelRole("default")).toBeUndefined();
			expect(reloaded.getProjectModelRole("smol")).toBe("anthropic/project-smol");
		});

		const runtime = "anthropic/runtime";
		const late = "anthropic/runtime-late";
		const project = "anthropic/project";
		const project2 = "anthropic/project-2";
		const global = "anthropic/global";
		type Mutation = ["runtime" | "project" | "global", string, string?] | ["clear"];
		const edit: Mutation = ["project", project];
		const editAgain: Mutation = ["project", project2];
		const supersede: Mutation = ["runtime", late];
		const startWithEdit: Mutation[] = [["runtime", runtime], edit];
		const clear: Mutation = ["clear"];
		const saveGlobal: Mutation = ["global", global];
		const scenarios: [string, Mutation[], string, ("global" | "project")?][] = [
			["restores the original", startWithEdit, runtime],
			["retains the first original through multiple edits", [...startWithEdit, editAgain], runtime],
			["keeps an override first added after the edit", [edit, supersede], late],
			["keeps a superseding override", [...startWithEdit, supersede], late],
			["restores the original after clearing", [...startWithEdit, clear], runtime],
			["keeps a superseding override of the same value", [...startWithEdit, ["runtime", project]], project],
			["restores the late override after another project edit", [...startWithEdit, supersede, editAgain], late],
			[
				"keeps a shadowed global edit from replacing the override",
				[...startWithEdit, ["global", global, project]],
				runtime,
				"project",
			],
			["updates the override on a global edit in global mode", [...startWithEdit, saveGlobal], global],
			[
				"keeps a global edit after clearing the project role",
				[...startWithEdit, clear, saveGlobal],
				global,
				"project",
			],
			[
				"updates a late override on a global edit after clearing",
				[...startWithEdit, clear, supersede, saveGlobal],
				global,
				"project",
			],
		];
		for (const method of ["reloadForCwd", "cloneForCwd"] as const) {
			for (const [name, mutations, expected, storage] of scenarios) {
				it(`${name} on ${method}`, async () => {
					const options = { cwd: startDir, agentDir };
					const settings = await (method === "reloadForCwd"
						? Settings.init(options)
						: Settings.loadIsolated(options));
					if (storage === "project") cfgModelRoleStorage.override(settings, storage);
					for (const mutation of mutations) {
						if (mutation[0] === "clear") {
							settings.clearProjectModelRole("smol");
							expect(settings.getModelRole("smol")).toBeUndefined();
							continue;
						}
						const [layer, value, effective = value] = mutation;
						if (layer === "runtime") settings.overrideModelRoles({ smol: value });
						else if (layer === "project") settings.setProjectModelRole("smol", value);
						else {
							settings.setModelRole("smol", value);
							expect(settings.getGlobalModelRole("smol")).toBe(value);
						}
						expect(settings.getModelRole("smol")).toBe(effective);
					}
					if (method === "reloadForCwd") {
						await settings.reloadForCwd(bareProject);
						expect(settings.getModelRole("smol")).toBe(expected);
					} else {
						const original = settings.getModelRole("smol");
						const cloned = await settings.cloneForCwd(bareProject);
						expect(cloned.getModelRole("smol")).toBe(expected);
						expect(settings.getModelRole("smol")).toBe(original);
					}
				});
			}
		}

		it("keeps updating a runtime override after switching from global to project storage without a project edit", async () => {
			const settings = await Settings.init({ cwd: startDir, agentDir });
			settings.overrideModelRoles({ smol: runtime });
			settings.setModelRole("smol", global);
			expect(settings.getModelRole("smol")).toBe(global);

			cfgModelRoleStorage.override(settings, "project");
			settings.setModelRole("smol", "anthropic/global-2");
			await settings.reloadForCwd(bareProject);
			expect(settings.getModelRole("smol")).toBe("anthropic/global-2");
			expect(settings.getGlobalModelRole("smol")).toBe("anthropic/global-2");
		});
	});
});
