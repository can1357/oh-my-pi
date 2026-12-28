import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { type Api, type Context, Effort, type Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { parseModelPattern } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CustomToolAdapter } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/wrapper";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import type { MCPServerConnection } from "@oh-my-pi/pi-coding-agent/mcp/types";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { getRestorableSessionModels } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	cfgPrewalkEnabled,
	cfgPrewalkFrom,
	cfgPrewalkInto,
	cfgRetryBaseDelayMs,
	cfgRetryFallbackChains,
	cfgRetryFallbackRevertPolicy,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { TuiSlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import { AUTO_THINKING } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import {
	dispatchToolCommand,
	type ToolCommandDispatch,
	type ToolCommandState,
} from "@oh-my-pi/pi-coding-agent/tools/tool-commands";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

/**
 * Prewalk: one-way switch from the starting model to a fast/cheap target at the first turn that starts
 * execution (edit/write, after the todo gate), with hidden plan/checklist nudges (`src/prompts/system/prewalk-*.md`).
 */
describe("AgentSession prewalk", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeAll(() => {
		tempDir = TempDir.createSync("pi-prewalk-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	});

	afterEach(async () => {
		if (session) await session.dispose();
		session = undefined;
		vi.restoreAllMocks();
		modelRegistry.clearSuppressedSelectors();
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	function modelOrThrow(id: string): Model<Api> {
		const model = getBundledModel("anthropic", id);
		if (!model) throw new Error(`Expected bundled model ${id}`);
		return model;
	}

	/** `openrouter/z-ai/glm-4.7` pinned to an upstream route (`@name`, or `""` for the bare model). */
	function routed(route: string): Model<Api> {
		const row = getBundledModel("openrouter", "z-ai/glm-4.7");
		if (!row) throw new Error("Expected bundled OpenRouter model");
		const model = parseModelPattern(`openrouter/z-ai/glm-4.7${route}`, [row]).model;
		if (!model) throw new Error(`Expected routed model ${route}`);
		return model;
	}

	const emptySchema = type({});
	function stubTool(name: string, text: string, isError?: boolean): AgentTool {
		return {
			name,
			label: name,
			description: name,
			parameters: emptySchema,
			async execute() {
				return { content: [{ type: "text", text }], details: undefined, isError };
			},
		};
	}
	const recordTool = stubTool("record", "ok");
	const bashTool = stubTool("bash", "ran");
	const writeTool = stubTool("write", "wrote");
	const todoTool = stubTool("todo", "listed");

	/** A `bash` tool whose result carries one tool-command dispatch at `tier`. */
	function commandBash(tool: string, tier: string): AgentTool {
		return {
			...bashTool,
			async execute() {
				return {
					content: [{ type: "text", text: "command output" }],
					details: { toolCommands: [{ tool, mode: "execute", exitCode: 0, tier }] },
				};
			},
		};
	}

	function toolCall(id: string, name: string): MockResponse {
		return { content: [{ type: "toolCall", id, name, arguments: {} }], stopReason: "toolUse" };
	}

	/** One scripted run: each step is a tool name (a tool call) or a full response, then a final text reply. */
	function run(tag: string, ...steps: Array<string | MockResponse>): MockResponse[] {
		return [
			...steps.map((step, index) => (typeof step === "string" ? toolCall(`${tag}-${index}`, step) : step)),
			{ content: [`${tag} done`] },
		];
	}

	const say = (text: string): MockResponse => ({ content: [text] });

	/** An old task that hands off, then a fresh task that would hand off again. */
	function twoHandoffs(): MockResponse[] {
		return [...run("old", "todo", "write"), ...run("fresh", "todo", "write")];
	}

	/** Expected per-request model ids: `P` = primary, `T` = target. */
	function seq(created: { primary: Model; target: Model }, plan: string): string[] {
		return [...plan].map(step => (step === "P" ? created.primary : created.target).id);
	}

	function createSession(
		responses: MockResponse[],
		options: {
			enabled?: boolean;
			armed?: boolean;
			agentKind?: "main" | "sub";
			sessionManager?: SessionManager;
			extendedContext?: boolean;
			primary?: Model;
			target?: Model;
			startupTarget?: Model;
			/** Session effort before the hand-off. */
			effort?: ConfiguredThinkingLevel;
			/** The session's effort ceiling, as a subagent has one. */
			ceiling?: Effort;
			/** Effort the armed prewalk hands off at. */
			into?: ConfiguredThinkingLevel;
			tools?: AgentTool[];
			/** Session tool registry; defaults to every stub tool. */
			registry?: AgentTool[];
			settings?: Record<string, unknown>;
			toolChoice?: boolean;
			/** Defaults to the suite's registry. */
			modelRegistry?: ModelRegistry;
		} = {},
	) {
		const primary = options.primary ?? modelOrThrow("claude-sonnet-4-5");
		const target = options.target ?? modelOrThrow("claude-sonnet-4-6");
		const effort = options.effort ?? Effort.High;
		const settings = Settings.isolated({
			"compaction.enabled": false,
			extendedContext: options.extendedContext ?? false,
			"prewalk.enabled": options.enabled ?? true,
			...options.settings,
		});
		// Resolution must honor role fallback lists and the target effort suffix.
		settings.setModelRole("smol", `anthropic/missing-model,${target.provider}/${target.id}:low`);
		const mock = createMockModel({ responses });
		const requested: string[] = [];
		const requestedModels: Model[] = [];
		const contexts: Context["messages"][] = [];
		const nudges: string[][] = [];
		const notices: string[] = [];
		let requestNudges: string[] = [];
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model: primary,
				systemPrompt: ["Test"],
				tools: options.tools ?? [todoTool, writeTool],
				messages: [],
				thinkingLevel: Effort.High,
			},
			convertToLlm: messages => {
				requestNudges = messages.flatMap(message =>
					message.role === "custom" && message.customType.startsWith("prewalk-") ? [message.customType] : [],
				);
				return convertToLlm(messages);
			},
			getToolChoice: options.toolChoice ? () => created.nextToolChoiceDirective() : undefined,
			streamFn: (model, context, streamOptions) => {
				requested.push(model.id);
				requestedModels.push(model);
				contexts.push(context.messages);
				nudges.push(requestNudges);
				return mock.stream(model, context, streamOptions);
			},
		});
		const registry = options.registry ?? [recordTool, bashTool, writeTool, todoTool];
		const created = new AgentSession({
			thinkingLevelCeiling: options.ceiling,
			agent,
			sessionManager: options.sessionManager ?? SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry: options.modelRegistry ?? modelRegistry,
			toolRegistry: new Map(registry.map(tool => [tool.name, tool])),
			thinkingLevel: effort,
			prewalk:
				options.armed === false
					? undefined
					: { target: options.startupTarget ?? target, thinkingLevel: options.into ?? Effort.Low },
			agentKind: options.agentKind,
		});
		created.subscribe(event => {
			if (event.type === "notice" && event.source === "prewalk") notices.push(event.message);
		});
		session = created;
		return { session: created, primary, target, settings, requested, requestedModels, contexts, nudges, notices };
	}

	/** Runs built-in slash commands against `created`; every command must be handled. */
	function slash(created: { session: AgentSession; settings: Settings }) {
		const showStatus = vi.fn();
		const showWarning = vi.fn();
		const ctx = {
			session: created.session,
			sessionManager: created.session.sessionManager,
			settings: created.settings,
			collabGuest: false,
			showStatus,
			showWarning,
			composer: { clearDraft: vi.fn() },
			refreshSlashCommandState: vi.fn(),
		} as unknown as InteractiveModeContext;
		const runtime = { ctx } satisfies TuiSlashCommandRuntime;
		return {
			showStatus,
			showWarning,
			run: async (command: string) => expect(await executeBuiltinSlashCommand(command, runtime)).toBe(true),
		};
	}

	/** Holds `refreshSelectedModelMetadata` for `model` until released, so selections can race the load. */
	function holdMetadataRefresh(model: Model) {
		const loading = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(modelRegistry, "refreshSelectedModelMetadata").mockImplementation(async selected => {
			if (selected.id === model.id) {
				loading.resolve();
				await release.promise;
			}
			return selected;
		});
		return { loading: loading.promise, release: release.resolve };
	}

	it.each(["main", "sub"] as const)(
		"hands off a route-only %s prewalk and journals the selected route",
		async agentKind => {
			const source = routed("@cerebras");
			const target = routed("@sambanova");
			authStorage.keys.setRuntime("openrouter", "test-key");
			const created = createSession(run("t", "todo", "write"), { primary: source, target, agentKind });
			created.session.pickThinkingLevel(Effort.Low);

			await created.session.prompt("implement the plan");

			expect(created.requestedModels.map(model => model.compat)).toEqual([
				source.compat,
				source.compat,
				target.compat,
			]);
			expect(created.session.model?.compat).toMatchObject({ openRouterRouting: { only: ["sambanova"] } });
			expect(created.session.sessionManager.getSessionLocalModelChange()).toMatchObject({
				model: "openrouter/z-ai/glm-4.7@sambanova",
				role: "prewalk",
			});
			expect(created.session.getPrewalkState()).toBeUndefined();
			expect(created.nudges.at(-1)).toContain("prewalk-checklist");
		},
	);

	it("rejects a different upstream for an existing arm without partially restarting", async () => {
		const target = routed("@cerebras");
		const other = routed("@sambanova");
		const created = createSession([], { target });
		const active = created.session.getPrewalkState();

		expect(created.session.armPrewalk({ ...target }, Effort.Low)).toBe(true);
		expect(created.session.armPrewalk(other, Effort.Low)).toBe(false);
		expect(created.notices.at(-1)).toContain("@cerebras");
		expect(await created.session.restartPrewalk(other, Effort.Medium, other, Effort.Low)).toBe("rejected");
		expect(created.session.getPrewalkState()).toBe(active);
		expect(created.session.model).toBe(created.primary);
		expect(created.session.configuredThinkingLevel()).toBe(Effort.High);
	});

	it("journals a session-fitted prewalk target and restores its source and effort on /new", async () => {
		// A custom row with its own window tiers, on a registry whose settings keep it standard: neither
		// bundled catalog windows nor process-global settings decide the fit.
		const modelsPath = path.join(tempDir.path(), "prewalk-fit-models.yml");
		const proxy = {
			baseUrl: "https://proxy.example/v1",
			api: "openai-completions",
			auth: "none",
			models: [{ id: "terra", contextWindow: 128_000, maxContextWindow: 512_000, maxTokens: 64_000 }],
		};
		await Bun.write(modelsPath, Bun.YAML.stringify({ providers: { "prewalk-proxy": proxy } }));
		const registry = new ModelRegistry(authStorage, modelsPath, {
			settings: Settings.isolated({ extendedContext: false }),
		});
		const row = registry.find("prewalk-proxy", "terra");
		if (!row) throw new Error("Expected the custom prewalk-proxy/terra row");
		const target = { ...row, baseUrl: "https://prewalk.example/v1", requestModelId: "routed-terra" };
		const created = createSession(run("t", "todo", "write"), {
			target,
			extendedContext: true,
			modelRegistry: registry,
		});
		// Match the SDK's adoption path rather than mocking or copying a fitted model.
		created.session.agent.setModelResolver(model => registry.fitContextWindow(model, created.settings));
		const fitted = registry.fitContextWindow(target, created.settings);
		expect(target.contextWindow).toBe(128_000);
		expect(fitted.contextWindow).toBe(512_000);

		await created.session.prompt("task");

		expect(created.session.model).toBe(fitted);
		expect(created.session.model?.baseUrl).toBe(target.baseUrl);
		expect(created.session.model?.requestModelId).toBe(target.requestModelId);
		expect(created.session.configuredThinkingLevel()).toBe(Effort.Low);
		expect(created.session.sessionManager.getSessionLocalModelChange()).toMatchObject({
			model: `${target.provider}/${target.id}`,
			role: "prewalk",
		});
		expect(created.nudges.at(-1)).toContain("prewalk-checklist");

		expect(await created.session.newSession()).toBe(true);
		expect(created.session.model?.id).toBe(created.primary.id);
		expect(created.session.configuredThinkingLevel()).toBe(Effort.High);
	});

	it.each([
		[
			"a manual selection consumes the arm and reports the cancelled switch",
			"select",
			/^Prewalk: cancelled the switch/,
		],
		["/prewalk off cancels the switch with only the disarm notice", "off", /^Prewalk: disarmed/],
	] as const)("while a configured handoff loads, %s", async (_case, action, notice) => {
		const created = createSession([...run("t", "todo", "write"), ...run("later", "write")]);
		const manual = modelOrThrow("claude-opus-4-6");
		const { loading, release } = holdMetadataRefresh(created.target);
		const task = created.session.prompt("task");
		await loading;
		try {
			if (action === "select") await created.session.setModel(manual);
			else created.session.disarmPrewalk();
		} finally {
			release();
		}
		await task;

		const active = action === "select" ? manual : created.primary;
		expect(created.session.model?.id).toBe(active.id);
		expect(created.session.configuredThinkingLevel()).toBe(Effort.High);
		expect(created.session.getPrewalkState()).toBeUndefined();
		expect(created.nudges.flat()).not.toContain("prewalk-checklist");
		expect(created.notices.filter(message => notice.test(message))).toHaveLength(1);
		const otherOutcome = (message: string) => /^Prewalk: (switched|cancelled)/.test(message) && !notice.test(message);
		expect(created.notices.some(otherOutcome)).toBe(false);
		// The consumed arm does not fire again on a later implementation action.
		const boundary = created.requested.length;
		await created.session.prompt("later task");
		expect(created.requested.slice(boundary)).toEqual([active.id, active.id]);
	});

	it("/new keeps a selection made while the planning model loads instead of restoring over it", async () => {
		const created = createSession(run("t", "todo", "write"));
		await created.session.prompt("task");
		expect(created.session.model?.id).toBe(created.target.id);
		const { loading, release } = holdMetadataRefresh(created.primary);
		const reset = created.session.newSession();
		await loading;
		const manual = modelOrThrow("claude-opus-4-6");
		try {
			await created.session.setModel(manual);
			created.session.pickThinkingLevel(Effort.Medium);
		} finally {
			release();
		}
		expect(await reset).toBe(true);

		expect(created.session.model?.id).toBe(manual.id);
		expect(created.session.configuredThinkingLevel()).toBe(Effort.Medium);
	});

	it("resumes on the handoff target while retry-role lookup keeps the assigned role", async () => {
		const created = createSession(run("t", "todo", "write"));
		const manager = created.session.sessionManager;
		manager.appendModelChange(`${created.primary.provider}/${created.primary.id}`, "slow");
		await created.session.prompt("task");
		expect(created.session.model?.id).toBe(created.target.id);

		const context = manager.buildSessionContext();
		expect(getRestorableSessionModels(context.models, manager.getLastModelChangeRole())[0]).toBe(
			`${created.target.provider}/${created.target.id}`,
		);
		expect(context.configuredThinkingLevel).toBe(Effort.Low);
		expect(manager.getLastModelChangeRole({ skipEphemeral: true })).toBe("slow");
	});

	it.each([
		["a literal model ID that looks like the recorded pin", "openrouter/z-ai/glm-4.7@sambanova", "literal", true],
		["a legacy bare journal restored on the bare model", "openrouter/z-ai/glm-4.7", "", false],
		["a legacy bare journal restored on a different pinned upstream", "openrouter/z-ai/glm-4.7", "@cerebras", true],
	] as const)("restoring a prewalk journal: %s", (_case, journal, restored, armed) => {
		const target = routed("@sambanova");
		const bare = routed("");
		const primary = restored === "literal" ? { ...bare, id: `${bare.id}@sambanova` } : routed(restored);
		const manager = SessionManager.inMemory(tempDir.path());
		manager.appendModelChange(journal, "prewalk");
		const created = createSession([], { sessionManager: manager, primary, target });

		expect(created.session.model?.id).toBe(primary.id);
		expect(created.session.getPrewalkState()?.target.compat).toEqual(armed ? target.compat : undefined);
	});

	it("/new restores the prewalk source and effort after automatic fallback and primary restoration, then requires a fresh todo", async () => {
		const fallback = modelOrThrow("claude-opus-4-6");
		const created = createSession([
			...run("old", "todo", "write"),
			{ throw: "rate limit exceeded retry-after-ms=200" },
			say("fallback done"),
			say("restored done"),
			...run("fresh", "write", "todo", "write"),
		]);
		cfgRetryBaseDelayMs.override(created.settings, 5);
		cfgRetryFallbackChains.override(created.settings, {
			[`${created.target.provider}/${created.target.id}`]: [`${fallback.provider}/${fallback.id}:high`],
		});
		cfgRetryFallbackRevertPolicy.override(created.settings, "cooldown-expiry");
		let now = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => now);
		mockSchedulerWaitWithClock();

		await created.session.prompt("old task");
		expect(created.session.model?.id).toBe(created.target.id);
		expect(created.session.configuredThinkingLevel()).toBe(Effort.Low);
		const retryBoundary = created.requested.length;
		await created.session.prompt("continue through a rate limit");
		await created.session.waitForIdle();
		expect(created.requested.slice(retryBoundary)).toEqual([created.target.id, fallback.id]);
		expect(created.session.model?.id).toBe(fallback.id);
		expect(created.session.configuredThinkingLevel()).toBe(Effort.High);

		now += 240;
		await created.session.prompt("continue after the primary cooldown");
		await created.session.waitForIdle();
		expect(created.requested.slice(retryBoundary)).toEqual([created.target.id, fallback.id, created.target.id]);
		expect(created.session.model?.id).toBe(created.target.id);
		expect(created.session.configuredThinkingLevel()).toBe(Effort.Low);

		expect(await created.session.newSession()).toBe(true);
		expect(created.session.model?.id).toBe(created.primary.id);
		expect(created.session.configuredThinkingLevel()).toBe(Effort.High);
		expect(created.session.getPrewalkState()?.target.id).toBe(created.target.id);
		expect(created.session.getPrewalkState()?.thinkingLevel).toBe(Effort.Low);
		const freshBoundary = created.requested.length;
		await created.session.prompt("fresh task");
		expect(created.requested.slice(freshBoundary)).toEqual(seq(created, "PPPT"));
		expect(created.nudges[freshBoundary]).not.toContain("prewalk-checklist");
	});

	it("/new restores automatic effort after a prewalk handoff pins target effort", async () => {
		const created = createSession(twoHandoffs());
		created.session.pickThinkingLevel(AUTO_THINKING);
		await created.session.prompt("old task");
		expect(created.session.isAutoThinking).toBe(false);
		expect(await created.session.newSession()).toBe(true);
		expect(created.session.model?.id).toBe(created.primary.id);
		expect(created.session.configuredThinkingLevel()).toBe(AUTO_THINKING);
		const boundary = created.requested.length;
		await created.session.prompt("fresh task");
		expect(created.requested.slice(boundary)).toEqual(seq(created, "PPT"));
		expect(created.session.isAutoThinking).toBe(false);
	});

	it.each(["claude-sonnet-4-6", "claude-sonnet-4-5"])(
		"holds the handoff to %s to the effort ceiling after the user picked a level above it",
		async id => {
			const created = createSession(run("old", "todo", "write"), {
				target: modelOrThrow(id),
				into: Effort.High,
				effort: Effort.Low,
				ceiling: Effort.Medium,
			});
			created.session.pickThinkingLevel(Effort.XHigh);
			expect(created.session.thinkingLevel).toBe(Effort.XHigh);
			await created.session.prompt("old task");
			expect([created.session.model?.id, created.session.thinkingLevel]).toEqual([id, Effort.Medium]);
		},
	);

	it("/new restores planning effort after an effort-only prewalk on the same model", async () => {
		const created = createSession(twoHandoffs(), {
			target: modelOrThrow("claude-sonnet-4-5"),
		});
		await created.session.prompt("old task");
		expect(created.session.thinkingLevel).toBe(Effort.Low);
		expect(await created.session.newSession()).toBe(true);
		expect(created.session.thinkingLevel).toBe(Effort.High);
		expect(created.session.getPrewalkState()?.thinkingLevel).toBe(Effort.Low);
		await created.session.prompt("fresh task");
		expect(created.session.thinkingLevel).toBe(Effort.Low);
		expect(created.session.getPrewalkState()).toBeUndefined();
	});

	it("/new resolves the configured target instead of reusing a custom startup target", async () => {
		const startupTarget = modelOrThrow("claude-opus-4-6");
		const created = createSession(twoHandoffs(), {
			startupTarget,
		});
		await created.session.prompt("old task");
		expect(created.session.model?.id).toBe(startupTarget.id);
		expect(await created.session.newSession()).toBe(true);
		expect(created.session.getPrewalkState()?.target.id).toBe(created.target.id);
		const boundary = created.requested.length;
		await created.session.prompt("fresh task");
		expect(created.requested.slice(boundary)).toEqual(seq(created, "PPT"));
	});

	it("/new before handoff clears the old todo gate and injects fresh planning guidance", async () => {
		const created = createSession([
			...run("old", "todo", say("old plan")),
			...run("fresh", "write", "todo", "write"),
		]);
		await created.session.prompt("old task");
		expect(created.session.model?.id).toBe(created.primary.id);
		const boundary = created.requested.length;
		expect(await created.session.newSession()).toBe(true);
		await created.session.prompt("fresh task");
		expect(created.requested.slice(boundary)).toEqual(seq(created, "PPPT"));
		expect(created.nudges[boundary]).toEqual([]);
		expect(created.nudges[boundary + 1]).toContain("prewalk-plan");
	});

	it("/new re-arms configured prewalk after session-only /prewalk off", async () => {
		const created = createSession([...run("cancelled", "write"), ...run("fresh", "todo", "write")]);
		await slash(created).run("/prewalk off");
		expect(cfgPrewalkEnabled.get(created.settings)).toBe(true);
		await created.session.prompt("cancelled task");
		expect(created.requested).toEqual(seq(created, "PP"));
		const boundary = created.requested.length;
		expect(await created.session.newSession()).toBe(true);
		expect(created.session.getPrewalkState()?.target.id).toBe(created.target.id);
		await created.session.prompt("fresh task");
		expect(created.requested.slice(boundary)).toEqual(seq(created, "PPT"));
	});

	it("/new does not restore a prewalk source or re-arm when prewalk is disabled", async () => {
		const created = createSession([...run("old", "todo", "write"), ...run("fresh", "write")]);
		await created.session.prompt("old task");
		cfgPrewalkEnabled.override(created.settings, false);
		expect(await created.session.newSession()).toBe(true);
		expect(created.session.model?.id).toBe(created.target.id);
		expect(created.session.getPrewalkState()).toBeUndefined();
		const boundary = created.requested.length;
		await created.session.prompt("fresh task");
		expect(created.requested.slice(boundary)).toEqual(seq(created, "TT"));
		expect(created.nudges[boundary]).toEqual([]);
	});

	it("/new drops an unfinished prewalk when disabled and a later enable needs a fresh todo", async () => {
		const created = createSession(
			[...run("old", "todo", say("old plan")), ...run("fresh", "write", "todo", "write")],
			{ enabled: false },
		);
		await created.session.prompt("old task");
		expect(await created.session.newSession()).toBe(true);
		expect(created.session.getPrewalkState()).toBeUndefined();
		cfgPrewalkEnabled.override(created.settings, true);
		const boundary = created.requested.length;
		await created.session.prompt("fresh task");
		expect(created.requested.slice(boundary)).toEqual(seq(created, "PPPT"));
	});

	it("/new preserves a deliberate manual model selection after prewalk handoff", async () => {
		const created = createSession(twoHandoffs());
		await created.session.prompt("old task");
		const manual = modelOrThrow("claude-opus-4-6");
		await created.session.setModel(manual);
		created.session.pickThinkingLevel(Effort.Medium);
		expect(await created.session.newSession()).toBe(true);
		expect(created.session.model?.id).toBe(manual.id);
		expect(created.session.configuredThinkingLevel()).toBe(Effort.Medium);
		const boundary = created.requested.length;
		await created.session.prompt("fresh task");
		expect(created.requested.slice(boundary)).toEqual([manual.id, manual.id, created.target.id]);
	});

	it("/new retains handoff ownership after a failed selection and no-op role cycle", async () => {
		const created = createSession(run("old", "todo", "write"));
		await created.session.prompt("old task");
		vi.spyOn(modelRegistry, "hasConfiguredAuth").mockReturnValueOnce(false);
		await expect(created.session.setModel(created.target)).rejects.toThrow("No API key");
		expect(await created.session.cycleRoleModels(["smol"])).toBeUndefined();
		expect(await created.session.newSession()).toBe(true);
		expect(created.session.model?.id).toBe(created.primary.id);
		expect(created.session.configuredThinkingLevel()).toBe(Effort.High);
		expect(created.session.getPrewalkState()?.target.id).toBe(created.target.id);
	});

	it("/new completes and stays on the handoff model when the planning model lost its credentials", async () => {
		const created = createSession([...run("old", "todo", "write"), say("fresh done")]);
		await created.session.prompt("old task");
		const oldSessionId = created.session.sessionId;
		vi.spyOn(modelRegistry, "hasConfiguredAuth").mockImplementation(model => model.id !== created.primary.id);
		expect(await created.session.newSession()).toBe(true);
		expect(created.session.sessionId).not.toBe(oldSessionId);
		expect(created.session.model?.id).toBe(created.target.id);
		const boundary = created.requested.length;
		await created.session.prompt("fresh task");
		expect(created.requested.slice(boundary)).toEqual(seq(created, "T"));
	});

	it("/new preserves a deliberate selection of the same handoff model and effort", async () => {
		const created = createSession([...run("old", "todo", "write"), say("fresh done")]);
		await created.session.prompt("old task");
		await created.session.setModel(created.target);
		expect(await created.session.newSession()).toBe(true);
		expect(created.session.model?.id).toBe(created.target.id);
		expect(created.session.configuredThinkingLevel()).toBe(Effort.Low);
		expect(created.session.getPrewalkState()).toBeUndefined();
		const boundary = created.requested.length;
		await created.session.prompt("fresh task");
		expect(created.requested.slice(boundary)).toEqual(seq(created, "T"));
	});

	it("/new preserves a manual effort choice on the handoff model", async () => {
		const created = createSession(twoHandoffs());
		await created.session.prompt("old task");
		created.session.pickThinkingLevel(Effort.High);
		expect(await created.session.newSession()).toBe(true);
		expect(created.session.model?.id).toBe(created.target.id);
		expect(created.session.thinkingLevel).toBe(Effort.High);
		expect(created.session.getPrewalkState()?.thinkingLevel).toBe(Effort.Low);
		await created.session.prompt("fresh task");
		expect(created.session.thinkingLevel).toBe(Effort.Low);
	});

	it.each([
		{ agentKind: "main", steps: ["todo", "write"], plan: "PPT" },
		{ agentKind: "sub", steps: ["write"], plan: "PP" },
	] as const)(
		"/new on a startup session without prewalk automatically arms only main sessions ($agentKind)",
		async ({ agentKind, steps, plan }) => {
			const created = createSession(run("fresh", ...steps), { armed: false, agentKind });
			expect(await created.session.newSession()).toBe(true);
			expect(created.session.getPrewalkState() !== undefined).toBe(agentKind === "main");
			await created.session.prompt("fresh task");
			expect(created.requested).toEqual(seq(created, plan));
		},
	);

	it("resuming an existing transcript does not automatically re-arm configured prewalk", async () => {
		const created = createSession(run("resumed", "write"), {
			armed: false,
			sessionManager: SessionManager.create(tempDir.path(), path.join(tempDir.path(), "resume-active")),
		});
		const manager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "resume"));
		manager.appendModelChange(`${created.target.provider}/${created.target.id}`);
		manager.appendThinkingLevelChange(Effort.Low);
		manager.appendMessage({ role: "user", content: "existing task", timestamp: Date.now() });
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected persisted resume fixture");
		await manager.close();
		expect(await created.session.switchSession(file)).toBe(true);
		expect(created.session.getPrewalkState()).toBeUndefined();
		await created.session.prompt("resume task");
		expect(created.requested).toEqual(seq(created, "TT"));
	});

	// Each row scripts one run; `plan` is the model of every request (P = primary, T = target).
	it.each<{
		name: string;
		tools: AgentTool[];
		registry?: AgentTool[];
		steps: Array<string | MockResponse>;
		plan: string;
	}>([
		{
			name: "hands off at the first edit/write after the todo gate opens; bash and todo don't trigger",
			tools: [recordTool, bashTool, writeTool, todoTool],
			steps: ["record", "bash", "todo", "write"],
			plan: "PPPPT",
		},
		{
			name: "an edit before any todo call does not switch while a todo tool exists; the next edit after todo does",
			tools: [recordTool, writeTool, todoTool],
			steps: ["record", "write", "todo", "write"],
			plan: "PPPPT",
		},
		{
			name: "keeps the todo gate closed after a failed todo call",
			tools: [recordTool, writeTool, stubTool("todo", "todo update failed", true)],
			registry: [recordTool, bashTool, writeTool, stubTool("todo", "todo update failed", true)],
			steps: ["record", "todo", "write"],
			plan: "PPPPP",
		},
		{
			// Regression: a turn with zero tool calls is a natural stop boundary; right after the
			// plan nudge (which asks for prose) it must not end the run before any code is written.
			name: "forces a continuation when the plan nudge gets a text-only reply",
			tools: [recordTool, writeTool],
			registry: [recordTool, writeTool],
			steps: ["record", say("Let me think about this for a moment."), "write"],
			plan: "PPPT",
		},
		{
			// Regression (#5551): with no edit/write ever run, the continuation net fires once, then the
			// next text-only reply ends the run. The mock has no fallback: a stray extra turn rejects.
			name: "bounds a completed bash-only task to a single continuation instead of looping",
			tools: [recordTool, bashTool],
			steps: ["record", "bash", say("Commit complete.")],
			plan: "PPPP",
		},
		...[
			{ tier: "read", tool: "lsp" },
			{ tier: "exec", tool: "bun-test" },
		].map(({ tier, tool }) => ({
			// A read-only lsp navigation or an exec-tier test run does not mutate the workspace.
			name: `does not switch on a ${tier}-tier tool command (issues #7312, #19002)`,
			tools: [recordTool, commandBash(tool, tier)],
			registry: [recordTool, commandBash(tool, tier)],
			steps: ["record", "bash", say("Still planning.")],
			plan: "PPPP",
		})),
		{
			name: "switches on a write-tier tool command (issue #7312)",
			tools: [recordTool, commandBash("lsp", "write")],
			registry: [recordTool, commandBash("lsp", "write")],
			steps: ["record", "bash"],
			plan: "PPT",
		},
		{
			// Regression: each tool-progress segment earns one continuation, so prose after the todo
			// init cannot end the run before edit/write.
			name: "re-arms continuation after tool progress between prose turns",
			tools: [recordTool, writeTool, todoTool],
			steps: ["record", say("Here is the plan."), "todo", say("Plan captured, starting now."), "write"],
			plan: "PPPPPT",
		},
		{
			// Regression: the gate keys on the active slate; subagents strip `todo` but keep it registered.
			name: "skips the todo gate when todo is registered but not active",
			tools: [recordTool, writeTool],
			steps: ["record", "write"],
			plan: "PPT",
		},
	])("$name", async ({ tools, registry, steps, plan }) => {
		const created = createSession(run("t", ...steps), { tools, registry });
		await created.session.prompt("do the task");
		expect(created.requested).toEqual(seq(created, plan));
		expect(created.session.model?.id).toBe(seq(created, plan).at(-1));
	});

	it.each([
		{ readOnlyHint: true, thirdTurnModel: "claude-sonnet-4-5" },
		{ readOnlyHint: false, thirdTurnModel: "claude-sonnet-4-6" },
	])(
		"keeps write approval while honoring MCP readOnlyHint=$readOnlyHint at the prewalk gate",
		async ({ readOnlyHint, thirdTurnModel }) => {
			const unused = async (): Promise<never> => {
				throw new Error("MCP connection is not used by this write fixture");
			};
			const connection: MCPServerConnection = {
				name: "memory",
				config: { command: "unused" },
				transport: { connected: true, request: unused, notify: unused, close: unused },
				serverInfo: { name: "memory", version: "1" },
				capabilities: {},
			};
			const mcp = new MCPTool(connection, {
				name: "list_projects",
				inputSchema: { type: "object" },
				annotations: { readOnlyHint },
			});
			const adapter = new CustomToolAdapter(mcp, () => {
				throw new Error("MCP context is not used");
			});
			const toolCommandState: ToolCommandState = {
				tools: new Map([[mcp.name, adapter]]),
				mountedNames: new Set([mcp.name]),
				builtInNames: new Set(),
				isActive: () => false,
			};
			const dispatchedBash: AgentTool<typeof emptySchema, { toolCommands: ToolCommandDispatch[] }> = {
				name: "bash",
				label: "Bash",
				description: "MCP lookup",
				parameters: emptySchema,
				async execute(toolCallId) {
					const { result, dispatch } = await dispatchToolCommand(toolCommandState, mcp.name, {}, toolCallId);
					// A tools/list_changed refresh drops the definition before the turn ends; the
					// gate must classify the tool that ran.
					toolCommandState.tools.delete(mcp.name);
					return { content: result.content, details: { toolCommands: [dispatch] } };
				},
			};
			const tools = [todoTool, writeTool, dispatchedBash as AgentTool];
			const created = createSession(run("t", "todo", "bash", "write"), { tools, registry: tools });
			await created.session.prompt("inspect projects then implement");
			expect(mcp.approval).toBe("write");
			expect(created.requested[2]).toBe(thirdTurnModel);
			expect(created.session.model?.id).toBe(created.target.id);
		},
	);

	it("does not switch when a subagent messages its parent through write agent://", async () => {
		// A delegate telling its parent which files it owns has not started implementing: the
		// peer message keeps the plan on the primary; the real file write hands off.
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		const agents = AgentRegistry.global();
		const parent = createSession([say("noted")], { armed: false });
		agents.register({ id: "Main", displayName: "Main", kind: "main", session: parent.session });
		const workerTools: ToolSession = {
			cwd: tempDir.path(),
			hasUI: false,
			settings: Settings.isolated(),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getAgentId: () => "Worker",
			agentRegistry: agents,
		};
		const write = new WriteTool(workerTools) as AgentTool;
		const writeCall = (id: string, args: { path: string; content: string }): MockResponse => ({
			content: [{ type: "toolCall", id, name: "write", arguments: args }],
			stopReason: "toolUse",
		});
		const tools = [todoTool, write];
		const worker = createSession(
			run(
				"t",
				"todo",
				writeCall("message", { path: "agent://Main", content: "I own impl.txt." }),
				writeCall("implementation", { path: "impl.txt", content: "implemented\n" }),
			),
			{ tools, registry: tools },
		);
		try {
			await worker.session.prompt("coordinate with the parent, then implement");
			await parent.session.waitForIdle();
			expect(JSON.stringify(parent.session.messages)).toContain("I own impl.txt.");
		} finally {
			await parent.session.dispose();
			IrcBus.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
		}
		expect(await Bun.file(path.join(tempDir.path(), "impl.txt")).text()).toBe("implemented\n");
		expect(worker.requested).toEqual(seq(worker, "PPPT"));
		expect(worker.session.model?.id).toBe(worker.target.id);
	});

	it("armPrewalk (the /prewalk slash command) pre-arms the switch for the very next edit/write", async () => {
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendCustomMessageEntry(
			"prewalk-plan",
			"legacy plan nudge written by an older OMP version",
			false,
			undefined,
			"agent",
		);
		// A session NOT started with prewalk, forced on via the slash command.
		const created = createSession(run("t", "write"), {
			armed: false,
			sessionManager,
			tools: [writeTool],
			registry: [writeTool],
		});

		// Arming twice back-to-back must stay a single, idempotent arm.
		expect(created.session.armPrewalk(created.target)).toBe(true);
		expect(created.session.armPrewalk(created.target)).toBe(true);
		await created.session.prompt("do the task");

		// Pre-armed before the first turn: the very first write switches immediately.
		expect(created.requested).toEqual(seq(created, "PT"));
		expect(created.session.model?.id).toBe(created.target.id);
		const isPlan = (message: AgentMessage) => message.role === "custom" && message.customType === "prewalk-plan";
		expect(sessionManager.buildSessionContext().messages.some(isPlan)).toBe(false);
		// The seeded legacy entry stays the only transcript copy: the arm's nudge is transient.
		expect(sessionManager.buildSessionContext({ transcript: true }).messages.filter(isPlan)).toHaveLength(1);
	});

	it("armPrewalk rejects a same-model same-effort no-op", async () => {
		const created = createSession([say("status only")], { armed: false });
		expect(created.session.armPrewalk(created.primary, Effort.High)).toBe(false);
		await created.session.prompt("report current status");
		expect(created.notices.some(message => message.includes("nothing to switch"))).toBe(true);
	});

	it("/prewalk commands report success only when the requested arm becomes active", async () => {
		const created = createSession([], { armed: false, effort: Effort.Medium });
		const { primary, target, settings, session: active } = created;
		const { run: command, showStatus } = slash(created);
		const role = (model: Model) => `${model.provider}/${model.id}:medium`;

		settings.setModelRole("smol", role(primary));
		await command("/prewalk");
		expect(showStatus).not.toHaveBeenCalled();

		settings.setModelRole("smol", role(target));
		await command("/prewalk");
		expect(showStatus).toHaveBeenCalledTimes(1);
		expect(showStatus).toHaveBeenCalledWith(
			`Prewalk on: switching to ${target.provider}/${target.id} at the next edit/write (todo-gated).`,
		);

		// A different request cannot report success while the prior target remains armed.
		settings.setModelRole("smol", role(primary));
		await command("/prewalk");
		expect(showStatus).toHaveBeenCalledTimes(1);

		// Restart must not move the active model when an existing arm rejects the requested target.
		settings.setModelRole("default", role(target));
		await command("/prewalk restart");
		expect(active.model?.id).toBe(primary.id);
		expect(active.getPrewalkState()?.target.id).toBe(target.id);
		expect(showStatus).toHaveBeenCalledTimes(1);

		// A matching arm remains active while restart restores the configured planning model.
		await active.setModelTemporary(target, Effort.Medium, { ephemeral: true });
		settings.setModelRole("default", role(primary));
		settings.setModelRole("smol", role(target));
		await command("/prewalk restart");
		expect(active.model?.id).toBe(primary.id);
		expect(active.getPrewalkState()?.target.id).toBe(target.id);
		expect(showStatus).toHaveBeenCalledTimes(2);

		// If both roles now coincide, restart resets the model and clears the obsolete matching arm.
		settings.setModelRole("default", role(target));
		await command("/prewalk restart");
		expect(active.model?.id).toBe(target.id);
		expect(active.getPrewalkState()).toBeUndefined();
		expect(
			active.agent.state.messages.some(
				message => message.role === "custom" && message.customType === "prewalk-plan",
			),
		).toBe(false);
		expect(showStatus).toHaveBeenCalledTimes(3);
		expect(showStatus).toHaveBeenCalledWith(expect.stringContaining("Prewalk reset"));
	});

	it("/prewalk restart returns to @default and re-arms @smol", async () => {
		const created = createSession([...run("first", "todo", "write"), ...run("second", "todo", "write")], {
			effort: Effort.Medium,
			into: Effort.Medium,
		});
		const { primary, target, settings, session: active } = created;
		settings.setModelRole("default", `anthropic/missing-model,${primary.provider}/${primary.id}:medium`);
		settings.setModelRole("smol", `${target.provider}/${target.id}:medium`);
		const { run: command, showStatus } = slash(created);

		await active.prompt("first task");
		expect(active.model?.id).toBe(target.id);
		const boundary = created.requested.length;

		await command("/prewalk restart");
		expect(active.model?.id).toBe(primary.id);
		expect(active.getPrewalkState()?.target.id).toBe(target.id);
		expect(showStatus).toHaveBeenCalledTimes(1);
		expect(showStatus).toHaveBeenCalledWith(expect.stringContaining("Prewalk restarted"));
		expect(showStatus).toHaveBeenCalledWith(expect.stringContaining(`${primary.provider}/${primary.id}`));
		expect(showStatus).toHaveBeenCalledWith(expect.stringContaining(`${target.provider}/${target.id}`));

		await active.prompt("second task");
		expect(created.requested.slice(boundary)).toEqual(seq(created, "PPT"));
		expect(active.model?.id).toBe(target.id);
	});

	interface HandedOffFixture {
		session: AgentSession;
		primary: Model;
		/** Runs a slash command. */
		run(command: string): Promise<void>;
		/** The active model id and its configured level. */
		running(): [string | undefined, ConfiguredThinkingLevel | undefined];
	}

	/** A session asked for max on a level-less `@default`, handed off to `@smol` at low. */
	async function handedOffFromMax(sessionManager?: SessionManager): Promise<HandedOffFixture> {
		const primary = modelOrThrow("claude-opus-5-6");
		const target = modelOrThrow("claude-haiku-4-5");
		const created = createSession([...run("first", "todo", "write"), ...run("second", "todo", "write")], {
			primary,
			target,
			effort: Effort.Max,
			sessionManager,
		});
		created.settings.setModelRole("default", `${primary.provider}/${primary.id}`);
		await created.session.prompt("first task");
		const running = (): [string | undefined, ConfiguredThinkingLevel | undefined] => [
			created.session.model?.id,
			created.session.configuredThinkingLevel(),
		];
		expect(running()).toEqual([target.id, Effort.Low]);
		return { session: created.session, primary, run: slash(created).run, running };
	}

	it.each<{
		name: string;
		before?: (f: HandedOffFixture) => Promise<void>;
		level: Effort;
	}>([
		{ name: "the effort asked for before the handoff", level: Effort.Max },
		{
			name: "the effort asked for before two handoffs in a row",
			before: async f => {
				await f.run("/prewalk anthropic/claude-sonnet-4-6:low");
				await f.session.prompt("second task");
				expect(f.running()).toEqual(["claude-sonnet-4-6", Effort.Low]);
			},
			level: Effort.Max,
		},
		{
			name: "the effort chosen on the handoff model",
			before: async f => f.session.pickThinkingLevel(Effort.Medium),
			level: Effort.Medium,
		},
		{
			name: "the level an earlier restart named",
			before: f => f.run("/prewalk restart anthropic/claude-opus-5-6:medium"),
			level: Effort.Medium,
		},
	])("/prewalk restart plans on a level-less model at $name", async ({ before, level }) => {
		const f = await handedOffFromMax();
		await before?.(f);

		await f.run("/prewalk restart");
		expect(f.running()).toEqual([f.primary.id, level]);
		// Later switches without a level start from it too.
		await f.session.setModelTemporary(modelOrThrow("claude-opus-4-7"));
		expect(f.session.configuredThinkingLevel()).toBe(level);
	});

	it("/prewalk restart keeps an effort chosen while the planning model loads", async () => {
		const f = await handedOffFromMax();
		const { loading, release } = holdMetadataRefresh(f.primary);
		const restarted = f.run("/prewalk restart");
		await loading;
		f.session.pickThinkingLevel(Effort.Medium);
		release();
		await restarted;

		expect(f.running()).toEqual([f.primary.id, Effort.Medium]);
	});

	it("/prewalk restart in a resumed session plans at that session's effort, not the one left behind", async () => {
		const dir = path.join(tempDir.path(), "restart-resume");
		const other = SessionManager.create(tempDir.path(), dir);
		other.appendModelChange("anthropic/claude-haiku-4-5");
		other.appendThinkingLevelChange(Effort.Low);
		other.appendMessage({ role: "user", content: "other task", timestamp: Date.now() });
		await other.ensureOnDisk();
		const file = other.getSessionFile();
		if (!file) throw new Error("Expected persisted resume fixture");
		await other.close();
		const f = await handedOffFromMax(SessionManager.create(tempDir.path(), dir));

		expect(await f.session.switchSession(file)).toBe(true);
		await f.run("/prewalk restart");
		expect(f.running()).toEqual([f.primary.id, Effort.Low]);
	});

	/** An unarmed session on `initial` with `@default`/`@smol` at medium effort. */
	function createSelectorFixture(initial: Model, roles: { default: Model; smol: Model }) {
		const created = createSession(run("first", "todo", "write"), {
			primary: initial,
			armed: false,
			effort: Effort.Medium,
		});
		created.settings.setModelRole("default", `${roles.default.provider}/${roles.default.id}:medium`);
		created.settings.setModelRole("smol", `${roles.smol.provider}/${roles.smol.id}:medium`);
		return { ...created, ...slash(created) };
	}

	it("prewalk.from and prewalk.into drive every bare /prewalk restart", async () => {
		const primary = modelOrThrow("claude-sonnet-4-5");
		const target = modelOrThrow("claude-sonnet-4-6");
		// Both roles resolve to `target`, so the role defaults would plan on `target` and never hand off.
		const fixture = createSelectorFixture(target, { default: target, smol: target });
		const from = `${primary.provider}/${primary.id}:medium`;
		cfgPrewalkFrom.override(fixture.settings, from);
		cfgPrewalkInto.override(fixture.settings, `${target.provider}/${target.id}:medium`);

		await fixture.run("/prewalk restart");
		expect(fixture.session.model?.id).toBe(primary.id);
		expect(fixture.session.getPrewalkState()?.target.id).toBe(target.id);
		await fixture.session.prompt("first task");
		expect(fixture.session.model?.id).toBe(target.id);

		await fixture.run("/prewalk restart");
		expect(fixture.session.model?.id).toBe(primary.id);
		expect(fixture.session.getPrewalkState()?.target.id).toBe(target.id);
		expect(fixture.showStatus).toHaveBeenLastCalledWith(expect.stringContaining(`using ${from}`));
	});

	it("/prewalk arguments override the configured pair for that command only", async () => {
		const primary = modelOrThrow("claude-sonnet-4-5");
		const target = modelOrThrow("claude-sonnet-4-6");
		// Both roles resolve to `primary`, so the configured defaults hand off nowhere.
		const {
			session: active,
			showStatus,
			showWarning,
			run: command,
		} = createSelectorFixture(primary, {
			default: primary,
			smol: primary,
		});
		const from = `${primary.provider}/${primary.id}:medium`;
		const into = `${target.provider}/${target.id}:medium`;

		await command(`/prewalk ${into}`);
		expect(active.getPrewalkState()?.target.id).toBe(target.id);
		await active.prompt("first task");
		expect(active.model?.id).toBe(target.id);

		// The override is not remembered: a bare restart uses @default → @smol, which coincide here.
		await command("/prewalk restart");
		expect(active.model?.id).toBe(primary.id);
		expect(active.getPrewalkState()).toBeUndefined();
		expect(showStatus).toHaveBeenLastCalledWith(expect.stringContaining("Prewalk reset: using @default"));

		await command(`/prewalk restart ${from} ${into}`);
		expect(active.getPrewalkState()?.target.id).toBe(target.id);
		expect(showStatus).toHaveBeenLastCalledWith(expect.stringContaining("Prewalk restarted"));

		// Extra arguments are rejected without touching the session.
		const calls = showWarning.mock.calls.length;
		await command(`/prewalk restart ${from} ${into} extra`);
		expect(active.getPrewalkState()?.target.id).toBe(target.id);
		expect(showWarning.mock.calls.length).toBe(calls + 1);
		expect(showWarning).toHaveBeenLastCalledWith(expect.stringContaining("Usage: /prewalk"));
	});

	it("/prewalk accepts ^ model references for into and from", async () => {
		const primary = modelOrThrow("claude-sonnet-4-5");
		const target = modelOrThrow("claude-sonnet-4-6");
		const {
			session: active,
			showStatus,
			run: command,
		} = createSelectorFixture(primary, {
			default: primary,
			smol: primary,
		});
		const into = `^${target.provider}/${target.id}:high`;

		await command(`/prewalk ${into}`);
		expect(showStatus).toHaveBeenLastCalledWith(expect.stringContaining("Prewalk on"));
		expect(active.getPrewalkState()?.target.id).toBe(target.id);
		expect(active.getPrewalkState()?.thinkingLevel).toBe(Effort.High);

		await command(`/prewalk restart ^${primary.provider}/${primary.id}:medium ${into}`);
		expect(showStatus).toHaveBeenLastCalledWith(expect.stringContaining("Prewalk restarted"));
		expect(active.model?.id).toBe(primary.id);
		expect(active.getPrewalkState()?.target.id).toBe(target.id);
	});

	it("requires a fresh todo before a later explicit prewalk can hand off", async () => {
		const created = createSession([...run("first", "todo", "write"), ...run("second", "write", "todo", "write")]);
		await created.session.prompt("first task");
		const boundary = created.requested.length;
		expect(created.session.model?.id).toBe(created.target.id);

		created.session.armPrewalk(created.primary);
		await created.session.prompt("second task");

		expect(created.requested.slice(boundary)).toEqual(seq(created, "TTTP"));
		expect(created.session.model?.id).toBe(created.primary.id);
	});

	// [case, model, session effort, prewalk effort, effort after the run, announced as no-op]
	it.each<[string, string, ConfiguredThinkingLevel, ConfiguredThinkingLevel, Effort, boolean]>([
		// Regression (#6659): a same-model target at a cheaper effort is a real downgrade, not a no-op.
		["an effort-only downgrade", "claude-sonnet-4-5", Effort.Medium, Effort.Low, Effort.Low, false],
		["a genuine no-op", "claude-sonnet-4-5", Effort.Medium, Effort.Medium, Effort.Medium, true],
		// claude-sonnet-4-6 caps at high, so an xhigh target resolves back to the active effort.
		["a target effort clamped to the active one", "claude-sonnet-4-6", Effort.High, Effort.XHigh, Effort.High, true],
	])("same-model prewalk on %s", async (_case, model, effort, into, after, noop) => {
		const same = modelOrThrow(model);
		const created = createSession(run("t", "record", "write"), {
			primary: same,
			target: same,
			effort,
			into,
			tools: [recordTool, writeTool],
		});

		await created.session.prompt("do the task");

		expect(created.session.model?.id).toBe(same.id);
		expect(created.session.thinkingLevel).toBe(after);
		expect(created.notices.some(message => message.includes("nothing to switch"))).toBe(noop);
	});

	it.each([
		{
			how: "/prewalk to a model",
			smol: undefined,
			into: "anthropic/claude-sonnet-4-6:inherit",
			asked: AUTO_THINKING,
			runs: AUTO_THINKING,
		},
		{
			how: "/prewalk to a role",
			smol: "anthropic/claude-sonnet-4-6:inherit",
			into: "@smol",
			asked: Effort.Medium,
			runs: Effort.Medium,
		},
		{
			how: "/prewalk to @smol:inherit",
			smol: "anthropic/claude-sonnet-4-6:low",
			into: "@smol:inherit",
			asked: AUTO_THINKING,
			runs: Effort.Low,
		},
		{
			how: "prewalk.enabled",
			smol: "anthropic/claude-sonnet-4-6:inherit",
			into: undefined,
			asked: AUTO_THINKING,
			runs: AUTO_THINKING,
		},
	])("$how reads :inherit as no level: asked for $asked, runs $runs", async ({ smol, into, asked, runs }) => {
		const created = createSession(run("t", "todo", "write"), { armed: false, enabled: false, effort: asked });
		if (smol) created.settings.setModelRole("smol", smol);
		if (into) await slash(created).run(`/prewalk ${into}`);
		else cfgPrewalkEnabled.override(created.settings, true);

		await created.session.prompt("do the task");

		expect(created.session.model?.id).toBe("claude-sonnet-4-6");
		expect(created.session.configuredThinkingLevel()).toBe(runs);
	});

	// With `todo.eager=always`, an armed prewalk's plan flow owns todo creation, so the forced
	// eager-todo prelude ("call todo first this turn") yields to the plan nudge instead of
	// sending both contradictory hidden messages.
	describe("eager-todo prelude", () => {
		function messageText(message: Context["messages"][number]): string {
			const content = message.content;
			if (typeof content === "string") return content;
			return content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
		}

		it.each([
			{ prewalk: "armed", plan: true },
			{ prewalk: "off", plan: false },
			{ prewalk: "a no-op", plan: false },
		] as const)("with prewalk $prewalk, the plan nudge replaces the prelude: $plan", async ({ prewalk, plan }) => {
			const primary = modelOrThrow("claude-sonnet-4-5");
			const tools = [recordTool, writeTool, todoTool];
			const created = createSession(run("t", "todo", "record", "write"), {
				armed: prewalk !== "off",
				...(prewalk === "a no-op" ? { target: primary, into: Effort.High } : {}),
				tools,
				registry: tools,
				toolChoice: true,
				settings: { "todo.enabled": true, "todo.eager": "always", "todo.reminders": false },
			});

			await created.session.prompt("do the task");

			const text = created.contexts.flatMap(messages => messages.map(messageText)).join("\n---\n");
			expect(text.includes("write complete plan")).toBe(plan);
			expect(text.includes("You MUST call") && text.includes("first in this turn")).toBe(!plan);
		});
	});

	describe("prewalk-continue loop cap", () => {
		it("fires prewalk-continue at most once when read-only/bash turns alternate with text replies", async () => {
			const created = createSession(
				[
					toolCall("b-1", "bash"),
					say("summary 1"),
					toolCall("b-2", "bash"),
					say("summary 2"),
					// Should never be reached once the single continue nudge has been spent.
					toolCall("b-3", "bash"),
					say("summary 3"),
				],
				{ tools: [bashTool, todoTool, writeTool] },
			);

			await created.session.prompt("check deployment status");

			expect(created.requested).toEqual(seq(created, "PPPP"));
			const continueCount = created.nudges.at(-1)?.filter(n => n === "prewalk-continue").length ?? 0;
			expect(continueCount).toBe(1);
			expect(created.session.model?.id).toBe(created.primary.id);
		});

		it("caps prewalk-continue even when todo calls keep alternating with text replies", async () => {
			const created = createSession(
				[
					toolCall("t-1", "todo"),
					say("summary 1"),
					toolCall("t-2", "todo"),
					say("summary 2"),
					toolCall("t-3", "todo"),
					say("summary 3"),
					// Should never be reached once the cap (2) is exhausted.
					toolCall("t-4", "todo"),
					say("summary 4"),
				],
				{ tools: [todoTool, writeTool] },
			);

			await created.session.prompt("inspect todo list");

			expect(created.requested).toEqual(seq(created, "PPPPPP"));
			const continueCount = created.nudges.at(-1)?.filter(n => n === "prewalk-continue").length ?? 0;
			expect(continueCount).toBe(2);
		});

		it("resets the continue nudge cap on a new top-level user task so a later edit task still hands off", async () => {
			const created = createSession(
				[
					// Task 1: read-only, spends its single prewalk-continue nudge and stops.
					toolCall("ro-1", "bash"),
					say("ro summary 1"),
					toolCall("ro-2", "bash"),
					say("ro summary 2"),
					// Task 2: planning pause gets a fresh continue nudge, then writes and hands off.
					toolCall("ed-1", "todo"),
					say("plan ready"),
					toolCall("ed-2", "write"),
					say("edit done"),
				],
				{ tools: [bashTool, todoTool, writeTool] },
			);

			await created.session.prompt("inspect first");
			const boundary = created.requested.length;
			expect(boundary).toBe(4);
			expect(created.session.model?.id).toBe(created.primary.id);

			await created.session.prompt("now edit the file");
			expect(created.requested.slice(boundary)).toEqual(seq(created, "PPPT"));
			expect(created.session.model?.id).toBe(created.target.id);
		});
	});
});
