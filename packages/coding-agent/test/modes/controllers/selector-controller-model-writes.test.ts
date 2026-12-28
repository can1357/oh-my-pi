import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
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
import { cfgDefaultThinkingLevel } from "@oh-my-pi/pi-coding-agent/session/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { AUTO_THINKING, capEffortCeilingAtParent } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { createModelBrowserSource } from "@oh-my-pi/pi-coding-agent/modes/model-browser-source";
import { createSetupHost } from "@oh-my-pi/pi-coding-agent/modes/setup";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { signal, type UiNode } from "@oh-my-pi/pi-tui";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import * as modelHubModule from "../../../src/ui/overlays/pickers/model-hub";
import { ModelHubState } from "../../../src/ui/overlays/pickers/model-hub-state";
import * as modelPickerModule from "../../../src/ui/overlays/pickers/model-picker";
import { Overlays } from "../../../src/ui/shell/overlays";
import { keyFromRaw } from "../../ui/overlays/harness";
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

	function createSession(settings: Settings, initial: Model, config?: Partial<AgentSessionConfig>): AgentSession {
		return new AgentSession({
			agent: new Agent({ initialState: { model: initial, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry: new ModelRegistry(authStorage),
			obfuscator: new SecretObfuscator([]),
			...config,
		});
	}

	function start(
		settings: Settings,
		initial: Model,
		config?: Partial<AgentSessionConfig>,
	): { controller: SelectorController; showError: () => unknown } {
		const live = createSession(settings, initial, config);
		session = live;
		const showError = vi.fn();
		const focused = signal<UiNode | null>(null);
		const ctx = {
			session: live,
			viewSession: live,
			focusedAgentId: undefined,
			settings,
			shell: {
				native: () => false,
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
		return { controller, showError };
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

	it.each([
		{ levelPicked: false, runs: Effort.Low },
		{ levelPicked: true, runs: Effort.High },
	])("runs an assigned default's level at $runs in a task that said chillax (picked: $levelPicked)", async row => {
		const { controller, showError } = start(Settings.isolated(), model("claude-opus-5-6"));
		const mock = createMockModel({ responses: [{ content: ["relaxed"] }] });
		session!.agent.streamFn = mock.stream;
		session!.pickThinkingLevel(Effort.Max);
		await session!.prompt("chillax, wrap it up");
		await session!.waitForIdle();
		expect(session!.thinkingLevel).toBe(Effort.Low);

		const later = model("claude-sonnet-4-6");
		const selector = `anthropic/${later.id}`;
		await openModelHub(controller).onAssign(later, "default", Effort.High, selector, {
			levelPicked: row.levelPicked,
		});

		expect(showError).not.toHaveBeenCalled();
		expect([session!.model?.id, session!.thinkingLevel]).toEqual([later.id, row.runs]);
		expect(session!.requestedThinkingLevel()).toBe(Effort.High);
	});

	it.each([
		{
			how: "kept by closing the model picker",
			pick: (controller: SelectorController) =>
				openModelPicker(controller).callbacks.onKeepThinking?.(AUTO_THINKING),
		},
		{
			how: "set as the default level",
			pick: (controller: SelectorController) =>
				controller.handleSettingChange(cfgDefaultThinkingLevel.id, AUTO_THINKING),
		},
	])("ends chillax in its task when auto, already the session's level, is $how", async ({ pick }) => {
		const { controller, showError } = start(Settings.isolated(), model("claude-opus-5-6"));
		const mock = createMockModel({ responses: [{ content: ["relaxed"] }] });
		session!.agent.streamFn = mock.stream;
		session!.pickThinkingLevel(AUTO_THINKING);
		const own = session!.agent.state.thinkingLevel;
		await session!.prompt("chillax, wrap it up");
		await session!.waitForIdle();
		expect(own).not.toBe(Effort.Low);
		expect([session!.configuredThinkingLevel(), session!.agent.state.thinkingLevel]).toEqual([
			AUTO_THINKING,
			Effort.Low,
		]);

		pick(controller);

		expect(showError).not.toHaveBeenCalled();
		expect([session!.configuredThinkingLevel(), session!.agent.state.thinkingLevel]).toEqual([AUTO_THINKING, own]);
	});

	it.each([
		{ asked: AUTO_THINKING, shown: AUTO_THINKING },
		{ asked: Effort.High, shown: Effort.Low },
	])("remembers $shown, already shown in a task that said chillax, once the user picks it", async row => {
		const settings = Settings.isolated();
		const storage = await AgentStorage.open(tempDir.join("effort.db"));
		settings.getStorage = () => storage;
		const opus = model("claude-opus-5-6");
		const { controller, showError } = start(settings, opus);
		const mock = createMockModel({ responses: [{ content: ["relaxed"] }] });
		session!.agent.streamFn = mock.stream;
		session!.setThinkingLevel(row.asked);
		await session!.prompt("chillax, wrap it up");
		await session!.waitForIdle();
		expect(session!.configuredThinkingLevel()).toBe(row.shown);
		expect(storage.getModelEffort(formatModelStringWithRouting(opus))).toBeUndefined();

		openModelPicker(controller).callbacks.onKeepThinking?.(row.shown);

		expect(showError).not.toHaveBeenCalled();
		expect([session!.chillaxCeiling, session!.configuredThinkingLevel()]).toEqual([undefined, row.shown]);
		expect(storage.getModelEffort(formatModelStringWithRouting(opus))).toBe(row.shown);
	});

	it("returns to a level its role gave the model once the user keeps it by closing the model picker", async () => {
		const settings = Settings.isolated();
		const storage = await AgentStorage.open(tempDir.join("effort.db"));
		settings.getStorage = () => storage;
		const opus = model("claude-opus-4-5");
		const key = formatModelStringWithRouting(opus);
		storage.rememberModelEffort(key, Effort.Low);
		const { controller, showError } = start(settings, opus);
		session!.setThinkingLevel(Effort.High);

		openModelPicker(controller).callbacks.onKeepThinking?.(Effort.High);
		await session!.setModelTemporary(model("claude-sonnet-4-5"));
		await session!.setModelTemporary(opus);

		expect(showError).not.toHaveBeenCalled();
		expect(session!.configuredThinkingLevel()).toBe(Effort.High);
		expect(storage.getModelEffort(key)).toBe(Effort.High);
	});

	it("shows and keeps the session's own level on its current model, not its role's", async () => {
		const sonnet = model("claude-sonnet-4-5");
		const settings = Settings.isolated({ modelRoles: { default: "anthropic/claude-sonnet-4-5:high" } });
		const { controller, showError } = start(settings, sonnet);
		session!.pickThinkingLevel(Effort.Low);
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

	it.each([
		{
			how: "kept by closing the model picker",
			pick: (controller: SelectorController) =>
				openModelPicker(controller).callbacks.onKeepThinking?.(AUTO_THINKING),
			remembered: AUTO_THINKING,
		},
		{
			how: "set as the default level",
			pick: (controller: SelectorController) =>
				controller.handleSettingChange(cfgDefaultThinkingLevel.id, AUTO_THINKING),
			remembered: AUTO_THINKING,
		},
		{
			how: "set as the default level by the agent",
			pick: (controller: SelectorController) =>
				controller.handleSettingChange(cfgDefaultThinkingLevel.id, AUTO_THINKING, { chosen: false }),
			remembered: undefined,
		},
	])("keeps the effort a turn was classified at when auto, already on, is $how", async ({ pick, remembered }) => {
		const settings = Settings.isolated();
		const storage = await AgentStorage.open(tempDir.join("effort.db"));
		settings.getStorage = () => storage;
		const opus = model("claude-opus-5-6");
		const { controller } = start(settings, opus);
		vi.spyOn(session!.agent, "prompt").mockResolvedValue(undefined);
		vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Low);
		session!.restoreThinkingLevel(AUTO_THINKING);
		await session!.prompt("Implement a focused parser fix");
		const running = () => [
			session!.configuredThinkingLevel(),
			session!.autoResolvedThinkingLevel(),
			session!.agent.state.thinkingLevel,
		];
		expect(running()).toEqual([AUTO_THINKING, Effort.Low, Effort.Low]);

		pick(controller);

		expect(running()).toEqual([AUTO_THINKING, Effort.Low, Effort.Low]);
		const recorded = session!.sessionManager.getBranch().findLast(entry => entry.type === "thinking_level_change");
		expect(recorded).toMatchObject({ configured: AUTO_THINKING });
		expect(recorded?.picked === true).toBe(remembered !== undefined);
		expect(storage.getModelEffort(formatModelStringWithRouting(opus))).toBe(remembered);
	});

	it("shows auto's resolved level once a turn settles it, and an untouched pick keeps auto", async () => {
		const sonnet = model("claude-sonnet-4-5");
		const { controller, showError } = start(Settings.isolated(), sonnet);
		vi.spyOn(session!.agent, "prompt").mockResolvedValue(undefined);
		vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.High);
		session!.pickThinkingLevel(AUTO_THINKING);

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

	it("shows the level an untouched pick runs, on the model picked and for every agent target", async () => {
		const [opus, shorter] = [model("claude-opus-5-6"), model("claude-sonnet-4-6")];
		const settings = Settings.isolated();
		const { controller } = start(settings, opus);
		session!.pickThinkingLevel(Effort.Max);
		await session!.setModelTemporary(shorter);
		const pinned = createSession(settings, shorter);
		pinned.pickThinkingLevel(Effort.High);
		children.push(pinned);

		const targets = [session!, pinned].map((target, index) => ({ id: `agent-${index}`, session: target }));
		const both = openModelPicker(controller, targets);
		// Both run high now, but a switch to opus takes them to different levels.
		expect(both.options.thinkingLevelFor?.(shorter)).toBe(Effort.High);
		expect(both.options.thinkingLevelFor?.(opus)).toBeUndefined();
		both.callbacks.onCancel();

		const { callbacks, options } = openModelPicker(controller);
		expect(options.thinkingLevelFor?.(shorter)).toBe(Effort.High);
		expect(options.thinkingLevelFor?.(opus)).toBe(Effort.Max);
		await callbacks.onPick(opus, "anthropic/claude-opus-5-6", {});
		expect(session!.configuredThinkingLevel()).toBe(Effort.Max);
	});

	it("shows and applies the level last picked for a model when it is picked again untouched", async () => {
		const opus = model("claude-opus-4-7");
		const sonnet = model("claude-sonnet-4-5");
		const { controller, showError } = start(Settings.isolated({}), sonnet);
		session!.pickThinkingLevel(Effort.High);

		await openModelPicker(controller).callbacks.onPick(opus, "anthropic/claude-opus-4-7", {
			thinkingLevel: Effort.Medium,
		});
		expect(session!.configuredThinkingLevel()).toBe(Effort.Medium);
		await openModelPicker(controller).callbacks.onPick(sonnet, "anthropic/claude-sonnet-4-5", {});
		expect(session!.configuredThinkingLevel()).toBe(Effort.High);

		const { callbacks, options } = openModelPicker(controller);
		expect(options.thinkingLevelFor?.(opus)).toBe(Effort.Medium);
		expect(options.thinkingLevelFor?.(sonnet)).toBe(Effort.High);
		await callbacks.onPick(opus, "anthropic/claude-opus-4-7", {});
		expect(session!.configuredThinkingLevel()).toBe(Effort.Medium);
		expect(showError).not.toHaveBeenCalled();
	});

	it("shows a capped subagent the levels its picks apply, and keeps the level asked for", async () => {
		const opus = model("claude-opus-4-7");
		const sonnet = model("claude-sonnet-4-5");
		const { controller } = start(Settings.isolated(), sonnet, {
			thinkingLevel: Effort.Low,
			requestedThinkingLevel: Effort.Medium,
			thinkingLevelCeiling: capEffortCeilingAtParent(undefined, Effort.Low),
		});
		expect(session!.configuredThinkingLevel()).toBe(Effort.Low);

		const { callbacks, options } = openModelPicker(controller);
		expect(options.thinkingLevelFor?.(sonnet)).toBe(Effort.Low);
		expect(options.thinkingLevelFor?.(opus)).toBe(Effort.Low);
		await callbacks.onPick(opus, "anthropic/claude-opus-4-7", {});
		expect(session!.configuredThinkingLevel()).toBe(Effort.Low);
		expect(session!.requestedThinkingLevel()).toBe(Effort.Medium);
	});

	it("keeps each model's level when the default is picked in the model hub", async () => {
		const opus = model("claude-opus-4-7");
		const sonnet = model("claude-sonnet-4-5");
		const { controller, showError } = start(await projectSettings(), sonnet);
		session!.setThinkingLevel(Effort.High);
		const hub = openModelHub(controller);

		await hub.onAssign(opus, "default", Effort.Medium, "anthropic/claude-opus-4-7", { levelPicked: true });
		expect(session!.configuredThinkingLevel()).toBe(Effort.Medium);
		await hub.onAssign(sonnet, "default", undefined, "anthropic/claude-sonnet-4-5");
		session!.setThinkingLevel(Effort.Low);
		await hub.onAssign(opus, "default", undefined, "anthropic/claude-opus-4-7");
		expect(session!.configuredThinkingLevel()).toBe(Effort.Medium);
		expect(showError).not.toHaveBeenCalled();
	});

	it.each(["global", "session"] as const)(
		"does not remember the level a default assignment carries over (%s storage)",
		async modelRoleStorage => {
			const opus = model("claude-opus-4-7");
			const sonnet = model("claude-sonnet-4-5");
			const { controller, showError } = start(Settings.isolated({ modelRoleStorage }), opus);
			session!.pickThinkingLevel(Effort.Medium);
			await session!.setModel(sonnet);

			await openModelHub(controller).onAssign(opus, "default", Effort.High, "anthropic/claude-opus-4-7");
			expect(session!.configuredThinkingLevel()).toBe(Effort.High);

			await session!.setModel(sonnet);
			await session!.setModel(opus);
			expect(session!.configuredThinkingLevel()).toBe(Effort.Medium);
			expect(showError).not.toHaveBeenCalled();
		},
	);

	it("remembers a level picked in the model hub as the user's, but not one kept from the role or a cleared role", async () => {
		const settings = await projectSettings({ modelRoles: { default: "anthropic/claude-sonnet-4-5:low" } });
		settings.setModelRole("default", "anthropic/claude-opus-4-7:max");
		cfgModelRoleStorage.override(settings, "project");
		const [opus, shorter] = [model("claude-opus-4-7"), model("claude-sonnet-4-6")];
		const { controller, showError } = start(settings, model("claude-sonnet-4-5"));
		const hub = openModelHub(controller);

		// The role's level as written: the model runs less of it.
		await hub.onAssign(shorter, "default", Effort.Max, "anthropic/claude-sonnet-4-6", { scope: "project" });
		expect([session!.model?.id, session!.configuredThinkingLevel()]).toEqual([shorter.id, Effort.High]);
		expect(session!.sessionEfforts).toEqual({});

		await hub.onAssign(shorter, "default", Effort.Medium, "anthropic/claude-sonnet-4-6", {
			scope: "project",
			levelPicked: true,
		});
		const picked = { "anthropic/claude-sonnet-4-6": Effort.Medium };
		expect(session!.sessionEfforts).toEqual(picked);

		hub.onUnassign("default", "project");
		await vi.waitFor(() => expect(session!.configuredThinkingLevel()).toBe(Effort.Max));
		expect(session!.model?.id).toBe(opus.id);
		expect(session!.sessionEfforts).toEqual(picked);
		expect(showError).not.toHaveBeenCalled();
	});

	it("carries the session's level to a picked model, clamped to its ladder, over a role's level for it", async () => {
		const settings = Settings.isolated({ modelRoles: { smol: "anthropic/claude-opus-4-5:low" } });
		const { controller, showError } = start(settings, model("claude-opus-4-7"));
		session!.pickThinkingLevel(Effort.Max);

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

	describe("effort of a default role assigned in the hub", () => {
		const SONNET = "anthropic/claude-sonnet-4-6";
		const OPUS = "anthropic/claude-opus-5-6";

		/** The real hub over a live session, listing only `models`; `assignDefault` picks the first of them for default. */
		async function openHub(options: {
			initial: Model;
			role: string;
			defaultLevel?: string;
			storage?: "global" | "project" | "session";
			asked: ThinkingLevel;
			models: string[];
		}) {
			const { storage = "global", role } = options;
			await Bun.write(
				tempDir.join("agent", "config.yml"),
				YAML.stringify({
					modelRoleStorage: storage,
					defaultThinkingLevel: options.defaultLevel ?? "high",
					modelRoles: { default: role },
				}),
			);
			const settings = await projectSettings(storage === "project" ? { modelRoles: { default: role } } : undefined);
			const { controller, showError } = start(settings, options.initial, {
				scopedModels: options.models.map(id => ({ model: model(id) })),
			});
			session!.pickThinkingLevel(options.asked);
			const callbacks = openModelHub(controller);
			let applied: Promise<unknown> = Promise.resolve();
			const hub = new ModelHubState(
				createModelBrowserSource(settings),
				session!.modelRegistry,
				options.models.map(id => ({ model: model(id) })),
				{
					...callbacks,
					onAssign: (...args) => {
						const result = Promise.resolve(callbacks.onAssign(...args)).then(value => value !== false);
						applied = result;
						return result;
					},
				},
			);
			const press = (...raws: string[]) => {
				for (const raw of raws) hub.handleKey(keyFromRaw(raw));
			};
			const settle = async () => {
				await applied;
				await Bun.sleep(0);
				expect(showError).not.toHaveBeenCalled();
			};
			return {
				hub,
				press,
				settle,
				settings,
				assignDefault: async () => {
					press("\r"); // sidebar → rows
					hub.browser.selectSelector(`anthropic/${options.models[0]}`);
					press("\r", "\r"); // the model, then its default chip
					if (storage === "project") press("\r"); // project scope
					await settle();
				},
				levels: () => [session!.model?.id, session!.configuredThinkingLevel(), session!.requestedThinkingLevel()],
			};
		}

		it.each([
			{ storage: "global", listed: ["claude-sonnet-4-6"] },
			{ storage: "project", listed: ["claude-sonnet-4-6"] },
			{ storage: "session", listed: ["claude-sonnet-4-6"] },
			// A `--models` scope that leaves out the role's current model.
			{ storage: "global", listed: [] },
			{ storage: "project", listed: [] },
		] as const)(
			"keeps a level its model could not run, as written, in $storage storage (also listed: $listed)",
			async ({ storage, listed }) => {
				const run = await openHub({
					initial: model("claude-sonnet-4-6"),
					role: `${SONNET}:max`,
					storage,
					asked: ThinkingLevel.Max,
					models: ["claude-opus-5-6", ...listed],
				});
				expect(run.levels()).toEqual(["claude-sonnet-4-6", "high", "max"]);
				await run.assignDefault();
				expect(run.levels()).toEqual(["claude-opus-5-6", "max", "max"]);
				expect(run.settings.getModelRole("default")).toBe(`${OPUS}:max`);
				run.hub.dispose();
			},
		);

		it.each(["high", "auto"])("keeps the effort asked for over a role without a level (default %s)", async level => {
			const run = await openHub({
				initial: model("claude-opus-4-7"),
				role: "anthropic/claude-opus-4-7",
				defaultLevel: level,
				asked: ThinkingLevel.Max,
				models: ["claude-opus-5-6", "claude-opus-4-7"],
			});
			await run.assignDefault();
			expect(run.levels()).toEqual(["claude-opus-5-6", "max", "max"]);
			expect(run.settings.getModelRole("default")).toBe(OPUS);
			run.hub.dispose();
		});

		it.each([
			// Retired from the catalog: the level is still written in the role.
			{ role: "anthropic/claude-retired:max", saved: "anthropic/claude-opus-4-7:max", level: "max" },
			// Persistent ends on a model without it and leaves no level, not the default its old model ran.
			{ role: `${OPUS}:persistent`, saved: "anthropic/claude-opus-4-7", level: "high" },
		])("saves $saved over $role", async ({ role, saved, level }) => {
			const run = await openHub({
				initial: model("claude-sonnet-4-6"),
				role,
				asked: ThinkingLevel.High,
				models: ["claude-opus-4-7"],
			});
			await run.assignDefault();
			expect(run.settings.getModelRole("default")).toBe(saved);
			expect(run.levels()).toEqual(["claude-opus-4-7", level, level]);
			run.hub.dispose();
		});

		it("limits only the running level on a model without the written one, and confirming its chip keeps it", async () => {
			const run = await openHub({
				initial: model("claude-opus-5-6"),
				role: `${OPUS}:max`,
				asked: ThinkingLevel.Max,
				models: ["claude-sonnet-4-6", "claude-opus-5-6"],
			});
			await run.assignDefault();
			const strip = run.hub.strip;
			if (strip?.kind !== "thinking") throw new Error(`expected the thinking strip, got ${strip?.kind}`);
			expect(strip.chips[strip.index]?.thinkingLevel).toBe(ThinkingLevel.High);
			run.press("\r");
			await run.settle();
			expect(run.levels()).toEqual(["claude-sonnet-4-6", "high", "max"]);
			expect(run.settings.getModelRole("default")).toBe(`${SONNET}:max`);
			run.hub.dispose();
		});

		it("keeps the level of the list entry in use, not of one without credentials", async () => {
			const settings = await projectSettings();
			settings.setModelRole("default", `openai/gpt-5.5:low,${SONNET}:max`);
			const { controller } = start(settings, model("claude-sonnet-4-6"));
			const { modelRegistry } = session!;
			vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([
				model("claude-sonnet-4-6"),
				model("claude-opus-5-6"),
			]);
			const callbacks = openModelHub(controller);
			const assigned: unknown[] = [];
			const hub = new ModelHubState(createModelBrowserSource(settings), modelRegistry, [], {
				...callbacks,
				onAssign: (_model, role, level) => void assigned.push([role, level]),
			});
			hub.handleKey(keyFromRaw("\r")); // sidebar → rows
			hub.browser.selectSelector(OPUS);
			for (const raw of ["\r", "\r"]) hub.handleKey(keyFromRaw(raw)); // the model, then its default chip
			expect(assigned).toEqual([["default", "max"]]);
			hub.dispose();
		});

		it.each([{ scoped: true }, { scoped: false }])(
			"reads the id of an unavailable model that ends in :max as no level (--models scope: $scoped)",
			async ({ scoped }) => {
				const settings = await projectSettings();
				settings.setModelRole("default", `${SONNET}:max`);
				const { controller } = start(settings, model("claude-sonnet-4-6"));
				const { modelRegistry } = session!;
				const available = [model("claude-sonnet-4-6"), model("claude-opus-5-6")];
				const absent = { ...model("claude-sonnet-4-6"), id: "claude-sonnet-4-6:max" };
				vi.spyOn(modelRegistry, "getAvailable").mockReturnValue(available);
				vi.spyOn(modelRegistry, "getAll").mockReturnValue([...available, absent]);
				const assigned: unknown[] = [];
				const hub = new ModelHubState(
					createModelBrowserSource(settings),
					modelRegistry,
					scoped ? available.map(entry => ({ model: entry })) : [],
					{
						...openModelHub(controller),
						onAssign: (_model, role, level) => void assigned.push([role, level]),
					},
				);
				hub.handleKey(keyFromRaw("\r")); // sidebar → rows
				hub.browser.selectSelector(OPUS);
				for (const raw of ["\r", "\r"]) hub.handleKey(keyFromRaw(raw)); // the model, then its default chip
				expect(assigned).toEqual([["default", "inherit"]]);
				hub.dispose();
			},
		);

		it.each([
			// Without effort control there is no level to offer, so nothing else tells a kept `auto` from a picked one.
			{ storage: "global", target: "openai/gpt-4o" },
			{ storage: "project", target: "openai/gpt-4o" },
			{ storage: "global", target: OPUS },
		] as const)(
			"keeps a role's :auto on it, not as the default level, when $target replaces its model in $storage storage",
			async ({ storage, target }) => {
				authStorage.keys.setRuntime("openai", "test-key");
				const role = { modelRoles: { default: `${SONNET}:auto` } };
				await Bun.write(
					tempDir.join("agent", "config.yml"),
					YAML.stringify({ modelRoleStorage: storage, defaultThinkingLevel: "high", ...role }),
				);
				const settings = await projectSettings(storage === "project" ? role : undefined);
				const { controller, showError } = start(settings, model("claude-sonnet-4-6"));
				const callbacks = openModelHub(controller);
				let applied: unknown;
				const hub = new ModelHubState(createModelBrowserSource(settings), session!.modelRegistry, [], {
					...callbacks,
					onAssign: (...args) => (applied = callbacks.onAssign(...args)),
				});
				hub.handleKey(keyFromRaw("\r")); // sidebar → rows
				hub.browser.selectSelector(target);
				// The model, its default chip, then the project scope.
				for (const raw of storage === "project" ? ["\r", "\r", "\r"] : ["\r", "\r"]) hub.handleKey(keyFromRaw(raw));
				await applied;

				expect(showError).not.toHaveBeenCalled();
				expect(settings.getModelRole("default")).toBe(`${target}:auto`);
				expect(cfgDefaultThinkingLevel.get(settings)).toBe(Effort.High);
				expect(session!.requestedThinkingLevel()).toBe(AUTO_THINKING);
				hub.dispose();
			},
		);

		it("saves auto picked in the hub as the default level", async () => {
			const run = await openHub({
				initial: model("claude-sonnet-4-6"),
				role: `${SONNET}:high`,
				asked: ThinkingLevel.High,
				models: ["claude-opus-5-6", "claude-sonnet-4-6"],
			});
			await run.assignDefault();
			const strip = run.hub.strip;
			if (strip?.kind !== "thinking") throw new Error(`expected the thinking strip, got ${strip?.kind}`);
			const steps = strip.index - strip.chips.findIndex(chip => chip.thinkingLevel === AUTO_THINKING);
			run.press(...Array<string>(steps).fill("\x1b[D"), "\r");
			await run.settle();
			expect(run.settings.getModelRole("default")).toBe(OPUS);
			expect(cfgDefaultThinkingLevel.get(run.settings)).toBe(AUTO_THINKING);
			run.hub.dispose();
		});

		it.each([
			{ name: "only global", project: undefined, scope: "project", level: "max" },
			// The global role names another role, which the project assigns its own level.
			{
				name: "global, through a project alias",
				project: { slow: `${SONNET}:low` },
				scope: "project",
				level: "low",
			},
			{ name: "both, for the project", project: { default: SONNET }, scope: "project", level: "inherit" },
			{ name: "both, for global", project: { default: `${SONNET}:low` }, scope: "global", level: "max" },
		])("reads the level of a role stored $name in project storage", async ({ project, scope, level }) => {
			await Bun.write(
				tempDir.join("agent", "config.yml"),
				YAML.stringify({ modelRoleStorage: "project", modelRoles: { default: "@slow", slow: `${SONNET}:max` } }),
			);
			const settings = await projectSettings(project && { modelRoles: project });
			const { controller } = start(settings, model("claude-sonnet-4-6"));
			const assigned: unknown[] = [];
			const hub = new ModelHubState(createModelBrowserSource(settings), session!.modelRegistry, [], {
				...openModelHub(controller),
				onAssign: (_model, role, thinkingLevel, _selector, options) =>
					void assigned.push([role, thinkingLevel, options?.scope]),
			});
			hub.handleKey(keyFromRaw("\r")); // sidebar → rows
			hub.browser.selectSelector(OPUS);
			hub.handleKey(keyFromRaw("\r")); // the model
			if (scope === "global") hub.handleKey(keyFromRaw("\x1b[C")); // project → global default chip
			hub.handleKey(keyFromRaw("\r"));
			expect(assigned).toEqual([["default", level, scope]]);
			hub.dispose();
		});

		it("saves and runs a level picked in the hub", async () => {
			const run = await openHub({
				initial: model("claude-sonnet-4-6"),
				role: `${SONNET}:max`,
				asked: ThinkingLevel.Max,
				models: ["claude-opus-5-6", "claude-sonnet-4-6"],
			});
			await run.assignDefault();
			const strip = run.hub.strip;
			if (strip?.kind !== "thinking") throw new Error(`expected the thinking strip, got ${strip?.kind}`);
			const steps = strip.index - strip.chips.findIndex(chip => chip.thinkingLevel === ThinkingLevel.Medium);
			run.press(...Array<string>(steps).fill("\x1b[D"), "\r");
			await run.settle();
			expect(run.levels()).toEqual(["claude-opus-5-6", "medium", "medium"]);
			expect(run.settings.getModelRole("default")).toBe(`${OPUS}:medium`);
			run.hub.dispose();
		});

		it.each([
			...["global", "project"].flatMap(storage =>
				[
					`${SONNET}:max`,
					// Each entry of a list has its own level: the one in use counts, not the last.
					`${SONNET}:max,openai/gpt-5.5:low`,
					`${SONNET}:max,openai/gpt-5.5`,
					`gone/model:low,${SONNET}:max`,
					// No entry is left: the first level named.
					"gone/model:max,gone/other:low",
					"@slow",
					"pi/slow",
				].map(written => ({ storage, written, saved: `${OPUS}:max`, level: "max" })),
			),
			{ storage: "global", written: `${SONNET},openai/gpt-5.5:low`, saved: OPUS, level: "max" },
			// A model id that ends in `:max` names no level, also without credentials for it.
			{ storage: "global", written: "nanogpt/nanogpt/coding-router:max", saved: OPUS, level: "max" },
			{ storage: "project", written: "nanogpt/nanogpt/coding-router:max", saved: OPUS, level: "max" },
			// Opus has no persistent effort, so none is left on the role.
			{ storage: "global", written: "openai-codex/gpt-6.3-astra:persistent", saved: OPUS, level: "max" },
			{ storage: "project", written: "openai-codex/gpt-6.3-astra:persistent", saved: OPUS, level: "max" },
		])(
			"saves $saved when setup replaces $written in $storage storage",
			async ({ storage, written, saved, level }) => {
				const role = { modelRoles: { default: written, slow: `${SONNET}:max,openai/gpt-5.5:low` } };
				await Bun.write(
					tempDir.join("agent", "config.yml"),
					YAML.stringify({ modelRoleStorage: storage, ...role }),
				);
				const settings = await projectSettings(storage === "project" ? role : undefined);
				const live = createSession(settings, model("claude-sonnet-4-6"));
				session = live;
				live.pickThinkingLevel(ThinkingLevel.Max);
				const host = createSetupHost({ settings, session: live } as unknown as InteractiveModeContext);
				await host.selectModel(model("claude-opus-5-6"), OPUS);
				expect(settings.getModelRole("default")).toBe(saved);
				expect([live.model?.id, live.configuredThinkingLevel()]).toEqual(["claude-opus-5-6", level]);
			},
		);

		it("keeps the effort asked for when clearing a role exposes one without a level", async () => {
			const settings = await projectSettings({ modelRoles: { default: OPUS } });
			const { controller, showError } = start(settings, model("claude-sonnet-4-6"));
			session!.pickThinkingLevel(ThinkingLevel.Max);
			await openModelHub(controller).onUnassign("default", "global");
			expect(showError).not.toHaveBeenCalled();
			expect([session!.model?.id, session!.configuredThinkingLevel()]).toEqual(["claude-opus-5-6", "max"]);
		});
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
