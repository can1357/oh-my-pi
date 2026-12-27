import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { parseCloudflareCredential, serializeCloudflareCredential } from "@oh-my-pi/pi-catalog/wire/cloudflare";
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
import { signal, type UiNode } from "@oh-my-pi/pi-tui";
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
		modelRegistry = new ModelRegistry(authStorage),
	): AgentSession {
		return new AgentSession({
			agent: new Agent({ initialState: { model: initial, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			obfuscator: new SecretObfuscator([]),
			...scope,
		});
	}

	function start(
		settings: Settings,
		initial: Model,
		scope?: Pick<AgentSessionConfig, "scopedModels" | "scopedModelsFromSettings">,
		modelRegistry?: ModelRegistry,
	): { controller: SelectorController; showError: () => unknown } {
		const live = createSession(settings, initial, scope, modelRegistry);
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

	it("adds a native judge model to models config and its key to the credential store, assigning nothing", async () => {
		const settings = await Settings.init({ agentDir: tempDir.join("agent"), cwd: tempDir.path() });
		const modelsPath = tempDir.join("models.json");
		await authStorage.credentials.upsert("new-native", { type: "api_key", key: "existing-native-key" });
		const { controller, showError } = start(
			settings,
			model("claude-sonnet-4-5"),
			undefined,
			new ModelRegistry(authStorage, modelsPath),
		);
		const callbacks = openModelHub(controller);

		const saved = await callbacks.onCreateNativeJudgeRoute!({
			provider: "new-native",
			id: "nested/native/judge",
			api: "openai-decisions",
			baseUrl: "https://native.example/v1",
		});
		await callbacks.onSaveNativeJudgeCredential!(saved, { token: "new-native-key" });

		expect(saved).toMatchObject({ kind: "judge", api: "openai-decisions" });
		expect(settings.getModelRole("judge")).toBeUndefined();
		expect(
			authStorage.credentials
				.list("new-native")
				.map(row => (row.credential.type === "api_key" ? row.credential.key : row.credential.type))
				.sort(),
		).toEqual(["existing-native-key", "new-native-key"]);
		const document = await Bun.file(modelsPath).text();
		expect(document).not.toContain("native-key");
		expect(JSON.parse(document)).toEqual({
			providers: {
				"new-native": {
					models: [{ id: "nested/native/judge", api: "openai-decisions", baseUrl: "https://native.example/v1" }],
				},
			},
		});
		expect(new ModelRegistry(authStorage, modelsPath).getAvailable("all")).toContainEqual(
			expect.objectContaining({ provider: "new-native", id: "nested/native/judge" }),
		);
		expect(session?.model?.id).toBe("claude-sonnet-4-5");
		expect(showError).not.toHaveBeenCalled();
	});

	it("stores a Workers AI key with its account ID as one Cloudflare credential and hides store errors' secrets", async () => {
		const settings = await Settings.init({ agentDir: tempDir.join("agent"), cwd: tempDir.path() });
		const { controller } = start(settings, model("claude-sonnet-4-5"));
		const callbacks = openModelHub(controller);
		const target = getBundledModel("cloudflare-workers-ai", "@cf/cloudflare/clef");
		if (!target) throw new Error("Expected the bundled Workers AI judge");

		await callbacks.onSaveNativeJudgeCredential!(target, { token: "cf-token", accountId: "cf-account" });
		await callbacks.onSaveNativeJudgeCredential!(target, {
			token: serializeCloudflareCredential({ token: "cf-token-2", accountId: "embedded-account" }),
		});
		expect(
			authStorage.credentials
				.list("cloudflare-workers-ai")
				.map(row =>
					row.credential.type === "api_key" ? parseCloudflareCredential(row.credential.key) : undefined,
				),
		).toEqual(
			expect.arrayContaining([
				{ token: "cf-token", accountId: "cf-account" },
				{ token: "cf-token-2", accountId: "embedded-account" },
			]),
		);

		vi.spyOn(authStorage.credentials, "upsert").mockRejectedValue(new Error("store echoed private-token"));
		const failure = await callbacks.onSaveNativeJudgeCredential!(target, {
			token: "private-token",
			accountId: "a",
		}).then(
			() => undefined,
			(error: Error) => error,
		);
		expect(failure?.message).toBe("Storing the API key for cloudflare-workers-ai failed.");
	});

	it("refuses to store an xai-oauth key that a borrowed XAI_API_KEY would outrank", async () => {
		const settings = await Settings.init({ agentDir: tempDir.join("agent"), cwd: tempDir.path() });
		const { controller } = start(settings, model("claude-sonnet-4-5"));
		const callbacks = openModelHub(controller);
		const saved = { XAI_API_KEY: Bun.env.XAI_API_KEY, XAI_OAUTH_TOKEN: Bun.env.XAI_OAUTH_TOKEN };
		try {
			Bun.env.XAI_API_KEY = "borrowed-key";
			delete Bun.env.XAI_OAUTH_TOKEN;
			const judge = { ...model("claude-sonnet-4-5"), provider: "xai-oauth" };
			const failure = await callbacks.onSaveNativeJudgeCredential!(judge, { token: "ignored-key" }).then(
				() => undefined,
				(error: Error) => error,
			);
			expect(callbacks.nativeJudgeKeySource!("xai-oauth")).toBe("the environment key for xai-oauth");
			expect(failure?.message).toContain("a stored key would be ignored");
			expect(authStorage.credentials.list("xai-oauth")).toEqual([]);
			// The precedence the refusal reports is the one requests follow.
			await authStorage.credentials.upsert("xai-oauth", { type: "api_key", key: "stored-key" });
			expect(await authStorage.keys.get("xai-oauth")).toBe("borrowed-key");
		} finally {
			for (const key in saved) {
				const value = saved[key as keyof typeof saved];
				if (value === undefined) delete Bun.env[key];
				else Bun.env[key] = value;
			}
		}
	});

	it("names the key that outranks a stored one and refuses to store a key that would be ignored", async () => {
		const settings = await Settings.init({ agentDir: tempDir.join("agent"), cwd: tempDir.path() });
		const { controller } = start(settings, model("claude-sonnet-4-5"));
		const callbacks = openModelHub(controller);
		const keySource = callbacks.nativeJudgeKeySource!;
		const originalOpenAiKey = Bun.env.OPENAI_API_KEY;
		try {
			Bun.env.OPENAI_API_KEY = "env-key";
			authStorage.keys.setConfig("config-native", "config-key");
			await authStorage.credentials.upsert("login-native", { type: "api_key", key: "login-key", source: "login" });
			await authStorage.credentials.upsert("stored-native", { type: "api_key", key: "stored-key" });

			expect(keySource("anthropic")).toBe("the --api-key flag");
			expect(keySource("config-native")).toBe("the apiKey configured for config-native in models.yml");
			expect(keySource("openai")).toBe("the OPENAI_API_KEY environment variable");
			expect(keySource("login-native")).toBe("the key stored by /login for login-native");
			// Only a plain stored key (or none) lets a newly stored key take part.
			expect(keySource("stored-native")).toBeUndefined();
			expect(keySource("new-native")).toBeUndefined();

			const failure = await callbacks.onSaveNativeJudgeCredential!(model("claude-sonnet-4-5"), {
				token: "ignored-key",
			}).then(
				() => undefined,
				(error: Error) => error,
			);
			expect(failure?.message).toBe("anthropic requests use the --api-key flag; a stored key would be ignored.");
			expect(authStorage.credentials.list("anthropic")).toEqual([]);
		} finally {
			if (originalOpenAiKey === undefined) delete Bun.env.OPENAI_API_KEY;
			else Bun.env.OPENAI_API_KEY = originalOpenAiKey;
		}
	});
});
