import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	applyModelPreset,
	findActiveModelPreset,
	saveModelPreset,
} from "@oh-my-pi/pi-coding-agent/config/model-presets";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { withOfficialAnthropicEndpoint } from "./helpers/anthropic-endpoint";

withOfficialAnthropicEndpoint();

describe("role model fast mode", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeAll(async () => {
		tempDir = TempDir.createSync("@pi-role-fast-mode-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("openai", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	function bundled(provider: string, id: string): Model {
		const model = getBundledModel(provider, id);
		if (!model) throw new Error(`Expected bundled ${provider}/${id} to exist`);
		return model;
	}

	const gpt = () => bundled("openai", "gpt-5.5");
	const sonnet = () => bundled("anthropic", "claude-sonnet-4-5");

	function createSession(options: {
		modelRoles: Record<string, string>;
		modelRoleFast?: Record<string, boolean>;
	}): AgentSession {
		const agent = new Agent({ initialState: { model: gpt(), systemPrompt: ["Test"], tools: [], messages: [] } });
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ modelRoles: options.modelRoles, modelRoleFast: options.modelRoleFast ?? {} }),
			modelRegistry,
		});
		session.subscribe(() => {});
		return session;
	}

	it("turns fast mode on for a fast role and off again for a role without a preference", async () => {
		const current = createSession({
			modelRoles: { default: "openai/gpt-5.5", smol: "anthropic/claude-sonnet-4-5" },
			modelRoleFast: { smol: true },
		});
		expect(current.serviceTierByFamily).toEqual({});

		const toSmol = await current.cycleRoleModels(["default", "smol"]);
		expect(toSmol?.role).toBe("smol");
		expect(current.serviceTierByFamily.anthropic).toBe("priority");
		expect(current.isFastModeEnabled()).toBe(true);

		await current.cycleRoleModels(["default", "smol"]);
		expect(current.model?.id).toBe("gpt-5.5");
		expect(current.isFastModeEnabled()).toBe(false);
	});

	it("clears the family tier when switching from a fast role to a role without one in the same family", async () => {
		const current = createSession({
			modelRoles: { default: "openai/gpt-5.5", smol: "openai/gpt-5.5" },
			modelRoleFast: { smol: true },
		});
		await current.applyRoleModel({ role: "smol", model: gpt(), explicitThinkingLevel: false });
		expect(current.serviceTierByFamily.openai).toBe("priority");
		await current.applyRoleModel({ role: "default", model: gpt(), explicitThinkingLevel: false });
		expect(current.serviceTierByFamily.openai).toBeUndefined();
	});

	it("keeps a manual /fast across a model switch that is not role-driven", async () => {
		const current = createSession({ modelRoles: { default: "openai/gpt-5.5" }, modelRoleFast: { smol: true } });
		current.setFastMode(true);
		await current.setModel(gpt());
		expect(current.serviceTierByFamily.openai).toBe("priority");
	});

	it("does not turn on the priority tier for a model switch that is not role-driven", async () => {
		const current = createSession({ modelRoles: { default: "openai/gpt-5.5" }, modelRoleFast: { default: true } });
		await current.setModel(sonnet());
		expect(current.serviceTierByFamily).toEqual({});
	});

	it("leaves the tier alone on role switches when no role has a preference", async () => {
		const current = createSession({ modelRoles: { default: "openai/gpt-5.5", smol: "anthropic/claude-sonnet-4-5" } });
		current.setServiceTierFamily("anthropic", "priority");
		await current.cycleRoleModels(["default", "smol"]);
		expect(current.serviceTierByFamily.anthropic).toBe("priority");
		await current.cycleRoleModels(["default", "smol"]);
		expect(current.serviceTierByFamily.anthropic).toBe("priority");
	});

	it("keeps a manual /fast until the next role switch without rewriting the preference", async () => {
		const current = createSession({
			modelRoles: { default: "openai/gpt-5.5", smol: "anthropic/claude-sonnet-4-5" },
			modelRoleFast: { smol: true },
		});
		await current.cycleRoleModels(["default", "smol"]);
		current.setFastMode(false);
		expect(current.isFastModeEnabled()).toBe(false);
		expect(current.settings.getModelRoleFast("smol")).toBe(true);

		await current.cycleRoleModels(["default", "smol"]);
		current.setFastMode(true);
		expect(current.isFastModeEnabled()).toBe(true);
		expect(current.settings.getModelRoleFast("default")).toBeUndefined();

		// The next role switch applies the preferences again.
		await current.cycleRoleModels(["default", "smol"]);
		expect(current.serviceTierByFamily.anthropic).toBe("priority");
		await current.cycleRoleModels(["default", "smol"]);
		expect(current.isFastModeEnabled()).toBe(false);
	});

	it("saves fast-mode preferences in presets and restores them whole on a switch", async () => {
		const current = createSession({
			modelRoles: { default: "openai/gpt-5.5", smol: "anthropic/claude-sonnet-4-5" },
			modelRoleFast: { smol: true },
		});
		expect(saveModelPreset(current.settings, "fast").modelRoleFast).toEqual({ smol: true });
		current.settings.setModelRoleFast("smol", undefined);
		current.settings.setModelRoleFast("default", true);
		const plain = saveModelPreset(current.settings, "plain");
		expect(plain.modelRoleFast).toEqual({ default: true });
		expect(findActiveModelPreset(current.settings)).toBe("plain");

		current.setFastMode(true);
		const applied = await applyModelPreset(current.settings, current, "fast");
		expect(applied.kind).toBe("switched");
		expect(current.settings.getModelRolesFast()).toEqual({ smol: true });
		expect(findActiveModelPreset(current.settings)).toBe("fast");
		// The switch lands on `default`, which the restored preferences leave without fast mode.
		expect(current.isFastModeEnabled()).toBe(false);
	});

	it("layers project preferences over global and restores the runtime override for another cwd", async () => {
		const otherDir = TempDir.createSync("@pi-fast-clone-");
		try {
			// `Settings.isolated` values sit on the runtime layer: a project edit replaces that slot for this cwd only.
			const settings = Settings.isolated({ modelRoleFast: { smol: true } });
			settings.setProjectModelRoleFast("smol", false);
			expect(settings.getModelRoleFast("smol")).toBe(false);
			expect(settings.getProjectModelRoleFast("smol")).toBe(false);
			const cloned = await settings.cloneForCwd(otherDir.path());
			expect(cloned.getModelRoleFast("smol")).toBe(true);

			// Project wins over global, and a cleared project preference falls back to it.
			settings.setModelRoleFast("tiny", true);
			settings.setProjectModelRoleFast("tiny", false);
			expect(settings.getGlobalModelRoleFast("tiny")).toBe(true);
			expect(settings.getModelRoleFast("tiny")).toBe(false);
			settings.clearProjectModelRoleFast("tiny");
			expect(settings.getModelRoleFast("tiny")).toBe(true);

			// A session tombstone hides every layer below it.
			settings.overrideModelRoleFast({ tiny: null });
			expect(settings.getModelRoleFast("tiny")).toBeUndefined();
			expect(settings.getModelRolesFast()).toEqual({ smol: false });
		} finally {
			otherDir.removeSync();
		}
	});

	async function startSession(
		extra: Partial<CreateAgentSessionOptions>,
		check: (started: AgentSession) => void,
	): Promise<void> {
		const dir = TempDir.createSync("@pi-startup-fast-");
		try {
			const { session: started } = await createAgentSession({
				cwd: dir.path(),
				agentDir: dir.path(),
				settings: Settings.isolated({
					modelRoles: { default: "anthropic/claude-sonnet-4-5" },
					modelRoleFast: { default: true },
				}),
				authStorage,
				modelRegistry,
				sessionManager: SessionManager.inMemory(dir.path()),
				...extra,
			});
			try {
				expect(started.model?.id).toBe(sonnet().id);
				check(started);
			} finally {
				await started.dispose();
			}
		} finally {
			dir.removeSync();
		}
	}

	it("starts a new main session on the default role's preference and records it", async () => {
		await startSession({ seedRoleFast: true }, started => {
			expect(started.serviceTierByFamily.anthropic).toBe("priority");
			expect(started.sessionManager.getEntries().some(entry => entry.type === "service_tier_change")).toBe(true);
		});
	});

	it("starts a main session whose role has no preference on standard once another role has one, as a switch back to it does", async () => {
		const settings = Settings.isolated({
			modelRoles: { default: "anthropic/claude-sonnet-4-5" },
			modelRoleFast: { smol: true },
			"tier.anthropic": "priority",
		});
		await startSession({ settings, seedRoleFast: true }, started => {
			expect(started.serviceTierByFamily.anthropic).toBeUndefined();
			expect(started.isFastModeEnabled()).toBe(false);
		});
	});

	it("lets an explicit tier option win over a main session's role preference", async () => {
		await startSession({ seedRoleFast: true, openAIServiceTier: null }, started => {
			expect(started.serviceTierByFamily.anthropic).toBeUndefined();
		});
	});

	// Internal one-shot sessions (commit, security scan, compress) pick their model from another role:
	// the default role's preference must not reach them, so they keep running on tier.*.
	it.each([
		["leaves priority billing off", { modelRoleFast: { default: true } }, undefined],
		["keeps a configured tier.* value", { modelRoleFast: { smol: true }, "tier.anthropic": "priority" }, "priority"],
	] as const)("a session without the seeding opt-in %s", async (_name, overrides, tier) => {
		const settings = Settings.isolated({ modelRoles: { default: "anthropic/claude-sonnet-4-5" }, ...overrides });
		await startSession({ settings }, started => {
			expect(started.serviceTierByFamily.anthropic).toBe(tier);
		});
	});
});
