import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper, wrapRegisteredTool } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { SettingsManager } from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-coding-agent-shim";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { getProjectAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

// Issue #10397: pi extensions (pi-vim) call `SettingsManager.create(cwd)` synchronously and read
// `getGlobalSettings()`/`getProjectSettings()`; the shim used to return a `Promise<Settings>`.
describe("legacy pi SettingsManager shim (issue #10397)", () => {
	let state: SettingsTestState | undefined;
	let tempDir: TempDir;
	let agentDir: string;
	let projectDir: string;
	const writeGlobal = (dir: string, config: unknown) =>
		Bun.write(path.join(dir, "config.yml"), YAML.stringify(config));
	const writeProject = (dir: string, settings: unknown) =>
		Bun.write(path.join(getProjectAgentDir(dir), "settings.json"), JSON.stringify(settings));

	beforeEach(() => {
		state = beginSettingsTest();
		tempDir = TempDir.createSync("pi-settings-manager-shim-");
		agentDir = tempDir.join("agent");
		projectDir = tempDir.join("project");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(getProjectAgentDir(projectDir), { recursive: true });
	});

	afterEach(() => {
		restoreSettingsTestState(state);
		tempDir?.[Symbol.dispose]?.();
	});

	/**
	 * Builds an explicit SDK Settings for `projectDir` (global config `sdkConfig`), then the same-cwd
	 * singleton — the newest matching fallback a missing scope would leak — and a runner bound to the SDK one.
	 */
	async function scopedRunner(sdkConfig: unknown, factory: ExtensionFactory) {
		const sdkAgentDir = tempDir.join("sdk-agent");
		await writeGlobal(sdkAgentDir, sdkConfig);
		const sdkSettings = await Settings.loadIsolated({ cwd: projectDir, agentDir: sdkAgentDir });
		const singleton = await Settings.init({ cwd: projectDir, agentDir });
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(factory, projectDir, new EventBus(), runtime);
		const authStorage = await AuthStorage.create(":memory:");
		const runner = new ExtensionRunner(
			[extension],
			runtime,
			projectDir,
			SessionManager.inMemory(projectDir),
			new ModelRegistry(authStorage, undefined, { cacheDbPath: ":memory:" }),
			undefined,
			sdkSettings,
		);
		return { runner, sdkSettings, singleton, [Symbol.dispose]: () => authStorage.close() };
	}

	it("reads extension-namespaced keys from the global and project layers as deep clones", async () => {
		// The typed `get(path)` cannot reach an extension's own block.
		await writeGlobal(agentDir, { piVim: { mode: "normal" }, shellCommandPrefix: "export GLOBAL=1" });
		await writeProject(projectDir, { piVim: { leader: "," } });
		await Settings.init({ cwd: projectDir, agentDir });
		const s = SettingsManager.create(projectDir);

		expect(s.getGlobalSettings().piVim).toEqual({ mode: "normal" });
		expect(s.getProjectSettings().piVim).toEqual({ leader: "," });
		expect(s.getShellCommandPrefix()).toBe("export GLOBAL=1");
		const [first, second] = [s.getGlobalSettings(), s.getGlobalSettings()];
		expect(first.piVim).not.toBe(second.piVim);
		expect(first).toEqual(second);
	});

	it("returns an isolated instance with the accessors before init and via inMemory()", () => {
		resetSettingsForTest();
		const created = SettingsManager.create(projectDir);
		expect(created).not.toBeInstanceOf(Promise);
		expect(created.getGlobalSettings()).toEqual({});

		const inMemory = SettingsManager.inMemory();
		expect(inMemory.getShellPath()).toBeUndefined();
		expect(inMemory.getShellCommandPrefix()).toBeUndefined();
		expect(inMemory.getProjectSettings()).toEqual({});
	});

	it("resolves settings by requested cwd instead of leaking another session's singleton", async () => {
		const projectB = tempDir.join("project-b");
		await writeProject(projectDir, { piVim: { session: "a" } });
		await writeProject(projectB, { piVim: { session: "b" } });
		const singleton = await Settings.init({ cwd: projectDir, agentDir });
		const sessionB = await Settings.loadIsolated({ cwd: projectB, agentDir });

		expect<Settings>(SettingsManager.create(projectDir)).toBe(singleton);
		expect<Settings>(SettingsManager.create(projectB)).toBe(sessionB);
		expect(SettingsManager.create(projectB).getProjectSettings().piVim).toEqual({ session: "b" });
	});

	it("uses the active session settings in event handlers when same-cwd sessions differ", async () => {
		await writeGlobal(agentDir, {
			piVim: { session: "default" },
			shellPath: "/bin/sh",
			shellCommandPrefix: "export OTHER=1",
		});
		await writeProject(projectDir, { shellCommandPrefix: "export PROJECT=1" });
		let observed: Settings | undefined;
		let shell: [string | undefined, string | undefined] | undefined;
		using scoped = await scopedRunner(
			{ piVim: { session: "sdk" }, shellPath: "~/.local/bin/bash", shellCommandPrefix: "export GLOBAL=1" },
			pi => {
				pi.on("session_start", (_event, ctx) => {
					const settings = SettingsManager.create(ctx.cwd);
					observed = settings;
					shell = [settings.getShellPath(), settings.getShellCommandPrefix()];
				});
			},
		);
		expect<Settings>(SettingsManager.create(projectDir)).toBe(scoped.singleton);

		await scoped.runner.emit({ type: "session_start" });

		expect(observed).toBe(scoped.sdkSettings);
		expect(observed?.getGlobalSettings().piVim).toEqual({ session: "sdk" });
		// Legacy Pi expands `~`; a literal tilde path cannot be spawned.
		expect(shell).toEqual([`${os.homedir()}/.local/bin/bash`, "export PROJECT=1"]);
	});

	it("scopes slash-command, shortcut, and registered-tool callbacks to the active session settings", async () => {
		const observed: Record<string, Settings> = {};
		using scoped = await scopedRunner({ piVim: { session: "sdk" } }, pi => {
			pi.registerCommand("vimcmd", {
				handler: async (_args, ctx) => {
					observed.command = SettingsManager.create(ctx.cwd);
				},
			});
			pi.registerShortcut("alt+j", {
				handler: ctx => {
					observed.shortcut = SettingsManager.create(ctx.cwd);
				},
			});
			pi.registerTool({
				name: "settings_scope",
				label: "Settings Scope",
				description: "Observe the settings manager visible during tool execution.",
				parameters: pi.typebox.Type.Object({}),
				execute: async () => {
					observed.tool = SettingsManager.create(projectDir);
					return { content: [{ type: "text", text: "ok" }], details: {} };
				},
			});
		});
		const { runner } = scoped;

		// Invoked as agent-session.ts / input-controller.ts do: through runScoped, outside handler timeouts.
		const command = runner.getCommand("vimcmd");
		const shortcut = runner.getShortcuts().get("alt+j");
		const tool = runner.getRegisteredTool("settings_scope");
		if (!command || !shortcut || !tool) throw new Error("extension registrations missing");
		await runner.runScoped(() => command.handler("", runner.createCommandContext()));
		runner.runScoped(() => shortcut.handler(runner.createCommandContext()));
		await new ExtensionToolWrapper(wrapRegisteredTool(tool, runner), runner).execute("tool-call-id", {});

		for (const key of ["command", "shortcut", "tool"]) expect(observed[key]).toBe(scoped.sdkSettings);
		// Without a scope the same call leaks the newest same-cwd manager.
		expect<Settings>(SettingsManager.create(projectDir)).toBe(scoped.singleton);
	});
});
