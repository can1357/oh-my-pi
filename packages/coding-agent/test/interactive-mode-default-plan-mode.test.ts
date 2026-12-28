import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { Effort } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import * as autoPrewalkClassifier from "@oh-my-pi/pi-coding-agent/auto-prewalk/classifier";
import * as autoThinkingClassifier from "@oh-my-pi/pi-coding-agent/auto-thinking/classifier";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgStartupQuiet } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { cfgPlanEnabled } from "@oh-my-pi/pi-coding-agent/plan-mode/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgDefaultThinkingLevel } from "@oh-my-pi/pi-coding-agent/session/settings";
import { resolveExactModelIdentity } from "../src/config/model-resolver";
import type { CustomTool } from "../src/extensibility/custom-tools/types";
import { resolveLocalUrlToPath } from "../src/internal-urls";
import { SelectorController } from "../src/modes/controllers/selector-controller";
import { InteractiveMode, shouldEnterPlanModeOnStartup } from "../src/modes/interactive-mode";
import { resolveToolCommand, type ToolCommandState } from "../src/tools/tool-commands";
import { AUTO_THINKING } from "../src/thinking/levels";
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
			}),
		});
		({ mode, session } = harness);
		return toolCommands;
	}

	const init = () => mode.init({ suppressWelcomeIntro: true });

	const findModel = (id: string) => session.modelRegistry.find("anthropic", id)!;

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

	it.each(["the same process", "a reopened session"])(
		"keeps the requested effort across a plan round trip in %s",
		async where => {
			await createHarness({
				settings: { "compaction.enabled": false, modelRoles: { plan: "anthropic/claude-opus-4-5:low" } },
			});
			await session.setModelTemporary(findModel("claude-opus-5-6"), Effort.Max);
			await session.setModelTemporary(findModel("claude-sonnet-4-6"));
			await mode.handlePlanModeCommand();
			expect(session.model?.id).toBe("claude-opus-4-5");

			let leaving = mode;
			if (where === "a reopened session") {
				mode.stop();
				leaving = new InteractiveMode(
					session,
					"test",
					undefined,
					undefined,
					undefined,
					undefined,
					createModeTerminal().frame,
				);
				await leaving.init({ suppressWelcomeIntro: true });
			}
			await leaving.handlePlanModeCommand();
			if (leaving !== mode) leaving.stop();
			expect(session.model?.id).toBe("claude-sonnet-4-6");
			expect(session.configuredThinkingLevel()).toBe(Effort.High);

			await session.setModelTemporary(findModel("claude-opus-5-6"));
			expect(session.configuredThinkingLevel()).toBe(Effort.Max);
		},
	);

	it("starts later switches from the effort asked for before planning when a reopened session lost that model", async () => {
		await createHarness({ settings: { "compaction.enabled": false } });
		await session.setModelTemporary(findModel("claude-opus-4-5"), Effort.Low);
		session.sessionManager.appendModeChange("plan", {
			planFilePath: "local://PLAN.md",
			prePlanModelIdentity: "anthropic/claude-retired",
			prePlanThinkingLevel: "auto",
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
		await resumed.handlePlanModeCommand();
		resumed.stop();
		expect([session.model?.id, session.configuredThinkingLevel()]).toEqual(["claude-opus-4-5", Effort.Low]);

		await session.setModelTemporary(findModel("claude-opus-5-6"));
		expect(session.configuredThinkingLevel()).toBe("auto");
	});

	it("keeps auto across a plan round trip made on a retry fallback with its own level", async () => {
		await createHarness({
			settings: {
				"compaction.enabled": false,
				"retry.baseDelayMs": 1,
				"retry.fallbackChains": { default: ["anthropic/claude-sonnet-4-6:low"] },
				modelRoles: { default: "anthropic/claude-sonnet-4-5", plan: "anthropic/claude-opus-4-5" },
			},
		});
		vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Medium);
		const mock = createMockModel({
			responses: [{ throw: "overloaded_error: provider returned error 503" }, { content: ["ok"] }],
		});
		session.agent.streamFn = mock.stream;
		session.pickThinkingLevel("auto");
		await session.prompt("Fall back");
		await session.waitForIdle();
		expect([session.model?.id, session.configuredThinkingLevel()]).toEqual(["claude-sonnet-4-6", Effort.Low]);

		await mode.handlePlanModeCommand();
		expect(session.model?.id).toBe("claude-opus-4-5");
		await mode.handlePlanModeCommand();
		expect([session.model?.id, session.configuredThinkingLevel()]).toEqual(["claude-sonnet-4-6", Effort.Low]);

		await session.setModelTemporary(findModel("claude-opus-5-6"));
		expect(session.configuredThinkingLevel()).toBe("auto");
	});

	it.each(["planning on another model", "planning on the same model", "reopening the session"])(
		"ends chillax with a task auto-prewalk moved, also after %s",
		async after => {
			const target = "claude-sonnet-5-5";
			const reopens = after === "reopening the session";
			const planModel = after === "planning on the same model" ? target : "claude-opus-5-6";
			await createHarness({
				settings: {
					"compaction.enabled": false,
					"prewalk.enabled": false,
					"prewalk.auto": "on",
					"prewalk.autoTarget": `anthropic/${target}:high`,
					modelRoles: { plan: `anthropic/${planModel}:high` },
				},
				write: "builtin-active",
			});
			session.pickThinkingLevel(Effort.High);
			const route = (arm: boolean): autoPrewalkClassifier.AutoPrewalkDecision => ({
				route: arm ? "prewalk" : "direct",
				probabilities: { prewalk: arm ? 1 : 0, primary: 0, direct: arm ? 0 : 1 },
				confidence: 1,
				arm,
			});
			vi.spyOn(autoPrewalkClassifier, "classifyAutoPrewalk")
				.mockResolvedValueOnce(route(true))
				.mockResolvedValue(route(false));
			const mock = createMockModel({
				responses: [
					{ content: [{ type: "toolCall", id: "write", name: "write", arguments: {} }], stopReason: "toolUse" },
					{ content: ["handed off"] },
					{ content: ["relaxed"] },
					{ content: ["next"] },
				],
			});
			const ran: [string, string | undefined][] = [];
			session.agent.streamFn = async (model, context, options) => {
				ran.push([model.id, session.agent.state.thinkingLevel]);
				if (ran.length === 2) await session.steer("chillax, wrap it up");
				return mock.stream(model, context, options);
			};
			await session.prompt("fix the stale cursor in the sync engine");
			await session.waitForIdle();
			expect(ran).toEqual([
				["claude-sonnet-4-5", Effort.High],
				[target, Effort.High],
				[target, Effort.Low],
			]);

			if (reopens) {
				await session.sessionManager.flush();
				expect(await session.switchSession(session.sessionFile!)).toBe(true);
				expect([session.model?.id, session.configuredThinkingLevel()]).toEqual([target, Effort.High]);
				return;
			}
			await mode.handlePlanModeCommand();
			const planning = [session.model?.id, session.thinkingLevel];
			await mode.handlePlanModeCommand();
			await session.prompt("the next task");
			expect(ran.at(-1)).toEqual([target, Effort.High]);
			// The plan role's level is no pick, so the cap stayed until that task.
			expect(planning).toEqual([planModel, Effort.Low]);
		},
	);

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

	it("keeps the effort asked for before planning when a deferred restore finds that model without credentials", async () => {
		await createHarness({
			settings: { "compaction.enabled": false, modelRoles: { plan: "anthropic/claude-opus-4-5:low" } },
		});
		await session.setModelTemporary(findModel("claude-sonnet-4-6"), Effort.High);
		await mode.handlePlanModeCommand();
		let streaming = true;
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => streaming });
		vi.spyOn(mode, "showHookConfirm").mockResolvedValue(true);
		await mode.handlePlanModeCommand();
		expect(mode.planModeEnabled).toBe(false);
		streaming = false;
		const { modelRegistry } = session;
		const hasAuth = modelRegistry.hasConfiguredAuth.bind(modelRegistry);
		vi.spyOn(modelRegistry, "hasConfiguredAuth").mockImplementation(
			model => model.id !== "claude-sonnet-4-6" && hasAuth(model),
		);

		await mode.flushPendingModelSwitch();
		expect([session.model?.id, session.configuredThinkingLevel()]).toEqual(["claude-opus-4-5", Effort.Low]);
		await session.setModelTemporary(findModel("claude-opus-5-6"));
		expect(session.configuredThinkingLevel()).toBe(Effort.High);
	});

	it.each([
		{ chosen: undefined, runs: Effort.High, reopened: false },
		{ chosen: undefined, runs: Effort.High, reopened: true },
		{ chosen: Effort.Medium, runs: Effort.Medium, reopened: false },
		// The level the role already set is still the user's own once picked.
		{ chosen: Effort.Low, runs: Effort.Low, reopened: false },
		{ chosen: Effort.Low, runs: Effort.Low, reopened: true },
		{ chosen: Effort.Low, runs: Effort.Low, reopened: false, asDefault: true },
	])(
		"runs a plan role reassigned without a level at $runs (chosen: $chosen, reopened: $reopened, as default: $asDefault)",
		async row => {
			const { chosen, runs, reopened, asDefault } = row;
			await createHarness({
				settings: { "compaction.enabled": false, modelRoles: { plan: "anthropic/claude-opus-4-5:low" } },
			});
			await init();
			await session.setModelTemporary(findModel("claude-sonnet-4-6"), Effort.High);
			await mode.handlePlanModeCommand();
			expect(session.configuredThinkingLevel()).toBe(Effort.Low);
			if (chosen && asDefault) {
				new SelectorController(mode).handleSettingChange(cfgDefaultThinkingLevel.id, chosen);
			} else if (chosen) session.pickThinkingLevel(chosen);
			if (reopened) {
				mode.stop();
				mode = new InteractiveMode(
					session,
					"test",
					undefined,
					undefined,
					undefined,
					undefined,
					createModeTerminal().frame,
				);
				await mode.init({ suppressWelcomeIntro: true });
				expect(mode.planModeEnabled).toBe(true);
			}

			const switched = Promise.withResolvers<void>();
			session.subscribe(event => {
				if (event.type === "thinking_level_changed" || event.type === "model_changed") switched.resolve();
			});
			try {
				session.settings.setModelRole("plan", "anthropic/claude-opus-5-6");
				await switched.promise;
				await Bun.sleep(0);
				expect([session.model?.id, session.configuredThinkingLevel()]).toEqual(["claude-opus-5-6", runs]);
			} finally {
				// The harness disposes only the mode it created.
				if (reopened) mode.stop();
			}
		},
	);

	it("keeps the level chillax pinned while planning when the plan role already ran at it and is reassigned", async () => {
		await createHarness({
			settings: { "compaction.enabled": false, modelRoles: { plan: "anthropic/claude-opus-5-6:low" } },
		});
		await init();
		await session.setModelTemporary(findModel("claude-sonnet-4-6"), Effort.High);
		await mode.handlePlanModeCommand();
		const mock = createMockModel({ responses: [{ content: ["planned"] }, { content: ["next"] }] });
		const ran: [string, string | undefined][] = [];
		session.agent.streamFn = (model, context, options) => {
			ran.push([model.id, session.agent.state.thinkingLevel]);
			return mock.stream(model, context, options);
		};
		await session.prompt("chillax, plan the change");
		await session.waitForIdle();

		// A deferred switch, so the flush below is what applies it.
		let streaming = true;
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => streaming });
		session.settings.setModelRole("plan", "anthropic/claude-sonnet-5-5");
		await Promise.resolve();
		streaming = false;
		await mode.flushPendingModelSwitch();
		Reflect.deleteProperty(session, "isStreaming");

		await session.prompt("the next task");
		await session.waitForIdle();
		expect(ran).toEqual([
			["claude-opus-5-6", Effort.Low],
			["claude-sonnet-5-5", Effort.Low],
		]);
	});

	it.each([
		{ said: "while planning", before: false, picked: undefined, back: Effort.High },
		{ said: "before and while planning", before: true, picked: undefined, back: Effort.Low },
		{ said: "while planning, before a pick", before: false, picked: Effort.XHigh, back: Effort.XHigh },
	])("switches back at $back after planning on the same model with chillax said $said", async row => {
		await createHarness({
			settings: { "compaction.enabled": false, modelRoles: { plan: "anthropic/claude-opus-5-6:medium" } },
		});
		await init();
		const mock = createMockModel({ handler: () => ({ content: ["ok"] }) });
		session.agent.streamFn = mock.stream;
		const opus = findModel("claude-opus-5-6");
		await session.setModelTemporary(opus, Effort.High);
		if (row.before) await session.prompt("chillax, look around");
		await mode.handlePlanModeCommand();
		await session.prompt("chillax, plan the change");
		await session.waitForIdle();
		expect(session.thinkingLevel).toBe(Effort.Low);
		if (row.picked) session.pickThinkingLevel(row.picked);
		await mode.handlePlanModeCommand();
		expect(mode.planModeEnabled).toBe(false);
		// What the next task starts at; until then chillax caps whatever runs.
		expect(session.selectedThinkingLevel()).toBe(row.before ? Effort.Low : Effort.High);

		await session.setModelTemporary(findModel("claude-sonnet-4-6"), Effort.Medium);
		await session.setModelTemporary(opus);
		expect(session.configuredThinkingLevel()).toBe(row.back);
	});

	it("lowers a separate plan model whose role names the lowest level, also after an earlier chillax on it", async () => {
		await createHarness({
			settings: {
				"compaction.enabled": false,
				modelRoles: {
					default: "anthropic/claude-sonnet-4-6",
					smol: "anthropic/claude-opus-5-6:auto",
					plan: "anthropic/claude-opus-5-6:low",
				},
			},
		});
		await init();
		session.agent.streamFn = createMockModel({ handler: () => ({ content: ["ok"] }) }).stream;
		const [opus, other] = [findModel("claude-opus-5-6"), findModel("claude-sonnet-4-6")];
		await session.setModelTemporary(opus, AUTO_THINKING);
		await session.setModelTemporary(other, Effort.High);
		await session.cycleRoleModels(["default", "smol"]);
		await session.prompt("chillax, wrap it up");
		await session.waitForIdle();
		await session.setModelTemporary(other);

		await mode.handlePlanModeCommand();
		expect([session.model?.id, session.selectedThinkingLevel()]).toEqual([opus.id, Effort.Low]);
		await session.prompt("chillax, plan the change");
		await session.waitForIdle();
		await mode.handlePlanModeCommand();
		expect(session.model?.id).toBe(other.id);

		await session.setModelTemporary(opus);
		expect(session.configuredThinkingLevel()).toBe(Effort.Low);
	});

	it("runs a reassigned plan model at its remembered effort and leaves planning at the one asked for", async () => {
		await createHarness({
			settings: { "compaction.enabled": false, modelRoles: { plan: "anthropic/claude-opus-4-5:low" } },
		});
		await init();
		const [before, planner] = [findModel("claude-sonnet-4-6"), "claude-opus-5-6"];
		await session.setModelTemporary(findModel(planner), Effort.Medium);
		await session.setModelTemporary(before, Effort.Max);
		await mode.handlePlanModeCommand();
		expect(session.configuredThinkingLevel()).toBe(Effort.Low);

		const switched = Promise.withResolvers<void>();
		const unsubscribe = session.subscribe(event => {
			if (event.type === "model_changed") switched.resolve();
		});
		session.settings.setModelRole("plan", `anthropic/${planner}`);
		await switched.promise;
		await Bun.sleep(0);
		unsubscribe();
		expect([session.model?.id, session.configuredThinkingLevel()]).toEqual([planner, Effort.Medium]);

		vi.spyOn(mode, "showHookConfirm").mockResolvedValue(true);
		await mode.handlePlanModeCommand();
		expect([session.model?.id, session.configuredThinkingLevel()]).toEqual([before.id, Effort.High]);
		expect(session.requestedThinkingLevel()).toBe(Effort.Max);
	});

	it.each([
		{ name: "the pre-plan effort", runs: Effort.XHigh },
		{ name: "the pre-plan effort after a reopen", reopened: true, runs: Effort.XHigh },
		{ name: "the effort picked on the first planner", pick: "before" as const, runs: Effort.Low },
		{ name: "the effort picked while the switch settled", pick: "during" as const, runs: Effort.Low },
		{
			name: "the effort picked on the first planner after a reopen",
			pick: "before" as const,
			reopened: true,
			runs: Effort.Low,
		},
	])("starts a second reassigned plan model from $name, not from the first one's remembered effort", async row => {
		await createHarness({
			settings: { "compaction.enabled": false, modelRoles: { plan: "anthropic/claude-opus-4-5:low" } },
		});
		await init();
		const reassign = async (id: string) => {
			const switched = Promise.withResolvers<void>();
			const unsubscribe = session.subscribe(event => {
				if (event.type !== "model_changed") return;
				if (row.pick === "during" && id === "claude-opus-5-6") session.pickThinkingLevel(Effort.Low);
				switched.resolve();
			});
			session.settings.setModelRole("plan", `anthropic/${id}`);
			await switched.promise;
			await Bun.sleep(0);
			unsubscribe();
			expect(session.model?.id).toBe(id);
		};
		await session.setModelTemporary(findModel("claude-opus-5-6"), Effort.Medium);
		await session.setModelTemporary(findModel("claude-sonnet-4-6"), Effort.Max);
		await mode.handlePlanModeCommand();
		if (row.pick === "before") {
			session.settings.setModelRole("plan", "anthropic/claude-opus-4-5:medium");
			await Bun.sleep(0);
			session.pickThinkingLevel(Effort.Low);
		}

		await reassign("claude-opus-5-6");
		expect(session.configuredThinkingLevel()).toBe(row.pick === "during" ? Effort.Low : Effort.Medium);
		if (row.reopened) {
			mode.stop();
			mode = new InteractiveMode(
				session,
				"test",
				undefined,
				undefined,
				undefined,
				undefined,
				createModeTerminal().frame,
			);
			await mode.init({ suppressWelcomeIntro: true });
			expect(mode.planModeEnabled).toBe(true);
		}
		try {
			await reassign("claude-sonnet-4-5");
			expect(session.configuredThinkingLevel()).toBe(row.runs);
		} finally {
			// The harness disposes only the mode it created.
			if (row.reopened) mode.stop();
		}
	});

	it("starts from the effort asked for before planning when the plan role is reassigned while the last switch settles", async () => {
		await createHarness({
			settings: { "compaction.enabled": false, modelRoles: { plan: "anthropic/claude-opus-4-5:low" } },
		});
		await init();
		await session.setModelTemporary(findModel("claude-opus-5-6"), Effort.Medium);
		await session.setModelTemporary(findModel("claude-sonnet-4-6"), Effort.Max);
		await mode.handlePlanModeCommand();

		const switched = Promise.withResolvers<void>();
		const unsubscribe = session.subscribe(event => {
			if (event.type !== "model_changed") return;
			if (session.model?.id === "claude-opus-5-6") {
				session.settings.setModelRole("plan", "anthropic/claude-sonnet-4-5");
			} else if (session.model?.id === "claude-sonnet-4-5") switched.resolve();
		});
		session.settings.setModelRole("plan", "anthropic/claude-opus-5-6");
		await switched.promise;
		unsubscribe();
		await Bun.sleep(0);
		expect([session.model?.id, session.configuredThinkingLevel()]).toEqual(["claude-sonnet-4-5", Effort.XHigh]);
		expect(session.requestedThinkingLevel()).toBe(Effort.Max);

		// The overlap leaves nothing behind that the next reassignment takes for the user's pick.
		session.settings.setModelRole("plan", "anthropic/claude-opus-5-6");
		await Bun.sleep(0);
		session.settings.setModelRole("plan", "anthropic/claude-sonnet-4-5");
		await Bun.sleep(0);
		expect([session.model?.id, session.requestedThinkingLevel()]).toEqual(["claude-sonnet-4-5", Effort.Max]);
	});

	it("starts from the effort asked for before planning when the plan role is reassigned twice while streaming", async () => {
		await createHarness({
			settings: { "compaction.enabled": false, modelRoles: { plan: "anthropic/claude-opus-4-5:low" } },
		});
		await init();
		await session.setModelTemporary(findModel("claude-sonnet-4-6"), Effort.High);
		await mode.handlePlanModeCommand();
		let streaming = true;
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => streaming });
		// Role listeners run in a microtask; each reassignment must defer its own switch.
		session.settings.setModelRole("plan", "anthropic/claude-sonnet-4-5");
		await Promise.resolve();
		session.settings.setModelRole("plan", "anthropic/claude-opus-5-6");
		await Promise.resolve();
		expect(session.model?.id).toBe("claude-opus-4-5");
		streaming = false;
		await mode.flushPendingModelSwitch();
		expect([session.model?.id, session.configuredThinkingLevel()]).toEqual(["claude-opus-5-6", Effort.High]);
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
		expect(setModel).toHaveBeenCalledWith(replacement, undefined, { fromRole: true });

		setModel.mockClear();
		let streaming = true;
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => streaming });
		session.settings.setModelRole("plan", `anthropic/claude-sonnet-4-5`);
		session.settings.setModelRole("plan", `anthropic/${original.id}`);
		streaming = false;
		await mode.flushPendingModelSwitch();
		expect(setModel).not.toHaveBeenCalled();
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
