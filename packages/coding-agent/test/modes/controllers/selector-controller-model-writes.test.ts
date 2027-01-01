import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as autoThinkingClassifier from "@oh-my-pi/pi-coding-agent/auto-thinking/classifier";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { defaultSessionModelPreset } from "@oh-my-pi/pi-coding-agent/config/model-presets";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { formatModelStringWithRouting, parseModelPattern } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { cfgModelRoleStorage } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { type RawSettings, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { AUTO_THINKING } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { computed, signal, type UiNode } from "@oh-my-pi/pi-tui";
import * as terminalHost from "@oh-my-pi/pi-tui/driver/mux/detect";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import * as modelHubModule from "../../../src/ui/overlays/pickers/model-hub";
import type { ModelHubState } from "../../../src/ui/overlays/pickers/model-hub-state";
import * as modelPickerModule from "../../../src/ui/overlays/pickers/model-picker";
import { Overlays } from "../../../src/ui/shell/overlays";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../../helpers/settings-test-state";

const model = (id: string) => getBundledModel("anthropic", id) as Model;

// Writes made through the model hub and the session-only picker, driven through the controller's real callbacks.
describe("SelectorController model selector writes", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;
	const children: AgentSession[] = [];
	let state: SettingsTestState | undefined;

	beforeEach(async () => {
		state = beginSettingsTest();
		tempDir = TempDir.createSync("pi-selector-model-writes-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		restoreSettingsTestState(state);
		state = undefined;
		await Promise.all(children.splice(0).map(child => child.dispose()));
		await session?.dispose();
		session = undefined;
		authStorage.close();
		AgentStorage.close();
		// SQLite keeps agent.db open until GC finalizes its statements; Windows cannot delete an open file.
		Bun.gc(true);
		tempDir.removeSync();
	});

	function createSession(
		settings: Settings,
		initial: Model,
		scope?: Pick<AgentSessionConfig, "scopedModels" | "scopedModelsFromSettings">,
	): AgentSession {
		return new AgentSession({
			agent: new Agent({ initialState: { model: initial, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry: new ModelRegistry(authStorage),
			obfuscator: new SecretObfuscator([]),
			...scope,
		});
	}

	function start(
		settings: Settings,
		initial: Model,
		scope?: Pick<AgentSessionConfig, "scopedModels" | "scopedModelsFromSettings">,
		native = false,
	) {
		const live = createSession(settings, initial, scope);
		session = live;
		const showError = vi.fn();
		const focused = signal<UiNode | null>(null);
		const ctx = {
			session: live,
			viewSession: live,
			focusedAgentId: undefined,
			settings,
			shell: {
				native: () => native,
				focus: (node: UiNode | null) => focused.set(node),
				size: () => ({ columns: 120, rows: 40 }),
				overlays: new Overlays({ focused, focus: node => focused.set(node), fallback: () => null }),
			},
			keybindings: { keysFor: () => [] },
			statusLine: { refresh: () => {} },
			updateEditorBorderColor: () => {},
			showModelCycleTrack: () => {},
			showStatus: () => {},
			showWarning: () => {},
			showError,
		} as unknown as InteractiveModeContext;
		const controller = new SelectorController(ctx);
		return { controller, showError, shell: ctx.shell, focused };
	}

	function openModelHub(controller: SelectorController): modelHubModule.ModelHubProps["callbacks"] {
		let callbacks: modelHubModule.ModelHubProps["callbacks"] | undefined;
		vi.spyOn(modelHubModule, "ModelHub").mockImplementation(props => {
			callbacks = props.callbacks;
			return jsx("picker", {});
		});
		controller.showModelSelector();
		if (!callbacks) throw new Error("model hub was not opened");
		return callbacks;
	}

	type PickerProps = modelPickerModule.ModelPickerProps;
	function openModelPicker(
		controller: SelectorController,
		targets?: readonly { id: string; session: AgentSession }[],
	): {
		callbacks: PickerProps["callbacks"];
		options: NonNullable<PickerProps["options"]>;
	} {
		let opened: { callbacks: PickerProps["callbacks"]; options: NonNullable<PickerProps["options"]> } | undefined;
		vi.spyOn(modelPickerModule, "ModelPicker").mockImplementation(props => {
			opened = { callbacks: props.callbacks, options: props.options ?? {} };
			return jsx("picker", {});
		});
		if (targets) controller.showAgentModelPicker(targets);
		else controller.showModelSelector({ temporaryOnly: true });
		if (!opened) throw new Error("model picker was not opened");
		return opened;
	}

	it.each([
		["Doriterm inline", { HC_TERMINAL_ID: "test-pane" }, false, "inline", false],
		["direct terminal inline", {}, false, "inline", true],
		["Doriterm fullscreen", { HC_TERMINAL_ID: "test-pane" }, false, "fullscreen", true],
		["Doriterm native", { HC_TERMINAL_ID: "test-pane" }, true, "inline", true],
		["tmux in Doriterm", { HC_TERMINAL_ID: "test-pane", TMUX: "/tmp/test-tmux,1,0" }, false, "inline", true],
		["screen in Doriterm", { HC_TERMINAL_ID: "test-pane", STY: "test-screen" }, false, "inline", true],
		["zellij in Doriterm", { HC_TERMINAL_ID: "test-pane", ZELLIJ: "test-zellij" }, false, "inline", true],
	] as const)("keeps model navigation in the intended screen on %s", async (_name, env, native, screen, full) => {
		const detectHost = terminalHost.isHerdrDesktopTerminal;
		const detectMux = terminalHost.insideMultiplexer;
		vi.spyOn(terminalHost, "isHerdrDesktopTerminal").mockImplementation(() => detectHost(env));
		vi.spyOn(terminalHost, "insideMultiplexer").mockImplementation(() => detectMux(env));
		const settings = Settings.isolated({ tui: { screen } });
		const { controller, shell, focused } = start(settings, model("claude-sonnet-4-5"), undefined, native);
		const term = createTestTerminal(() => ({}), {
			columns: 120,
			rows: 40,
			screen: () => screen,
			surface: {
				main: () => [],
				dock: () => [],
				layer: computed(shell.overlays.nodes),
				focused,
				focus: node => focused.set(node),
				dispose: () => shell.overlays.closeAll(),
			},
		});
		try {
			controller.showModelSelector();
			term.render();
			const headerRow = () => term.screen().findIndex(row => row.includes("Models"));
			expect(headerRow()).toBeGreaterThanOrEqual(0);
			expect(term.fullscreen() !== undefined).toBe(full);
			const top = headerRow();
			const marker = PLAIN_THEME.symbols.symbol("nav.cursor");
			const selection = () => term.screen().find(row => row.includes(marker));
			expect(selection()).toBeDefined();
			for (const key of ["down", "up", "right", "down", "up", "left"]) {
				const previous = selection();
				term.press(key);
				expect(selection()).toBeDefined();
				expect(selection()).not.toBe(previous);
				expect(headerRow()).toBe(top);
				expect(term.fullscreen() !== undefined).toBe(full);
			}
			if (!full) expect(term.screen().filter(row => row.trim() !== "").length).toBeLessThanOrEqual(20);
			term.press("escape");
			expect(shell.overlays.open()).toBe(false);
			expect(term.fullscreen() !== undefined).toBe(screen === "fullscreen");
		} finally {
			term.dispose();
		}
	});

	it("blocks transcript actions above the inline model hub and restores them on close", () => {
		vi.spyOn(terminalHost, "isHerdrDesktopTerminal").mockReturnValue(true);
		vi.spyOn(terminalHost, "insideMultiplexer").mockReturnValue(false);
		const settings = Settings.isolated({ tui: { screen: "inline" } });
		const { controller, shell, focused } = start(settings, model("claude-sonnet-4-5"));
		const activate = vi.fn();
		const main = [
			jsx("button", {
				text: "Transcript action",
				actions: { click: "transcript-action" },
				onAction: activate,
			}) as UiNode,
		];
		const term = createTestTerminal(() => ({}), {
			columns: 120,
			rows: 40,
			surface: {
				main: () => main,
				dock: () => [],
				layer: computed(shell.overlays.nodes),
				focused,
				focus: node => focused.set(node),
				dispose: () => shell.overlays.closeAll(),
			},
		});
		const click = () => {
			term.mouse({ action: "press", button: "left", row: 0, col: 4, mods: [] });
			term.mouse({ action: "release", button: "left", row: 0, col: 4, mods: [] });
		};
		try {
			expect(term.screen()[0]).toContain("Transcript action");
			click();
			expect(activate).toHaveBeenCalledTimes(1);
			controller.showModelSelector();
			term.render();
			expect(term.screen()[0]).toContain("Transcript action");
			expect(term.screen().findIndex(row => row.includes("Models"))).toBeGreaterThan(0);
			click();
			expect(activate).toHaveBeenCalledTimes(1);
			expect(shell.overlays.open()).toBe(true);
			term.press("escape");
			click();
			expect(activate).toHaveBeenCalledTimes(2);
		} finally {
			term.dispose();
		}
	});

	const modelChanges = () => session!.sessionManager.getBranch().filter(entry => entry.type === "model_change");

	/** The global settings instance (the hub's status text reads it) over a project config of `project`. */
	async function projectSettings(project?: Record<string, unknown>, configFiles?: string[]): Promise<Settings> {
		if (project) await Bun.write(tempDir.join(".omp", "config.yml"), YAML.stringify(project));
		return Settings.init({ agentDir: tempDir.join("agent"), cwd: tempDir.path(), configFiles });
	}

	it("applies a confirmed agent pick only to the snapshotted sessions, including effort and speed", async () => {
		const settings = await projectSettings();
		const origin = model("claude-sonnet-4-5");
		const opus = model("claude-opus-4-5");
		const { controller, showError } = start(settings, origin);
		const first = createSession(settings, origin);
		const second = createSession(settings, origin);
		const other = createSession(settings, origin);
		children.push(first, second, other);
		const role = settings.getModelRole("default");
		const targets = [
			{ id: "first", session: first },
			{ id: "second", session: second },
		];
		const meta = { thinkingLevel: Effort.High, speed: "fast" } as const;

		const cancelled = openModelPicker(controller, targets);
		cancelled.callbacks.onCancel();
		await cancelled.callbacks.onPick(opus, "anthropic/claude-opus-4-5", meta);
		expect([first.model?.id, second.model?.id]).toEqual([origin.id, origin.id]);

		const opened = openModelPicker(controller, targets);
		targets.splice(0, targets.length, { id: "other", session: other });
		await opened.callbacks.onPick(opus, "anthropic/claude-opus-4-5", meta);

		expect(showError).not.toHaveBeenCalled();
		for (const child of [first, second]) {
			expect([child.model?.id, child.configuredThinkingLevel(), child.effectiveServiceTier(opus)]).toEqual([
				opus.id,
				Effort.High,
				"priority",
			]);
		}
		for (const untouched of [session!, other]) {
			expect(untouched.model?.id).toBe(origin.id);
			expect(untouched.serviceTierByFamily.anthropic).toBeUndefined();
		}
		expect(settings.getModelRole("default")).toEqual(role);
	});

	it("shows and keeps the session's own level on its current model, not its role's", async () => {
		const sonnet = model("claude-sonnet-4-5");
		const settings = Settings.isolated({ modelRoles: { default: "anthropic/claude-sonnet-4-5:high" } });
		const { controller, showError } = start(settings, sonnet);
		session!.setThinkingLevel(Effort.Low);
		const first = openModelPicker(controller);

		// The slider opens on the level the session runs at.
		expect(first.options.thinkingLevelFor?.(sonnet)).toBe(Effort.Low);
		// Esc after moving the slider on the current model keeps the moved level.
		first.callbacks.onKeepThinking?.(Effort.Medium);
		first.callbacks.onCancel();
		expect(session!.configuredThinkingLevel()).toBe(Effort.Medium);

		// Picking the current model again with the slider untouched keeps it.
		const second = openModelPicker(controller);
		await second.callbacks.onPick(sonnet, "anthropic/claude-sonnet-4-5", {});
		expect(session!.configuredThinkingLevel()).toBe(Effort.Medium);
		expect(showError).not.toHaveBeenCalled();
	});

	it("shows auto's resolved level once a turn settles it, and an untouched pick keeps auto", async () => {
		const sonnet = model("claude-sonnet-4-5");
		const { controller, showError } = start(Settings.isolated(), sonnet);
		vi.spyOn(session!.agent, "prompt").mockResolvedValue(undefined);
		vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.High);
		session!.setThinkingLevel(AUTO_THINKING);

		// Unresolved auto shows as auto.
		const pending = openModelPicker(controller);
		expect(pending.options.thinkingLevelFor?.(sonnet)).toBe(AUTO_THINKING);
		pending.callbacks.onCancel();

		await session!.prompt("Implement a focused parser fix");
		const { callbacks, options } = openModelPicker(controller);
		expect(options.thinkingLevelFor?.(sonnet)).toBe(Effort.High);

		await callbacks.onPick(sonnet, "anthropic/claude-sonnet-4-5", {});
		expect(session!.configuredThinkingLevel()).toBe(AUTO_THINKING);
		expect(showError).not.toHaveBeenCalled();
	});

	it("carries the session's level to a picked model, clamped to its ladder, over a role's level for it", async () => {
		const settings = Settings.isolated({ modelRoles: { smol: "anthropic/claude-opus-4-5:low" } });
		const { controller, showError } = start(settings, model("claude-opus-4-7"));
		session!.setThinkingLevel(Effort.Max);

		const { callbacks } = openModelPicker(controller);
		await callbacks.onPick(model("claude-opus-4-5"), "anthropic/claude-opus-4-5", {});

		// Opus 4.5 tops out at xhigh: the nearest level to max, not the smol role's low.
		expect(session!.model?.id).toBe("claude-opus-4-5");
		expect(session!.configuredThinkingLevel()).toBe(Effort.XHigh);
		expect(showError).not.toHaveBeenCalled();
	});

	it.each(["session-only", "quick-role"] as const)(
		"applies a %s pick once when Enter repeats before the first apply settles",
		async kind => {
			const settings = Settings.isolated({
				modelRoles: { smol: "anthropic/claude-opus-4-5" },
				cycleOrder: ["smol"],
			});
			const { controller, showError } = start(settings, model("claude-sonnet-4-5"));
			const { callbacks, options } = openModelPicker(controller);
			const smol = options.quickRoles?.find(entry => entry.role === "smol");
			if (!smol) throw new Error("the smol quick role was not offered");
			const pick = () =>
				kind === "quick-role"
					? callbacks.onPickRole?.(smol)
					: callbacks.onPick(model("claude-opus-4-5"), "anthropic/claude-opus-4-5", {});

			// Two Enters land while the first apply is still awaiting the model switch; the picker stays on screen.
			await Promise.all([pick(), pick()]);

			// One pick is one session model change in the transcript, not one per Enter.
			expect(modelChanges()).toHaveLength(1);
			expect(session!.model?.id).toBe("claude-opus-4-5");
			expect(showError).not.toHaveBeenCalled();
		},
	);

	it("applies a pick of a different model made while the first apply is in flight", async () => {
		const opus = model("claude-opus-4-5");
		const sonnet = model("claude-sonnet-4-5");
		const { controller, showError } = start(Settings.isolated(), model("claude-sonnet-4-5"));
		const { callbacks } = openModelPicker(controller);

		// Deliberate picks of other models land while the first apply is still awaiting the
		// model switch; only a repeat of the same pick is dropped. The first apply is held
		// open: it must not land after and overwrite the newer pick.
		const applying = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const applied: string[] = [];
		const realSetModelTemporary = session!.setModelTemporary.bind(session!);
		vi.spyOn(session!, "setModelTemporary").mockImplementation(async (picked, level) => {
			applied.push(picked.id);
			if (picked.id === opus.id) {
				applying.resolve();
				await release.promise;
			}
			return realSetModelTemporary(picked, level);
		});
		const first = callbacks.onPick(opus, "anthropic/claude-opus-4-5", {});
		await applying.promise;
		const superseded = callbacks.onPick(model("claude-opus-4-7"), "anthropic/claude-opus-4-7", {});
		const latest = callbacks.onPick(sonnet, "anthropic/claude-sonnet-4-5", {});
		// One loop turn drains every microtask, so a pick not queued behind the first would have started applying.
		await scheduler.yield();
		expect(applied).toEqual([opus.id]);

		release.resolve();
		await Promise.all([first, superseded, latest]);

		// The newest pick applied after the one in flight; the pick it superseded never did.
		expect(applied).toEqual([opus.id, sonnet.id]);
		expect(modelChanges()).toHaveLength(2);
		expect(session!.model?.id).toBe("claude-sonnet-4-5");
		expect(showError).not.toHaveBeenCalled();
	});

	it.each(["fallback chain", "preset"] as const)("saves only the edited %s, not unrelated config", async edit => {
		const overlayPath = tempDir.join("overlay.yml");
		await Bun.write(overlayPath, YAML.stringify({ retry: { fallbackChains: { smol: ["overlay/cheap"] } } }));
		const smol = "anthropic/claude-opus-4-5";
		const project = edit === "preset" ? { modelRoleStorage: "session", modelRoles: { smol } } : undefined;
		const settings = await projectSettings(project, [overlayPath]);
		const { controller, showError } = start(settings, model("claude-sonnet-4-5"));
		const hub = openModelHub(controller);
		if (edit === "fallback chain") {
			hub.onFallbackChainChange?.("slow", ["user/slow-fallback"]);
		} else {
			// No active preset: saving must capture the clear, not just the remaining assigned roles.
			await hub.onUnassign("smol");
			expect(settings.getModelRole("smol")).toBeUndefined();
			hub.onSavePreset?.("mine");
		}
		await settings.flush();

		expect(showError).not.toHaveBeenCalled();
		const saved = YAML.parse(await Bun.file(tempDir.join("agent", "config.yml")).text()) as RawSettings;
		if (edit === "fallback chain") {
			expect(saved).toEqual({ retry: { fallbackChains: { slow: ["user/slow-fallback"] } } });
		} else {
			expect(saved).toMatchObject({ modelPresets: { mine: { modelRoles: { smol: null } } } });
			expect(await session!.newSession()).toBe(true);
			expect(settings.getModelRole("smol")).toBe(smol);
			await hub.onSwitchPreset?.("mine");
			expect(settings.getModelRole("smol")).toBeUndefined();
			expect(showError).not.toHaveBeenCalled();
		}
	});

	it.each([
		{ scenario: "project default", staleScope: false },
		{ scenario: "project default with stale scope", staleScope: true },
		{ scenario: "session on startup preset", named: true },
		{ scenario: "session changing storage to global", named: false },
	] as const)("applies /models edits at the correct scope: $scenario", async row => {
		const sonnet = model("claude-sonnet-4-5");
		const opus = model("claude-opus-4-5");
		const defaultRole = `anthropic/${opus.id}`;
		if ("staleScope" in row) {
			// Picking the already-assigned chip sends unassign even when the live model moved elsewhere.
			const settings = await projectSettings({ modelRoles: { default: defaultRole } });
			const { controller, showError } = start(
				settings,
				sonnet,
				row.staleScope ? { scopedModels: [{ model: sonnet }], scopedModelsFromSettings: true } : undefined,
			);
			await openModelHub(controller).onUnassign("default");
			expect(showError).not.toHaveBeenCalled();
			expect(session?.model?.id).toBe(opus.id);
			return;
		}

		const { named } = row;
		const modelRoles = {
			default: named ? "anthropic/claude-sonnet-4-6:medium" : `${defaultRole}:low`,
			smol: defaultRole,
		};
		const configPath = tempDir.join("agent", "config.yml");
		const config = YAML.stringify({
			modelRoleStorage: "session",
			modelRoles,
			...(named && {
				modelPreset: "work",
				modelPresets: {
					work: { modelRoles: { default: defaultRole, smol: defaultRole }, defaultThinkingLevel: "low" },
				},
			}),
		});
		await Bun.write(configPath, config);
		const settings = await projectSettings();
		settings.setSessionModelPreset(defaultSessionModelPreset(settings));
		const launch = "anthropic/claude-sonnet-4-6";
		settings.overrideModelRoles({ smol: parseArgs(["--smol", launch]).smol });
		const { controller, showError } = start(settings, opus);
		const hub = openModelHub(controller);
		const picked = `anthropic/${sonnet.id}`;
		await hub.onAssign(sonnet, "smol", undefined, picked);
		expect(settings.getModelRole("smol")).toBe(picked);
		if (named) {
			await hub.onUnassign("smol");
			expect(settings.getModelRole("smol")).toBeUndefined();
		}
		await hub.onAssign(sonnet, "default", Effort.High, picked);
		expect(session!.model?.id).toBe(sonnet.id);
		expect(session!.thinkingLevel).toBe(Effort.High);
		expect(showError).not.toHaveBeenCalled();
		await settings.flush();
		expect(await Bun.file(configPath).text()).toBe(config);

		if (!named) cfgModelRoleStorage.set(settings, "global");
		expect(await session!.newSession()).toBe(true);
		// The role edits stay with the transcript they were made in; the launch flag is back.
		expect(settings.getModelRole("smol")).toBe(launch);
		expect(settings.getModelRole("default")).toBe(named ? defaultRole : modelRoles.default);
		// Session storage starts the new transcript fresh; global storage keeps the live model.
		expect(session!.model?.id).toBe(named ? opus.id : sonnet.id);
		expect(session!.thinkingLevel).toBe(named ? Effort.Low : Effort.High);
		await settings.flush();
		const after = await Bun.file(configPath).text();
		if (named) {
			expect(session!.sessionManager.getModelPreset()).toEqual({ preset: "work" });
			expect(after).toBe(config);
		} else {
			expect(YAML.parse(after)).toEqual({ modelRoleStorage: "global", modelRoles });
		}
	});

	it.each(["explicit", "settings"] as const)("keeps the live model on a disallowed %s-scope default", async scope => {
		authStorage.keys.setRuntime("openrouter", "test-key");
		const base = "openrouter/z-ai/glm-4.7";
		const allowed = `${base}@cerebras`;
		const settings = await projectSettings({
			modelRoles: { default: `${base}@sambanova` },
			enabledModels: scope === "settings" ? [allowed] : [],
		});
		const initial = model("claude-sonnet-4-5");
		const { controller, showError } = start(settings, initial);
		if (scope === "explicit") {
			const routed = parseModelPattern(allowed, [getBundledModel("openrouter", "z-ai/glm-4.7") as Model]).model;
			if (!routed) throw new Error(`Missing fixture model ${allowed}`);
			session?.setScopedModels([{ model: routed }]);
		}

		await openModelHub(controller).onUnassign("default");

		expect(showError).not.toHaveBeenCalled();
		expect(session?.model?.id).toBe(initial.id);
	});

	it("switches to the persisted default when only its route differs from the live model", async () => {
		authStorage.keys.setRuntime("openrouter", "test-key");
		const base = "openrouter/z-ai/glm-4.7";
		const fallback = `${base}@sambanova`;
		const settings = await projectSettings({ modelRoles: { default: fallback } });
		const { model: initial } = parseModelPattern(`${base}@cerebras`, [
			getBundledModel("openrouter", "z-ai/glm-4.7") as Model,
		]);
		if (!initial) throw new Error("Missing live route fixture");
		const { controller, showError } = start(settings, initial);

		await openModelHub(controller).onUnassign("default");

		expect(showError).not.toHaveBeenCalled();
		expect(session?.model && formatModelStringWithRouting(session.model)).toBe(fallback);
	});

	it("refreshes the open hub once a confirmed compaction point has moved the model to its extended window", async () => {
		const { controller, showError } = start(await projectSettings(), model("claude-sonnet-4-5"));
		const registry = session!.modelRegistry;
		const terra = registry.find("openai", "gpt-5.6-terra");
		if (!terra) throw new Error("Expected bundled gpt-5.6-terra");
		const refreshed = Promise.withResolvers<number | null | undefined>();
		vi.spyOn(modelHubModule, "ModelHub").mockImplementation(props => {
			props.onState?.({
				// The window the hub would re-read when it refreshes.
				refreshAfterExternalMutation: () =>
					refreshed.resolve(registry.find("openai", "gpt-5.6-terra")?.contextWindow),
			} as unknown as ModelHubState);
			queueMicrotask(() => {
				expect(props.callbacks.onCompactionPointChange?.(terra, "400k", true)).toBeUndefined();
			});
			return jsx("picker", {});
		});
		controller.showModelSelector();

		expect(await refreshed.promise).toBe(1_050_000);
		expect(showError).not.toHaveBeenCalled();
	});
});
