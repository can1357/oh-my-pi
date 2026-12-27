import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { Effort } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { RpcPlanController } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-plan";
import { cfgStartupQuiet } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { cfgPlanEnabled } from "@oh-my-pi/pi-coding-agent/plan-mode/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { resolveExactModelIdentity } from "../src/config/model-resolver";
import type { CustomTool } from "../src/extensibility/custom-tools/types";
import { resolveLocalUrlToPath } from "../src/internal-urls";
import { InteractiveMode, shouldEnterPlanModeOnStartup } from "../src/modes/interactive-mode";
import { resolveToolCommand, type ToolCommandState } from "../src/tools/tool-commands";
import { createModeTerminal } from "./helpers/mode-terminal";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";

const ok = async () => ({ content: [{ type: "text" as const, text: "ok" }] });

function makeTool(name: string): AgentTool {
	return { name, label: name, description: `Fake ${name}`, parameters: type({}), execute: ok };
}

function makeMcpTool(): CustomTool {
	const base = { name: "mcp__ambient_search", label: "ambient/search", description: "Search", parameters: type({}) };
	return { ...base, loadMode: "discoverable", mcpServerName: "ambient", mcpToolName: "search", execute: ok };
}

const STARTUP = { "plan.defaultOnStartup": true, "compaction.enabled": false };

interface HarnessOptions {
	settings?: Readonly<Record<string, unknown>>;
	/** A registered `write`: built-in or extension shadow, inactive unless `-active`. */
	write?: "builtin" | "builtin-active" | "shadow" | "shadow-active";
	/** Registered, inactive. */
	extraTools?: readonly AgentTool[];
	/** Mount discoverable tools as commands through a `bash` transport. */
	toolCommands?: boolean;
	config?: Pick<AgentSessionConfig, "seedRoleFast" | "explicitServiceTierFamilies">;
}

/** Gate on the session's system-prompt rebuild, reset per harness. */
const rebuild = { fail: false, calls: 0 };

describe("InteractiveMode plan.defaultOnStartup", () => {
	let harness: ModeHarness | undefined;
	let mode: InteractiveMode;
	let session: AgentSession;

	afterEach(async () => {
		await harness?.dispose();
		harness = undefined;
	});

	/** An InteractiveMode over a brand-new session; `read` (and `bash` with tool commands) start active. */
	async function createHarness(options: HarnessOptions = {}): Promise<ToolCommandState> {
		const toolCommands: ToolCommandState = {
			tools: new Map(),
			mountedNames: new Set(),
			builtInNames: new Set(["read", "write"]),
			isActive: name => session.getActiveToolNames().includes(name),
		};
		const active = [makeTool("read"), ...(options.toolCommands ? [makeTool("bash")] : [])];
		const builtInToolNames = new Set(active.map(tool => tool.name));
		const registry = [...active, ...(options.extraTools ?? [])];
		if (options.write) {
			const write = makeTool("write");
			registry.push(write);
			if (options.write.endsWith("-active")) active.push(write);
			if (options.write.startsWith("builtin")) builtInToolNames.add("write");
		}
		for (const tool of registry) toolCommands.tools.set(tool.name, tool);
		Object.assign(rebuild, { fail: false, calls: 0 });
		harness = await createModeHarness({
			setup: ({ authStorage }) => {
				cfgStartupQuiet.set(Settings.instance, true);
				authStorage.keys.setRuntime("anthropic", "test-key");
				authStorage.keys.setRuntime("openai", "test-key");
			},
			session: ({ modelRegistry }) => ({
				agent: new Agent({
					initialState: {
						model: modelRegistry.find("anthropic", "claude-sonnet-4-5"),
						systemPrompt: ["Test"],
						tools: active,
						messages: [],
						thinkingLevel: Effort.Medium,
					},
				}),
				settings: Settings.isolated(options.settings),
				toolRegistry: toolCommands.tools,
				builtInToolNames,
				rebuildSystemPrompt: async () => {
					rebuild.calls++;
					if (rebuild.fail) throw new Error("rebuild failed");
					return { systemPrompt: ["Test"] };
				},
				toolCommands: options.toolCommands ? toolCommands : undefined,
				...options.config,
			}),
		});
		({ mode, session } = harness);
		return toolCommands;
	}

	const init = () => mode.init({ suppressWelcomeIntro: true });

	const findModel = (id: string) => session.modelRegistry.find("anthropic", id)!;

	/** Saves the live session, then opens its transcript in another session and TUI, as a second process would. */
	async function resumeSaved(
		check: (resumed: InteractiveMode, resumedSession: AgentSession) => void | Promise<void>,
	): Promise<void> {
		await session.sessionManager.ensureOnDisk();
		await session.sessionManager.flush();
		const file = session.sessionFile!;
		const resumedSession = new AgentSession({
			agent: new Agent({
				initialState: { model: harness!.model, systemPrompt: ["Test"], tools: [], messages: [] },
			}),
			sessionManager: SessionManager.create(harness!.dir, harness!.dir),
			settings: session.settings,
			modelRegistry: harness!.modelRegistry,
		});
		const frame = createModeTerminal().frame;
		const resumed = new InteractiveMode(resumedSession, "test", undefined, undefined, undefined, undefined, frame);
		try {
			await resumed.init({ suppressWelcomeIntro: true });
			expect(await resumedSession.switchSession(file)).toBe(true);
			await check(resumed, resumedSession);
		} finally {
			resumed.stop();
			await resumed.shell.stop();
			await resumedSession.dispose();
		}
	}

	async function approvePlan(): Promise<void> {
		const planFilePath = "local://PLAN.md";
		const resolved = resolveLocalUrlToPath(planFilePath, {
			getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
			getSessionId: () => session.sessionManager.getSessionId(),
		});
		await Bun.write(resolved, "# Plan\n\nUse the tool.");
		vi.spyOn(session, "getContextUsage").mockReturnValue(undefined);
		vi.spyOn(mode, "showPlanReview").mockResolvedValue("keep");
		vi.spyOn(session, "prompt").mockResolvedValue(undefined as never);
		await mode.handlePlanApproval({ planFilePath, planExists: true, title: "PLAN" });
	}

	// `plan-mode-active.md` drafts the plan with `write`. Under `tools.discoveryMode === "all"`
	// it is registered but hidden, so entry force-activates it (#3165) — only the built-in:
	// an extension shadow bypasses the plan-file guard, so it must not stay active (#14030).
	it.each([
		["the hidden built-in write (issue #3165)", "builtin", true],
		["a hidden extension write", "shadow", false],
		["an active extension write (issue #14030)", "shadow-active", false],
	] as const)("enters plan mode at startup and activates %s accordingly", async (_label, write, activated) => {
		await createHarness({ settings: STARTUP, write });
		expect(session.getActiveToolNames().includes("write")).toBe(write === "shadow-active");
		expect(session.hasBuiltInTool("write")).toBe(write === "builtin");

		await init();
		expect(mode.planModeEnabled).toBe(true);
		expect(session.getPlanModeState()).toMatchObject({ enabled: true, planFilePath: "local://PLAN.md" });
		expect(session.getActiveToolNames()).toContain("read");
		expect(session.getActiveToolNames().includes("write")).toBe(activated);
	});

	it("restores the pre-plan routed model and thinking level when a plan session resumes", async () => {
		await createHarness({ settings: { "compaction.enabled": false } });
		harness!.authStorage.keys.setRuntime("openrouter", "test-key");
		const routedModel = resolveExactModelIdentity(
			"openrouter/anthropic/claude-sonnet-4.5@anthropic",
			session.modelRegistry,
		);
		if (!routedModel) throw new Error("Expected routed sonnet model");
		session.settings.setModelRole("plan", "anthropic/claude-opus-4-5");
		await session.setModelTemporary(routedModel, Effort.High);

		await mode.handlePlanModeCommand();
		expect(session.model?.id).toBe("claude-opus-4-5");
		expect(session.sessionManager.getEntries().at(-1)).toMatchObject({
			type: "mode_change",
			mode: "plan",
			data: {
				prePlanModelIdentity: "openrouter/anthropic/claude-sonnet-4.5@anthropic",
				prePlanThinkingLevel: "high",
			},
		});

		mode.stop();
		const resumed = new InteractiveMode(
			session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			createModeTerminal().frame,
		);
		await resumed.init({ suppressWelcomeIntro: true });
		expect(resumed.planModeEnabled).toBe(true);
		await resumed.handlePlanModeCommand();
		resumed.stop();
		expect(session.model?.id).toBe(routedModel.id);
		expect(session.model).toMatchObject({ compat: { openRouterRouting: { only: ["anthropic"] } } });
		expect(session.configuredThinkingLevel()).toBe(Effort.High);
	});

	it.each([
		["the resume follows directly", false],
		["a print run went over the transcript first", true],
	] as const)("returns the journaled pre-plan model and tier on resume when %s", async (_name, print) => {
		await createHarness({
			settings: {
				"compaction.enabled": false,
				modelRoles: { default: "anthropic/claude-sonnet-4-5", plan: "anthropic/claude-opus-4-5" },
				modelRoleFast: { default: false, plan: true },
			},
		});
		await init();
		await mode.handlePlanModeCommand();
		expect(session.serviceTierByFamily).toEqual({ anthropic: "priority" });
		if (print) {
			await session.sessionManager.ensureOnDisk();
			await session.sessionManager.flush();
			const printSession = new AgentSession({
				agent: new Agent({
					initialState: { model: findModel("claude-opus-4-5"), systemPrompt: ["Test"], tools: [], messages: [] },
				}),
				sessionManager: await SessionManager.open(session.sessionFile!, harness!.dir),
				settings: session.settings,
				modelRegistry: harness!.modelRegistry,
				serviceTierByFamily: { anthropic: "priority" },
			});
			await runPrintMode(printSession, { mode: "text" });
			expect(printSession.serviceTierByFamily).toEqual({ anthropic: "priority" });
		}

		await resumeSaved(async (resumed, resumedSession) => {
			expect(resumed.planModeEnabled).toBe(true);
			expect(resumedSession.model?.id).toBe("claude-opus-4-5");
			expect(resumedSession.serviceTierByFamily).toEqual({ anthropic: "priority" });

			await resumed.handlePlanModeCommand();
			expect(resumed.planModeEnabled).toBe(false);
			expect(resumedSession.model?.id).toBe("claude-sonnet-4-5");
			expect(resumedSession.serviceTierByFamily).toEqual({});
		});
	});

	it("keeps the PLAN model and its tier when the transcript was opened over RPC, which left plan mode", async () => {
		await createHarness({
			settings: {
				"compaction.enabled": false,
				modelRoles: { default: "anthropic/claude-sonnet-4-5", plan: "anthropic/claude-opus-4-5" },
				modelRoleFast: { default: false, plan: true },
			},
		});
		await init();
		await mode.handlePlanModeCommand();
		// What opening the transcript over RPC runs.
		new RpcPlanController(session, async () => undefined);

		await resumeSaved((resumed, resumedSession) => {
			expect(resumed.planModeEnabled).toBe(false);
			expect(resumedSession.model?.id).toBe("claude-opus-4-5");
			expect(resumedSession.serviceTierByFamily).toEqual({ anthropic: "priority" });
		});
	});

	it.each([
		["standard", { default: true, smol: false }, {}],
		["Priority", { default: false, smol: true }, { anthropic: "priority" }],
	] as const)(
		"keeps a role picked while planning on its %s tier when PLAN was assigned after entry",
		async (_name, modelRoleFast, tiers) => {
			await createHarness({
				settings: {
					"compaction.enabled": false,
					modelRoles: { default: "anthropic/claude-sonnet-4-5", smol: "anthropic/claude-opus-4-5" },
					modelRoleFast,
				},
			});
			await init();
			session.setFastMode(modelRoleFast.default);
			expect(session.resolveRoleModelWithThinking("plan").model).toBeUndefined();
			await mode.handlePlanModeCommand();
			const switchModel = vi.spyOn(session, "setModelTemporary");
			session.settings.setModelRole("plan", "anthropic/claude-opus-4-5");
			await Promise.resolve();
			await switchModel.mock.results[0]!.value;
			await Promise.resolve();

			await session.setModel(findModel("claude-opus-4-5"), "smol", { applyRoleFast: true });
			await mode.handlePlanModeCommand();
			expect(mode.planModeEnabled).toBe(false);
			expect(session.model?.id).toBe("claude-opus-4-5");
			expect(session.serviceTierByFamily).toEqual(tiers);
		},
	);

	it("returns the pre-plan model and tier after a role switch while planning", async () => {
		await createHarness({
			settings: {
				"compaction.enabled": false,
				modelRoles: { smol: "anthropic/claude-opus-4-5", plan: "anthropic/claude-opus-4-5" },
				modelRoleFast: { smol: true, plan: true },
			},
		});
		await init();
		await mode.handlePlanModeCommand();
		await session.setModel(findModel("claude-opus-4-5"), "smol", { applyRoleFast: true });
		await mode.handlePlanModeCommand();
		expect(session.model?.id).toBe("claude-sonnet-4-5");
		expect(session.serviceTierByFamily).toEqual({});
	});

	it.each([
		["keeps a manual tier change made while planning when no role has a preference", {}, { anthropic: "priority" }],
		["returns the pre-plan tier over a manual change when a role has a preference", { plan: false }, {}],
	] as const)("%s", async (_name, modelRoleFast, tiers) => {
		await createHarness({
			settings: {
				"compaction.enabled": false,
				modelRoles: { plan: "anthropic/claude-opus-4-5" },
				modelRoleFast,
			},
		});
		await init();
		await mode.handlePlanModeCommand();
		session.setFastMode(true);
		await mode.handlePlanModeCommand();
		expect(session.model?.id).toBe("claude-sonnet-4-5");
		expect(session.serviceTierByFamily).toEqual(tiers);
	});

	it("returns the pre-plan model and tier when PLAN is cleared while planning", async () => {
		await createHarness({
			settings: {
				"compaction.enabled": false,
				modelRoles: { default: "anthropic/claude-sonnet-4-5", plan: "anthropic/claude-opus-4-5" },
				modelRoleFast: { plan: true },
			},
		});
		await init();
		await mode.handlePlanModeCommand();
		session.settings.setModelRole("plan", undefined);
		session.settings.setModelRoleFast("plan", undefined);
		await Promise.resolve();
		expect(session.serviceTierByFamily).toEqual({ anthropic: "priority" });
		await mode.handlePlanModeCommand();
		expect(session.model?.id).toBe("claude-sonnet-4-5");
		expect(session.serviceTierByFamily).toEqual({});
	});

	it("returns the pre-plan tier when the first preference is set on PLAN while planning on its model", async () => {
		await createHarness({
			settings: {
				"compaction.enabled": false,
				modelRoles: { default: "anthropic/claude-sonnet-4-5", plan: "anthropic/claude-sonnet-4-5" },
			},
		});
		await init();
		await mode.handlePlanModeCommand();
		session.settings.setModelRoleFast("plan", true);
		session.applyRoleFastMode("plan");
		expect(session.serviceTierByFamily).toEqual({ anthropic: "priority" });
		await mode.handlePlanModeCommand();
		expect(session.serviceTierByFamily).toEqual({});
	});

	it("does not write a planning session's pre-plan tier into the session it switches to", async () => {
		await createHarness({
			settings: {
				"compaction.enabled": false,
				modelRoles: { plan: "anthropic/claude-opus-4-5" },
				modelRoleFast: { plan: false },
			},
		});
		await init();
		session.setFastMode(true);
		await mode.handlePlanModeCommand();
		const target = SessionManager.create(harness!.dir, harness!.dir);
		await target.ensureOnDisk();
		const targetFile = target.getSessionFile()!;
		await target.close();
		expect(await session.switchSession(targetFile)).toBe(true);
		expect(mode.planModeEnabled).toBe(false);
		expect(session.serviceTierByFamily).toEqual({});
		expect(session.sessionManager.getEntries().some(entry => entry.type === "service_tier_change")).toBe(false);
	});

	it("keeps the tier of a role picked while planning when the resumed plan session journaled no pre-plan model", async () => {
		await createHarness({
			settings: {
				"compaction.enabled": false,
				modelRoles: {
					default: "anthropic/claude-sonnet-4-5",
					smol: "anthropic/claude-opus-4-5",
					plan: "anthropic/claude-sonnet-4-5",
				},
				modelRoleFast: { default: true, smol: false, plan: false },
			},
		});
		// What RPC plan mode saves.
		session.sessionManager.appendModeChange("plan", {
			planFilePath: "local://PLAN.md",
		});
		await init();
		expect(mode.planModeEnabled).toBe(true);

		await session.setModel(findModel("claude-opus-4-5"), "smol", { applyRoleFast: true });
		await mode.handlePlanModeCommand();
		expect(mode.planModeEnabled).toBe(false);
		expect(session.model?.id).toBe("claude-opus-4-5");
		expect(session.serviceTierByFamily).toEqual({});
	});

	it("keeps the PLAN model and its tier when a plan session resumes with plan.enabled off", async () => {
		await createHarness({
			settings: {
				"compaction.enabled": false,
				modelRoles: { default: "anthropic/claude-sonnet-4-5", plan: "anthropic/claude-opus-4-5" },
				modelRoleFast: { default: false, plan: true },
			},
		});
		await init();
		await mode.handlePlanModeCommand();
		cfgPlanEnabled.set(session.settings, false);
		await resumeSaved((resumed, resumedSession) => {
			expect(resumed.planModeEnabled).toBe(false);
			expect(resumedSession.model?.id).toBe("claude-opus-4-5");
			expect(resumedSession.serviceTierByFamily).toEqual({ anthropic: "priority" });
		});
	});

	it.each([true, false])(
		"keeps an explicit launch tier over the journaled one when a plan session resumes with plan.enabled %p",
		async enabled => {
			await createHarness({
				settings: {
					"compaction.enabled": false,
					modelRoles: { default: "anthropic/claude-sonnet-4-5", plan: "anthropic/claude-sonnet-4-5" },
					modelRoleFast: { plan: true },
				},
			});
			await init();
			session.setFastMode(true);
			await mode.handlePlanModeCommand();
			await session.sessionManager.ensureOnDisk();
			await session.sessionManager.flush();
			const planFile = session.sessionFile!;
			cfgPlanEnabled.set(session.settings, enabled);

			// Launch opens the transcript with an option that turns the family's tier off.
			const resumedSession = new AgentSession({
				agent: new Agent({
					initialState: { model: harness!.model, systemPrompt: ["Test"], tools: [], messages: [] },
				}),
				sessionManager: await SessionManager.open(planFile, harness!.dir),
				settings: session.settings,
				modelRegistry: harness!.modelRegistry,
				serviceTierByFamily: {},
				explicitServiceTierFamilies: ["anthropic"],
			});
			const resumed = new InteractiveMode(
				resumedSession,
				"test",
				undefined,
				undefined,
				undefined,
				undefined,
				createModeTerminal().frame,
			);
			try {
				await resumed.init({ suppressWelcomeIntro: true });
				expect(resumed.planModeEnabled).toBe(enabled);
				if (enabled) await resumed.handlePlanModeCommand();
				expect(resumedSession.serviceTierByFamily).toEqual({});
			} finally {
				resumed.stop();
				await resumed.shell.stop();
				await resumedSession.dispose();
			}
		},
	);

	it.each([
		["a fast role fast", "claude-sonnet-4-5", true, [], { anthropic: "priority" }],
		["a fast role fast after a separate plan model", "claude-opus-4-5", true, [], { anthropic: "priority" }],
		["a standard role standard", "claude-sonnet-4-5", false, [], {}],
		[
			"a family an explicit launch tier pins as it was",
			"claude-sonnet-4-5",
			false,
			["anthropic"],
			{ anthropic: "priority" },
		],
	] as const)("/new while planning starts %s, whatever /fast was set to", async (_name, plan, fast, pinned, tiers) => {
		await createHarness({
			settings: {
				"compaction.enabled": false,
				modelRoles: { default: "anthropic/claude-sonnet-4-5", plan: `anthropic/${plan}` },
				modelRoleFast: { default: fast },
			},
			config: { seedRoleFast: true, explicitServiceTierFamilies: pinned },
		});
		await init();
		session.setFastMode(!fast);
		await mode.handlePlanModeCommand();
		expect(session.model?.id).toBe(plan);

		expect(await session.newSession()).toBe(true);
		expect(mode.planModeEnabled).toBe(false);
		expect(session.model?.id).toBe("claude-sonnet-4-5");
		expect(session.serviceTierByFamily).toEqual(tiers);
		// A resume of the new transcript restores the same tier and role.
		expect(session.sessionManager.buildSessionContext().serviceTier ?? {}).toEqual(tiers);
		expect(session.sessionManager.getLastModelChangeRole()).toBe("default");
	});

	it("restores the pre-plan model and thinking level when /new leaves plan mode on a plan-role model", async () => {
		await createHarness({ settings: { "compaction.enabled": false } });
		session.settings.setModelRole("plan", "anthropic/claude-opus-4-5:high");
		await init();
		session.setThinkingLevel(Effort.Low);
		await mode.handlePlanModeCommand();
		expect(session.model?.id).toBe("claude-opus-4-5");
		expect(session.configuredThinkingLevel()).toBe(Effort.High);

		expect(await session.newSession()).toBe(true);
		expect(mode.planModeEnabled).toBe(false);
		expect(session.model?.id).toBe("claude-sonnet-4-5");
		expect(session.configuredThinkingLevel()).toBe(Effort.Low);
	});

	it.each([
		["the default role", undefined, "default"],
		["a manual pick", "claude-sonnet-4-6", "temporary"],
	] as const)("returns to %s when plan mode with its own model ends", async (_name, picked, role) => {
		await createHarness({ settings: { "compaction.enabled": false } });
		session.settings.setModelRole("plan", "anthropic/claude-opus-4-5");
		await init();
		if (picked) await session.setModelTemporary(findModel(picked));
		const before = session.model?.id;

		await mode.handlePlanModeCommand();
		expect(session.model?.id).toBe("claude-opus-4-5");
		await mode.handlePlanModeCommand();

		expect(session.model?.id).toBe(before!);
		expect(session.sessionManager.getLastModelChangeRole()).toBe(role);
	});

	it("keeps a mid-plan model change when no plan role is configured", async () => {
		await createHarness({ settings: { "compaction.enabled": false } });
		await mode.handlePlanModeCommand();
		expect(mode.planModeEnabled).toBe(true);
		await session.setModelTemporary(findModel("claude-opus-4-5"), Effort.High);

		await mode.handlePlanModeCommand();
		expect(mode.planModeEnabled).toBe(false);
		expect(session.model?.id).toBe("claude-opus-4-5");
		expect(session.configuredThinkingLevel()).toBe(Effort.High);
	});

	it("does not switch to the plan-role model after exit when the entry switch was deferred by streaming", async () => {
		await createHarness();
		// Streaming throughout entry queues the plan-model switch instead of applying it.
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => true });
		vi.spyOn(session, "resolveRoleModelWithThinking").mockReturnValue({
			model: findModel("claude-haiku-4-5"),
			thinkingLevel: undefined,
			explicitThinkingLevel: false,
			warning: undefined,
		});
		vi.spyOn(session, "sendPlanModeContext").mockResolvedValue(undefined);
		const setModel = vi.spyOn(session, "setModelTemporary").mockResolvedValue(undefined);

		await mode.handlePlanModeCommand();
		expect(mode.planModeEnabled).toBe(true);
		vi.spyOn(mode, "showHookConfirm").mockResolvedValue(true);
		await mode.handlePlanModeCommand();
		expect(mode.planModeEnabled).toBe(false);

		// Stream end flushes queued switches; the plan-role one must have been discarded on exit.
		await mode.flushPendingModelSwitch();
		expect(setModel).not.toHaveBeenCalled();
	});

	it("applies a plan-role reassignment, but discards one streaming deferred until the role returned", async () => {
		await createHarness();
		await init();
		await mode.handlePlanModeCommand();
		const original = session.model!;
		const replacement = findModel(original.id === "claude-haiku-4-5" ? "claude-opus-4-5" : "claude-haiku-4-5");
		const setModel = vi.spyOn(session, "setModelTemporary").mockResolvedValue(undefined);
		session.settings.setModelRole("plan", `anthropic/${replacement.id}`);
		await Promise.resolve();
		expect(setModel).toHaveBeenCalledWith(replacement, undefined);

		setModel.mockClear();
		let streaming = true;
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => streaming });
		session.settings.setModelRole("plan", `anthropic/claude-sonnet-4-5`);
		session.settings.setModelRole("plan", `anthropic/${original.id}`);
		streaming = false;
		await mode.flushPendingModelSwitch();
		expect(setModel).not.toHaveBeenCalled();
	});

	it.each([false, true])("applies PLAN fast on a cross-family reassignment (deferred: %p)", async deferred => {
		await createHarness({
			settings: { modelRoles: { plan: "anthropic/claude-sonnet-4-5" }, modelRoleFast: { plan: true } },
		});
		await init();
		await mode.handlePlanModeCommand();
		let streaming = deferred;
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => streaming });
		const switchModel = vi.spyOn(session, "setModelTemporary");
		session.settings.setModelRole("plan", "openai/gpt-5.5");
		await Promise.resolve();
		if (deferred) {
			expect(session.serviceTierByFamily.openai).toBeUndefined();
			streaming = false;
			await mode.flushPendingModelSwitch();
		} else {
			await switchModel.mock.results[0]!.value;
		}
		expect(session.model?.id).toBe("gpt-5.5");
		expect(session.serviceTierByFamily.openai).toBe("priority");
	});

	it("does not enter plan mode when plan.enabled is false", async () => {
		await createHarness();
		cfgPlanEnabled.set(session.settings, false);
		const warning = vi.spyOn(mode, "showWarning").mockImplementation(() => {});

		await mode.handlePlanModeCommand();
		expect(mode.planModeEnabled).toBe(false);
		expect(warning).toHaveBeenCalledWith("Plan mode is disabled. Enable it in settings (plan.enabled).");
	});

	const lateTools = {
		/** MCP discovery after startup mounts a discoverable tool. */
		MCP: async () => {
			const tool = makeMcpTool();
			await session.refreshMCPTools([tool]);
			expect(session.getMountedToolCommandNames()).toContain(tool.name);
			return tool.name;
		},
		/** A startup-deferred extension registers and enables its tool. */
		extension: async (toolCommands: ToolCommandState) => {
			const tool = makeTool("deferred_extension_tool");
			toolCommands.tools.set(tool.name, tool);
			await session.setActiveToolPresentation(
				[...session.getEnabledToolNames(), tool.name],
				[...session.getMountedToolCommandNames(), tool.name],
			);
			return tool.name;
		},
	};

	it.each([
		["MCP", "exiting plan mode"],
		["MCP", "approving the plan"],
		["extension", "exiting plan mode"],
		["extension", "approving the plan"],
	] as const)("keeps %s tools added after startup when %s", async (source, leave) => {
		const toolCommands = await createHarness({ settings: STARTUP, write: "builtin-active", toolCommands: true });
		await init();
		const name = await lateTools[source](toolCommands);
		expect(session.getEnabledToolNames()).toContain(name);

		if (leave === "exiting plan mode") await mode.handlePlanModeCommand();
		else await approvePlan();

		expect(mode.planModeEnabled).toBe(false);
		expect(session.getEnabledToolNames()).toContain(name);
		expect(resolveToolCommand(toolCommands, name)).toBeDefined();
	});

	it("keeps plan mode and its tool presentation retryable when tool or model restoration fails", async () => {
		const planSelected = makeTool("plan_selected");
		const mcpTool = makeMcpTool();
		const toolCommands = await createHarness({
			settings: { ...STARTUP, modelRoles: { plan: "anthropic/claude-haiku-4-5:high" } },
			write: "builtin",
			extraTools: [planSelected],
			toolCommands: true,
		});
		const previousModelId = session.model?.id;
		await init();
		await session.refreshMCPTools([mcpTool]);
		await session.setActiveToolsByName([...session.getEnabledToolNames(), planSelected.name]);
		const planState = () => ({
			model: session.model?.id,
			thinking: session.configuredThinkingLevel(),
			enabled: session.getEnabledToolNames(),
			active: session.getActiveToolNames(),
			mounted: session.getMountedToolCommandNames(),
			mountedInState: toolCommands.mountedNames.has(mcpTool.name),
		});
		const before = planState();
		expect(before).toMatchObject({
			model: "claude-haiku-4-5",
			thinking: Effort.High,
			active: ["read", "bash", "write", planSelected.name],
			mounted: [mcpTool.name],
			mountedInState: true,
		});
		async function expectRetryableExit(error: string): Promise<void> {
			await expect(mode.handlePlanModeCommand()).rejects.toThrow(error);
			expect(mode.planModeEnabled).toBe(true);
			expect(session.getPlanModeState()?.enabled).toBe(true);
			expect(session.peekPlanProposalHandler()).toBeDefined();
			expect(planState()).toEqual(before);
		}

		rebuild.fail = true;
		await expectRetryableExit("rebuild failed");
		rebuild.fail = false;
		const setModelTemporary = session.setModelTemporary.bind(session);
		const restoreModel = vi.spyOn(session, "setModelTemporary").mockImplementationOnce(async (...args) => {
			await setModelTemporary(...args);
			throw new Error("model restore failed after switch");
		});
		await expectRetryableExit("model restore failed after switch");

		restoreModel.mockRestore();
		await mode.handlePlanModeCommand();
		expect(mode.planModeEnabled).toBe(false);
		expect(session.getPlanModeState()).toBeUndefined();
		expect(session.model?.id).toBe(previousModelId);
		// Plan-only selections (write included) go; the live MCP tool stays mounted as a command.
		expect(session.getActiveToolNames()).toEqual(["read", "bash"]);
		expect(session.getMountedToolCommandNames()).toEqual([mcpTool.name]);
		expect(resolveToolCommand(toolCommands, mcpTool.name)).toBeDefined();
	});

	it("clears old plan UI state when target-session reconciliation restore fails", async () => {
		await createHarness({ settings: STARTUP, write: "builtin" });
		await init();
		expect(session.peekPlanProposalHandler()).toBeDefined();
		const target = SessionManager.create(harness!.dir, path.join(harness!.dir, "target-sessions"));
		await target.flush();
		const targetFile = target.getSessionFile()!;
		await target.close();
		const callsBeforeSwitch = rebuild.calls;
		rebuild.fail = true;

		await expect(session.switchSession(targetFile)).resolves.toBe(true);
		expect(session.sessionFile).toBe(targetFile);
		expect(rebuild.calls).toBeGreaterThan(callsBeforeSwitch);
		expect(mode.planModeEnabled).toBe(false);
		expect(session.getPlanModeState()).toBeUndefined();
		expect(session.peekPlanProposalHandler()).toBeUndefined();
	});

	const PLAN_ROLE = { ...STARTUP, modelRoles: { plan: "anthropic/claude-sonnet-4-6" } };

	// An internal reset (/clear) leaves plan mode despite plan.defaultOnStartup (#14653);
	// /new starts a fresh session that the setting puts back into plan mode (#15627).
	it.each([
		["handleClearCommand", "none", ["read"], "claude-sonnet-4-5"],
		["handleNewCommand", "plan", ["read", "write"], "claude-sonnet-4-6"],
	] as const)("%s starts a session in mode %s", async (command, sessionMode, tools, modelId) => {
		await createHarness({ settings: PLAN_ROLE, write: "builtin" });
		await init();
		expect(mode.planModeEnabled).toBe(true);
		expect(session.model?.id).toBe("claude-sonnet-4-6");
		const previousFile = session.sessionFile;

		await mode[command]();
		const planning = sessionMode === "plan";
		expect(session.sessionFile).not.toBe(previousFile);
		expect(session.sessionManager.buildSessionContext().mode).toBe(sessionMode);
		expect(mode.planModeEnabled).toBe(planning);
		expect(session.getPlanModeState()?.enabled === true).toBe(planning);
		expect(session.peekPlanProposalHandler() !== undefined).toBe(planning);
		expect(session.getActiveToolNames()).toEqual([...tools]);
		expect(session.model?.id).toBe(modelId);
	});

	it("preserves the restored model when resuming an active plan session", async () => {
		await createHarness({ settings: { ...PLAN_ROLE, "plan.defaultOnStartup": false } });
		mode.sessionManager.appendModelChange("anthropic/claude-sonnet-4-5");
		mode.sessionManager.appendModeChange("plan", { planFilePath: "local://PLAN.md" });
		mode.sessionManager.appendMessage({ role: "user", content: "prior plan turn", timestamp: Date.now() });

		await init();
		expect(mode.planModeEnabled).toBe(true);
		expect(session.model?.id).toBe("claude-sonnet-4-5");
	});

	it("treats a saved plan pause as off, even with plan enabled by default", async () => {
		await createHarness({ settings: STARTUP });
		mode.sessionManager.appendModeChange("plan", { planFilePath: "local://PLAN.md" });
		mode.sessionManager.appendModeChange("plan_paused");

		await init();

		expect(mode.sessionManager.buildSessionContext().mode).toBe("none");
		expect(session.getPlanModeState()).toBeUndefined();
		await mode.handlePlanModeCommand();
		expect(session.getPlanModeState()?.enabled).toBe(true);
	});

	it("decides startup entry from settings and persisted entries alone, without a TUI", () => {
		const manager = (...extra: ((manager: SessionManager) => void)[]) => {
			const created = SessionManager.inMemory(process.cwd());
			created.appendModelChange("anthropic/claude-sonnet-4-5");
			created.appendThinkingLevelChange("medium");
			created.appendCustomEntry("my-extension-state", { foo: "bar" });
			for (const append of extra) append(created);
			return created;
		};
		const decide = (sessionManager: SessionManager, overrides: Record<string, unknown> = STARTUP) =>
			shouldEnterPlanModeOnStartup(sessionManager, Settings.isolated(overrides));
		expect(decide(manager())).toBe(true);
		expect(decide(manager(), { "compaction.enabled": false })).toBe(false);
		expect(decide(manager(), { ...STARTUP, "plan.enabled": false })).toBe(false);
		expect(decide(manager(m => m.appendMessage({ role: "user", content: "hi", timestamp: Date.now() })))).toBe(false);
		expect(decide(manager(m => m.appendCompaction("prior summary", undefined, "first-kept", 1000)))).toBe(false);
		const explicitMode = manager(
			m => m.appendModeChange("plan", { planFilePath: "local://PLAN.md" }),
			m => m.appendModeChange("none"),
		);
		expect(decide(explicitMode)).toBe(false);
	});
});
