import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model, ServiceTier, ServiceTierByFamily } from "@oh-my-pi/pi-ai";
import { SERVICE_TIER_UNAVAILABLE_FEATURE } from "@oh-my-pi/pi-ai/auth-retry";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	applyModelPreset,
	findActiveModelPreset,
	saveModelPreset,
} from "@oh-my-pi/pi-coding-agent/config/model-presets";
import { cfgModelPresets } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { withRoleFastTier } from "@oh-my-pi/pi-coding-agent/config/service-tier";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { resolvePlanFilePath } from "@oh-my-pi/pi-coding-agent/plan-mode/plan-files";
import { RPC_PLAN_REFINE_OPTION, RpcPlanController } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-plan";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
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

	it("applies the PLAN fast preference while plan mode is on and returns the pre-plan tiers when it ends", async () => {
		const current = createSession({
			modelRoles: { default: "openai/gpt-5.5", plan: "openai/gpt-5.5" },
			modelRoleFast: { default: true, plan: false },
		});
		await current.applyRoleModel({ role: "default", model: gpt(), explicitThinkingLevel: false });
		expect(current.serviceTierByFamily.openai).toBe("priority");
		current.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		expect(current.serviceTierByFamily.openai).toBeUndefined();
		current.setPlanModeState(undefined);
		expect(current.serviceTierByFamily.openai).toBe("priority");
	});

	it("restores standard after the first role-fast preference is enabled on PLAN while planning", () => {
		const current = createSession({ modelRoles: { default: "openai/gpt-5.5", plan: "openai/gpt-5.5" } });
		current.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		current.settings.setModelRoleFast("plan", true);
		current.applyRoleFastMode("plan");
		expect(current.serviceTierByFamily.openai).toBe("priority");
		current.setPlanModeState(undefined);
		expect(current.serviceTierByFamily.openai).toBeUndefined();
	});

	it("keeps a tier change made during plan mode when no role-fast preference is configured", async () => {
		const current = createSession({ modelRoles: { default: "openai/gpt-5.5", plan: "openai/gpt-5.5" } });
		current.setFastMode(true);
		current.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		current.setFastMode(false);
		current.setPlanModeState(undefined);
		expect(current.serviceTierByFamily.openai).toBeUndefined();
	});

	it("does not write a planning session's pre-plan tiers into the session it switches to", async () => {
		const dir = TempDir.createSync("@pi-plan-tier-switch-");
		try {
			const agent = new Agent({ initialState: { model: gpt(), systemPrompt: ["Test"], tools: [], messages: [] } });
			const current = new AgentSession({
				agent,
				sessionManager: SessionManager.create(dir.path(), dir.path()),
				settings: Settings.isolated({
					modelRoles: { default: "openai/gpt-5.5", plan: "openai/gpt-5.5" },
					modelRoleFast: { plan: false },
				}),
				modelRegistry,
			});
			session = current;
			current.setFastMode(true);
			current.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
			const target = SessionManager.create(dir.path(), dir.path());
			await target.ensureOnDisk();
			const targetFile = target.getSessionFile()!;
			await target.close();
			expect(await current.switchSession(targetFile)).toBe(true);
			current.setPlanModeState(undefined);
			expect(current.serviceTierByFamily).toEqual({});
			expect(current.sessionManager.getEntries().some(entry => entry.type === "service_tier_change")).toBe(false);
		} finally {
			await session?.dispose();
			session = undefined;
			dir.removeSync();
		}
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

	it("saves fast-mode preferences in presets and layers them over config for the session on a switch", async () => {
		const current = createSession({
			modelRoles: { default: "openai/gpt-5.5", smol: "anthropic/claude-sonnet-4-5" },
			modelRoleFast: { smol: true },
		});
		expect(saveModelPreset(current.settings, "fast").modelRoleFast).toEqual({ smol: true });
		current.settings.setModelRoleFast("smol", undefined);
		current.settings.setModelRoleFast("default", true);
		const plain = saveModelPreset(current.settings, "plain");
		expect(plain.modelRoleFast).toEqual({ default: true });

		current.setFastMode(true);
		const applied = await applyModelPreset(current.settings, current, "plain");
		expect(applied.kind).toBe("switched");
		expect(findActiveModelPreset(current.settings)).toBe("plain");
		// The switch lands on `default`, which the preset runs fast.
		expect(current.serviceTierByFamily.openai).toBe("priority");

		const fast = await applyModelPreset(current.settings, current, "fast");
		expect(fast.kind).toBe("switched");
		expect(current.settings.getModelRolesFast()).toEqual({ default: true, smol: true });
		expect(findActiveModelPreset(current.settings)).toBe("fast");
		// The preset's `null` unsets a configured preference for the session alone.
		cfgModelPresets.setEntry(current.settings, "fast", {
			modelRoles: plain.modelRoles,
			modelRoleFast: { default: null, smol: true },
		});
		const unset = await applyModelPreset(current.settings, current, "fast");
		expect(unset.kind).toBe("switched");
		expect(current.settings.getModelRolesFast()).toEqual({ smol: true });
		expect(current.settings.getGlobalModelRoleFast("default")).toBe(true);
		// `default` has no preference while `smol` has one: leaving a fast role slows down again.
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

	it("rejects project preference edits while project writes are frozen for a move", async () => {
		const settings = Settings.isolated({});
		settings.setProjectModelRoleFast("smol", true);
		await settings.freezeProjectWrites();
		try {
			expect(() => settings.setProjectModelRoleFast("smol", false)).toThrow("frozen");
			expect(() => settings.clearProjectModelRoleFast("smol")).toThrow("frozen");
			expect(() => settings.unsetProjectModelRoleFast("smol")).toThrow("frozen");
			expect(settings.getProjectModelRoleFast("smol")).toBe(true);
		} finally {
			settings.thawProjectWrites();
		}
		settings.setProjectModelRoleFast("smol", false);
		expect(settings.getProjectModelRoleFast("smol")).toBe(false);
	});

	async function startSession(
		extra: Partial<CreateAgentSessionOptions>,
		check: (started: AgentSession) => void | Promise<void>,
		expectedModel: Model = sonnet(),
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
				expect(started.model?.id).toBe(expectedModel.id);
				await check(started);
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

	it("records an unchanged standard-tier startup preference so a resume keeps it", async () => {
		const settings = Settings.isolated({
			modelRoles: { default: "anthropic/claude-sonnet-4-5" },
			modelRoleFast: { default: false },
		});
		await startSession({ settings, seedRoleFast: true }, started => {
			expect(started.serviceTierByFamily).toEqual({});
			expect(started.sessionManager.getEntries().some(entry => entry.type === "service_tier_change")).toBe(true);
		});
	});

	it("seeds the unusable primary's family too when a new session starts on its retry fallback", async () => {
		const dir = TempDir.createSync("@pi-startup-fallback-fast-");
		const openaiOnly = await AuthStorage.create(path.join(dir.path(), "auth.db"));
		try {
			openaiOnly.keys.setRuntime("openai", "test-key");
			const registry = new ModelRegistry(openaiOnly, path.join(dir.path(), "models.yml"));
			await startSession(
				{
					settings: Settings.isolated({
						modelRoles: { default: "anthropic/claude-sonnet-4-5" },
						modelRoleFast: { default: false },
						"tier.anthropic": "priority",
						"retry.modelFallback": true,
						"retry.fallbackChains": { default: ["openai/gpt-5.5"] },
					}),
					authStorage: openaiOnly,
					modelRegistry: registry,
					seedRoleFast: true,
				},
				started => {
					// Recovery returns to the Anthropic primary once it is usable: it must not resume Priority.
					expect(started.serviceTierByFamily.anthropic).toBeUndefined();
				},
				gpt(),
			);
		} finally {
			openaiOnly.close();
			dir.removeSync();
		}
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

	it("lets an explicit OpenAI tier option win over a main session's role preference on an OpenAI model, across /new", async () => {
		const settings = Settings.isolated({
			modelRoles: { default: "openai/gpt-5.5" },
			modelRoleFast: { default: false },
		});
		await startSession(
			{ settings, seedRoleFast: true, openAIServiceTier: "priority" },
			async started => {
				expect(started.serviceTierByFamily.openai).toBe("priority");
				await started.newSession();
				expect(started.serviceTierByFamily.openai).toBe("priority");
			},
			gpt(),
		);
	});

	// `--service-tier` sets only the OpenAI entry, so it does not pin an Anthropic model's tier.
	it("seeds an Anthropic main session from its role's preference despite an OpenAI tier option", async () => {
		await startSession({ seedRoleFast: true, openAIServiceTier: null }, started => {
			expect(started.serviceTierByFamily.anthropic).toBe("priority");
		});
	});

	it("re-seeds an Anthropic main session's /new transcript despite an OpenAI tier option", async () => {
		const settings = Settings.isolated({
			modelRoles: { default: "anthropic/claude-sonnet-4-5" },
			modelRoleFast: { default: false },
		});
		await startSession({ settings, seedRoleFast: true, openAIServiceTier: null }, async started => {
			started.setFastMode(true);
			await started.newSession();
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

	it("seeds a deferred `--model <role>` alias from that role's preference, not default's, and /new keeps it", async () => {
		const settings = Settings.isolated({
			modelRoles: { default: "openai/gpt-5.5", smol: "anthropic/claude-missing-x,anthropic/claude-sonnet-4-5" },
			modelRoleFast: { default: false, smol: true },
		});
		await startSession({ settings, seedRoleFast: true, modelPattern: "@smol" }, async started => {
			expect(started.serviceTierByFamily.anthropic).toBe("priority");
			// The transcript records the alias role, so `/new` re-seeds from smol rather than default.
			expect(started.sessionManager.getLastModelChangeRole()).toBe("smol");
			expect(await started.newSession()).toBe(true);
			expect(started.model?.id).toBe(sonnet().id);
			expect(started.serviceTierByFamily.anthropic).toBe("priority");
		});
	});

	it.each([
		// A fast role stays fast across repeated `/new`; default's `false` must not clear it.
		["keeps a fast role fast", { slow: true }, "priority"],
		// A role without a preference stays standard; default's `true` must not bill it at priority.
		["keeps a standard role standard", { default: true }, undefined],
	] as const)("%s across a second /new after a role switch", async (_name, modelRoleFast, tier) => {
		const settings = Settings.isolated({
			modelRoles: { default: "openai/gpt-5.5", slow: "anthropic/claude-sonnet-4-5" },
			modelRoleFast,
		});
		await startSession(
			{ settings, seedRoleFast: true },
			async started => {
				expect((await started.cycleRoleModels(["default", "slow"]))?.role).toBe("slow");
				for (const _ of [1, 2]) {
					expect(await started.newSession()).toBe(true);
					expect(started.model?.id).toBe(sonnet().id);
					expect(started.sessionManager.getLastModelChangeRole()).toBe("slow");
					expect(started.serviceTierByFamily.anthropic).toBe(tier);
				}
			},
			gpt(),
		);
	});

	it("starts a /new transcript of a main session on its role's preference, dropping a manual /fast", async () => {
		const settings = Settings.isolated({
			modelRoles: { default: "anthropic/claude-sonnet-4-5" },
			modelRoleFast: { default: false },
		});
		await startSession({ settings, seedRoleFast: true }, async started => {
			started.setFastMode(true);
			expect(started.serviceTierByFamily.anthropic).toBe("priority");
			expect(await started.newSession()).toBe(true);
			expect(started.serviceTierByFamily.anthropic).toBeUndefined();
			const recorded = started.sessionManager.getEntries().filter(entry => entry.type === "service_tier_change");
			expect(recorded).toHaveLength(1);
		});
	});

	it.each([
		["resolved by the caller", () => ({ model: sonnet(), modelRole: "slow" })],
		["deferred", () => ({ modelPattern: "@slow" })],
	] as const)(
		"with session role storage, /new after a `--model @role` launch (%s) keeps that role's preference",
		async (_name, launch) => {
			const settings = Settings.isolated({
				modelRoleStorage: "session",
				modelRoles: { default: "openai/gpt-5.5", slow: "anthropic/claude-sonnet-4-5" },
				modelRoleFast: { slow: true },
			});
			await startSession({ settings, seedRoleFast: true, ...launch() }, async started => {
				expect(started.serviceTierByFamily.anthropic).toBe("priority");
				expect(await started.newSession()).toBe(true);
				expect(started.model?.id).toBe(sonnet().id);
				expect(started.serviceTierByFamily.anthropic).toBe("priority");
				expect(started.sessionManager.getLastModelChangeRole()).toBe("slow");
			});
		},
	);

	it("keeps an explicit tier option across /new", async () => {
		const settings = Settings.isolated({
			modelRoles: { default: "anthropic/claude-sonnet-4-5" },
			modelRoleFast: { default: false },
		});
		await startSession(
			{ settings, seedRoleFast: true, resolveServiceTierByFamily: () => ({ anthropic: "priority" }) },
			async started => {
				expect(started.serviceTierByFamily.anthropic).toBe("priority");
				await started.newSession();
				expect(started.serviceTierByFamily.anthropic).toBe("priority");
			},
		);
	});

	it("lets a `--model …:<speed>` suffix win over the role's preference, across /new", async () => {
		await startSession({ seedRoleFast: true, modelSpeed: "std" }, async started => {
			expect(started.serviceTierByFamily.anthropic).toBeUndefined();
			await started.newSession();
			expect(started.serviceTierByFamily.anthropic).toBeUndefined();
		});
	});

	it("lets a `--model …:<speed>` suffix on an OpenAI model win over the role's preference, across /new", async () => {
		const settings = Settings.isolated({
			modelRoles: { default: "openai/gpt-5.5" },
			modelRoleFast: { default: true },
		});
		await startSession(
			{ settings, seedRoleFast: true, modelSpeed: "std" },
			async started => {
				expect(started.serviceTierByFamily.openai).toBeUndefined();
				await started.newSession();
				expect(started.serviceTierByFamily.openai).toBeUndefined();
			},
			gpt(),
		);
	});

	it.each([
		["standard", { default: true, smol: false, plan: false }, {}],
		["Priority", { default: false, smol: true, plan: false }, { openai: "priority" }],
	] as const)(
		"leaves RPC plan mode on the %s tier of a role picked while planning",
		async (_name, modelRoleFast, tiers) => {
			const settings = Settings.isolated({
				modelRoles: { default: "openai/gpt-5.5", smol: "openai/gpt-5.4", plan: "openai/gpt-5.5" },
				modelRoleFast,
			});
			await startSession(
				{ settings, seedRoleFast: true },
				async started => {
					const controller = new RpcPlanController(started, async () => undefined);
					await controller.setEnabled(true);
					// What `set_model` with a role runs.
					await started.setModel(bundled("openai", "gpt-5.4"), "smol", { applyRoleFast: true });
					// A transcript closed here reopens on the picked role's tier too.
					expect(started.journaledPrePlanServiceTiers()).toEqual(tiers);

					await controller.setEnabled(false);
					expect(started.model?.id).toBe("gpt-5.4");
					expect(started.serviceTierByFamily).toEqual(tiers);
				},
				gpt(),
			);
		},
	);

	describe("reopening a transcript saved in plan mode outside plan mode", () => {
		/** Plans over RPC with DEFAULT and PLAN on one model, only PLAN fast, then opens the saved transcript again. */
		async function reopenPlan(
			extra: Partial<CreateAgentSessionOptions>,
			check: (reopened: AgentSession) => void | Promise<void>,
			defaultFast = false,
			whilePlanning?: (planning: AgentSession) => Promise<void>,
		): Promise<void> {
			const dir = TempDir.createSync("@pi-reopen-plan-");
			try {
				const settings = Settings.isolated({
					modelRoles: { default: "openai/gpt-5.5", plan: "openai/gpt-5.5" },
					modelRoleFast: { default: defaultFast, plan: true },
				});
				let file = "";
				await startSession(
					{ settings, seedRoleFast: true, sessionManager: SessionManager.create(dir.path(), dir.path()) },
					async planning => {
						await new RpcPlanController(planning, async () => RPC_PLAN_REFINE_OPTION).setEnabled(true);
						expect(planning.serviceTierByFamily.openai).toBe("priority");
						await whilePlanning?.(planning);
						await planning.sessionManager.ensureOnDisk();
						await planning.sessionManager.flush();
						file = planning.sessionFile!;
					},
					gpt(),
				);
				const sessionManager = await SessionManager.open(file, dir.path());
				await startSession({ settings, seedRoleFast: true, sessionManager, ...extra }, check, gpt());
			} finally {
				dir.removeSync();
			}
		}

		it("returns the standard tier over RPC", async () => {
			await reopenPlan({}, reopened => {
				new RpcPlanController(reopened, async () => undefined);
				expect(reopened.serviceTierByFamily).toEqual({});
				expect(reopened.sessionManager.buildSessionContext()).toMatchObject({
					mode: "none",
					serviceTier: undefined,
				});
			});
		});

		it("returns the standard tier in print mode", async () => {
			await reopenPlan({}, async reopened => {
				await runPrintMode(reopened, { mode: "text" });
				expect(reopened.serviceTierByFamily).toEqual({});
			});
		});

		it.each([
			["standard", null, true],
			["Priority", "priority", false],
		] as const)("keeps the %s tier an earlier print run was given", async (_name, tier, defaultFast) => {
			await reopenPlan(
				{ openAIServiceTier: tier },
				async first => {
					const chosen = tier ? { openai: tier } : {};
					await runPrintMode(first, { mode: "text" });
					expect(first.serviceTierByFamily).toEqual(chosen);
					await first.sessionManager.flush();

					const sessionManager = await SessionManager.open(first.sessionFile!, path.dirname(first.sessionFile!));
					await startSession(
						{ settings: first.settings, seedRoleFast: true, sessionManager },
						async second => {
							await runPrintMode(second, { mode: "text" });
							expect(second.serviceTierByFamily).toEqual(chosen);
						},
						gpt(),
					);
					// The TUI can still resume planning from the saved transcript.
					const saved = await SessionManager.open(first.sessionFile!, path.dirname(first.sessionFile!));
					expect(saved.buildSessionContext()).toMatchObject({
						mode: "plan",
						modeData: { planFilePath: "local://PLAN.md" },
					});
					await saved.close();
				},
				defaultFast,
			);
		});

		it("returns the standard tier after a refined plan moved to a new file", async () => {
			await reopenPlan(
				{},
				reopened => {
					new RpcPlanController(reopened, async () => undefined);
					expect(reopened.serviceTierByFamily).toEqual({});
				},
				false,
				async planning => {
					const { sessionManager } = planning;
					const plan = resolvePlanFilePath("local://foo-plan.md", {
						localProtocolOptions: {
							getArtifactsDir: () => sessionManager.getArtifactsDir(),
							getSessionId: () => sessionManager.getSessionId(),
						},
						cwd: sessionManager.getCwd(),
					});
					await Bun.write(plan, "# Foo\n");
					await planning.peekPlanProposalHandler()!("foo");
					expect(planning.getPlanModeState()).toMatchObject({
						enabled: true,
						planFilePath: "local://foo-plan.md",
					});
				},
			);
		});

		// No host reconciles plan mode here, as over ACP and with --plan-yolo.
		it("returns the standard tier when plan mode stayed on across newSession", async () => {
			await reopenPlan(
				{},
				reopened => {
					new RpcPlanController(reopened, async () => undefined);
					expect(reopened.serviceTierByFamily).toEqual({});
				},
				false,
				async planning => {
					expect(await planning.newSession()).toBe(true);
					expect(planning.getPlanModeState()?.enabled).toBe(true);
					expect(planning.serviceTierByFamily.openai).toBe("priority");
				},
			);
		});

		it("keeps an explicit `--service-tier none` over journaled Priority", async () => {
			await reopenPlan(
				{ openAIServiceTier: null },
				reopened => {
					new RpcPlanController(reopened, async () => undefined);
					expect(reopened.serviceTierByFamily).toEqual({});
				},
				true,
			);
		});
	});

	it("shows no fast tier on any model of a family whose tier is withheld", async () => {
		const live = createSession({ modelRoles: { default: "openai/gpt-5.5" } });
		const sibling = bundled("openai", "gpt-5.4");
		live.setFastMode(true);
		expect(live.realizedFastTier(sibling)).toBe("priority");

		// Credential selection served the turn without the tier.
		live.agent.streamFn = model => {
			const stream = new AssistantMessageEventStream();
			const message: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				disabledFeatures: [SERVICE_TIER_UNAVAILABLE_FEATURE],
				timestamp: Date.now(),
			};
			stream.push({ type: "done", reason: "stop", message });
			return stream;
		};
		await live.prompt("hello");
		await live.waitForIdle();

		expect(live.realizedFastTier(gpt())).toBeUndefined();
		expect(live.realizedFastTier(sibling)).toBeUndefined();
	});

	it("re-arms a tier enabled for a model that is not the active one", () => {
		const current = createSession({ modelRoles: { default: "openai/gpt-5.5" } });
		const rearm = vi.spyOn(modelRegistry.authStorage.limits, "rearmServiceTier");
		try {
			current.setFamilyFastTier(sonnet(), "priority");
			expect(rearm).toHaveBeenCalledWith("anthropic", "priority", sonnet().id);
			expect(current.serviceTierByFamily.anthropic).toBe("priority");
		} finally {
			rearm.mockRestore();
		}
	});

	it("re-arms a kept fast tier when switching to a fast role, as /fast does", async () => {
		const current = createSession({
			modelRoles: { default: "openai/gpt-5.5", smol: "anthropic/claude-sonnet-4-5" },
			modelRoleFast: { smol: true },
		});
		// The family already runs `priority` (an earlier `/fast`), which a credential refusal may have parked.
		current.setServiceTierFamily("anthropic", "priority");
		const rearm = vi.spyOn(modelRegistry.authStorage.limits, "rearmServiceTier");
		try {
			await current.applyRoleModel({ role: "smol", model: sonnet(), explicitThinkingLevel: false });
			expect(current.serviceTierByFamily.anthropic).toBe("priority");
			expect(rearm).toHaveBeenCalledWith("anthropic", "priority", sonnet().id);
		} finally {
			rearm.mockRestore();
		}
	});

	it("gives a fast role Priority when the destination model does not offer the family's Ultrafast", () => {
		const codex = (serviceTiers: ServiceTier[]): Model => ({
			...gpt(),
			provider: "openai-codex",
			api: "openai-codex-responses",
			serviceTiers,
		});
		expect(withRoleFastTier({ openai: "ultrafast" }, codex(["priority"]), true)).toEqual({ openai: "priority" });
		const kept: ServiceTierByFamily = { openai: "ultrafast" };
		expect(withRoleFastTier(kept, codex(["priority", "ultrafast"]), true)).toBe(kept);
	});
});
