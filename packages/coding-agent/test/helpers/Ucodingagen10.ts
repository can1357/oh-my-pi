import { afterEach, beforeEach, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { buildTransformedCodexRequestBody } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { buildParams } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { TanCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/tan-command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { __resetDirsFromEnvForTests, setAgentDir, setInteractiveHost, TempDir } from "@oh-my-pi/pi-utils";
import type { AssistantMessage, Context, Model } from "@oh-my-pi/pi-ai";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import * as settingsStream from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import type { ExecutorOptions } from "@oh-my-pi/pi-coding-agent/task/executor";
import * as discovery from "@oh-my-pi/pi-coding-agent/task/discovery";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { createAssistantMessage } from "./agent-session-setup";
import { createSessionDefaults } from "./session-defaults";

export function testAgent(name = "task"): AgentDefinition {
	return { name, description: "test", systemPrompt: "test", source: "bundled" };
}

export function executorOptions(id: string, overrides?: Partial<ExecutorOptions>): ExecutorOptions {
	return {
		cwd: "/tmp",
		agent: testAgent(),
		task: "do work",
		index: 0,
		id,
		modelRegistry: { refresh: async () => {} } as unknown as ModelRegistry,
		enableLsp: false,
		...overrides,
	};
}

export function mockCreateAgentSession(session: AgentSession) {
	return vi.spyOn(sdk, "createAgentSession").mockResolvedValue({
		session,
		extensionsResult: { extensions: [], errors: [] } as unknown as LoadExtensionsResult,
		setToolUIContext: () => {},
		eventBus: new EventBus(),
	});
}

export function sessionEvents() {
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	return {
		emit(event: AgentSessionEvent) {
			// A callback may unsubscribe during a yield.
			for (const listener of Array.from(listeners)) listener(event);
		},
		subscribe(listener: (event: AgentSessionEvent) => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}

export function childSessionDefaults(tools = ["read", "yield"]) {
	return {
		...createSessionDefaults(),
		state: { messages: [] },
		agent: { state: { systemPrompt: ["test"] } },
		sessionManager: { appendSessionInit: () => {} },
		getActiveToolNames: () => tools,
		getEnabledToolNames: () => tools,
	};
}

export function assistantStop(text: string, totalTokens = 0): AssistantMessage {
	const message = createAssistantMessage(text);
	return {
		...message,
		api: "openai-responses",
		provider: "openai",
		usage: { ...message.usage, output: totalTokens, totalTokens },
	};
}

export function toolEnd(toolName: string, toolCallId: string, text: string, details?: unknown): AgentSessionEvent {
	return {
		type: "tool_execution_end",
		toolCallId,
		toolName,
		result: { content: [{ type: "text", text }], details },
		isError: false,
	} as AgentSessionEvent;
}

export function yieldEnd(data: unknown, id = "yield", type?: string[]): AgentSessionEvent {
	return toolEnd("yield", id, "Result submitted.", { status: "success", data, ...(type ? { type } : {}) });
}

const envKeys = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;

function setEnv(key: string, value: string | undefined) {
	if (value === undefined) {
		delete process.env[key];
		delete Bun.env[key];
	} else {
		process.env[key] = value;
		Bun.env[key] = value;
	}
}

export function useMockWorkspace(
	prefix: string,
	apiSource: string,
	options?: { irc?: boolean; jobs?: boolean; headless?: boolean },
) {
	let savedEnv: Array<string | undefined>;
	let interactive: boolean | undefined;
	let temp: TempDir;
	let manager: AsyncJobManager;
	beforeEach(async () => {
		if (options?.headless) interactive = setInteractiveHost(false);
		savedEnv = envKeys.map(key => process.env[key]);
		temp = await TempDir.create(prefix);
		const home = temp.join("home");
		// Keep project discovery under the isolated home, including on Windows.
		await fs.mkdir(path.join(home, "work"), { recursive: true });
		await fs.mkdir(temp.join("artifacts"));
		setEnv("HOME", home);
		vi.spyOn(os, "homedir").mockReturnValue(home);
		setAgentDir(path.join(home, ".omp", "agent"));
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		if (options?.irc) IrcBus.resetGlobalForTests();
		registerMockApi(apiSource);
		if (options?.jobs) {
			manager = new AsyncJobManager({ maxRunningJobs: 4 });
			AsyncJobManager.setInstance(manager);
		}
	});
	afterEach(async () => {
		await AgentLifecycleManager.global().dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		if (options?.irc) IrcBus.resetGlobalForTests();
		if (options?.jobs) {
			AsyncJobManager.setInstance(undefined);
			await manager.dispose({ timeoutMs: 1_000 });
		}
		unregisterCustomApis(apiSource);
		vi.restoreAllMocks();
		for (const [i, key] of envKeys.entries()) setEnv(key, savedEnv[i]);
		__resetDirsFromEnvForTests();
		// Release SQLite handles before deleting the workspace on Windows.
		AgentStorage.close();
		closeModelCache();
		if (interactive !== undefined) setInteractiveHost(interactive);
		await temp.remove();
	});
	return {
		join: (...parts: string[]) => temp.join(...parts),
		get manager() {
			return manager;
		},
	};
}

export function quietWorkerSettings(overrides?: Record<string, unknown>) {
	return Settings.isolated({
		"task.agentIdleTtlMs": 0,
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.reminders": false,
		"advisor.enabled": false,
		...overrides,
	});
}

export function mockDiscovery(agents: AgentDefinition[]) {
	return vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents, projectAgentsDir: null });
}

export function taskSession(settings?: Record<string, unknown>, overrides?: object): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		settings: Settings.isolated(settings),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		...overrides,
	} as unknown as ToolSession;
}

export function taskResult(id: string, agent = "task", overrides?: Partial<SingleResult>): SingleResult {
	return {
		index: 0,
		id,
		agent,
		agentSource: "bundled",
		task: "Do work",
		assignment: "Do work",
		exitCode: 0,
		output: `${id} output.`,
		stderr: "",
		truncated: false,
		durationMs: 5,
		tokens: 0,
		requests: 1,
		...overrides,
	};
}

export function taskText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.find(part => part.type === "text")?.text ?? "";
}

export function useJobManagers() {
	const managers: AsyncJobManager[] = [];
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		for (const manager of managers.splice(0)) await manager.dispose({ timeoutMs: 1_000 });
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});
	return (maxRunningJobs?: number) => {
		const manager = new AsyncJobManager({ maxRunningJobs, onJobComplete: () => {} });
		managers.push(manager);
		return manager;
	};
}

export const muse = getBundledModel("muse-code", "muse-spark-1.3-contributor");
export const luna = getBundledModel("openai-codex", "gpt-6-luna");

type MockStreamOptions = Parameters<StreamFn>[2];

export function mockSessionStream(
	reply: string | (() => string),
	observe?: (model: Model, context: Context, options: MockStreamOptions) => void | Promise<void>,
) {
	const mock = createMockModel({
		handler: () => ({ content: [{ type: "text", text: typeof reply === "string" ? reply : reply() }] }),
	});
	const create = settingsStream.createSettingsAwareStreamFn;
	vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((settings, _base, slow) =>
		create(
			settings,
			async (model, context, options) => {
				await observe?.(model, context, options);
				return mock.stream(model, context, options);
			},
			slow,
		),
	);
}

export function mockResponsesWire(
	reply: string,
	record: (request: {
		model: Model;
		context: Context;
		options: MockStreamOptions;
		key: unknown;
		tools: unknown;
		input: unknown;
	}) => void,
) {
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network is disabled in this test"));
	mockSessionStream(reply, async (model, context, options) => {
		const cacheOptions = {
			sessionId: options?.sessionId,
			promptCacheKey: options?.promptCacheKey,
			providerSessionState: options?.providerSessionState,
		};
		const body =
			model.api === "openai-codex-responses"
				? await buildTransformedCodexRequestBody(model as Model<"openai-codex-responses">, context, cacheOptions)
				: buildParams(model as Model<"openai-responses">, context, cacheOptions, undefined).params;
		record({ model, context, options, key: body.prompt_cache_key, tools: body.tools, input: body.input });
	});
}

export async function openMockSession(dir: TempDir, authStorage: AuthStorage, options: sdk.CreateAgentSessionOptions) {
	const { session } = await sdk.createAgentSession({
		cwd: dir.path(),
		agentDir: dir.path(),
		authStorage,
		model: muse,
		toolNames: [],
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		rules: [],
		enableMCP: false,
		enableLsp: false,
		...options,
	});
	return session;
}

export function interactiveContext(session: AgentSession): InteractiveModeContext {
	return {
		session,
		sessionManager: session.sessionManager,
		settings: session.settings,
		showError: (message: string) => {
			throw new Error(message);
		},
		showWarning: () => {},
		showStatus: () => {},
		showHookConfirm: async () => true,
		rebuildChatFromMessages: () => {},
	} as unknown as InteractiveModeContext;
}

export async function runTanJob(parent: AgentSession, assignment: string) {
	const manager = parent.asyncJobManager;
	if (!manager) throw new Error("Missing async job manager");
	let runJob: (() => Promise<unknown>) | undefined;
	vi.spyOn(manager, "register").mockImplementation((_type, _label, run) => {
		runJob = () =>
			run({
				jobId: "tan-test",
				signal: new AbortController().signal,
				reportProgress: async () => {},
				markRunning: () => {},
			});
		return "tan-test";
	});
	await new TanCommandController(interactiveContext(parent)).start(assignment);
	if (!runJob) throw new Error("Tan did not register its job");
	await runJob();
}

export const prewalkPlanner = "mock-model";
export const prewalkTarget = "mock-handoff";
export const prewalkThinking = { mode: "effort", efforts: [Effort.Medium, Effort.High] } as const;

function callTool(name: string, arguments_: Record<string, unknown>): MockResponse {
	return { content: [{ type: "toolCall", name, arguments: arguments_ }] };
}

export function mockPrewalkModels(registry: ModelRegistry, cwd: string, routeOnly: boolean, mode: "auto" | "explicit") {
	const requests: Model[] = [];
	const row = getBundledModel("openrouter", "z-ai/glm-4.7");
	const planner = Object.assign(
		createMockModel({
			id: prewalkPlanner,
			reasoning: true,
			handler: context => {
				const hasTool = (name: string) => context.tools?.some(tool => tool.name === name);
				if (!hasTool("yield")) return { content: ["label"] };
				if (!routeOnly) requests.push(planner);
				const used = (name: string) =>
					context.messages.some(message => message.role === "toolResult" && message.toolName === name);
				if (used("write"))
					return callTool("yield", { type: "result", data: mode === "explicit" ? "not handed off" : "done" });
				if ((mode === "explicit" || hasTool("todo")) && !used("todo")) {
					return callTool("todo", { op: "init", list: [{ phase: "Work", items: ["Write the file"] }] });
				}
				return callTool("write", { path: path.join(cwd, "out.txt"), content: "done\n" });
			},
		}),
		{ thinking: prewalkThinking },
	);
	const target = Object.assign(
		createMockModel({
			id: prewalkTarget,
			reasoning: true,
			handler: context => {
				if (!context.tools?.some(tool => tool.name === "yield")) return { content: ["label"] };
				if (!routeOnly) requests.push(target);
				return callTool("yield", { type: "result", data: "done" });
			},
		}),
		{ thinking: prewalkThinking },
	);
	const available = registry.getAvailable.bind(registry);
	vi.spyOn(registry, "getAvailable").mockImplementation(kind =>
		routeOnly
			? [row, ...available(kind).filter(model => model.provider !== row.provider || model.id !== row.id)]
			: [planner, target, ...available(kind)],
	);
	const all = registry.getAll.bind(registry);
	// A registry lists every model it can serve among all its models too; a revive resolves the handoff target there.
	vi.spyOn(registry, "getAll").mockImplementation(() =>
		routeOnly
			? [row, ...all().filter(model => model.provider !== row.provider || model.id !== row.id)]
			: [planner, target, ...all()],
	);
	if (routeOnly) {
		const create = sdk.createAgentSession;
		vi.spyOn(sdk, "createAgentSession").mockImplementation(async options => {
			const result = await create(options);
			result.session.agent.streamFn = (model, context, streamOptions) => {
				if (context.tools?.some(tool => tool.name === "yield")) requests.push(model);
				const routed = model.compat as { openRouterRouting?: { only?: string[] } } | undefined;
				const mock = routed?.openRouterRouting?.only?.[0] === "sambanova" ? target : planner;
				return mock.stream(mock, context, streamOptions);
			};
			return result;
		});
	}
	return {
		requests,
		targetModel: routeOnly ? row.id : target.id,
		sourceSelector: routeOnly ? "openrouter/z-ai/glm-4.7@cerebras" : `mock/${planner.id}`,
		targetSelector: routeOnly ? "openrouter/z-ai/glm-4.7@sambanova" : `mock/${target.id}`,
	};
}
