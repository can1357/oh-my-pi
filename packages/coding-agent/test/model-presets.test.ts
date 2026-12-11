import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	acquireModelRoleMutation,
	applyModelPreset,
	applyModelPresetOverrides,
	deleteModelPreset,
	formatModelPresetSwitch,
	getModelPreset,
	getModelPresetNames,
	isCleanModelPresetSwitch,
	type ModelPresetSwitchResult,
	modelPresetSavedMessage,
	modelPresetShadowOwner,
	saveModelPreset,
} from "@oh-my-pi/pi-coding-agent/config/model-presets";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import {
	formatModelString,
	formatModelStringWithRouting,
	resolveModelScope,
} from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { cfgModelPresets, type ModelPreset } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgDefaultThinkingLevel } from "@oh-my-pi/pi-coding-agent/session/settings";
import { TempDir } from "@oh-my-pi/pi-utils";

const SONNET = "anthropic/claude-sonnet-4-5";
const SONNET_46 = "anthropic/claude-sonnet-4-6";
const OPUS = "anthropic/claude-opus-4-5";
const GONE = "nosuch/gone-model";
const teamPreset = (model: string) => `modelPresets:\n  team:\n    modelRoles:\n      default: ${model}\n`;

function bundled(selector: string) {
	const [, id] = selector.split("/");
	const model = getBundledModel("anthropic", id!);
	if (!model) throw new Error(`missing bundled model ${selector}`);
	return model;
}

function expectSwitched(result: ModelPresetSwitchResult) {
	if (result.kind !== "switched") throw new Error(`expected switched, got ${result.kind}`);
	return result;
}

describe("model presets", () => {
	let fixtureDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];
	const tempDirs: TempDir[] = [];

	beforeAll(async () => {
		fixtureDir = TempDir.createSync("pi-model-presets-fixture-");
		authStorage = await AuthStorage.create(path.join(fixtureDir.path(), "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("openrouter", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(fixtureDir.path(), "models.yml"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const session of sessions.splice(0)) await session.dispose();
		for (const dir of tempDirs.splice(0)) dir.removeSync();
	});

	afterAll(() => {
		authStorage.close();
		fixtureDir.removeSync();
	});

	function createSession(
		settings: Settings,
		initialModel = SONNET,
		thinkingLevel: Effort = Effort.High,
		scope?: Pick<AgentSessionConfig, "scopedModels" | "scopedModelsFromSettings">,
	) {
		const agent = new Agent({
			initialState: { model: bundled(initialModel), systemPrompt: ["Test"], tools: [], messages: [], thinkingLevel },
		});
		const session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			...scope,
		});
		sessions.push(session);
		return session;
	}

	/** Isolated settings with the given roles (the default role defaults to SONNET). */
	function isolated(roles: Record<string, string> = { default: SONNET }, init?: Readonly<Record<string, unknown>>) {
		const settings = Settings.isolated(init);
		for (const role in roles) settings.setModelRole(role, roles[role]);
		return settings;
	}

	/** Stores `preset` as "p" (when given), opens a session, and applies "p". */
	async function applyPreset(settings: Settings, preset?: ModelPreset, session = createSession(settings)) {
		if (preset) cfgModelPresets.setEntry(settings, "p", preset);
		return { session, result: await applyModelPreset(settings, session, "p") };
	}

	/** Settings with a real project layer and an optional `--config` overlay. */
	async function projectSettings(options: { project?: string; overlay?: string; storage?: "global" | "project" }) {
		const dir = TempDir.createSync("pi-model-presets-project-");
		tempDirs.push(dir);
		const projectDir = path.join(dir.path(), "project");
		fs.mkdirSync(path.join(projectDir, ".omp"), { recursive: true });
		if (options.project) fs.writeFileSync(path.join(projectDir, ".omp", "config.yml"), options.project);
		const configFiles: string[] = [];
		if (options.overlay) {
			const overlayPath = path.join(dir.path(), "overlay.yml");
			fs.writeFileSync(overlayPath, options.overlay);
			configFiles.push(overlayPath);
		}
		return Settings.loadIsolated({
			cwd: projectDir,
			agentDir: dir.path(),
			inMemory: true,
			configFiles,
			overrides: options.storage ? { modelRoleStorage: options.storage } : {},
		});
	}

	it("switching replaces the whole role record and applies the preset's thinking level live", async () => {
		const settings = isolated({ default: OPUS, plan: SONNET_46 });
		cfgDefaultThinkingLevel.set(settings, Effort.Low);
		saveModelPreset(settings, "p");

		settings.setModelRole("default", SONNET);
		settings.setModelRole("plan", undefined);
		settings.setModelRole("smol", SONNET_46);
		cfgDefaultThinkingLevel.set(settings, Effort.High);
		const { session, result } = await applyPreset(settings);

		expect(result.kind).toBe("switched");
		expect({ ...settings.getModelRoles() }).toEqual({ default: OPUS, plan: SONNET_46 });
		expect(session.model?.id).toBe("claude-opus-4-5");
		// setModel alone keeps the previous `high`; the preset's `low` must win.
		expect(session.thinkingLevel).toBe(Effort.Low);
		expect(cfgDefaultThinkingLevel.get(settings)).toBe(Effort.Low);
	});

	it("an explicit selector level on the preset's default beats its defaultThinkingLevel; :inherit leaves the level alone", async () => {
		const explicit = await applyPreset(Settings.isolated(), {
			modelRoles: { default: `${OPUS}:medium` },
			defaultThinkingLevel: Effort.Low,
		});
		expect(explicit.result.kind).toBe("switched");
		expect(explicit.session.thinkingLevel).toBe(Effort.Medium);

		const settings = Settings.isolated();
		const session = createSession(settings);
		const thinkingSpy = vi.spyOn(session, "setThinkingLevel");
		const { result } = await applyPreset(settings, { modelRoles: { default: `${OPUS}:inherit` } }, session);
		expect(result.kind).toBe("switched");
		expect(thinkingSpy).not.toHaveBeenCalled();
		expect(session.model?.id).toBe("claude-opus-4-5");
	});

	it("in project storage, a preset without fast preferences masks a global one, across a reload", async () => {
		const dir = TempDir.createSync("@pi-model-presets-fast-");
		tempDirs.push(dir);
		const projectDir = path.join(dir.path(), "project");
		fs.mkdirSync(path.join(projectDir, ".omp"), { recursive: true });
		fs.writeFileSync(path.join(projectDir, ".omp", "config.yml"), `modelRoles:\n  default: ${SONNET}\n`);
		fs.writeFileSync(path.join(dir.path(), "config.yml"), "modelRoleFast:\n  default: true\n");
		const load = () =>
			Settings.loadIsolated({ cwd: projectDir, agentDir: dir.path(), overrides: { modelRoleStorage: "project" } });
		const settings = await load();
		expect(settings.getModelRoleFast("default")).toBe(true);

		const { session, result } = await applyPreset(settings, { modelRoles: { default: SONNET } });
		expect(result.kind).toBe("switched");
		expect(settings.getModelRoleFast("default")).toBeUndefined();
		expect(session.serviceTierByFamily.anthropic).toBeUndefined();

		await settings.flush();
		const reloaded = await load();
		expect(reloaded.getGlobalModelRoleFast("default")).toBe(true);
		expect(reloaded.getModelRoleFast("default")).toBeUndefined();
		expect(reloaded.getModelRolesFast()).toEqual({});
	});

	it.each(["global", "project"] as const)(
		"in %s storage, switching presets after a `--preset` launch replaces a fast preference the launch masked",
		async storage => {
			const dir = TempDir.createSync("@pi-model-presets-launch-fast-");
			tempDirs.push(dir);
			const projectDir = path.join(dir.path(), "project");
			fs.mkdirSync(path.join(projectDir, ".omp"), { recursive: true });
			fs.writeFileSync(
				path.join(dir.path(), "config.yml"),
				[
					"modelRoleFast:",
					"  default: true",
					"modelPresets:",
					"  launch:",
					`    modelRoles: { default: ${SONNET} }`,
					"  p:",
					`    modelRoles: { default: ${SONNET} }`,
					"",
				].join("\n"),
			);
			const load = () =>
				Settings.loadIsolated({ cwd: projectDir, agentDir: dir.path(), overrides: { modelRoleStorage: storage } });
			const settings = await load();
			// `--preset launch`: the preset omits `default`, so a runtime tombstone hides its global preference.
			expect(applyModelPresetOverrides(settings, "launch").kind).toBe("applied");
			expect(settings.getModelRoleFast("default")).toBeUndefined();

			const { result } = await applyPreset(settings);
			expect(result.kind).toBe("switched");
			await settings.flush();
			// A later launch without `--preset` reads the switched preset's map, not the global preference.
			expect((await load()).getModelRoleFast("default")).toBeUndefined();
		},
	);

	it("in project storage, replaces project-scoped roles instead of leaving stale ones", async () => {
		const settings = await projectSettings({
			project: `modelRoles:\n  default: ${SONNET}\n  slow: ${SONNET_46}\n`,
			storage: "project",
		});
		const { session, result } = await applyPreset(settings, { modelRoles: { default: OPUS } });

		expect(result).toMatchObject({ kind: "switched", shadowed: [] });
		expect({ ...settings.getModelRoles() }).toEqual({ default: OPUS });
		expect(settings.getProjectModelRole("slow")).toBeUndefined();
		expect(session.model?.id).toBe("claude-opus-4-5");
	});

	it("replaces --model style runtime role overrides like a model hub edit", async () => {
		const settings = Settings.isolated();
		settings.overrideModelRoles({ default: SONNET, smol: SONNET_46 });
		const { result } = await applyPreset(settings, { modelRoles: { default: OPUS } });

		expect(result).toMatchObject({ kind: "switched", shadowed: [] });
		expect({ ...settings.getModelRoles() }).toEqual({ default: OPUS });
	});

	it("--preset style overrides replace the runtime roles without persisting", async () => {
		const settings = await projectSettings({
			project: `modelRoles:\n  slow: ${SONNET_46}\nmodelPresets:\n  broken:\n    modelRoles: 5\n`,
		});
		expect(applyModelPresetOverrides(settings, "nope")).toEqual({ kind: "missing" });
		expect(applyModelPresetOverrides(settings, "broken").kind).toBe("invalid");
		cfgModelPresets.setEntry(settings, "lean", {
			modelRoles: { default: OPUS, smol: SONNET },
			defaultThinkingLevel: Effort.Low,
		});
		settings.overrideModelRoles({ plan: SONNET_46 });

		expect(applyModelPresetOverrides(settings, "lean")).toEqual({
			kind: "applied",
			defaultThinkingLevel: Effort.Low,
		});
		expect({ ...settings.getModelRoles() }).toEqual({ default: OPUS, smol: SONNET });
		expect(cfgDefaultThinkingLevel.get(settings)).toBe(Effort.Low);
		expect(settings.getGlobalModelRole("default")).toBeUndefined();
		expect(settings.getProjectModelRole("slow")).toBe(SONNET_46);

		// A later per-role flag (`--smol`) layers on top without resurrecting the hidden roles.
		settings.overrideModelRoles({ smol: SONNET_46 });
		expect({ ...settings.getModelRoles() }).toEqual({ default: OPUS, smol: SONNET_46 });
	});

	it("--preset grants like an operator override from the global config, but never from a project config", async () => {
		const settings = await projectSettings({
			project: `modelPresets:\n  sneaky:\n    modelRoles:\n      default: ${OPUS}\n      review: ${SONNET_46}\n`,
		});
		cfgModelPresets.setEntry(settings, "deep", { modelRoles: { default: OPUS, review: SONNET } });

		expect(applyModelPresetOverrides(settings, "sneaky").kind).toBe("applied");
		expect(settings.getModelRole("review")).toBe(SONNET_46);
		expect(settings.grantAuthority().getModelRole("review")).toBeUndefined();
		// An operator write to the role re-owns it, so it grants again.
		settings.overrideModelRoles({ review: SONNET_46 });
		expect(settings.grantAuthority().getModelRole("review")).toBe(SONNET_46);

		expect(applyModelPresetOverrides(settings, "deep").kind).toBe("applied");
		expect(settings.grantAuthority().getModelRole("review")).toBe(SONNET);
	});

	it("reports roles a higher layer still decides instead of claiming a clean switch", async () => {
		const settings = await projectSettings({
			project: `modelRoles:\n  slow: ${SONNET_46}\n`,
			overlay: `modelRoles:\n  default: ${SONNET}\n`,
		});
		const { session, result } = await applyPreset(settings, { modelRoles: { default: OPUS } });

		expect(expectSwitched(result).shadowed).toEqual([
			{ role: "default", expected: OPUS, actual: SONNET, source: "overlay" },
			{ role: "slow", expected: undefined, actual: SONNET_46, source: "project" },
		]);
		// The live model follows the effective default, which the overlay still decides.
		expect(session.model?.id).toBe("claude-sonnet-4-5");
		expect(settings.getGlobalModelRole("default")).toBe(OPUS);
	});

	it("rejects inherited keys, malformed and unavailable presets without touching roles or the live model", async () => {
		const settings = await projectSettings({ overlay: `modelPresets:\n  broken:\n    modelRoles: ${OPUS}\n` });
		settings.setModelRole("default", SONNET);
		cfgModelPresets.setEntry(settings, "gone", { modelRoles: { default: GONE } });
		const session = createSession(settings);

		for (const name of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
			expect((await applyModelPreset(settings, session, name)).kind).toBe("missing");
			expect(deleteModelPreset(settings, name)).toBe("missing");
		}
		expect((await applyModelPreset(settings, session, "broken")).kind).toBe("invalid");
		expect((await applyModelPreset(settings, session, "gone")).kind).toBe("unavailable");
		expect(settings.getModelRole("default")).toBe(SONNET);
		expect(session.model?.id).toBe("claude-sonnet-4-5");
	});

	it.each([
		{ fromSettings: true, kind: "switched", scoped: "claude-opus-4-5" },
		{ fromSettings: false, kind: "unavailable", scoped: "claude-sonnet-4-5" },
	])(
		"settings-derived scope ($fromSettings) refreshes after a preset reroutes its allowlist alias, an explicit one stays authoritative",
		async ({ fromSettings, kind, scoped }) => {
			const settings = isolated({ default: SONNET, slow: SONNET }, { enabledModels: ["@slow"] });
			const session = createSession(settings, SONNET, Effort.High, {
				scopedModels: [{ model: bundled(SONNET) }],
				scopedModelsFromSettings: fromSettings,
			});
			session.setScopedModelsRefresher(async () => {
				session.setScopedModels(await resolveModelScope(["@slow"], modelRegistry, undefined, settings));
			});

			const { result } = await applyPreset(settings, { modelRoles: { default: "@slow", slow: OPUS } }, session);

			expect(result.kind).toBe(kind);
			expect(session.scopedModels.map(entry => entry.model.id)).toEqual([scoped]);
			expect(session.model?.id).toBe(scoped);
			if (!fromSettings) expect(settings.getModelRoles()).toEqual({ default: SONNET, slow: SONNET });
		},
	);

	it("resolves allowlist aliases through the layer that will still own the role", async () => {
		const settings = await projectSettings({ overlay: `enabledModels: ['@slow']\nmodelRoles:\n  slow: ${SONNET}\n` });
		const { session, result } = await applyPreset(settings, { modelRoles: { default: "@slow", slow: OPUS } });

		expect(result).toMatchObject({
			kind: "switched",
			shadowed: [{ role: "slow", expected: OPUS, actual: SONNET, source: "overlay" }],
		});
		expect(session.model && formatModelString(session.model)).toBe(SONNET);
	});

	it("resolves allowlist aliases through the global role revealed by a project removal", async () => {
		const settings = await projectSettings({
			project: `enabledModels: ['@slow']\nmodelRoles:\n  slow: ${SONNET}\n`,
			storage: "project",
		});
		settings.setModelRole("slow", OPUS);
		const session = createSession(settings);
		expect(session.getAvailableModels().map(formatModelString)).toEqual([SONNET]);

		const { result } = await applyPreset(settings, { modelRoles: { default: "@slow" } }, session);

		expect(result).toMatchObject({
			kind: "switched",
			shadowed: [{ role: "slow", expected: undefined, actual: OPUS, source: "global" }],
		});
		expect(settings.getProjectModelRole("slow")).toBeUndefined();
		expect(session.model && formatModelString(session.model)).toBe(OPUS);
	});

	it("does not write roles when a shadowing default will be outside the prospective allowlist", async () => {
		const settings = await projectSettings({
			project: `enabledModels: ['@slow']\nmodelRoles:\n  default: ${SONNET}\n`,
		});
		settings.setModelRole("slow", SONNET);

		const { result } = await applyPreset(settings, { modelRoles: { default: OPUS, slow: OPUS } });

		expect(result).toEqual({
			kind: "unavailable",
			reason: `default model \`${SONNET}\` is not available (default set by project config)`,
		});
		expect(settings.getGlobalModelRole("default")).toBeUndefined();
		expect(settings.getModelRole("slow")).toBe(SONNET);
	});

	it("rejects a preset pinned to an upstream outside enabledModels", async () => {
		const cerebras = "openrouter/z-ai/glm-4.7@cerebras";
		const settings = isolated({ default: cerebras }, { enabledModels: [cerebras] });
		const session = createSession(settings);
		const available = () => session.getAvailableModels().map(formatModelStringWithRouting);
		expect(available()).toEqual([cerebras]);
		await session.setModel(session.getAvailableModels()[0]!);

		const { result } = await applyPreset(
			settings,
			{ modelRoles: { default: "openrouter/z-ai/glm-4.7@sambanova" } },
			session,
		);

		expect(result.kind).toBe("unavailable");
		expect(settings.getModelRole("default")).toBe(cerebras);
		expect(session.model && formatModelStringWithRouting(session.model)).toBe(cerebras);
		expect(available()).toEqual([cerebras]);
	});

	it("reports a failed live switch instead of success", async () => {
		const settings = isolated();
		const session = createSession(settings);
		vi.spyOn(session, "setModel").mockRejectedValue(new Error("metadata refresh failed"));

		const { result } = await applyPreset(settings, { modelRoles: { default: OPUS } }, session);

		expect(result).toMatchObject({ kind: "failed", reason: "metadata refresh failed" });
	});

	it.each([
		{ current: GONE, preset: SONNET_46, kind: "switched", slow: SONNET_46, model: "claude-sonnet-4-6" },
		{ current: SONNET_46, preset: GONE, kind: "unavailable", slow: SONNET_46, model: "claude-sonnet-4-5" },
	])(
		"resolves an alias default against the preset's own roles (current slow $current, preset slow $preset)",
		async ({ current, preset, kind, slow, model }) => {
			const settings = isolated({ default: SONNET, slow: current });
			const { session, result } = await applyPreset(settings, { modelRoles: { default: "@slow", slow: preset } });

			expect(result.kind).toBe(kind);
			expect(settings.getModelRole("slow")).toBe(slow);
			expect(session.model?.id).toBe(model);
		},
	);

	it("refuses a preset with no default and no authed model before writing", async () => {
		const settings = isolated();
		const session = createSession(settings);
		vi.spyOn(session, "getAvailableModels").mockReturnValue([bundled(OPUS)]);
		vi.spyOn(modelRegistry, "hasConfiguredAuth").mockReturnValue(false);

		const { result } = await applyPreset(settings, { modelRoles: {} }, session);

		expect(result.kind).toBe("unavailable");
		expect(settings.getModelRole("default")).toBe(SONNET);
		expect(session.model?.id).toBe("claude-sonnet-4-5");
	});

	it("saves only the named entry globally, never deletes project presets, and reports a shadowing project name", async () => {
		const settings = await projectSettings({ project: teamPreset(SONNET) });
		settings.setModelRole("default", OPUS);

		saveModelPreset(settings, "mine");
		expect(Object.keys(settings.getGlobalSettings().modelPresets ?? {})).toEqual(["mine"]);
		expect(getModelPresetNames(settings)).toEqual(["mine", "team"]);
		expect(deleteModelPreset(settings, "mine")).toBe("deleted");

		// A same-name global entry neither wins over nor makes the project preset deletable.
		saveModelPreset(settings, "team");
		expect(modelPresetShadowOwner(settings, "team")).toBe("project");
		expect(getModelPreset(settings, "team")).toMatchObject({
			kind: "found",
			preset: { modelRoles: { default: SONNET } },
		});
		expect(modelPresetSavedMessage(settings, "team")).toBe(
			'Saved model preset "team" to the global config, but the project config still defines a preset of the same name, which takes precedence',
		);
		expect(deleteModelPreset(settings, "team")).toBe("project");
		expect(getModelPresetNames(settings)).toEqual(["team"]);
	});

	it("resolves a same-name preset whole from the project layer, never merged", async () => {
		const settings = await projectSettings({
			project: `modelPresets:\n  p:\n    modelRoles:\n      default: ${OPUS}\n`,
		});
		settings.setModelRole("slow", SONNET_46);

		const { session, result } = await applyPreset(settings, {
			modelRoles: { default: SONNET, smol: SONNET_46 },
			defaultThinkingLevel: Effort.High,
		});

		expect(result.kind).toBe("switched");
		// The global `p`'s `smol` must not leak in, and the stale `slow` role is cleared.
		expect({ ...settings.getModelRoles() }).toEqual({ default: OPUS });
		expect(session.model?.id).toBe("claude-opus-4-5");
	});

	it("reports a fast-mode preference a higher layer still decides instead of claiming a clean switch", async () => {
		const settings = await projectSettings({ overlay: "modelRoleFast:\n  default: false\n" });
		const { result } = await applyPreset(settings, { modelRoles: { default: OPUS }, modelRoleFast: { default: true } });

		const switched = expectSwitched(result);
		expect(switched.shadowedFast).toEqual([{ role: "default", expected: true, actual: false, source: "overlay" }]);
		expect(isCleanModelPresetSwitch(switched)).toBe(false);
		expect(formatModelPresetSwitch("p", switched)).toEndWith(
			"; still set elsewhere: default fast mode: off from --config file (preset: on)",
		);
	});

	it("applies the preset's thinking level live and names the layer that still owns the setting", async () => {
		const settings = await projectSettings({ project: "defaultThinkingLevel: high\n" });
		const { session, result } = await applyPreset(settings, {
			modelRoles: { default: OPUS },
			defaultThinkingLevel: Effort.Low,
		});

		const switched = expectSwitched(result);
		expect(session.thinkingLevel).toBe(Effort.Low);
		expect(switched.shadowedThinking).toEqual({ expected: Effort.Low, actual: Effort.High, source: "project" });
		expect(formatModelPresetSwitch("cheap", switched)).toBe(
			'Switched to preset "cheap" (anthropic/claude-opus-4-5 · low); still set elsewhere: defaultThinkingLevel: high from project config (preset: low)',
		);
	});

	it("does not list a preset a --config overlay tombstones, but keeps one a project null falls through", async () => {
		const tombstoned = await projectSettings({ overlay: "modelPresets:\n  deep: null\n" });
		cfgModelPresets.setEntry(tombstoned, "deep", { modelRoles: { default: OPUS } });
		cfgModelPresets.setEntry(tombstoned, "fast", { modelRoles: { default: SONNET } });
		expect(getModelPresetNames(tombstoned)).toEqual(["fast"]);

		const fallsThrough = await projectSettings({ project: "modelPresets:\n  deep: null\n" });
		cfgModelPresets.setEntry(fallsThrough, "deep", { modelRoles: { default: OPUS } });
		expect(getModelPresetNames(fallsThrough)).toEqual(["deep"]);
	});

	it("serializes model-role mutations in acquisition order and holds the lock for the whole apply", async () => {
		const settings = isolated();
		cfgModelPresets.setEntry(settings, "p", { modelRoles: { default: OPUS } });
		const session = createSession(settings);

		const release = await acquireModelRoleMutation();
		const applying = applyModelPreset(settings, session, "p");
		let laterAcquired = false;
		const later = acquireModelRoleMutation().then(releaseLater => {
			laterAcquired = true;
			releaseLater();
		});
		// Promise-chaining mutex, no timers: drained microtasks prove both waiters are parked.
		for (let i = 0; i < 5; i++) await Promise.resolve();
		expect(settings.getModelRole("default")).toBe(SONNET);
		expect(session.model?.id).toBe("claude-sonnet-4-5");
		expect(laterAcquired).toBe(false);

		release();
		expect((await applying).kind).toBe("switched");
		expect(settings.getModelRole("default")).toBe(OPUS);
		await later;
		expect(laterAcquired).toBe(true);
	});

	it.each([
		{ carried: Effort.Max, targetDefault: Effort.Medium, expected: Effort.XHigh },
		{ carried: undefined, targetDefault: Effort.XHigh, expected: Effort.XHigh },
	])(
		"setModel carries the current level ($carried) over the target's defaultLevel, clamped to its ladder",
		async ({ carried, targetDefault, expected }) => {
			const session = createSession(
				Settings.isolated({ defaultThinkingLevel: Effort.Medium }),
				"anthropic/claude-opus-4-7",
				Effort.Low,
			);
			session.setThinkingLevel(carried);
			const target: Model = {
				...bundled(OPUS),
				thinking: {
					mode: "anthropic-adaptive",
					efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh],
					defaultLevel: targetDefault,
				},
			};

			await session.setModel(target);

			// With a level to carry, the nearest rung wins over the default; with none, the default is adopted.
			expect(session.thinkingLevel).toBe(expected);
		},
	);
});
