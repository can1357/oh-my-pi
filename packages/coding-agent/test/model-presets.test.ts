import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	acquireModelRoleMutation,
	applyModelPreset,
	defaultSessionModelPreset,
	deleteModelPreset,
	editSessionModelRole,
	editSessionModelRoleFast,
	findActiveModelPreset,
	formatModelPresetSwitch,
	getModelPreset,
	getModelPresetNames,
	modelPresetSaveOutcome,
	modelPresetShadowOwner,
	saveModelPreset,
	saveSessionModelPreset,
	startupSessionModelPreset,
} from "@oh-my-pi/pi-coding-agent/config/model-presets";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import {
	formatModelString,
	formatModelStringWithRouting,
	resolveModelScope,
} from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import {
	cfgModelPreset,
	cfgModelPresets,
	cfgModelRoles,
	type ModelPreset,
	type SessionModelPreset,
} from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CfgProtocolHandler, setCfgApprovalHost } from "@oh-my-pi/pi-coding-agent/internal-urls/cfg-protocol";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import type { InternalWriteResult } from "@oh-my-pi/pi-coding-agent/internal-urls/types";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgDefaultThinkingLevel } from "@oh-my-pi/pi-coding-agent/session/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMessage, sonnet, stubTool, useSessionHarness } from "./helpers/agent-session-9";
import { bareSessionOptions } from "./helpers/sdk-bare-session";
import { useSettingsSandbox, writeYaml } from "./helpers/tcodingagen35-settings";

const SONNET = "anthropic/claude-sonnet-4-5";
const SONNET_46 = "anthropic/claude-sonnet-4-6";
const OPUS = "anthropic/claude-opus-4-5";
const GONE = "nosuch/gone-model";
const teamPreset = (model: string) => `modelPresets:\n  team:\n    modelRoles:\n      default: ${model}\n`;

/** An approved `cfg://` write by a main-agent session on `settings`, which also persist `/save` writes. */
function cfgWrite(url: string, content: string, settings: Settings): Promise<InternalWriteResult> {
	setCfgApprovalHost({ approve: async () => "once", applied: () => {}, persistentSettings: settings });
	const session = { settings, hasUI: true, settingsApproval: true, taskDepth: 0 } as unknown as ToolSession;
	return new CfgProtocolHandler().write(parseInternalUrl(url), content, { session });
}

const textOf = (result: InternalWriteResult) => (result.content[0]?.type === "text" ? result.content[0].text : "");

function bundled(selector: string) {
	const [, id] = selector.split("/");
	const model = getBundledModel("anthropic", id!);
	if (!model) throw new Error(`missing bundled model ${selector}`);
	return model;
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
		setCfgApprovalHost(null);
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
		sessionManager = SessionManager.inMemory(),
	) {
		const agent = new Agent({
			initialState: { model: bundled(initialModel), systemPrompt: ["Test"], tools: [], messages: [], thinkingLevel },
		});
		const session = new AgentSession({
			agent,
			sessionManager,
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

	it.each(["global", "session"] as const)(
		"switching in %s storage applies the preset live without overwriting configured roles or effort",
		async storage => {
			const settings = isolated({ default: OPUS, plan: SONNET_46 }, { modelRoleStorage: storage });
			cfgDefaultThinkingLevel.set(settings, Effort.Low);
			saveModelPreset(settings, "p");

			settings.setModelRole("default", SONNET);
			settings.setModelRole("plan", undefined);
			settings.setModelRole("smol", SONNET_46);
			cfgDefaultThinkingLevel.set(settings, Effort.High);
			const { session, result } = await applyPreset(settings);

			expect(result.kind).toBe("switched");
			// `smol` is a role the preset leaves out: config still decides it.
			expect({ ...settings.getModelRoles() }).toEqual({ default: OPUS, plan: SONNET_46, smol: SONNET_46 });
			expect(session.model?.id).toBe("claude-opus-4-5");
			// setModel alone keeps the previous `high`; the preset's `low` must win.
			expect(session.thinkingLevel).toBe(Effort.Low);
			expect(cfgDefaultThinkingLevel.get(settings)).toBe(Effort.Low);
			expect(session.sessionManager.getModelPreset()).toEqual({ preset: "p" });
			expect(cfgModelPreset.get(settings)).toBe(storage === "global" ? "p" : undefined);
			expect(settings.getGlobalModelRole("default")).toBe(SONNET);
			expect(settings.getGlobalModelRole("smol")).toBe(SONNET_46);
			expect(settings.getGlobalSettings().defaultThinkingLevel).toBe(Effort.High);
		},
	);

	it("a session follows edits to its preset under its own role edits; saving writes them back, a cleared role as null", async () => {
		const settings = isolated({ default: SONNET, task: SONNET_46 });
		const { session } = await applyPreset(settings, { modelRoles: { default: OPUS, smol: SONNET } });
		cfgModelPresets.setEntry(settings, "p", { modelRoles: { default: OPUS, smol: SONNET_46 } });
		expect({ ...settings.getModelRoles() }).toEqual({ default: OPUS, smol: SONNET_46, task: SONNET_46 });
		expect(findActiveModelPreset(settings)).toBe("p");

		// Clearing `task` unsets it for this session even though config assigns it; preset edits still reach `default`.
		editSessionModelRole(settings, session, "task", undefined);
		cfgModelPresets.setEntry(settings, "p", { modelRoles: { default: SONNET_46, smol: SONNET_46 } });
		expect({ ...settings.getModelRoles() }).toEqual({ default: SONNET_46, smol: SONNET_46 });
		expect(findActiveModelPreset(settings)).toBeUndefined();

		expect(saveSessionModelPreset(settings, session, "p").shadowed).toBe(false);
		expect(getModelPreset(settings, "p")).toMatchObject({
			kind: "found",
			preset: { modelRoles: { default: SONNET_46, smol: SONNET_46, task: null } },
		});
		expect({ ...settings.getModelRoles() }).toEqual({ default: SONNET_46, smol: SONNET_46 });
		expect(findActiveModelPreset(settings)).toBe("p");
		expect(session.sessionManager.getModelPreset()).toEqual({ preset: "p" });
	});

	it("a session preset sits over project and global config and under the --config overlay and launch flags", async () => {
		const settings = await projectSettings({
			project: `modelRoles:\n  slow: ${SONNET_46}\n  smol: ${SONNET_46}\ndefaultThinkingLevel: high\nmodelPresets:\n  team:\n    modelRoles:\n      default: ${OPUS}\n      smol: null\n      review: ${SONNET_46}\n    defaultThinkingLevel: med\n`,
			overlay: `modelRoles:\n  default: ${SONNET}\n`,
		});
		settings.setSessionModelPreset({ preset: "team" });
		expect({ ...settings.getModelRoles() }).toEqual({ default: SONNET, review: SONNET_46, slow: SONNET_46 });
		// The preset's `med` alias applies as the level it names.
		expect(cfgDefaultThinkingLevel.get(settings)).toBe(Effort.Medium);
		settings.overrideModelRoles({ review: SONNET });
		expect(settings.getModelRole("review")).toBe(SONNET);
	});

	it("roles of a project-defined preset route but never grant, even after a role edit on it; a global preset's grant", async () => {
		const settings = await projectSettings({
			project: `modelPresets:\n  team:\n    modelRoles:\n      default: ${OPUS}\n      review: ${SONNET_46}\n`,
		});
		const session = createSession(settings);
		settings.setSessionModelPreset({ preset: "team" });
		expect(settings.getModelRole("review")).toBe(SONNET_46);
		expect(settings.grantAuthority().getModelRole("review")).toBeUndefined();

		// An overlay of these settings (an SDK host session's) finds the preset through its parent, still without granting.
		const overlay = settings.overlay();
		overlay.setSessionModelPreset({ preset: "team" });
		expect(overlay.getModelRole("review")).toBe(SONNET_46);
		expect(overlay.grantAuthority().getModelRole("review")).toBeUndefined();

		editSessionModelRole(settings, session, "smol", SONNET);
		expect(settings.getModelRole("review")).toBe(SONNET_46);
		expect(settings.grantAuthority().getModelRole("review")).toBeUndefined();
		expect(settings.grantAuthority().getModelRole("smol")).toBe(SONNET);

		cfgModelPresets.setEntry(settings, "deep", { modelRoles: { default: OPUS, review: SONNET_46 } });
		settings.setSessionModelPreset({ preset: "deep" });
		expect(settings.grantAuthority().getModelRole("review")).toBe(SONNET_46);
	});

	it("an approved session-only cfg:// role patch grants only the role it names, not a project preset's others", async () => {
		const settings = await projectSettings({
			project: `modelPresets:\n  team:\n    modelRoles:\n      default: ${OPUS}\n      review: ${SONNET_46}\n`,
		});
		settings.setSessionModelPreset({ preset: "team" });

		await cfgWrite("cfg://modelRoles", `{"smol":"${SONNET}"}`, settings);

		expect(settings.getModelRole("review")).toBe(SONNET_46);
		expect(settings.grantAuthority().getModelRole("review")).toBeUndefined();
		expect(settings.grantAuthority().getModelRole("smol")).toBe(SONNET);
		// The patch pinned no preset role: switching presets still takes the new preset's default.
		cfgModelPresets.setEntry(settings, "deep", { modelRoles: { default: SONNET_46 } });
		settings.setSessionModelPreset({ preset: "deep" });
		expect(settings.getModelRole("default")).toBe(SONNET_46);
	});

	it("a cfg:// save the session preset decides reports an unsaved preset edit, not a global config save", async () => {
		const settings = isolated();
		cfgModelPresets.setEntry(settings, "p", { modelRoles: { default: OPUS }, defaultThinkingLevel: Effort.Low });
		settings.setSessionModelPreset({ preset: "p" });

		const level = await cfgWrite("cfg://defaultThinkingLevel/save", '"high"', settings);
		expect(level.details?.cfg?.presetEdit).toBe("p");
		expect(textOf(level)).toContain("unsaved edit of the session's model preset `p`");
		expect(textOf(level)).not.toContain("to the global config (was");
		expect(cfgDefaultThinkingLevel.get(settings)).toBe(Effort.High);
		expect(settings.getGlobalSettings().defaultThinkingLevel).toBeUndefined();

		// A patch naming a preset role and another saves the other and reports the preset's.
		const roles = await cfgWrite(
			"cfg://modelRoles/save",
			`{"default":"${SONNET_46}","plan":"${SONNET_46}"}`,
			settings,
		);
		expect(textOf(roles)).toContain("Saved `modelRoles` entries");
		expect(textOf(roles)).toContain("Except default:");
		expect(settings.getGlobalSettings().modelRoles).toEqual({ default: SONNET, plan: SONNET_46 });
		expect(settings.getModelRole("default")).toBe(SONNET_46);
	});

	it("an overlay on its own preset leaves out the roles of the parent session's preset", () => {
		const settings = isolated();
		cfgModelPresets.setEntry(settings, "p", { modelRoles: { default: OPUS, smol: SONNET_46 } });
		settings.setSessionModelPreset({ preset: "p" });
		const overlay = settings.overlay({ modelPresets: { p: { modelRoles: { default: SONNET_46 } } } });
		// Unbound, the overlay follows the parent session's preset.
		expect(overlay.getModelRole("smol")).toBe(SONNET_46);

		overlay.setSessionModelPreset({ preset: "p" });
		expect(overlay.getModelRole("default")).toBe(SONNET_46);
		expect(overlay.getModelRole("smol")).toBeUndefined();
		expect(overlay.grantAuthority().getModelRole("smol")).toBeUndefined();

		// Previewing a clear shows what clearing does: the overlay follows the parent session's preset again.
		const preview = overlay.previewSessionModelPreset(undefined);
		overlay.setSessionModelPreset(undefined);
		expect(preview.getModelRole("smol")).toBe(SONNET_46);
		expect({ ...preview.getModelRoles() }).toEqual({ ...overlay.getModelRoles() });
	});

	it("editing or deleting the session's preset reaches role listeners", async () => {
		const settings = isolated();
		cfgModelPresets.setEntry(settings, "p", { modelRoles: { default: OPUS } });
		settings.setSessionModelPreset({ preset: "p" });
		const seen: (string | undefined)[] = [];
		cfgModelRoles.listen(settings, roles => {
			seen.push(roles.default);
		});

		// `listen` coalesces per microtask: one awaited tick delivers each change.
		cfgModelPresets.setEntry(settings, "p", { modelRoles: { default: SONNET_46 } });
		await Promise.resolve();
		expect(deleteModelPreset(settings, "p")).toBe("deleted");
		await Promise.resolve();
		expect(seen).toEqual([SONNET_46, SONNET]);
	});

	it("a role edit on a preset session replaces that role's launch-flag override and keeps the others", async () => {
		const settings = isolated();
		cfgModelPresets.setEntry(settings, "p", { modelRoles: { default: OPUS } });
		const session = createSession(settings);
		settings.setSessionModelPreset({ preset: "p" });
		settings.overrideModelRoles({ smol: SONNET_46, slow: SONNET_46 });

		editSessionModelRole(settings, session, "smol", SONNET);
		editSessionModelRole(settings, session, "slow", undefined);
		settings.overrideModelRoles({ plan: SONNET_46 });

		expect({ ...settings.getModelRoles() }).toEqual({ default: OPUS, smol: SONNET, plan: SONNET_46 });
	});

	it("a rewind keeps the live preset and records it where the branch continues", async () => {
		const settings = isolated();
		cfgModelPresets.setEntry(settings, "a", { modelRoles: { default: OPUS } });
		cfgModelPresets.setEntry(settings, "b", { modelRoles: { default: SONNET_46 } });
		const session = createSession(settings);
		session.setModelPreset({ preset: "a" });
		const first = session.sessionManager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
		session.setModelPreset({ preset: "b" });
		session.sessionManager.appendMessage({ role: "user", content: "second", timestamp: Date.now() });

		expect((await session.navigateTree(first)).cancelled).toBe(false);

		expect(settings.getModelRole("default")).toBe(SONNET_46);
		expect(session.sessionManager.getModelPreset()).toEqual({ preset: "b" });
	});

	describe("a tool replay retry", () => {
		const harness = useSessionHarness();

		it("records the live preset where the replayed branch continues", async () => {
			const model = sonnet();
			const settings = isolated();
			cfgModelPresets.setEntry(settings, "a", { modelRoles: { default: OPUS } });
			cfgModelPresets.setEntry(settings, "b", { modelRoles: { default: SONNET_46 } });
			const sessionManager = SessionManager.inMemory(harness.dir.path());
			const { session } = harness.create({ sessionManager, settings, tools: [stubTool("probe")] });
			session.setModelPreset({ preset: "a" });
			// A fully failed tool batch whose follow-up model call failed: `/retry` replays the batch.
			sessionManager.appendMessage({ role: "user", content: "run", timestamp: Date.now() });
			sessionManager.appendMessage(
				assistantMessage(model, [{ type: "toolCall", id: "c1", name: "probe", arguments: {} }]),
			);
			sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: "c1",
				toolName: "probe",
				content: [{ type: "text", text: "boom" }],
				isError: true,
				timestamp: Date.now(),
			});
			sessionManager.appendMessage(assistantMessage(model, [], { stopReason: "error", errorMessage: "overloaded" }));
			session.agent.replaceMessages(sessionManager.buildSessionContext().messages);
			session.setModelPreset({ preset: "b" });

			expect(await session.retry()).toBe(true);
			await session.waitForIdle();

			expect(settings.getModelRole("default")).toBe(SONNET_46);
			expect(sessionManager.getModelPreset()).toEqual({ preset: "b" });
		});
	});

	it("worker mirrors and cwd clones of the settings keep the session's preset roles", async () => {
		const settings = isolated();
		cfgModelPresets.setEntry(settings, "p", { modelRoles: { default: OPUS } });
		settings.setSessionModelPreset({ preset: "p" });
		const mirror = Settings.mirror(
			{
				write: () => settings.mirrorState(),
				refresh: async () => settings.mirrorState(),
				cloneForCwd: cwd => settings.cloneForCwd(cwd),
			},
			settings.mirrorState(),
		);
		expect(mirror.getModelRole("default")).toBe(OPUS);
		expect((await settings.cloneForCwd(process.cwd())).getModelRole("default")).toBe(OPUS);
	});

	it("resuming restores the recorded preset or the configured startup preset, not the previous session's", async () => {
		const dir = TempDir.createSync("pi-model-presets-resume-");
		tempDirs.push(dir);
		const sessionDir = path.join(dir.path(), "sessions");
		const writeSession = async (preset?: SessionModelPreset) => {
			const manager = SessionManager.create(dir.path(), sessionDir);
			if (preset) manager.appendModelPreset(preset);
			manager.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
			await manager.ensureOnDisk();
			const file = manager.getSessionFile();
			if (!file) throw new Error("Expected a session file");
			await manager.close();
			return file;
		};
		const opusFile = await writeSession({ preset: "opus" });
		const legacyFile = await writeSession();
		const settings = isolated(undefined, { modelRoleStorage: "session" });
		cfgModelPresets.setEntry(settings, "opus", { modelRoles: { default: OPUS } });
		cfgModelPresets.setEntry(settings, "other", { modelRoles: { default: SONNET_46 } });
		cfgModelPreset.set(settings, "other");
		const session = createSession(
			settings,
			SONNET,
			Effort.High,
			undefined,
			SessionManager.create(dir.path(), sessionDir),
		);
		expect((await applyModelPreset(settings, session, "other")).kind).toBe("switched");

		expect(await session.switchSession(opusFile)).toBe(true);
		expect({ ...settings.getModelRoles() }).toEqual({ default: OPUS });
		expect(await session.switchSession(legacyFile)).toBe(true);
		expect({ ...settings.getModelRoles() }).toEqual({ default: SONNET_46 });
		expect(session.sessionManager.getModelPreset()).toEqual({ preset: "other" });
	});

	it("with global storage, a resume of a session recorded before presets keeps the live preset but not role edits made on none", async () => {
		const dir = TempDir.createSync("pi-model-presets-global-resume-");
		tempDirs.push(dir);
		const sessionDir = path.join(dir.path(), "sessions");
		const writeSession = async () => {
			const manager = SessionManager.create(dir.path(), sessionDir);
			manager.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
			await manager.ensureOnDisk();
			const file = manager.getSessionFile();
			if (!file) throw new Error("Expected a session file");
			await manager.close();
			return file;
		};
		const legacyFile = await writeSession();
		const otherLegacyFile = await writeSession();
		const settings = isolated({ default: SONNET, smol: SONNET });
		cfgModelPresets.setEntry(settings, "opus", { modelRoles: { default: OPUS } });
		const session = createSession(
			settings,
			SONNET,
			Effort.High,
			undefined,
			SessionManager.create(dir.path(), sessionDir),
		);
		expect((await applyModelPreset(settings, session, "opus")).kind).toBe("switched");

		expect(await session.switchSession(legacyFile)).toBe(true);
		expect(settings.getModelRole("default")).toBe(OPUS);
		expect(session.sessionManager.getModelPreset()).toEqual({ preset: "opus" });

		// Edits made on no preset (session storage, since switched off) never ride into another transcript.
		session.setModelPreset({ roles: { smol: SONNET_46 } });
		expect(settings.getModelRole("smol")).toBe(SONNET_46);
		expect(await session.switchSession(otherLegacyFile)).toBe(true);
		expect(settings.sessionModelPreset).toBeUndefined();
		expect(settings.getModelRole("smol")).toBe(SONNET);
	});

	it("with session storage, role edits on no preset stay with their transcript and /new starts from the launch flags", async () => {
		const dir = TempDir.createSync("pi-model-presets-session-edits-");
		tempDirs.push(dir);
		const settings = isolated({ default: SONNET }, { modelRoleStorage: "session" });
		cfgModelPresets.setEntry(settings, "p", { modelRoles: { default: SONNET_46, smol: SONNET } });
		// `--model` and `--smol` as main.ts applies them.
		settings.overrideModelRoles({ default: OPUS, smol: SONNET_46 });
		const sessionManager = SessionManager.create(dir.path(), path.join(dir.path(), "sessions"));
		const session = createSession(settings, OPUS, Effort.High, undefined, sessionManager);

		// The edits replace the launch flag for this transcript and are recorded in it, not in config.
		editSessionModelRole(settings, session, "smol", OPUS);
		editSessionModelRole(settings, session, "slow", OPUS);
		expect(settings.getModelRole("smol")).toBe(OPUS);
		expect(sessionManager.getModelPreset()).toEqual({ roles: { smol: OPUS, slow: OPUS } });
		sessionManager.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
		await sessionManager.ensureOnDisk();
		const edited = sessionManager.getSessionFile();
		if (!edited) throw new Error("Expected a session file");

		expect(await session.newSession()).toBe(true);
		expect(settings.getModelRole("smol")).toBe(SONNET_46);
		expect(settings.getModelRole("slow")).toBeUndefined();

		// A preset switch drops the launch flags for its transcript only: /new brings `--model` back.
		expect((await applyModelPreset(settings, session, "p")).kind).toBe("switched");
		expect(session.model?.id).toBe("claude-sonnet-4-6");
		expect(settings.getModelRole("smol")).toBe(SONNET);
		expect(await session.newSession()).toBe(true);
		expect(settings.sessionModelPreset).toBeUndefined();
		expect({ ...settings.getModelRoles() }).toEqual({ default: OPUS, smol: SONNET_46 });
		expect(session.model?.id).toBe("claude-opus-4-5");

		// Resuming the edited transcript brings its edits back; this run's launch flags still win, as at startup.
		expect(await session.switchSession(edited)).toBe(true);
		expect(settings.getModelRole("slow")).toBe(OPUS);
		expect(settings.getModelRole("smol")).toBe(SONNET_46);
		expect(settings.getGlobalModelRole("slow")).toBeUndefined();
		expect(cfgModelPreset.get(settings)).toBeUndefined();
	});

	it("a started session takes --preset, else the preset it recorded, else the configured default, and its effort", async () => {
		const dir = TempDir.createSync("pi-model-presets-start-");
		tempDirs.push(dir);
		const settings = isolated();
		cfgModelPresets.setEntry(settings, "opus", { modelRoles: { default: OPUS } });
		cfgModelPresets.setEntry(settings, "other", {
			modelRoles: { default: SONNET_46 },
			defaultThinkingLevel: Effort.Low,
		});
		cfgModelPreset.set(settings, "other");
		// The model's own default effort, which a fresh session's preset effort outranks.
		const model: Model = {
			...bundled(SONNET),
			thinking: { ...bundled(SONNET).thinking!, defaultLevel: Effort.Medium },
		};
		const start = async (resumedPreset?: string, modelPreset?: string) => {
			const sessionManager = SessionManager.inMemory(dir.path());
			if (resumedPreset) {
				sessionManager.appendModelPreset({ preset: resumedPreset });
				sessionManager.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
			}
			const { session } = await createAgentSession({
				...bareSessionOptions(),
				cwd: dir.path(),
				agentDir: dir.join("agent"),
				sessionManager,
				authStorage,
				modelRegistry,
				settings,
				model,
				modelPreset,
			});
			sessions.push(session);
			return {
				role: settings.getModelRole("default"),
				recorded: sessionManager.getModelPreset()?.preset,
				thinking: session.thinkingLevel,
			};
		};

		expect(await start()).toEqual({ role: SONNET_46, recorded: "other", thinking: Effort.Low });
		expect(await start("opus")).toEqual({ role: OPUS, recorded: "opus", thinking: Effort.Medium });
		expect(await start("opus", "other")).toMatchObject({ role: SONNET_46, recorded: "other" });

		// A runtime override above the preset still decides the effort.
		cfgDefaultThinkingLevel.override(settings, Effort.High);
		expect(await start()).toMatchObject({ role: SONNET_46, thinking: Effort.High });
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

	it("layers a preset's fast-mode preferences over config for the session alone", async () => {
		const settings = isolated();
		settings.setModelRoleFast("smol", true);
		const { session, result } = await applyPreset(settings, {
			modelRoles: { default: OPUS },
			modelRoleFast: { default: true, smol: null },
		});

		expect(result.kind).toBe("switched");
		expect(settings.getModelRolesFast()).toEqual({ default: true });
		// A role-driven switch: the `default` role's preference applies to the live model.
		expect(session.serviceTierByFamily.anthropic).toBe("priority");
		// Config keeps its own preferences; a session on no preset reads them again.
		expect(settings.getGlobalModelRoleFast("smol")).toBe(true);
		expect(settings.getGlobalModelRoleFast("default")).toBeUndefined();
		settings.setSessionModelPreset(undefined);
		expect(settings.getModelRolesFast()).toEqual({ smol: true });
	});

	it("keeps a fast-mode edit to the session's preset until it is saved back", async () => {
		const settings = isolated();
		const { session } = await applyPreset(settings, {
			modelRoles: { default: OPUS },
			modelRoleFast: { default: true },
		});
		expect(findActiveModelPreset(settings)).toBe("p");

		// A config write of a preference the preset decides becomes the session's edit.
		settings.setModelRoleFast("default", false);
		expect(settings.getModelRoleFast("default")).toBe(false);
		expect(settings.getGlobalModelRoleFast("default")).toBeUndefined();
		expect(settings.sessionModelPreset).toEqual({ preset: "p", roleFast: { default: false } });
		expect(findActiveModelPreset(settings)).toBeUndefined();

		editSessionModelRoleFast(settings, session, "smol", true);
		saveSessionModelPreset(settings, session, "p");
		const saved = getModelPreset(settings, "p");
		expect(saved.kind === "found" && saved.preset.modelRoleFast).toEqual({ default: false, smol: true });
		expect(settings.sessionModelPreset).toEqual({ preset: "p" });
		expect(settings.getModelRolesFast()).toEqual({ default: false, smol: true });
	});

	it("rejects a preset whose fast-mode preference is not a boolean", () => {
		const settings = Settings.isolated();
		cfgModelPresets.setEntry(settings, "p", {
			modelRoles: { default: OPUS },
			modelRoleFast: { default: "yes" },
		} as unknown as ModelPreset);
		expect(getModelPreset(settings, "p")).toEqual({
			kind: "invalid",
			reason: "role `default` fast mode is not a boolean",
		});
	});

	it("replaces --model style runtime role overrides like a model hub edit", async () => {
		const settings = Settings.isolated();
		settings.overrideModelRoles({ default: SONNET, smol: SONNET_46 });
		const { result } = await applyPreset(settings, { modelRoles: { default: OPUS } });

		expect(result.kind).toBe("switched");
		expect({ ...settings.getModelRoles() }).toEqual({ default: OPUS });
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

	it("resolves allowlist aliases through the preset's roles, not the layers it overrides", async () => {
		const settings = await projectSettings({ project: `enabledModels: ['@slow']\nmodelRoles:\n  slow: ${SONNET}\n` });
		const { session, result } = await applyPreset(settings, { modelRoles: { default: "@slow", slow: OPUS } });

		expect(result.kind).toBe("switched");
		expect(session.model && formatModelString(session.model)).toBe(OPUS);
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
		expect(modelPresetSaveOutcome(settings, "team")).toMatchObject({
			shadowed: true,
			message: expect.stringContaining("project config"),
		});
		expect(deleteModelPreset(settings, "team")).toBe("project");
		expect(getModelPresetNames(settings)).toEqual(["team"]);
	});

	it("saving over a preset a project config shadows keeps the session's role edits", async () => {
		const settings = await projectSettings({ project: teamPreset(SONNET) });
		const session = createSession(settings);
		settings.setSessionModelPreset({ preset: "team" });
		editSessionModelRole(settings, session, "default", OPUS);

		expect(saveSessionModelPreset(settings, session, "team").shadowed).toBe(true);
		expect(settings.getModelRole("default")).toBe(OPUS);
		expect(session.sessionManager.getModelPreset()).toEqual({ preset: "team", roles: { default: OPUS } });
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
		// The global `p`'s `smol` must not leak in; `slow`, which neither sets, still comes from config.
		expect({ ...settings.getModelRoles() }).toEqual({ default: OPUS, slow: SONNET_46 });
		expect(session.model?.id).toBe("claude-opus-4-5");
	});

	it("leaves a fast-mode preference a --config file sets above the preset", async () => {
		const settings = await projectSettings({ overlay: "modelRoleFast:\n  default: false\n" });
		const { result } = await applyPreset(settings, {
			modelRoles: { default: OPUS },
			modelRoleFast: { default: true },
		});

		expect(result.kind).toBe("switched");
		expect(settings.getModelRoleFast("default")).toBe(false);
		expect(settings.getModelRoleFastProvenance("default")).toBe("overlay");
	});

	it("names a fast-mode preference a --config file still decides after a switch", async () => {
		const settings = await projectSettings({ overlay: "modelRoleFast:\n  default: false\n" });
		const { result } = await applyPreset(settings, {
			modelRoles: { default: OPUS },
			modelRoleFast: { default: true, smol: true },
		});

		expect(result).toMatchObject({
			kind: "switched",
			shadowedFast: [{ role: "default", expected: true, actual: false, source: "overlay" }],
		});
		expect(formatModelPresetSwitch("p", result)).toContain("default fast mode: off from --config file (preset: on)");
	});

	it("applies the preset's thinking level live over a project config's level", async () => {
		const settings = await projectSettings({ project: "defaultThinkingLevel: high\n" });
		const { session, result } = await applyPreset(settings, {
			modelRoles: { default: OPUS },
			defaultThinkingLevel: Effort.Low,
		});

		expect(session.thinkingLevel).toBe(Effort.Low);
		expect(cfgDefaultThinkingLevel.get(settings)).toBe(Effort.Low);
		expect(formatModelPresetSwitch("cheap", result)).toBe(
			'Switched to preset "cheap" (anthropic/claude-opus-4-5 · low)',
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

	describe("across omp instances sharing one config", () => {
		const box = useSettingsSandbox();

		it("another instance's switch changes the preset new sessions start on, not a running session's roles", async () => {
			await writeYaml(box.configPath, {
				modelRoles: { default: SONNET },
				modelPresets: {
					opus: { modelRoles: { default: OPUS } },
					other: { modelRoles: { default: SONNET_46, task: SONNET_46 } },
				},
			});
			const load = () => Settings.loadIsolated({ cwd: box.cwd, agentDir: box.agentDir });
			const opusSettings = await load();
			const otherSettings = await load();
			expect((await applyModelPreset(opusSettings, createSession(opusSettings), "opus")).kind).toBe("switched");
			expect((await applyModelPreset(otherSettings, createSession(otherSettings), "other")).kind).toBe("switched");
			await otherSettings.flush();

			// Subagent spawns reload config.yml before resolving their model.
			await opusSettings.reloadFromDisk();
			expect({ ...opusSettings.getModelRoles() }).toEqual({ default: OPUS });
			const fresh = await load();
			expect(defaultSessionModelPreset(fresh)).toEqual({ preset: "other" });
			expect(fresh.getModelRole("default")).toBe(SONNET);
		});

		it("SDK sessions created without settings each keep their own preset", async () => {
			await writeYaml(box.configPath, {
				modelRoles: { default: SONNET },
				modelPresets: { opus: { modelRoles: { default: OPUS } }, other: { modelRoles: { default: SONNET_46 } } },
			});
			const start = async (modelPreset: string) => {
				const { session } = await createAgentSession({
					...bareSessionOptions(),
					cwd: box.cwd,
					agentDir: box.agentDir,
					sessionManager: SessionManager.inMemory(box.cwd),
					authStorage,
					modelRegistry,
					agentRegistry: new AgentRegistry(),
					modelPreset,
				});
				sessions.push(session);
				return session;
			};
			const first = await start("opus");
			const second = await start("other");

			expect(first.settings.getModelRole("default")).toBe(OPUS);
			expect(second.settings.getModelRole("default")).toBe(SONNET_46);
			second.setModelPreset(undefined);
			expect(first.settings.getModelRole("default")).toBe(OPUS);
		});
	});

	describe("config writes the session preset would hide", () => {
		it("become the session's own preset edits, recorded in its file, and leave config alone", async () => {
			const settings = isolated({ default: SONNET, slow: SONNET });
			cfgDefaultThinkingLevel.set(settings, Effort.Low);
			const { session, result } = await applyPreset(settings, {
				modelRoles: { default: OPUS },
				defaultThinkingLevel: Effort.High,
			});
			expect(result.kind).toBe("switched");

			// `/settings` and `cfg://` write through the registry and the role mutators.
			cfgDefaultThinkingLevel.set(settings, Effort.Medium);
			settings.setModelRole("default", SONNET_46);
			settings.setModelRole("slow", OPUS);

			expect(cfgDefaultThinkingLevel.get(settings)).toBe(Effort.Medium);
			expect(settings.getModelRole("default")).toBe(SONNET_46);
			expect(settings.getModelRole("slow")).toBe(OPUS);
			expect(settings.getGlobalSettings().defaultThinkingLevel).toBe(Effort.Low);
			expect(settings.getGlobalModelRole("default")).toBe(SONNET);
			// The preset leaves `slow` to config, so that write reaches config.
			expect(settings.getGlobalModelRole("slow")).toBe(OPUS);

			const edited = { preset: "p", roles: { default: SONNET_46 }, defaultThinkingLevel: Effort.Medium };
			expect(settings.sessionModelPreset).toEqual(edited);
			expect(session.sessionManager.getModelPreset()).toEqual(edited);
			expect(findActiveModelPreset(settings)).toBeUndefined();

			saveSessionModelPreset(settings, session, "p");
			expect(getModelPreset(settings, "p")).toEqual({
				kind: "found",
				preset: { modelRoles: { default: SONNET_46 }, defaultThinkingLevel: Effort.Medium },
			});
			expect(findActiveModelPreset(settings)).toBe("p");
		});

		it("a whole modelRoles write keeps the preset's roles to the session and writes the rest", async () => {
			const settings = isolated({ default: SONNET });
			await applyPreset(settings, { modelRoles: { default: OPUS } });

			cfgModelRoles.set(settings, { default: SONNET_46, smol: SONNET_46 });

			expect(settings.getGlobalModelRole("default")).toBe(SONNET);
			expect(settings.getGlobalModelRole("smol")).toBe(SONNET_46);
			expect(settings.sessionModelPreset).toEqual({ preset: "p", roles: { default: SONNET_46 } });
			expect({ ...settings.getModelRoles() }).toEqual({ default: SONNET_46, smol: SONNET_46 });
		});

		it("a whole modelRoles write that leaves a role out removes it from config, not from the session", async () => {
			const settings = isolated({ default: SONNET });
			await applyPreset(settings, { modelRoles: { default: OPUS } });

			cfgModelRoles.set(settings, { smol: SONNET_46 });

			expect(settings.getGlobalModelRole("default")).toBeUndefined();
			expect(settings.sessionModelPreset).toEqual({ preset: "p" });
			expect({ ...settings.getModelRoles() }).toEqual({ default: OPUS, smol: SONNET_46 });
		});

		it("entry and project role writes the preset hides become session edits too", async () => {
			const settings = await projectSettings({ storage: "project" });
			cfgModelPresets.setEntry(settings, "p", { modelRoles: { default: OPUS, smol: OPUS } });
			settings.setSessionModelPreset({ preset: "p" });

			cfgModelRoles.setEntry(settings, "default", SONNET_46);
			settings.setProjectModelRole("smol", SONNET);

			expect(settings.getGlobalModelRole("default")).toBeUndefined();
			expect(settings.getProjectModelRole("smol")).toBeUndefined();
			expect(settings.sessionModelPreset).toEqual({ preset: "p", roles: { default: SONNET_46, smol: SONNET } });
		});

		it("a write of the value the saved preset supplies keeps or puts the session back on the saved preset", async () => {
			const settings = isolated({ default: SONNET });
			await applyPreset(settings, { modelRoles: { default: OPUS }, defaultThinkingLevel: Effort.High });

			cfgDefaultThinkingLevel.set(settings, Effort.High);
			expect(settings.sessionModelPreset).toEqual({ preset: "p" });

			settings.setModelRole("default", SONNET_46);
			expect(findActiveModelPreset(settings)).toBeUndefined();
			settings.setModelRole("default", OPUS);
			expect(settings.sessionModelPreset).toEqual({ preset: "p" });
			expect(findActiveModelPreset(settings)).toBe("p");
		});
	});

	it("clearing a session that never recorded a preset records that it is on none", async () => {
		const settings = isolated({ default: SONNET });
		const session = createSession(settings);
		expect(session.sessionManager.getModelPreset()).toBeUndefined();

		expect((await applyModelPreset(settings, session, undefined)).kind).toBe("switched");

		expect(session.sessionManager.getModelPreset()).toBeNull();
	});

	it.each(["global", "session"] as const)(
		"clearing in %s storage keeps the resumed session off the preset independently of startup",
		async storage => {
			const settings = isolated({ default: SONNET }, { modelRoleStorage: storage });
			cfgModelPreset.set(settings, "p");
			const { session } = await applyPreset(settings, { modelRoles: { default: OPUS } });
			expect(session.model?.id).toBe("claude-opus-4-5");

			const result = await applyModelPreset(settings, session, undefined);

			expect(result.kind).toBe("switched");
			expect(formatModelPresetSwitch(undefined, result)).toStartWith("Left model preset");
			expect(session.model?.id).toBe("claude-sonnet-4-5");
			expect(settings.sessionModelPreset).toBeUndefined();
			expect(cfgModelPreset.get(settings)).toBe(storage === "session" ? "p" : undefined);
			expect(session.sessionManager.getModelPreset()).toBeNull();
			expect(
				startupSessionModelPreset(settings, session.sessionManager.getModelPreset(), undefined),
			).toBeUndefined();
			expect(startupSessionModelPreset(settings, undefined, undefined)).toEqual(
				storage === "session" ? { preset: "p" } : undefined,
			);
		},
	);

	it("deleting the preset new sessions start on unsets modelPreset", async () => {
		const settings = isolated(undefined, { modelRoleStorage: "project" });
		await applyPreset(settings, { modelRoles: { default: OPUS } });
		expect(cfgModelPreset.get(settings)).toBe("p");

		expect(deleteModelPreset(settings, "p")).toBe("deleted");

		expect(cfgModelPreset.get(settings)).toBeUndefined();
	});

	it("reads only well-formed model preset entries back from a session file", () => {
		const manager = SessionManager.inMemory();
		manager.appendModelPreset({ preset: "p" });
		// A session file can hold anything: these come from hand edits or other writers.
		manager.appendModelPreset({ preset: 42 } as never);
		expect(manager.getModelPreset()).toEqual({ preset: "p" });

		manager.appendModelPreset({
			preset: "q",
			roles: { default: "", smol: SONNET, plan: null, task: 5 },
			defaultThinkingLevel: "bogus",
		} as never);
		expect(manager.getModelPreset()).toEqual({ preset: "q", roles: { smol: SONNET, plan: null } });
	});
});
